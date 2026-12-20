import { pricingConfig, type PricingRateCard } from '@config';
import { GLOBAL_PRICING_CITY_CODE } from '../constants.js';
import { Prisma } from '../../../generated/prisma/index.js';
import type {
  OutstationRatePlan,
  OutstationTripMode,
  PricingRule,
  RentalPackage,
  RentalPackageFare,
  RideServiceType,
} from '../../../generated/prisma/index.js';
import { PricingRuleRepository } from '../repositories/pricing-rule.repository.js';
import { RentalPackageRepository } from '../repositories/rental-package.repository.js';
import { OutstationPlanRepository } from '../repositories/outstation-plan.repository.js';
import { calculateHaversineDistanceKm } from '../utils/distance.util.js';
import { MAX_SURGE_MULTIPLIER, MIN_SURGE_MULTIPLIER } from './surge.service.js';
import { PricingMetrics } from '../metrics/pricing.metrics.js';
import type { MapProviderService } from '@modules/location';
import { isOfflineRoutingEnabled, RoutingProviderUnavailableError } from '@modules/location';
import { buildInterpolatedPath, encodeCoordinatesToPolyline } from '@shared/geo/polyline.util.js';
import { logger } from '@shared/logger/index.js';
import type {
  FareCalculationParams,
  FinalFareParams,
  ItemizedFareResult,
  OutstationRateCard,
  PricingSnapshot,
  RateCardLookupOptions,
  RentalRateCard,
  TripEstimate,
} from '../domain/pricing.types.js';

/// Shaped so `handleRideError` recognises it: that handler duck-types on
/// `code` + `statusCode` + `message` rather than on any base class, so pricing
/// can refuse a request without the pricing module having to depend on the ride
/// module's error hierarchy.
export class ZeroDistanceTripError extends Error {
  readonly code = 'TRIP_HAS_NO_DISTANCE';
  readonly statusCode = 400;
  constructor() {
    super('Pickup and drop are the same place — there is no journey to price');
    this.name = 'ZeroDistanceTripError';
  }
}

/// FR-010. Money is computed in `Prisma.Decimal` and only becomes a `number` at
/// the boundary, where `ItemizedFareResult` and the API contract require one.
///
/// The arithmetic used to run in binary floating point with a
/// `Math.round(v * 100) / 100` after each step. Two costs, both real: 0.1 + 0.2
/// is not 0.3 in binary, and rounding at every intermediate step means the
/// rounding errors compound down a chain of eight operations rather than being
/// taken once at the end. The values are written to `ride_fares` as
/// `Decimal(10,2)` and drive the settlement ledger, so a rounding difference is
/// a real paise that has to come from somewhere.
const D = (value: Prisma.Decimal.Value): Prisma.Decimal => new Prisma.Decimal(value);
const ZERO = D(0);

