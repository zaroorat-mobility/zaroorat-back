import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LifecycleService } from '../../../src/modules/rides/services/lifecycle/lifecycle.service.js';
import {
  readPickupVerificationMeta,
  toDriverRideView,
} from '../../../src/modules/rides/presenters/ride-client.presenter.js';
import {
  DriverNotAtLocationError,
  RidePinInvalidError,
} from '../../../src/modules/rides/errors/ride.errors.js';

function createInMemoryRedis() {
  const kv = new Map<string, string>();
  const client = {
    get: async (k: string) => kv.get(k) ?? null,
    set: async (k: string, v: string) => {
      kv.set(k, v);
      return 'OK';
    },
    del: async (k: string) => {
      kv.delete(k);
      return 1;
    },
    keys: async () => [...kv.keys()],
  };
  return {
    provider: { client },
    tripDistance: { reset: async () => undefined, read: async () => 0 },
  };
}

function buildLifecycleWorld(opts?: {
  pickupLat?: number;
  pickupLng?: number;
  initialLoc?: {
    latitude: number;
    longitude: number;
    accuracyMeters: number | null;
    recordedAt: Date;
    isMockLocation?: boolean;
  };
}) {
  const pickupLat = opts?.pickupLat ?? 12.9716;
  const pickupLng = opts?.pickupLng ?? 77.5946;
  const rides = new Map<string, Record<string, unknown>>();
  const statusEventsByRide = new Map<string, Record<string, unknown>[]>();
  const redis = createInMemoryRedis();

  let driverLoc = opts?.initialLoc ?? {
    latitude: pickupLat,
    longitude: pickupLng,
    accuracyMeters: 10,
    recordedAt: new Date(),
  };

  rides.set('ride-1', {
    id: 'ride-1',
    rideCode: 'ZRT_1001',
    requestId: 'req-1',
    customerId: 'cust-1',
    driverId: 'drv-1',
    status: 'ACCEPTED',
    acceptedAt: new Date(),
    arrivedAt: null,
    startedAt: null,
  });
  statusEventsByRide.set('ride-1', []);

  const requestRow = {
    id: 'req-1',
    customerId: 'cust-1',
    pickupLat,
    pickupLng,
    dropLat: 13.0358,
    dropLng: 77.597,
    status: 'MATCHED',
  };

  const service = new LifecycleService(
    {
      lockForUpdate: async (id: string) => (rides.get(id) ? { ...rides.get(id)! } : null),
      findById: async (id: string) => {
        const r = rides.get(id);
        return r
          ? { ...r, request: requestRow, statusEvents: statusEventsByRide.get(id) ?? [] }
          : null;
      },
      updateStatusIf: async (
        id: string,
        expected: string,
        next: string,
        extra: Record<string, unknown> = {},
      ) => {
        const cur = rides.get(id);
        if (!cur || cur.status !== expected) return false;
        rides.set(id, { ...cur, ...extra, status: next });
        return true;
      },
      findStops: async () => [],
    } as never,
    {
      lockForUpdate: async () => requestRow,
      findById: async () => requestRow,
      findStops: async () => [],
    } as never,
    {
      record: async (evt: { rideId: string; toStatus: string; reason?: string | null }) => {
        const row = { id: `evt-${Date.now()}`, ...evt, createdAt: new Date() };
        const arr = statusEventsByRide.get(evt.rideId) ?? [];
        arr.push(row);
        statusEventsByRide.set(evt.rideId, arr);
        return row;
      },
    } as never,
    {} as never,
    {
      verify: async (_custId: string, pin: string) => {
        if (pin !== '4827') throw new RidePinInvalidError();
      },
    } as never,
    {
      assertAllowed: async () => undefined,
      recordFailure: async () => undefined,
      clear: async () => undefined,
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { getLocation: async () => driverLoc } as never,
    {} as never,
    {} as never,
    {} as never,
    { execute: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) } as never,
    { publish: async () => undefined } as never,
    { record: () => undefined, rideStarted: () => undefined } as never,
    redis as never,
    {} as never,
    {} as never,
    {} as never,
  );

  return {
    pickupLat,
    pickupLng,
    service,
    rides,
    statusEventsByRide,
    redis,
    setDriverLoc: (next: typeof driverLoc) => {
      driverLoc = next;
    },
    presentRide: async (id: string) => {
      const r = rides.get(id);
      const meta = await readPickupVerificationMeta(redis, id);
      return toDriverRideView(
        r
          ? ({ ...r, request: requestRow, statusEvents: statusEventsByRide.get(id) ?? [] } as never)
          : null,
        null,
        { pickupVerificationMeta: meta },
      );
    },
  };
}

