import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LifecycleService } from '../../../src/modules/rides/services/lifecycle/lifecycle.service.js';
import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';
import { RequestExpiryJob } from '../../../src/modules/rides/jobs/request-expiry.job.js';
import { StatusService } from '../../../src/modules/drivers/services/status/status.service.js';
import { MatchingService } from '../../../src/modules/matching/services/matching.service.js';
import { RIDE_EVENT_CATALOG } from '../../../src/modules/rides/events/catalog.js';
import { PricingMetrics, PricingService } from '../../../src/modules/pricing/index.js';
import { VehicleEligibilityService } from '../../../src/modules/vehicles/services/vehicle-eligibility.service.js';
import { vehicleConfig } from '../../../src/config/vehicle/vehicle.config.js';
import { rideConfig } from '../../../src/config/ride/index.js';
import { resolveDeliveryPresentation } from '../../../src/modules/notifications/policies/notification-priority.policy.js';
import { Decimal } from '../../../src/modules/rides/types/index.js';

describe('Multi-offer revocation, offline release, and concurrency cap', () => {
  it('LifecycleService.acceptRideRequest revokes losing drivers, releases other offers of winner, and re-dispatches them', async () => {
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    const redispatched: string[] = [];

    const rides = new Map<string, Record<string, unknown>>();
    const activeRideByDriver = new Map<string, string>();
    const requests = new Map<string, Record<string, unknown>>([
      [
        'req-won',
        {
          id: 'req-won',
          status: 'SEARCHING',
          customerId: 'cust-won',
          vehicleTypeId: 'vt-1',
          pickupLat: 17.36,
          pickupLng: 78.52,
          estimatedDistanceKm: 5,
          estimatedDurationMin: 12,
          paymentMethod: 'UPI',
        },
      ],
    ]);

    const futureExpiry = new Date(Date.now() + 30_000);
    const pendingWon = [
      {
        id: 'dsp-won-1',
        requestId: 'req-won',
        driverId: 'drv-win',
        response: 'PENDING',
        expiresAt: futureExpiry,
      },
      {
        id: 'dsp-won-2',
        requestId: 'req-won',
        driverId: 'drv-lose',
        response: 'PENDING',
        expiresAt: futureExpiry,
      },
    ];
    const pendingOtherForWinner = [
      { id: 'dsp-other-1', requestId: 'req-other-1', driverId: 'drv-win', expiresAt: null },
      { id: 'dsp-other-2', requestId: 'req-other-2', driverId: 'drv-win', expiresAt: null },
    ];

    const dispatchRepo = {
      async lockActionableOffer(requestId: string, driverId: string) {
        return pendingWon.find((d) => d.requestId === requestId && d.driverId === driverId) ?? null;
      },
      async findPendingOffersForRequest(requestId: string, excludeDriverId?: string) {
        return pendingWon.filter(
          (d) => d.requestId === requestId && (!excludeDriverId || d.driverId !== excludeDriverId),
        );
      },
      async resolveOffers() {},
      async cancelPendingOffersForDriver(driverId: string, excludeRequestId?: string) {
        return pendingOtherForWinner.filter(
          (d) => d.driverId === driverId && d.requestId !== excludeRequestId,
        );
      },
    };

    const vehicleEligibility = new VehicleEligibilityService(
      {
        async findById(id: string) {
          return {
            id,
            isActive: true,
            currentDriverId: 'drv-win',
            vehicleTypeId: 'vt-1',
            verificationStatus: 'VERIFIED',
          };
        },
      } as never,
      {
        async findActiveForDriver() {
          return { driverId: 'drv-win', vehicleId: 'veh-win', status: 'ACTIVE' };
        },
      } as never,
      {
        async findByVehicleId() {
          return vehicleConfig.requiredDocumentTypes.map((documentType) => ({
            documentType,
            verificationStatus: 'VERIFIED',
            expiresAt: null,
          }));
        },
      } as never,
    );

    const lifecycle = new LifecycleService(
      {
        async lockForUpdate(id: string) {
          return rides.get(id) ?? null;
        },
        async findActiveByDriver(driverId: string) {
          const rid = activeRideByDriver.get(driverId);
          return rid ? (rides.get(rid) ?? null) : null;
        },
        async create(input: Record<string, unknown>) {
          const id = `ride-${rides.size + 1}`;
          const row = { id, status: 'ACCEPTED', ...input };
          rides.set(id, row);
          activeRideByDriver.set(input.driverId as string, id);
          return row;
        },
      } as never,
      {
        async findStops() {
          return [];
        },
        async lockForUpdate(id: string) {
          return requests.get(id) ?? null;
        },
        async claimForMatch(id: string) {
          const req = requests.get(id);
          if (!req || req.status !== 'SEARCHING') return false;
          requests.set(id, { ...req, status: 'MATCHED' });
          return true;
        },
      } as never,
      { async record() {} } as never,
      dispatchRepo as never,
      { async verify() {} } as never,
      { async assertAllowed() {}, async recordFailure() {}, async clear() {} } as never,
      new PricingService(
        {
          async findActiveRule() {
            return null;
          },
          async findBestActiveRule() {
            return null;
          },
          async findById() {
            return null;
          },
        } as never,
        new PricingMetrics(),
      ),
      {} as never,
      {
        async create(f: { rideId: string }) {
          return f;
        },
      } as never,
      { async processCancellation() {} } as never,
      {
        async recordTripPayment() {
          return [];
        },
      } as never,
      {
        async getStatus() {
          return { status: 'ONLINE' };
        },
        async updateStatus() {},
      } as never,
      {
        async findById(driverId: string) {
          return { id: driverId, userId: `usr-${driverId}`, paymentModel: 'COMMISSION' };
        },
      } as never,
      {
        async getLocation() {
          return null;
        },
      } as never,
      {
        async findById(id: string) {
          return {
            id,
            isActive: true,
            currentDriverId: 'drv-win',
            vehicleTypeId: 'vt-1',
            verificationStatus: 'VERIFIED',
          };
        },
      } as never,
      {
        async findActiveForDriver() {
          return { driverId: 'drv-win', vehicleId: 'veh-win', status: 'ACTIVE' };
        },
      } as never,
      vehicleEligibility,
      {
        async execute<T>(fn: (tx: unknown) => Promise<T>) {
          return fn({});
        },
      } as never,
      {
        async publish(evt: { type: string; data: Record<string, unknown> }) {
          published.push(evt);
        },
      } as never,
      { rideCompleted() {}, rideCancelled() {}, driverArriving() {} } as never,
      {
        tripDistance: {
          async add() {},
          async read() {
            return 0;
          },
          async reset() {},
        },
      } as never,
      {
        async hasSufficientBalance() {
          return true;
        },
        async deductInTx() {
          return { outcome: 'DEDUCTED' as const, amount: new Decimal(0), transaction: {} };
        },
      } as never,
      {
        async findActive() {
          return null;
        },
      } as never,
      { async ensureConversationForRide() {} } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        async dispatchNextBatch(reqId: string) {
          redispatched.push(reqId);
          return 0;
        },
      } as never,
    );

    const { ride } = await lifecycle.acceptRideRequest({
      requestId: 'req-won',
      driverId: 'drv-win',
      vehicleId: 'veh-win',
    });
    assert.ok(ride);

    const cancelledEvents = published.filter(
      (evt) => evt.type === RIDE_EVENT_CATALOG.DISPATCH_CANCELLED,
    );
    assert.equal(cancelledEvents.length, 3);
    assert.deepEqual(
      cancelledEvents.map((e) => ({
        dispatchId: e.data.dispatchId,
        driverId: e.data.driverId,
        reason: e.data.reason,
      })),
      [
        { dispatchId: 'dsp-won-2', driverId: 'drv-lose', reason: 'MATCHED_OTHER' },
        { dispatchId: 'dsp-other-1', driverId: 'drv-win', reason: 'DRIVER_ACCEPTED_OTHER_RIDE' },
        { dispatchId: 'dsp-other-2', driverId: 'drv-win', reason: 'DRIVER_ACCEPTED_OTHER_RIDE' },
      ],
    );
    assert.deepEqual(redispatched, ['req-other-1', 'req-other-2']);
  });

  it('RideRequestService.cancelRequest emits DISPATCH_CANCELLED (CUSTOMER_CANCELLED) to pending drivers', async () => {
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    const reqService = new RideRequestService(
      {
        async lockForUpdate(id: string) {
          return {
            id,
            customerId: 'cust-1',
            status: 'SEARCHING',
            createdAt: new Date(),
            pricingSnapshot: null,
          };
        },
        async updateStatus(id: string, status: string) {
          return { id, status };
        },
      } as never,
      {} as never,
      {
        async findPendingOffersForRequest(requestId: string) {
          return [
            { id: 'dsp-a', requestId, driverId: 'drv-1', expiresAt: null },
            { id: 'dsp-b', requestId, driverId: 'drv-2', expiresAt: null },
          ];
        },
        async cancelAllPendingForRequest() {},
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        async execute<T>(fn: (tx: unknown) => Promise<T>) {
          return fn({});
        },
      } as never,
      {
        async publish(evt: { type: string; data: Record<string, unknown> }) {
          published.push(evt);
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await reqService.cancelRequest('req-cancel-1', 'cust-1');
    const cancelled = published.filter((e) => e.type === RIDE_EVENT_CATALOG.DISPATCH_CANCELLED);
    assert.equal(cancelled.length, 2);
    assert.deepEqual(
      cancelled.map((e) => ({ driverId: e.data.driverId, reason: e.data.reason })),
      [
        { driverId: 'drv-1', reason: 'CUSTOMER_CANCELLED' },
        { driverId: 'drv-2', reason: 'CUSTOMER_CANCELLED' },
      ],
    );
  });

  it('RequestExpiryJob cancels pending dispatches and emits DISPATCH_CANCELLED (REQUEST_EXPIRED)', async () => {
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    const updatedDispatchIds: string[] = [];

    const tx = {
      rideRequest: {
        async updateMany() {
          return { count: 1 };
        },
      },
      rideDispatch: {
        async findMany() {
          return [{ id: 'dsp-exp-1', driverId: 'drv-exp', requestId: 'req-exp-1' }];
        },
        async updateMany(args: { where: { id: { in: string[] } } }) {
          updatedDispatchIds.push(...args.where.id.in);
          return { count: 1 };
        },
      },
    };

    const job = new RequestExpiryJob(
      {
        client: {
          rideRequest: {
            async findMany() {
              return [{ id: 'req-exp-1', customerId: 'cust-exp' }];
            },
          },
        },
      } as never,
      {
        lock: {
          async acquire() {
            return 'lock-tok';
          },
          async release() {},
        },
      } as never,
      {
        async execute<T>(fn: (t: unknown) => Promise<T>) {
          return fn(tx);
        },
      } as never,
      {
        async publish(evt: { type: string; data: Record<string, unknown> }) {
          published.push(evt);
        },
      } as never,
    );

    const expired = await job.run();
    assert.equal(expired, 1);
    assert.deepEqual(updatedDispatchIds, ['dsp-exp-1']);
    const cancelEvt = published.find((e) => e.type === RIDE_EVENT_CATALOG.DISPATCH_CANCELLED);
    assert.ok(cancelEvt);
    assert.equal(cancelEvt?.data.driverId, 'drv-exp');
    assert.equal(cancelEvt?.data.reason, 'REQUEST_EXPIRED');
  });

  it('StatusService.setOffline cancels pending driver offers, emits DRIVER_OFFLINE, and re-dispatches them', async () => {
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    const redispatched: string[] = [];

    const statusService = new StatusService(
      {
        async lockForUpdate() {
          return { id: 'drv-1' };
        },
        async updateAvailability() {},
      } as never,
      {
        async getStatus() {
          return { status: 'ONLINE' };
        },
        async updateStatus(_id: string, status: string) {
          return { status };
        },
      } as never,
      {
        async findActiveShift() {
          return { id: 'shift-1' };
        },
        async endShift() {},
      } as never,
      {} as never,
      {} as never,
      {
        async execute<T>(fn: (tx: unknown) => Promise<T>) {
          return fn({});
        },
      } as never,
      {
        async publish(evt: { type: string; data: Record<string, unknown> }) {
          published.push(evt);
        },
      } as never,
      { driverOffline() {} } as never,
      { async forgetDriverPosition() {} } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        async cancelPendingOffersForDriver(driverId: string) {
          return [
            { id: 'dsp-off-1', driverId, requestId: 'req-off-1', expiresAt: null },
            { id: 'dsp-off-2', driverId, requestId: 'req-off-2', expiresAt: null },
          ];
        },
      } as never,
      {
        async dispatchNextBatch(reqId: string) {
          redispatched.push(reqId);
          return 0;
        },
      } as never,
    );

    await statusService.setOffline('drv-1');
    const cancelled = published.filter((e) => e.type === RIDE_EVENT_CATALOG.DISPATCH_CANCELLED);
    assert.equal(cancelled.length, 2);
    assert.equal(cancelled[0]?.data.reason, 'DRIVER_OFFLINE');
    assert.deepEqual(redispatched, ['req-off-1', 'req-off-2']);
  });

  it('MatchingService caps concurrent pending offers per driver at maxConcurrentOffersPerDriver', async () => {
    const maxCap = rideConfig.maxConcurrentOffersPerDriver;
    const saturatedOffers = Array.from({ length: maxCap }, () => ({ driverId: 'drv-full' }));
    const openSlotOffers = Array.from({ length: Math.max(0, maxCap - 1) }, () => ({
      driverId: 'drv-room',
    }));

    const matching = new MatchingService(
      {
        client: {
          driver: {
            async findMany() {
              return [{ id: 'drv-full' }, { id: 'drv-room' }];
            },
          },
          rideDispatch: {
            async findMany() {
              return [...saturatedOffers, ...openSlotOffers];
            },
          },
        },
      } as never,
      {
        async findNearbyDrivers() {
          return {
            outcome: 'ok',
            drivers: [
              { driverId: 'drv-full', distanceMeters: 200 },
              { driverId: 'drv-room', distanceMeters: 400 },
            ],
          };
        },
      } as never,
      {
        async check() {
          return { eligible: true };
        },
      } as never,
    );

    const candidates = await matching.findEligibleCandidates(
      { latitude: 17.36, longitude: 78.52 },
      [],
      5,
    );
    assert.deepEqual(
      candidates.map((c) => c.driverId),
      ['drv-room'],
    );
  });

  it('NotificationPriorityPolicy configures RIDE_OFFER on ride-offer-v2 with custom ringtone resource', () => {
    const presentation = resolveDeliveryPresentation('RIDE_OFFER');
    assert.equal(presentation.channelId, 'ride-offer-v2');
    assert.equal(presentation.sound, 'ride_incoming_bell');
    assert.equal(presentation.ttlMs, 45_000);
  });
});
