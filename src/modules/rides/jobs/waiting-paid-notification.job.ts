import type { RedisService } from '@core/cache/RedisService.js';
import { RedisKeys } from '@core/cache/keys.js';
import type { EventEnvelope, EventPublisher } from '@core/events';
import type { NotificationRepository } from '@modules/notifications/repositories/notification.repository.js';
import { resolveNotificationPriority } from '@modules/notifications/policies/notification-priority.policy.js';
import { logger } from '@shared/logger/index.js';
import { RIDE_EVENT_CATALOG, rideEvent } from '../events/catalog.js';
import { writeNotificationPlan, type WriteOutcome } from '../consumers/ride-notification.writer.js';
import {
  resolveAuthoritativeWaitingSummary,
  type RideInput,
  type RideRequestInput,
} from '../presenters/ride-client.presenter.js';
import type { RideRepository } from '../repositories/ride.repository.js';

const PAID_NOTIFIED_TTL_SECONDS = 86_400;

export interface WaitingPaidJobData {
  rideId?: string;
}

/**
 * Transitions customers once from free waiting to paid waiting when a driver
 * remains at `DRIVER_ARRIVED` past the ride's configured `freeWaitingMin`.
 *
 * Runs both as a one-shot delayed job scheduled at arrival (`data.rideId`) and
 * as a minute-level fallback sweep. Postgres unique `notifications.idempotency_key`
 * guarantees at most one customer push notification and one `ride.waiting.paid_started`
 * outbox broadcast even if delayed and cron executions race or Redis resets.
 */
export class WaitingPaidNotificationJob {
  protected writePlan = writeNotificationPlan;

  constructor(
    private readonly rideRepository: RideRepository,
    private readonly notificationRepository: NotificationRepository,
    private readonly eventPublisher: EventPublisher,
    private readonly redisService?: RedisService,
  ) {}

  async run(now: Date = new Date(), data?: unknown): Promise<number> {
    const rideId =
      data && typeof data === 'object' && typeof (data as WaitingPaidJobData).rideId === 'string'
        ? (data as WaitingPaidJobData).rideId!.trim()
        : '';

    const rides = rideId
      ? await this.loadSingleRide(rideId)
      : await this.rideRepository.findDriverArrivedWaitingRides(200);

    let notifiedCount = 0;
    const nowMs = now.getTime();

    for (const rawRide of rides) {
      const ride = rawRide as unknown as RideInput;
      if (!ride?.id || ride.status !== 'DRIVER_ARRIVED' || !ride.arrivedAt || !ride.customerId) {
        continue;
      }

      const req = (ride.request ?? null) as RideRequestInput | null;
      const summary = resolveAuthoritativeWaitingSummary(req, ride, nowMs);
      if (!summary.isPaidWaiting || !summary.policy?.enabled || summary.policy.perMinute <= 0) {
        continue;
      }

      const dedupeKey = RedisKeys.rideWaitingPaidNotified(ride.id);
      const cachedFlag = await this.safeRedisGet(dedupeKey);
      if (cachedFlag === '1') {
        continue;
      }

      const occurredAt = now.toISOString();
      const eventData: Record<string, unknown> = {
        rideId: ride.id,
        arrivedAt: ride.arrivedAt,
        freeWaitingMin: summary.policy.freeMinutes,
        waitingPerMin: summary.policy.perMinute,
        maxWaitingCharge: summary.policy.maxCharge,
      };
      const envelope: EventEnvelope = {
        eventId: `${ride.id}:${RIDE_EVENT_CATALOG.WAITING_PAID_STARTED}`,
        type: RIDE_EVENT_CATALOG.WAITING_PAID_STARTED,
        version: 1,
        envelopeVersion: 1,
        occurredAt,
        producer: 'rides',
        subject: { userId: ride.customerId },
        correlation: { requestId: null, sessionId: null },
        data: eventData,
      };

      const priority = resolveNotificationPriority(RIDE_EVENT_CATALOG.WAITING_PAID_STARTED);
      const idempotencyKey = `${ride.id}:${RIDE_EVENT_CATALOG.WAITING_PAID_STARTED}:${ride.customerId}:PUSH`;
      const perMinStr = Number.isInteger(summary.policy.perMinute)
        ? String(summary.policy.perMinute)
        : summary.policy.perMinute.toFixed(2);
      const maxStr =
        summary.policy.maxCharge != null
          ? ` (up to ₹${Number.isInteger(summary.policy.maxCharge) ? summary.policy.maxCharge : summary.policy.maxCharge.toFixed(2)})`
          : '';

      const outcome: WriteOutcome = await this.writePlan(
        envelope,
        {
          audience: 'customer',
          deliveryClass: priority.deliveryClass,
          bullMqPriority: priority.bullMqPriority,
          input: {
            userId: ride.customerId,
            category: 'TRANSACTIONAL',
            priority: priority.prismaPriority,
            eventKey: RIDE_EVENT_CATALOG.WAITING_PAID_STARTED,
            idempotencyKey,
            title: 'Free waiting time ended',
            body: `Paid waiting of ₹${perMinStr}/min has started${maxStr}. Please meet your driver.`,
            data: {
              v: '1',
              type: RIDE_EVENT_CATALOG.WAITING_PAID_STARTED,
              eventType: RIDE_EVENT_CATALOG.WAITING_PAID_STARTED,
              eventId: envelope.eventId,
              timestamp: occurredAt,
              category: priority.deliveryClass,
              rideId: ride.id,
              freeWaitingMin: String(summary.policy.freeMinutes),
              waitingPerMin: String(summary.policy.perMinute),
            },
            referenceType: 'RIDE',
            referenceId: ride.id,
            channel: 'PUSH',
          },
        },
        this.notificationRepository,
      );

      await this.safeRedisSet(dedupeKey, '1', PAID_NOTIFIED_TTL_SECONDS);

      if (outcome.kind === 'duplicate') {
        continue;
      }

      try {
        await this.eventPublisher.publish(
          rideEvent(RIDE_EVENT_CATALOG.WAITING_PAID_STARTED, ride.customerId, eventData),
        );
      } catch (err) {
        logger.warn(
          { err, rideId: ride.id, customerId: ride.customerId },
          '[rides] failed to publish paid-waiting realtime event',
        );
      }

      notifiedCount += 1;
    }

    return notifiedCount;
  }

  private async loadSingleRide(rideId: string) {
    if (!rideId) return [];
    const ride = await this.rideRepository.findById(rideId);
    return ride ? [ride] : [];
  }

  private async safeRedisGet(key: string): Promise<string | null> {
    try {
      const client = this.redisService?.provider?.client;
      if (!client || typeof client.get !== 'function') return null;
      return await client.get(key);
    } catch {
      return null;
    }
  }

  private async safeRedisSet(key: string, value: string, ttlSec: number): Promise<void> {
    try {
      const client = this.redisService?.provider?.client;
      if (!client || typeof client.set !== 'function') return;
      await client.set(key, value, 'EX', ttlSec, 'NX');
    } catch {
      // Redis cache failure must never block durable notifications
    }
  }
}