describe('Phase 5: Authoritative pickup verification backend contract', () => {
  it('marks pickupVerification VERIFIED with real arrival distance after standard arrival and in-zone start', async () => {
    const world = buildLifecycleWorld();
    await world.service.markDriverArrived('ride-1', 'drv-1');

    // Invalid PIN failure must NOT corrupt verification or start ride
    await assert.rejects(
      () => world.service.startRide('ride-1', 'drv-1', '0000'),
      (e: unknown) => e instanceof RidePinInvalidError,
    );
    assert.equal(world.rides.get('ride-1')?.status, 'DRIVER_ARRIVED');

    // Valid PIN start inside pickup geofence (within ~22m)
    world.setDriverLoc({
      latitude: world.pickupLat + 0.0002,
      longitude: world.pickupLng,
      accuracyMeters: 8,
      recordedAt: new Date(),
    });
    const started = await world.service.startRide('ride-1', 'drv-1', '4827');
    assert.equal(started.status, 'IN_PROGRESS');

    const presented = await world.presentRide('ride-1');
    const pv = presented?.pickupVerification as Record<string, unknown>;
    assert.equal(pv.verified, true);
    assert.equal(pv.startedInPickupZone, true);
    assert.equal(pv.status, 'VERIFIED');
    assert.equal(pv.method, 'STANDARD_ARRIVAL');
    assert.ok(pv.verifiedAt != null);
    assert.equal(typeof pv.distanceMeters, 'number');
    assert.equal(pv.exceptionReasonCode, null);
  });

  it('keeps narrower verified claim when start fix is unavailable, and marks OUTSIDE_ZONE when driver moved outside geofence', async () => {
    // Case A: standard arrival inside zone, stale/unavailable GPS at start -> verified with startedInPickupZone=null
    const worldA = buildLifecycleWorld();
    await worldA.service.markDriverArrived('ride-1', 'drv-1');
    worldA.setDriverLoc({
      latitude: worldA.pickupLat,
      longitude: worldA.pickupLng,
      accuracyMeters: 120, // imprecise at start time -> ignored safely without guessing
      recordedAt: new Date(),
    });
    await worldA.service.startRide('ride-1', 'drv-1', '4827');
    const pvA = (await worldA.presentRide('ride-1'))?.pickupVerification as Record<string, unknown>;
    assert.equal(pvA.verified, true);
    assert.equal(pvA.startedInPickupZone, null);
    assert.equal(pvA.status, 'VERIFIED');
    assert.equal(pvA.method, 'STANDARD_ARRIVAL');

    // Case B: standard arrival inside zone, then driver drives 450m away before PIN entry -> OUTSIDE_ZONE
    const worldB = buildLifecycleWorld();
    await worldB.service.markDriverArrived('ride-1', 'drv-1');
    worldB.setDriverLoc({
      latitude: worldB.pickupLat + 0.004, // ~445m outside 100m pickup radius
      longitude: worldB.pickupLng,
      accuracyMeters: 10,
      recordedAt: new Date(),
    });
    const startedOutside = await worldB.service.startRide('ride-1', 'drv-1', '4827');
    assert.equal(startedOutside.status, 'IN_PROGRESS'); // PIN still starts legitimate trip!
    const pvB = (await worldB.presentRide('ride-1'))?.pickupVerification as Record<string, unknown>;
    assert.equal(pvB.verified, false);
    assert.equal(pvB.startedInPickupZone, false);
    assert.equal(pvB.status, 'OUTSIDE_ZONE');
    assert.equal(pvB.method, 'STANDARD_ARRIVAL');
  });

  it('marks EXCEPTION when driver used arrive-exception and never fabricates distance', async () => {
    const world = buildLifecycleWorld({
      initialLoc: {
        latitude: 12.9716 + 0.0018, // ~200m outside standard 100m, within exception band
        longitude: 77.5946,
        accuracyMeters: 12,
        recordedAt: new Date(),
      },
    });

    await assert.rejects(
      () => world.service.markDriverArrived('ride-1', 'drv-1'),
      (e: unknown) => e instanceof DriverNotAtLocationError,
    );

    await world.service.markDriverArrivedException('ride-1', 'drv-1', {
      reasonCode: 'GATE_BLOCKED',
      note: 'Society gate closed',
    });
    await world.service.startRide('ride-1', 'drv-1', '4827');

    const presented = await world.presentRide('ride-1');
    const pv = presented?.pickupVerification as Record<string, unknown>;
    assert.equal(pv.verified, false);
    assert.equal(pv.status, 'EXCEPTION');
    assert.equal(pv.method, 'EXCEPTION');
    assert.equal(pv.distanceMeters, null);
    assert.equal(pv.exceptionReasonCode, 'GATE_BLOCKED');
  });

  it('returns UNKNOWN and never treats PIN start alone as verified when DRIVER_ARRIVED status event is missing', () => {
    const viewWithoutStatusEvents = toDriverRideView(
      {
        id: 'ride-no-ev',
        rideCode: 'ZRT_2002',
        status: 'IN_PROGRESS',
        paymentMethod: 'CASH',
        paymentStatus: 'PENDING',
        arrivedAt: new Date(),
        startedAt: new Date(),
      } as never,
      null,
      null,
    );
    const pv = viewWithoutStatusEvents?.pickupVerification as Record<string, unknown>;
    assert.equal(pv.verified, false);
    assert.equal(pv.startedInPickupZone, null);
    assert.equal(pv.status, 'UNKNOWN');
    assert.equal(pv.method, 'UNKNOWN');
    assert.equal(pv.verifiedAt, null);
    assert.equal(pv.distanceMeters, null);
  });
});
