import { Decimal } from '../../types/index.js';
import { TransactionManager, UniqueConstraintError } from '@core/database';
import { EventPublisher } from '@core/events';
import {
  RideRequestRepository,
  CreateRideRequestInput,
} from '../../repositories/ride-request.repository.js';
import { RideQuoteRepository } from '../../repositories/ride-quote.repository.js';
import { RideRepository } from '../../repositories/ride.repository.js';
import { RideDispatchRepository } from '../../repositories/ride-dispatch.repository.js';
import {
  OutstationPlanRepository,
  PricingService,
  RentalPackageRepository,
  SurgeService,
} from '@modules/pricing';
import {
  PromotionService,
  PromoCodeInvalidError,
  PromoCodeNotFoundError,
  PromoLimitReachedError,
  PromoNotEligibleError,
} from '@modules/promotions';
import { UserProfileRepository } from '@modules/users/repositories/user-profile.repository.js';
import { UserRepository } from '@modules/auth/repositories/user.repository.js';
import { VehicleTypeService } from '@modules/vehicles/services/vehicle-type.service.js';
import { toVehicleTypeView } from '@modules/vehicles/controllers/vehicle-type.controller.js';
import {
  ActiveRideExistsError,
  RideNotFoundError,
  RideCustomerMismatchError,
  RideRequestNotCancellableError,
  RideRequestNotBoostableError,
  IncompleteProfileError,
  RidePinNotConfiguredError,
  WalletRidesNotAcceptedError,
  ScheduledTooSoonError,
  ScheduledTooFarError,
  DestinationChangeNotAllowedError,
  DestinationFareChangedError,
  QuoteNotFoundError,
  QuoteCustomerMismatchError,
  QuoteExpiredError,
  QuoteAlreadyUsedError,
  QuoteVehicleMismatchError,
  QuoteRequiredError,
  FareChangedError,
  RentalPackageNotFoundError,
  RentalPackageInactiveError,
  RentalFareNotConfiguredError,
  OutstationNotConfiguredError,
  OutstationDistanceTooShortError,
  OutstationInvalidReturnTimeError,
} from '../../errors/ride.errors.js';
import { pricingConfig, rideConfig, type PricingRateCard } from '@config';
import { FeatureFlagService } from '@modules/admin/system-settings/platform/services/feature-flag.service.js';
import type { PlatformConfigResolver } from '@modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import { PRICING_FEATURE_FLAG_KEYS } from '@modules/admin/system-settings/platform/constants/pricing-feature-flags.constants.js';
import type {
  OutstationTripMode,
  Prisma,
  RentalPackage,
  RideServiceType,
} from '../../../../generated/prisma/index.js';
import { rideEvent, RIDE_EVENT_CATALOG } from '../../events/catalog.js';
import { RideMetrics } from '../../metrics/ride.metrics.js';
import {
  NEW_RIDE_PAYMENT_METHODS,
  DESTINATION_CHANGE_STATUSES,
} from '../../constants/ride.constants.js';
import { DebtService } from '@modules/payments/services/debt/debt.service.js';
import { RiderDebtLimitExceededError } from '@modules/payments/errors/payment.errors.js';
import {
  GeographicCoverageService,
  MapProviderService,
  NearbyDriverService,
} from '@modules/location';
import { logger } from '@shared/logger/index.js';
import type { Ride, RideRequest } from '../../types';
import type {
  ItemizedFareResult,
  OutstationItemizedSummary,
  OutstationRateCard,
  PricingSnapshot,
  RentalRateCard,
} from '@modules/pricing';
import { CancellationPolicyService } from '@modules/pricing';
import { DispatchService } from '../dispatch/dispatch.service.js';
import { FARE_BOOST_AMOUNTS } from '../../schemas/ride.schemas.js';

export type CustomerFareBreakdown = Omit<
  ItemizedFareResult,
  'driverEarning' | 'platformCommission'
>;

function toCustomerFareBreakdown(fare: ItemizedFareResult): CustomerFareBreakdown {
  const { driverEarning: _de, platformCommission: _pc, ...customerSafe } = fare;
  return customerSafe;
}

export interface QuoteOption {
  vehicleTypeId: string;
  vehicleTypeCode: string;
  displayName: string;
  category?: string;
  hasAc?: boolean;
  badge?: string | null;
  description?: string | null;
  icon: string | null;
  imageUrl?: string | null;
  passengerCapacity: number | null;
  luggageCapacity: number | null;
  estimatedFare: number;
  minimumFare: number;
  fareBreakdown: CustomerFareBreakdown;
  waitingPolicy: { freeMinutes: number; perMinute: number };
  surge: { multiplier: number; windowId: string | null; label: string | null };
  promoApplied: boolean;
  promoDiscountAmount: number;
  promoErrorCode?: string;
  promoErrorMessage?: string;
  rental?: {
    rentalPackageId: string;
    packageCode: string;
    packageName: string;
    includedMinutes: number;
    includedKm: number;
    packageBaseFare: number;
    extraKmRate: number;
    extraMinuteRate: number;
  };
  outstation?: OutstationItemizedSummary;
}

export interface NearbyDriverSpot {
  driverId: string;
  latitude: number;
  longitude: number;
  distanceMeters: number;
  heading?: number | null;
  vehicleTypeId?: string | null;
  vehicleTypeCode?: string | null;
}

export interface RideQuote {
  /// Phase 1 (M-01). Persisted quote lock ID and expiry ISO timestamp.
  quoteId?: string;
  expiresAt?: string;
  pickup: { latitude: number; longitude: number };
  drop: { latitude: number; longitude: number } | null;
  estimatedDistanceKm: number;
  estimatedDurationMin: number;
  serviceType?: RideServiceType;
  tripMode?: OutstationTripMode | null;
  returnAt?: string | null;
  oneWayDistanceKm?: number | null;
  billingDays?: number | null;
  rentalPackage?: {
    id: string;
    code: string;
    name: string;
    durationMinutes: number;
    includedKm: number;
  } | null;
  /// Name of the map provider that supplied the directions (e.g. 'google').
  distanceSource: string;
  currency: string;
  /// ETA in minutes for the nearest available driver to reach the pickup point.
  /// Null when no drivers are nearby or the Matrix API call failed.
  nearbyDriverEtaMin: number | null;
  /// Status of the driver ETA calculation:
  /// 'ok' = road ETA calculated from matrix API
  /// 'no_drivers' = Redis GEO candidate search returned 0 nearby drivers
  /// 'matrix_unavailable' = candidate drivers exist but map matrix API failed
  nearbyDriverEtaStatus: 'ok' | 'no_drivers' | 'matrix_unavailable';
  /// Live nearby drivers around pickup (empty when none are online).
  nearbyDrivers: NearbyDriverSpot[];
  /// Road-following polyline for map display (empty when directions had no geometry).
  routePath: Array<{ latitude: number; longitude: number }>;
  stops: Array<{ sequence: number; latitude: number; longitude: number; address: string | null }>;
  options: QuoteOption[];
}
export interface RideStopInput {
  lat: number;
  lng: number;
  address?: string;
}
export interface BoostResult {
  requestId: string;
  quotedFare: number | null;
  boostAmount: number;
  totalOffered: number | null;
}
export interface DestinationInput {
  dropLat: number;
  dropLng: number;
  dropAddress?: string;
}
export interface DestinationQuote {
  rideId: string;
  drop: { latitude: number; longitude: number; address: string | null };
  previousFare: number | null;
  newFare: number;
  fareDifference: number | null;
  estimatedDistanceKm: number;
  estimatedDurationMin: number;
  currency: string;
  fareBreakdown: ItemizedFareResult;
}
const DESTINATION_FARE_TOLERANCE = 1;
function routePoints(
  pickupLat: number,
  pickupLng: number,
  stops: readonly RideStopInput[],
  dropLat: number,
  dropLng: number,
): Array<{ lat: number; lng: number }> {
  return [
    { lat: pickupLat, lng: pickupLng },
    ...stops.map((stop) => ({ lat: stop.lat, lng: stop.lng })),
    { lat: dropLat, lng: dropLng },
  ];
}
const CANCELLABLE_REQUEST_STATUSES = new Set(['CREATED', 'SEARCHING']);
const BOOSTABLE_REQUEST_STATUSES = new Set(['CREATED', 'SEARCHING']);

