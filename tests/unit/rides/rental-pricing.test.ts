import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createRentalFareBodySchema,
  createRentalPackageBodySchema,
} from '../../../src/modules/admin/pricing-management/rentals/rentals.schemas.js';
import {
  createRideRequestSchema,
  quoteFareSchema,
} from '../../../src/modules/rides/schemas/ride.schemas.js';
import { PricingService } from '../../../src/modules/pricing/services/pricing.service.js';
import type { RentalRateCard } from '../../../src/modules/pricing/domain/pricing.types.js';
import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';
import { LifecycleService } from '../../../src/modules/rides/services/lifecycle/lifecycle.service.js';
import {
  toClientOfferView,
  toClientRideRequestView,
  toClientRideView,
} from '../../../src/modules/rides/presenters/ride-client.presenter.js';

const PKG_ID = '01950000-0000-7000-8000-000000000101';
const VEHICLE_CAB_ID = '01950000-0000-7000-8000-000000000201';
const VEHICLE_BIKE_ID = '01950000-0000-7000-8000-000000000202';
const CUSTOMER_ID = '01950000-0000-7000-8000-000000000301';
const DRIVER_ID = '01950000-0000-7000-8000-000000000401';

const RENTAL_CARD_CAB: RentalRateCard = Object.freeze({
  packageId: PKG_ID,
  packageCode: 'RENTAL_2H_20KM',
  packageName: '2 Hrs • 20 Km',
  packageFareId: '01950000-0000-7000-8000-000000000501',
  includedMinutes: 120,
  includedKm: 20,
  packageBaseFare: 499,
  extraKmRate: 14,
  extraMinuteRate: 2,
  freeWaitingMin: 5,
  perWaitingMinute: 0,
  bookingFee: 0,
  platformFeePct: 0,
  platformFeeFlat: 0,
  taxRatePct: 5,
  commissionRatePct: 20,
});

