import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createOutstationPlanBodySchema } from '../../../src/modules/admin/pricing-management/outstation/outstation.schemas.js';
import {
  createRideRequestSchema,
  quoteFareSchema,
} from '../../../src/modules/rides/schemas/ride.schemas.js';
import { PricingService } from '../../../src/modules/pricing/services/pricing.service.js';
import type { OutstationRateCard } from '../../../src/modules/pricing/domain/pricing.types.js';
import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';
import { LifecycleService } from '../../../src/modules/rides/services/lifecycle/lifecycle.service.js';
import {
  toClientOfferView,
  toClientRideRequestView,
  toClientRideView,
} from '../../../src/modules/rides/presenters/ride-client.presenter.js';

const PLAN_ID = '01950000-0000-7000-8000-000000000601';
const VEHICLE_CAB_ID = '01950000-0000-7000-8000-000000000201';
const VEHICLE_BIKE_ID = '01950000-0000-7000-8000-000000000202';
const CUSTOMER_ID = '01950000-0000-7000-8000-000000000301';
const DRIVER_ID = '01950000-0000-7000-8000-000000000401';

const OUTSTATION_CARD_CAB: OutstationRateCard = Object.freeze({
  planId: PLAN_ID,
  planCode: 'OUTSTATION_DEL_SEDAN',
  planName: 'Sedan Intercity',
  originCityCode: 'DEL',
  destinationCityName: null,
  oneWayEnabled: true,
  roundTripEnabled: true,
  minTripDistanceKm: 30,
  minOneWayKm: 100,
  oneWayBaseFare: 150,
  oneWayPerKmRate: 15,
  oneWayReturnFactor: 1,
  oneWayDriverAllowance: 250,
  minDailyKm: 250,
  roundTripPerKmRate: 12,
  driverAllowancePerDay: 300,
  nightHaltAllowance: 250,
  freeWaitingMin: 15,
  perWaitingMinute: 2,
  bookingFee: 0,
  platformFeePct: 0,
  platformFeeFlat: 0,
  taxRatePct: 5,
  commissionRatePct: 20,
  tollIncluded: false,
  statePermitNote: 'Tolls & state taxes extra at actuals',
});

