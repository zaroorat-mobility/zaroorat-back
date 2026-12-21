import { EventPublisher } from '@core/events';
import { RedisService } from '@core/cache';
import { logger } from '@shared/logger/index.js';
import { NotificationService } from '@modules/notifications';
import type { OtpDeliveryJobData } from '@/jobs/producers/index.js';
import { authEvent } from '../events';
import { OtpRepository } from '../repositories/otp.repository';
import { OtpMetrics } from '../metrics';
export interface OtpDeliveryResult {
  delivered: boolean;
  provider: string;
}
export class OtpDeliveryRetryableError extends Error {
  constructor(
    message: string,
    readonly provider: string,
  ) {
    super(message);
    this.name = 'OtpDeliveryRetryableError';
  }
}
export class OtpDeliveryJob {
  constructor(
    private readonly notificationService: NotificationService,
    private readonly otpRepository: OtpRepository,
    private readonly otpMetrics: OtpMetrics,
    private readonly eventPublisher: EventPublisher,
    private readonly redisService: RedisService,
  ) {}
  async run(data: OtpDeliveryJobData): Promise<OtpDeliveryResult> {
    const startedAt = performance.now();
    const { login } = data;
    if (data.purpose === 'LOGIN' && !login) {
      logger.info({ challengeId: data.challengeId }, '[OTP] skipped pre-isolation login job');
      return { delivered: false, provider: 'none' };
    }
    const delivery = login
      ? await this.notificationService.sendLoginOtp(
          data.phoneNumber,
          data.code,
          login.template,
          () =>
            this.redisService.otp.claimLoginDelivery(login.app, data.phoneNumber, data.challengeId),
        )
      : await this.notificationService.sendOtp(
          data.phoneNumber,
          data.code,
          data.userType != null ? { userType: data.userType } : undefined,
        );
    const latencyMs = Math.round(performance.now() - startedAt);
    if (login) {
      logger.info(
        {
          challengeId: data.challengeId,
          requestId: login.requestId,
          app: login.app,
          platform: login.platform,
          templateMode: login.template.mode,
          outcome: delivery ? (delivery.accepted ? 'accepted' : 'rejected') : 'skipped',
          provider: delivery?.provider,
          retryable: delivery?.retryable,
          latencyMs,
        },
        '[OTP] login SMS delivery',
      );
    }
    if (!delivery) return { delivered: false, provider: 'none' };
    if (delivery.accepted) {
      await this.otpRepository.recordDelivery(data.challengeId, 'sent', {
        provider: delivery.provider,
        latencyMs,
        ...(delivery.providerRef != null ? { providerRef: delivery.providerRef } : {}),
      });
      this.otpMetrics.sent({ provider: delivery.provider, latencyMs });
      await this.eventPublisher.publish(
        authEvent('auth.otp.sent', {
          data: {
            phoneNumber: data.phoneNumber,
            purpose: data.purpose,
            provider: delivery.provider,
            providerRef: delivery.providerRef ?? null,
          },
        }),
      );
      return { delivered: true, provider: delivery.provider };
    }
    this.otpMetrics.providerFailure({
      provider: delivery.provider,
      result: delivery.retryable ? 'retryable' : 'terminal',
    });
    if (delivery.retryable) {
      if (login)
        await this.redisService.otp.releaseLoginDelivery(data.phoneNumber, data.challengeId);
      this.otpMetrics.retry({ provider: delivery.provider });
      throw new OtpDeliveryRetryableError(
        delivery.error ?? 'provider rejected the message',
        delivery.provider,
      );
    }
    await this.otpRepository.recordDelivery(data.challengeId, 'failed', {
      provider: delivery.provider,
      latencyMs,
      failureReason: delivery.error ?? 'delivery_rejected',
    });
    logger.warn(
      { challengeId: data.challengeId, provider: delivery.provider, retryable: false },
      '[OTP] delivery permanently rejected by provider',
    );
    return { delivered: false, provider: delivery.provider };
  }
  async markExhausted(challengeId: string, reason: string): Promise<void> {
    await this.otpRepository.recordDelivery(challengeId, 'failed', {
      failureReason: `delivery_exhausted: ${reason}`,
    });
    this.otpMetrics.deliveryExhausted();
    logger.error({ challengeId }, '[OTP] delivery exhausted every attempt');
  }
}
