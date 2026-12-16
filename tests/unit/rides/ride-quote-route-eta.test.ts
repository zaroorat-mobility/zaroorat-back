import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PricingRateCard } from '../../../src/config/index.js';
import { PricingService } from '../../../src/modules/pricing/services/pricing.service.js';
import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';

const RATE_CARD: PricingRateCard = Object.freeze({
  baseFare: 30,
  minimumFare: 35,
  perKm: 12,
  perMinute: 1,
  perWaitingMinute: 2,
  freeWaitingMin: 3,
  bookingFee: 0,
  platformFeePct: 0,
  platformFeeFlat: 0,
  taxRatePct: 5,
  commissionRatePct: 20,
});

describe('Quote per-category driver ETAs & multi-stop route geometry', () => {
  it('computes per-category nearbyDriverEtaMin cleanly on every option without leaking across categories', async () => {
    const vehicleTypes = [
      {
        id: 'vt-auto',
        code: 'AUTO',
        name: 'Auto',
        category: 'auto',
        hasAc: false,
        badge: null,
        description: null,
        icon: null,
        imageUrl: null,
        passengerCapacity: 3,
        luggageCapacity: 1,
        isActive: true,
      },
      {
        id: 'vt-bike',
        code: 'BIKE',
        name: 'Bike',
        category: 'bike',
        hasAc: false,
        badge: null,
        description: null,
        icon: null,
        imageUrl: null,
        passengerCapacity: 1,
        luggageCapacity: 0,
        isActive: true,
      },
      {
        id: 'vt-cab',
        code: 'CAB_MINI',
        name: 'Cab Mini',
        category: 'car',
        hasAc: false,
        badge: 'NON AC',
        description: null,
        icon: null,
        imageUrl: null,
        passengerCapacity: 4,
        luggageCapacity: 2,
        isActive: true,
      },
    ];

    const drivers = [
      {
        driverId: 'drv-auto-1',
        latitude: 12.974,
        longitude: 77.594,
        distanceMeters: 420,
        heading: 90,
        vehicleTypeId: 'vt-auto',
        vehicleTypeCode: 'AUTO',
      },
      {
        driverId: 'drv-bike-1',
        latitude: 12.972,
        longitude: 77.595,
        distanceMeters: 210,
        heading: 45,
        vehicleTypeId: 'vt-bike',
        vehicleTypeCode: 'BIKE',
      },
    ];

    let capturedPerCategoryLimit: number | undefined;
    const requestedRadii: Array<number | undefined> = [];

    const service = new RideRequestService(
      { findActiveByCustomer: async () => null } as never,
      { findActiveByCustomer: async () => null } as never,
      {} as never,
      {
        rateCardFor: () => RATE_CARD,
        estimateRoute: async () => ({
          distanceKm: 1.8,
          durationMin: 7,
          source: 'google',
          path: [
            { latitude: 12.975, longitude: 77.593 },
            { latitude: 12.9735, longitude: 77.5942 },
            { latitude: 12.9716, longitude: 77.596 },
          ],
        }),
        rateCardsWithRuleMetaForPoint: async () =>
          new Map(
            vehicleTypes.map((v) => [v.id, { card: RATE_CARD, ruleId: 'rule-1', ruleVersion: 1 }]),
          ),
        calculateFareQuote: async () => ({
          estimatedDistanceKm: 1.8,
          estimatedDurationMin: 7,
          baseFare: 30,
          distanceFare: 21.6,
          timeFare: 7,
          waitingCharge: 0,
          bookingFee: 0,
          surgeMultiplier: 1,
          surgeAmount: 0,
          subtotal: 58.6,
          discountAmount: 0,
          taxAmount: 2.93,
          platformFee: 0,
          totalFare: 61.53,
          driverEarning: 49.2,
          platformCommission: 12.33,
        }),
      } as never,
      {
        resolveSurgeDetailsForTypes: async () => new Map(),
      } as never,
      { quotePromo: async () => ({ applied: false, discountAmount: 0 }) } as never,
      { listActive: async () => vehicleTypes } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        resolvePickupContext: async () => ({
          city: { code: 'BLR', timezone: 'Asia/Kolkata', maxSurgeMultiplier: 2 },
          cityTimeZone: 'Asia/Kolkata',
        }),
        assertDropServiceable: async () => {},
        assertVehicleTypeServiceable: async () => {},
      } as never,
      {
        find: async (search: { perVehicleTypeLimit?: number; radiusMeters?: number }) => {
          capturedPerCategoryLimit = search.perVehicleTypeLimit;
          requestedRadii.push(search.radiusMeters);
          return { outcome: 'ok', drivers };
        },
      } as never,
      {} as never,
      {
        getDistanceMatrix: async (
          origins: Array<{ latitude: number; longitude: number }>,
          _destinations: Array<{ latitude: number; longitude: number }>,
          _pinned?: string,
          options?: { travelMode?: 'DRIVE' | 'TWO_WHEELER' },
        ) => ({
          status: 'ok',
          providerName: 'google',
          cells: origins.map(
            () =>
              options?.travelMode === 'TWO_WHEELER'
                ? [{ distanceMeters: 250, durationSeconds: 80, status: 'OK' }] // Bike: ceil(80/60) = 2 min
                : [{ distanceMeters: 500, durationSeconds: 185, status: 'OK' }], // Auto: ceil(185/60) = 4 min
          ),
        }),
      } as never,
    );

    const quote = await service.createQuote({
      pickupLat: 12.975,
      pickupLng: 77.593,
      dropLat: 12.9716,
      dropLng: 77.596,
      userId: 'user-1',
    });

    assert.equal(capturedPerCategoryLimit, 2);
    assert.deepEqual(requestedRadii, [undefined, 12_000]);
    assert.equal(quote.nearbyDriverEtaMin, 2);
    assert.equal(quote.nearbyDriverEtaStatus, 'ok');
    assert.equal(quote.routeIsSynthetic, undefined);

    const autoOpt = quote.options.find((o) => o.vehicleTypeCode === 'AUTO');
    const bikeOpt = quote.options.find((o) => o.vehicleTypeCode === 'BIKE');
    const cabOpt = quote.options.find((o) => o.vehicleTypeCode === 'CAB_MINI');

    assert.equal(autoOpt?.nearbyDriverEtaStatus, 'ok');
    assert.equal(autoOpt?.nearbyDriverEtaMin, 4);
    assert.equal(autoOpt?.nearbyDriversCount, 1);
    assert.equal(autoOpt?.estimatedDurationMin, 7);
    assert.equal(autoOpt?.estimatedDistanceKm, 1.8);

    assert.equal(bikeOpt?.nearbyDriverEtaStatus, 'ok');
    assert.equal(bikeOpt?.nearbyDriverEtaMin, 2);
    assert.equal(bikeOpt?.nearbyDriversCount, 1);
    assert.equal(bikeOpt?.estimatedDurationMin, 7);

    // Cab Mini has 0 nearby drivers -> must report 'no_drivers', never inherit Auto/Bike ETA
    assert.equal(cabOpt?.nearbyDriverEtaStatus, 'no_drivers');
    assert.equal(cabOpt?.nearbyDriverEtaMin, null);
    assert.equal(cabOpt?.nearbyDriversCount, 0);
    assert.equal(cabOpt?.estimatedDurationMin, 7);

    // Nearby driver spots are annotated with their matrix ETA
    assert.equal(quote.nearbyDrivers[0]?.etaMinutes, 4);
    assert.equal(quote.nearbyDrivers[1]?.etaMinutes, 2);
  });

  it('PricingService.estimateRoute uses single multi-stop Google call with intermediates when available', async () => {
    let directionsCalls = 0;
    let capturedIntermediates: Array<{ latitude: number; longitude: number }> | undefined;

    const pricing = new PricingService(
      {} as never,
      { finalFareRuleMissing: () => {} } as never,
      {
        getDirections: async (
          _origin: { latitude: number; longitude: number },
          _dest: { latitude: number; longitude: number },
          _pinned?: string,
          opts?: { intermediates?: Array<{ latitude: number; longitude: number }> },
        ) => {
          directionsCalls += 1;
          capturedIntermediates = opts?.intermediates;
          return {
            distanceMeters: 6400,
            durationSeconds: 960,
            providerName: 'google',
            path: [
              { latitude: 12.97, longitude: 77.59 },
              { latitude: 12.975, longitude: 77.6 },
              { latitude: 12.98, longitude: 77.61 },
            ],
            encodedPolyline: 'abc',
          };
        },
      } as never,
    );

    const estimate = await pricing.estimateRoute([
      { lat: 12.97, lng: 77.59 },
      { lat: 12.975, lng: 77.6 },
      { lat: 12.98, lng: 77.61 },
    ]);

    assert.equal(directionsCalls, 1);
    assert.deepEqual(capturedIntermediates, [{ latitude: 12.975, longitude: 77.6 }]);
    assert.equal(estimate.distanceKm, 6.4);
    assert.equal(estimate.durationMin, 16);
    assert.equal(estimate.source, 'google');
    assert.equal(estimate.isSyntheticPath, undefined);
  });

  it('findNearbyDrivers returns per-category matrix ETAs when includeEta=true', async () => {
    const drivers = [
      {
        driverId: 'drv-auto-1',
        latitude: 12.974,
        longitude: 77.594,
        distanceMeters: 420,
        heading: 90,
        vehicleTypeId: 'vt-auto',
        vehicleTypeCode: 'AUTO',
        vehicleTypeIcon: '01a24702-1a4f-7014-bde6-1b57b593bdf9',
      },
      {
        driverId: 'drv-cab-1',
        latitude: 12.979,
        longitude: 77.598,
        distanceMeters: 950,
        heading: 180,
        vehicleTypeId: 'vt-cab',
        vehicleTypeCode: 'CAB_MINI',
        vehicleTypeIcon: 'cab-mini',
      },
    ];

    const service = new RideRequestService(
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
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        find: async () => ({ outcome: 'ok', drivers }),
      } as never,
      {} as never,
      {
        getDistanceMatrix: async () => ({
          status: 'ok',
          providerName: 'google',
          cells: [
            [{ distanceMeters: 500, durationSeconds: 110, status: 'OK' }],
            [{ distanceMeters: 1200, durationSeconds: 290, status: 'OK' }],
          ],
        }),
      } as never,
    );

    const res = await service.findNearbyDrivers({
      lat: 12.975,
      lng: 77.593,
      perVehicleTypeLimit: 2,
      includeEta: true,
    });

    assert.equal(res.nearbyDriverEtaStatus, 'ok');
    assert.equal(res.nearbyDriverEtaMin, 2);
    assert.equal(res.drivers[0]?.etaMinutes, 2);
    assert.equal(
      res.drivers[0]?.mapIconUrl,
      '/api/v1/vehicle-types/images/01a24702-1a4f-7014-bde6-1b57b593bdf9',
    );
    assert.equal(res.drivers[1]?.etaMinutes, 5);
    assert.equal(res.drivers[1]?.mapIconUrl, undefined);
    assert.equal(res.categoryEtas?.length, 2);
    assert.equal(
      res.categoryEtas?.find((c) => c.vehicleTypeCode === 'AUTO')?.nearbyDriverEtaMin,
      2,
    );
    assert.equal(
      res.categoryEtas?.find((c) => c.vehicleTypeCode === 'CAB_MINI')?.nearbyDriverEtaMin,
      5,
    );
  });

  it('computes distinct TWO_WHEELER trip duration for Bike vs DRIVE duration for Cabs and Auto', async () => {
    const vehicleTypes = [
      {
        id: 'vt-auto',
        code: 'AUTO',
        name: 'Auto',
        category: 'auto',
        hasAc: false,
        badge: null,
        description: null,
        icon: null,
        imageUrl: null,
        passengerCapacity: 3,
        luggageCapacity: 1,
        isActive: true,
      },
      {
        id: 'vt-bike',
        code: 'BIKE',
        name: 'Bike',
        category: 'bike',
        hasAc: false,
        badge: null,
        description: null,
        icon: null,
        imageUrl: null,
        passengerCapacity: 1,
        luggageCapacity: 0,
        isActive: true,
      },
      {
        id: 'vt-cab',
        code: 'CAB_MINI',
        name: 'Cab Mini',
        category: 'car',
        hasAc: false,
        badge: 'NON AC',
        description: null,
        icon: null,
        imageUrl: null,
        passengerCapacity: 4,
        luggageCapacity: 2,
        isActive: true,
      },
    ];

    const capturedModes: Array<string | undefined> = [];
    const pricing = new PricingService(
      {} as never,
      { finalFareRuleMissing: () => {} } as never,
      {
        getDirections: async (
          _origin: { latitude: number; longitude: number },
          _dest: { latitude: number; longitude: number },
          _pinned?: string,
          opts?: { travelMode?: 'DRIVE' | 'TWO_WHEELER' },
        ) => {
          capturedModes.push(opts?.travelMode);
          const isBike = opts?.travelMode === 'TWO_WHEELER';
          return {
            distanceMeters: isBike ? 1100 : 1300,
            durationSeconds: isBike ? 150 : 250, // Bike: 3 min, Drive: 4 min
            providerName: 'google',
            path: [
              { latitude: 12.975, longitude: 77.593 },
              { latitude: 12.9716, longitude: 77.596 },
            ],
          };
        },
      } as never,
    );

    const service = new RideRequestService(
      { findActiveByCustomer: async () => null } as never,
      { findActiveByCustomer: async () => null } as never,
      {} as never,
      {
        rateCardFor: () => RATE_CARD,
        estimateRoute: (
          pts: Array<{ lat: number; lng: number }>,
          opts?: { travelMode?: 'DRIVE' | 'TWO_WHEELER' },
        ) => pricing.estimateRoute(pts, opts),
        rateCardsWithRuleMetaForPoint: async () =>
          new Map(
            vehicleTypes.map((v) => [v.id, { card: RATE_CARD, ruleId: 'rule-1', ruleVersion: 1 }]),
          ),
        calculateFareQuote: async (args: {
          pickupLat: number;
          pickupLng: number;
          dropLat: number;
          dropLng: number;
          vehicleTypeId: string;
          trip?: { distanceKm: number; durationMin: number; source: string };
        }) =>
          pricing.calculateFareQuote({
            pickupLat: args.pickupLat,
            pickupLng: args.pickupLng,
            dropLat: args.dropLat,
            dropLng: args.dropLng,
            vehicleTypeId: args.vehicleTypeId,
            rateCard: RATE_CARD,
            ...(args.trip ? { trip: args.trip } : {}),
          }),
      } as never,
      { resolveSurgeDetailsForTypes: async () => new Map() } as never,
      { quotePromo: async () => ({ applied: false, discountAmount: 0 }) } as never,
      { listActive: async () => vehicleTypes } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        resolvePickupContext: async () => ({
          city: { code: 'BLR', timezone: 'Asia/Kolkata', maxSurgeMultiplier: 2 },
          cityTimeZone: 'Asia/Kolkata',
        }),
        assertDropServiceable: async () => {},
        assertVehicleTypeServiceable: async () => {},
      } as never,
      { find: async () => ({ outcome: 'ok', drivers: [] }) } as never,
      {} as never,
      {
        getDistanceMatrix: async () => ({ status: 'no_drivers', cells: [], providerName: 'none' }),
      } as never,
    );

    const quote = await service.createQuote({
      pickupLat: 12.975,
      pickupLng: 77.593,
      dropLat: 12.9716,
      dropLng: 77.596,
      userId: 'user-2',
    });

    assert.equal(capturedModes.includes('TWO_WHEELER'), true);
    assert.equal(quote.estimatedDurationMin, 4);
    assert.equal(quote.options.find((o) => o.vehicleTypeCode === 'AUTO')?.estimatedDurationMin, 4);
    assert.equal(
      quote.options.find((o) => o.vehicleTypeCode === 'CAB_MINI')?.estimatedDurationMin,
      4,
    );
    assert.equal(quote.options.find((o) => o.vehicleTypeCode === 'BIKE')?.estimatedDurationMin, 3);
    assert.equal(quote.options.find((o) => o.vehicleTypeCode === 'BIKE')?.estimatedDistanceKm, 1.1);
  });
});
