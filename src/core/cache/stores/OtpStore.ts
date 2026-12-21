import type { Redis } from 'ioredis';
import { RedisProvider } from '../RedisProvider';
import { RedisKeys } from '../keys';
import { rateLimitsBypassed } from './RateLimitStore';
export interface OtpChallengeMeta {
  challengeId: string;
  otpExpiresAt: number;
}
export type LoginOtpApp = 'customer' | 'driver' | 'admin';
type LoginVerifyResult = 'matched' | 'invalid' | 'locked' | 'newly_locked';
export interface ActiveOtpChallenge extends OtpChallengeMeta {
  resendTtlSeconds: number;
}
export type ClaimChallengeResult =
  | {
      status: 'active';
      challenge: ActiveOtpChallenge;
    }
  | {
      status: 'rate_limited';
      retryAfterSeconds: number;
    }
  | {
      status: 'claimed';
      payload: string;
    };
export class OtpStore {
  private readonly client: Redis;
  private static readonly CONSUME_LUA =
    "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
  private static readonly INCREMENT_ATTEMPTS_LUA = `
    local count = redis.call('INCR', KEYS[1])
    if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
    return count`;
  private static readonly CLAIM_CHALLENGE_LUA = `
    local existing = redis.call('GET', KEYS[1])
    if existing then
      return {0, existing, redis.call('TTL', KEYS[1])}
    end

    local count = redis.call('INCR', KEYS[2])
    if count == 1 then redis.call('EXPIRE', KEYS[2], ARGV[4]) end
    if count > tonumber(ARGV[3]) then
      local ttl = redis.call('TTL', KEYS[2])
      if ttl < 0 then ttl = tonumber(ARGV[4]) end
      return {1, '', ttl}
    end

    redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
    return {2, ARGV[1], tonumber(ARGV[2])}`;
  private static readonly ACTIVATE_LOGIN_LUA = `
    if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
    local clock = redis.call('TIME')
    local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
    local ttl = tonumber(ARGV[5]) - now
    if ttl <= 0 then return 0 end
    redis.call('SET', KEYS[2], ARGV[3], 'PX', ttl)
    redis.call('SET', KEYS[3], ARGV[2], 'PX', ttl)
    redis.call('SET', KEYS[4], ARGV[4], 'PX', ttl)
    return 1`;
  // A failed sender can clean up only its own claim and active code.
  private static readonly RELEASE_LOGIN_LUA = `
    if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
    if redis.call('GET', KEYS[3]) == ARGV[2] then redis.call('DEL', KEYS[2], KEYS[3]) end
    redis.call('DEL', KEYS[4])
    return 1`;
  // Check ambiguity and lockout in the same operation that consumes the code.
  // The shared failed-attempt window survives success in either application.
  private static readonly VERIFY_LOGIN_LUA = `
    local enforce = ARGV[3] == '1'
    if enforce and redis.call('EXISTS', KEYS[4]) == 1 then return 'locked' end
    if ARGV[1] ~= '' and ARGV[2] ~= ''
      and redis.call('GET', KEYS[2]) == ARGV[1]
      and (ARGV[6] == '0' or redis.call('EXISTS', KEYS[5]) == 0)
      and redis.call('GET', KEYS[1]) == ARGV[2] then
      redis.call('DEL', KEYS[1], KEYS[2])
      local cooldown = redis.call('GET', KEYS[6])
      if cooldown and cjson.decode(cooldown).challengeId == ARGV[1] then
        redis.call('DEL', KEYS[6])
      end
      return 'matched'
    end
    if enforce then
      local count = redis.call('INCR', KEYS[3])
      if count == 1 then redis.call('EXPIRE', KEYS[3], ARGV[5]) end
      if count >= tonumber(ARGV[4]) then
        redis.call('SET', KEYS[4], '1', 'EX', ARGV[5])
        return 'newly_locked'
      end
    end
    return 'invalid'`;
  private static readonly CLAIM_LOGIN_DELIVERY_LUA = `
    if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
    local ttl = redis.call('PTTL', KEYS[1])
    if ttl <= 0 then return 0 end
    if redis.call('SET', KEYS[2], '1', 'PX', ttl, 'NX') then return 1 end
    return 0`;
  constructor(redisProvider: RedisProvider) {
    this.client = redisProvider.client;
  }
  async store(purpose: string, phone: string, hash: string, ttlSeconds: number): Promise<void> {
    await this.client.set(RedisKeys.otp(purpose, phone), hash, 'EX', ttlSeconds);
  }
  async clearSecret(purpose: string, phone: string): Promise<void> {
    await this.client.del(RedisKeys.otp(purpose, phone));
  }
  async consume(purpose: string, phone: string, presentedHash: string): Promise<boolean> {
    const deleted = (await this.client.eval(
      OtpStore.CONSUME_LUA,
      1,
      RedisKeys.otp(purpose, phone),
      presentedHash,
    )) as number;
    return deleted === 1;
  }
  async claimChallenge(
    purpose: string,
    phone: string,
    meta: OtpChallengeMeta,
    options: {
      cooldownSeconds: number;
      rateLimitScope: string;
      limit: number;
      windowSeconds: number;
      loginApp?: LoginOtpApp;
    },
  ): Promise<ClaimChallengeResult> {
    const payload = JSON.stringify(meta);
    const limit = rateLimitsBypassed() ? 999999 : options.limit;
    const [status, value, ttl] = (await this.client.eval(
      OtpStore.CLAIM_CHALLENGE_LUA,
      2,
      options.loginApp
        ? RedisKeys.loginOtpCooldown(options.loginApp, phone)
        : RedisKeys.otpChallenge(purpose, phone),
      RedisKeys.rateLimit(options.rateLimitScope, phone),
      payload,
      String(options.cooldownSeconds),
      String(limit),
      String(options.windowSeconds),
    )) as [number, string, number];
    if (status === 0) {
      const active = JSON.parse(value) as OtpChallengeMeta;
      return { status: 'active', challenge: { ...active, resendTtlSeconds: ttl > 0 ? ttl : 0 } };
    }
    if (status === 1) {
      return { status: 'rate_limited', retryAfterSeconds: ttl > 0 ? ttl : options.windowSeconds };
    }
    return { status: 'claimed', payload };
  }
  async activateLogin(
    app: LoginOtpApp,
    phone: string,
    meta: OtpChallengeMeta,
    claim: string,
    hash: string,
  ): Promise<boolean> {
    return (
      (await this.client.eval(
        OtpStore.ACTIVATE_LOGIN_LUA,
        4,
        RedisKeys.loginOtpCooldown(app, phone),
        RedisKeys.otp(`LOGIN:${app}`, phone),
        RedisKeys.otpChallenge(`LOGIN:${app}`, phone),
        RedisKeys.loginOtpBinding(phone, meta.challengeId),
        claim,
        meta.challengeId,
        hash,
        app,
        meta.otpExpiresAt,
      )) === 1
    );
  }
  async releaseLogin(app: LoginOtpApp, phone: string, id: string, claim: string): Promise<void> {
    await this.client.eval(
      OtpStore.RELEASE_LOGIN_LUA,
      4,
      RedisKeys.loginOtpCooldown(app, phone),
      RedisKeys.otp(`LOGIN:${app}`, phone),
      RedisKeys.otpChallenge(`LOGIN:${app}`, phone),
      RedisKeys.loginOtpBinding(phone, id),
      claim,
      id,
    );
  }
  async resolveLogin(
    route: 'mobile' | 'admin',
    phone: string,
    id?: string,
  ): Promise<{ app: LoginOtpApp; id: string } | null> {
    if (id) {
      const app = await this.client.get(RedisKeys.loginOtpBinding(phone, id));
      if (route === 'admin' && app === 'admin') return { app, id };
      if (route === 'mobile' && (app === 'customer' || app === 'driver')) return { app, id };
      return null;
    }
    if (route === 'admin') {
      const active = await this.client.get(RedisKeys.otpChallenge('LOGIN:admin', phone));
      return active ? { app: 'admin', id: active } : null;
    }
    const [customer, driver] = await this.client.mget(
      RedisKeys.otpChallenge('LOGIN:customer', phone),
      RedisKeys.otpChallenge('LOGIN:driver', phone),
    );
    if (customer && !driver) return { app: 'customer', id: customer };
    if (driver && !customer) return { app: 'driver', id: driver };
    return null;
  }
  async verifyLogin(
    phone: string,
    target: { app: LoginOtpApp; id: string } | null,
    hash: string,
    requireUnambiguous: boolean,
    maxAttempts: number,
    lockoutSeconds: number,
  ): Promise<LoginVerifyResult> {
    const app = target?.app ?? 'customer';
    const otherApp = app === 'customer' ? 'driver' : 'customer';
    return (await this.client.eval(
      OtpStore.VERIFY_LOGIN_LUA,
      6,
      RedisKeys.otp(`LOGIN:${app}`, phone),
      RedisKeys.otpChallenge(`LOGIN:${app}`, phone),
      RedisKeys.otpAttempts('LOGIN', phone),
      RedisKeys.otpLock('LOGIN', phone),
      RedisKeys.otpChallenge(`LOGIN:${otherApp}`, phone),
      RedisKeys.loginOtpCooldown(app, phone),
      target?.id ?? '',
      hash,
      rateLimitsBypassed() ? '0' : '1',
      maxAttempts,
      lockoutSeconds,
      requireUnambiguous ? '1' : '0',
    )) as LoginVerifyResult;
  }
  async claimLoginDelivery(app: LoginOtpApp, phone: string, id: string): Promise<boolean> {
    return (
      (await this.client.eval(
        OtpStore.CLAIM_LOGIN_DELIVERY_LUA,
        2,
        RedisKeys.otpChallenge(`LOGIN:${app}`, phone),
        RedisKeys.loginOtpDelivery(phone, id),
        id,
      )) === 1
    );
  }
  async releaseLoginDelivery(phone: string, id: string): Promise<void> {
    await this.client.del(RedisKeys.loginOtpDelivery(phone, id));
  }
  async releaseChallenge(purpose: string, phone: string, payload: string): Promise<boolean> {
    const deleted = (await this.client.eval(
      OtpStore.CONSUME_LUA,
      1,
      RedisKeys.otpChallenge(purpose, phone),
      payload,
    )) as number;
    return deleted === 1;
  }
  async incrementAttempts(purpose: string, phone: string, ttlSeconds: number): Promise<number> {
    return (await this.client.eval(
      OtpStore.INCREMENT_ATTEMPTS_LUA,
      1,
      RedisKeys.otpAttempts(purpose, phone),
      String(ttlSeconds),
    )) as number;
  }
  async getAttempts(purpose: string, phone: string): Promise<number> {
    const value = await this.client.get(RedisKeys.otpAttempts(purpose, phone));
    return value ? Number.parseInt(value, 10) : 0;
  }
  async clearAttempts(purpose: string, phone: string): Promise<void> {
    await this.client.del(RedisKeys.otpAttempts(purpose, phone));
  }
  async setChallenge(
    purpose: string,
    phone: string,
    meta: OtpChallengeMeta,
    ttlSeconds: number,
  ): Promise<void> {
    await this.client.set(
      RedisKeys.otpChallenge(purpose, phone),
      JSON.stringify(meta),
      'EX',
      ttlSeconds,
    );
  }
  async getChallenge(purpose: string, phone: string): Promise<ActiveOtpChallenge | null> {
    const key = RedisKeys.otpChallenge(purpose, phone);
    const raw = await this.client.get(key);
    if (!raw) return null;
    const ttl = await this.client.ttl(key);
    const meta = JSON.parse(raw) as OtpChallengeMeta;
    return { ...meta, resendTtlSeconds: ttl > 0 ? ttl : 0 };
  }
  async clearChallenge(purpose: string, phone: string): Promise<void> {
    await this.client.del(RedisKeys.otpChallenge(purpose, phone));
  }
  async lock(purpose: string, phone: string, ttlSeconds: number): Promise<void> {
    await this.client.set(RedisKeys.otpLock(purpose, phone), '1', 'EX', ttlSeconds);
  }
  async isLocked(purpose: string, phone: string): Promise<boolean> {
    return (await this.client.exists(RedisKeys.otpLock(purpose, phone))) === 1;
  }
}
