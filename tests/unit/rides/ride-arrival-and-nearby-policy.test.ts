import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PlatformConfigResolver } from '../../../src/modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import { RIDE_SETTING_KEYS } from '../../../src/modules/admin/system-settings/platform/constants/platform-settings.constants.js';
import type { SystemSettingService } from '../../../src/modules/admin/system-settings/services/system-setting.service.js';
import { evaluateNearbyProximityState } from '../../../src/modules/drivers/services/location/location-pipeline.util.js';
import { LocationService } from '../../../src/modules/drivers/services/location/location.service.js';
import { RideQueryController } from '../../../src/modules/rides/controllers/ride-query.controller.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

describe('Backend Ride Config Cache, Manual Arrival & Nearby Hysteresis Policy', () => {
  it('caches PlatformConfigResolver.getRideConfig without repeating DB queries and invalidates on admin change', async () => {
    let dbCalls = 0;
    let currentPickupRadius = '85';
    let currentNearbyRadius = '420';

    const mockSettingsService = {
      getCategorySettings: async () => {
        dbCalls += 1;
        return new Map([
          [
            'ride.pickup_geofence_meters',
            { value: currentPickupRadius, isSecret: false, version: dbCalls },
          ],
          [
            'ride.driver_nearby_meters',
            { value: currentNearbyRadius, isSecret: false, version: dbCalls },
          ],
          ['ride.arrival_max_accuracy_meters', { value: '35', isSecret: false, version: dbCalls }],
        ]);
      },
    } as unknown as SystemSettingService;

    const resolver = new PlatformConfigResolver(mockSettingsService);
    const first = await resolver.getRideConfig();
    const second = await resolver.getRideConfig();

    assert.equal(dbCalls, 1);
    assert.equal(first.pickupGeofenceMeters, 85);
    assert.equal(second.driverNearbyMeters, 420);
    assert.equal(first.configVersion, 1);

    // Mid-ride admin setting update invalidates cache immediately
    currentPickupRadius = '130';
    currentNearbyRadius = '600';
    resolver.invalidateRideConfigCache();

    const third = await resolver.getRideConfig();
    assert.equal(dbCalls, 2);
    assert.equal(third.pickupGeofenceMeters, 130);
    assert.equal(third.driverNearbyMeters, 600);
    assert.equal(third.arrivalMaxAccuracyMeters, 35);
    assert.equal(third.configVersion, 2);
  });

  it('computes nearby proximity with hysteresis strictly independent of one-shot push notification history', async () => {
    const pushEvents: unknown[] = [];
    const redisStore = new Map<string, string>();
    const pickupLat = 12.9716;
    const pickupLng = 77.5946;

    const fakeRedisClient = {
      get: async (k: string) => redisStore.get(k) ?? null,
      set: async (k: string, v: string, ...args: string[]) => {
        if (args.includes('NX') && redisStore.has(k)) return null;
        redisStore.set(k, v);
        return 'OK';
      },
      del: async (k: string) => {
        redisStore.delete(k);
        return 1;
      },
    };

    const mockResolver = {
      getRideConfig: async () => ({
        requestExpiryMinutes: 5,
        dispatchTimeoutSeconds: 10,
        dispatchBatchSize: 3,
        searchRadiusMeters: 3000,
        maxSearchRadiusMeters: 10000,
        cancellationGraceMinutes: 2,
        defaultCancellationFee: 50,
        commissionMinOnlineBalance: 0,
        scheduledMinLeadMinutes: 30,
        scheduledMaxAdvanceDays: 7,
        pickupGeofenceMeters: 100,
        dropGeofenceMeters: 100,
        driverNearbyMeters: 400,
        arrivalMaxAccuracyMeters: 50,
        arrivalRequiredFixes: 3,
        arrivalMaxFixAgeMs: 30000,
        manualArrivalFixMaxAgeMs: 120000,
        configVersion: 3,
      }),
    };

    const service = new LocationService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { provider: { client: fakeRedisClient } } as never,
      {
        findActiveByDriver: async () => ({
          id: 'ride-hyst',
          customerId: 'cust-1',
          driverId: 'drv-1',
          status: 'DRIVER_ARRIVING',
          request: { pickupLat, pickupLng },
        }),
      } as never,
      {
        publish: async (evt: unknown) => {
          pushEvents.push(evt);
        },
      } as never,
      undefined,
      undefined,
      undefined,
      mockResolver as never,
    );

    // 1. Enter <= 400m (approx 200m N)
    const enter = await service.evaluateNearbyForActiveRide({
      driverId: 'drv-1',
      latitude: pickupLat + 0.0018,
      longitude: pickupLng,
    });
    assert.deepEqual(enter, { isNearby: true, driverNearbyMeters: 400 });
    assert.equal(pushEvents.length, 1);

    // 2. Hysteresis zone: ~440m N (inside 400 + 80 = 480m exit) remains nearby
    const hold = await service.evaluateNearbyForActiveRide({
      driverId: 'drv-1',
      latitude: pickupLat + 0.00395,
      longitude: pickupLng,
    });
    assert.deepEqual(hold, { isNearby: true, driverNearbyMeters: 400 });

    // 3. Drive away beyond exit radius (~650m N) -> flips isNearby=false EVEN THOUGH push flag stays set!
    const leave = await service.evaluateNearbyForActiveRide({
      driverId: 'drv-1',
      latitude: pickupLat + 0.0059,
      longitude: pickupLng,
    });
    assert.deepEqual(leave, { isNearby: false, driverNearbyMeters: 400 });
    assert.ok(redisStore.has('ride:nearby-sent:ride-hyst'));

    // 4. Re-enter <= 400m -> isNearby=true again without duplicating push notification
    const reenter = await service.evaluateNearbyForActiveRide({
      driverId: 'drv-1',
      latitude: pickupLat + 0.0015,
      longitude: pickupLng,
    });
    assert.deepEqual(reenter, { isNearby: true, driverNearbyMeters: 400 });
    assert.equal(pushEvents.length, 1);
  });

  it('RideQueryController.getConfig serves canonical policy via PlatformConfigResolver', async () => {
    const mockResolver = {
      getRideConfig: async () => ({
        requestExpiryMinutes: 5,
        dispatchTimeoutSeconds: 10,
        dispatchBatchSize: 3,
        searchRadiusMeters: 3000,
        maxSearchRadiusMeters: 10000,
        cancellationGraceMinutes: 2,
        defaultCancellationFee: 50,
        commissionMinOnlineBalance: 0,
        scheduledMinLeadMinutes: 30,
        scheduledMaxAdvanceDays: 7,
        pickupGeofenceMeters: 75,
        dropGeofenceMeters: 90,
        driverNearbyMeters: 450,
        arrivalMaxAccuracyMeters: 40,
        arrivalRequiredFixes: 3,
        arrivalMaxFixAgeMs: 30000,
        manualArrivalFixMaxAgeMs: 120000,
        configVersion: 9,
      }),
    };

    const controller = new RideQueryController(
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      mockResolver as never,
    );

    let sent: unknown = null;
    await controller.getConfig(
      {} as FastifyRequest,
      {
        send: (body: unknown) => {
          sent = body;
        },
      } as unknown as FastifyReply,
    );

    assert.deepEqual(sent, {
      data: {
        pickupGeofenceMeters: 75,
        dropGeofenceMeters: 90,
        driverNearbyMeters: 450,
        arrivalMaxAccuracyMeters: 40,
        arrivalRequiredFixes: 3,
        arrivalMaxFixAgeMs: 30000,
        manualArrivalFixMaxAgeMs: 120000,
        configVersion: 9,
      },
    });
  });

  it('evaluateNearbyProximityState suppresses nearby when status is DRIVER_ARRIVED or distance invalid', () => {
    assert.equal(
      evaluateNearbyProximityState({
        wasNearby: true,
        distanceMeters: 10,
        entryRadiusMeters: 500,
        rideStatus: 'DRIVER_ARRIVED',
      }).isNearby,
      false,
    );
    assert.equal(
      evaluateNearbyProximityState({
        wasNearby: true,
        distanceMeters: null,
        entryRadiusMeters: 500,
        rideStatus: 'ACCEPTED',
      }).isNearby,
      false,
    );
  });
});

