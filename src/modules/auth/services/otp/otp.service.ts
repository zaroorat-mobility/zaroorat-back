import { RedisService } from '@core/cache';
import type { LoginOtpApp } from '@core/cache/stores/OtpStore.js';
import { EventPublisher } from '@core/events';
import type { PlatformConfigResolver } from '@modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import type { AppPlatform, OtpPurpose } from '@core/database/types';
import type { OtpConfig } from '@config/otp/otp.config';
import { config } from '@config';
import { logger } from '@shared/logger/index.js';
import { shouldLogDevOtp } from './dev-otp-log.js';
import { uuidV7 } from '@shared/crypto';
import { isUuid } from '@shared/validation/index.js';
import type { NotificationService } from '@modules/notifications';
import { LoginOtpTemplateError } from '@modules/notifications/login-otp-template.js';
import type { OtpDeliveryJobData } from '@/jobs/producers/index.js';
import { authEvent } from '../../events';
import {
  OtpRepository,
  type OtpOutcome,
  type UpdateOutcomeOptions,
} from '../../repositories/otp.repository';
import {
  OtpDisabledError,
  OtpExpiredError,
  OtpInvalidError,
  OtpLockedError,
  RateLimitedError,
  ServiceUnavailableError,
} from '../../errors/auth.errors';
import { OtpGenerator } from './otp.generator';
import { OtpHasher } from './otp.hasher';
import { OtpValidator } from './otp.validator';
import { OtpRateLimiter } from './otp.rate-limiter';
import { OtpMetrics } from '../../metrics';
export interface SendOtpInput {
  phoneNumber: string;
  purpose: OtpPurpose;
  userId?: string | null;
  deviceId?: string | null;
  ip?: string | null;
  deviceFingerprint?: string | null;
  userAgent?: string | null;
  userType?: 'customer' | 'driver' | string | undefined;
  loginApp?: LoginOtpApp;
  inferredLoginApp?: boolean;
  platform?: AppPlatform;
  requestId?: string;
}
export interface SendOtpResult {
  challengeId: string;
  expiresInSec: number;
  resendAvailableInSec: number;
}
export interface VerifyOtpInput {
  phoneNumber: string;
  purpose: OtpPurpose;
  code: string;
  challengeId?: string;
  loginRoute?: 'mobile' | 'admin';
}
export interface OtpDeliveryProducer {
  enqueue(data: OtpDeliveryJobData): Promise<void>;
}
export class OtpService {
  constructor(
    private readonly otpGenerator: OtpGenerator,
    private readonly otpHasher: OtpHasher,
    private readonly otpValidator: OtpValidator,
    private readonly otpRateLimiter: OtpRateLimiter,
    private readonly redisService: RedisService,
    private readonly otpRepository: OtpRepository,
    private readonly notificationService: NotificationService,
    private readonly otpMetrics: OtpMetrics,
    private readonly eventPublisher: EventPublisher,
    private readonly otpConfig: OtpConfig,
    private readonly otpProducer: OtpDeliveryProducer,
  ) {}
  private async resolveRuntimeOtpConfig() {
    let dbOtp: {
      enabled: boolean;
      codeLength: number;
      ttlSeconds: number;
      maxVerifyAttempts: number;
      lockoutSeconds: number;
      resendIntervalSeconds: number;
    } | null = null;
    try {
      const { container } = await import('@core/di.js');
      if (container && container.hasRegistration('platformConfigResolver')) {
        dbOtp = await container
          .resolve<PlatformConfigResolver>('platformConfigResolver')
          .getOtpConfig();
      }
    } catch {
      // Fall back to boot-time env config when running isolated unit tests without DI/DB
    }
    return {
      enabled: dbOtp?.enabled ?? true,
      codeLength: dbOtp?.codeLength ?? this.otpConfig.codeLength,
      ttlSeconds: dbOtp?.ttlSeconds ?? this.otpConfig.ttlSeconds,
      maxVerifyAttempts: dbOtp?.maxVerifyAttempts ?? this.otpConfig.maxVerifyAttempts,
      lockoutSeconds: dbOtp?.lockoutSeconds ?? this.otpConfig.lockoutSeconds,
      resendIntervalSeconds: dbOtp?.resendIntervalSeconds ?? this.otpConfig.resendIntervalSeconds,
    };
  }

