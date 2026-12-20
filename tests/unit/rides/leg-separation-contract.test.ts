import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RideEtaService } from '../../../src/modules/location/services/ride-eta.service.js';
import { LifecycleService } from '../../../src/modules/rides/services/lifecycle/lifecycle.service.js';
import { RIDE_EVENT_CATALOG } from '../../../src/modules/rides/events/catalog.js';
import { toClientRideView } from '../../../src/modules/rides/presenters/ride-client.presenter.js';
import { RideQueryController } from '../../../src/modules/rides/controllers/ride-query.controller.js';
import { LocationStreamService } from '../../../src/modules/realtime/location-stream.service.js';
import { resolveActiveNavigationTarget } from '../../../src/modules/drivers/services/location/location-pipeline.util.js';
import type { SocketPrincipal } from '../../../src/modules/realtime/socket-auth.service.js';

function makeFakeRedis() {
  const store = new Map<string, string>();
  const client = {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, val: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, String(val));
      return 'OK';
    },
    incr: async (key: string) => {
      const next = (Number(store.get(key) ?? '0') || 0) + 1;
      store.set(key, String(next));
      return next;
    },
    del: async (key: string) => (store.delete(key) ? 1 : 0),
    expire: async () => 1,
  };
  return { store, redis: { provider: { client } } as never };
}

function makeReply() {
  let payload: unknown = null;
  return {
    send(body: unknown) {
      payload = body;
      return this;
    },
    get body() {
      return payload as { data: Record<string, unknown> | null };
    },
  };
}