describe('PlatformConfigResolver Redis cross-process invalidation & dispatch bounds', () => {
  it('propagates ride config cache invalidation across processes via shared Redis version key', async () => {
    let sharedVersion: string | null = null;
    let dbReads = 0;
    const settings = new Map<string, { value: string }>([
      [RIDE_SETTING_KEYS.DISPATCH_TIMEOUT_SECONDS, { value: '20' }],
      [RIDE_SETTING_KEYS.REQUEST_EXPIRY_MINUTES, { value: '6' }],
      [RIDE_SETTING_KEYS.DISPATCH_MAX_ROUNDS, { value: '4' }],
      [RIDE_SETTING_KEYS.DISPATCH_MAX_ATTEMPTED_DRIVERS, { value: '12' }],
    ]);

    const systemSettingService = {
      getCategorySettings: async () => {
        dbReads += 1;
        return new Map(settings);
      },
    } as unknown as SystemSettingService;

    const redisService = {
      provider: {
        client: {
          get: async () => sharedVersion,
          incr: async () => {
            sharedVersion = String(Number(sharedVersion ?? '0') + 1);
            return Number(sharedVersion);
          },
        },
      },
    } as never;

    const workerResolver = new PlatformConfigResolver(systemSettingService, redisService);
    const adminApiResolver = new PlatformConfigResolver(systemSettingService, redisService);

    const initial = await workerResolver.getRideConfig();
    assert.equal(initial.dispatchTimeoutSeconds, 20);
    assert.equal(initial.requestExpiryMinutes, 6);
    assert.equal(initial.dispatchMaxRounds, 4);
    assert.equal(initial.dispatchMaxAttemptedDrivers, 12);
    assert.equal(dbReads, 1);

    // Worker cache hit when Redis shared version is unchanged
    await workerResolver.getRideConfig();
    assert.equal(dbReads, 1);

    // Admin API process updates settings & invalidates Redis shared version
    settings.set(RIDE_SETTING_KEYS.DISPATCH_TIMEOUT_SECONDS, { value: '45' });
    settings.set(RIDE_SETTING_KEYS.REQUEST_EXPIRY_MINUTES, { value: '9' });
    settings.set(RIDE_SETTING_KEYS.DISPATCH_MAX_ROUNDS, { value: '7' });
    settings.set(RIDE_SETTING_KEYS.DISPATCH_MAX_ATTEMPTED_DRIVERS, { value: '35' });
    await adminApiResolver.invalidateRideConfigCacheAsync();

    // Worker process observes bumped Redis version without forceRefresh and reloads DB
    const refreshed = await workerResolver.getRideConfig();
    assert.equal(refreshed.dispatchTimeoutSeconds, 45);
    assert.equal(refreshed.requestExpiryMinutes, 9);
    assert.equal(refreshed.dispatchMaxRounds, 7);
    assert.equal(refreshed.dispatchMaxAttemptedDrivers, 35);
    assert.equal(dbReads, 2);

    // Subsequent read in worker hits fresh cache
    await workerResolver.getRideConfig();
    assert.equal(dbReads, 2);
  });
});
