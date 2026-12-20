import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  evaluateWaitingChargeBreakdown,
  PricingService,
} from '../../../src/modules/pricing/services/pricing.service.js';
import {
  resolveAuthoritativeWaitingSummary,
  resolveNormalizedWaitingPolicy,
  resolveRideWaitingPolicy,
  toClientRideView,
  type RideInput,
  type RideRequestInput,
} from '../../../src/modules/rides/presenters/ride-client.presenter.js';
import { WaitingPaidNotificationJob } from '../../../src/modules/rides/jobs/waiting-paid-notification.job.js';
import { RideRealtimeConsumer } from '../../../src/modules/rides/consumers/ride-realtime.consumer.js';
import { RIDE_EVENT_CATALOG } from '../../../src/modules/rides/events/catalog.js';
import { SOCKET_EVENT } from '../../../src/modules/realtime/events.js';

describe('Waiting policy, snapshot immutability, caps, and realtime contracts', () => {
  it('evaluateWaitingChargeBreakdown enforces disabled flag, flooring, and max cap', () => {
    const disabled = evaluateWaitingChargeBreakdown({
      waitingMinutes: 15,
      freeWaitingMin: 3,
      perWaitingMinute: 5,
      waitingEnabled: false,
      maxWaitingCharge: 20,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.billableWaitingMin, 0);
    assert.equal(disabled.waitingCharge, 0);
    assert.equal(disabled.maxChargeReached, false);

    const uncapped = evaluateWaitingChargeBreakdown({
      waitingMinutes: 5,
      freeWaitingMin: 3,
      perWaitingMinute: 3,
      waitingEnabled: true,
      maxWaitingCharge: 20,
    });
    assert.equal(uncapped.billableWaitingMin, 2);
    assert.equal(uncapped.waitingCharge, 6);
    assert.equal(uncapped.maxChargeReached, false);

    const capped = evaluateWaitingChargeBreakdown({
      waitingMinutes: 15,
      freeWaitingMin: 3,
      perWaitingMinute: 3,
      waitingEnabled: true,
      maxWaitingCharge: 20,
    });
    assert.equal(capped.billableWaitingMin, 12);
    assert.equal(capped.waitingCharge, 20);
    assert.equal(capped.maxChargeReached, true);
  });

  it('prefers booked pricingSnapshot over edited live pricingRule for active rides', () => {
    const req: RideRequestInput = {
      serviceType: 'INSTANT',
      quotedFare: 127,
      boostAmount: 0,
      pricingSnapshot: {
        serviceType: 'INSTANT',
        rateCard: {
          freeWaitingMin: 3,
          perWaitingMinute: 2,
          waitingEnabled: true,
          maxWaitingCharge: 12,
        },
      },
      // Admin later edited live PricingRule to ₹10/min and 1 min free
      pricingRule: {
        freeWaitingMin: 1,
        waitingPerMin: 10,
        waitingEnabled: true,
        maxWaitingCharge: null,
      },
    };
    const ride: RideInput = {
      id: 'ride-snap-1',
      status: 'DRIVER_ARRIVED',
      arrivedAt: '2026-12-16T10:00:00.000Z',
      request: req,
    };

    const normalized = resolveNormalizedWaitingPolicy(req, ride);
    assert.deepEqual(normalized, {
      enabled: true,
      freeMinutes: 3,
      perMinute: 2,
      maxCharge: 12,
    });
    assert.deepEqual(resolveRideWaitingPolicy(req, ride), {
      freeMinutes: 3,
      perMinute: 2,
    });
  });

  it('computes authoritative waiting states from 02:59 free through 04:00 billed to capped & stopped', () => {
    const arrivedMs = Date.parse('2026-12-16T10:00:00.000Z');
    const req: RideRequestInput = {
      serviceType: 'INSTANT',
      quotedFare: 127,
      boostAmount: 0,
      pricingSnapshot: {
        serviceType: 'INSTANT',
        rateCard: {
          freeWaitingMin: 3,
          perWaitingMinute: 3,
          waitingEnabled: true,
          maxWaitingCharge: 6,
        },
      },
    };
    const waitingRide: RideInput = {
      id: 'ride-wait-1',
      status: 'DRIVER_ARRIVED',
      arrivedAt: new Date(arrivedMs).toISOString(),
      // Simulates Prisma's NOT NULL DEFAULT 0 on pre-start rides
      waitTimeMin: 0,
      request: req,
    };
    const arrivedView = toClientRideView(waitingRide as never) as {
      waitTimeMin?: number | null;
      waiting?: ReturnType<typeof resolveAuthoritativeWaitingSummary>;
    };
    assert.equal(arrivedView.waitTimeMin, null);
    assert.notEqual(arrivedView.waiting?.status, 'STOPPED');

    const at259 = resolveAuthoritativeWaitingSummary(req, waitingRide, arrivedMs + 179_000);
    assert.equal(at259.status, 'FREE_WAITING');
    assert.equal(at259.freeRemainingSec, 1);
    assert.equal(at259.isPaidWaiting, false);
    assert.equal(at259.waitingCharge, 0);
    assert.equal(at259.estimatedTotalFare, 127);

    const at300 = resolveAuthoritativeWaitingSummary(req, waitingRide, arrivedMs + 180_000);
    assert.equal(at300.status, 'PAID_WAITING');
    assert.equal(at300.freeRemainingSec, 0);
    assert.equal(at300.isPaidWaiting, true);
    assert.equal(at300.waitingCharge, 0);
    assert.equal(at300.estimatedTotalFare, 127);

    const at400 = resolveAuthoritativeWaitingSummary(req, waitingRide, arrivedMs + 240_000);
    assert.equal(at400.status, 'PAID_WAITING');
    assert.equal(at400.billableWaitingMin, 1);
    assert.equal(at400.waitingCharge, 3);
    assert.equal(at400.estimatedTotalFare, 130);
    assert.equal(at400.maxChargeReached, false);

    const at700 = resolveAuthoritativeWaitingSummary(req, waitingRide, arrivedMs + 420_000);
    assert.equal(at700.billableWaitingMin, 4);
    assert.equal(at700.waitingCharge, 6);
    assert.equal(at700.maxChargeReached, true);
    assert.equal(at700.estimatedTotalFare, 133);

    // Completed ride uses persisted fare.totalFare & fare.waitingCharge without double-addition
    const completedRide: RideInput = {
      id: 'ride-wait-1',
      status: 'COMPLETED',
      arrivedAt: new Date(arrivedMs).toISOString(),
      startedAt: new Date(arrivedMs + 420_000).toISOString(),
      completedAt: new Date(arrivedMs + 900_000).toISOString(),
      waitTimeMin: 7,
      fare: {
        baseFare: 30,
        distanceFare: 97,
        timeFare: 0,
        waitingCharge: 6,
        totalFare: 133,
      },
      request: req,
    };
    const completedView = toClientRideView(completedRide as never) as {
      waitTimeMin?: number | null;
      waiting?: ReturnType<typeof resolveAuthoritativeWaitingSummary>;
    };
    assert.equal(completedView.waitTimeMin, 7);
    assert.equal(completedView.waiting?.status, 'STOPPED');
    assert.equal(completedView.waiting?.waitingCharge, 6);
    assert.equal(completedView.waiting?.baseFare, 127);
    assert.equal(completedView.waiting?.estimatedTotalFare, 133);
  });

  it('handles disabled, policy-unavailable, and malformed arrivedAt safely without fabricating charges', () => {
    const reqNoPolicy: RideRequestInput = { serviceType: 'INSTANT', quotedFare: 100 };
    const noPolicyRide: RideInput = {
      id: 'ride-nopol',
      status: 'DRIVER_ARRIVED',
      arrivedAt: '2026-12-16T10:00:00.000Z',
      request: reqNoPolicy,
    };
    const noPolSummary = resolveAuthoritativeWaitingSummary(
      reqNoPolicy,
      noPolicyRide,
      Date.parse('2026-12-16T10:10:00.000Z'),
    );
    assert.equal(noPolSummary.status, 'POLICY_UNAVAILABLE');
    assert.equal(noPolSummary.waitingCharge, null);
    assert.equal(noPolSummary.estimatedTotalFare, 100);

    const reqDisabled: RideRequestInput = {
      serviceType: 'INSTANT',
      quotedFare: 100,
      pricingRule: {
        freeWaitingMin: 3,
        waitingPerMin: 5,
        waitingEnabled: false,
        maxWaitingCharge: 20,
      },
    };
    const disabledSummary = resolveAuthoritativeWaitingSummary(
      reqDisabled,
      { ...noPolicyRide, request: reqDisabled },
      Date.parse('2026-12-16T10:10:00.000Z'),
    );
    assert.equal(disabledSummary.status, 'NO_CHARGE');
    assert.equal(disabledSummary.waitingCharge, 0);
    assert.equal(disabledSummary.isPaidWaiting, false);

    const malformed = resolveAuthoritativeWaitingSummary(
      reqDisabled,
      {
        id: 'ride-bad-ts',
        status: 'DRIVER_ARRIVED',
        arrivedAt: 'not-a-date',
        request: reqDisabled,
      },
      Date.parse('2026-12-16T10:10:00.000Z'),
    );
    assert.equal(malformed.elapsedSec, 0);
    assert.equal(malformed.waitingMinutes, 0);
  });

  it('PricingService.calculateFinalFare respects snapshot waitingEnabled=false and maxWaitingCharge cap', async () => {
    const emptyPricingRepo = {
      findBestActiveRule: async () => null,
      findById: async () => null,
    } as never;
    const pricingMetricsMock = { finalFareRuleMissing: () => undefined } as never;
    const service = new PricingService(emptyPricingRepo, pricingMetricsMock);

    const disabledFare = await service.calculateFinalFare({
      actualDistanceKm: 5,
      actualDurationMin: 12,
      vehicleTypeId: 'vt-1',
      waitingMinutes: 15,
      pricingSnapshot: {
        serviceType: 'INSTANT',
        rateCard: {
          baseFare: 30,
          minimumFare: 30,
          perKm: 10,
          perMinute: 1,
          freeWaitingMin: 2,
          perWaitingMinute: 5,
          waitingEnabled: false,
          maxWaitingCharge: 20,
          bookingFee: 0,
          platformFeePct: 0,
          platformFeeFlat: 0,
          taxRatePct: 0,
          commissionRatePct: 20,
        },
      } as never,
    });
    assert.equal(disabledFare.waitingCharge, 0);

    const cappedFare = await service.calculateFinalFare({
      actualDistanceKm: 5,
      actualDurationMin: 12,
      vehicleTypeId: 'vt-1',
      waitingMinutes: 15,
      pricingSnapshot: {
        serviceType: 'INSTANT',
        rateCard: {
          baseFare: 30,
          minimumFare: 30,
          perKm: 10,
          perMinute: 1,
          freeWaitingMin: 2,
          perWaitingMinute: 5,
          waitingEnabled: true,
          maxWaitingCharge: 18,
          bookingFee: 0,
          platformFeePct: 0,
          platformFeeFlat: 0,
          taxRatePct: 0,
          commissionRatePct: 20,
        },
      } as never,
    });
    assert.equal(cappedFare.waitingCharge, 18);
  });

  it('WaitingPaidNotificationJob notifies once when paid waiting begins and deduplicates retries', async () => {
    const arrivedMs = Date.parse('2026-12-16T10:00:00.000Z');
    const rideRow = {
      id: 'ride-job-1',
      customerId: 'cust-1',
      driverId: 'drv-1',
      status: 'DRIVER_ARRIVED',
      arrivedAt: new Date(arrivedMs),
      request: {
        serviceType: 'INSTANT',
        quotedFare: 120,
        pricingRule: {
          freeWaitingMin: 3,
          waitingPerMin: 2,
          waitingEnabled: true,
          maxWaitingCharge: 10,
        },
      },
    };
    const seenKeys = new Set<string>();
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    const redisKv = new Map<string, string>();
    const writtenPlans: Array<{
      userId: string;
      title?: string | null | undefined;
      body?: string | null | undefined;
      idempotencyKey: string;
    }> = [];
    class TestWaitingPaidJob extends WaitingPaidNotificationJob {
      constructor(...args: ConstructorParameters<typeof WaitingPaidNotificationJob>) {
        super(...args);
        this.writePlan = async (_env, plan) => {
          const isDup = seenKeys.has(plan.input.idempotencyKey);
          seenKeys.add(plan.input.idempotencyKey);
          if (isDup) return { kind: 'duplicate', notificationId: 'notif-1' };
          writtenPlans.push({
            userId: plan.input.userId,
            title: plan.input.title,
            body: plan.input.body,
            idempotencyKey: plan.input.idempotencyKey,
          });
          return { kind: 'enqueued', notificationId: 'notif-1', deliveryId: 'del-1' };
        };
      }
    }
    const job = new TestWaitingPaidJob(
      {
        findById: async () => rideRow as never,
        findDriverArrivedWaitingRides: async () => [rideRow as never],
      } as never,
      {} as never,
      {
        publish: async (evt: { type: string; data: Record<string, unknown> }) => {
          published.push(evt);
        },
      } as never,
      {
        provider: {
          client: {
            get: async (k: string) => redisKv.get(k) ?? null,
            set: async (k: string, v: string) => {
              redisKv.set(k, v);
              return 'OK';
            },
          },
        },
      } as never,
    );

    // During free wait (02:59) -> does not notify
    const duringFree = await job.run(new Date(arrivedMs + 179_000), { rideId: 'ride-job-1' });
    assert.equal(duringFree, 0);
    assert.equal(writtenPlans.length, 0);
    assert.equal(published.length, 0);

    // Exactly when free waiting ends (03:00) -> notifies once and publishes outbox event
    const atThreeMin = await job.run(new Date(arrivedMs + 180_000), { rideId: 'ride-job-1' });
    assert.equal(atThreeMin, 1);
    assert.equal(writtenPlans.length, 1);
    assert.equal(writtenPlans[0]?.userId, 'cust-1');
    assert.match(writtenPlans[0]?.body ?? '', /₹2\/min.*up to ₹10/);
    assert.equal(published.length, 1);
    assert.equal(published[0]?.type, RIDE_EVENT_CATALOG.WAITING_PAID_STARTED);

    // Subsequent cron sweep or duplicate trigger -> skipped via Redis & DB idempotency
    const secondRun = await job.run(new Date(arrivedMs + 240_000));
    assert.equal(secondRun, 0);
    redisKv.clear(); // Even after Redis eviction, DB unique key prevents re-notifying
    const afterRedisFlush = await job.run(new Date(arrivedMs + 300_000));
    assert.equal(afterRedisFlush, 0);
    assert.equal(writtenPlans.length, 1);
    assert.equal(published.length, 1);
  });

  it('RideRealtimeConsumer enriches DRIVER_ARRIVED, WAITING_PAID_STARTED, and STARTED socket events', async () => {
    const emitted: Array<{ room: unknown; event: string; payload: Record<string, unknown> }> = [];
    const arrivedAt = new Date('2026-12-16T10:00:00.000Z');
    const rideRow = {
      id: 'ride-rt-1',
      status: 'DRIVER_ARRIVED',
      driverId: 'drv-1',
      customerId: 'cust-1',
      arrivedAt,
      startedAt: null,
      waitTimeMin: null,
      paymentMethod: 'CASH',
      paymentStatus: 'PENDING',
      request: {
        serviceType: 'INSTANT',
        quotedFare: 127,
        boostAmount: 0,
        pricingRule: {
          freeWaitingMin: 3,
          waitingPerMin: 2,
          waitingEnabled: true,
          maxWaitingCharge: 10,
        },
      },
    };
    const consumer = new RideRealtimeConsumer(
      { on: () => () => undefined } as never,
      { findById: async () => rideRow } as never,
      {
        emitToRoom: (rm: unknown, env: { type: string; data: Record<string, unknown> }) => {
          emitted.push({ room: rm, event: env.type, payload: env.data });
        },
        closeRideRoom: async () => undefined,
      } as never,
    );

    await (
      consumer as unknown as {
        onRideEvent: (
          t: string,
          e: { eventId: string; occurredAt: string; data: Record<string, unknown> },
        ) => Promise<void>;
      }
    ).onRideEvent(RIDE_EVENT_CATALOG.WAITING_PAID_STARTED, {
      eventId: 'evt-1',
      occurredAt: new Date(arrivedAt.getTime() + 185_000).toISOString(),
      data: { rideId: 'ride-rt-1' },
    });

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.event, SOCKET_EVENT.WAITING_PAID_STARTED);
    assert.equal(emitted[0]?.payload.rideId, 'ride-rt-1');
    assert.deepEqual(emitted[0]?.payload.waitingPolicy, { freeMinutes: 3, perMinute: 2 });
    const waiting = emitted[0]?.payload.waiting as
      { policy?: { maxCharge?: number | null } } | undefined;
    assert.equal(waiting?.policy?.maxCharge, 10);
  });
});
