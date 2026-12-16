import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';
import type { PricingRateCard } from '../../../src/config/index.js';

const RATE_CARD: PricingRateCard = Object.freeze({
  baseFare: 40,
  minimumFare: 50,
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

describe('RideRequestService dynamic requestExpiryMinutes policy', () => {
  it('uses PlatformConfigResolver.getRideConfig().requestExpiryMinutes in createRequest and boostRequest', async () => {
    let requestExpiryMinutes = 12;
    const createdInputs: Array<Record<string, unknown>> = [];
    const boostCalls: Array<{ requestId: string; boostAmount: number; expiresAt: Date }> = [];
    const publishedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];

    const service = new RideRequestService(
      {
        create: async (input: Record<string, unknown>) => {
          createdInputs.push(input);
          return {
            id: `req_${createdInputs.length}`,
            customerId: input.customerId,
            status: 'CREATED',
            expiresAt: input.expiresAt,
            quotedFare: input.quotedFare,
          };
        },
        createStops: async () => {},
        findActiveByCustomer: async () => null,
        lockForUpdate: async (requestId: string) => ({
          id: requestId,
          customerId: 'cust-1',
          status: 'SEARCHING',
          quotedFare: 150,
        }),
        applyBoost: async (
          requestId: string,
          boostAmount: { toNumber?: () => number },
          expiresAt: Date,
        ) => {
          boostCalls.push({
            requestId,
            boostAmount: Number(boostAmount),
            expiresAt,
          });
          return {
            id: requestId,
            quotedFare: 150,
            expiresAt,
          };
        },
      } as never,
      { findActiveByCustomer: async () => null } as never,
      {} as never,
      {
        rateCardFor: () => RATE_CARD,
        estimateRoute: async () => ({
          distanceKm: 4,
          durationMin: 12,
          source: 'haversine',
          path: [],
        }),
        resolveRateCard: async () => ({
          card: RATE_CARD,
          ruleId: 'rule-1',
          ruleVersion: 1,
        }),
        calculateFareQuote: async () => ({
          estimatedDistanceKm: 4,
          estimatedDurationMin: 12,
          baseFare: 40,
          distanceFare: 48,
          timeFare: 12,
          waitingCharge: 0,
          bookingFee: 0,
          surgeMultiplier: 1,
          surgeAmount: 0,
          subtotal: 100,
          discountAmount: 0,
          taxAmount: 5,
          platformFee: 0,
          totalFare: 105,
          driverEarning: 85,
          platformCommission: 20,
        }),
      } as never,
      {
        resolveSurgeDetail: async () => ({ multiplier: 1, windowId: null, reason: null }),
      } as never,
      {} as never,
      {
        requireActive: async () => ({ id: 'vt-cab-1', code: 'CAB_MINI', name: 'Cab Mini' }),
      } as never,
      { findByUserId: async () => ({ firstName: 'A', lastName: 'Rider' }) } as never,
      { findRidePin: async () => ({ ridePinVerifier: 'hash' }) } as never,
      {
        execute: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
      } as never,
      {
        publish: async (event: { type: string; data: Record<string, unknown> }) => {
          publishedEvents.push(event);
        },
      } as never,
      { requestCreated: () => {} } as never,
      { riderDebt: async () => ({ blocked: false, outstanding: 0, limit: 0 }) } as never,
      {
        assertPickupServiceable: async () => ({
          code: 'SGR',
          cityTimeZone: 'Asia/Kolkata',
          maxSurgeMultiplier: 3,
        }),
        assertDropServiceable: async () => {},
      } as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        getRideConfig: async () => ({ requestExpiryMinutes }),
      } as never,
    );

    const t1Before = Date.now();
    await service.createRequest({
      customerId: 'cust-1',
      vehicleTypeId: 'vt-cab-1',
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: 34.12,
      dropLng: 74.83,
    });
    const firstExpiresAt = createdInputs[0]?.expiresAt as Date;
    assert.ok(firstExpiresAt instanceof Date);
    const firstMinutes = (firstExpiresAt.getTime() - t1Before) / 60_000;
    assert.ok(
      firstMinutes >= 11.9 && firstMinutes <= 12.1,
      `expected ~12 minutes expiry from Admin Panel setting, got ${firstMinutes}`,
    );

    // Admin lowers requestExpiryMinutes to 2 minutes; next createRequest uses 2m.
    requestExpiryMinutes = 2;
    const t2Before = Date.now();
    await service.createRequest({
      customerId: 'cust-1',
      vehicleTypeId: 'vt-cab-1',
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: 34.12,
      dropLng: 74.83,
    });
    const secondExpiresAt = createdInputs[1]?.expiresAt as Date;
    const secondMinutes = (secondExpiresAt.getTime() - t2Before) / 60_000;
    assert.ok(
      secondMinutes >= 1.9 && secondMinutes <= 2.1,
      `expected ~2 minutes expiry after Admin Panel update, got ${secondMinutes}`,
    );

    // boostRequest also resets expiresAt using live requestExpiryMinutes (e.g. 14m).
    requestExpiryMinutes = 14;
    const boostBefore = Date.now();
    await service.boostRequest('req_1', 'cust-1', 20);
    assert.equal(boostCalls.length, 1);
    const boostMinutes = (boostCalls[0]!.expiresAt.getTime() - boostBefore) / 60_000;
    assert.ok(
      boostMinutes >= 13.9 && boostMinutes <= 14.1,
      `expected boost expiresAt ~14 minutes, got ${boostMinutes}`,
    );
    const boostEvent = publishedEvents.find((e) => e.type === 'ride.request.boosted');
    assert.ok(boostEvent);
    assert.equal(boostEvent.data.expiresAt, boostCalls[0]!.expiresAt.toISOString());
  });
});
