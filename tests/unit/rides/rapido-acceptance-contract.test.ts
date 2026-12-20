import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  resolveNavigationPhase,
  resolveRideTravelMode,
} from '../../../src/modules/drivers/services/location/location-pipeline.util.js';
import { resolveVehicleTravelMode } from '../../../src/shared/geo/road-route.util.js';
import { toClientRideView } from '../../../src/modules/rides/presenters/ride-client.presenter.js';
import { RoomAuthorizationService } from '../../../src/modules/realtime/room-authorization.service.js';
import { LifecycleService } from '../../../src/modules/rides/services/lifecycle/lifecycle.service.js';
import { RideEtaService } from '../../../src/modules/location/services/ride-eta.service.js';
import {
  DriverNotAtLocationError,
  RidePinInvalidError,
} from '../../../src/modules/rides/errors/ride.errors.js';

describe('Rapido ride acceptance flow & phase separation contracts', () => {
  it('resolves authoritative navigationPhase across the entire ride lifecycle', () => {
    assert.equal(resolveNavigationPhase('ACCEPTED'), 'TO_PICKUP');
    assert.equal(resolveNavigationPhase('DRIVER_ARRIVING'), 'TO_PICKUP');
    assert.equal(resolveNavigationPhase('DRIVER_ARRIVED'), 'AT_PICKUP');
    assert.equal(resolveNavigationPhase('IN_PROGRESS'), 'TO_DROP');
    assert.equal(resolveNavigationPhase('DRIVER_AT_DROPOFF'), 'TO_DROP');
    assert.equal(resolveNavigationPhase('COMPLETED'), 'NONE');
    assert.equal(resolveNavigationPhase('CANCELLED_BY_CUSTOMER'), 'NONE');
    assert.equal(resolveNavigationPhase(null), 'NONE');
  });

  it('derives TWO_WHEELER travel mode for bikes/scooters and DRIVE for autos/cabs', () => {
    assert.equal(resolveVehicleTravelMode('BIKE', 'TWO_WHEELER'), 'TWO_WHEELER');
    assert.equal(resolveVehicleTravelMode('MOTO_SAVER', 'BIKE'), 'TWO_WHEELER');
    assert.equal(resolveVehicleTravelMode('AUTO', 'AUTO'), 'DRIVE');
    assert.equal(resolveVehicleTravelMode('MINI', 'CAB'), 'DRIVE');

    assert.equal(
      resolveRideTravelMode({
        id: 'r1',
        status: 'ACCEPTED',
        vehicleType: { code: 'BIKE', category: 'TWO_WHEELER' },
      }),
      'TWO_WHEELER',
    );
    assert.equal(
      resolveRideTravelMode({
        id: 'r2',
        status: 'IN_PROGRESS',
        vehicleType: { code: 'SEDAN', category: 'CAB' },
      }),
      'DRIVE',
    );
  });

  it('exposes navigationPhase and never leaks bookingRoute into IN_PROGRESS when active DROP route is missing', () => {
    const bookingPolyline = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
    const base = {
      id: 'ride-no-leak',
      rideCode: 'ZRT-701',
      requestId: 'req-701',
      customerId: 'cust-1',
      driverId: 'drv-1',
      status: 'IN_PROGRESS',
      routePlan: { encodedPolyline: bookingPolyline },
      request: {
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropLat: 12.9916,
        dropLng: 77.6246,
      },
    };

    const inProgressWithoutEta = toClientRideView(base as never, null);
    assert.ok(inProgressWithoutEta);
    assert.equal(inProgressWithoutEta.navigationPhase, 'TO_DROP');
    assert.equal(inProgressWithoutEta.encodedPolyline, null);
    assert.equal(inProgressWithoutEta.routePath, null);
    assert.equal((inProgressWithoutEta.bookingRoute as { available: boolean }).available, true);

    const completedView = toClientRideView({ ...base, status: 'COMPLETED' } as never, null);
    assert.ok(completedView);
    assert.equal(completedView.navigationPhase, 'NONE');
    assert.equal(completedView.encodedPolyline, bookingPolyline);
  });

  it('RoomAuthorizationService refuses joining completed or cancelled ride rooms', async () => {
    const auth = new RoomAuthorizationService(
      {
        findById: async (id: string) =>
          id === 'ride-done'
            ? { id: 'ride-done', customerId: 'user_1', driverId: 'drv_1', status: 'COMPLETED' }
            : id === 'ride-cancel'
              ? {
                  id: 'ride-cancel',
                  customerId: 'user_1',
                  driverId: 'drv_1',
                  status: 'CANCELLED_BY_DRIVER',
                }
              : { id: 'ride-live', customerId: 'user_1', driverId: 'drv_1', status: 'ACCEPTED' },
      } as never,
      { findAllowedCodesForUser: async () => [] } as never,
    );

    const principal = {
      userId: 'user_1',
      sid: 's1',
      epoch: 1,
      roles: ['customer'],
      driverId: null,
    };

    assert.equal(await auth.assertCanJoinRide(principal, 'ride-live'), 'ride:ride-live');
    await assert.rejects(() => auth.assertCanJoinRide(principal, 'ride-done'));
    await assert.rejects(() => auth.assertCanJoinRide(principal, 'ride-cancel'));
  });

  it('LifecycleService makes same-driver accept, PIN start, and audited arrival exceptions safe and validated', async () => {
    const pickupLat = 12.9716;
    const pickupLng = 77.5946;
    let driverLoc = {
      latitude: pickupLat + 0.0018,
      longitude: pickupLng,
      accuracyMeters: 15,
      recordedAt: new Date(),
    }; // ~200m
    const statusEvents: Array<{ toStatus: string; reason?: string | null }> = [];
    const rides = new Map<string, Record<string, unknown>>();
    rides.set('ride-1', {
      id: 'ride-1',
      requestId: 'req-1',
      customerId: 'cust-1',
      driverId: 'drv-1',
      status: 'ACCEPTED',
      createdAt: new Date(),
    });
    const etaInvalidations: string[] = [];

    const service = new LifecycleService(
      // 0: rideRepo
      {
        lockForUpdate: async (id: string) => rides.get(id) ?? null,
        findById: async (id: string) => rides.get(id) ?? null,
        findActiveByDriver: async (driverId: string) =>
          [...rides.values()].find((r) => r.driverId === driverId) ?? null,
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
      // 1: requestRepo
      {
        lockForUpdate: async () => ({
          id: 'req-1',
          customerId: 'cust-1',
          pickupLat,
          pickupLng,
          status: 'MATCHED',
        }),
        findById: async () => ({
          id: 'req-1',
          customerId: 'cust-1',
          pickupLat,
          pickupLng,
          status: 'MATCHED',
        }),
        findStops: async () => [],
      } as never,
      // 2: statusEventRepo
      {
        record: async (e: { toStatus: string; reason?: string | null }) => {
          statusEvents.push(e);
          return e;
        },
      } as never,
      // 3: dispatchRepo
      {} as never,
      // 4: ridePinVerificationService
      {
        verify: async (_custId: string, pin: string) => {
          if (pin !== '1234') throw new RidePinInvalidError();
        },
      } as never,
      // 5: ridePinThrottle
      {
        assertAllowed: async () => undefined,
        recordFailure: async () => undefined,
        clear: async () => undefined,
      } as never,
      // 6..12: pricing, promotion, fare, cancellation, ledger, driverStatus, driver
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      // 13: driverLocationRepository
      { getLocation: async () => driverLoc } as never,
      // 14..16: vehicle, vehicleAssignment, vehicleEligibility
      {} as never,
      {} as never,
      {} as never,
      // 17: txManager
      {
        execute: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
      } as never,
      // 18: eventPublisher
      { publish: async () => undefined } as never,
      // 19: rideMetrics
      {
        record: () => undefined,
        rideStarted: () => undefined,
        driverArriving: () => undefined,
      } as never,
      // 20: redisService
      {
        del: async () => 0,
        get: async () => null,
        set: async () => undefined,
        keys: async () => [],
      } as never,
      // 21..23: commissionWallet, driverSubscription, rideChat
      {} as never,
      {} as never,
      {} as never,
      // 24..27: receipt, featureFlag, financialSettlement, geo
      undefined,
      undefined,
      undefined,
      undefined,
      // 28: rideEtaService
      {
        invalidateRide: async (rideId: string, reason: string) => {
          etaInvalidations.push(`${rideId}:${reason}`);
        },
      } as unknown as RideEtaService,
    );

    // 1. Idempotent repeat accept by winning driver returns existing ride without re-matching
    const reAccepted = await service.acceptRideRequest({
      requestId: 'req-1',
      driverId: 'drv-1',
      vehicleId: 'veh-1',
    });
    assert.equal(reAccepted.ride.id, 'ride-1');

    // 2. Arrival exception succeeds inside extended entrance radius (~200m) and audits reasonCode
    const arrivedExc = await service.markDriverArrivedException('ride-1', 'drv-1', {
      reasonCode: 'GATE_BLOCKED',
      note: 'Society security gate closed',
    });
    assert.equal(arrivedExc.status, 'DRIVER_ARRIVED');
    assert.equal(
      statusEvents.at(-1)?.reason,
      'EXCEPTION:GATE_BLOCKED:Society security gate closed',
    );
    assert.ok(etaInvalidations.includes('ride-1:DRIVER_ARRIVED'));

    // Reset to verify exception rejects across-town distance (~2 km away)
    rides.set('ride-far', {
      id: 'ride-far',
      requestId: 'req-1',
      customerId: 'cust-1',
      driverId: 'drv-1',
      status: 'ACCEPTED',
    });
    driverLoc = {
      latitude: pickupLat + 0.02,
      longitude: pickupLng,
      accuracyMeters: 10,
      recordedAt: new Date(),
    };
    await assert.rejects(
      () =>
        service.markDriverArrivedException('ride-far', 'drv-1', {
          reasonCode: 'GATE_BLOCKED',
        }),
      (err: unknown) => err instanceof DriverNotAtLocationError,
    );

    // 3. startRide starts once and replays idempotently only with valid PIN
    const s1 = await service.startRide('ride-1', 'drv-1', '1234');
    assert.equal(s1.status, 'IN_PROGRESS');
    const s2 = await service.startRide('ride-1', 'drv-1', '1234');
    assert.equal(s2.status, 'IN_PROGRESS');
    await assert.rejects(
      () => service.startRide('ride-1', 'drv-1', '9999'),
      (err: unknown) => err instanceof RidePinInvalidError,
    );
  });
});
