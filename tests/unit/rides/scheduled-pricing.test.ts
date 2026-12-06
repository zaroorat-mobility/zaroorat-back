import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  rideServiceTypeSchema,
  createFareRuleBodySchema,
} from '../../../src/modules/admin/pricing-management/fare/fare.schemas.js';
import { quoteFareSchema } from '../../../src/modules/rides/schemas/ride.schemas.js';
import {
  ScheduledTooFarError,
  ScheduledTooSoonError,
} from '../../../src/modules/rides/errors/ride.errors.js';
import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';
import { DEFAULT_PLATFORM_SETTINGS } from '../../../src/modules/app-config/services/app-config.service.js';
import { rideConfig, type PricingRateCard } from '../../../src/config/index.js';

const RATE_CARD_INSTANT: PricingRateCard = Object.freeze({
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

const RATE_CARD_SCHEDULED: PricingRateCard = Object.freeze({
  baseFare: 80,
  minimumFare: 120,
  perKm: 15,
  perMinute: 1.5,
  perWaitingMinute: 2,
  freeWaitingMin: 5,
  bookingFee: 10,
  platformFeePct: 0,
  platformFeeFlat: 0,
  taxRatePct: 5,
  commissionRatePct: 20,
});

describe('Phase 1 Scheduled Ride Pricing & Policies', () => {
  it('accepts instant and scheduled fare rules while blocking rental and outstation until Phases 2/3', () => {
    assert.equal(rideServiceTypeSchema.parse('scheduled'), 'scheduled');
    assert.equal(rideServiceTypeSchema.parse('INSTANT'), 'INSTANT');
    assert.equal(rideServiceTypeSchema.safeParse('rental').success, false);
    assert.equal(rideServiceTypeSchema.safeParse('outstation').success, false);

    const parsedCreate = createFareRuleBodySchema.safeParse({
      vehicleType: 'CAB_MINI',
      cityCode: 'SGR',
      serviceType: 'scheduled',
      baseFare: 80,
      minimumFare: 100,
      perKmRate: 14,
      perMinuteRate: 1.5,
      effectiveFrom: '2026-12-01T00:00:00.000Z',
    });
    assert.equal(parsedCreate.success, true);

    const parsedQuote = quoteFareSchema.safeParse({
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: 34.12,
      dropLng: 74.83,
      scheduledFor: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    assert.equal(parsedQuote.success, true);
    assert.ok(parsedQuote.data?.scheduledFor instanceof Date);
  });

  it('exposes scheduledMinLeadMinutes and scheduledMaxAdvanceDays in default ride config bundle', () => {
    assert.equal(
      DEFAULT_PLATFORM_SETTINGS.ride.scheduledMinLeadMinutes,
      rideConfig.scheduledMinLeadMinutes,
    );
    assert.equal(
      DEFAULT_PLATFORM_SETTINGS.ride.scheduledMaxAdvanceDays,
      rideConfig.scheduledMaxAdvanceDays,
    );
  });

  it('threads SCHEDULED serviceType through createQuote, createRequest, and enforces dynamic lead/advance bounds', async () => {
    const quotePointCalls: Array<string | undefined> = [];
    const resolveRateCardCalls: Array<string | undefined> = [];
    const createdRequests: Array<Record<string, unknown>> = [];
    const scheduledRows: Array<Record<string, unknown>> = [];

    const pricingService = {
      rateCardFor: (row: unknown) => (row ? RATE_CARD_SCHEDULED : RATE_CARD_INSTANT),
      estimateRoute: async () => ({
        distanceKm: 6,
        durationMin: 15,
        source: 'haversine',
        path: [],
      }),
      rateCardsWithRuleMetaForPoint: async (params: {
        vehicleTypeIds: readonly string[];
        serviceType?: string;
      }) => {
        quotePointCalls.push(params.serviceType);
        const card = params.serviceType === 'SCHEDULED' ? RATE_CARD_SCHEDULED : RATE_CARD_INSTANT;
        const ruleId = params.serviceType === 'SCHEDULED' ? 'rule-scheduled-1' : 'rule-instant-1';
        return new Map(params.vehicleTypeIds.map((id) => [id, { card, ruleId, ruleVersion: 1 }]));
      },
      resolveRateCard: async (
        _vehicleTypeId: string,
        _cityCode: string,
        opts?: { serviceType?: string },
      ) => {
        resolveRateCardCalls.push(opts?.serviceType);
        return opts?.serviceType === 'SCHEDULED'
          ? { card: RATE_CARD_SCHEDULED, ruleId: 'rule-scheduled-1', ruleVersion: 1 }
          : { card: RATE_CARD_INSTANT, ruleId: 'rule-instant-1', ruleVersion: 1 };
      },
      calculateFareQuote: async (params: { serviceType?: string; rateCard?: PricingRateCard }) => {
        const card = params.rateCard ?? RATE_CARD_INSTANT;
        const total = card === RATE_CARD_SCHEDULED ? 195 : 130;
        return {
          estimatedDistanceKm: 6,
          estimatedDurationMin: 15,
          baseFare: card.baseFare,
          distanceFare: 72,
          timeFare: 15,
          waitingCharge: 0,
          bookingFee: card.bookingFee,
          surgeMultiplier: 1,
          surgeAmount: 0,
          subtotal: total,
          discountAmount: 0,
          taxAmount: 10,
          platformFee: 0,
          totalFare: total,
          driverEarning: total - 25,
          platformCommission: 25,
        };
      },
    };

    const txClient = {
      scheduledRide: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `sched-${scheduledRows.length + 1}`, ...data };
          scheduledRows.push(row);
          return row;
        },
      },
    };

    const service = new RideRequestService(
      {
        create: async (input: Record<string, unknown>) => {
          const req = { id: `req-${createdRequests.length + 1}`, status: 'CREATED', ...input };
          createdRequests.push(req);
          return req;
        },
        createStops: async () => {},
        findActiveByCustomer: async () => null,
      } as never,
      { findActiveByCustomer: async () => null } as never,
      {} as never,
      pricingService as never,
      {
        resolveSurgeDetailsForTypes: async () => new Map(),
        resolveSurgeDetail: async () => ({ multiplier: 1, windowId: null, reason: null }),
      } as never,
      { quotePromo: async () => ({ applied: false, discountAmount: 0 }) } as never,
      {
        listActive: async () => [
          {
            id: 'vt-cab-1',
            code: 'CAB_MINI',
            name: 'Cab Mini',
            category: 'car',
            hasAc: true,
            badge: null,
            description: null,
            icon: null,
            imageUrl: null,
            imageFileId: null,
            passengerCapacity: 4,
            luggageCapacity: 2,
          },
        ],
        requireActive: async () => ({ id: 'vt-cab-1', code: 'CAB_MINI', name: 'Cab Mini' }),
      } as never,
      { findByUserId: async () => ({ firstName: 'A', lastName: 'Rider' }) } as never,
      { findRidePin: async () => ({ ridePinVerifier: 'hash' }) } as never,
      {
        execute: async <T>(fn: (tx: typeof txClient) => Promise<T>) => fn(txClient),
      } as never,
      { publish: async () => {} } as never,
      { requestCreated: () => {} } as never,
      { riderDebt: async () => ({ blocked: false }) } as never,
      {
        resolvePickupContext: async () => ({
          city: { code: 'SGR', timezone: 'Asia/Kolkata', maxSurgeMultiplier: 2 },
          cityTimeZone: 'Asia/Kolkata',
        }),
        assertDropServiceable: async () => {},
        assertVehicleTypeServiceable: async () => {},
        assertPickupServiceable: async () => ({
          code: 'SGR',
          timezone: 'Asia/Kolkata',
          maxSurgeMultiplier: 2,
        }),
      } as never,
      { find: async () => ({ drivers: [] }) } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        getRideConfig: async () => ({
          requestExpiryMinutes: 5,
          dispatchTimeoutSeconds: 10,
          dispatchBatchSize: 3,
          searchRadiusMeters: 3000,
          maxSearchRadiusMeters: 10000,
          cancellationGraceMinutes: 2,
          defaultCancellationFee: 50,
          commissionMinOnlineBalance: 50,
          scheduledMinLeadMinutes: 45,
          scheduledMaxAdvanceDays: 3,
        }),
      } as never,
    );

    // 1. Instant quote resolves INSTANT (₹130)
    const instantQuote = await service.createQuote({
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: 34.12,
      dropLng: 74.83,
    });
    assert.equal(instantQuote.serviceType, 'INSTANT');
    assert.equal(instantQuote.options[0]?.estimatedFare, 130);

    // 2. Scheduled quote resolves SCHEDULED (₹195)
    const validScheduledAt = new Date(Date.now() + 90 * 60 * 1000);
    const scheduledQuote = await service.createQuote({
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: 34.12,
      dropLng: 74.83,
      scheduledFor: validScheduledAt,
    });
    assert.equal(scheduledQuote.serviceType, 'SCHEDULED');
    assert.equal(scheduledQuote.options[0]?.estimatedFare, 195);
    assert.deepEqual(quotePointCalls, ['INSTANT', 'SCHEDULED']);

    // 3. Too soon against live Admin policy (30m < 45m configured) -> ScheduledTooSoonError
    await assert.rejects(
      service.createRequest({
        customerId: 'cust-1',
        vehicleTypeId: 'vt-cab-1',
        pickupLat: 34.0837,
        pickupLng: 74.7973,
        dropLat: 34.12,
        dropLng: 74.83,
        scheduledFor: new Date(Date.now() + 30 * 60 * 1000),
      }),
      (err: unknown) => err instanceof ScheduledTooSoonError,
    );

    // 4. Too far against live Admin policy (5d > 3d configured) -> ScheduledTooFarError
    await assert.rejects(
      service.createRequest({
        customerId: 'cust-1',
        vehicleTypeId: 'vt-cab-1',
        pickupLat: 34.0837,
        pickupLng: 74.7973,
        dropLat: 34.12,
        dropLng: 74.83,
        scheduledFor: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
      }),
      (err: unknown) => err instanceof ScheduledTooFarError,
    );

    // 5. Valid scheduled booking pins rule-scheduled-1 & snapshot serviceType = 'SCHEDULED'
    const booking = await service.createRequest({
      customerId: 'cust-1',
      vehicleTypeId: 'vt-cab-1',
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: 34.12,
      dropLng: 74.83,
      scheduledFor: validScheduledAt,
    });
    assert.equal(booking.id, 'req-1');
    assert.deepEqual(resolveRateCardCalls, ['SCHEDULED']);
    assert.equal(createdRequests[0]?.pricingRuleId, 'rule-scheduled-1');
    assert.equal(
      (createdRequests[0]?.pricingSnapshot as { serviceType?: string })?.serviceType,
      'SCHEDULED',
    );
    assert.equal(scheduledRows.length, 1);
  });
});