export class RideRequestService {
  constructor(
    private readonly requestRepo: RideRequestRepository,
    private readonly rideRepo: RideRepository,
    private readonly dispatchRepo: RideDispatchRepository,
    private readonly pricingService: PricingService,
    private readonly surgeService: SurgeService,
    private readonly promotionService: PromotionService,
    private readonly vehicleTypeService: VehicleTypeService,
    private readonly userProfileRepository: UserProfileRepository,
    private readonly userRepository: UserRepository,
    private readonly txManager: TransactionManager,
    private readonly eventPublisher: EventPublisher,
    private readonly rideMetrics: RideMetrics,
    private readonly debtService: DebtService,
    private readonly geographicCoverageService: GeographicCoverageService,
    private readonly nearbyDriverService: NearbyDriverService,
    private readonly dispatchService: DispatchService,
    /// Injected map provider service for driver candidate matrix ETAs
    private readonly mapProviderService?: MapProviderService,
    private readonly rideQuoteRepository?: RideQuoteRepository,
    private readonly featureFlagService?: FeatureFlagService,
    private readonly cancellationPolicyService?: CancellationPolicyService,
    private readonly platformConfigResolver?: PlatformConfigResolver,
    private readonly rentalPackageRepository?: RentalPackageRepository,
    private readonly outstationPlanRepository?: OutstationPlanRepository,
  ) {}

  private validateOutstationTimes(
    tripMode: OutstationTripMode,
    departureAt: Date,
    returnAt?: Date | null,
  ): void {
    if (tripMode !== 'ROUND_TRIP') return;
    if (!returnAt || Number.isNaN(returnAt.getTime())) {
      throw new OutstationInvalidReturnTimeError(
        'Return date and time is required for round-trip outstation bookings',
      );
    }
    if (returnAt.getTime() < departureAt.getTime() + 2 * 60 * 60 * 1000) {
      throw new OutstationInvalidReturnTimeError();
    }
  }

  private async assertScheduledBounds(scheduledFor: Date): Promise<void> {
    const ridePolicy = this.platformConfigResolver
      ? await this.platformConfigResolver.getRideConfig()
      : {
          scheduledMinLeadMinutes: rideConfig.scheduledMinLeadMinutes,
          scheduledMaxAdvanceDays: rideConfig.scheduledMaxAdvanceDays,
        };
    const minLeadMinutes = ridePolicy.scheduledMinLeadMinutes ?? rideConfig.scheduledMinLeadMinutes;
    const maxAdvanceDays = ridePolicy.scheduledMaxAdvanceDays ?? rideConfig.scheduledMaxAdvanceDays;
    const nowMs = Date.now();
    const earliest = nowMs + minLeadMinutes * 60 * 1000;
    if (scheduledFor.getTime() < earliest) {
      throw new ScheduledTooSoonError(minLeadMinutes);
    }
    const latest = nowMs + maxAdvanceDays * 24 * 60 * 60 * 1000;
    if (scheduledFor.getTime() > latest) {
      throw new ScheduledTooFarError(maxAdvanceDays);
    }
  }

  private async resolveActiveRentalPackage(rentalPackageId: string): Promise<RentalPackage> {
    if (!this.rentalPackageRepository) {
      throw new RentalPackageNotFoundError(rentalPackageId);
    }
    const pkg = await this.rentalPackageRepository.findPackageById(rentalPackageId);
    if (!pkg) {
      throw new RentalPackageNotFoundError(rentalPackageId);
    }
    if (!pkg.isActive) {
      throw new RentalPackageInactiveError(rentalPackageId);
    }
    return pkg;
  }

  /// Whether a ride can start at this pin. Riders get a yes or no and the admin's
  /// message, never a zone's name or shape.
  async checkServiceability(
    lat: number,
    lng: number,
  ): Promise<{ serviceable: boolean; code: string | null; message: string | null }> {
    const decision = await this.geographicCoverageService.evaluatePickup(lat, lng);
    return { serviceable: decision.allowed, code: decision.refusal, message: decision.message };
  }

