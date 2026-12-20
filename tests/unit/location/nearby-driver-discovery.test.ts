import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NearbyDriverService } from '../../../src/modules/location/core-services/nearby-driver.service.js';
import { CoordinateService } from '../../../src/modules/location/core-services/coordinate.service.js';
import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';

describe('Backend nearby-driver discovery, privacy & resilience', () => {
  it('widens across 2km–5km rings when includeEta=false and supports >3 dynamic active categories', async () => {
    const vehicleTypes = [
      { id: 'vt-auto', code: 'AUTO', name: 'Auto', category: 'auto', isActive: true },
      { id: 'vt-bike', code: 'BIKE', name: 'Bike', category: 'bike', isActive: true },
      { id: 'vt-mini', code: 'CAB_MINI', name: 'Cab Mini', category: 'car', isActive: true },
      { id: 'vt-eco', code: 'CAB_ECONOMY', name: 'Cab Economy', category: 'car', isActive: true },
      { id: 'vt-prem', code: 'CAB_PREMIUM', name: 'Cab Premium', category: 'car', isActive: true },
      { id: 'vt-xl', code: 'CAB_XL', name: 'Cab XL', category: 'car', isActive: true },
    ];

    const calls: number[] = [];
    const service = new RideRequestService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { listActive: async () => vehicleTypes } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        find: async ({ radiusMeters }: { radiusMeters: number }) => {
          calls.push(radiusMeters);
          if (radiusMeters <= 2_000) {
            return {
              outcome: 'ok',
              drivers: [
                {
                  driverId: 'raw-uuid-bike-1',
                  latitude: 12.9718123,
                  longitude: 77.5948123,
                  distanceMeters: 280,
                  heading: 405,
                  vehicleTypeId: 'vt-bike',
                  vehicleTypeCode: 'BIKE',
                },
                {
                  driverId: 'raw-uuid-mini-1',
                  latitude: 12.9722123,
                  longitude: 77.5951123,
                  distanceMeters: 420,
                  heading: -45,
                  vehicleTypeId: 'vt-mini',
                  vehicleTypeCode: 'CAB_MINI',
                },
                {
                  driverId: 'raw-uuid-eco-1',
                  latitude: 12.9730123,
                  longitude: 77.5955123,
                  distanceMeters: 850,
                  heading: 120,
                  vehicleTypeId: 'vt-eco',
                  vehicleTypeCode: 'CAB_ECONOMY',
                },
              ],
            };
          }
          // Auto sits at 3.2 km (would be missed if step 2km broke at >=3 types or includeEta=false!)
          return {
            outcome: 'ok',
            drivers: [
              {
                driverId: 'raw-uuid-auto-1',
                latitude: 12.9999123,
                longitude: 77.5946123,
                distanceMeters: 3150,
                heading: 180,
                vehicleTypeId: 'vt-auto',
                vehicleTypeCode: 'AUTO',
              },
              {
                driverId: 'raw-uuid-xl-1',
                latitude: 13.005,
                longitude: 77.601,
                distanceMeters: 3900,
                heading: 90,
                vehicleTypeId: 'vt-xl',
                vehicleTypeCode: 'CAB_XL',
              },
            ],
          };
        },
      } as never,
      {} as never,
    );

    const res = await service.findNearbyDrivers({
      lat: 12.9716,
      lng: 77.5946,
      radiusMeters: 5_000,
      perVehicleTypeLimit: 2,
      includeEta: false,
    });

    assert.deepEqual(calls, [2_000, 5_000]);
    assert.equal(res.searchRadiusMeters, 5_000);
    assert.equal(res.drivers.length, 5);
    assert.ok(res.drivers.some((d) => d.vehicleTypeCode === 'AUTO'));
    assert.ok(res.drivers.some((d) => d.vehicleTypeCode === 'CAB_XL'));

    // Privacy: unassigned spot IDs are anonymized and coordinates quantized
    const bike = res.drivers.find((d) => d.vehicleTypeCode === 'BIKE')!;
    assert.ok(bike.driverId.startsWith('spot_'));
    assert.notEqual(bike.driverId, 'raw-uuid-bike-1');
    assert.equal(bike.heading, 45);

    const mini = res.drivers.find((d) => d.vehicleTypeCode === 'CAB_MINI')!;
    assert.equal(mini.heading, 315);
    assert.ok(Math.abs(mini.latitude - 12.9722123) <= 0.0001);
  });

  it('NearbyDriverService deduplicates drivers and drops invalid or stale locations', async () => {
    const staleDate = new Date(Date.now() - 10 * 60_000);
    const freshDate = new Date();
    const service = new NearbyDriverService(
      { cellsCovering: () => ['cell-1'] } as never,
      {
        findNearbyDrivers: async () => [
          {
            driverId: 'drv-valid',
            latitude: 12.9716,
            longitude: 77.5946,
            distanceMeters: 120,
            recordedAt: freshDate,
            heading: 725,
            bearing: null,
            vehicleTypeId: 'vt-auto',
            vehicleTypeCode: 'AUTO',
          },
          {
            driverId: 'drv-valid', // duplicate
            latitude: 12.972,
            longitude: 77.595,
            distanceMeters: 200,
            recordedAt: freshDate,
            heading: 90,
            bearing: null,
            vehicleTypeId: 'vt-auto',
            vehicleTypeCode: 'AUTO',
          },
          {
            driverId: 'drv-zero',
            latitude: 0,
            longitude: 0,
            distanceMeters: 0,
            recordedAt: freshDate,
            heading: 0,
            bearing: null,
            vehicleTypeId: 'vt-auto',
            vehicleTypeCode: 'AUTO',
          },
          {
            driverId: 'drv-stale',
            latitude: 12.973,
            longitude: 77.596,
            distanceMeters: 300,
            recordedAt: staleDate,
            heading: 10,
            bearing: null,
            vehicleTypeId: 'vt-auto',
            vehicleTypeCode: 'AUTO',
          },
        ],
      } as never,
      { driversInCells: async () => ['drv-valid', 'drv-zero', 'drv-stale'] } as never,
      new CoordinateService(),
      {
        nearbyRequested: () => {},
        nearbyCandidates: () => {},
        noLiveCandidates: () => {},
        postgisFallback: () => {},
        redisError: () => {},
      } as never,
    );

    const result = await service.find({
      origin: { latitude: 12.9716, longitude: 77.5946 },
      radiusMeters: 3000,
    });
    assert.equal(result.outcome, 'ok');
    assert.equal(result.drivers.length, 1);
    assert.equal(result.drivers[0]?.driverId, 'drv-valid');
    assert.equal(result.drivers[0]?.heading, 5);
  });
});