describe('Phase 3 Outstation (Intercity)', () => {
  it('validates OUTSTATION quote, request, and admin schemas strictly', () => {
    const dep = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const validRet = new Date(dep.getTime() + 30 * 60 * 60 * 1000);
    const shortRet = new Date(dep.getTime() + 30 * 60 * 1000);

    const oneWayOk = quoteFareSchema.safeParse({
      pickupLat: 28.6139,
      pickupLng: 77.209,
      dropLat: 26.9124,
      dropLng: 75.7873,
      serviceType: 'OUTSTATION',
      tripMode: 'ONE_WAY',
    });
    assert.equal(oneWayOk.success, true);

    const roundTripMissingReturn = quoteFareSchema.safeParse({
      pickupLat: 28.6139,
      pickupLng: 77.209,
      dropLat: 26.9124,
      dropLng: 75.7873,
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      scheduledFor: dep.toISOString(),
    });
    assert.equal(roundTripMissingReturn.success, false);

    const roundTripShortReturn = createRideRequestSchema.safeParse({
      vehicleTypeId: VEHICLE_CAB_ID,
      pickupLat: 28.6139,
      pickupLng: 77.209,
      dropLat: 26.9124,
      dropLng: 75.7873,
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      scheduledFor: dep.toISOString(),
      returnAt: shortRet.toISOString(),
    });
    assert.equal(roundTripShortReturn.success, false);

    const roundTripValid = createRideRequestSchema.safeParse({
      vehicleTypeId: VEHICLE_CAB_ID,
      pickupLat: 28.6139,
      pickupLng: 77.209,
      dropLat: 26.9124,
      dropLng: 75.7873,
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      scheduledFor: dep.toISOString(),
      returnAt: validRet.toISOString(),
      paymentMethod: 'CASH',
    });
    assert.equal(roundTripValid.success, true);

    const instantWithTripMode = quoteFareSchema.safeParse({
      pickupLat: 28.6139,
      pickupLng: 77.209,
      dropLat: 28.7,
      dropLng: 77.25,
      serviceType: 'INSTANT',
      tripMode: 'ROUND_TRIP',
    });
    assert.equal(instantWithTripMode.success, false);

    const badAdminPlan = createOutstationPlanBodySchema.safeParse({
      code: 'OUT_NONE',
      name: 'Invalid',
      vehicleTypeId: VEHICLE_CAB_ID,
      oneWayEnabled: false,
      roundTripEnabled: false,
      oneWayPerKmRate: 15,
      roundTripPerKmRate: 12,
    });
    assert.equal(badAdminPlan.success, false);

    const okAdminPlan = createOutstationPlanBodySchema.safeParse({
      code: 'OUT_DEL_SEDAN',
      name: 'Sedan Intercity',
      originCityCode: 'DEL',
      vehicleTypeId: VEHICLE_CAB_ID,
      oneWayPerKmRate: 15,
      roundTripPerKmRate: 12,
    });
    assert.equal(okAdminPlan.success, true);
  });

  it('computes ONE_WAY and multi-day ROUND_TRIP intercity fares with exact FR-006 accounting split', async () => {
    const pricing = new PricingService({} as never, { finalFareRuleMissing: () => {} } as never);

    // One-Way 80km route -> billed at minOneWayKm 100km:
    // base 150 + dist(100*15=1500) + driverBata(250) = subtotal 1900; 5% GST = 95; total = 1995.
    const oneWayMin = pricing.calculateOutstationFareQuote({
      oneWayDistanceKm: 80,
      oneWayDurationMin: 120,
      outstationCard: OUTSTATION_CARD_CAB,
      tripMode: 'ONE_WAY',
    });
    assert.equal(oneWayMin.baseFare, 150);
    assert.equal(oneWayMin.distanceFare, 1500);
    assert.equal(oneWayMin.timeFare, 250);
    assert.equal(oneWayMin.subtotal, 1900);
    assert.equal(oneWayMin.taxAmount, 95);
    assert.equal(oneWayMin.totalFare, 1995);
    assert.equal(oneWayMin.outstation?.totalBillableKm, 100);
    assert.equal(oneWayMin.outstation?.includedMinKm, 100);
    assert.equal(
      Number(
        (
          oneWayMin.driverEarning +
          oneWayMin.platformCommission +
          oneWayMin.platformFee +
          oneWayMin.taxAmount
        ).toFixed(2),
      ),
      oneWayMin.totalFare,
    );

    // Round-Trip: Delhi <-> Jaipur (260km one-way => 520km estimated round-trip) over 30h (2 days, 1 night):
    // includedMinKm = 2 * 250 = 500km; actual 520km -> billed 520km @ 12/km = 6240
    // driverBata = 2 * 300 = 600 + nightHalt = 1 * 250 = 250 => timeFare = 850
    // subtotal = 6240 + 850 = 7090; 5% GST = 354.50; total = 7444.50
    const dep = new Date('2026-12-10T06:00:00Z');
    const ret = new Date('2026-12-11T12:00:00Z');
    const roundTripQuote = pricing.calculateOutstationFareQuote({
      oneWayDistanceKm: 260,
      oneWayDurationMin: 300,
      outstationCard: OUTSTATION_CARD_CAB,
      tripMode: 'ROUND_TRIP',
      departureAt: dep,
      returnAt: ret,
    });
    assert.equal(roundTripQuote.estimatedDistanceKm, 520);
    assert.equal(roundTripQuote.outstation?.billingDays, 2);
    assert.equal(roundTripQuote.outstation?.includedMinKm, 500);
    assert.equal(roundTripQuote.outstation?.totalBillableKm, 520);
    assert.equal(roundTripQuote.outstation?.extraKm, 20);
    assert.equal(roundTripQuote.outstation?.driverAllowance, 600);
    assert.equal(roundTripQuote.outstation?.nightHaltAllowance, 250);
    assert.equal(roundTripQuote.distanceFare, 6240);
    assert.equal(roundTripQuote.timeFare, 850);
    assert.equal(roundTripQuote.subtotal, 7090);
    assert.equal(roundTripQuote.taxAmount, 354.5);
    assert.equal(roundTripQuote.totalFare, 7444.5);

    // Completion with extra local km driven (600km total over 2 days): 600*12 + 850 = 8050 -> 8452.50
    const finalRoundTrip = await pricing.calculateFinalFare({
      actualDistanceKm: 600,
      actualDurationMin: 1800,
      vehicleTypeId: VEHICLE_CAB_ID,
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      pricingSnapshot: {
        schemaVersion: 1,
        capturedAt: dep.toISOString(),
        cityCode: 'DEL',
        serviceType: 'OUTSTATION',
        tripMode: 'ROUND_TRIP',
        scheduledFor: dep.toISOString(),
        returnAt: ret.toISOString(),
        quotedBillingDays: 2,
        pricingRuleId: null,
        ruleVersion: null,
        surgeMultiplier: 1,
        surgeWindowId: null,
        promoCode: null,
        promoDiscountAmount: 0,
        quotedFare: 7444.5,
        rateCard: pricing.rateCardFor(null),
        outstationCard: OUTSTATION_CARD_CAB,
      },
    });
    assert.equal(finalRoundTrip.outstation?.totalBillableKm, 600);
    assert.equal(finalRoundTrip.outstation?.extraKm, 100);
    assert.equal(finalRoundTrip.totalFare, 8452.5);
  });

  it('allows intercity dropoffs, enforces minTripDistanceKm, quotes & schedules ROUND_TRIP requests, and completes at return pickup', async () => {
    const outstationDropsChecked: Array<{ lat: number; lng: number }> = [];
    let localDropsChecked = 0;
    const createdRequests: Array<Record<string, unknown>> = [];
    const createdScheduledRows: Array<Record<string, unknown>> = [];

    const planRow = {
      id: PLAN_ID,
      code: OUTSTATION_CARD_CAB.planCode,
      name: OUTSTATION_CARD_CAB.planName,
      description: 'AC Sedan for intercity travel',
      originCityCode: 'DEL',
      serviceZoneId: null,
      destinationCityName: null,
      vehicleTypeId: VEHICLE_CAB_ID,
      currency: 'INR',
      displayOrder: 10,
      oneWayEnabled: true,
      roundTripEnabled: true,
      minTripDistanceKm: '30.00',
      minOneWayKm: '100.00',
      oneWayBaseFare: '150.00',
      oneWayPerKmRate: '15.00',
      oneWayReturnFactor: '1.00',
      oneWayDriverAllowance: '250.00',
      minDailyKm: '250.00',
      roundTripPerKmRate: '12.00',
      driverAllowancePerDay: '300.00',
      nightHaltAllowance: '250.00',
      freeWaitingMin: 15,
      waitingPerMin: '2.00',
      bookingFee: '0.00',
      platformFeePct: '0.00',
      platformFeeFlat: '0.00',
      taxRatePct: '5.00',
      commissionRatePct: '20.00',
      tollIncluded: false,
      statePermitNote: OUTSTATION_CARD_CAB.statePermitNote,
      isActive: true,
      createdBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const outstationRepo = {
      findPlanById: async (id: string) => (id === PLAN_ID ? planRow : null),
      findBestActivePlansForPoint: async () => new Map([[VEHICLE_CAB_ID, planRow]]),
      findBestActivePlan: async (p: { vehicleTypeId: string }) =>
        p.vehicleTypeId === VEHICLE_CAB_ID ? planRow : null,
    };

    const fullPricing = new PricingService(
      {} as never,
      { finalFareRuleMissing: () => {} } as never,
      undefined,
      undefined,
      outstationRepo as never,
    );

    const requestService = new RideRequestService(
      {
        create: async (input: Record<string, unknown>) => {
          const row = { id: 'req-outstation-1', status: 'CREATED', ...input };
          createdRequests.push(row);
          return row;
        },
        createStops: async () => {},
        findActiveByCustomer: async () => null,
      } as never,
      { findActiveByCustomer: async () => null } as never,
      {} as never,
      fullPricing as never,
      {
        resolveSurgeDetailsForTypes: async () => new Map(),
        resolveSurgeDetail: async () => ({ multiplier: 1, windowId: null, reason: null }),
      } as never,
      { quotePromo: async () => ({ applied: false, discountAmount: 0 }) } as never,
      {
        listActive: async () => [
          {
            id: VEHICLE_CAB_ID,
            code: 'CAB_ECONOMY',
            name: 'Cab Economy',
            category: 'car',
            hasAc: true,
            badge: 'AC',
            description: 'AC Sedan',
            icon: null,
            imageUrl: null,
            imageFileId: null,
            displayOrder: 1,
            passengerCapacity: 4,
            luggageCapacity: 2,
            isActive: true,
          },
          {
            id: VEHICLE_BIKE_ID,
            code: 'BIKE',
            name: 'Bike',
            category: 'bike',
            hasAc: false,
            badge: null,
            description: null,
            icon: null,
            imageUrl: null,
            imageFileId: null,
            displayOrder: 2,
            passengerCapacity: 1,
            luggageCapacity: 0,
            isActive: true,
          },
        ],
        requireActive: async () => ({
          id: VEHICLE_CAB_ID,
          code: 'CAB_ECONOMY',
          name: 'Cab Economy',
          isActive: true,
        }),
      } as never,
      { findByUserId: async () => ({ firstName: 'Raza', lastName: 'Khan' }) } as never,
      { findRidePin: async () => ({ ridePinVerifier: 'hash' }) } as never,
      {
        execute: async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            scheduledRide: {
              create: async ({ data }: { data: Record<string, unknown> }) => {
                const s = { id: 'sched-outstation-1', ...data };
                createdScheduledRows.push(s);
                return s;
              },
            },
          }),
      } as never,
      { publish: async () => {} } as never,
      { requestCreated: () => {} } as never,
      { riderDebt: async () => ({ blocked: false }) } as never,
      {
        resolvePickupContext: async () => ({
          city: { code: 'DEL', timezone: 'Asia/Kolkata', maxSurgeMultiplier: 2 },
          cityTimeZone: 'Asia/Kolkata',
          zones: [],
          coverageConfigured: true,
        }),
        assertPickupServiceable: async () => ({
          code: 'DEL',
          timezone: 'Asia/Kolkata',
          maxSurgeMultiplier: 2,
        }),
        assertDropServiceable: async () => {
          localDropsChecked += 1;
        },
        assertOutstationDropServiceable: async (coords: { lat: number; lng: number }) => {
          outstationDropsChecked.push(coords);
        },
        assertVehicleTypeServiceable: async () => {},
      } as never,
      { find: async () => ({ drivers: [] }) } as never,
      {} as never,
      undefined,
      {
        createWithOptions: async (q: Record<string, unknown>) => ({
          id: 'quote-outstation-1',
          expiresAt: new Date(Date.now() + 300_000),
          ...q,
        }),
      } as never,
      { isEnabledReadOnly: async () => false } as never,
      undefined,
      undefined,
      undefined,
      outstationRepo as never,
    );

    // Too short (within ~5km) -> OUTSTATION_DISTANCE_TOO_SHORT
    await assert.rejects(
      () =>
        requestService.createQuote({
          pickupLat: 28.6139,
          pickupLng: 77.209,
          dropLat: 28.63,
          dropLng: 77.22,
          serviceType: 'OUTSTATION',
          tripMode: 'ONE_WAY',
        }),
      (err: unknown) => (err as { code?: string }).code === 'OUTSTATION_DISTANCE_TOO_SHORT',
    );

    // Real intercity Delhi -> Jaipur (~250+ km) scheduled round-trip
    const dep = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const ret = new Date(dep.getTime() + 26 * 60 * 60 * 1000);
    const quote = await requestService.createQuote({
      pickupLat: 28.6139,
      pickupLng: 77.209,
      dropLat: 26.9124,
      dropLng: 75.7873,
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      scheduledFor: dep,
      returnAt: ret,
      userId: CUSTOMER_ID,
    });

    assert.equal(quote.serviceType, 'OUTSTATION');
    assert.equal(quote.tripMode, 'ROUND_TRIP');
    assert.equal(quote.options.length, 1);
    assert.equal(quote.options[0]?.vehicleTypeId, VEHICLE_CAB_ID);
    assert.equal(quote.options[0]?.outstation?.billingDays, 2);
    assert.equal(localDropsChecked, 0);
    assert.equal(outstationDropsChecked.length, 2); // short reject + valid quote

    const req = await requestService.createRequest({
      customerId: CUSTOMER_ID,
      vehicleTypeId: VEHICLE_CAB_ID,
      pickupLat: 28.6139,
      pickupLng: 77.209,
      pickupAddress: 'New Delhi',
      dropLat: 26.9124,
      dropLng: 75.7873,
      dropAddress: 'Jaipur',
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      scheduledFor: dep,
      returnAt: ret,
      paymentMethod: 'CASH',
    });

    assert.equal(req.serviceType, 'OUTSTATION');
    assert.equal(createdRequests[0]?.tripMode, 'ROUND_TRIP');
    assert.equal(createdRequests[0]?.outstationRatePlanId, PLAN_ID);
    assert.equal(createdScheduledRows.length, 1);

    // Lifecycle completion at pickup return location succeeds without drop-geofence refusal and bills metered distance uncapped
    let fareCreated: Record<string, unknown> | null = null;
    const reqRow = {
      id: 'req-outstation-1',
      customerId: CUSTOMER_ID,
      vehicleTypeId: VEHICLE_CAB_ID,
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      outstationRatePlanId: PLAN_ID,
      pickupLat: 28.6139,
      pickupLng: 77.209,
      dropLat: 26.9124,
      dropLng: 75.7873,
      estimatedDistanceKm: 600,
      estimatedDurationMin: 720,
      quotedFare: 8000,
      boostAmount: 0,
      surgeMultiplier: 1,
      pricingRuleId: null,
      scheduledFor: dep,
      returnAt: ret,
      pricingSnapshot: {
        schemaVersion: 1,
        capturedAt: new Date().toISOString(),
        cityCode: 'DEL',
        serviceType: 'OUTSTATION',
        tripMode: 'ROUND_TRIP',
        scheduledFor: dep.toISOString(),
        returnAt: ret.toISOString(),
        quotedBillingDays: 2,
        pricingRuleId: null,
        ruleVersion: null,
        surgeMultiplier: 1,
        surgeWindowId: null,
        promoCode: null,
        promoDiscountAmount: 0,
        quotedFare: 8000,
        rateCard: fullPricing.rateCardFor(null),
        outstationCard: OUTSTATION_CARD_CAB,
      },
      paymentMethod: 'CASH',
    };
    const rideRow: Record<string, unknown> = {
      id: 'ride-out-1',
      requestId: 'req-outstation-1',
      customerId: CUSTOMER_ID,
      driverId: DRIVER_ID,
      vehicleId: 'veh-1',
      vehicleTypeId: VEHICLE_CAB_ID,
      status: 'IN_PROGRESS',
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      outstationRatePlanId: PLAN_ID,
      paymentMethod: 'CASH',
      waitTimeMin: 0,
      startedAt: new Date(Date.now() - 26 * 60 * 60 * 1000),
    };

    const lifecycle = new LifecycleService(
      {
        lockForUpdate: async () => rideRow,
        updateStatusIf: async (
          _id: string,
          _exp: string,
          next: string,
          extra: Record<string, unknown> = {},
        ) => {
          Object.assign(rideRow, extra, { status: next });
          return true;
        },
      } as never,
      { findById: async () => reqRow } as never,
      { record: async () => {} } as never,
      {} as never,
      {} as never,
      {} as never,
      fullPricing as never,
      {} as never,
      {
        create: async (f: Record<string, unknown>) => {
          fareCreated = f;
          return f;
        },
      } as never,
      {} as never,
      { recordTripPayment: async () => [] } as never,
      { updateStatus: async () => {} } as never,
      {
        findById: async () => ({ id: DRIVER_ID, userId: 'u-d1', paymentModel: 'SUBSCRIPTION' }),
        recordCompletedRide: async () => {},
      } as never,
      {
        // Driver is back at home pickup in Delhi after round-trip!
        getLocation: async () => ({
          latitude: 28.6139,
          longitude: 77.209,
          accuracyMeters: 10,
          recordedAt: new Date(),
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      { execute: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}) } as never,
      { publish: async () => {} } as never,
      { rideCompleted: () => {} } as never,
      { tripDistance: { read: async () => 750, reset: async () => {} } } as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const completed = await lifecycle.completeRide('ride-out-1', DRIVER_ID, 750, 1560);
    assert.equal(completed.status, 'COMPLETED');
    assert.ok(fareCreated);
    // 750km * 12 = 9000 + 2*300 + 250 = 9850; 5% GST = 492.50 => 10342.50 (uncapped by 10% intracity ceiling)
    assert.equal(
      Number((fareCreated as { totalFare: { toString(): string } }).totalFare.toString()),
      10342.5,
    );
  });

  it('exposes OUTSTATION tripMode, returnAt, and outstationRatePlan in client & driver presenters', () => {
    const reqView = toClientRideRequestView({
      id: 'req-1',
      customerId: CUSTOMER_ID,
      status: 'SEARCHING',
      serviceType: 'OUTSTATION',
      tripMode: 'ROUND_TRIP',
      returnAt: '2026-12-11T12:00:00.000Z',
      outstationRatePlanId: PLAN_ID,
      outstationRatePlan: {
        id: PLAN_ID,
        code: 'OUT_DEL_SEDAN',
        name: 'Sedan Intercity',
        minDailyKm: 250,
        minOneWayKm: 100,
        driverAllowancePerDay: 300,
        oneWayDriverAllowance: 250,
        nightHaltAllowance: 250,
        tollIncluded: false,
        statePermitNote: 'Tolls extra',
      },
      pickupLat: 28.6139,
      pickupLng: 77.209,
      dropLat: 26.9124,
      dropLng: 75.7873,
      quotedFare: 7444.5,
      boostAmount: 0,
      paymentMethod: 'CASH',
    })!;

    assert.equal(reqView.serviceType, 'OUTSTATION');
    assert.equal(reqView.tripMode, 'ROUND_TRIP');
    assert.equal(reqView.returnAt, '2026-12-11T12:00:00.000Z');
    assert.equal((reqView.outstationRatePlan as { minDailyKm?: number })?.minDailyKm, 250);

    const offerView = toClientOfferView(
      {
        id: 'off-1',
        requestId: 'req-1',
        driverId: DRIVER_ID,
        response: 'PENDING',
        request: {
          id: 'req-1',
          customerId: CUSTOMER_ID,
          serviceType: 'OUTSTATION',
          tripMode: 'ROUND_TRIP',
          returnAt: '2026-12-11T12:00:00.000Z',
          outstationRatePlanId: PLAN_ID,
          pickupLat: 28.6139,
          pickupLng: 77.209,
          dropLat: 26.9124,
          dropLng: 75.7873,
          pickupAddress: 'New Delhi',
          dropAddress: 'Jaipur',
          quotedFare: 7444.5,
          paymentMethod: 'CASH',
          estimatedDistanceKm: 520,
          estimatedDurationMin: 600,
        },
      },
      new Map(),
      6800,
    );
    const offerReq = offerView.request as Record<string, unknown>;
    assert.equal(offerReq.serviceType, 'OUTSTATION');
    assert.equal(offerReq.tripMode, 'ROUND_TRIP');

    const rideView = toClientRideView({
      id: 'ride-1',
      status: 'ACCEPTED',
      serviceType: 'OUTSTATION',
      tripMode: 'ONE_WAY',
      outstationRatePlanId: PLAN_ID,
      request: {
        id: 'req-1',
        serviceType: 'OUTSTATION',
        tripMode: 'ONE_WAY',
        pickupLat: 28.6139,
        pickupLng: 77.209,
        dropLat: 26.9124,
        dropLng: 75.7873,
      },
    })!;
    assert.equal(rideView.serviceType, 'OUTSTATION');
    assert.equal(rideView.tripMode, 'ONE_WAY');
  });
});