  /// One request, every category. `vehicleTypeId` narrows the result to a
  /// single option; omitting it prices every active type so the customer app
  /// renders its picker from one call instead of one call per category.
  ///
  /// Types are loaded once and their rate cards passed into the fare service,
  /// so pricing N categories costs one query, not N.
  async createQuote(params: {
    pickupLat: number;
    pickupLng: number;
    dropLat?: number;
    dropLng?: number;
    vehicleTypeId?: string;
    cityId?: string;
    cityCode?: string;
    promoCode?: string;
    userId?: string;
    scheduledFor?: Date;
    serviceType?: RideServiceType;
    rentalPackageId?: string;
    tripMode?: OutstationTripMode;
    returnAt?: Date;
    destinationAddress?: string;
    stops?: readonly RideStopInput[];
  }): Promise<RideQuote> {
    const isRental = params.serviceType === 'RENTAL' || params.rentalPackageId !== undefined;
    const isOutstation = !isRental && params.serviceType === 'OUTSTATION';
    const resolvedServiceType: RideServiceType = isRental
      ? 'RENTAL'
      : isOutstation
        ? 'OUTSTATION'
        : params.scheduledFor || params.serviceType === 'SCHEDULED'
          ? 'SCHEDULED'
          : 'INSTANT';

    if (params.scheduledFor) {
      await this.assertScheduledBounds(params.scheduledFor);
    }
    const outstationTripMode: OutstationTripMode | null = isOutstation
      ? (params.tripMode ?? 'ONE_WAY')
      : null;
    const outstationDepartureAt = params.scheduledFor ?? new Date();
    if (isOutstation && outstationTripMode) {
      this.validateOutstationTimes(outstationTripMode, outstationDepartureAt, params.returnAt);
    }

    const rentalPkg = isRental
      ? await this.resolveActiveRentalPackage(params.rentalPackageId ?? '')
      : null;

    const vehicleTypes = params.vehicleTypeId
      ? [await this.vehicleTypeService.requireActive(params.vehicleTypeId)]
      : await this.vehicleTypeService.listActive(
          params.cityId !== undefined ? { cityId: params.cityId } : {},
        );

    const stops = params.stops ?? [];
    const hasDrop = params.dropLat != null && params.dropLng != null;
    const trip = hasDrop
      ? await this.pricingService.estimateRoute(
          routePoints(params.pickupLat, params.pickupLng, stops, params.dropLat!, params.dropLng!),
        )
      : {
          distanceKm: rentalPkg ? Number(rentalPkg.includedKm) : 0,
          durationMin: rentalPkg ? rentalPkg.durationMinutes : 0,
          source: 'rental_package',
        };

    const pickupContext = await this.geographicCoverageService.resolvePickupContext(
      params.pickupLat,
      params.pickupLng,
    );
    const city = pickupContext.city;
    const resolvedCityCode = city.code;

    if (hasDrop) {
      if (isOutstation) {
        await this.geographicCoverageService.assertOutstationDropServiceable({
          lat: params.dropLat!,
          lng: params.dropLng!,
        });
      } else {
        await this.geographicCoverageService.assertDropServiceable({
          lat: params.dropLat!,
          lng: params.dropLng!,
          cityCode: city.code,
        });
      }
    }
    for (const stop of stops) {
      if (isOutstation) {
        await this.geographicCoverageService.assertOutstationDropServiceable({
          lat: stop.lat,
          lng: stop.lng,
        });
      } else {
        await this.geographicCoverageService.assertDropServiceable({
          lat: stop.lat,
          lng: stop.lng,
          cityCode: city.code,
        });
      }
    }

    const rentalCardsByType =
      rentalPkg != null
        ? await this.pricingService.resolveRentalCardsForPoint({
            pkg: rentalPkg,
            vehicleTypeIds: vehicleTypes.map((type) => type.id),
            cityCode: city.code,
            pickupLat: params.pickupLat,
            pickupLng: params.pickupLng,
          })
        : new Map<string, RentalRateCard>();

    if (isRental && params.vehicleTypeId && !rentalCardsByType.has(params.vehicleTypeId)) {
      throw new RentalFareNotConfiguredError(params.vehicleTypeId, rentalPkg!.id);
    }

    const outstationCardsByType = isOutstation
      ? await this.pricingService.resolveOutstationCardsForPoint({
          vehicleTypeIds: vehicleTypes.map((type) => type.id),
          cityCode: city.code,
          pickupLat: params.pickupLat,
          pickupLng: params.pickupLng,
          tripMode: outstationTripMode ?? 'ONE_WAY',
          destinationText: params.destinationAddress,
        })
      : new Map<string, OutstationRateCard>();

    if (isOutstation && params.vehicleTypeId && !outstationCardsByType.has(params.vehicleTypeId)) {
      throw new OutstationNotConfiguredError(params.vehicleTypeId);
    }
    if (isOutstation && outstationCardsByType.size === 0) {
      throw new OutstationNotConfiguredError(params.vehicleTypeId);
    }

    const rateCardsWithMeta =
      isRental || isOutstation
        ? new Map()
        : await this.pricingService.rateCardsWithRuleMetaForPoint({
            vehicleTypeIds: vehicleTypes.map((type) => type.id),
            cityCode: city.code,
            serviceType: resolvedServiceType,
            pickupLat: params.pickupLat,
            pickupLng: params.pickupLng,
          });
    const surgeByType = await this.surgeService.resolveSurgeDetailsForTypes(
      params.pickupLat,
      params.pickupLng,
      vehicleTypes.map((type) => type.id),
      {
        timeZone: pickupContext.cityTimeZone,
        cityCode: city.code,
        maxMultiplier: city.maxSurgeMultiplier,
      },
    );

    const options: QuoteOption[] = [];
    const persistedOptions: Array<{
      vehicleTypeId: string;
      pricingRuleId: string | null;
      outstationRatePlanId: string | null;
      ruleVersion: number | null;
      surgeMultiplier: number;
      surgeWindowId: string | null;
      rateCardSnapshot: Prisma.InputJsonValue;
      fareSnapshot: Prisma.InputJsonValue;
      totalFare: number;
    }> = [];
    let shortestRejectedOutstationMinKm: number | null = null;
    for (const vehicleType of vehicleTypes) {
      if (isRental && !rentalCardsByType.has(vehicleType.id)) {
        continue;
      }
      if (isOutstation && !outstationCardsByType.has(vehicleType.id)) {
        continue;
      }

      // The one genuinely per-category check: does this zone admit this type.
      await this.geographicCoverageService.assertVehicleTypeServiceable(
        pickupContext,
        vehicleType.id,
      );

      const rentalCard = isRental ? rentalCardsByType.get(vehicleType.id)! : null;
      const outstationCard = isOutstation ? outstationCardsByType.get(vehicleType.id)! : null;
      if (outstationCard && trip.distanceKm < outstationCard.minTripDistanceKm) {
        if (params.vehicleTypeId) {
          throw new OutstationDistanceTooShortError(
            outstationCard.minTripDistanceKm,
            trip.distanceKm,
          );
        }
        shortestRejectedOutstationMinKm =
          shortestRejectedOutstationMinKm == null
            ? outstationCard.minTripDistanceKm
            : Math.min(shortestRejectedOutstationMinKm, outstationCard.minTripDistanceKm);
        continue;
      }

      const resolvedMeta =
        isRental || isOutstation
          ? { card: this.pricingService.rateCardFor(null), ruleId: null, ruleVersion: null }
          : (rateCardsWithMeta.get(vehicleType.id) ?? {
              card: this.pricingService.rateCardFor(null),
              ruleId: null,
              ruleVersion: null,
            });
      const rateCard = resolvedMeta.card;
      const surgeDetail = surgeByType.get(vehicleType.id);
      const surgeMultiplier = surgeDetail?.multiplier ?? 1;
      const surgeWindowId = surgeDetail?.windowId ?? null;
      const surgeReason = surgeDetail?.reason ?? null;

      const baseFare = rentalCard
        ? this.pricingService.calculateRentalFareQuote({
            rentalCard,
            surgeMultiplier,
          })
        : outstationCard
          ? this.pricingService.calculateOutstationFareQuote({
              oneWayDistanceKm: trip.distanceKm,
              oneWayDurationMin: trip.durationMin,
              outstationCard,
              tripMode: outstationTripMode ?? 'ONE_WAY',
              departureAt: outstationDepartureAt,
              returnAt: params.returnAt ?? null,
              surgeMultiplier,
            })
          : await this.pricingService.calculateFareQuote({
              pickupLat: params.pickupLat,
              pickupLng: params.pickupLng,
              dropLat: params.dropLat!,
              dropLng: params.dropLng!,
              vehicleTypeId: vehicleType.id,
              cityCode: city.code,
              serviceType: resolvedServiceType,
              surgeMultiplier,
              rateCard,
              trip,
            });

      const promoResult = await this.promotionService.quotePromo(params.promoCode, {
        ...(params.userId !== undefined ? { userId: params.userId } : {}),
        cityCode: city.code,
        vehicleTypeId: vehicleType.id,
        subtotal: baseFare.subtotal,
        softUserChecks: params.userId == null,
      });

      const fare =
        promoResult.applied && promoResult.discountAmount > 0
          ? rentalCard
            ? this.pricingService.calculateRentalFareQuote({
                rentalCard,
                surgeMultiplier,
                discountAmount: promoResult.discountAmount,
              })
            : outstationCard
              ? this.pricingService.calculateOutstationFareQuote({
                  oneWayDistanceKm: trip.distanceKm,
                  oneWayDurationMin: trip.durationMin,
                  outstationCard,
                  tripMode: outstationTripMode ?? 'ONE_WAY',
                  departureAt: outstationDepartureAt,
                  returnAt: params.returnAt ?? null,
                  surgeMultiplier,
                  discountAmount: promoResult.discountAmount,
                })
              : await this.pricingService.calculateFareQuote({
                  pickupLat: params.pickupLat,
                  pickupLng: params.pickupLng,
                  dropLat: params.dropLat!,
                  dropLng: params.dropLng!,
                  vehicleTypeId: vehicleType.id,
                  cityCode: city.code,
                  serviceType: resolvedServiceType,
                  surgeMultiplier,
                  rateCard,
                  discountAmount: promoResult.discountAmount,
                  trip,
                })
          : baseFare;

      const customerFareBreakdown = toCustomerFareBreakdown(fare);
      const view = toVehicleTypeView(vehicleType);
      const optionMinimumFare = rentalCard
        ? rentalCard.packageBaseFare
        : outstationCard
          ? outstationTripMode === 'ROUND_TRIP'
            ? outstationCard.minDailyKm * outstationCard.roundTripPerKmRate
            : outstationCard.minOneWayKm * outstationCard.oneWayPerKmRate
          : rateCard.minimumFare;
      const optionWaitingPolicy = rentalCard
        ? { freeMinutes: rentalCard.freeWaitingMin, perMinute: rentalCard.perWaitingMinute }
        : outstationCard
          ? {
              freeMinutes: outstationCard.freeWaitingMin,
              perMinute: outstationCard.perWaitingMinute,
            }
          : { freeMinutes: rateCard.freeWaitingMin, perMinute: rateCard.perWaitingMinute };
      options.push({
        vehicleTypeId: vehicleType.id,
        vehicleTypeCode: view.code,
        displayName: view.name,
        category: view.category,
        hasAc: view.hasAc,
        badge: view.badge,
        description: view.description,
        icon: view.icon,
        imageUrl: view.imageUrl,
        passengerCapacity: view.passengerCapacity,
        luggageCapacity: view.luggageCapacity,
        estimatedFare: fare.totalFare,
        minimumFare: optionMinimumFare,
        fareBreakdown: customerFareBreakdown,
        waitingPolicy: optionWaitingPolicy,
        surge: {
          multiplier: fare.surgeMultiplier,
          windowId: fare.surgeMultiplier > 1 ? surgeWindowId : null,
          label:
            fare.surgeMultiplier > 1
              ? surgeReason?.trim() || `${Number(fare.surgeMultiplier).toFixed(1)}x peak demand`
              : null,
        },
        promoApplied: promoResult.applied,
        promoDiscountAmount: promoResult.discountAmount,
        ...(promoResult.errorCode !== undefined ? { promoErrorCode: promoResult.errorCode } : {}),
        ...(promoResult.errorMessage !== undefined
          ? { promoErrorMessage: promoResult.errorMessage }
          : {}),
        ...(rentalCard
          ? {
              rental: {
                rentalPackageId: rentalCard.packageId,
                packageCode: rentalCard.packageCode,
                packageName: rentalCard.packageName,
                includedMinutes: rentalCard.includedMinutes,
                includedKm: rentalCard.includedKm,
                packageBaseFare: rentalCard.packageBaseFare,
                extraKmRate: rentalCard.extraKmRate,
                extraMinuteRate: rentalCard.extraMinuteRate,
              },
            }
          : {}),
        ...(fare.outstation ? { outstation: fare.outstation } : {}),
      });

      persistedOptions.push({
        vehicleTypeId: vehicleType.id,
        pricingRuleId: resolvedMeta.ruleId,
        outstationRatePlanId: outstationCard?.planId ?? null,
        ruleVersion: resolvedMeta.ruleVersion,
        surgeMultiplier: fare.surgeMultiplier,
        surgeWindowId: fare.surgeMultiplier > 1 ? surgeWindowId : null,
        rateCardSnapshot: rateCard as unknown as Prisma.InputJsonValue,
        fareSnapshot: {
          ...fare,
          serviceType: resolvedServiceType,
          ...(outstationTripMode ? { tripMode: outstationTripMode } : {}),
          ...(params.scheduledFor ? { scheduledFor: params.scheduledFor.toISOString() } : {}),
          ...(params.returnAt ? { returnAt: params.returnAt.toISOString() } : {}),
          ...(fare.outstation ? { quotedBillingDays: fare.outstation.billingDays } : {}),
          ...(rentalCard ? { rentalCard } : {}),
          ...(outstationCard ? { outstationCard } : {}),
          promoApplied: promoResult.applied,
          promoDiscountAmount: promoResult.discountAmount,
        } as unknown as Prisma.InputJsonValue,
        totalFare: fare.totalFare,
      });
    }

    if (isOutstation && options.length === 0 && shortestRejectedOutstationMinKm != null) {
      throw new OutstationDistanceTooShortError(shortestRejectedOutstationMinKm, trip.distanceKm);
    }

    // ── Driver ETA via Distance Matrix (MapProviderService) ──────────────────────
    // Step 1: Redis GEO lookup for nearby candidate drivers
    // Step 2: Distance Matrix routing call to get real road ETAs for candidates
    // Clearly distinguishes 'no_drivers' (0 candidates) vs 'matrix_unavailable' (API failure).
    let nearbyDriverEtaMin: number | null = null;
    let nearbyDriverEtaStatus: 'ok' | 'no_drivers' | 'matrix_unavailable' = 'no_drivers';
    let nearbyDrivers: NearbyDriverSpot[] = [];

    try {
      const nearby = await this.nearbyDriverService.find({
        origin: { latitude: params.pickupLat, longitude: params.pickupLng },
        limit: 5,
      });
      const drivers = 'drivers' in nearby && nearby.drivers.length > 0 ? nearby.drivers : null;

      if (!drivers || drivers.length === 0) {
        nearbyDriverEtaStatus = 'no_drivers';
      } else {
        nearbyDrivers = drivers.map((d) => ({
          driverId: d.driverId,
          latitude: d.latitude,
          longitude: d.longitude,
          distanceMeters: d.distanceMeters,
          heading: d.heading ?? d.bearing ?? null,
          vehicleTypeId: d.vehicleTypeId ?? null,
          vehicleTypeCode: d.vehicleTypeCode ?? null,
        }));
        if (this.mapProviderService) {
          const origins = drivers.map((d) => ({
            latitude: d.latitude,
            longitude: d.longitude,
          }));
          const destination = [{ latitude: params.pickupLat, longitude: params.pickupLng }];

          const matrixResult = await this.mapProviderService.getDistanceMatrix(
            origins,
            destination,
          );

          if (matrixResult.status === 'ok' && matrixResult.cells.length > 0) {
            const etaSeconds = matrixResult.cells
              .map((row) => row[0])
              .filter((cell): cell is NonNullable<typeof cell> => !!cell && cell.status === 'OK')
              .map((cell) => cell.durationSeconds);

            if (etaSeconds.length > 0) {
              nearbyDriverEtaMin = Math.ceil(Math.min(...etaSeconds) / 60);
              nearbyDriverEtaStatus = 'ok';
            } else {
              nearbyDriverEtaStatus = 'matrix_unavailable';
            }
          } else {
            nearbyDriverEtaStatus = 'matrix_unavailable';
          }
        }
      }
    } catch (err) {
      logger.warn({ err }, '[RideRequestService] Driver candidate ETA matrix calculation failed');
      nearbyDriverEtaStatus = 'matrix_unavailable';
    }

    const quoteStops = stops.map((stop, index) => ({
      sequence: index + 1,
      latitude: stop.lat,
      longitude: stop.lng,
      address: stop.address ?? null,
    }));

    const quoteEstimatedDistanceKm =
      isOutstation && outstationTripMode === 'ROUND_TRIP'
        ? Math.round(trip.distanceKm * 2 * 100) / 100
        : trip.distanceKm;
    const quoteEstimatedDurationMin =
      isOutstation && outstationTripMode === 'ROUND_TRIP'
        ? Math.max(1, Math.round(trip.durationMin * 2))
        : trip.durationMin;
    const outstationBillingDays =
      isOutstation && outstationTripMode === 'ROUND_TRIP'
        ? this.pricingService.calculateOutstationBillingDays(outstationDepartureAt, params.returnAt)
        : isOutstation
          ? 1
          : null;

    let quoteId: string | undefined;
    let expiresAtIso: string | undefined;
    if (this.rideQuoteRepository && persistedOptions.length > 0) {
      const expiresAt = new Date(Date.now() + pricingConfig.quoteTtlSeconds * 1000);
      const savedQuote = await this.rideQuoteRepository.createWithOptions({
        customerId: params.userId ?? null,
        pickupLat: params.pickupLat,
        pickupLng: params.pickupLng,
        dropLat: params.dropLat ?? null,
        dropLng: params.dropLng ?? null,
        stops: quoteStops as unknown as Prisma.InputJsonValue,
        cityCode: resolvedCityCode,
        serviceType: resolvedServiceType,
        rentalPackageId: rentalPkg?.id ?? null,
        tripMode: outstationTripMode,
        returnAt: params.returnAt ?? null,
        promoCode: params.promoCode?.trim() ? params.promoCode.trim().toUpperCase() : null,
        estimatedDistanceKm: quoteEstimatedDistanceKm,
        estimatedDurationMin: quoteEstimatedDurationMin,
        distanceSource: trip.source,
        expiresAt,
        options: persistedOptions,
      });
      quoteId = savedQuote.id;
      expiresAtIso = savedQuote.expiresAt.toISOString();
    }

    return {
      ...(quoteId !== undefined ? { quoteId } : {}),
      ...(expiresAtIso !== undefined ? { expiresAt: expiresAtIso } : {}),
      pickup: { latitude: params.pickupLat, longitude: params.pickupLng },
      drop: hasDrop ? { latitude: params.dropLat!, longitude: params.dropLng! } : null,
      estimatedDistanceKm: quoteEstimatedDistanceKm,
      estimatedDurationMin: quoteEstimatedDurationMin,
      serviceType: resolvedServiceType,
      ...(isOutstation
        ? {
            tripMode: outstationTripMode,
            returnAt: params.returnAt ? params.returnAt.toISOString() : null,
            oneWayDistanceKm: trip.distanceKm,
            billingDays: outstationBillingDays,
          }
        : {}),
      ...(rentalPkg
        ? {
            rentalPackage: {
              id: rentalPkg.id,
              code: rentalPkg.code,
              name: rentalPkg.name,
              durationMinutes: rentalPkg.durationMinutes,
              includedKm: Number(rentalPkg.includedKm),
            },
          }
        : {}),
      distanceSource: trip.source,
      currency: 'INR',
      nearbyDriverEtaMin,
      nearbyDriverEtaStatus,
      nearbyDrivers,
      routePath: trip.path ?? [],
      ...(resolvedCityCode !== undefined ? { cityCode: resolvedCityCode } : {}),
      stops: quoteStops,
      options,
    };
  }

