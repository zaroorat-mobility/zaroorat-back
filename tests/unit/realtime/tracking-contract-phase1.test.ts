import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RideEtaService } from '../../../src/modules/location/services/ride-eta.service.js';
import { RedisGeoProvider } from '../../../src/modules/location/providers/redis-geo.provider.js';
import { LocationService } from '../../../src/modules/drivers/services/location/location.service.js';
import { LocationStreamService } from '../../../src/modules/realtime/location-stream.service.js';
import type { SocketPrincipal } from '../../../src/modules/realtime/socket-auth.service.js';

const DRIVER_ID = '11111111-1111-4111-8111-111111111111';
const RIDE_ID = '22222222-2222-4222-8222-222222222222';
const DRIVER_PRINCIPAL: SocketPrincipal = {
  userId: 'user-drv-1',
  sid: 'sess-1',
  epoch: 1,
  roles: ['driver'],
  driverId: DRIVER_ID,
};

describe('Phase 1 Backend Tracking Contract & Unified Ingestion', () => {
  it('stores and returns server-validated timestamp + heading/speed/accuracy/sequence in RedisGeoProvider', async () => {
    let savedJson = '';
    let savedArgs: string[] = [];
    const fakeRedisClient = {
      eval: async (_script: string, _numKeys: number, ...args: string[]) => {
        savedArgs = args;
        const meta = args[8] ? JSON.parse(args[8]) : {};
        savedJson = JSON.stringify({
          lat: Number(args[2]),
          lng: Number(args[3]),
          h3: args[4],
          at: Number(args[5]),
          ...meta,
        });
        return 1;
      },
      get: async () => savedJson || null,
    };

    const provider = new RedisGeoProvider({ provider: { client: fakeRedisClient } } as never);
    const ts = new Date('2026-12-13T07:30:00.000Z');
    const ok = await provider.setPosition({
      driverId: DRIVER_ID,
      latitude: 12.9716,
      longitude: 77.5946,
      h3Cell: '88618925a1fffff',
      updatedAt: ts,
      heading: 135,
      bearing: 134,
      speedKmh: 28.5,
      accuracyMeters: 6.2,
      fixId: 'fix-uuid-1',
      trackingSessionId: 'tsess-1',
      sequence: 7,
    });

    assert.equal(ok, true);
    assert.ok(savedArgs.length >= 8);
    const loaded = await provider.getPosition(DRIVER_ID);
    assert.ok(loaded);
    assert.equal(loaded.updatedAt.toISOString(), ts.toISOString());
    assert.equal(loaded.heading, 135);
    assert.equal(loaded.bearing, 134);
    assert.equal(loaded.speedKmh, 28.5);
    assert.equal(loaded.accuracyMeters, 6.2);
    assert.equal(loaded.fixId, 'fix-uuid-1');
    assert.equal(loaded.trackingSessionId, 'tsess-1');
    assert.equal(loaded.sequence, 7);
  });

  it('handles sequence resets across driver restarts while rejecting out-of-order fixes in same session', async () => {
    const mockRideRepo = {
      findActiveByDriver: async () => ({
        id: RIDE_ID,
        driverId: DRIVER_ID,
        status: 'DRIVER_ARRIVING',
        request: { pickupLat: 12.975, pickupLng: 77.599, dropLat: 12.99, dropLng: 77.61 },
      }),
    };
    const service = new LocationStreamService(
      {
        updateLocation: async () => {},
        verifyUnstoredFix: async () => ({ mustStore: false }),
      } as never,
      mockRideRepo as never,
      { recordPoint: async () => false } as never,
      {
        resolveDestinationVersion: async () => 1,
        refreshEta: async () => ({
          rideId: RIDE_ID,
          destinationType: 'PICKUP',
          legType: 'PICKUP',
          routeVersion: 1,
          destinationVersion: 1,
          remainingDistanceMeters: 500,
          remainingDurationSeconds: 90,
          providerName: 'google',
          stale: false,
          computedAt: new Date().toISOString(),
        }),
      } as never,
    );

    const t0 = 1_750_000_000_000;
    const first = await service.accept(
      DRIVER_PRINCIPAL,
      {
        latitude: 12.9716,
        longitude: 77.5946,
        heading: 90,
        speedKmh: 20,
        accuracyMeters: 5,
        trackingSessionId: 'session-A',
        sequence: 5,
        fixId: '33333333-3333-4333-8333-333333333331',
        recordedAt: new Date(t0).toISOString(),
      },
      t0,
    );
    assert.equal(first.envelope.data.rideId, RIDE_ID);
    assert.equal(first.targetRideId, RIDE_ID);
    assert.equal(first.envelope.data.trackingSessionId, 'session-A');
    assert.equal(first.envelope.data.sequence, 5);
    assert.equal(first.envelope.data.legType, 'PICKUP');
    assert.equal(first.envelope.data.destinationVersion, 1);

    // Same session lower sequence -> reject STALE_LOCATION
    await assert.rejects(
      () =>
        service.accept(
          DRIVER_PRINCIPAL,
          {
            latitude: 12.9717,
            longitude: 77.5947,
            trackingSessionId: 'session-A',
            sequence: 4,
            fixId: '33333333-3333-4333-8333-333333333332',
            recordedAt: new Date(t0 + 2_000).toISOString(),
          },
          t0 + 2_000,
        ),
      (err: unknown) => (err as { code?: string }).code === 'STALE_LOCATION',
    );

    // Restarted driver app with fresh trackingSessionId and sequence=1 -> accept cleanly!
    const restarted = await service.accept(
      DRIVER_PRINCIPAL,
      {
        latitude: 12.9718,
        longitude: 77.5948,
        trackingSessionId: 'session-B',
        sequence: 1,
        fixId: '33333333-3333-4333-8333-333333333333',
        recordedAt: new Date(t0 + 4_000).toISOString(),
      },
      t0 + 4_000,
    );
    assert.equal(restarted.envelope.data.trackingSessionId, 'session-B');
    assert.equal(restarted.envelope.data.sequence, 1);
  });

  it('deduplicates identical fixId across REST fallback and Socket.IO without duplicate broadcasts', async () => {
    let storedRow: Record<string, unknown> | null = null;
    const broadcasts: Array<Record<string, unknown>> = [];
    const geoWrites: unknown[] = [];

    const locationService = new LocationService(
      {
        withDriverLock: async (_id: string, fn: (tx: never) => Promise<unknown>) => fn({} as never),
        getLocation: async () => storedRow as never,
        updateLocation: async (
          input: { driverId: string; latitude: number; longitude: number },
          _tx: unknown,
          recordedAt: Date,
        ) => {
          storedRow = {
            driverId: input.driverId,
            latitude: input.latitude,
            longitude: input.longitude,
            recordedAt,
          };
          return storedRow;
        },
      } as never,
      {
        findById: async () => ({
          id: DRIVER_ID,
          verificationStatus: 'VERIFIED',
          isSuspended: false,
          isAvailable: true,
        }),
      } as never,
      { updateHeartbeat: async () => {} } as never,
      {
        mockLocationRejected: () => {},
        implausibleLocationRejected: () => {},
        staleLocationBaselineReset: () => {},
        locationUpdated: () => {},
      } as never,
      { recordDriverPosition: async (p: unknown) => void geoWrites.push(p) } as never,
      {} as never,
      {
        findActiveByDriver: async () => ({
          id: RIDE_ID,
          driverId: DRIVER_ID,
          status: 'IN_PROGRESS',
          request: { pickupLat: 12.97, pickupLng: 77.59, dropLat: 12.99, dropLng: 77.61 },
        }),
      } as never,
      { publish: async () => {} } as never,
      undefined,
      new RideEtaService({
        getDirections: async () => ({
          distanceMeters: 2100,
          durationSeconds: 300,
          providerName: 'google',
          encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
          path: [
            { latitude: 12.9716, longitude: 77.5946 },
            { latitude: 12.99, longitude: 77.61 },
          ],
          isSyntheticPath: false,
        }),
      } as never),
    );
    locationService.setRealtimeLocationListener((event) => {
      broadcasts.push(event as unknown as Record<string, unknown>);
    });

    const stream = new LocationStreamService(
      locationService,
      {
        findActiveByDriver: async () => ({
          id: RIDE_ID,
          driverId: DRIVER_ID,
          status: 'IN_PROGRESS',
          request: { pickupLat: 12.97, pickupLng: 77.59, dropLat: 12.99, dropLng: 77.61 },
        }),
      } as never,
      { recordPoint: async () => true } as never,
      new RideEtaService({
        getDirections: async () => ({
          distanceMeters: 2100,
          durationSeconds: 300,
          providerName: 'google',
        }),
      } as never),
    );

    const sharedFixId = '44444444-4444-4444-8444-444444444444';
    const now = Date.now();
    // 1. Socket delivers fix first -> processed once
    const wsAccepted = await stream.accept(
      DRIVER_PRINCIPAL,
      {
        latitude: 12.972,
        longitude: 77.595,
        heading: 45,
        speedKmh: 18,
        accuracyMeters: 6,
        fixId: sharedFixId,
        trackingSessionId: 'sess-x',
        sequence: 1,
        recordedAt: new Date(now).toISOString(),
      },
      now,
    );
    assert.equal(wsAccepted.duplicate, false);
    assert.equal(wsAccepted.targetRideId, RIDE_ID);
    assert.equal(broadcasts.length, 0);

    // 2. REST fallback delivers the same fixId -> deduped cleanly (no duplicate broadcast or extra write!)
    await locationService.updateLocation({
      driverId: DRIVER_ID,
      latitude: 12.972,
      longitude: 77.595,
      fixId: sharedFixId,
      trackingSessionId: 'sess-x',
      sequence: 1,
      recordedAt: new Date(now),
      source: 'rest',
    });
    assert.equal(geoWrites.length, 1);
    assert.equal(broadcasts.length, 0);

    // 3. New REST-only fix emits REST realtime broadcast + routeVersion/ETA to ride room
    const restFixId = '55555555-5555-4555-8555-555555555555';
    await locationService.updateLocation({
      driverId: DRIVER_ID,
      latitude: 12.97212,
      longitude: 77.59512,
      heading: 50,
      speedKmh: 22,
      accuracyMeters: 7,
      fixId: restFixId,
      trackingSessionId: 'sess-x',
      sequence: 2,
      recordedAt: new Date(now + 2_000),
      source: 'rest',
    });
    assert.equal(broadcasts.length, 1);
    const evt = broadcasts[0] as {
      rideId: string;
      driverLocationEnvelopeData: { fixId: string; heading: number };
      etaUpdatedEnvelopeData: { legType: string; routeVersion: number; encodedPolyline?: string };
    };
    assert.equal(evt.rideId, RIDE_ID);
    assert.equal(evt.driverLocationEnvelopeData.fixId, restFixId);
    assert.equal(evt.driverLocationEnvelopeData.heading, 50);
    assert.equal(evt.etaUpdatedEnvelopeData.legType, 'DROP');
    assert.equal(evt.etaUpdatedEnvelopeData.routeVersion, 1);
    assert.ok(evt.etaUpdatedEnvelopeData.encodedPolyline);
  });

  it('rejects outdated PICKUP nav progress after IN_PROGRESS and honors destinationVersion bumps', async () => {
    let dirCalls = 0;
    const service = new RideEtaService({
      getDirections: async () => {
        dirCalls++;
        return {
          distanceMeters: 3000 - dirCalls * 100,
          durationSeconds: 360,
          providerName: 'google',
          encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
          path: [
            { latitude: 12.9716, longitude: 77.5946 },
            { latitude: 12.99, longitude: 77.61 },
          ],
          isSyntheticPath: dirCalls === 2, // second call simulates synthetic placeholder
        };
      },
    } as never);

    // Initial DROP route
    const snap1 = await service.refreshEta({
      rideId: RIDE_ID,
      driverPosition: { latitude: 12.9716, longitude: 77.5946 },
      destination: { latitude: 12.99, longitude: 77.61 },
      destinationType: 'DROP',
    });
    assert.equal(snap1?.routeVersion, 1);
    assert.equal(snap1?.destinationVersion, 1);
    assert.ok(snap1?.encodedPolyline);

    // Stale PICKUP nav progress submitted while active leg is DROP -> MUST BE IGNORED
    const snapStaleNav = await service.refreshEta({
      rideId: RIDE_ID,
      driverPosition: { latitude: 12.9717, longitude: 77.5947 },
      destination: { latitude: 12.99, longitude: 77.61 },
      destinationType: 'DROP',
      navProgress: {
        remainingMeters: 50,
        remainingSeconds: 10,
        legType: 'PICKUP',
        destinationVersion: 1,
      },
    });
    assert.equal(snapStaleNav?.stale, true);
    assert.equal(snapStaleNav?.remainingDistanceMeters, 2900);

    // Matching DROP nav progress inside throttle window -> accepted without extra Directions call!
    const snapNav = await service.refreshEta({
      rideId: RIDE_ID,
      driverPosition: { latitude: 12.9718, longitude: 77.5948 },
      destination: { latitude: 12.99, longitude: 77.61 },
      destinationType: 'DROP',
      navProgress: {
        remainingMeters: 2450,
        remainingSeconds: 295,
        legType: 'DROP',
        destinationVersion: 1,
      },
    });
    assert.equal(dirCalls, 1);
    assert.equal(snapNav?.stale, false);
    assert.equal(snapNav?.source, 'driver_nav_sdk');
    assert.equal(snapNav?.remainingDistanceMeters, 2450);

    // Destination bumped (v2) -> must recompute immediately and never adopt synthetic straight geometry
    const newVer = await service.bumpDestinationVersion(RIDE_ID);
    assert.equal(newVer, 2);
    const snapDestV2 = await service.refreshEta({
      rideId: RIDE_ID,
      driverPosition: { latitude: 12.9719, longitude: 77.5949 },
      destination: { latitude: 13.0, longitude: 77.62 },
      destinationType: 'DROP',
      destinationVersion: 2,
    });
    assert.equal(dirCalls, 2);
    assert.equal(snapDestV2?.destinationVersion, 2);
    assert.equal(snapDestV2?.routeVersion, 2);
    assert.equal(snapDestV2?.encodedPolyline, null);
    assert.equal(snapDestV2?.routePath, null);
  });
});
