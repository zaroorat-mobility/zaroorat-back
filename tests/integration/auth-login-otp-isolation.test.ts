import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bootApp, db, FIXED_OTP, loginAs, resetState } from './helpers/harness.js';
import { container } from '../../src/core/di.js';
import { redis } from '../../src/core/cache/client.js';
import { RedisKeys } from '../../src/core/cache/keys.js';
import { otpConfig } from '../../src/config/otp/otp.config.js';
import { otpQueue } from '../../src/jobs/queues/index.js';
import type { OtpGenerator } from '../../src/modules/auth/services/otp/otp.generator.js';
import {
  OtpDeliveryJob,
  OtpDeliveryRetryableError,
} from '../../src/modules/auth/jobs/otp-delivery.job.js';
import type { SmsProvider } from '../../src/modules/notifications/providers/sms.provider.js';
import type { NotificationConfig } from '../../src/modules/notifications/notification.config.js';
import type { AuthService } from '../../src/modules/auth/services/auth.service.js';

const PHONE = '+919876542009';
const BASE = '/api/v1/auth';
const OTHER_CODE = '654321';

describe('application-scoped login OTP', () => {
  let app: FastifyInstance;

  before(async () => {
    app = await bootApp();
    await resetState();
  });
  after(async () => {
    await app.close();
  });
  afterEach(resetState);

  function send(userType?: string, platform = 'ANDROID', route = '') {
    return app.inject({
      method: 'POST',
      url: `${BASE}${route}/otp/send`,
      payload: { phoneNumber: PHONE, userType, device: { platform } },
    });
  }

  function verify(
    challengeId?: string,
    code = FIXED_OTP,
    idempotencyKey = randomUUID(),
    route = '',
  ) {
    return app.inject({
      method: 'POST',
      url: `${BASE}${route}/otp/verify`,
      headers: { 'idempotency-key': idempotencyKey },
      payload: { phoneNumber: PHONE, challengeId, code },
    });
  }

  async function issue(userType?: string, platform?: string, route?: string): Promise<string> {
    const response = await send(userType, platform, route);
    assert.equal(response.statusCode, 200, response.payload);
    return response.json().challengeId;
  }

  async function jobData(challengeId: string) {
    const job = await otpQueue().getJob(challengeId);
    assert.ok(job);
    return job.data;
  }

  it('queues neither an admin identity nor an unsupported mobile platform', async () => {
    assert.equal((await send('admin')).statusCode, 400);
    assert.equal((await send('driver', 'UNKNOWN')).statusCode, 400);
    assert.equal(await db().client.otpVerification.count(), 0);
  });

  it('issues one challenge per application during concurrent requests and coalesces same-app resends', async () => {
    const [customer, driver, customerResend, driverResend] = await Promise.all([
      issue('customer', 'IOS'),
      issue('driver'),
      issue('customer', 'IOS'),
      issue('driver'),
    ]);
    assert.notEqual(customer, driver);
    assert.equal(customerResend, customer);
    assert.equal(driverResend, driver);
    const jobs = await Promise.all([jobData(customer), jobData(driver)]);
    assert.deepEqual(
      jobs.map(({ login }) => [login.app, login.platform]),
      [
        ['customer', 'IOS'],
        ['driver', 'ANDROID'],
      ],
    );
    assert.ok(jobs.every(({ login }) => login.requestId));
    assert.equal(await db().client.otpVerification.count(), 2);
  });

  it('binds each code to its exact application challenge and consumes each independently', async (t) => {
    const generator = container.resolve<OtpGenerator>('otpGenerator');
    t.mock.method(generator, 'generate', () => FIXED_OTP, { times: 1 });
    const customer = await issue('customer');
    t.mock.method(generator, 'generate', () => OTHER_CODE, { times: 1 });
    const driver = await issue('driver');
    assert.equal((await verify(customer, OTHER_CODE)).statusCode, 401);
    assert.equal((await verify(driver, FIXED_OTP)).statusCode, 401);
    assert.equal((await verify(customer)).statusCode, 200);
    assert.equal((await verify(customer)).statusCode, 401);
    assert.equal((await verify(driver, OTHER_CODE)).statusCode, 200);
  });

  it('retains the challenge past cooldown and replaces only the requested application', async () => {
    const oldCustomer = await issue('customer');
    const driver = await issue('driver');
    await redis.del(
      RedisKeys.loginOtpCooldown('customer', PHONE),
      RedisKeys.loginOtpCooldown('driver', PHONE),
    );
    assert.equal((await verify(driver)).statusCode, 200);
    const customer = await issue('customer');
    assert.notEqual(oldCustomer, customer);
    assert.equal((await verify(oldCustomer)).statusCode, 401);
    assert.equal((await verify(customer)).statusCode, 200);
  });

  it('rejects an expired challenge even when the code is correct', async () => {
    const customer = await issue('customer');
    await db().client.otpVerification.update({
      where: { id: customer },
      data: { expiresAt: new Date(0) },
    });
    await redis.del(
      RedisKeys.otp('LOGIN:customer', PHONE),
      RedisKeys.otpChallenge('LOGIN:customer', PHONE),
      RedisKeys.loginOtpBinding(PHONE, customer),
    );
    assert.equal((await verify(customer)).statusCode, 410);
  });

  it('allows one concurrent authentication and only replays identical idempotent requests', async () => {
    const customer = await issue('customer');
    const key = randomUUID();
    const [first, second] = await Promise.all([verify(customer, FIXED_OTP, key), verify(customer)]);
    assert.equal([first, second].filter((response) => response.statusCode === 200).length, 1);
    assert.equal(await db().client.userSession.count(), 1);
    if (first.statusCode === 200) {
      assert.equal(
        (await verify(customer, FIXED_OTP, key)).json().accessToken,
        first.json().accessToken,
      );
      assert.equal((await verify(customer, OTHER_CODE, key)).statusCode, 409);
    }
  });

  it('rejects a mismatched payload under a completed idempotency key', async () => {
    const customer = await issue('customer');
    const driver = await issue('driver');
    const key = randomUUID();
    assert.equal((await verify(customer, FIXED_OTP, key)).statusCode, 200);
    assert.equal((await verify(driver, FIXED_OTP, key)).statusCode, 409);
    assert.equal((await verify(driver)).statusCode, 200);
  });

  it('charges both applications against one phone budget', async () => {
    for (let i = 0; i < otpConfig.rateLimits.perPhone.limit; i++) {
      const userType = i % 2 ? 'driver' : 'customer';
      await issue(userType);
      await redis.del(RedisKeys.loginOtpCooldown(userType, PHONE));
    }
    assert.equal((await send('driver')).statusCode, 429);
    assert.equal((await send('customer')).statusCode, 429);
  });

  it('shares failed-attempt counters and lockout across applications', async () => {
    const customer = await issue('customer');
    const driver = await issue('driver');
    for (let i = 0; i < otpConfig.maxVerifyAttempts; i++) {
      await verify(i % 2 ? driver : customer, OTHER_CODE);
    }
    for (const id of [customer, driver]) {
      assert.equal((await verify(id)).json().error.code, 'OTP_LOCKED');
    }
    assert.equal(
      await redis.get(RedisKeys.otpAttempts('LOGIN', PHONE)),
      String(otpConfig.maxVerifyAttempts),
    );
    assert.equal(await redis.get(RedisKeys.otpChallenge('LOGIN:customer', PHONE)), customer);
    assert.equal(await redis.get(RedisKeys.otpChallenge('LOGIN:driver', PHONE)), driver);
  });

  it('supports legacy requests when Retriever is enabled and refuses ambiguous verification', async (t) => {
    const config = container.resolve<NotificationConfig>('notificationConfig');
    const previous = config.smsRetrieverEnabled;
    config.smsRetrieverEnabled = true;
    t.after(() => {
      if (previous === undefined) delete config.smsRetrieverEnabled;
      else config.smsRetrieverEnabled = previous;
    });
    const customer = await issue();
    assert.equal((await jobData(customer)).login.app, 'customer');
    assert.equal((await jobData(customer)).login.template.mode, 'legacy');
    assert.equal(
      (await send('driver')).statusCode,
      503,
      'explicit Android needs an approved template',
    );
    const driver = await issue('driver', 'IOS');
    assert.equal((await verify()).statusCode, 401);
    assert.equal((await verify(driver)).statusCode, 200);
    assert.equal((await verify()).statusCode, 200);
  });

  it('uses database roles regardless of application and infers routing for older drivers', async () => {
    const user = await db().client.user.create({ data: { phoneNumber: PHONE, status: 'ACTIVE' } });
    const auth = container.resolve<AuthService>('authService');
    assert.equal(await auth.grantRole(user.id, 'customer'), true);
    const driverLogin = await verify(await issue('driver'));
    assert.equal(driverLogin.statusCode, 200);
    assert.deepEqual(driverLogin.json().user.roles, ['customer']);
    assert.equal(await auth.grantRole(user.id, 'driver'), true);
    const legacy = await issue();
    assert.equal((await jobData(legacy)).login.app, 'driver');
    const customerLogin = await verify(await issue('customer'));
    assert.equal(customerLogin.statusCode, 200);
    assert.ok(customerLogin.json().user.roles.includes('driver'));
  });

  it('routes staff OTP server-side and refuses cross-route challenges', async () => {
    const user = await loginAs(app, PHONE);
    const auth = container.resolve<AuthService>('authService');
    assert.equal(await auth.grantRole(user.userId, 'admin'), true);
    const mobile = await issue('customer');
    const admin = await issue('driver', 'ANDROID', '/admin');
    const { login } = await jobData(admin);
    assert.equal(login.app, 'admin');
    assert.equal(login.platform, 'WEB');
    assert.equal((await verify(mobile, FIXED_OTP, randomUUID(), '/admin')).statusCode, 401);
    assert.equal((await verify(admin)).statusCode, 401);
    assert.equal((await verify(admin, FIXED_OTP, randomUUID(), '/admin')).statusCode, 200);
  });

  it('skips superseded, expired and duplicate delivery jobs and retries provider failures', async (t) => {
    const provider = container.resolve<SmsProvider>('smsProvider');
    assert.equal(provider.name, 'mock');
    const sent = t.mock.method(provider, 'sendSms', async () => ({
      accepted: true,
      provider: 'mock',
    }));
    const worker = container.resolve<OtpDeliveryJob>('otpDeliveryJob');
    const oldCustomer = await issue('customer');
    await redis.del(RedisKeys.loginOtpCooldown('customer', PHONE));
    const current = await jobData(await issue('customer'));
    const expired = await jobData(await issue('driver'));
    await redis.pexpire(RedisKeys.otpChallenge('LOGIN:driver', PHONE), 0);
    assert.equal((await worker.run(await jobData(oldCustomer))).delivered, false);
    assert.equal((await worker.run(expired)).delivered, false);
    assert.equal(sent.mock.callCount(), 0);
    sent.mock.mockImplementationOnce(async () => ({
      accepted: false,
      provider: 'mock',
      retryable: true,
    }));
    await assert.rejects(() => worker.run(current), OtpDeliveryRetryableError);
    const outcomes = await Promise.all([worker.run(current), worker.run(current)]);
    assert.equal(outcomes.filter((result) => result.delivered).length, 1);
    assert.equal(sent.mock.callCount(), 2);
  });
});