  async send(input: SendOtpInput): Promise<SendOtpResult> {
    const runtimeCfg = await this.resolveRuntimeOtpConfig();
    if (!runtimeCfg.enabled) {
      throw new OtpDisabledError();
    }
    const { phoneNumber, purpose } = input;
    const loginApp = input.loginApp;
    const challengeId = uuidV7();
    const otpExpiresAt = Date.now() + runtimeCfg.ttlSeconds * 1000;
    const meta = { challengeId, otpExpiresAt };
    const cooldownSeconds = runtimeCfg.resendIntervalSeconds;
    const claim = await this.redisService.otp.claimChallenge(purpose, phoneNumber, meta, {
      cooldownSeconds,
      ...(loginApp ? { loginApp } : {}),
      rateLimitScope: this.otpConfig.rateLimits.perPhone.scope,
      limit: this.otpConfig.rateLimits.perPhone.limit,
      windowSeconds: this.otpConfig.rateLimits.perPhone.windowSeconds,
    });
    if (claim.status === 'active') {
      return {
        challengeId: claim.challenge.challengeId,
        expiresInSec: Math.max(0, Math.ceil((claim.challenge.otpExpiresAt - Date.now()) / 1000)),
        resendAvailableInSec: claim.challenge.resendTtlSeconds,
      };
    }
    if (claim.status === 'rate_limited') {
      this.otpMetrics.rateLimited({ purpose });
      throw new RateLimitedError(claim.retryAfterSeconds);
    }
    let legacyStored = false;
    try {
      const secondary = await this.otpRateLimiter.checkSecondaryAxes({
        deviceId: input.deviceId ?? null,
        ip: input.ip ?? null,
      });
      if (!secondary.allowed) {
        this.otpMetrics.rateLimited({ purpose });
        throw new RateLimitedError(secondary.retryAfterSeconds);
      }
      const code = this.otpGenerator.generate(runtimeCfg.codeLength);
      const hash = this.otpHasher.hash(code);
      const template = loginApp
        ? await this.notificationService.prepareLoginOtp(
            loginApp,
            code,
            input.inferredLoginApp ? undefined : input.platform,
          )
        : undefined;
      if (!loginApp) {
        legacyStored = true;
        await this.redisService.otp.store(purpose, phoneNumber, hash, runtimeCfg.ttlSeconds);
      }
      await this.eventPublisher.publish(
        authEvent('auth.otp.requested', { data: { phoneNumber, purpose } }),
      );
      await this.otpRepository.create({
        id: challengeId,
        phoneNumber,
        purpose,
        outcome: 'queued',
        expiresAt: new Date(otpExpiresAt),
        ...(input.userId != null ? { userId: input.userId } : {}),
        ...(isUuid(input.deviceId) ? { deviceId: input.deviceId } : {}),
        ...(input.ip != null ? { ipAddress: input.ip } : {}),
        ...(input.deviceFingerprint != null ? { deviceFingerprint: input.deviceFingerprint } : {}),
        ...(input.userAgent != null ? { userAgent: input.userAgent } : {}),
      });
      if (
        loginApp &&
        !(await this.redisService.otp.activateLogin(
          loginApp,
          phoneNumber,
          meta,
          claim.payload,
          hash,
        ))
      ) {
        throw new ServiceUnavailableError();
      }
      await this.otpProducer.enqueue({
        challengeId,
        phoneNumber,
        code,
        purpose,
        ...(input.userType != null ? { userType: input.userType } : {}),
        ...(loginApp && template
          ? {
              login: {
                app: loginApp,
                template,
                ...(input.platform ? { platform: input.platform } : {}),
                ...(input.requestId ? { requestId: input.requestId } : {}),
              },
            }
          : {}),
      });
      const logDevOtp = shouldLogDevOtp(config.app.environment, process.env.SMS_PROVIDER);
      logger.debug(
        {
          ...(logDevOtp ? { otp: code, phoneNumber } : {}),
          purpose,
          ...(loginApp ? { app: loginApp } : {}),
        },
        '[OTP] generated',
      );
    } catch (err) {
      if (loginApp) {
        await this.redisService.otp.releaseLogin(loginApp, phoneNumber, challengeId, claim.payload);
      } else if (
        await this.redisService.otp.releaseChallenge(purpose, phoneNumber, claim.payload)
      ) {
        if (legacyStored) await this.redisService.otp.clearSecret(purpose, phoneNumber);
      }
      if (err instanceof LoginOtpTemplateError) {
        logger.error(
          {
            requestId: input.requestId,
            app: loginApp,
            platform: input.platform,
            reason: err.reason,
          },
          '[OTP] invalid login SMS configuration',
        );
        throw new ServiceUnavailableError();
      }
      throw err;
    }
    this.otpMetrics.queued({ purpose });
    return {
      challengeId,
      expiresInSec: loginApp
        ? Math.max(0, Math.ceil((otpExpiresAt - Date.now()) / 1000))
        : runtimeCfg.ttlSeconds,
      resendAvailableInSec: cooldownSeconds,
    };
  }
  async verify(input: VerifyOtpInput): Promise<void> {
    const runtimeCfg = await this.resolveRuntimeOtpConfig();
    const { phoneNumber, purpose } = input;
    if (await this.otpRateLimiter.isLocked(purpose, phoneNumber)) {
      throw new OtpLockedError(runtimeCfg.lockoutSeconds);
    }
    if (input.loginRoute) return this.verifyLogin(input, input.loginRoute, runtimeCfg);
    await this.assertChallengeBelongsToCaller(input, runtimeCfg);
    const matched =
      this.otpValidator.isValidFormat(input.code, runtimeCfg.codeLength) &&
      (await this.redisService.otp.consume(purpose, phoneNumber, this.otpHasher.hash(input.code)));
    if (matched) {
      await this.otpRateLimiter.clearAttempts(purpose, phoneNumber);
      await this.redisService.otp.clearChallenge(purpose, phoneNumber);
      await this.recordOutcome(input.challengeId, 'verified', { verifiedAt: new Date() });
      this.otpMetrics.success({ purpose });
      return;
    }
    if (await this.isExpiredChallenge(input.challengeId)) {
      await this.recordOutcome(input.challengeId, 'expired', { failureReason: 'expired' });
      this.otpMetrics.expired({ purpose });
      throw new OtpExpiredError();
    }
    const { locked } = await this.otpRateLimiter.registerFailedAttempt(purpose, phoneNumber, {
      maxVerifyAttempts: runtimeCfg.maxVerifyAttempts,
      lockoutSeconds: runtimeCfg.lockoutSeconds,
    });
    await this.recordOutcome(input.challengeId, locked ? 'locked' : 'failed', {
      failureReason: locked ? 'locked_out' : 'wrong_code',
    });
    await this.eventPublisher.publish(
      authEvent('auth.login.failed', {
        data: { phoneNumber, purpose, reason: locked ? 'locked' : 'invalid' },
      }),
    );
    if (locked) {
      await this.notifyLocked(phoneNumber);
      this.otpMetrics.locked({ purpose });
      throw new OtpLockedError(runtimeCfg.lockoutSeconds);
    }
    this.otpMetrics.failed({ purpose });
    throw new OtpInvalidError();
  }
  private async verifyLogin(
    input: VerifyOtpInput,
    route: 'mobile' | 'admin',
    cfg: { codeLength: number; maxVerifyAttempts: number; lockoutSeconds: number },
  ): Promise<void> {
    const { phoneNumber, purpose, challengeId } = input;
    const id = isUuid(challengeId) ? challengeId : undefined;
    const target =
      challengeId && !id ? null : await this.redisService.otp.resolveLogin(route, phoneNumber, id);
    if (id) {
      const row = await this.otpRepository.findById(id);
      if (
        row?.phoneNumber === phoneNumber &&
        row.purpose === purpose &&
        !row.verifiedAt &&
        row.expiresAt.getTime() <= Date.now()
      ) {
        await this.recordOutcome(id, 'expired', { failureReason: 'expired' });
        this.otpMetrics.expired({ purpose });
        throw new OtpExpiredError();
      }
    }
    const hash = this.otpValidator.isValidFormat(input.code, cfg.codeLength)
      ? this.otpHasher.hash(input.code)
      : '';
    const result = await this.redisService.otp.verifyLogin(
      phoneNumber,
      target,
      hash,
      !challengeId && route === 'mobile',
      cfg.maxVerifyAttempts,
      cfg.lockoutSeconds,
    );
    if (result === 'matched') {
      if (
        !target ||
        !(await this.otpRepository.updateOutcome(target.id, 'verified', { verifiedAt: new Date() }))
      ) {
        throw new OtpInvalidError();
      }
      this.otpMetrics.success({ purpose });
      return;
    }
    if (result === 'locked') throw new OtpLockedError(cfg.lockoutSeconds);
    const locked = result === 'newly_locked';
    await this.recordOutcome(target?.id, locked ? 'locked' : 'failed', {
      failureReason: locked ? 'locked_out' : 'wrong_code',
    });
    await this.eventPublisher.publish(
      authEvent('auth.login.failed', {
        data: { phoneNumber, purpose, reason: locked ? 'locked' : 'invalid' },
      }),
    );
    if (locked) {
      await this.notifyLocked(phoneNumber);
      this.otpMetrics.locked({ purpose });
      throw new OtpLockedError(cfg.lockoutSeconds);
    }
    this.otpMetrics.failed({ purpose });
    throw new OtpInvalidError();
  }
  private async assertChallengeBelongsToCaller(
    input: VerifyOtpInput,
    runtimeCfg: { maxVerifyAttempts: number; lockoutSeconds: number },
  ): Promise<void> {
    if (!input.challengeId) return;
    const challenge = await this.otpRepository.findById(input.challengeId);
    const bound =
      !!challenge &&
      challenge.phoneNumber === input.phoneNumber &&
      challenge.purpose === input.purpose &&
      challenge.verifiedAt === null;
    if (bound) return;
    const { locked } = await this.otpRateLimiter.registerFailedAttempt(
      input.purpose,
      input.phoneNumber,
      {
        maxVerifyAttempts: runtimeCfg.maxVerifyAttempts,
        lockoutSeconds: runtimeCfg.lockoutSeconds,
      },
    );
    await this.eventPublisher.publish(
      authEvent('auth.login.failed', {
        data: {
          phoneNumber: input.phoneNumber,
          purpose: input.purpose,
          reason: locked ? 'locked' : 'invalid',
        },
      }),
    );
    if (locked) {
      await this.notifyLocked(input.phoneNumber);
      this.otpMetrics.locked({ purpose: input.purpose });
      throw new OtpLockedError(runtimeCfg.lockoutSeconds);
    }
    this.otpMetrics.failed({ purpose: input.purpose });
    throw new OtpInvalidError();
  }
  private async isExpiredChallenge(challengeId: string | undefined): Promise<boolean> {
    if (!challengeId) return false;
    const row = await this.otpRepository.findById(challengeId);
    return !!row && !row.verifiedAt && row.expiresAt.getTime() <= Date.now();
  }
  private async notifyLocked(phoneNumber: string): Promise<void> {
    try {
      await this.notificationService.sendSms(
        phoneNumber,
        'Zaroorat: Verification is temporarily locked after too many incorrect attempts. Please try again later.',
      );
    } catch {
      logger.warn('[OTP] failed to send lockout notification');
    }
  }
  private async recordOutcome(
    challengeId: string | undefined,
    outcome: OtpOutcome,
    options?: UpdateOutcomeOptions,
  ): Promise<void> {
    if (!challengeId) return;
    try {
      await this.otpRepository.updateOutcome(challengeId, outcome, options);
    } catch (err) {
      logger.warn({ err, challengeId }, '[OTP] failed to update audit trail');
    }
  }
}