  /// Live nearby driver positions for the customer map (no mock/fallback spots).
  /// Expands search radius in steps until drivers of the requested category are found.
  async findNearbyDrivers(params: {
    lat: number;
    lng: number;
    limit?: number;
    radiusMeters?: number;
    vehicleTypeId?: string;
    vehicleTypeCode?: string;
  }): Promise<{ drivers: NearbyDriverSpot[]; searchRadiusMeters: number }> {
    const limit = params.limit ?? 10;
    const maxRadius = Math.min(
      params.radiusMeters ?? 10_000,
      // Cap at geo max via service assert; keep steps below typical max (15km).
      12_000,
    );
    const steps = [2_000, 5_000, 8_000, 12_000].filter((r) => r <= maxRadius);
    if (steps.length === 0 || steps[steps.length - 1] !== maxRadius) {
      steps.push(maxRadius);
    }

    const vehicleFilter = {
      ...(params.vehicleTypeId ? { vehicleTypeId: params.vehicleTypeId } : {}),
      ...(params.vehicleTypeCode ? { vehicleTypeCode: params.vehicleTypeCode } : {}),
    };

    let usedRadius = steps[0] ?? 2_000;
    for (const radiusMeters of steps) {
      usedRadius = radiusMeters;
      const nearby = await this.nearbyDriverService.find({
        origin: { latitude: params.lat, longitude: params.lng },
        limit,
        radiusMeters,
        ...vehicleFilter,
      });
      if (!('drivers' in nearby) || nearby.drivers.length === 0) {
        continue;
      }
      return {
        searchRadiusMeters: usedRadius,
        drivers: nearby.drivers.map((d) => ({
          driverId: d.driverId,
          latitude: d.latitude,
          longitude: d.longitude,
          distanceMeters: d.distanceMeters,
          heading: d.heading ?? d.bearing ?? null,
          vehicleTypeId: d.vehicleTypeId ?? null,
          vehicleTypeCode: d.vehicleTypeCode ?? null,
        })),
      };
    }

    return { drivers: [], searchRadiusMeters: usedRadius };
  }
  async createRequest(input: {
    customerId: string;
    vehicleTypeId: string;
    pickupLat: number;
    pickupLng: number;
    pickupAddress?: string;
    dropLat?: number;
    dropLng?: number;
    dropAddress?: string;
    paymentMethod?: string;
    promoCode?: string;
    cityCode?: string;
    stops?: readonly RideStopInput[];
    passengerName?: string;
    passengerPhone?: string;
    pickupNotes?: string;
    scheduledFor?: Date;
    serviceType?: RideServiceType;
    rentalPackageId?: string;
    tripMode?: OutstationTripMode;
    returnAt?: Date;
    boostAmount?: number;
    quoteId?: string;
    expectedFare?: number;
  }): Promise<RideRequest> {
    const stops = input.stops ?? [];
    const scheduledFor = input.scheduledFor ?? null;
    if (scheduledFor) {
      await this.assertScheduledBounds(scheduledFor);
    }
    const isRental = input.serviceType === 'RENTAL' || input.rentalPackageId !== undefined;
    const isOutstation = !isRental && input.serviceType === 'OUTSTATION';
    const resolvedServiceType: RideServiceType = isRental
      ? 'RENTAL'
      : isOutstation
        ? 'OUTSTATION'
        : scheduledFor
          ? 'SCHEDULED'
          : 'INSTANT';
    const outstationTripMode: OutstationTripMode | null = isOutstation
      ? (input.tripMode ?? 'ONE_WAY')
      : null;
    const outstationDepartureAt = scheduledFor ?? new Date();
    if (isOutstation && outstationTripMode) {
      this.validateOutstationTimes(outstationTripMode, outstationDepartureAt, input.returnAt);
    }
    const rentalPkg = isRental
      ? await this.resolveActiveRentalPackage(input.rentalPackageId ?? '')
      : null;
    // D1. Refused here as well as in the request schema, so a caller that does
    // not go through the HTTP route cannot book a wallet ride either. Nothing
    // is written and no wallet balance is read.
    if (
      input.paymentMethod !== undefined &&
      !(NEW_RIDE_PAYMENT_METHODS as readonly string[]).includes(input.paymentMethod)
    ) {
      throw new WalletRidesNotAcceptedError();
    }
    const profile = await this.userProfileRepository.findByUserId(input.customerId);
    if (!profile?.firstName || !profile.lastName) {
      throw new IncompleteProfileError();
    }
    // The other half of onboarding, and it belongs here rather than at
    // `/start` for the same reason the name check does: a rider who cannot
    // satisfy the ride-start credential must find that out while holding their
    // phone, not with a driver already waiting at the kerb where the only
    // outcomes are a cancellation and two wasted trips.
    const ridePin = await this.userRepository.findRidePin(input.customerId);
    if (!ridePin?.ridePinVerifier) {
      throw new RidePinNotConfiguredError();
    }
    // BD-2. Blocks a *new* ride, never settling an existing one — refusing
    // someone permission to pay what they owe would be self-defeating, so
    // `POST /rides/:rideId/payment/retry` deliberately does not consult this.
    //
    // No lock and no transaction here: the boundary that stops a rider opening
    // several rides at once is the existing `rides_active_customer_key` partial
    // unique index, and a debt check that raced it would add nothing.
    const debt = await this.debtService.riderDebt(input.customerId);
    if (debt.blocked) {
      throw new RiderDebtLimitExceededError(debt.outstanding.toFixed(2), debt.limit.toFixed(2));
    }
    // A scheduled booking is for later, so a ride in progress now does not
    // conflict with it; the partial unique index excludes it for the same reason.
    if (!scheduledFor) {
      const activeRide = await this.rideRepo.findActiveByCustomer(input.customerId);
      if (activeRide) {
        throw new ActiveRideExistsError();
      }
      const activeRequest = await this.requestRepo.findActiveByCustomer(input.customerId);
      if (activeRequest) {
        throw new ActiveRideExistsError('Customer already has an active ride request');
      }
    }
    // Validates the client-supplied type before anything is written: an
    // unknown id is 404 VEHICLE_TYPE_NOT_FOUND, a retired one is 409
    // VEHICLE_TYPE_INACTIVE. Before the catalog existed the only check was the
    // database foreign key, which could not tell the two apart. Called for
    // that guard alone — pricing now resolves its own rate card from
    // PricingRuleRepository, so the returned type is not needed here.
    await this.vehicleTypeService.requireActive(input.vehicleTypeId);

    const city = await this.geographicCoverageService.assertPickupServiceable({
      lat: input.pickupLat,
      lng: input.pickupLng,
      vehicleTypeId: input.vehicleTypeId,
    });
    if (input.dropLat != null && input.dropLng != null) {
      if (isOutstation) {
        await this.geographicCoverageService.assertOutstationDropServiceable({
          lat: input.dropLat,
          lng: input.dropLng,
        });
      } else {
        await this.geographicCoverageService.assertDropServiceable({
          lat: input.dropLat,
          lng: input.dropLng,
          cityCode: city.code,
        });
      }
    }
    for (const stop of stops) {
      if (isOutstation) {
        await this.geographicCoverageService.assertOutstationDropServiceable({
          lat: stop.lat,
          lng: stop.lng,
        });
      } else {
        await this.geographicCoverageService.assertDropServiceable({
          lat: stop.lat,
          lng: stop.lng,
          cityCode: city.code,
        });
      }
    }

    const quoteLockEnabled = this.featureFlagService
      ? await this.featureFlagService.isEnabledReadOnly(PRICING_FEATURE_FLAG_KEYS.QUOTE_LOCK)
      : false;

    let rateCard: PricingRateCard;
    let rentalCard: RentalRateCard | null = null;
    let outstationCard: OutstationRateCard | null = null;
    let pricingRuleId: string | null = null;
    let outstationRatePlanId: string | null = null;
    let quotedBillingDays: number | null = null;
    let ruleVersion: number | null;
    let surgeMultiplier: number;
    let surgeWindowId: string | null = null;
    let discountAmount = 0;
    let fareQuote: ItemizedFareResult;
    let lockedQuoteId: string | null = null;

    if (input.quoteId) {
      if (!this.rideQuoteRepository) {
        throw new QuoteNotFoundError(input.quoteId);
      }
      const quote = await this.rideQuoteRepository.findByIdWithOptions(input.quoteId);
      if (!quote) {
        throw new QuoteNotFoundError(input.quoteId);
      }
      if (quote.customerId && quote.customerId !== input.customerId) {
        throw new QuoteCustomerMismatchError();
      }
      if (quote.consumedAt) {
        throw new QuoteAlreadyUsedError();
      }
      if (quote.expiresAt.getTime() <= Date.now()) {
        throw new QuoteExpiredError(quote.expiresAt);
      }
      if (
        isRental &&
        quote.rentalPackageId &&
        rentalPkg &&
        quote.rentalPackageId !== rentalPkg.id
      ) {
        throw new QuoteVehicleMismatchError(input.vehicleTypeId);
      }
      if (isOutstation && quote.serviceType !== 'OUTSTATION') {
        throw new QuoteVehicleMismatchError(input.vehicleTypeId);
      }
      const option = quote.options.find((opt) => opt.vehicleTypeId === input.vehicleTypeId);
      if (!option) {
        throw new QuoteVehicleMismatchError(input.vehicleTypeId);
      }

      const lockedTotal = Number(option.totalFare);
      if (
        input.expectedFare !== undefined &&
        Math.abs(lockedTotal - input.expectedFare) > DESTINATION_FARE_TOLERANCE
      ) {
        throw new FareChangedError(lockedTotal, input.expectedFare);
      }

      const parsedCard = this.pricingService.parseSnapshotRateCard({
        rateCard: option.rateCardSnapshot,
      });
      rateCard = parsedCard ?? this.pricingService.rateCardFor(null);
      pricingRuleId = option.pricingRuleId ?? null;
      outstationRatePlanId =
        (option as { outstationRatePlanId?: string | null }).outstationRatePlanId ?? null;
      ruleVersion = option.ruleVersion ?? null;
      surgeMultiplier = Number(option.surgeMultiplier);
      surgeWindowId = option.surgeWindowId ?? null;

      // Re-validate promo eligibility if promo code is supplied on booking.
      const savedFareSnap = option.fareSnapshot as unknown as ItemizedFareResult & {
        promoDiscountAmount?: number;
        rentalCard?: RentalRateCard | null;
        outstationCard?: OutstationRateCard | null;
        quotedBillingDays?: number | null;
      };
      if (isRental) {
        rentalCard =
          this.pricingService.parseSnapshotRentalCard({
            rentalCard: savedFareSnap.rentalCard,
          }) ?? null;
      }
      if (isOutstation) {
        outstationCard =
          this.pricingService.parseSnapshotOutstationCard({
            outstationCard: savedFareSnap.outstationCard,
          }) ?? null;
        outstationRatePlanId ??= outstationCard?.planId ?? null;
        quotedBillingDays =
          savedFareSnap.quotedBillingDays ?? savedFareSnap.outstation?.billingDays ?? null;
      }
      const previousDiscount = Number(savedFareSnap.discountAmount ?? 0);
      if (input.promoCode?.trim()) {
        const resolved = await this.promotionService.validateAndResolve(input.promoCode.trim(), {
          userId: input.customerId,
          cityCode: city.code,
          vehicleTypeId: input.vehicleTypeId,
          subtotal: savedFareSnap.subtotal,
        });
        discountAmount = resolved.discountAmount;
      } else {
        discountAmount = previousDiscount;
      }
      const adjustedTotal =
        discountAmount !== previousDiscount
          ? Math.max(0, Math.round(lockedTotal + previousDiscount - discountAmount))
          : lockedTotal;

      fareQuote = {
        ...savedFareSnap,
        estimatedDistanceKm: Number(quote.estimatedDistanceKm),
        estimatedDurationMin: quote.estimatedDurationMin,
        surgeMultiplier,
        discountAmount,
        totalFare: adjustedTotal,
      };
      lockedQuoteId = quote.id;
    } else {
      if (quoteLockEnabled) {
        throw new QuoteRequiredError();
      }

      const surgeDetail = await this.surgeService.resolveSurgeDetail(
        input.pickupLat,
        input.pickupLng,
        input.vehicleTypeId,
        // FR-013. Peak hours are read in the pickup city, not on the server.
        // FR-015. The city scopes which service zones can carry a surge window.
        { timeZone: city.timezone, cityCode: city.code, maxMultiplier: city.maxSurgeMultiplier },
      );
      surgeMultiplier = surgeDetail.multiplier;
      surgeWindowId = surgeDetail.windowId;

      if (isRental && rentalPkg) {
        const cards = await this.pricingService.resolveRentalCardsForPoint({
          pkg: rentalPkg,
          vehicleTypeIds: [input.vehicleTypeId],
          cityCode: city.code,
          pickupLat: input.pickupLat,
          pickupLng: input.pickupLng,
        });
        const matchedRental = cards.get(input.vehicleTypeId);
        if (!matchedRental) {
          throw new RentalFareNotConfiguredError(input.vehicleTypeId, rentalPkg.id);
        }
        rentalCard = matchedRental;
        rateCard = this.pricingService.rateCardFor(null);
        pricingRuleId = null;
        ruleVersion = null;

        const baseFare = this.pricingService.calculateRentalFareQuote({
          rentalCard,
          surgeMultiplier,
        });

        if (input.promoCode?.trim()) {
          const resolved = await this.promotionService.validateAndResolve(input.promoCode.trim(), {
            userId: input.customerId,
            cityCode: city.code,
            vehicleTypeId: input.vehicleTypeId,
            subtotal: baseFare.subtotal,
          });
          discountAmount = resolved.discountAmount;
        }

        fareQuote =
          discountAmount > 0
            ? this.pricingService.calculateRentalFareQuote({
                rentalCard,
                surgeMultiplier,
                discountAmount,
              })
            : baseFare;
      } else if (isOutstation) {
        const cards = await this.pricingService.resolveOutstationCardsForPoint({
          vehicleTypeIds: [input.vehicleTypeId],
          cityCode: city.code,
          pickupLat: input.pickupLat,
          pickupLng: input.pickupLng,
          tripMode: outstationTripMode ?? 'ONE_WAY',
          destinationText: input.dropAddress,
        });
        const matchedOutstation = cards.get(input.vehicleTypeId);
        if (!matchedOutstation) {
          throw new OutstationNotConfiguredError(input.vehicleTypeId);
        }
        outstationCard = matchedOutstation;
        outstationRatePlanId = matchedOutstation.planId;
        rateCard = this.pricingService.rateCardFor(null);
        pricingRuleId = null;
        ruleVersion = null;

        const trip = await this.pricingService.estimateRoute(
          routePoints(input.pickupLat, input.pickupLng, stops, input.dropLat!, input.dropLng!),
        );
        if (trip.distanceKm < matchedOutstation.minTripDistanceKm) {
          throw new OutstationDistanceTooShortError(
            matchedOutstation.minTripDistanceKm,
            trip.distanceKm,
          );
        }

        const baseFare = this.pricingService.calculateOutstationFareQuote({
          oneWayDistanceKm: trip.distanceKm,
          oneWayDurationMin: trip.durationMin,
          outstationCard: matchedOutstation,
          tripMode: outstationTripMode ?? 'ONE_WAY',
          departureAt: outstationDepartureAt,
          returnAt: input.returnAt ?? null,
          surgeMultiplier,
        });

        if (input.promoCode?.trim()) {
          const resolved = await this.promotionService.validateAndResolve(input.promoCode.trim(), {
            userId: input.customerId,
            cityCode: city.code,
            vehicleTypeId: input.vehicleTypeId,
            subtotal: baseFare.subtotal,
          });
          discountAmount = resolved.discountAmount;
        }

        fareQuote =
          discountAmount > 0
            ? this.pricingService.calculateOutstationFareQuote({
                oneWayDistanceKm: trip.distanceKm,
                oneWayDurationMin: trip.durationMin,
                outstationCard: matchedOutstation,
                tripMode: outstationTripMode ?? 'ONE_WAY',
                departureAt: outstationDepartureAt,
                returnAt: input.returnAt ?? null,
                surgeMultiplier,
                discountAmount,
              })
            : baseFare;
        quotedBillingDays = fareQuote.outstation?.billingDays ?? null;
      } else {
        // FR-002. Resolved once, here, and both remembered and reused: the id goes
        // onto the request so completion bills on this exact rule, and the card
        // itself is handed to every fare pass below so a second lookup cannot land
        // on a different rule mid-booking.
        const resolvedCard = await this.pricingService.resolveRateCard(
          input.vehicleTypeId,
          city.code,
          {
            serviceType: resolvedServiceType,
            pickupLat: input.pickupLat,
            pickupLng: input.pickupLng,
          },
        );
        rateCard = resolvedCard.card;
        pricingRuleId = resolvedCard.ruleId;
        ruleVersion = resolvedCard.ruleVersion;

        // Estimated once and shared by both fare passes, so the promo pass cannot
        // land on a different route (and, with stops, sums every leg).
        const trip = await this.pricingService.estimateRoute(
          routePoints(input.pickupLat, input.pickupLng, stops, input.dropLat!, input.dropLng!),
        );

        const baseFare = await this.pricingService.calculateFareQuote({
          pickupLat: input.pickupLat,
          pickupLng: input.pickupLng,
          dropLat: input.dropLat!,
          dropLng: input.dropLng!,
          vehicleTypeId: input.vehicleTypeId,
          cityCode: city.code,
          serviceType: resolvedServiceType,
          surgeMultiplier,
          rateCard,
          trip,
        });

        if (input.promoCode?.trim()) {
          const resolved = await this.promotionService.validateAndResolve(input.promoCode.trim(), {
            userId: input.customerId,
            cityCode: city.code,
            vehicleTypeId: input.vehicleTypeId,
            subtotal: baseFare.subtotal,
          });
          discountAmount = resolved.discountAmount;
        }

        fareQuote =
          discountAmount > 0
            ? await this.pricingService.calculateFareQuote({
                pickupLat: input.pickupLat,
                pickupLng: input.pickupLng,
                vehicleTypeId: input.vehicleTypeId,
                cityCode: city.code,
                serviceType: resolvedServiceType,
                surgeMultiplier,
                discountAmount,
                rateCard,
                trip,
                dropLat: input.dropLat!,
                dropLng: input.dropLng!,
              })
            : baseFare;
      }

      if (
        input.expectedFare !== undefined &&
        Math.abs(fareQuote.totalFare - input.expectedFare) > DESTINATION_FARE_TOLERANCE
      ) {
        throw new FareChangedError(fareQuote.totalFare, input.expectedFare);
      }
    }

    const pricingSnapshot: PricingSnapshot = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      cityCode: city.code,
      serviceType: resolvedServiceType,
      ...(outstationTripMode ? { tripMode: outstationTripMode } : {}),
      ...(scheduledFor ? { scheduledFor: scheduledFor.toISOString() } : {}),
      ...(input.returnAt ? { returnAt: input.returnAt.toISOString() } : {}),
      ...(quotedBillingDays != null ? { quotedBillingDays } : {}),
      pricingRuleId,
      ruleVersion,
      surgeMultiplier: fareQuote.surgeMultiplier,
      surgeWindowId,
      promoCode: input.promoCode?.trim() ? input.promoCode.trim().toUpperCase() : null,
      promoDiscountAmount: discountAmount,
      quotedFare: fareQuote.totalFare,
      rateCard,
      ...(rentalCard ? { rentalCard } : {}),
      ...(outstationCard ? { outstationCard } : {}),
    };

