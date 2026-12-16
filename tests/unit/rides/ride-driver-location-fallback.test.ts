import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RideQueryController } from '../../../src/modules/rides/controllers/ride-query.controller.js';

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

function makeRide(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ride-1111',
    rideCode: 'RIDE_ABC',
    requestId: 'req-1',
    customerId: 'cust-1',
    driverId: 'drv-1',
    vehicleId: 'veh-1',
    vehicleTypeId: 'vt-1',
    status: 'DRIVER_ARRIVED',
    paymentMethod: 'UPI',
    paymentStatus: 'PENDING',
    pickupAddress: 'Near Cafe Coffee day',
    dropAddress: 'UB City',
    driver: { id: 'drv-1', userId: 'drv-user-1', rating: '5.00', totalRides: 0, profile: {} },
    customer: { id: 'cust-1', profile: {} },
    request: {
      pickupLat: 12.9715999,
      pickupLng: 77.5945981,
      dropLat: 12.9716428,
      dropLng: 77.5959367,
      quotedFare: 41,
      boostAmount: 0,
    },
    ...overrides,
  };
}

describe('RideQueryController live location & durable DB fallback', () => {
  const req = {
    params: { id: 'ride-1111' },
    auth: { userId: 'cust-1', sid: 'sid-1', roles: ['customer'] },
  } as never;

  it('prefers live Redis position when available (stale=false, source=live)', async () => {
    let historyCalled = false;
    const controller = new RideQueryController(
      {
        findById: async () => makeRide(),
        findLatestLocationPoint: async () => {
          historyCalled = true;
          return null;
        },
      } as never,
      {} as never,
      {
        liveDriverPosition: async () => ({
          driverId: 'drv-1',
          latitude: 12.9721,
          longitude: 77.5951,
          heading: 90,
          bearing: 90,
          speedKmh: 18,
          accuracyMeters: 5,
          fixId: 'fix-live',
          trackingSessionId: 'sess-1',
          sequence: 42,
          updatedAt: new Date('2026-12-13T14:00:00.000Z'),
        }),
      } as never,
    );

    const reply = makeReply();
    await controller.getDriverLocation(req, reply as never);
    assert.equal(historyCalled, false);
    assert.equal(reply.body.data?.latitude, 12.9721);
    assert.equal(reply.body.data?.longitude, 77.5951);
    assert.equal(reply.body.data?.source, 'live');
    assert.equal(reply.body.data?.stale, false);
    assert.equal(reply.body.data?.legType, 'PICKUP');
  });

  it('falls back to latest persisted ride_location_points when Redis geo TTL expires', async () => {
    const controller = new RideQueryController(
      {
        findById: async () => makeRide({ status: 'DRIVER_ARRIVED' }),
        findActiveForUser: async () => makeRide({ status: 'DRIVER_ARRIVED' }),
        findLatestLocationPoint: async () => ({
          rideId: 'ride-1111',
          driverId: 'drv-1',
          latitude: 12.9719983,
          longitude: 77.5949983,
          heading: 45,
          speedKmh: 0,
          accuracyMeters: 5,
          fixId: 'fix-36',
          sequence: 36,
          recordedAt: new Date('2026-12-13T13:52:28.591Z'),
        }),
      } as never,
      {} as never,
      { liveDriverPosition: async () => null } as never,
    );

    const locReply = makeReply();
    await controller.getDriverLocation(req, locReply as never);
    assert.equal(locReply.body.data?.lat, 12.9719983);
    assert.equal(locReply.body.data?.lng, 77.5949983);
    assert.equal(locReply.body.data?.heading, 45);
    assert.equal(locReply.body.data?.sequence, 36);
    assert.equal(locReply.body.data?.source, 'history');
    assert.equal(locReply.body.data?.stale, true);

    const activeReply = makeReply();
    await controller.getActive(req, activeReply as never);
    const snapshot = activeReply.body.data?.lastKnownDriverLocation as Record<string, unknown>;
    assert.equal(snapshot?.latitude, 12.9719983);
    assert.equal(snapshot?.longitude, 77.5949983);
    assert.equal(snapshot?.source, 'history');
    assert.equal(snapshot?.stale, true);
  });

  it('returns null when ride is completed or neither Redis nor history has fixes', async () => {
    const controller = new RideQueryController(
      {
        findById: async () => makeRide({ status: 'COMPLETED' }),
        findLatestLocationPoint: async () => ({
          rideId: 'ride-1111',
          driverId: 'drv-1',
          latitude: 12.9719,
          longitude: 77.5949,
          heading: 0,
          speedKmh: 0,
          accuracyMeters: 5,
          fixId: 'fix-36',
          sequence: 36,
          recordedAt: new Date(),
        }),
      } as never,
      {} as never,
      { liveDriverPosition: async () => null } as never,
    );

    const completedReply = makeReply();
    await controller.getDriverLocation(req, completedReply as never);
    assert.equal(completedReply.body.data, null);
  });

  it('falls back to driver_locations and lazily warms PICKUP route ETA when geo + history are empty', async () => {
    let refreshedPickupEta = false;
    const controller = new RideQueryController(
      {
        findById: async () => makeRide({ status: 'ACCEPTED' }),
        findLatestLocationPoint: async () => null,
      } as never,
      {} as never,
      { liveDriverPosition: async () => null } as never,
      {
        getEta: () => null,
        resolveDestinationVersion: async () => 1,
        refreshEta: async () => {
          refreshedPickupEta = true;
          return {
            rideId: 'ride-1111',
            destinationType: 'PICKUP',
            legType: 'PICKUP',
            routeVersion: 1,
            destinationVersion: 1,
            remainingDistanceMeters: 420,
            remainingDurationSeconds: 90,
            encodedPolyline: 'abc_poly',
            providerName: 'google',
            stale: false,
            computedAt: '2026-12-13T14:00:00.000Z',
          };
        },
      } as never,
      undefined,
      undefined,
      {
        getLocation: async () => ({
          driverId: 'drv-1',
          latitude: 12.9712,
          longitude: 77.5939,
          heading: 0,
          speedKmh: 0,
          accuracyMeters: 6,
          recordedAt: new Date('2026-12-13T13:59:50.000Z'),
        }),
      } as never,
    );

    const locReply = makeReply();
    await controller.getDriverLocation(req, locReply as never);
    assert.equal(refreshedPickupEta, true);
    assert.equal(locReply.body.data?.source, 'driver_last');
    assert.equal(locReply.body.data?.stale, true);
    assert.equal(locReply.body.data?.latitude, 12.9712);
    assert.equal((locReply.body.data?.eta as Record<string, unknown>)?.encodedPolyline, 'abc_poly');
  });
});