/// Round to paise, half away from zero — the rule an invoice is read with.
function toPaise(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

function decimal(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/// What `rateCardFor` reads from a rule. A blank (null) rate inherits the environment default.
export type RateCardSource = Pick<
  Record<keyof PricingRule, unknown>,
  | 'baseFare'
  | 'perKmRate'
  | 'perMinuteRate'
  | 'waitingPerMin'
  | 'bookingFee'
  | 'platformFeePct'
  | 'platformFeeFlat'
  | 'taxRatePct'
  | 'commissionRatePct'
  | 'minimumFare'
> & {
  freeWaitingMin: number | null;
  waitingEnabled?: unknown;
  maxWaitingCharge?: unknown;
};

export interface WaitingChargeBreakdown {
  enabled: boolean;
  freeWaitingMin: number;
  perWaitingMinute: number;
  maxWaitingCharge: number | null;
  waitingMinutes: number;
  billableWaitingMin: number;
  waitingCharge: number;
  maxChargeReached: boolean;
}

export function evaluateWaitingChargeBreakdown(input: {
  waitingMinutes: number;
  freeWaitingMin: number;
  perWaitingMinute: number;
  waitingEnabled?: boolean | undefined;
  maxWaitingCharge?: number | null | undefined;
}): WaitingChargeBreakdown {
  const safeWaitingMin = Math.max(
    0,
    Math.floor(Number.isFinite(input.waitingMinutes) ? input.waitingMinutes : 0),
  );
  const safeFreeMin = Math.max(
    0,
    Math.floor(Number.isFinite(input.freeWaitingMin) ? input.freeWaitingMin : 0),
  );
  const safeRate = Number.isFinite(input.perWaitingMinute)
    ? Math.max(0, input.perWaitingMinute)
    : 0;
  const enabled = input.waitingEnabled !== false;
  const maxWaitingCharge =
    input.maxWaitingCharge != null &&
    Number.isFinite(input.maxWaitingCharge) &&
    input.maxWaitingCharge >= 0
      ? toPaise(D(input.maxWaitingCharge)).toNumber()
      : null;

  if (!enabled || !(safeRate > 0)) {
    return {
      enabled,
      freeWaitingMin: safeFreeMin,
      perWaitingMinute: enabled ? safeRate : 0,
      maxWaitingCharge,
      waitingMinutes: safeWaitingMin,
      billableWaitingMin: 0,
      waitingCharge: 0,
      maxChargeReached: false,
    };
  }

  const billableWaitingMin = Math.max(0, safeWaitingMin - safeFreeMin);
  const rawCharge = toPaise(D(billableWaitingMin).times(safeRate));
  if (maxWaitingCharge !== null) {
    const capDecimal = toPaise(D(maxWaitingCharge));
    const capped = Prisma.Decimal.min(rawCharge, capDecimal);
    return {
      enabled: true,
      freeWaitingMin: safeFreeMin,
      perWaitingMinute: safeRate,
      maxWaitingCharge,
      waitingMinutes: safeWaitingMin,
      billableWaitingMin,
      waitingCharge: capped.toNumber(),
      maxChargeReached: billableWaitingMin > 0 && capDecimal.gt(ZERO) && rawCharge.gte(capDecimal),
    };
  }

  return {
    enabled: true,
    freeWaitingMin: safeFreeMin,
    perWaitingMinute: safeRate,
    maxWaitingCharge: null,
    waitingMinutes: safeWaitingMin,
    billableWaitingMin,
    waitingCharge: rawCharge.toNumber(),
    maxChargeReached: false,
  };
}

export class PricingService {
  constructor(
    private readonly pricingRuleRepository: PricingRuleRepository,
    private readonly pricingMetrics: PricingMetrics,
    /// MapProviderService handles routing and distance matrix via Google Maps.
    private readonly mapProviderService?: MapProviderService,
    private readonly rentalPackageRepository?: RentalPackageRepository,
    private readonly outstationPlanRepository?: OutstationPlanRepository,
  ) {}

  outstationCardFor(plan: OutstationRatePlan): OutstationRateCard {
    const fallback = pricingConfig.defaultRateCard;
    return Object.freeze({
      planId: plan.id,
      planCode: plan.code,
      planName: plan.name,
      originCityCode: plan.originCityCode,
      destinationCityName: plan.destinationCityName ?? null,
      oneWayEnabled: plan.oneWayEnabled,
      roundTripEnabled: plan.roundTripEnabled,
      minTripDistanceKm: decimal(plan.minTripDistanceKm) ?? 30,
      minOneWayKm: decimal(plan.minOneWayKm) ?? 100,
      oneWayBaseFare: decimal(plan.oneWayBaseFare) ?? 0,
      oneWayPerKmRate: decimal(plan.oneWayPerKmRate) ?? fallback.perKm,
      oneWayReturnFactor: Math.max(1, decimal(plan.oneWayReturnFactor) ?? 1),
      oneWayDriverAllowance: decimal(plan.oneWayDriverAllowance) ?? 0,
      minDailyKm: Math.max(1, decimal(plan.minDailyKm) ?? 250),
      roundTripPerKmRate: decimal(plan.roundTripPerKmRate) ?? fallback.perKm,
      driverAllowancePerDay: decimal(plan.driverAllowancePerDay) ?? 300,
      nightHaltAllowance: decimal(plan.nightHaltAllowance) ?? 0,
      freeWaitingMin: plan.freeWaitingMin ?? 15,
      perWaitingMinute: decimal(plan.waitingPerMin) ?? 0,
      waitingEnabled: plan.waitingEnabled !== false,
      maxWaitingCharge: decimal(plan.maxWaitingCharge) ?? null,
      bookingFee: decimal(plan.bookingFee) ?? 0,
      platformFeePct: decimal(plan.platformFeePct) ?? fallback.platformFeePct,
      platformFeeFlat: decimal(plan.platformFeeFlat) ?? fallback.platformFeeFlat,
      taxRatePct: decimal(plan.taxRatePct) ?? fallback.taxRatePct,
      commissionRatePct: decimal(plan.commissionRatePct) ?? fallback.commissionRatePct,
      tollIncluded: plan.tollIncluded,
      statePermitNote: plan.statePermitNote ?? null,
    });
  }

  parseSnapshotOutstationCard(raw: unknown): OutstationRateCard | null {
    if (!raw || typeof raw !== 'object') return null;
    const snap = raw as Partial<PricingSnapshot>;
    const oc = snap.outstationCard;
    if (!oc || typeof oc !== 'object') return null;
    if (
      typeof oc.planId !== 'string' ||
      typeof oc.planCode !== 'string' ||
      typeof oc.planName !== 'string'
    ) {
      return null;
    }
    const nums = [
      oc.minTripDistanceKm,
      oc.minOneWayKm,
      oc.oneWayBaseFare,
      oc.oneWayPerKmRate,
      oc.oneWayReturnFactor,
      oc.oneWayDriverAllowance,
      oc.minDailyKm,
      oc.roundTripPerKmRate,
      oc.driverAllowancePerDay,
      oc.nightHaltAllowance,
      oc.freeWaitingMin,
      oc.perWaitingMinute,
      oc.bookingFee,
      oc.platformFeePct,
      oc.platformFeeFlat,
      oc.taxRatePct,
      oc.commissionRatePct,
    ];
    if (nums.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return null;
    return Object.freeze({
      planId: oc.planId,
      planCode: oc.planCode,
      planName: oc.planName,
      originCityCode: typeof oc.originCityCode === 'string' ? oc.originCityCode : 'GLOBAL',
      destinationCityName: oc.destinationCityName ?? null,
      oneWayEnabled: Boolean(oc.oneWayEnabled),
      roundTripEnabled: Boolean(oc.roundTripEnabled),
      minTripDistanceKm: oc.minTripDistanceKm,
      minOneWayKm: oc.minOneWayKm,
      oneWayBaseFare: oc.oneWayBaseFare,
      oneWayPerKmRate: oc.oneWayPerKmRate,
      oneWayReturnFactor: oc.oneWayReturnFactor,
      oneWayDriverAllowance: oc.oneWayDriverAllowance,
      minDailyKm: oc.minDailyKm,
      roundTripPerKmRate: oc.roundTripPerKmRate,
      driverAllowancePerDay: oc.driverAllowancePerDay,
      nightHaltAllowance: oc.nightHaltAllowance,
      freeWaitingMin: oc.freeWaitingMin,
      perWaitingMinute: oc.perWaitingMinute,
      waitingEnabled: oc.waitingEnabled !== false,
      maxWaitingCharge: decimal(oc.maxWaitingCharge) ?? null,
      bookingFee: oc.bookingFee,
      platformFeePct: oc.platformFeePct,
      platformFeeFlat: oc.platformFeeFlat,
      taxRatePct: oc.taxRatePct,
      commissionRatePct: oc.commissionRatePct,
      tollIncluded: Boolean(oc.tollIncluded),
      statePermitNote: oc.statePermitNote ?? null,
    });
  }

  async resolveOutstationCardsForPoint(params: {
    vehicleTypeIds: readonly string[];
    cityCode?: string | undefined;
    pickupLat?: number | undefined;
    pickupLng?: number | undefined;
    tripMode?: OutstationTripMode | undefined;
    destinationText?: string | undefined;
  }): Promise<Map<string, OutstationRateCard>> {
    if (!this.outstationPlanRepository || params.vehicleTypeIds.length === 0) {
      return new Map();
    }
    const plans = await this.outstationPlanRepository.findBestActivePlansForPoint(params);
    const out = new Map<string, OutstationRateCard>();
    for (const [vehicleTypeId, plan] of plans.entries()) {
      out.set(vehicleTypeId, this.outstationCardFor(plan));
    }
    return out;
  }

  calculateOutstationBillingDays(departureAt: Date, returnAt?: Date | null): number {
    if (!returnAt || Number.isNaN(departureAt.getTime()) || Number.isNaN(returnAt.getTime())) {
      return 1;
    }
    const diffMs = returnAt.getTime() - departureAt.getTime();
    if (diffMs <= 0) return 1;
    return Math.max(1, Math.ceil(diffMs / 86_400_000));
  }

  private allocateFareTotals(params: {
    flooredFare: Prisma.Decimal;
    bookingFee: Prisma.Decimal;
    platformFeePct: number;
    platformFeeFlat: number;
    taxRatePct: number;
    commissionRatePct: number;
    discountAmount?: number | undefined;
    fareCeiling?: number | undefined;
  }) {
    const requestedDiscount = Prisma.Decimal.max(ZERO, D(params.discountAmount ?? 0));
    let ceilingDiscount = ZERO;
    if (params.fareCeiling != null && Number.isFinite(params.fareCeiling)) {
      const ceiling = Prisma.Decimal.max(ZERO, D(params.fareCeiling));
      const netMultiplier = D(1).plus(D(params.taxRatePct).dividedBy(100));
      const maxNet =
        params.platformFeePct > 0
          ? ceiling.dividedBy(netMultiplier.plus(D(params.platformFeePct).dividedBy(100)))
          : ceiling.minus(D(params.platformFeeFlat)).dividedBy(netMultiplier);
      ceilingDiscount = Prisma.Decimal.max(ZERO, params.flooredFare.minus(maxNet));
    }

    const discount = toPaise(
      Prisma.Decimal.min(
        Prisma.Decimal.max(requestedDiscount, ceilingDiscount),
        params.flooredFare,
      ),
    );
    const netFare = toPaise(params.flooredFare.minus(discount));
    const taxAmount = toPaise(netFare.times(D(params.taxRatePct)).dividedBy(100));
    const platformFee =
      params.platformFeePct > 0
        ? toPaise(netFare.times(D(params.platformFeePct)).dividedBy(100))
        : toPaise(D(params.platformFeeFlat));

    const totalFare = toPaise(netFare.plus(taxAmount).plus(platformFee));
    const rideRevenue = Prisma.Decimal.max(ZERO, params.flooredFare.minus(params.bookingFee));
    const driverEarning = toPaise(
      rideRevenue.times(D(100).minus(D(params.commissionRatePct))).dividedBy(100),
    );
    const platformCommission = toPaise(
      totalFare.minus(taxAmount).minus(platformFee).minus(driverEarning),
    );

    return {
      discount,
      taxAmount,
      platformFee,
      totalFare,
      driverEarning,
      platformCommission,
    };
  }

  calculateOutstationFareQuote(params: {
    oneWayDistanceKm: number;
    oneWayDurationMin: number;
    outstationCard: OutstationRateCard;
    tripMode: OutstationTripMode;
    departureAt?: Date | null;
    returnAt?: Date | null;
    surgeMultiplier?: number;
    waitingMinutes?: number;
    discountAmount?: number;
  }): ItemizedFareResult {
    const isRoundTrip = params.tripMode === 'ROUND_TRIP';
    const estimatedDistanceKm = isRoundTrip
      ? money(params.oneWayDistanceKm * 2)
      : money(params.oneWayDistanceKm);
    const estimatedDurationMin = isRoundTrip
      ? Math.max(1, Math.round(params.oneWayDurationMin * 2))
      : Math.max(1, Math.round(params.oneWayDurationMin));

    return this.priceOutstation(estimatedDistanceKm, estimatedDurationMin, params.outstationCard, {
      tripMode: params.tripMode,
      oneWayDistanceKm: params.oneWayDistanceKm,
      departureAt: params.departureAt,
      returnAt: params.returnAt,
      surgeMultiplier: params.surgeMultiplier,
      waitingMinutes: params.waitingMinutes,
      discountAmount: params.discountAmount,
    });
  }

  priceOutstation(
    actualDistanceKm: number,
    actualDurationMin: number,
    card: OutstationRateCard,
    params: {
      tripMode?: OutstationTripMode | null | undefined;
      oneWayDistanceKm?: number | null | undefined;
      quotedBillingDays?: number | null | undefined;
      departureAt?: Date | null | undefined;
      returnAt?: Date | null | undefined;
      surgeMultiplier?: number | undefined;
      waitingMinutes?: number | undefined;
      discountAmount?: number | undefined;
      fareCeiling?: number | undefined;
    } = {},
  ): ItemizedFareResult {
    const tripMode: OutstationTripMode = params.tripMode ?? 'ONE_WAY';
    const isRoundTrip = tripMode === 'ROUND_TRIP';
    const rawDistanceKm = Math.max(0, actualDistanceKm);
    const rawDurationMin = Math.max(0, Math.round(actualDurationMin));
    const oneWayDistanceKm =
      params.oneWayDistanceKm != null && Number.isFinite(params.oneWayDistanceKm)
        ? money(Math.max(0, params.oneWayDistanceKm))
        : isRoundTrip
          ? money(rawDistanceKm / 2)
          : money(rawDistanceKm);

    const bookedDays =
      isRoundTrip && params.departureAt && params.returnAt
        ? this.calculateOutstationBillingDays(params.departureAt, params.returnAt)
        : 1;
    const elapsedDays = isRoundTrip ? Math.max(1, Math.ceil(rawDurationMin / 1440)) : 1;
    const billingDays = isRoundTrip
      ? Math.max(bookedDays, params.quotedBillingDays ?? 1, elapsedDays)
      : 1;

    const includedMinKmDecimal = isRoundTrip
      ? D(billingDays).times(card.minDailyKm).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      : D(card.minOneWayKm).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const rawDistanceDecimal = D(rawDistanceKm).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const totalBillableKmDecimal = Prisma.Decimal.max(rawDistanceDecimal, includedMinKmDecimal);
    const extraKmDecimal = Prisma.Decimal.max(ZERO, rawDistanceDecimal.minus(includedMinKmDecimal));

    const perKmRate = isRoundTrip ? card.roundTripPerKmRate : card.oneWayPerKmRate;
    const returnFactor = isRoundTrip ? 1 : Math.max(1, card.oneWayReturnFactor);

    const baseFare = isRoundTrip ? ZERO : toPaise(D(card.oneWayBaseFare));
    const distanceFare = toPaise(totalBillableKmDecimal.times(perKmRate).times(returnFactor));

    const driverAllowance = isRoundTrip
      ? toPaise(D(billingDays).times(card.driverAllowancePerDay))
      : toPaise(D(card.oneWayDriverAllowance));
    const nightHaltAllowance = isRoundTrip
      ? toPaise(D(Math.max(0, billingDays - 1)).times(card.nightHaltAllowance))
      : ZERO;
    const timeFare = toPaise(driverAllowance.plus(nightHaltAllowance));

    const outstationWaitingBreakdown = evaluateWaitingChargeBreakdown({
      waitingMinutes: params.waitingMinutes ?? 0,
      freeWaitingMin: card.freeWaitingMin,
      perWaitingMinute: card.perWaitingMinute,
      waitingEnabled: card.waitingEnabled,
      maxWaitingCharge: card.maxWaitingCharge,
    });
    const waitingCharge = toPaise(D(outstationWaitingBreakdown.waitingCharge));
    const bookingFee = toPaise(D(card.bookingFee));

    const surgeableSubtotal = toPaise(baseFare.plus(distanceFare));
    const surgeMultiplier = Math.min(
      MAX_SURGE_MULTIPLIER,
      Math.max(MIN_SURGE_MULTIPLIER, params.surgeMultiplier ?? 1),
    );
    const surgeAmount = toPaise(surgeableSubtotal.times(D(surgeMultiplier).minus(1)));
    const subtotal = toPaise(
      surgeableSubtotal.plus(surgeAmount).plus(timeFare).plus(waitingCharge).plus(bookingFee),
    );

    const allocated = this.allocateFareTotals({
      flooredFare: subtotal,
      bookingFee,
      platformFeePct: card.platformFeePct,
      platformFeeFlat: card.platformFeeFlat,
      taxRatePct: card.taxRatePct,
      commissionRatePct: card.commissionRatePct,
      discountAmount: params.discountAmount,
      fareCeiling: params.fareCeiling,
    });

    return {
      estimatedDistanceKm: money(rawDistanceKm),
      estimatedDurationMin: rawDurationMin,
      baseFare: baseFare.toNumber(),
      distanceFare: distanceFare.toNumber(),
      timeFare: timeFare.toNumber(),
      waitingCharge: waitingCharge.toNumber(),
      bookingFee: bookingFee.toNumber(),
      surgeMultiplier,
      surgeAmount: surgeAmount.toNumber(),
      subtotal: subtotal.toNumber(),
      discountAmount: allocated.discount.toNumber(),
      taxAmount: allocated.taxAmount.toNumber(),
      platformFee: allocated.platformFee.toNumber(),
      totalFare: allocated.totalFare.toNumber(),
      driverEarning: allocated.driverEarning.toNumber(),
      platformCommission: allocated.platformCommission.toNumber(),
      outstation: {
        planId: card.planId,
        planCode: card.planCode,
        planName: card.planName,
        tripMode,
        oneWayDistanceKm,
        totalBillableKm: totalBillableKmDecimal.toNumber(),
        includedMinKm: includedMinKmDecimal.toNumber(),
        extraKm: extraKmDecimal.toNumber(),
        perKmRate,
        returnFactor,
        billingDays,
        driverAllowance: driverAllowance.toNumber(),
        nightHaltAllowance: nightHaltAllowance.toNumber(),
        tollIncluded: card.tollIncluded,
        statePermitNote: card.statePermitNote,
        returnAt: params.returnAt ? params.returnAt.toISOString() : null,
      },
    };
  }

  rentalCardFor(pkg: RentalPackage, fare: RentalPackageFare): RentalRateCard {
    const fallback = pricingConfig.defaultRateCard;
    return Object.freeze({
      packageId: pkg.id,
      packageCode: pkg.code,
      packageName: pkg.name,
      packageFareId: fare.id,
      includedMinutes: pkg.durationMinutes,
      includedKm: decimal(pkg.includedKm) ?? 0,
      packageBaseFare: decimal(fare.packageBaseFare) ?? fallback.baseFare,
      extraKmRate: decimal(fare.extraKmRate) ?? fallback.perKm,
      extraMinuteRate: decimal(fare.extraMinuteRate) ?? fallback.perMinute,
      freeWaitingMin: fare.freeWaitingMin ?? fallback.freeWaitingMin,
      perWaitingMinute: decimal(fare.waitingPerMin) ?? fallback.perWaitingMinute,
      waitingEnabled: fare.waitingEnabled !== false,
      maxWaitingCharge: decimal(fare.maxWaitingCharge) ?? fallback.maxWaitingCharge ?? null,
      bookingFee: decimal(fare.bookingFee) ?? fallback.bookingFee,
      platformFeePct: decimal(fare.platformFeePct) ?? fallback.platformFeePct,
      platformFeeFlat: decimal(fare.platformFeeFlat) ?? fallback.platformFeeFlat,
      taxRatePct: decimal(fare.taxRatePct) ?? fallback.taxRatePct,
      commissionRatePct: decimal(fare.commissionRatePct) ?? fallback.commissionRatePct,
    });
  }

  parseSnapshotRentalCard(raw: unknown): RentalRateCard | null {
    if (!raw || typeof raw !== 'object') return null;
    const snap = raw as Partial<PricingSnapshot>;
    const rc = snap.rentalCard;
    if (!rc || typeof rc !== 'object') return null;
    if (
      typeof rc.packageId !== 'string' ||
      typeof rc.packageCode !== 'string' ||
      typeof rc.packageName !== 'string'
    ) {
      return null;
    }
    const nums = [
      rc.includedMinutes,
      rc.includedKm,
      rc.packageBaseFare,
      rc.extraKmRate,
      rc.extraMinuteRate,
      rc.freeWaitingMin,
      rc.perWaitingMinute,
      rc.bookingFee,
      rc.platformFeePct,
      rc.platformFeeFlat,
      rc.taxRatePct,
      rc.commissionRatePct,
    ];
    if (nums.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return null;
    return Object.freeze({
      packageId: rc.packageId,
      packageCode: rc.packageCode,
      packageName: rc.packageName,
      packageFareId: rc.packageFareId ?? null,
      includedMinutes: rc.includedMinutes,
      includedKm: rc.includedKm,
      packageBaseFare: rc.packageBaseFare,
      extraKmRate: rc.extraKmRate,
      extraMinuteRate: rc.extraMinuteRate,
      freeWaitingMin: rc.freeWaitingMin,
      perWaitingMinute: rc.perWaitingMinute,
      waitingEnabled: rc.waitingEnabled !== false,
      maxWaitingCharge: decimal(rc.maxWaitingCharge) ?? null,
      bookingFee: rc.bookingFee,
      platformFeePct: rc.platformFeePct,
      platformFeeFlat: rc.platformFeeFlat,
      taxRatePct: rc.taxRatePct,
      commissionRatePct: rc.commissionRatePct,
    });
  }

  /// Resolves winning RentalRateCard per vehicle type for a package at a pickup point.
  async resolveRentalCardsForPoint(params: {
    pkg: RentalPackage;
    vehicleTypeIds: readonly string[];
    cityCode?: string | undefined;
    pickupLat?: number | undefined;
    pickupLng?: number | undefined;
  }): Promise<Map<string, RentalRateCard>> {
    if (!this.rentalPackageRepository || params.vehicleTypeIds.length === 0) {
      return new Map();
    }
    const fares = await this.rentalPackageRepository.findBestActiveFaresForPoint({
      packageId: params.pkg.id,
      vehicleTypeIds: params.vehicleTypeIds,
      cityCode: params.cityCode,
      pickupLat: params.pickupLat,
      pickupLng: params.pickupLng,
    });
    const out = new Map<string, RentalRateCard>();
    for (const [vehicleTypeId, fare] of fares.entries()) {
      out.set(vehicleTypeId, this.rentalCardFor(params.pkg, fare));
    }
    return out;
  }

  calculateRentalFareQuote(params: {
    rentalCard: RentalRateCard;
    surgeMultiplier?: number;
    waitingMinutes?: number;
    discountAmount?: number;
  }): ItemizedFareResult {
    return this.priceRental(
      params.rentalCard.includedKm,
      params.rentalCard.includedMinutes,
      params.rentalCard,
      params,
    );
  }

  priceRental(
    actualDistanceKm: number,
    actualDurationMin: number,
    rentalCard: RentalRateCard,
    params: {
      surgeMultiplier?: number;
      waitingMinutes?: number;
      discountAmount?: number;
      fareCeiling?: number;
    } = {},
  ): ItemizedFareResult {
    const billableDistanceKm = Math.max(0, actualDistanceKm);
    const billableDurationMin = Math.max(0, actualDurationMin);
    const extraKmDecimal = Prisma.Decimal.max(
      ZERO,
      D(billableDistanceKm)
        .minus(rentalCard.includedKm)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
    );
    const extraKm = extraKmDecimal.toNumber();
    const extraMinutes = Math.max(0, Math.round(billableDurationMin - rentalCard.includedMinutes));

    const packageBaseFare = toPaise(D(rentalCard.packageBaseFare));
    const distanceFare = toPaise(extraKmDecimal.times(rentalCard.extraKmRate));
    const timeFare = toPaise(D(extraMinutes).times(rentalCard.extraMinuteRate));
    const rentalWaitingBreakdown = evaluateWaitingChargeBreakdown({
      waitingMinutes: params.waitingMinutes ?? 0,
      freeWaitingMin: rentalCard.freeWaitingMin,
      perWaitingMinute: rentalCard.perWaitingMinute,
      waitingEnabled: rentalCard.waitingEnabled,
      maxWaitingCharge: rentalCard.maxWaitingCharge,
    });
    const waitingCharge = toPaise(D(rentalWaitingBreakdown.waitingCharge));
    const bookingFee = toPaise(D(rentalCard.bookingFee));

    const surgeableSubtotal = toPaise(packageBaseFare.plus(distanceFare).plus(timeFare));
    const surgeMultiplier = Math.min(
      MAX_SURGE_MULTIPLIER,
      Math.max(MIN_SURGE_MULTIPLIER, params.surgeMultiplier ?? 1),
    );
    const surgeAmount = toPaise(surgeableSubtotal.times(D(surgeMultiplier).minus(1)));
    const subtotal = toPaise(
      surgeableSubtotal.plus(surgeAmount).plus(waitingCharge).plus(bookingFee),
    );

    const flooredFare = Prisma.Decimal.max(packageBaseFare, subtotal);
    const requestedDiscount = Prisma.Decimal.max(ZERO, D(params.discountAmount ?? 0));

    let ceilingDiscount = ZERO;
    if (params.fareCeiling != null && Number.isFinite(params.fareCeiling)) {
      const ceiling = Prisma.Decimal.max(ZERO, D(params.fareCeiling));
      const netMultiplier = D(1).plus(D(rentalCard.taxRatePct).dividedBy(100));
      const maxNet =
        rentalCard.platformFeePct > 0
          ? ceiling.dividedBy(netMultiplier.plus(D(rentalCard.platformFeePct).dividedBy(100)))
          : ceiling.minus(D(rentalCard.platformFeeFlat)).dividedBy(netMultiplier);
      ceilingDiscount = Prisma.Decimal.max(ZERO, flooredFare.minus(maxNet));
    }

    const discount = toPaise(
      Prisma.Decimal.min(Prisma.Decimal.max(requestedDiscount, ceilingDiscount), flooredFare),
    );
    const netFare = toPaise(flooredFare.minus(discount));

    const taxAmount = toPaise(netFare.times(D(rentalCard.taxRatePct)).dividedBy(100));
    const platformFee =
      rentalCard.platformFeePct > 0
        ? toPaise(netFare.times(D(rentalCard.platformFeePct)).dividedBy(100))
        : toPaise(D(rentalCard.platformFeeFlat));

    const totalFare = toPaise(netFare.plus(taxAmount).plus(platformFee));
    const rideRevenue = Prisma.Decimal.max(ZERO, flooredFare.minus(bookingFee));
    const driverEarning = toPaise(
      rideRevenue.times(D(100).minus(D(rentalCard.commissionRatePct))).dividedBy(100),
    );
    const platformCommission = toPaise(
      totalFare.minus(taxAmount).minus(platformFee).minus(driverEarning),
    );

    return {
      estimatedDistanceKm: billableDistanceKm,
      estimatedDurationMin: billableDurationMin,
      baseFare: packageBaseFare.toNumber(),
      distanceFare: distanceFare.toNumber(),
      timeFare: timeFare.toNumber(),
      waitingCharge: waitingCharge.toNumber(),
      bookingFee: bookingFee.toNumber(),
      surgeMultiplier,
      surgeAmount: surgeAmount.toNumber(),
      subtotal: subtotal.toNumber(),
      discountAmount: discount.toNumber(),
      taxAmount: taxAmount.toNumber(),
      platformFee: platformFee.toNumber(),
      totalFare: totalFare.toNumber(),
      driverEarning: driverEarning.toNumber(),
      platformCommission: platformCommission.toNumber(),
      rental: {
        packageId: rentalCard.packageId,
        packageCode: rentalCard.packageCode,
        packageName: rentalCard.packageName,
        includedMinutes: rentalCard.includedMinutes,
        includedKm: rentalCard.includedKm,
        extraKm,
        extraMinutes,
        extraKmRate: rentalCard.extraKmRate,
        extraMinuteRate: rentalCard.extraMinuteRate,
      },
    };
  }

  /// Takes a stored rule or an unsaved one (the admin fare preview), so both are turned
  /// into a rate card — defaults included — by this one mapping.
  rateCardFor(rule: RateCardSource | null): PricingRateCard {
    const fallback = pricingConfig.defaultRateCard;
    if (!rule) return fallback;
    return Object.freeze({
      baseFare: decimal(rule.baseFare) ?? fallback.baseFare,
      perKm: decimal(rule.perKmRate) ?? fallback.perKm,
      perMinute: decimal(rule.perMinuteRate) ?? fallback.perMinute,
      perWaitingMinute: decimal(rule.waitingPerMin) ?? fallback.perWaitingMinute,
      // `freeWaitingMin` is on every rule and was read by nothing: the rate card
      // it maps into had no field for it, so the grace period an operator set was
      // dropped between the rule and the price.
      freeWaitingMin: rule.freeWaitingMin ?? fallback.freeWaitingMin,
      waitingEnabled: rule.waitingEnabled !== false,
      maxWaitingCharge: decimal(rule.maxWaitingCharge) ?? fallback.maxWaitingCharge ?? null,
      bookingFee: decimal(rule.bookingFee) ?? fallback.bookingFee,
      platformFeePct: decimal(rule.platformFeePct) ?? fallback.platformFeePct,
      /// FR-009. The environment default applies only where the rule is silent.
      /// This used to read `fallback.platformFeeFlat` unconditionally, so a rule
      /// that set `platformFeePct = 0` — the only way to say "no platform fee in
      /// this city" — still charged the env's flat fee on every ride.
      platformFeeFlat: decimal(rule.platformFeeFlat) ?? fallback.platformFeeFlat,
      taxRatePct: decimal(rule.taxRatePct) ?? fallback.taxRatePct,
      commissionRatePct: decimal(rule.commissionRatePct) ?? fallback.commissionRatePct,
      minimumFare: decimal(rule.minimumFare) ?? fallback.minimumFare,
    });
  }

  async rateCardForTypeId(
    vehicleTypeId: string,
    cityCode?: string,
    options?: RateCardLookupOptions,
  ): Promise<PricingRateCard> {
    return (await this.resolveRateCard(vehicleTypeId, cityCode, options)).card;
  }

  /// FR-002. The same resolution as `rateCardForTypeId`, and the identity of the
  /// rule it landed on.
  ///
  /// Booking records that id so completion can price the ride on the rule the
  /// customer was quoted against, instead of re-resolving one from a context the
  /// completion path does not have. `ruleId` is null when no rule matched at all
  /// — the card is then the configured default, which has no row to point at.
  async resolveRateCard(
    vehicleTypeId: string,
    cityCode?: string,
    options?: RateCardLookupOptions,
  ): Promise<{ card: PricingRateCard; ruleId: string | null; ruleVersion: number | null }> {
    const rule = await this.pricingRuleRepository.findBestActiveRule({
      vehicleTypeId,
      ...(cityCode !== undefined ? { cityCode } : {}),
      ...(options?.serviceType !== undefined ? { serviceType: options.serviceType } : {}),
      ...(options?.pickupLat !== undefined ? { pickupLat: options.pickupLat } : {}),
      ...(options?.pickupLng !== undefined ? { pickupLng: options.pickupLng } : {}),
    });
    return {
      card: this.rateCardFor(rule),
      ruleId: rule?.id ?? null,
      ruleVersion: rule?.version ?? null,
    };
  }

  /// Phase 1 (M-01/M-02). Same batched resolution as `rateCardsForPoint`,
  /// also returning the matched rule ID and version for quote & request snapshots.
  async rateCardsWithRuleMetaForPoint(params: {
    vehicleTypeIds: readonly string[];
    cityCode?: string | undefined;
    serviceType?: RideServiceType | undefined;
    pickupLat: number;
    pickupLng: number;
  }): Promise<
    Map<string, { card: PricingRateCard; ruleId: string | null; ruleVersion: number | null }>
  > {
    const rules = await this.pricingRuleRepository.findBestActiveRulesForPoint(params);
    return new Map(
      params.vehicleTypeIds.map((id) => {
        const rule = rules.get(id) ?? null;
        return [
          id,
          {
            card: this.rateCardFor(rule),
            ruleId: rule?.id ?? null,
            ruleVersion: rule?.version ?? null,
          },
        ] as const;
      }),
    );
  }

  /// Safely extracts a `PricingRateCard` from a persisted JSON `pricing_snapshot`.
  parseSnapshotRateCard(raw: unknown): PricingRateCard | null {
    if (!raw || typeof raw !== 'object') return null;
    const snap = raw as Partial<PricingSnapshot>;
    const rc = snap.rateCard;
    if (!rc || typeof rc !== 'object') return null;
    const nums = [
      rc.baseFare,
      rc.perKm,
      rc.perMinute,
      rc.perWaitingMinute,
      rc.freeWaitingMin,
      rc.bookingFee,
      rc.platformFeePct,
      rc.platformFeeFlat,
      rc.taxRatePct,
      rc.commissionRatePct,
      rc.minimumFare,
    ];
    if (nums.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return null;
    return Object.freeze({
      baseFare: rc.baseFare,
      perKm: rc.perKm,
      perMinute: rc.perMinute,
      perWaitingMinute: rc.perWaitingMinute,
      freeWaitingMin: rc.freeWaitingMin,
      waitingEnabled: rc.waitingEnabled !== false,
      maxWaitingCharge: decimal(rc.maxWaitingCharge) ?? null,
      bookingFee: rc.bookingFee,
      platformFeePct: rc.platformFeePct,
      platformFeeFlat: rc.platformFeeFlat,
      taxRatePct: rc.taxRatePct,
      commissionRatePct: rc.commissionRatePct,
      minimumFare: rc.minimumFare,
    });
  }

  /// FR-001. The card a booked ride must be billed on.
  ///
  /// Falls back to live resolution when the request carries no rule id: rows
  /// written by the previous application version have none, and migrate-then-
  /// deploy guarantees such rows exist during a rollout.
  async rateCardForRuleId(
    pricingRuleId: string | null | undefined,
    fallback: { vehicleTypeId: string; cityCode?: string; options?: RateCardLookupOptions },
  ): Promise<PricingRateCard> {
    if (pricingRuleId) {
      const rule = await this.pricingRuleRepository.findById(pricingRuleId);
      if (rule) return this.rateCardFor(rule);
    } else {
      // Expected only while requests written by the previous application version
      // are still completing. A counter that does not decay to zero means the
      // booking path stopped recording the rule.
      this.pricingMetrics.finalFareRuleMissing();
    }
    return this.rateCardForTypeId(fallback.vehicleTypeId, fallback.cityCode, fallback.options);
  }

  /// FR-041. Rate cards for a whole catalog at one pickup point, resolved on the
  /// same basis the quote will use for that point. A type with no rule of its own
  /// gets the default card — exactly what the quote would price it at.
  async rateCardsForPoint(params: {
    vehicleTypeIds: readonly string[];
    cityCode?: string | undefined;
    serviceType?: RideServiceType | undefined;
    pickupLat: number;
    pickupLng: number;
  }): Promise<Map<string, PricingRateCard>> {
    const rules = await this.pricingRuleRepository.findBestActiveRulesForPoint(params);
    return new Map(
      params.vehicleTypeIds.map((id) => [id, this.rateCardFor(rules.get(id) ?? null)] as const),
    );
  }

  /// Rate cards for many categories at once, for the catalog. A type with no
  /// rule of its own gets `rateCardFor(null)` — the default card — which is
  /// exactly what `rateCardForTypeId` would have priced its rides at, so the
  /// catalog cannot advertise one number and the quote charge another.
  async rateCardsForTypeIds(
    vehicleTypeIds: readonly string[],
    cityCode = GLOBAL_PRICING_CITY_CODE,
  ): Promise<Map<string, PricingRateCard>> {
    const rules = await this.pricingRuleRepository.findGlobalRules(vehicleTypeIds, cityCode);
    return new Map(
      vehicleTypeIds.map((id) => [id, this.rateCardFor(rules.get(id) ?? null)] as const),
    );
  }

  /// FR-006 through FR-011. The whole fare, in one place, in `Decimal`.
  ///
  /// The order of operations here is the substance of BD-1 and BD-2, so it is
  /// spelled out rather than left to be reconstructed from the code:
  ///
  ///   1. The ride fare is built up and surge applied.
  ///   2. **The minimum-fare floor binds on the fare, before any discount.**
  ///   3. The discount then reduces what the customer actually pays.
  ///   4. Tax and the platform fee are computed on that reduced amount.
  ///   5. The driver is paid out of the *pre-discount* ride revenue (BD-2 A).
  ///   6. The platform takes what is left (FR-006).
  private price(
    distanceKm: number,
    durationMin: number,
    card: PricingRateCard,
    params: {
      surgeMultiplier?: number;
      waitingMinutes?: number;
      discountAmount?: number;
      /// Upper bound on `totalFare`, from the accepted quote. See the ceiling
      /// solve below.
      fareCeiling?: number;
    },
  ): ItemizedFareResult {
    const billableDistanceKm = Math.max(0, distanceKm);
    const billableDurationMin = Math.max(0, durationMin);

    const distanceFare = toPaise(D(billableDistanceKm).times(card.perKm));
    const timeFare = toPaise(D(billableDurationMin).times(card.perMinute));
    const dailyWaitingBreakdown = evaluateWaitingChargeBreakdown({
      waitingMinutes: params.waitingMinutes ?? 0,
      freeWaitingMin: card.freeWaitingMin,
      perWaitingMinute: card.perWaitingMinute,
      waitingEnabled: card.waitingEnabled,
      maxWaitingCharge: card.maxWaitingCharge,
    });
    const waitingCharge = toPaise(D(dailyWaitingBreakdown.waitingCharge));
    const bookingFee = toPaise(D(card.bookingFee));

    /// Phase 2.2 (D-08): Surge applies strictly to ride movement charges
    /// (Base + Distance + Time). Waiting charges and booking fees are never surged.
    const surgeableSubtotal = toPaise(D(card.baseFare).plus(distanceFare).plus(timeFare));

    // FR-011. `SurgeService` already clamps, so today every caller arrives inside
    // the band. The bound belongs here too: this is a public method taking a
    // plain number, and the completion path reads its multiplier back out of a
    // persisted row rather than from the service that bounded it.
    const surgeMultiplier = Math.min(
      MAX_SURGE_MULTIPLIER,
      Math.max(MIN_SURGE_MULTIPLIER, params.surgeMultiplier ?? 1),
    );
    const surgeAmount = toPaise(surgeableSubtotal.times(D(surgeMultiplier).minus(1)));
    const subtotal = toPaise(
      surgeableSubtotal.plus(surgeAmount).plus(waitingCharge).plus(bookingFee),
    );

    /// FR-008. The floor binds here, on the fare, **before** the discount.
    ///
    /// It used to bind on the post-discount total: `max(minimumFare, taxable +
    /// tax + fee)`. On a short trip the floor then won outright, the customer
    /// paid the full minimum, and the promotion reduced the bill by nothing — yet
    /// `promotionRedemption` was still written, `usedCount` still incremented and
    /// the coupon still burned. The customer spent a single-use promotion and
    /// received no discount for it.
    const flooredFare = Prisma.Decimal.max(D(card.minimumFare), subtotal);

    /// A discount can take the payable amount to zero but not below it, and the
    /// second half of FR-008 is that what we record is what we actually granted —
    /// not what was asked for.
    const requestedDiscount = Prisma.Decimal.max(ZERO, D(params.discountAmount ?? 0));

    /// P-1. The quote the customer accepted is a ceiling, not a suggestion.
    ///
    /// The final fare is recomputed from measured distance and duration, so a
    /// trip that sat in traffic billed more than quoted with nothing bounding
    /// the difference. `pricingConfig.maxFareIncreaseOverQuotePct` bounds it;
    /// the caller passes the ceiling because only the ride knows what was quoted.
    ///
    /// It lands here, in the discount lane, so the arithmetic stays exact —
    /// `netFare` is what tax and the platform fee are computed from, so solving
    /// for it hits the ceiling to the paisa instead of clamping the total and
    /// leaving the components not summing to it.
    ///
    /// `driverEarning` is taken from pre-discount `rideRevenue`, which means the
    /// platform absorbs the capped amount. That is deliberate: the platform made
    /// the promise, and the driver should not be paid less because of traffic.
    let ceilingDiscount = ZERO;
    if (params.fareCeiling != null && Number.isFinite(params.fareCeiling)) {
      const ceiling = Prisma.Decimal.max(ZERO, D(params.fareCeiling));
      // total = net·(1 + tax%) + fee, where the fee is either a share of net or flat.
      const netMultiplier = D(1).plus(D(card.taxRatePct).dividedBy(100));
      const maxNet =
        card.platformFeePct > 0
          ? ceiling.dividedBy(netMultiplier.plus(D(card.platformFeePct).dividedBy(100)))
          : ceiling.minus(D(card.platformFeeFlat)).dividedBy(netMultiplier);
      ceilingDiscount = Prisma.Decimal.max(ZERO, flooredFare.minus(maxNet));
    }

    const discount = toPaise(
      Prisma.Decimal.min(Prisma.Decimal.max(requestedDiscount, ceilingDiscount), flooredFare),
    );
    const netFare = toPaise(flooredFare.minus(discount));

    const taxAmount = toPaise(netFare.times(D(card.taxRatePct)).dividedBy(100));
    /// FR-009. A percentage takes precedence; the flat fee is the fallback, and
    /// it now comes from the rule when the rule sets one. A rule that wants no
    /// platform fee sets both to zero — previously impossible, because a zero
    /// percentage fell through to the environment's flat fee.
    const platformFee =
      card.platformFeePct > 0
        ? toPaise(netFare.times(D(card.platformFeePct)).dividedBy(100))
        : toPaise(D(card.platformFeeFlat));

    const totalFare = toPaise(netFare.plus(taxAmount).plus(platformFee));

    /// BD-1 option A. Commission is levied on ride revenue only — what the
    /// journey itself earned. Tax is remitted to the state and the platform fee
    /// is already the platform's, so neither is the driver's to be charged
    /// against; the booking fee is a platform charge rather than fare for the
    /// ride. Previously the base was `totalFare`, which contained all three, so
    /// at the default card a 300 subtotal settled as 66.00 commission / 264.00
    /// driver where the intended split is 60.00 / 240.00.
    const rideRevenue = Prisma.Decimal.max(ZERO, flooredFare.minus(bookingFee));

    /// BD-2 option A. The driver earns on the **pre-discount** revenue: a
    /// promotion is the platform's marketing decision and a driver has no say in
    /// it. Previously the discount came off before the driver's share was
    /// computed, so the driver silently funded roughly 80% of every campaign.
    const driverEarning = toPaise(
      rideRevenue.times(D(100).minus(D(card.commissionRatePct))).dividedBy(100),
    );

    /// FR-006. The platform takes the residual, which makes
    /// `driverEarning + platformCommission + platformFee + taxAmount ===
    /// totalFare` true by construction rather than approximately true.
    ///
    /// It goes **negative** when a discount exceeds the platform's gross margin,
    /// and that is the honest number: under BD-2 the platform funds the campaign,
    /// so on a heavily discounted ride it really does pay out more than it
    /// collected. `LedgerService` posts no commission entries when this is not
    /// positive, so a negative residual is currently absent from the books rather
    /// than recorded as a platform cost — see the Phase 2 notes.
    const platformCommission = toPaise(
      totalFare.minus(taxAmount).minus(platformFee).minus(driverEarning),
    );

    return {
      estimatedDistanceKm: billableDistanceKm,
      estimatedDurationMin: billableDurationMin,
      baseFare: card.baseFare,
      distanceFare: distanceFare.toNumber(),
      timeFare: timeFare.toNumber(),
      waitingCharge: waitingCharge.toNumber(),
      bookingFee: bookingFee.toNumber(),
      surgeMultiplier,
      surgeAmount: surgeAmount.toNumber(),
      subtotal: subtotal.toNumber(),
      discountAmount: discount.toNumber(),
      taxAmount: taxAmount.toNumber(),
      platformFee: platformFee.toNumber(),
      totalFare: totalFare.toNumber(),
      driverEarning: driverEarning.toNumber(),
      platformCommission: platformCommission.toNumber(),
    };
  }

  /// Estimate the trip distance and duration for authoritative pricing.
  ///
  /// Primary path: MapProviderService — queries Google Maps for real road
  /// distance and traffic-aware duration.
  ///
  /// Production policy: If all external routing providers fail, this method
  /// throws RoutingProviderUnavailableError (503 Service Unavailable).
  /// Authoritative customer fares are NEVER silently computed using Haversine.
  async estimateTrip(params: {
    pickupLat: number;
    pickupLng: number;
    dropLat: number;
    dropLng: number;
    travelMode?: 'DRIVE' | 'TWO_WHEELER';
  }): Promise<TripEstimate> {
    if (this.mapProviderService) {
      try {
        const result = await this.mapProviderService.getDirections(
          { latitude: params.pickupLat, longitude: params.pickupLng },
          { latitude: params.dropLat, longitude: params.dropLng },
          undefined,
          params.travelMode ? { travelMode: params.travelMode } : undefined,
        );

        const distanceKm = money(result.distanceMeters / 1000);
        if (distanceKm <= 0) throw new ZeroDistanceTripError();
        const durationMin = Math.max(1, Math.round(result.durationSeconds / 60));

        return {
          distanceKm,
          durationMin,
          source: result.providerName,
          ...(result.path?.length ? { path: result.path } : {}),
          ...(result.encodedPolyline ? { encodedPolyline: result.encodedPolyline } : {}),
          ...(result.isSyntheticPath ? { isSyntheticPath: true } : {}),
        };
      } catch (err) {
        if (isOfflineRoutingEnabled() && err instanceof RoutingProviderUnavailableError) {
          logger.warn(
            { err },
            '[PricingService] Map provider unavailable; falling back to offline route calculation because offline routing is enabled',
          );
        } else {
          throw err;
        }
      }
    }

    // ── Haversine fallback (Unit tests / offline mode when MapProviderService is unregistered or unavailable) ──
    const straightLineKm = calculateHaversineDistanceKm(
      params.pickupLat,
      params.pickupLng,
      params.dropLat,
      params.dropLng,
    );
    const distanceKm = money(straightLineKm * pricingConfig.roadDistanceFactor);
    if (distanceKm <= 0) throw new ZeroDistanceTripError();
    const durationMin = Math.max(1, Math.round(distanceKm * pricingConfig.minutesPerKm));
    const origin = { latitude: params.pickupLat, longitude: params.pickupLng };
    const destination = { latitude: params.dropLat, longitude: params.dropLng };
    const path = buildInterpolatedPath(origin, destination);
    return {
      distanceKm,
      durationMin,
      source: 'haversine',
      path,
      encodedPolyline: encodeCoordinatesToPolyline(path),
      isSyntheticPath: true,
    };
  }

  /// A multi-stop journey, priced across its ordered waypoints
  /// (pickup → stop₁ → … → drop). Uses Google Routes `intermediates` in a single
  /// call when available so multi-stop polylines stay seamless without leg seams.
  async estimateRoute(
    points: ReadonlyArray<{ lat: number; lng: number }>,
    options?: { travelMode?: 'DRIVE' | 'TWO_WHEELER' },
  ): Promise<TripEstimate> {
    if (points.length < 2) {
      throw new Error('A route needs at least a pickup and a drop');
    }
    if (points.length === 2) {
      const from = points[0]!;
      const to = points[1]!;
      return this.estimateTrip({
        pickupLat: from.lat,
        pickupLng: from.lng,
        dropLat: to.lat,
        dropLng: to.lng,
        ...(options?.travelMode ? { travelMode: options.travelMode } : {}),
      });
    }

    if (this.mapProviderService) {
      const first = points[0]!;
      const last = points[points.length - 1]!;
      const intermediates = points.slice(1, -1).map((p) => ({
        latitude: p.lat,
        longitude: p.lng,
      }));
      try {
        const result = await this.mapProviderService.getDirections(
          { latitude: first.lat, longitude: first.lng },
          { latitude: last.lat, longitude: last.lng },
          undefined,
          {
            intermediates,
            ...(options?.travelMode ? { travelMode: options.travelMode } : {}),
          },
        );
        const distanceKm = money(result.distanceMeters / 1000);
        if (distanceKm <= 0) throw new ZeroDistanceTripError();
        const durationMin = Math.max(1, Math.round(result.durationSeconds / 60));
        return {
          distanceKm,
          durationMin,
          source: result.providerName,
          ...(result.path?.length ? { path: result.path } : {}),
          ...(result.encodedPolyline ? { encodedPolyline: result.encodedPolyline } : {}),
          ...(result.isSyntheticPath ? { isSyntheticPath: true } : {}),
        };
      } catch (err) {
        if (isOfflineRoutingEnabled() && err instanceof RoutingProviderUnavailableError) {
          logger.warn(
            { err },
            '[PricingService] Multi-stop route unavailable; falling back to leg offline routing',
          );
        } else {
          throw err;
        }
      }
    }

    let distanceKm = 0;
    let durationMin = 0;
    let source = '';
    const fullPath: Array<{ latitude: number; longitude: number }> = [];
    let isSyntheticPath = false;
    for (let i = 1; i < points.length; i++) {
      const from = points[i - 1]!;
      const to = points[i]!;
      const leg = await this.estimateTrip({
        pickupLat: from.lat,
        pickupLng: from.lng,
        dropLat: to.lat,
        dropLng: to.lng,
        ...(options?.travelMode ? { travelMode: options.travelMode } : {}),
      });
      distanceKm += leg.distanceKm;
      durationMin += leg.durationMin;
      source ||= leg.source;
      if (leg.isSyntheticPath) isSyntheticPath = true;
      if (leg.path?.length) {
        if (fullPath.length > 0) fullPath.push(...leg.path.slice(1));
        else fullPath.push(...leg.path);
      }
    }
    return {
      distanceKm: money(distanceKm),
      durationMin,
      source,
      ...(fullPath.length > 0
        ? { path: fullPath, encodedPolyline: encodeCoordinatesToPolyline(fullPath) }
        : {}),
      ...(isSyntheticPath ? { isSyntheticPath: true } : {}),
    };
  }

  async calculateFareQuote(params: FareCalculationParams): Promise<ItemizedFareResult> {
    const hasDrop = params.dropLat != null && params.dropLng != null;
    if (!hasDrop) {
      throw new Error(
        'A fare quote requires drop coordinates. Quoting an open-ended ride at a ' +
          'fixed default distance produced a price unrelated to the trip.',
      );
    }
    // The multi-category quote estimates the trip once and passes it in: the
    // journey does not change between a bike and a premium cab, and recomputing
    // it inside that loop ran the same directions call once per category.
    const trip =
      params.trip ??
      (await this.estimateTrip({
        pickupLat: params.pickupLat,
        pickupLng: params.pickupLng,
        dropLat: params.dropLat as number,
        dropLng: params.dropLng as number,
      }));
    const card =
      params.rateCard ??
      (await this.rateCardForTypeId(params.vehicleTypeId, params.cityCode, {
        ...(params.serviceType !== undefined ? { serviceType: params.serviceType } : {}),
        pickupLat: params.pickupLat,
        pickupLng: params.pickupLng,
      }));
    return this.price(trip.distanceKm, trip.durationMin, card, params);
  }

  async calculateFinalFare(params: FinalFareParams): Promise<ItemizedFareResult> {
    if (!Number.isFinite(params.actualDistanceKm) || params.actualDistanceKm < 0) {
      throw new Error(
        `actualDistanceKm must be a non-negative number, got ${params.actualDistanceKm}`,
      );
    }
    if (!Number.isFinite(params.actualDurationMin) || params.actualDurationMin < 0) {
      throw new Error(
        `actualDurationMin must be a non-negative number, got ${params.actualDurationMin}`,
      );
    }

    const snapshotRentalCard = params.pricingSnapshot
      ? this.parseSnapshotRentalCard(params.pricingSnapshot)
      : null;
    if (params.rentalCard || snapshotRentalCard || params.serviceType === 'RENTAL') {
      let rentalCard = params.rentalCard ?? snapshotRentalCard;
      if (!rentalCard && params.rentalPackageId && this.rentalPackageRepository) {
        const pkg = await this.rentalPackageRepository.findPackageById(params.rentalPackageId);
        if (pkg) {
          const fare = await this.rentalPackageRepository.findBestActiveFare({
            packageId: pkg.id,
            vehicleTypeId: params.vehicleTypeId,
            cityCode: params.cityCode,
            pickupLat: params.pickupLat,
            pickupLng: params.pickupLng,
          });
          if (fare) {
            rentalCard = this.rentalCardFor(pkg, fare);
          }
        }
      }
      if (rentalCard) {
        return this.priceRental(
          params.actualDistanceKm,
          params.actualDurationMin,
          rentalCard,
          params,
        );
      }
    }

    const snapshotOutstationCard = params.pricingSnapshot
      ? this.parseSnapshotOutstationCard(params.pricingSnapshot)
      : null;
    if (params.outstationCard || snapshotOutstationCard || params.serviceType === 'OUTSTATION') {
      let outstationCard = params.outstationCard ?? snapshotOutstationCard;
      if (!outstationCard && params.outstationRatePlanId && this.outstationPlanRepository) {
        const plan = await this.outstationPlanRepository.findPlanById(params.outstationRatePlanId);
        if (plan) {
          outstationCard = this.outstationCardFor(plan);
        }
      }
      if (!outstationCard && this.outstationPlanRepository) {
        const plan = await this.outstationPlanRepository.findBestActivePlan({
          vehicleTypeId: params.vehicleTypeId,
          cityCode: params.cityCode,
          pickupLat: params.pickupLat,
          pickupLng: params.pickupLng,
          tripMode: params.tripMode ?? params.pricingSnapshot?.tripMode ?? undefined,
        });
        if (plan) {
          outstationCard = this.outstationCardFor(plan);
        }
      }
      if (outstationCard) {
        const tripMode = params.tripMode ?? params.pricingSnapshot?.tripMode ?? 'ONE_WAY';
        const departureAt =
          params.departureAt ??
          (params.pricingSnapshot?.scheduledFor
            ? new Date(params.pricingSnapshot.scheduledFor)
            : params.pricingSnapshot?.capturedAt
              ? new Date(params.pricingSnapshot.capturedAt)
              : null);
        const returnAt =
          params.returnAt ??
          (params.pricingSnapshot?.returnAt ? new Date(params.pricingSnapshot.returnAt) : null);
        return this.priceOutstation(
          params.actualDistanceKm,
          params.actualDurationMin,
          outstationCard,
          {
            tripMode,
            quotedBillingDays: params.pricingSnapshot?.quotedBillingDays ?? null,
            departureAt,
            returnAt,
            surgeMultiplier: params.surgeMultiplier,
            waitingMinutes: params.waitingMinutes,
            discountAmount: params.discountAmount,
            fareCeiling: params.fareCeiling,
          },
        );
      }
    }

    const snapshotCard = params.pricingSnapshot
      ? this.parseSnapshotRateCard(params.pricingSnapshot)
      : null;
    const card =
      params.rateCard ??
      snapshotCard ??
      (await this.rateCardForRuleId(params.pricingRuleId, {
        vehicleTypeId: params.vehicleTypeId,
        ...(params.cityCode !== undefined ? { cityCode: params.cityCode } : {}),
        options: {
          ...(params.serviceType !== undefined ? { serviceType: params.serviceType } : {}),
          ...(params.pickupLat !== undefined ? { pickupLat: params.pickupLat } : {}),
          ...(params.pickupLng !== undefined ? { pickupLng: params.pickupLng } : {}),
        },
      }));
    return this.price(params.actualDistanceKm, params.actualDurationMin, card, params);
  }

  /// BD-7. What a COMMISSION-model driver is charged for a request: its own
  /// quote-time distance, duration and pinned rule, never the trip as driven.
  /// `acceptRideRequest` locks exactly this onto the ride; dispatch asks the same
  /// question first so it never offers a ride acceptance would refuse.
  async estimatedCommission(request: {
    estimatedDistanceKm: { toString(): string } | number | null;
    estimatedDurationMin: number | null;
    vehicleTypeId: string;
    pricingRuleId: string | null;
    serviceType?: RideServiceType | null;
    rentalPackageId?: string | null;
    outstationRatePlanId?: string | null;
    tripMode?: OutstationTripMode | null;
    scheduledFor?: Date | null;
    returnAt?: Date | null;
    pricingSnapshot?: unknown;
  }): Promise<number> {
    const rawSnapshot =
      request.pricingSnapshot && typeof request.pricingSnapshot === 'object'
        ? (request.pricingSnapshot as PricingSnapshot)
        : null;
    const fare = await this.calculateFinalFare({
      actualDistanceKm:
        request.estimatedDistanceKm != null ? Number(request.estimatedDistanceKm) : 0,
      actualDurationMin: request.estimatedDurationMin ?? 0,
      vehicleTypeId: request.vehicleTypeId,
      pricingRuleId: request.pricingRuleId,
      ...(request.serviceType != null ? { serviceType: request.serviceType } : {}),
      ...(request.rentalPackageId != null ? { rentalPackageId: request.rentalPackageId } : {}),
      ...(request.outstationRatePlanId != null
        ? { outstationRatePlanId: request.outstationRatePlanId }
        : {}),
      ...(request.tripMode != null ? { tripMode: request.tripMode } : {}),
      ...(request.scheduledFor != null ? { departureAt: request.scheduledFor } : {}),
      ...(request.returnAt != null ? { returnAt: request.returnAt } : {}),
      ...(rawSnapshot ? { pricingSnapshot: rawSnapshot } : {}),
    });
    return fare.platformCommission;
  }
}
