import { RedisService, rateLimitsBypassed } from '@core/cache';
import type { OtpPurpose } from '@core/database/types';
import type { OtpConfig } from '@config/otp/otp.config';
export interface OtpSendContext {
  deviceId?: string | null;
  ip?: string | null;
}
export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}
export interface FailedAttemptResult {
  locked: boolean;
}
export class OtpRateLimiter {
  constructor(
    private readonly redisService: RedisService,
    private readonly otpConfig: OtpConfig,
  ) {}
  async checkSecondaryAxes(context: OtpSendContext): Promise<RateLimitDecision> {
    const { rateLimits } = this.otpConfig;
    const { deviceId, ip } = context;
    if (deviceId) {
      const device = await this.hit(rateLimits.perDevice, deviceId);
      if (!device.allowed) return device;
    }
    if (ip) {
      const perIp = await this.hit(rateLimits.perIp, ip);
      if (!perIp.allowed) return perIp;
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }
  async isLocked(purpose: OtpPurpose, phoneNumber: string): Promise<boolean> {
    if (rateLimitsBypassed()) return false;
    return this.redisService.otp.isLocked(purpose, phoneNumber);
  }
  async registerFailedAttempt(
    purpose: OtpPurpose,
    phoneNumber: string,
    overrides?: { maxVerifyAttempts?: number; lockoutSeconds?: number },
  ): Promise<FailedAttemptResult> {
    if (rateLimitsBypassed()) return { locked: false };
    const lockoutSeconds = overrides?.lockoutSeconds ?? this.otpConfig.lockoutSeconds;
    const maxVerifyAttempts = overrides?.maxVerifyAttempts ?? this.otpConfig.maxVerifyAttempts;
    const count = await this.redisService.otp.incrementAttempts(
      purpose,
      phoneNumber,
      lockoutSeconds,
    );
    if (count >= maxVerifyAttempts) {
      await this.redisService.otp.lock(purpose, phoneNumber, lockoutSeconds);
      return { locked: true };
    }
    return { locked: false };
  }
  async clearAttempts(purpose: OtpPurpose, phoneNumber: string): Promise<void> {
    await this.redisService.otp.clearAttempts(purpose, phoneNumber);
  }
  private async hit(
    axis: {
      scope: string;
      limit: number;
      windowSeconds: number;
    },
    id: string,
  ): Promise<RateLimitDecision> {
    const result = await this.redisService.rateLimit.hit(
      axis.scope,
      id,
      axis.limit,
      axis.windowSeconds,
    );
    return { allowed: result.allowed, retryAfterSeconds: result.retryAfterSeconds };
  }
}