describe('Phase 2 Rentals (Hourly + Km Packages)', () => {
  it('validates RENTAL quote & request schemas without drop coords while preserving drop requirement for INSTANT', () => {
    const rentalQuote = quoteFareSchema.safeParse({
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
    });
    assert.equal(rentalQuote.success, true);

    const missingPkgQuote = quoteFareSchema.safeParse({
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      serviceType: 'RENTAL',
    });
    assert.equal(missingPkgQuote.success, false);

    const instantMissingDrop = createRideRequestSchema.safeParse({
      vehicleTypeId: VEHICLE_CAB_ID,
      pickupLat: 34.0837,
      pickupLng: 74.7973,
    });
    assert.equal(instantMissingDrop.success, false);

    const rentalRequestNoDrop = createRideRequestSchema.safeParse({
      vehicleTypeId: VEHICLE_CAB_ID,
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
      paymentMethod: 'CASH',
    });
    assert.equal(rentalRequestNoDrop.success, true);

    const halfDrop = createRideRequestSchema.safeParse({
      vehicleTypeId: VEHICLE_CAB_ID,
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: 34.12,
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
    });
    assert.equal(halfDrop.success, false);

    const pkgSchemaOk = createRentalPackageBodySchema.safeParse({
      code: 'RENTAL_4H_40KM',
      name: '4 Hrs • 40 Km',
      cityCode: 'SGR',
      durationMinutes: 240,
      includedKm: 40,
    });
    assert.equal(pkgSchemaOk.success, true);

    const fareSchemaOk = createRentalFareBodySchema.safeParse({
      packageId: PKG_ID,
      vehicleTypeId: VEHICLE_CAB_ID,
      cityCode: 'GLOBAL',
      packageBaseFare: 499,
      extraKmRate: 14,
      extraMinuteRate: 2,
    });
    assert.equal(fareSchemaOk.success, true);
  });

  it('computes package base quote and honest overage billing on completion via PricingService', async () => {
    const pricing = new PricingService({} as never, { finalFareRuleMissing: () => {} } as never);

    const quote = pricing.calculateRentalFareQuote({ rentalCard: RENTAL_CARD_CAB });
    assert.equal(quote.baseFare, 499);
    assert.equal(quote.distanceFare, 0);
    assert.equal(quote.timeFare, 0);
    assert.equal(quote.taxAmount, 24.95);
    assert.equal(quote.totalFare, 523.95);
    assert.equal(quote.rental?.extraKm, 0);
    assert.equal(quote.rental?.extraMinutes, 0);

    // Driven within package: 14km, 95min -> zero extra charge.
    const withinPackage = await pricing.calculateFinalFare({
      actualDistanceKm: 14,
      actualDurationMin: 95,
      vehicleTypeId: VEHICLE_CAB_ID,
      serviceType: 'RENTAL',
      rentalCard: RENTAL_CARD_CAB,
    });
    assert.equal(withinPackage.totalFare, 523.95);
    assert.equal(withinPackage.rental?.extraKm, 0);
    assert.equal(withinPackage.rental?.extraMinutes, 0);

    // Over package: 28.5km (+8.5km * 14 = 119), 145min (+25min * 2 = 50)
    // Subtotal = 499 + 119 + 50 = 668. Tax 5% = 33.40. Total = 701.40.
    const overage = await pricing.calculateFinalFare({
      actualDistanceKm: 28.5,
      actualDurationMin: 145,
      vehicleTypeId: VEHICLE_CAB_ID,
      serviceType: 'RENTAL',
      pricingSnapshot: {
        schemaVersion: 1,
        capturedAt: new Date().toISOString(),
        cityCode: 'SGR',
        serviceType: 'RENTAL',
        pricingRuleId: null,
        ruleVersion: null,
        surgeMultiplier: 1,
        surgeWindowId: null,
        promoCode: null,
        promoDiscountAmount: 0,
        quotedFare: 523.95,
        rateCard: pricing.rateCardFor(null),
        rentalCard: RENTAL_CARD_CAB,
      },
    });
    assert.equal(overage.rental?.extraKm, 8.5);
    assert.equal(overage.rental?.extraMinutes, 25);
    assert.equal(overage.distanceFare, 119);
    assert.equal(overage.timeFare, 50);
    assert.equal(overage.subtotal, 668);
    assert.equal(overage.taxAmount, 33.4);
    assert.equal(overage.totalFare, 701.4);
    assert.equal(
      Number(
        (
          overage.driverEarning +
          overage.platformCommission +
          overage.platformFee +
          overage.taxAmount
        ).toFixed(2),
      ),
      overage.totalFare,
    );
  });

  it('quotes and creates RENTAL rides without drop coordinates and filters unconfigured vehicles', async () => {
    const pricing = new PricingService({} as never, { finalFareRuleMissing: () => {} } as never);
    const createdRequests: Array<Record<string, unknown>> = [];
    const consumedQuotes: string[] = [];
    const savedQuoteOptions: Array<{
      vehicleTypeId: string;
      fareSnapshot: unknown;
      totalFare: number;
    }> = [];

    const pkgRow = {
      id: PKG_ID,
      code: 'RENTAL_2H_20KM',
      name: '2 Hrs • 20 Km',
      description: 'Multiple stops around the city',
      cityCode: 'SGR',
      durationMinutes: 120,
      includedKm: '20.00',
      displayOrder: 10,
      isActive: true,
      createdBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const fareRowCab = {
      id: RENTAL_CARD_CAB.packageFareId,
      packageId: PKG_ID,
      vehicleTypeId: VEHICLE_CAB_ID,
      cityCode: 'SGR',
      serviceZoneId: null,
      currency: 'INR',
      packageBaseFare: '499.00',
      extraKmRate: '14.00',
      extraMinuteRate: '2.00',
      freeWaitingMin: 5,
      waitingPerMin: '0.00',
      bookingFee: '0.00',
      platformFeePct: '0.00',
      platformFeeFlat: '0.00',
      taxRatePct: '5.00',
      commissionRatePct: '20.00',
      isActive: true,
      createdBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const rentalRepo = {
      findPackageById: async (id: string) => (id === PKG_ID ? pkgRow : null),
      findBestActiveFaresForPoint: async () => new Map([[VEHICLE_CAB_ID, fareRowCab]]),
      findBestActiveFare: async (p: { vehicleTypeId: string }) =>
        p.vehicleTypeId === VEHICLE_CAB_ID ? fareRowCab : null,
    };

    const fullPricing = new PricingService(
      {} as never,
      { finalFareRuleMissing: () => {} } as never,
      undefined,
      rentalRepo as never,
    );

    const requestService = new RideRequestService(
      {
        create: async (input: Record<string, unknown>) => {
          const row = { id: 'req-rental-1', status: 'CREATED', ...input };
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
            code: 'CAB_MINI_AC',
            name: 'Cab Mini',
            category: 'car',
            hasAc: true,
            badge: 'AC',
            description: null,
            icon: null,
            imageUrl: null,
            imageFileId: null,
            passengerCapacity: 4,
            luggageCapacity: 2,
          },
          {
            // Bike intentionally has no RentalPackageFare -> must be excluded from rental quote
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
            passengerCapacity: 1,
            luggageCapacity: 0,
          },
        ],
        requireActive: async (id: string) => ({
          id,
          code: 'CAB_MINI_AC',
          name: 'Cab Mini',
          category: 'car',
          hasAc: true,
        }),
      } as never,
      { findByUserId: async () => ({ firstName: 'Ayaan', lastName: 'Khan' }) } as never,
      { findRidePin: async () => ({ ridePinVerifier: 'hash' }) } as never,
      {
        execute: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
      } as never,
      { publish: async () => {} } as never,
      { requestCreated: () => {} } as never,
      { riderDebt: async () => ({ blocked: false, outstanding: 0, limit: 0 }) } as never,
      {
        resolvePickupContext: async () => ({
          city: { code: 'SGR', timezone: 'Asia/Kolkata', maxSurgeMultiplier: 3 },
          cityTimeZone: 'Asia/Kolkata',
        }),
        assertVehicleTypeServiceable: async () => {},
        assertPickupServiceable: async () => ({
          code: 'SGR',
          timezone: 'Asia/Kolkata',
          maxSurgeMultiplier: 3,
        }),
      } as never,
      { find: async () => ({ drivers: [] }) } as never,
      { dispatchRequest: async () => {} } as never,
      undefined,
      {
        createWithOptions: async (data: {
          options: Array<{ vehicleTypeId: string; fareSnapshot: unknown; totalFare: number }>;
        }) => {
          savedQuoteOptions.push(...data.options);
          return { id: 'quote-rental-1', expiresAt: new Date(Date.now() + 300_000) };
        },
        findByIdWithOptions: async (id: string) => ({
          id,
          customerId: CUSTOMER_ID,
          rentalPackageId: PKG_ID,
          serviceType: 'RENTAL',
          estimatedDistanceKm: '20.00',
          estimatedDurationMin: 120,
          expiresAt: new Date(Date.now() + 300_000),
          consumedAt: null,
          options: savedQuoteOptions.map((o) => ({
            ...o,
            pricingRuleId: null,
            ruleVersion: null,
            surgeMultiplier: 1,
            surgeWindowId: null,
            rateCardSnapshot: pricing.rateCardFor(null),
          })),
        }),
        consumeIfValid: async (id: string) => {
          consumedQuotes.push(id);
          return true;
        },
      } as never,
      { isEnabledReadOnly: async () => false } as never,
      undefined,
      undefined,
      rentalRepo as never,
    );

    const quote = await requestService.createQuote({
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
      userId: CUSTOMER_ID,
    });

    assert.equal(quote.serviceType, 'RENTAL');
    assert.equal(quote.drop, null);
    assert.equal(quote.estimatedDistanceKm, 20);
    assert.equal(quote.estimatedDurationMin, 120);
    assert.equal(quote.rentalPackage?.name, '2 Hrs • 20 Km');
    assert.equal(quote.options.length, 1);
    assert.equal(quote.options[0]?.vehicleTypeId, VEHICLE_CAB_ID);
    assert.equal(quote.options[0]?.estimatedFare, 523.95);
    assert.equal(quote.options[0]?.rental?.extraKmRate, 14);

    assert.ok(quote.quoteId);
    const firstOptionFare = quote.options[0]?.estimatedFare;
    assert.ok(firstOptionFare != null);

    await requestService.createRequest({
      customerId: CUSTOMER_ID,
      vehicleTypeId: VEHICLE_CAB_ID,
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      pickupAddress: 'Lal Chowk',
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
      quoteId: quote.quoteId,
      expectedFare: firstOptionFare,
      paymentMethod: 'CASH',
    });

    assert.equal(consumedQuotes[0], 'quote-rental-1');
    assert.equal(createdRequests.length, 1);
    assert.equal(createdRequests[0]?.serviceType, 'RENTAL');
    assert.equal(createdRequests[0]?.rentalPackageId, PKG_ID);
    assert.equal(createdRequests[0]?.dropLat, undefined);
    const snap = createdRequests[0]?.pricingSnapshot as { rentalCard?: RentalRateCard };
    assert.equal(snap.rentalCard?.packageCode, 'RENTAL_2H_20KM');
  });

  it('completes open-drop RENTAL rides cleanly and bills overages without ceiling cap', async () => {
    const pricing = new PricingService({} as never, { finalFareRuleMissing: () => {} } as never);
    const createdFares: Array<{ totalFare: unknown; distanceFare: unknown; timeFare: unknown }> =
      [];
    const startedAt = new Date(Date.now() - 150 * 60 * 1000); // 150 min ago (+30 min overage)

    const mockRide = {
      id: 'ride-rental-1',
      rideCode: 'RIDE_RENT_1',
      requestId: 'req-rental-1',
      customerId: CUSTOMER_ID,
      driverId: DRIVER_ID,
      vehicleId: 'veh-1',
      vehicleTypeId: VEHICLE_CAB_ID,
      status: 'IN_PROGRESS',
      paymentMethod: 'CASH',
      paymentStatus: 'PENDING',
      startedAt,
      arrivedAt: startedAt,
      waitTimeMin: 0,
      driverPaymentModel: 'SUBSCRIPTION',
      commissionAmount: null,
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
    };

    const mockRequest = {
      id: 'req-rental-1',
      customerId: CUSTOMER_ID,
      vehicleTypeId: VEHICLE_CAB_ID,
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: null,
      dropLng: null,
      estimatedDistanceKm: 20,
      estimatedDurationMin: 120,
      quotedFare: 523.95,
      boostAmount: 0,
      surgeMultiplier: 1,
      pricingRuleId: null,
      quoteId: null,
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
      pricingSnapshot: {
        schemaVersion: 1,
        capturedAt: startedAt.toISOString(),
        cityCode: 'SGR',
        serviceType: 'RENTAL',
        pricingRuleId: null,
        ruleVersion: null,
        surgeMultiplier: 1,
        surgeWindowId: null,
        promoCode: null,
        promoDiscountAmount: 0,
        quotedFare: 523.95,
        rateCard: pricing.rateCardFor(null),
        rentalCard: RENTAL_CARD_CAB,
      },
      promoCode: null,
    };

    const lifecycle = new LifecycleService(
      {
        lockForUpdate: async () => mockRide,
        updateStatusIf: async (_id: string, _from: string, toStatus: string) => {
          mockRide.status = toStatus;
          return true;
        },
        updateCompletionAmounts: async () => {},
      } as never,
      { findById: async () => mockRequest } as never,
      { record: async () => {} } as never, // statusEventRepo
      {} as never, // dispatchRepo
      {} as never, // ridePinVerificationService
      {} as never, // ridePinThrottle
      pricing as never,
      { validateAndResolve: async () => ({ discountAmount: 0 }), redeem: async () => {} } as never,
      {
        create: async (fare: { totalFare: unknown; distanceFare: unknown; timeFare: unknown }) => {
          createdFares.push(fare);
          return fare;
        },
      } as never,
      {} as never, // cancellationService
      {
        recordTripPayment: async () => {},
        postTransactionGroup: async () => {},
      } as never,
      { updateStatus: async () => {} } as never, // driverStatusRepository
      { recordCompletedRide: async () => {} } as never, // driverRepository
      {} as never, // driverLocationRepository
      {} as never, // vehicleRepository
      {} as never, // vehicleAssignmentRepository
      {} as never, // vehicleEligibilityService
      { execute: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) } as never,
      { publish: async () => {} } as never,
      { rideCompleted: () => {} } as never,
      {
        tripDistance: {
          read: async () => 35, // +15km overage -> 15 * 14 = 210
          reset: async () => {},
        },
      } as never,
      {} as never, // commissionWalletService
      { findActive: async () => null } as never, // driverSubscriptionRepository
      {} as never, // rideChatService
      undefined, // receiptService
      { isEnabledReadOnly: async () => true } as never, // featureFlagService
      undefined, // rideFinancialSettlementService
    );

    const arrivedAtDropoff = await lifecycle.markDriverArrivedAtDropoff('ride-rental-1', DRIVER_ID);
    assert.equal(arrivedAtDropoff.status, 'DRIVER_AT_DROPOFF');

    const completed = await lifecycle.completeRide('ride-rental-1', DRIVER_ID, 35, 150);
    assert.equal(completed.status, 'COMPLETED');
    assert.equal(createdFares.length, 1);
    // Base 499 + 15km*14 (210) + 30min*2 (60) = 769 subtotal + 5% tax (38.45) = 807.45 (NOT capped by 20% ceiling!)
    assert.equal(Number(createdFares[0]?.distanceFare), 210);
    assert.equal(Number(createdFares[0]?.timeFare), 60);
    assert.equal(Number(createdFares[0]?.totalFare), 807.45);
  });

  it('surfaces serviceType and rentalPackage across ride, request, and offer client presenters', () => {
    const rentalPkg = {
      id: PKG_ID,
      code: 'RENTAL_2H_20KM',
      name: '2 Hrs • 20 Km',
      durationMinutes: 120,
      includedKm: '20.00',
    };

    const reqView = toClientRideRequestView({
      id: 'req-1',
      status: 'SEARCHING',
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
      rentalPackage: rentalPkg,
      pickupLat: 34.0837,
      pickupLng: 74.7973,
      dropLat: null,
      dropLng: null,
    });
    assert.equal(reqView?.serviceType, 'RENTAL');
    assert.equal((reqView?.rentalPackage as { includedKm: number })?.includedKm, 20);

    const rideView = toClientRideView({
      id: 'ride-1',
      serviceType: 'RENTAL',
      rentalPackageId: PKG_ID,
      rentalPackage: rentalPkg,
      request: {
        id: 'req-1',
        serviceType: 'RENTAL',
        rentalPackageId: PKG_ID,
        rentalPackage: rentalPkg,
        pickupLat: 34.0837,
        pickupLng: 74.7973,
        dropLat: null,
        dropLng: null,
      },
    });
    assert.equal(rideView?.serviceType, 'RENTAL');
    assert.equal((rideView?.rentalPackage as { code: string })?.code, 'RENTAL_2H_20KM');

    const offerView = toClientOfferView(
      {
        id: 'off-1',
        requestId: 'req-1',
        request: {
          id: 'req-1',
          serviceType: 'RENTAL',
          rentalPackageId: PKG_ID,
          rentalPackage: rentalPkg,
          pickupLat: 34.0837,
          pickupLng: 74.7973,
          dropLat: null,
          dropLng: null,
        },
      },
      new Map(),
    );
    const offReq = offerView.request as { serviceType: string; rentalPackage: { name: string } };
    assert.equal(offReq.serviceType, 'RENTAL');
    assert.equal(offReq.rentalPackage.name, '2 Hrs • 20 Km');
  });
});