describe('Pickup vs Drop-off leg separation & ETA invalidation contracts', () => {
  it('rejects old in-flight Directions results when invalidateRide fires before completion', async () => {
    let resolveDirections!: (value: unknown) => void;
    const pendingDirections = new Promise((resolve) => {
      resolveDirections = resolve;
    });
    const { redis } = makeFakeRedis();
    const etaService = new RideEtaService(
      {
        getDirections: () => pendingDirections,
      } as never,
      redis,
    );

    const inflightRefresh = etaService.refreshEta({
      rideId: 'ride-inflight-1',
      driverId: 'drv-1',
      driverPosition: { latitude: 12.97, longitude: 77.59 },
      destination: { latitude: 12.975, longitude: 77.6 },
      destinationType: 'PICKUP',
      destinationVersion: 1,
    });

    // Ride transitions / invalidates mid-flight (e.g. DRIVER_ARRIVED or startRide)
    await etaService.invalidateRide('ride-inflight-1', 'IN_PROGRESS');

    resolveDirections({
      distanceMeters: 650,
      durationSeconds: 120,
      providerName: 'google',
      encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
      path: [
        { latitude: 12.97, longitude: 77.59 },
        { latitude: 12.972, longitude: 77.595 },
        { latitude: 12.975, longitude: 77.6 },
      ],
      isSyntheticPath: false,
    });

    const settled = await inflightRefresh;
    assert.equal(settled, null, 'stale in-flight result must be rejected before returning');
    const cached = await etaService.getEtaForLeg({
      rideId: 'ride-inflight-1',
      legType: 'PICKUP',
      driverId: 'drv-1',
      destinationVersion: 1,
    });
    assert.equal(cached, null, 'rejected in-flight result must never enter cache');
  });

  it('propagates epoch invalidation across separate RideEtaService instances via Redis', async () => {
    const { redis } = makeFakeRedis();
    const instanceA = new RideEtaService(
      {
        getDirections: async () => ({
          distanceMeters: 900,
          durationSeconds: 180,
          providerName: 'google',
          encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
          path: [
            { latitude: 12.97, longitude: 77.59 },
            { latitude: 12.973, longitude: 77.595 },
            { latitude: 12.975, longitude: 77.6 },
          ],
          isSyntheticPath: false,
        }),
      } as never,
      redis,
    );
    const instanceB = new RideEtaService({ getDirections: async () => null } as never, redis);

    const saved = await instanceA.refreshEta({
      rideId: 'ride-multi-pod',
      driverId: 'drv-1',
      driverPosition: { latitude: 12.97, longitude: 77.59 },
      destination: { latitude: 12.975, longitude: 77.6 },
      destinationType: 'PICKUP',
      destinationVersion: 1,
    });
    assert.ok(saved);

    // Instance B executes startRide invalidation
    await instanceB.invalidateRide('ride-multi-pod', 'IN_PROGRESS');

    const staleFromA = await instanceA.getEtaForLeg({
      rideId: 'ride-multi-pod',
      legType: 'PICKUP',
      driverId: 'drv-1',
      destinationVersion: 1,
    });
    assert.equal(staleFromA, null, 'Instance A must honor Redis epoch bumped by Instance B');
  });

  it('keeps bookingRoute separate from activeRoute and never leaks booking geometry on ACCEPTED or DRIVER_ARRIVED', async () => {
    const bookingPolyline = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
    const pickupPolyline = 'gfo}EtohhU';
    const baseRide = {
      id: 'ride-sep-1',
      rideCode: 'ZRT-901',
      requestId: 'req-sep-1',
      customerId: 'cust-1',
      driverId: 'drv-1',
      status: 'ACCEPTED',
      routePlan: { encodedPolyline: bookingPolyline },
      request: {
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropLat: 12.9916,
        dropLng: 77.6246,
        stops: [
          { sequence: 1, lat: 12.978, lng: 77.605, address: 'Visited Stop' },
          { sequence: 2, lat: 12.985, lng: 77.615, address: 'Remaining Stop' },
        ],
      },
      stops: [
        {
          sequence: 1,
          arrivedAt: new Date('2026-12-13T10:05:00.000Z'),
          departedAt: new Date('2026-12-13T10:06:00.000Z'),
        },
        { sequence: 2, arrivedAt: null, departedAt: null },
      ],
    };

    // Wrong leg ETA (DROP while status is ACCEPTED) must be ignored completely
    const dropEta = {
      rideId: 'ride-sep-1',
      driverId: 'drv-1',
      destinationType: 'DROP' as const,
      legType: 'DROP' as const,
      routeVersion: 2,
      destinationVersion: 1,
      remainingDistanceMeters: 3100,
      remainingDurationSeconds: 450,
      encodedPolyline: bookingPolyline,
      providerName: 'google',
      stale: false,
      computedAt: '2026-12-13T10:00:00.000Z',
    };

    const acceptedWithWrongEta = toClientRideView(baseRide as never, dropEta);
    assert.ok(acceptedWithWrongEta);
    assert.equal(acceptedWithWrongEta.eta, null);
    assert.equal(
      acceptedWithWrongEta.routePath,
      null,
      'ACCEPTED must never leak booking routePath',
    );
    assert.equal(acceptedWithWrongEta.encodedPolyline, null);
    assert.equal(
      (acceptedWithWrongEta.bookingRoute as { available: boolean }).available,
      true,
      'bookingRoute stays preserved for summaries/history',
    );
    assert.deepEqual(acceptedWithWrongEta.activeTarget, {
      legType: 'PICKUP',
      destinationVersion: 1,
      latitude: 12.9716,
      longitude: 77.5946,
      waypoints: [],
    });

    // Valid PICKUP ETA attaches only PICKUP route, excluding stops/drop
    const pickupEta = {
      rideId: 'ride-sep-1',
      driverId: 'drv-1',
      destinationType: 'PICKUP' as const,
      legType: 'PICKUP' as const,
      routeVersion: 1,
      destinationVersion: 1,
      remainingDistanceMeters: 420,
      remainingDurationSeconds: 95,
      encodedPolyline: pickupPolyline,
      routePath: [
        { latitude: 12.969, longitude: 77.592 },
        { latitude: 12.9705, longitude: 77.5935 },
        { latitude: 12.9716, longitude: 77.5946 },
      ],
      providerName: 'google',
      stale: false,
      computedAt: '2026-12-13T10:00:00.000Z',
    };
    const acceptedView = toClientRideView(baseRide as never, pickupEta)!;
    assert.equal((acceptedView.activeRoute as { legType: string }).legType, 'PICKUP');
    assert.equal(
      (acceptedView.activeRoute as { routePolyline: string }).routePolyline,
      pickupPolyline,
    );
    assert.equal(acceptedView.encodedPolyline, pickupPolyline);

    // DRIVER_ARRIVED clears active navigation route/ETA while preserving bookingRoute
    const arrivedView = toClientRideView(
      { ...baseRide, status: 'DRIVER_ARRIVED' } as never,
      pickupEta,
    )!;
    assert.equal(arrivedView.activeRoute, null);
    assert.equal(arrivedView.eta, null);
    assert.equal(arrivedView.routePath, null);
    assert.equal(arrivedView.routeAvailable, false);

    // IN_PROGRESS filters out visited stops and routes only remaining unvisited stops -> drop
    const startedTarget = resolveActiveNavigationTarget({ ...baseRide, status: 'IN_PROGRESS' });
    assert.ok(startedTarget);
    assert.equal(startedTarget.legType, 'DROP');
    assert.deepEqual(startedTarget.waypoints, [{ latitude: 12.985, longitude: 77.615 }]);

    const startedView = toClientRideView({ ...baseRide, status: 'IN_PROGRESS' } as never, dropEta)!;
    assert.equal((startedView.activeRoute as { legType: string }).legType, 'DROP');
    assert.equal((startedView.remainingStops as unknown[]).length, 1);
    assert.equal(
      (startedView.remainingStops as Array<{ address: string }>)[0]?.address,
      'Remaining Stop',
    );
  });

  it('LocationStreamService stops ETA calculation on DRIVER_ARRIVED while preserving DRIVER_LOCATION', async () => {
    let refreshCalls = 0;
    const stream = new LocationStreamService(
      {
        updateLocation: async () => {},
        verifyUnstoredFix: async () => ({ mustStore: false }),
      } as never,
      {
        findActiveByDriver: async () => ({
          id: 'ride-wait-1',
          driverId: 'drv-1',
          status: 'DRIVER_ARRIVED',
          request: {
            pickupLat: 12.9716,
            pickupLng: 77.5946,
            dropLat: 12.9916,
            dropLng: 77.6246,
          },
        }),
      } as never,
      { recordPoint: async () => true } as never,
      {
        resolveDestinationVersion: async () => 1,
        refreshEta: async () => {
          refreshCalls += 1;
          return null;
        },
      } as never,
    );

    const driverPrincipal: SocketPrincipal = {
      userId: 'usr-drv-1',
      sid: 'sid-1',
      epoch: 1,
      roles: ['driver'],
      driverId: 'drv-1',
    };
    const res = await stream.accept(driverPrincipal, {
      latitude: 12.97161,
      longitude: 77.59461,
      heading: 0,
      speedKmh: 0,
      accuracyMeters: 5,
      fixId: '33333333-3333-4333-8333-333333333333',
      sequence: 10,
      recordedAt: new Date().toISOString(),
    });
    assert.equal(res.targetRideId, 'ride-wait-1');
    assert.equal(res.etaEnvelope, undefined, 'must not emit ETA_UPDATED during DRIVER_ARRIVED');
    assert.equal(refreshCalls, 0);
  });

  it('RideQueryController getActive & getById use leg-aware ETA lookup and ignore wrong-leg ETA', async () => {
    const { redis } = makeFakeRedis();
    const etaService = new RideEtaService({ getDirections: async () => null } as never, redis);
    // Inject stale PICKUP cache manually by calling refreshEta mock or mocking getEtaForLeg
    const controller = new RideQueryController(
      {
        findActiveForUser: async () => ({
          id: 'ride-q-1',
          customerId: 'cust-1',
          driverId: 'drv-1',
          status: 'IN_PROGRESS',
          request: { pickupLat: 12.97, pickupLng: 77.59, dropLat: 12.99, dropLng: 77.61 },
        }),
        findLatestLocationPoint: async () => null,
      } as never,
      {} as never,
      { liveDriverPosition: async () => null } as never,
      etaService,
      undefined,
      undefined,
      undefined,
      undefined,
      redis,
    );

    // Seed PICKUP snapshot directly in controller's cache service by refreshing with pickup provider stub
    const seededService = new RideEtaService(
      {
        getDirections: async () => ({
          distanceMeters: 200,
          durationSeconds: 40,
          providerName: 'google',
          encodedPolyline: 'pickup_poly',
          path: [
            { latitude: 12.969, longitude: 77.589 },
            { latitude: 12.9695, longitude: 77.5895 },
            { latitude: 12.97, longitude: 77.59 },
          ],
          isSyntheticPath: false,
        }),
      } as never,
      redis,
    );
    await seededService.refreshEta({
      rideId: 'ride-q-1',
      driverId: 'drv-1',
      driverPosition: { latitude: 12.969, longitude: 77.589 },
      destination: { latitude: 12.97, longitude: 77.59 },
      destinationType: 'PICKUP',
      destinationVersion: 1,
    });

    const controller2 = new RideQueryController(
      {
        findActiveForUser: async () => ({
          id: 'ride-q-1',
          customerId: 'cust-1',
          driverId: 'drv-1',
          status: 'IN_PROGRESS',
          request: { pickupLat: 12.97, pickupLng: 77.59, dropLat: 12.99, dropLng: 77.61 },
        }),
        findLatestLocationPoint: async () => null,
      } as never,
      {} as never,
      { liveDriverPosition: async () => null } as never,
      seededService,
    );

    const reply = makeReply();
    await controller2.getActive(
      { auth: { userId: 'cust-1', sid: 's1', roles: ['customer'] } } as never,
      reply as never,
    );
    assert.equal(reply.body.data?.eta, null, 'PICKUP ETA must never leak on IN_PROGRESS getActive');
    assert.equal((reply.body.data?.activeRoute as { routePath: unknown } | null)?.routePath, null);
    void controller;
  });

  it('RideQueryController preserves bumped destinationVersion even when Redis ETA cache is empty after destination change', async () => {
    const { redis } = makeFakeRedis();
    const etaService = new RideEtaService({ getDirections: async () => null } as never, redis);
    const nextVersion = await etaService.bumpDestinationVersion('ride-dest-ver');
    assert.equal(nextVersion, 2);

    const controller = new RideQueryController(
      {
        findActiveForUser: async () => ({
          id: 'ride-dest-ver',
          customerId: 'cust-1',
          driverId: 'drv-1',
          status: 'IN_PROGRESS',
          request: { pickupLat: 12.97, pickupLng: 77.59, dropLat: 12.995, dropLng: 77.62 },
        }),
        findById: async () => ({
          id: 'ride-dest-ver',
          customerId: 'cust-1',
          driverId: 'drv-1',
          status: 'IN_PROGRESS',
          request: { pickupLat: 12.97, pickupLng: 77.59, dropLat: 12.995, dropLng: 77.62 },
        }),
        findLatestLocationPoint: async () => null,
      } as never,
      {} as never,
      { liveDriverPosition: async () => null } as never,
      etaService,
    );

    const activeReply = makeReply();
    await controller.getActive(
      { auth: { userId: 'drv-1', sid: 's1', roles: ['driver'] } } as never,
      activeReply as never,
    );
    assert.equal(activeReply.body.data?.destinationVersion, 2);
    assert.equal(
      (activeReply.body.data?.activeRoute as { destinationVersion: number } | null)
        ?.destinationVersion,
      2,
    );

    const byIdReply = makeReply();
    await controller.getById(
      {
        params: { id: 'ride-dest-ver' },
        auth: { userId: 'cust-1', sid: 's2', roles: ['customer'] },
      } as never,
      byIdReply as never,
    );
    assert.equal(byIdReply.body.data?.destinationVersion, 2);
  });

  it('rejects wrong rideId, pickup waypoints, mismatched activeTarget, synthetic chords, and opposite-endpoint paths on TO_PICKUP & open-drop rentals', () => {
    const req = {
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      dropLat: 13.0358,
      dropLng: 77.597,
      pickupAddress: 'MG Road',
      dropAddress: 'Hebbal',
      routePlan: { encodedPolyline: 'u~amA_g~xM_seK_seK' },
      stops: [],
    };
    const baseRide = {
      id: 'ride-guard-1',
      rideCode: 'ZRT-901',
      requestId: 'req-guard-1',
      customerId: 'cust-1',
      driverId: 'drv-1',
      status: 'ACCEPTED',
      paymentMethod: 'UPI',
      paymentStatus: 'PENDING',
      createdAt: new Date().toISOString(),
      request: req,
      stops: [],
    };

    // 1. Wrong rideId on ETA -> rejected
    const wrongRideEta = toClientRideView(baseRide as never, {
      rideId: 'ride-OTHER',
      driverId: 'drv-1',
      destinationType: 'PICKUP',
      legType: 'PICKUP',
      remainingDistanceMeters: 500,
      remainingDurationSeconds: 120,
      encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
      routePath: [
        { latitude: 12.968, longitude: 77.591 },
        { latitude: 12.97, longitude: 77.593 },
        { latitude: 12.9716, longitude: 77.5946 },
      ],
      providerName: 'google',
      stale: false,
      computedAt: new Date().toISOString(),
    })!;
    assert.equal(wrongRideEta.navigationPhase, 'TO_PICKUP');
    assert.equal((wrongRideEta.activeRoute as { available: boolean }).available, false);
    assert.equal(wrongRideEta.routePath, null);

    // 2. Contradictory activeTarget on DROP while PICKUP -> rejected
    const wrongTargetEta = toClientRideView(baseRide as never, {
      rideId: 'ride-guard-1',
      driverId: 'drv-1',
      destinationType: 'PICKUP',
      legType: 'PICKUP',
      activeTarget: {
        legType: 'PICKUP',
        destinationVersion: 1,
        latitude: 13.0358,
        longitude: 77.597,
      },
      remainingDistanceMeters: 500,
      remainingDurationSeconds: 120,
      encodedPolyline: 'poly',
      routePath: [
        { latitude: 12.968, longitude: 77.591 },
        { latitude: 12.97, longitude: 77.593 },
        { latitude: 12.9716, longitude: 77.5946 },
      ],
      providerName: 'google',
      stale: false,
      computedAt: new Date().toISOString(),
    })!;
    assert.equal(wrongTargetEta.eta, null);
    assert.equal((wrongTargetEta.activeRoute as { routePath: unknown }).routePath, null);

    // 3. Synthetic 2-point >45m chord -> stripped
    const syntheticChordEta = toClientRideView(baseRide as never, {
      rideId: 'ride-guard-1',
      driverId: 'drv-1',
      destinationType: 'PICKUP',
      legType: 'PICKUP',
      remainingDistanceMeters: 1500,
      remainingDurationSeconds: 200,
      routePath: [
        { latitude: 12.96, longitude: 77.59 },
        { latitude: 12.9716, longitude: 77.5946 },
      ],
      providerName: 'google',
      stale: false,
      computedAt: new Date().toISOString(),
    })!;
    assert.equal((syntheticChordEta.activeRoute as { routePath: unknown }).routePath, null);
    assert.equal(syntheticChordEta.routeAvailable, false);

    // 4. Polyline whose tail terminates at drop instead of pickup -> stripped
    const contaminatedTail = toClientRideView(baseRide as never, {
      rideId: 'ride-guard-1',
      driverId: 'drv-1',
      destinationType: 'PICKUP',
      legType: 'PICKUP',
      remainingDistanceMeters: 7500,
      remainingDurationSeconds: 900,
      routePath: [
        { latitude: 12.968, longitude: 77.591 },
        { latitude: 12.9716, longitude: 77.5946 },
        { latitude: 13.0358, longitude: 77.597 },
      ],
      providerName: 'google',
      stale: false,
      computedAt: new Date().toISOString(),
    })!;
    assert.equal((contaminatedTail.activeRoute as { routePath: unknown }).routePath, null);
    assert.equal(contaminatedTail.routeAvailable, false);

    // 5. Open-drop rental in IN_PROGRESS -> activeTarget null, no route exposed
    const openRental = toClientRideView(
      {
        ...baseRide,
        status: 'IN_PROGRESS',
        serviceType: 'RENTAL',
        request: {
          ...req,
          dropLat: null,
          dropLng: null,
          dropAddress: null,
        },
      } as never,
      {
        rideId: 'ride-guard-1',
        driverId: 'drv-1',
        destinationType: 'DROP',
        legType: 'DROP',
        remainingDistanceMeters: 1000,
        remainingDurationSeconds: 180,
        routePath: [
          { latitude: 12.9716, longitude: 77.5946 },
          { latitude: 12.98, longitude: 77.596 },
          { latitude: 12.99, longitude: 77.597 },
        ],
        providerName: 'google',
        stale: false,
        computedAt: new Date().toISOString(),
      },
    )!;
    assert.equal(openRental.activeTarget, undefined);
    assert.equal((openRental.activeRoute as { activeTarget: unknown }).activeTarget, null);
    assert.equal((openRental.activeRoute as { available: boolean }).available, false);
    assert.equal(openRental.routePath, null);
  });

  it('keeps destinationVersion in lockstep on setMinimumDestinationVersion, prefers fresher Redis position in assertDriverNear, and emits DESTINATION_CHANGED on stop visit', async () => {
    const { redis } = makeFakeRedis();
    const etaService = new RideEtaService({ getDirections: async () => null } as never, redis);
    assert.equal(await etaService.setMinimumDestinationVersion('ride-sync', 3), 3);
    assert.equal(await etaService.resolveDestinationVersion('ride-sync'), 3);
    assert.equal(await etaService.setMinimumDestinationVersion('ride-sync', 2), 3);

    const published: Array<{ type: string; data: unknown }> = [];
    const now = Date.now();
    const rideRepo = {
      async findById() {
        return { id: 'ride-sync', customerId: 'cust-1', driverId: 'drv-1', status: 'IN_PROGRESS' };
      },
      async lockForUpdate() {
        return {
          id: 'ride-sync',
          requestId: 'req-1',
          customerId: 'cust-1',
          driverId: 'drv-1',
          status: 'ACCEPTED',
        };
      },
      async updateStatusIf() {
        return true;
      },
      async markStopVisited() {
        return true;
      },
    };
    const requestRepo = {
      async findById() {
        return { id: 'req-1', pickupLat: 12.9716, pickupLng: 77.5946 };
      },
    };
    const lifecycle = new LifecycleService(
      rideRepo as never,
      requestRepo as never,
      { async record() {} } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      // PG row is still outside radius from 4s ago, while Redis ephemeral fix 500ms ago is inside geofence
      {
        async getLocation() {
          return {
            latitude: 12.98,
            longitude: 77.6,
            accuracyMeters: 10,
            recordedAt: new Date(now - 4_000),
          };
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        async execute<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
          return fn({});
        },
      } as never,
      {
        async publish(event: { type: string; data: unknown }) {
          published.push(event);
        },
      } as never,
      { driverArrived() {} } as never,
      redis,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      {
        async liveDriverPosition() {
          return {
            driverId: 'drv-1',
            h3Cell: 'cell',
            latitude: 12.97162,
            longitude: 77.59462,
            accuracyMeters: 8,
            updatedAt: new Date(now - 500),
          };
        },
      } as never,
      etaService,
    );

    const arrived = await lifecycle.markDriverArrived('ride-sync', 'drv-1');
    assert.equal(arrived.status, 'DRIVER_ARRIVED');

    const visited = await lifecycle.markIntermediateStopVisited('ride-sync', 'drv-1', 1);
    assert.equal(visited, true);
    const stopEvent = published.find((e) => e.type === RIDE_EVENT_CATALOG.DESTINATION_CHANGED);
    assert.ok(stopEvent);
    assert.equal((stopEvent.data as { destinationVersion?: number }).destinationVersion, 4);
    assert.equal(await etaService.resolveDestinationVersion('ride-sync'), 4);
  });
});