    try {
      return await this.txManager.execute(async (tx) => {
        if (lockedQuoteId && this.rideQuoteRepository) {
          const claimed = await this.rideQuoteRepository.consumeIfValid(
            lockedQuoteId,
            new Date(),
            tx,
          );
          if (!claimed) {
            const latest = await this.rideQuoteRepository.findByIdWithOptions(lockedQuoteId, tx);
            if (latest?.consumedAt) throw new QuoteAlreadyUsedError();
            throw new QuoteExpiredError(latest?.expiresAt);
          }
        }

        const createInput: CreateRideRequestInput = {
          customerId: input.customerId,
          vehicleTypeId: input.vehicleTypeId,
          pickupLat: new Decimal(input.pickupLat),
          pickupLng: new Decimal(input.pickupLng),
          estimatedDistanceKm: new Decimal(fareQuote.estimatedDistanceKm),
          estimatedDurationMin: fareQuote.estimatedDurationMin,
          quotedFare: new Decimal(fareQuote.totalFare),
          serviceType: resolvedServiceType,
          rentalPackageId: rentalPkg?.id ?? null,
          outstationRatePlanId,
          tripMode: outstationTripMode,
          returnAt: input.returnAt ?? null,
          boostAmount: new Decimal(
            input.boostAmount != null &&
              (FARE_BOOST_AMOUNTS as readonly number[]).includes(input.boostAmount)
              ? input.boostAmount
              : 0,
          ),
          surgeMultiplier: new Decimal(fareQuote.surgeMultiplier),
          surgeWindowId,
          pricingRuleId,
          quoteId: lockedQuoteId,
          pricingSnapshot: pricingSnapshot as unknown as Prisma.InputJsonValue,
          // A scheduled booking must not age out like an instant search does;
          // RequestExpiryJob only sweeps rows with an `expiresAt`.
          expiresAt: scheduledFor
            ? null
            : new Date(Date.now() + rideConfig.requestExpiryMinutes * 60 * 1000),
          scheduledFor,
          passengerName: input.passengerName ?? null,
          passengerPhone: input.passengerPhone ?? null,
          pickupNotes: input.pickupNotes?.trim() ? input.pickupNotes.trim() : null,
        };
        if (input.pickupAddress !== undefined) createInput.pickupAddress = input.pickupAddress;
        if (input.dropLat !== undefined) createInput.dropLat = new Decimal(input.dropLat);
        if (input.dropLng !== undefined) createInput.dropLng = new Decimal(input.dropLng);
        if (input.dropAddress !== undefined) createInput.dropAddress = input.dropAddress;
        if (input.paymentMethod !== undefined) createInput.paymentMethod = input.paymentMethod;
        if (input.promoCode?.trim()) createInput.promoCode = input.promoCode.trim().toUpperCase();
        if (this.mapProviderService) {
          const policy = await this.mapProviderService.resolvePolicy();
          createInput.mapProvider = policy.primaryProvider;
          createInput.mapConfigVersion = policy.configVersion;
        }
        const request = await this.requestRepo.create(createInput, tx);
        if (stops.length > 0) {
          await this.requestRepo.createStops(request.id, stops, tx);
        }
        this.rideMetrics.requestCreated({ requestId: request.id });
        // Scheduled: parked for drivers to pick up from the scheduled list.
        // No `ride.requested`, so nothing dispatches it now.
        if (scheduledFor) {
          const scheduled = await tx.scheduledRide.create({
            data: {
              requestId: request.id,
              customerId: input.customerId,
              scheduledFor,
              status: 'SCHEDULED',
            },
          });
          await this.eventPublisher.publish(
            rideEvent(RIDE_EVENT_CATALOG.SCHEDULED_CREATED, scheduled.id, {
              scheduledRideId: scheduled.id,
              requestId: request.id,
              customerId: input.customerId,
              scheduledFor: scheduledFor.toISOString(),
            }),
            tx,
          );
          return request;
        }
        await this.eventPublisher.publish(
          rideEvent(RIDE_EVENT_CATALOG.REQUESTED, input.customerId, {
            requestId: request.id,
            customerId: input.customerId,
            vehicleTypeId: input.vehicleTypeId,
            quotedFare: fareQuote.totalFare,
          }),
          tx,
        );
        return request;
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) {
        throw new ActiveRideExistsError('Customer already has an active ride request');
      }
      throw err;
    }
  }
  async getActiveRequest(customerId: string): Promise<RideRequest | null> {
    return this.requestRepo.findActiveDetailByCustomer(customerId);
  }

  async getRequestForCustomer(requestId: string, customerId: string): Promise<RideRequest> {
    const request = await this.requestRepo.findByIdWithClientInclude(requestId);
    if (!request) throw new RideNotFoundError(requestId);
    if (request.customerId !== customerId) {
      throw new RideCustomerMismatchError(requestId);
    }
    return request;
  }

  /// A request nobody has accepted yet has no `Ride` row, so `LifecycleService`'s
  /// cancel path (which acts on a `Ride`) can't reach it — this is the only
  /// cancel path for that window. Without it a customer's sole recourse was to
  /// wait out RequestExpiryJob's five-minute window.
  async cancelRequest(requestId: string, customerId: string): Promise<RideRequest> {
    return this.txManager.execute(async (tx) => {
      const request = await this.requestRepo.lockForUpdate(requestId, tx);
      if (!request) throw new RideNotFoundError(requestId);
      if (request.customerId !== customerId) {
        throw new RideCustomerMismatchError(requestId);
      }
      if (!CANCELLABLE_REQUEST_STATUSES.has(request.status)) {
        throw new RideRequestNotCancellableError(request.status);
      }
      const cancelled = await this.requestRepo.updateStatus(requestId, 'ABANDONED', tx);
      await this.dispatchRepo.cancelAllPendingForRequest(requestId, tx);

      let cancellationAssessment: {
        policyId: string | null;
        policyVersion: number | null;
        cancellationFee: number;
        feeStatus: string;
        withinGraceWindow: boolean;
      } | null = null;
      if (
        this.cancellationPolicyService &&
        (await this.cancellationPolicyService.isEnforcementEnabled())
      ) {
        const snap =
          request.pricingSnapshot && typeof request.pricingSnapshot === 'object'
            ? (request.pricingSnapshot as Partial<PricingSnapshot>)
            : null;
        const elapsedSec = Math.max(
          0,
          Math.floor((Date.now() - request.createdAt.getTime()) / 1000),
        );
        const evaluation = await this.cancellationPolicyService.resolve(
          {
            actor: 'CUSTOMER',
            scenario: 'BEFORE_ASSIGNMENT',
            cityCode:
              typeof snap?.cityCode === 'string' && snap.cityCode !== 'GLOBAL'
                ? snap.cityCode
                : null,
            vehicleTypeId: request.vehicleTypeId,
            elapsedSec,
            quotedFare: request.quotedFare != null ? Number(request.quotedFare) : 0,
            baseFare: typeof snap?.rateCard?.baseFare === 'number' ? snap.rateCard.baseFare : null,
            minimumFare:
              typeof snap?.rateCard?.minimumFare === 'number' ? snap.rateCard.minimumFare : null,
          },
          tx,
        );
        cancellationAssessment = {
          policyId: evaluation.matchedPolicy?.id ?? null,
          policyVersion: evaluation.matchedPolicy?.version ?? null,
          cancellationFee: evaluation.cancellationFee,
          feeStatus: evaluation.feeStatus,
          withinGraceWindow: evaluation.withinGraceWindow,
        };
      }

      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.REQUEST_ABANDONED, customerId, {
          requestId,
          ...(cancellationAssessment ? { cancellationAssessment } : {}),
        }),
        tx,
      );
      return cancelled;
    });
  }

  async getOfferStatsForRequest(requestId: string): Promise<{
    offersSent: number;
    offersRejected: number;
    driversNotified: number;
    driversRejected: number;
  }> {
    return this.dispatchRepo.countOfferStatsForRequest(requestId);
  }

  /// Adjust the offered fare while still searching. Re-shares the request with
  /// captains who previously saw it (passed, timed out, or still holding).
  /// Replaces (never accumulates) the rider's boost on a request that is still
  /// searching. Drivers see `quotedFare + boostAmount` on the offer.
  /// Also resets `expiresAt` so the search window restarts from the boost.
  async boostRequest(
    requestId: string,
    customerId: string,
    boostAmount: number,
  ): Promise<BoostResult> {
    return this.txManager.execute(async (tx) => {
      const request = await this.requestRepo.lockForUpdate(requestId, tx);
      if (!request) throw new RideNotFoundError(requestId);
      if (request.customerId !== customerId) {
        throw new RideCustomerMismatchError(requestId);
      }
      if (!BOOSTABLE_REQUEST_STATUSES.has(request.status)) {
        throw new RideRequestNotBoostableError(request.status);
      }
      const expiresAt = new Date(Date.now() + rideConfig.requestExpiryMinutes * 60 * 1000);
      const updated = await this.requestRepo.applyBoost(
        requestId,
        new Decimal(boostAmount),
        expiresAt,
        tx,
      );
      const quotedFare = updated.quotedFare != null ? Number(updated.quotedFare) : null;
      // Negative boosts are intentional (−10); never let the offered total go below 0.
      const totalOffered = quotedFare != null ? Math.max(0, quotedFare + boostAmount) : null;
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.REQUEST_BOOSTED, customerId, {
          requestId,
          customerId,
          boostAmount,
          totalOffered,
          expiresAt: expiresAt.toISOString(),
        }),
        tx,
      );
      return { requestId, quotedFare, boostAmount, totalOffered };
    });
  }
  /// Prices the trip as if it had always been going to the new drop: pickup,
  /// through any stops, to the new point, on the rule and surge it was booked
  /// on. Read-only; `confirmDestinationChange` re-runs it and applies it.
  async quoteDestinationChange(
    rideId: string,
    customerId: string,
    drop: DestinationInput,
  ): Promise<DestinationQuote> {
    const ride = await this.rideRepo.findById(rideId);
    if (!ride) throw new RideNotFoundError(rideId);
    this.assertDestinationChangeable(ride, customerId);
    return this.priceDestination(ride, drop);
  }
  /// `expectedFare`, when sent, must match the reprice to within a rupee so the
  /// rider is never moved onto a fare they were not shown.
  async confirmDestinationChange(
    rideId: string,
    customerId: string,
    drop: DestinationInput & { expectedFare?: number },
  ): Promise<DestinationQuote> {
    const ride = await this.rideRepo.findById(rideId);
    if (!ride) throw new RideNotFoundError(rideId);
    this.assertDestinationChangeable(ride, customerId);
    // Priced outside the transaction: it makes directions calls, and holding
    // the ride row lock across the network would stall the driver's own writes.
    const quote = await this.priceDestination(ride, drop);
    if (
      drop.expectedFare !== undefined &&
      Math.abs(quote.newFare - drop.expectedFare) > DESTINATION_FARE_TOLERANCE
    ) {
      throw new DestinationFareChangedError(drop.expectedFare, quote.newFare);
    }
    return this.txManager.execute(async (tx) => {
      const locked = await this.rideRepo.lockForUpdate(rideId, tx);
      if (!locked) throw new RideNotFoundError(rideId);
      this.assertDestinationChangeable(locked, customerId);
      await this.requestRepo.updateDestination(
        locked.requestId,
        {
          dropLat: drop.dropLat,
          dropLng: drop.dropLng,
          dropAddress: drop.dropAddress ?? null,
          estimatedDistanceKm: new Decimal(quote.estimatedDistanceKm),
          estimatedDurationMin: quote.estimatedDurationMin,
          quotedFare: new Decimal(quote.newFare),
        },
        tx,
      );
      await this.rideRepo.updateDrop(
        rideId,
        { dropLat: drop.dropLat, dropLng: drop.dropLng, dropAddress: drop.dropAddress ?? null },
        tx,
      );
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.DESTINATION_CHANGED, rideId, {
          rideId,
          customerId,
          driverId: locked.driverId,
          dropLat: drop.dropLat,
          dropLng: drop.dropLng,
          dropAddress: drop.dropAddress ?? null,
          previousFare: quote.previousFare,
          newFare: quote.newFare,
        }),
        tx,
      );
      return quote;
    });
  }
  private assertDestinationChangeable(ride: Ride, customerId: string): void {
    if (ride.customerId !== customerId) throw new RideCustomerMismatchError(ride.id);
    if (!(DESTINATION_CHANGE_STATUSES as readonly string[]).includes(ride.status)) {
      throw new DestinationChangeNotAllowedError(ride.status);
    }
  }
  private async priceDestination(ride: Ride, drop: DestinationInput): Promise<DestinationQuote> {
    const request = await this.requestRepo.findById(ride.requestId);
    if (!request) throw new RideNotFoundError(ride.requestId);
    const pickupLat = Number(request.pickupLat);
    const pickupLng = Number(request.pickupLng);
    const pickupContext = await this.geographicCoverageService.resolvePickupContext(
      pickupLat,
      pickupLng,
    );
    await this.geographicCoverageService.assertDropServiceable({
      lat: drop.dropLat,
      lng: drop.dropLng,
      cityCode: pickupContext.city.code,
    });
    const stops = (await this.requestRepo.findStops(request.id)).map((stop) => ({
      lat: Number(stop.lat),
      lng: Number(stop.lng),
    }));
    const trip = await this.pricingService.estimateRoute(
      routePoints(pickupLat, pickupLng, stops, drop.dropLat, drop.dropLng),
    );
    const destSurge = Number(request.surgeMultiplier ?? 1);
    let destDiscount = 0;
    if (request.promoCode) {
      const preview = await this.pricingService.calculateFinalFare({
        actualDistanceKm: trip.distanceKm,
        actualDurationMin: trip.durationMin,
        vehicleTypeId: ride.vehicleTypeId,
        pricingRuleId: request.pricingRuleId ?? null,
        surgeMultiplier: destSurge,
      });
      try {
        const resolved = await this.promotionService.validateAndResolve(request.promoCode, {
          userId: request.customerId,
          cityCode: pickupContext.city.code,
          vehicleTypeId: ride.vehicleTypeId,
          subtotal: preview.subtotal,
        });
        destDiscount = resolved.discountAmount;
      } catch (err) {
        if (!(
          err instanceof PromoCodeNotFoundError ||
          err instanceof PromoCodeInvalidError ||
          err instanceof PromoNotEligibleError ||
          err instanceof PromoLimitReachedError
        )) {
          throw err;
        }
      }
    }
    const fare = await this.pricingService.calculateFinalFare({
      actualDistanceKm: trip.distanceKm,
      actualDurationMin: trip.durationMin,
      vehicleTypeId: ride.vehicleTypeId,
      pricingRuleId: request.pricingRuleId ?? null,
      surgeMultiplier: destSurge,
      ...(destDiscount > 0 ? { discountAmount: destDiscount } : {}),
    });
    const previousFare = request.quotedFare != null ? Number(request.quotedFare) : null;
    return {
      rideId: ride.id,
      drop: {
        latitude: drop.dropLat,
        longitude: drop.dropLng,
        address: drop.dropAddress ?? null,
      },
      previousFare,
      newFare: fare.totalFare,
      fareDifference: previousFare != null ? fare.totalFare - previousFare : null,
      estimatedDistanceKm: trip.distanceKm,
      estimatedDurationMin: trip.durationMin,
      currency: 'INR',
      fareBreakdown: fare,
    };
  }
}
