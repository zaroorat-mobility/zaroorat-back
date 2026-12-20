import { Decimal } from '../../types/index.js';
import { TransactionManager } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { EventPublisher } from '@core/events';
import { recordAdminAction, type AuditActor } from '@modules/admin/audit/index.js';
import { RideRepository } from '../../repositories/ride.repository.js';
import { RideRequestRepository } from '../../repositories/ride-request.repository.js';
import { RideStatusEventRepository } from '../../repositories/ride-status-event.repository.js';
import { RideDispatchRepository } from '../../repositories/ride-dispatch.repository.js';
import { RidePinVerificationService } from '../pin/ride-pin-verification.service.js';
import { RidePinThrottle } from '../pin/ride-pin-throttle.service.js';
import { PricingService } from '@modules/pricing';
import type { GeoService } from '@modules/location';
import type { RideEtaService } from '@modules/location/services/ride-eta.service.js';
import type { RideLocationHistoryService } from '@modules/location/services/ride-location-history.service.js';
import type { DispatchService } from '../dispatch/dispatch.service.js';
import {
  PromotionService,
  PromoCodeInvalidError,
  PromoCodeNotFoundError,
  PromoLimitReachedError,
  PromoNotEligibleError,
} from '@modules/promotions';
import { CancellationService } from '../cancellation/cancellation.service.js';
import { RideFareRepository } from '../../repositories/ride-fare.repository.js';
import { DriverStatusRepository } from '@modules/drivers/repositories/driver-status.repository.js';
import { DriverRepository } from '@modules/drivers/repositories/driver.repository.js';
import { DriverLocationRepository } from '@modules/drivers/repositories/driver-location.repository.js';
import { VehicleRepository } from '@modules/vehicles/repositories/vehicle.repository.js';
import { VehicleEligibilityService } from '@modules/vehicles/services/vehicle-eligibility.service.js';
import { VehicleAssignmentRepository } from '@modules/vehicles/repositories/vehicle-assignment.repository.js';
import { cashConfirmationRequired, pricingConfig, rideConfig } from '@config';
import { haversineMeters } from '@modules/location/utils/coordinate.util.js';
import { logger } from '@shared/logger/index.js';
import {
  InvalidRideStateTransitionError,
  RideNotFoundError,
  RideRequestAlreadyMatchedError,
  RideDriverMismatchError,
  RideCustomerMismatchError,
  RideActorRequiredError,
  DriverNotAvailableError,
  VehicleMismatchError,
  ImplausibleTripDataError,
  RideOfferNotFoundError,
  RideOfferNotActionableError,
  SelfRideNotAllowedError,
  RidePinInvalidError,
  PaymentModelNotSelectedError,
  DriverSubscriptionRequiredError,
  InsufficientCommissionBalanceError,
  WalletRidesNotAcceptedError,
  DriverNotAtLocationError,
  DriverLocationNotTrustedError,
  DestinationVersionMismatchError,
} from '../../errors/ride.errors.js';
import { rideEvent, RIDE_EVENT_CATALOG } from '../../events/catalog.js';
import {
  resolveActiveNavigationTarget,
  resolveRideTravelMode,
  type ActiveDriverRideLike,
} from '@modules/drivers/services/location/location-pipeline.util.js';
import {
  readPickupVerificationMeta,
  resolveNormalizedWaitingPolicy,
  writePickupVerificationMeta,
  type RideInput,
  type RideRequestInput,
} from '../../presenters/ride-client.presenter.js';
import {
  JOB_NAMES,
  raceWithTimeout,
  ridesMaintenanceQueue,
} from '../../../../jobs/queues/index.js';
import {
  NEW_RIDE_PAYMENT_METHODS,
  type NewRidePaymentMethod,
  TRIP_DISTANCE_PLAUSIBILITY_MULTIPLIER,
  TRIP_DISTANCE_PLAUSIBILITY_BUFFER_KM,
  TRIP_DURATION_PLAUSIBILITY_MULTIPLIER,
  TRIP_DURATION_PLAUSIBILITY_BUFFER_MIN,
} from '../../constants/ride.constants.js';
import { RideMetrics } from '../../metrics/ride.metrics.js';
import { RedisService } from '@core/cache/RedisService.js';
import { RedisKeys } from '@core/cache/keys.js';
import { LedgerService } from '@modules/payments/services/ledger/ledger.service.js';
import { CommissionWalletService } from '@modules/payments/services/commission-wallet/commission-wallet.service.js';
import { paymentEvent, PAYMENT_EVENT_CATALOG } from '@modules/payments/events/catalog.js';
import { DriverSubscriptionRepository } from '@modules/subscriptions/repositories/driver-subscription.repository.js';
import { RideChatService } from '../chat/ride-chat.service.js';
import { ReceiptService } from '../receipt/receipt.service.js';
import { RideFinancialSettlementService } from '../settlement/ride-financial-settlement.service.js';
import { FeatureFlagService } from '@modules/admin/system-settings/platform/services/feature-flag.service.js';
import type { PlatformConfigResolver } from '@modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import { resolveArrivalAndNearbyPolicy } from '@modules/drivers/services/location/location-pipeline.util.js';
import { PRICING_FEATURE_FLAG_KEYS } from '@modules/admin/system-settings/platform/constants/pricing-feature-flags.constants.js';
import type { PricingSnapshot } from '@modules/pricing';
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { Ride, RideRequest, RideStatus } from '../../types';
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  ACCEPTED: [
    'DRIVER_ARRIVING',
    'DRIVER_ARRIVED',
    'CANCELLED_BY_CUSTOMER',
    'CANCELLED_BY_DRIVER',
    'CANCELLED_BY_SYSTEM',
  ],
  DRIVER_ARRIVING: [
    'DRIVER_ARRIVED',
    'CANCELLED_BY_CUSTOMER',
    'CANCELLED_BY_DRIVER',
    'CANCELLED_BY_SYSTEM',
  ],
  DRIVER_ARRIVED: [
    'IN_PROGRESS',
    'CANCELLED_BY_CUSTOMER',
    'CANCELLED_BY_DRIVER',
    'CANCELLED_BY_SYSTEM',
  ],
  IN_PROGRESS: ['DRIVER_AT_DROPOFF', 'COMPLETED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SYSTEM'],
  DRIVER_AT_DROPOFF: ['COMPLETED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SYSTEM'],
  COMPLETED: [],
  CANCELLED_BY_CUSTOMER: [],
  CANCELLED_BY_DRIVER: [],
  CANCELLED_BY_SYSTEM: [],
  NO_DRIVERS_FOUND: [],
};
function requireActor(actorId: string | undefined, cancelledBy: string): string {
  if (!actorId) {
    throw new RideActorRequiredError(cancelledBy);
  }
  return actorId;
}
export class LifecycleService {
  constructor(
    private readonly rideRepo: RideRepository,
    private readonly requestRepo: RideRequestRepository,
    private readonly statusEventRepo: RideStatusEventRepository,
    private readonly dispatchRepo: RideDispatchRepository,
    private readonly ridePinVerificationService: RidePinVerificationService,
    private readonly ridePinThrottle: RidePinThrottle,
    private readonly pricingService: PricingService,
    private readonly promotionService: PromotionService,
    private readonly fareRepo: RideFareRepository,
    private readonly cancellationService: CancellationService,
    private readonly ledgerService: LedgerService,
    private readonly driverStatusRepository: DriverStatusRepository,
    private readonly driverRepository: DriverRepository,
    private readonly driverLocationRepository: DriverLocationRepository,
    private readonly vehicleRepository: VehicleRepository,
    private readonly vehicleAssignmentRepository: VehicleAssignmentRepository,
    private readonly vehicleEligibilityService: VehicleEligibilityService,
    private readonly txManager: TransactionManager,
    private readonly eventPublisher: EventPublisher,
    private readonly rideMetrics: RideMetrics,
    private readonly redisService: RedisService,
    private readonly commissionWalletService: CommissionWalletService,
    private readonly driverSubscriptionRepository: DriverSubscriptionRepository,
    private readonly rideChatService: RideChatService,
    private readonly receiptService?: ReceiptService,
    private readonly featureFlagService?: FeatureFlagService,
    private readonly rideFinancialSettlementService?: RideFinancialSettlementService,
    private readonly geoService?: GeoService,
    private readonly rideEtaService?: RideEtaService,
    private readonly rideLocationHistoryService?: RideLocationHistoryService,
    private readonly platformConfigResolver?: PlatformConfigResolver,
    private readonly dispatchService?: DispatchService,
  ) {}

  /// Seeds the accepting driver's last live/DB coordinate into `ride_location_points` and pre-warms
  /// the `PICKUP` leg road route so the customer sees the vehicle on the road immediately at accept.
  private async resolveLatestDriverFixForTracking(driverId: string): Promise<{
    latitude: number;
    longitude: number;
    heading: number | null;
    speedKmh: number | null;
    accuracyMeters: number | null;
    recordedAt: Date;
  } | null> {
    const livePos = this.geoService
      ? await this.geoService.liveDriverPosition(driverId).catch(() => null)
      : null;
    const dbLoc = !livePos
      ? await this.driverLocationRepository?.getLocation?.(driverId).catch(() => null)
      : null;

    const lat = livePos ? livePos.latitude : dbLoc ? Number(dbLoc.latitude) : NaN;
    const lng = livePos ? livePos.longitude : dbLoc ? Number(dbLoc.longitude) : NaN;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
      return null;
    }

    return {
      latitude: lat,
      longitude: lng,
      heading: livePos
        ? (livePos.heading ?? livePos.bearing ?? null)
        : dbLoc?.heading != null
          ? Number(dbLoc.heading)
          : null,
      speedKmh: livePos
        ? (livePos.speedKmh ?? null)
        : dbLoc?.speedKmh != null
          ? Number(dbLoc.speedKmh)
          : null,
      accuracyMeters: livePos
        ? (livePos.accuracyMeters ?? null)
        : dbLoc?.accuracyMeters != null
          ? Number(dbLoc.accuracyMeters)
          : null,
      recordedAt: livePos?.updatedAt ?? dbLoc?.recordedAt ?? new Date(),
    };
  }

  private async seedInitialPickupTracking(
    ride: { id: string; driverId: string },
    pickup: { lat: unknown; lng: unknown },
  ): Promise<void> {
    const pLat = Number(pickup.lat);
    const pLng = Number(pickup.lng);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return;

    try {
      const fix = await this.resolveLatestDriverFixForTracking(ride.driverId);
      if (!fix) return;

      const enriched =
        typeof this.rideRepo.findById === 'function'
          ? await this.rideRepo.findById(ride.id).catch(() => null)
          : null;
      const travelMode = resolveRideTravelMode((enriched ?? ride) as ActiveDriverRideLike);
      const destinationVersion =
        this.rideEtaService && typeof this.rideEtaService.resolveDestinationVersion === 'function'
          ? await this.rideEtaService.resolveDestinationVersion(ride.id).catch(() => 1)
          : 1;

      await Promise.all([
        this.rideLocationHistoryService
          ?.recordPoint({
            rideId: ride.id,
            driverId: ride.driverId,
            latitude: fix.latitude,
            longitude: fix.longitude,
            heading: fix.heading,
            speedKmh: fix.speedKmh,
            accuracyMeters: fix.accuracyMeters,
            fixId: `accept-${ride.id}`,
            sequence: 0,
            recordedAt: fix.recordedAt,
          })
          .catch(() => false),
        this.rideEtaService
          ?.refreshEta({
            rideId: ride.id,
            driverId: ride.driverId,
            driverPosition: { latitude: fix.latitude, longitude: fix.longitude },
            destination: { latitude: pLat, longitude: pLng },
            destinationType: 'PICKUP',
            destinationVersion,
            travelMode,
          })
          .catch(() => null),
      ]);
    } catch (err) {
      logger.warn({ err, rideId: ride.id }, '[rides] failed to seed initial pickup tracking');
    }
  }

  private async seedInitialDropTracking(ride: { id: string; driverId: string }): Promise<void> {
    if (!this.rideEtaService || typeof this.rideEtaService.refreshEta !== 'function') return;
    try {
      const fix = await this.resolveLatestDriverFixForTracking(ride.driverId);
      if (!fix) return;

      const enriched =
        typeof this.rideRepo.findById === 'function'
          ? await this.rideRepo.findById(ride.id).catch(() => null)
          : null;
      const candidate = (enriched ?? ride) as ActiveDriverRideLike;
      const navTarget = resolveActiveNavigationTarget({ ...candidate, status: 'IN_PROGRESS' });
      if (!navTarget || navTarget.legType !== 'DROP') return;

      const destinationVersion =
        typeof this.rideEtaService.resolveDestinationVersion === 'function'
          ? await this.rideEtaService.resolveDestinationVersion(ride.id).catch(() => 1)
          : 1;
      const travelMode = resolveRideTravelMode(candidate);

      await this.rideEtaService
        .refreshEta({
          rideId: ride.id,
          driverId: ride.driverId,
          driverPosition: { latitude: fix.latitude, longitude: fix.longitude },
          destination: navTarget.destination,
          ...(navTarget.waypoints.length > 0 ? { waypoints: navTarget.waypoints } : {}),
          destinationType: 'DROP',
          destinationVersion,
          travelMode,
        })
        .catch(() => null);
    } catch (err) {
      logger.warn({ err, rideId: ride.id }, '[rides] failed to seed initial dropoff tracking');
    }
  }
  validateTransition(fromState: string, toState: string): void {
    const allowed = ALLOWED_TRANSITIONS[fromState] ?? [];
    if (!allowed.includes(toState)) {
      throw new InvalidRideStateTransitionError(fromState, toState);
    }
  }

  /// Ensures the driver's latest GPS fix is within `requiredMeters` of the target
  /// and separately meets precision (`maxAccuracyMeters`) and age (`maxFixAgeMs`).
  private async assertDriverNear(
    driverId: string,
    target: 'pickup' | 'drop',
    lat: number | null | undefined,
    lng: number | null | undefined,
    requiredMeters: number,
    maxAccuracyMeters: number = rideConfig.arrivalMaxAccuracyMeters,
    maxFixAgeMs: number = rideConfig.manualArrivalFixMaxAgeMs,
  ): Promise<{ distanceMeters: number; accuracyMeters: number | null; recordedAt: Date } | null> {
    if (
      lat == null ||
      lng == null ||
      !Number.isFinite(Number(lat)) ||
      !Number.isFinite(Number(lng))
    ) {
      // No coordinates on the request — cannot enforce; allow through.
      return null;
    }
    const [dbLocation, livePos] = await Promise.all([
      this.driverLocationRepository.getLocation(driverId),
      this.geoService && typeof this.geoService.liveDriverPosition === 'function'
        ? this.geoService.liveDriverPosition(driverId).catch(() => null)
        : Promise.resolve(null),
    ]);
    const useLivePos =
      livePos != null &&
      Number.isFinite(livePos.latitude) &&
      Number.isFinite(livePos.longitude) &&
      (!dbLocation ||
        dbLocation.recordedAt == null ||
        livePos.updatedAt.getTime() > dbLocation.recordedAt.getTime());
    const chosenLat = useLivePos
      ? livePos.latitude
      : dbLocation?.latitude != null
        ? Number(dbLocation.latitude)
        : null;
    const chosenLng = useLivePos
      ? livePos.longitude
      : dbLocation?.longitude != null
        ? Number(dbLocation.longitude)
        : null;
    const chosenRecordedAt = useLivePos ? livePos.updatedAt : dbLocation?.recordedAt;
    if (chosenLat == null || chosenLng == null || !chosenRecordedAt) {
      throw new DriverNotAtLocationError(target, requiredMeters + 1, requiredMeters);
    }
    // A fix near the target says nothing about now if it is old, or if its own
    // uncertainty exceeds the configured precision ceiling.
    const ageMs = Date.now() - chosenRecordedAt.getTime();
    if (ageMs > maxFixAgeMs) {
      throw new DriverLocationNotTrustedError(target, 'stale', {
        ageSeconds: Math.round(ageMs / 1000),
        requiredMeters,
      });
    }
    if (!useLivePos && (dbLocation as { isMockLocation?: boolean }).isMockLocation === true) {
      throw new DriverLocationNotTrustedError(target, 'mock', {
        requiredMeters,
      });
    }
    const rawAccuracy = useLivePos ? livePos.accuracyMeters : dbLocation?.accuracyMeters;
    const accuracyMeters = rawAccuracy != null ? Number(rawAccuracy) : null;
    if (accuracyMeters != null && accuracyMeters > maxAccuracyMeters) {
      throw new DriverLocationNotTrustedError(target, 'imprecise', {
        accuracyMeters,
        requiredMeters: maxAccuracyMeters,
      });
    }
    const distanceMeters = haversineMeters(chosenLat, chosenLng, Number(lat), Number(lng));
    if (distanceMeters > requiredMeters) {
      throw new DriverNotAtLocationError(target, distanceMeters, requiredMeters);
    }
    return { distanceMeters, accuracyMeters, recordedAt: chosenRecordedAt };
  }
  private async assertDriverNearDropOrRoundTrip(
    driverId: string,
    request: RideRequest | null,
  ): Promise<void> {
    const policy = await resolveArrivalAndNearbyPolicy(this.platformConfigResolver);
    const dropLat = request?.dropLat != null ? Number(request.dropLat) : null;
    const dropLng = request?.dropLng != null ? Number(request.dropLng) : null;
    try {
      await this.assertDriverNear(
        driverId,
        'drop',
        dropLat,
        dropLng,
        policy.dropGeofenceMeters,
        policy.arrivalMaxAccuracyMeters,
        policy.manualArrivalFixMaxAgeMs,
      );
    } catch (dropErr) {
      if (
        request?.serviceType === 'OUTSTATION' &&
        request?.tripMode === 'ROUND_TRIP' &&
        request.pickupLat != null &&
        request.pickupLng != null
      ) {
        try {
          await this.assertDriverNear(
            driverId,
            'drop',
            Number(request.pickupLat),
            Number(request.pickupLng),
            policy.dropGeofenceMeters,
            policy.arrivalMaxAccuracyMeters,
            policy.manualArrivalFixMaxAgeMs,
          );
          return;
        } catch {
          throw dropErr;
        }
      }
      throw dropErr;
    }
  }

  private async lockAndValidate(
    rideId: string,
    actor:
      | {
          kind: 'driver';
          driverId: string;
        }
      | {
          kind: 'customer';
          userId: string;
        }
      | {
          kind: 'system';
        },
    toStatus: RideStatus,
    tx: TransactionClient,
  ): Promise<Ride> {
    const ride = await this.rideRepo.lockForUpdate(rideId, tx);
    if (!ride) throw new RideNotFoundError(rideId);
    if (actor.kind === 'driver' && ride.driverId !== actor.driverId) {
      throw new RideDriverMismatchError(rideId);
    }
    if (actor.kind === 'customer' && ride.customerId !== actor.userId) {
      throw new RideCustomerMismatchError(rideId);
    }
    this.validateTransition(ride.status, toStatus);
    return ride;
  }
  /// The one place a client-supplied `vehicleId` is checked against anything
  /// at all beyond "does this row exist" (the DB foreign key). Before the
  /// vehicles module existed there was nothing to check it against — a driver
  /// could accept with any vehicle id in the table, owned by anyone, of any
  /// category.
  ///
  /// Ownership and category matching stay here because they are ride-request
  /// facts. Everything about whether the vehicle is fit to operate at all —
  /// active, verified, papers in order — is delegated to
  /// `VehicleEligibilityService`, the same implementation the go-online gate
  /// uses, so the two paths cannot drift apart.
  private async assertVehicleEligible(
    vehicleId: string,
    driverId: string,
    requestedVehicleTypeId: string,
    tx: TransactionClient,
  ): Promise<void> {
    const vehicle = await this.vehicleRepository.findById(vehicleId, tx);
    if (!vehicle) {
      throw new VehicleMismatchError('Vehicle does not exist or is not active');
    }
    if (vehicle.currentDriverId !== driverId) {
      throw new VehicleMismatchError('This vehicle is not currently assigned to you');
    }
    // `currentDriverId` is a denormalised pointer; the assignment ledger is the
    // record of account. An assignment released without the pointer being
    // cleared would otherwise still pass the check above.
    const assignment = await this.vehicleAssignmentRepository.findActiveForDriver(driverId, tx);
    if (!assignment || assignment.vehicleId !== vehicleId) {
      throw new VehicleMismatchError('This vehicle is not currently assigned to you');
    }
    if (vehicle.vehicleTypeId !== requestedVehicleTypeId) {
      throw new VehicleMismatchError("This vehicle's category does not match the ride request");
    }
    this.vehicleEligibilityService.assertEligibility(
      await this.vehicleEligibilityService.checkVehicle(vehicle, tx),
    );
  }
  /// Accepting a request used to consult the request row and nothing else: the
  /// dispatch offer was written, notified on, timed out and resolved, but never
  /// actually *checked*. Any online driver could accept any request they had
  /// never been offered, and a driver whose offer had timed out, been rejected,
  /// or been cancelled because somebody else won could still accept it — the
  /// request's own status was the only thing standing in the way.
  ///
  /// The row is locked, not merely read, so this serialises against the timeout
  /// job and against the driver's own reject.
  private async assertOfferActionable(
    requestId: string,
    driverId: string,
    tx: TransactionClient,
  ): Promise<void> {
    const offer = await this.dispatchRepo.lockActionableOffer(requestId, driverId, tx);
    if (!offer) throw new RideOfferNotFoundError(requestId);
    if (offer.response !== 'PENDING') {
      throw new RideOfferNotActionableError(offer.response);
    }
    if (offer.expiresAt && offer.expiresAt <= new Date()) {
      // Expired but not yet swept by DispatchTimeoutJob. The window is what
      // decides, not whether a cron has caught up with it.
      throw new RideOfferNotActionableError(offer.response, true);
    }
  }
  /// Not a GPS cross-check — no trip location trail is persisted anywhere in
  /// this codebase. `DriverLocation` holds only a driver's current position,
  /// overwritten on every update, and `driver_location_history` does not exist:
  /// no migration creates it and `to_regclass` returns null, so the schema
  /// comment naming it describes a table that was never built. The one real
  /// reference point that does exist is the quote this ride was requested
  /// against — a driver submitting actuals wildly beyond it is rejected rather
  /// than trusted.
  ///
  /// Duration no longer relies on this bound at all: it is measured from the
  /// server's own clocks (see `measuredDurationMin`). Distance still does.
  private assertPlausibleTripData(
    request: RideRequest | null,
    actualDistanceKm: number,
    actualDurationMin: number,
    rideId: string,
    billedDistanceKm: number,
    billedDurationMin: number,
  ): void {
    // `!= null`, not truthiness. `estimatedDistanceKm` is a nullable
    // `Decimal(8,2)`: a Prisma Decimal is an object and therefore always truthy,
    // so the old test happened to work — but the moment that column is read as a
    // plain number, a legitimate estimate of 0 would be falsy and silently
    // disable the only bound on a driver-declared distance. A guard that can be
    // switched off by a valid value is not a guard.
    const estimatedDistanceKm =
      request?.estimatedDistanceKm != null ? Number(request.estimatedDistanceKm) : null;
    const estimatedDurationMin = request?.estimatedDurationMin ?? null;
    if (estimatedDistanceKm == null || estimatedDurationMin == null) {
      // Not fatal: the driver has finished driving and a completion must not be
      // refused over missing reference data (FR-014). But distance is still
      // whatever the driver's client declared (C-3b), and this bound is the only
      // thing standing over it — so a ride billed without it should be visible
      // rather than silently unguarded.
      logger.warn(
        {
          rideId,
          requestId: request?.id ?? null,
          hasDistanceEstimate: estimatedDistanceKm != null,
          hasDurationEstimate: estimatedDurationMin != null,
        },
        '[rides] completing a ride with no quoted estimate to check the reported trip against',
      );
    }
    // Measured against what the server itself believes the trip was, not
    // against the quote alone. Both billed figures are server-derived — the
    // distance from the trip meter (C-3b), the duration from the server's own
    // clocks (C-3a) — and either can legitimately exceed the quote when a
    // driver is sent the long way round. Bounding a driver's report by the
    // quote alone refused those completions, and refused them for a number
    // that no longer decides anybody's fare: the driver had finished driving
    // and could not close the ride.
    //
    // Still bounded, and still refuses a claim the server has no support for
    // at all. The reference is only ever raised by the server's own
    // measurement, never by anything the client sent.
    if (estimatedDistanceKm != null) {
      const referenceKm = Math.max(estimatedDistanceKm, billedDistanceKm);
      const maxPlausibleKm =
        referenceKm * TRIP_DISTANCE_PLAUSIBILITY_MULTIPLIER + TRIP_DISTANCE_PLAUSIBILITY_BUFFER_KM;
      if (actualDistanceKm > maxPlausibleKm) {
        throw new ImplausibleTripDataError(
          `Reported distance (${actualDistanceKm}km) is far beyond the trip the server measured (${referenceKm}km)`,
        );
      }
    }
    if (estimatedDurationMin != null) {
      const referenceMin = Math.max(estimatedDurationMin, billedDurationMin);
      const maxPlausibleMin =
        referenceMin * TRIP_DURATION_PLAUSIBILITY_MULTIPLIER +
        TRIP_DURATION_PLAUSIBILITY_BUFFER_MIN;
      if (actualDurationMin > maxPlausibleMin) {
        throw new ImplausibleTripDataError(
          `Reported duration (${actualDurationMin}min) is far beyond the trip the server measured (${referenceMin}min)`,
        );
      }
    }
  }
  /// Trip duration, measured rather than declared.
  ///
  /// `startedAt` is stamped by `startRide` and `completedAt` by `completeRide`,
  /// both from the server's clock, so elapsed time is a fact the platform
  /// already owns — it never had to ask the driver's phone for it. It did ask:
  /// `actualDurationMin` came off the request body and went straight into the
  /// fare, so a client reporting four times the real duration was paid for four
  /// times the real duration, bounded only by `assertPlausibleTripData`.
  ///
  /// The declared value is still accepted and still cross-checked against the
  /// quote. It simply no longer decides what anybody is billed.
  private measuredDurationMin(ride: Ride, completedAt: Date, quotedMin: number | null): number {
    if (!ride.startedAt) {
      // Unreachable while IN_PROGRESS is only entered through `startRide`,
      // which stamps `startedAt` inside the same conditional claim that sets
      // the status. Falling back to the quote rather than to the client's
      // figure keeps the billed number server-derived even if that invariant is
      // ever broken.
      logger.warn(
        { rideId: ride.id },
        '[rides] completed ride had no startedAt; billing the quoted duration',
      );
      return quotedMin ?? 0;
    }
    const elapsedMs = completedAt.getTime() - ride.startedAt.getTime();
    return Math.max(0, Math.round(elapsedMs / 60_000));
  }
  /// Minutes the driver waited at the pickup, measured like the trip itself:
  /// from `arrivedAt` (stamped by `markDriverArrived`) to `startedAt`, both on
  /// the server's clock. `completeRide` bills `waitTimeMin` against the rule's
  /// free minutes and per-minute rate, and nothing ever wrote it, so waiting was
  /// always billed as zero. Whole minutes only: a part minute is not charged.
  private measuredWaitingMin(ride: Ride, startedAt: Date): number {
    if (!ride.arrivedAt) return 0;
    return Math.max(0, Math.floor((startedAt.getTime() - ride.arrivedAt.getTime()) / 60_000));
  }

  /// Returns the ride and nothing else — no `plaintextOtp`, and that is the
  /// entire point of the signature.
  ///
  /// It used to return one, and `RideStateController.accept` sent the whole
  /// object — so `POST /rides/accept` handed the driver the code the passenger
  /// was supposed to read out to them. The control existed to prove a rider was
  /// present and consenting, and the response to the driver's own request voided
  /// it: a driver could start, complete and bill a ride with nobody in the car.
  /// Two integration tests depended on the leak.
  ///
  /// The credential is now the rider's standing Ride PIN, which the server never
  /// holds in plaintext and so cannot leak. Acceptance mints no credential at
  /// all and sends no SMS: the rider already knows their PIN, so there is
  /// nothing to deliver and nothing to fail to deliver.
  async acceptRideRequest(data: {
    requestId: string;
    driverId: string;
    vehicleId: string;
  }): Promise<{ ride: Ride }> {
    const result = await this.txManager.execute(async (tx) => {
      const request = await this.requestRepo.lockForUpdate(data.requestId, tx);
      if (!request) throw new RideNotFoundError(data.requestId);
      const existingDriverRide = await this.rideRepo.findActiveByDriver(data.driverId, tx);
      if (existingDriverRide) {
        if (existingDriverRide.requestId === data.requestId) {
          return {
            ride: existingDriverRide as unknown as Ride,
            pickup: null,
            alreadyAccepted: true,
            requeuedRequestIds: [] as string[],
          };
        }
        throw new DriverNotAvailableError('Driver already has an active ride in progress');
      }
      await this.assertOfferActionable(data.requestId, data.driverId, tx);
      // A driver must not accept a request they booked themselves. Nothing
      // upstream stops it: `ensureDefaultRole` grants the `customer` role to
      // every phone login, drivers included, so no role gate on the booking
      // route can tell the two apart — and dispatch ranks an online driver's own
      // record as the nearest candidate to their own pickup point, so the offer
      // arrives unprompted. The result is a ride, a fare, a driver earning and a
      // commission entry for a journey nobody took. Checked here rather than in
      // matching because this is where a ride is actually created: every path
      // that mints one — first offer, timeout redispatch, rejection redispatch —
      // comes through this transaction.
      const acceptingDriver = await this.driverRepository.findById(data.driverId, tx);
      if (!acceptingDriver) throw new DriverNotAvailableError('Driver record not found');
      if (acceptingDriver.userId === request.customerId) throw new SelfRideNotAllowedError();
      // A driver who went offline after the offer landed is no longer a driver
      // dispatch would have picked; re-checked here because an offer's window
      // outlives the decision that created it.
      const status = await this.driverStatusRepository.getStatus(data.driverId, tx);
      if (status?.status !== 'ONLINE') {
        throw new DriverNotAvailableError('You must be online to accept a ride');
      }
      await this.assertVehicleEligible(data.vehicleId, data.driverId, request.vehicleTypeId, tx);
      // D1. The ride row is minted here, so this is the last boundary a new
      // WALLET ride could slip through — a request booked before the rule took
      // effect still carries its method. Refused rather than silently re-billed
      // as cash: the rider agreed to a method this platform no longer collects.
      // Existing WALLET rides are untouched; only creating another is refused.
      if (
        request.paymentMethod != null &&
        !(NEW_RIDE_PAYMENT_METHODS as readonly string[]).includes(request.paymentMethod)
      ) {
        throw new WalletRidesNotAcceptedError();
      }
      // 004-driver-subscription-wallet. spec.md FR-000/FR-004/FR-015–FR-017a,
      // decisions.md BD-7 — a driver's payment model gates whether this
      // request can be accepted at all, decided exactly once, right here.
      // COMMISSION: the ride's commission is determined now, from the same
      // quote-time inputs the request was priced on, and stored on the ride;
      // it is never recalculated (BD-7) and nothing is deducted or reserved
      // yet (FR-017a). SUBSCRIPTION: only an active, unexpired subscription is
      // checked — the wallet is never consulted for a subscription driver.
      let driverPaymentModel: 'SUBSCRIPTION' | 'COMMISSION';
      let driverSubscriptionId: string | null = null;
      let commissionAmount: Decimal | null = null;
      let commissionSnapshot: unknown | null = null;
      let passengerGstSnapshot: unknown | null = null;
      let gstRecoverySnapshot: unknown | null = null;
      let acceptPlan: Awaited<
        ReturnType<RideFinancialSettlementService['prepareAcceptFinancials']>
      > | null = null;

      if (this.rideFinancialSettlementService) {
        acceptPlan = await this.rideFinancialSettlementService.prepareAcceptFinancials(
          {
            driverId: data.driverId,
            driverPaymentModel: acceptingDriver.paymentModel,
            request,
            legacyCommissionEstimator: () =>
              this.pricingService.estimatedCommission({
                estimatedDistanceKm: request.estimatedDistanceKm,
                estimatedDurationMin: request.estimatedDurationMin,
                vehicleTypeId: request.vehicleTypeId,
                pricingRuleId: request.pricingRuleId ?? null,
                serviceType: request.serviceType,
                rentalPackageId: request.rentalPackageId ?? null,
                outstationRatePlanId: request.outstationRatePlanId ?? null,
                tripMode: request.tripMode ?? null,
                scheduledFor: request.scheduledFor ?? null,
                returnAt: request.returnAt ?? null,
                pricingSnapshot: request.pricingSnapshot,
              }),
          },
          tx,
        );
        driverPaymentModel = acceptPlan.driverPaymentModel;
        driverSubscriptionId = acceptPlan.driverSubscriptionId;
        commissionAmount = acceptPlan.commissionAmount;
        commissionSnapshot = acceptPlan.commissionSnapshot;
        passengerGstSnapshot = acceptPlan.passengerGstSnapshot;
        gstRecoverySnapshot = acceptPlan.gstRecoverySnapshot;
      } else {
        if (!acceptingDriver.paymentModel) {
          throw new PaymentModelNotSelectedError();
        }
        driverPaymentModel = acceptingDriver.paymentModel as 'SUBSCRIPTION' | 'COMMISSION';
        if (driverPaymentModel === 'SUBSCRIPTION') {
          const activeSubscription = await this.driverSubscriptionRepository.findActive(
            data.driverId,
            tx,
          );
          if (
            !activeSubscription ||
            !activeSubscription.expiryDate ||
            activeSubscription.expiryDate <= new Date()
          ) {
            throw new DriverSubscriptionRequiredError();
          }
          driverSubscriptionId = activeSubscription.id;
        } else {
          commissionAmount = new Decimal(
            await this.pricingService.estimatedCommission({
              estimatedDistanceKm: request.estimatedDistanceKm,
              estimatedDurationMin: request.estimatedDurationMin,
              vehicleTypeId: request.vehicleTypeId,
              pricingRuleId: request.pricingRuleId ?? null,
              serviceType: request.serviceType,
              rentalPackageId: request.rentalPackageId ?? null,
              outstationRatePlanId: request.outstationRatePlanId ?? null,
              tripMode: request.tripMode ?? null,
              scheduledFor: request.scheduledFor ?? null,
              returnAt: request.returnAt ?? null,
              pricingSnapshot: request.pricingSnapshot,
            }),
          );
          if (
            !(await this.commissionWalletService.hasSufficientBalance(
              data.driverId,
              commissionAmount,
            ))
          ) {
            throw new InsufficientCommissionBalanceError();
          }
        }
      }
      if (!(await this.requestRepo.claimForMatch(data.requestId, tx))) {
        throw new RideRequestAlreadyMatchedError(data.requestId);
      }
      const ride = await this.rideRepo.create(
        {
          requestId: request.id,
          customerId: request.customerId,
          driverId: data.driverId,
          vehicleId: data.vehicleId,
          vehicleTypeId: request.vehicleTypeId,
          paymentMethod: (request.paymentMethod as NewRidePaymentMethod | null) ?? 'CASH',
          pickupLat: request.pickupLat,
          pickupLng: request.pickupLng,
          pickupAddress: request.pickupAddress,
          dropLat: request.dropLat,
          dropLng: request.dropLng,
          dropAddress: request.dropAddress,
          isScheduled: request.scheduledFor != null,
          serviceType: request.serviceType ?? 'INSTANT',
          rentalPackageId: request.rentalPackageId ?? null,
          outstationRatePlanId: request.outstationRatePlanId ?? null,
          tripMode: request.tripMode ?? null,
          returnAt: request.returnAt ?? null,
          mapProvider: request.mapProvider,
          mapConfigVersion: request.mapConfigVersion,
          driverPaymentModel,
          driverSubscriptionId,
          commissionAmount,
          commissionSnapshot,
          passengerGstSnapshot,
          gstRecoverySnapshot,
          passengerName: request.passengerName,
          passengerPhone: request.passengerPhone,
          pickupNotes: request.pickupNotes,
        },
        tx,
      );
      if (this.rideFinancialSettlementService && acceptPlan) {
        await this.rideFinancialSettlementService.lockAcceptReservation(
          ride.id,
          data.driverId,
          acceptPlan,
          tx,
        );
      }
      const requestStops = await this.requestRepo.findStops(request.id, tx);
      if (requestStops.length > 0) {
        await this.rideRepo.createIntermediateStops(
          ride.id,
          requestStops.map((stop) => ({
            lat: Number(stop.lat),
            lng: Number(stop.lng),
            address: stop.address,
            sequence: stop.sequence,
          })),
          tx,
        );
      }
      if (request.dropLat != null && request.dropLng != null) {
        try {
          const points = [
            { lat: Number(request.pickupLat), lng: Number(request.pickupLng) },
            ...requestStops.map((s) => ({ lat: Number(s.lat), lng: Number(s.lng) })),
            { lat: Number(request.dropLat), lng: Number(request.dropLng) },
          ];
          const route = await this.pricingService.estimateRoute(points);
          if (route.encodedPolyline || route.distanceKm) {
            await tx.rideRoutePlan.create({
              data: {
                rideId: ride.id,
                encodedPolyline: route.encodedPolyline ?? null,
                plannedDistanceKm: new Decimal(route.distanceKm),
                plannedDurationMin: route.durationMin,
              },
            });
          }
        } catch (_err) {
          // If route plan creation fails, continue without blocking acceptance
        }
      }
      const losingOffers =
        typeof this.dispatchRepo.findPendingOffersForRequest === 'function'
          ? await this.dispatchRepo.findPendingOffersForRequest(request.id, data.driverId, tx)
          : [];
      await this.dispatchRepo.resolveOffers(request.id, data.driverId, tx);
      for (const losing of losingOffers) {
        await this.eventPublisher.publish(
          rideEvent(RIDE_EVENT_CATALOG.DISPATCH_CANCELLED, losing.driverId, {
            dispatchId: losing.id,
            requestId: request.id,
            driverId: losing.driverId,
            reason: 'MATCHED_OTHER',
          }),
          tx,
        );
      }
      const otherCancelledOffers =
        typeof this.dispatchRepo.cancelPendingOffersForDriver === 'function'
          ? await this.dispatchRepo.cancelPendingOffersForDriver(data.driverId, request.id, tx)
          : [];
      for (const other of otherCancelledOffers) {
        await this.eventPublisher.publish(
          rideEvent(RIDE_EVENT_CATALOG.DISPATCH_CANCELLED, data.driverId, {
            dispatchId: other.id,
            requestId: other.requestId,
            driverId: data.driverId,
            reason: 'DRIVER_ACCEPTED_OTHER_RIDE',
          }),
          tx,
        );
      }
      const requeuedRequestIds = Array.from(
        new Set(otherCancelledOffers.map((other) => other.requestId)),
      );
      await this.driverStatusRepository.updateStatus(data.driverId, 'ON_TRIP', {}, tx);
      await this.statusEventRepo.record(
        {
          rideId: ride.id,
          fromStatus: null,
          toStatus: 'ACCEPTED',
          actorType: 'DRIVER',
          actorId: data.driverId,
        },
        tx,
      );
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.ACCEPTED, request.customerId, {
          rideId: ride.id,
          driverId: data.driverId,
        }),
        tx,
      );
      await this.rideChatService.ensureConversationForRide(
        ride.id,
        request.customerId,
        acceptingDriver.userId,
        tx,
      );
      return {
        ride,
        pickup: { lat: request.pickupLat, lng: request.pickupLng },
        alreadyAccepted: false,
        requeuedRequestIds,
      };
    });
    if (!result.alreadyAccepted && result.pickup) {
      await this.seedInitialPickupTracking(result.ride, result.pickup);
    }
    if (!result.alreadyAccepted && this.dispatchService && result.requeuedRequestIds.length > 0) {
      await Promise.allSettled(
        result.requeuedRequestIds.map((reqId) => this.dispatchService!.dispatchNextBatch(reqId)),
      );
    }
    return { ride: result.ride };
  }
  /// `DRIVER_ARRIVING` was in the `RideStatus` enum and in the transition table
  /// from the start, but nothing could ever reach it: a ride went straight from
  /// ACCEPTED to DRIVER_ARRIVED, so "driver is on the way" was a state the
  /// customer app had no way to be told about. This is the transition into it.
  async markDriverArriving(rideId: string, driverId: string): Promise<Ride> {
    return this.txManager.execute(async (tx) => {
      // Single row lock per tx: idempotent when already DRIVER_ARRIVING for this driver.
      const ride = await this.rideRepo.lockForUpdate(rideId, tx);
      if (!ride) throw new RideNotFoundError(rideId);
      if (ride.driverId !== driverId) throw new RideDriverMismatchError(rideId);
      if (ride.status === 'DRIVER_ARRIVING') return ride;
      this.validateTransition(ride.status, 'DRIVER_ARRIVING');
      if (!(await this.rideRepo.updateStatusIf(rideId, ride.status, 'DRIVER_ARRIVING', {}, tx))) {
        throw new InvalidRideStateTransitionError(ride.status, 'DRIVER_ARRIVING');
      }
      await this.statusEventRepo.record(
        {
          rideId,
          fromStatus: ride.status,
          toStatus: 'DRIVER_ARRIVING',
          actorType: 'DRIVER',
          actorId: driverId,
        },
        tx,
      );
      this.rideMetrics.driverArriving({ rideId });
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.DRIVER_ARRIVING, ride.customerId, { rideId, driverId }),
        tx,
      );
      return { ...ride, status: 'DRIVER_ARRIVING' as RideStatus };
    });
  }
  private async transitionToDriverArrived(
    rideId: string,
    driverId: string,
    opts?: {
      exception?: {
        reasonCode: string;
        note?: string | undefined;
      };
    },
  ): Promise<Ride> {
    const result = await this.txManager.execute<{
      arrived: Ride;
      idempotent: boolean;
      arrivalMeasurement: {
        distanceMeters: number;
        accuracyMeters: number | null;
        recordedAt: Date;
      } | null;
      waitingPolicyFromReq?: ReturnType<typeof resolveNormalizedWaitingPolicy>;
    }>(async (tx) => {
      // A retried arrival (lost response, double tap) after the first succeeded
      // answers with the arrived ride rather than a transition error, recording nothing twice.
      const current = await this.rideRepo.lockForUpdate(rideId, tx);
      if (current?.status === 'DRIVER_ARRIVED' && current.driverId === driverId) {
        return {
          arrived: current,
          idempotent: true,
          arrivalMeasurement: null,
          waitingPolicyFromReq: null,
        };
      }
      const ride = await this.lockAndValidate(
        rideId,
        { kind: 'driver', driverId },
        'DRIVER_ARRIVED',
        tx,
      );
      const policy = await resolveArrivalAndNearbyPolicy(this.platformConfigResolver);
      const request = await this.requestRepo.findById(ride.requestId, tx);
      const pickupLat = request?.pickupLat != null ? Number(request.pickupLat) : null;
      const pickupLng = request?.pickupLng != null ? Number(request.pickupLng) : null;
      let arrivalMeasurement: {
        distanceMeters: number;
        accuracyMeters: number | null;
        recordedAt: Date;
      } | null = null;
      if (opts?.exception) {
        await this.assertDriverNear(
          driverId,
          'pickup',
          pickupLat,
          pickupLng,
          Math.max(policy.pickupGeofenceMeters * 3, 350),
          Math.max(policy.arrivalMaxAccuracyMeters * 4, 150),
          policy.manualArrivalFixMaxAgeMs,
        );
      } else {
        arrivalMeasurement = await this.assertDriverNear(
          driverId,
          'pickup',
          pickupLat,
          pickupLng,
          policy.pickupGeofenceMeters,
          policy.arrivalMaxAccuracyMeters,
          policy.manualArrivalFixMaxAgeMs,
        );
      }
      const arrivedAt = new Date();
      if (
        !(await this.rideRepo.updateStatusIf(
          rideId,
          ride.status,
          'DRIVER_ARRIVED',
          { arrivedAt },
          tx,
        ))
      ) {
        throw new InvalidRideStateTransitionError(ride.status, 'DRIVER_ARRIVED');
      }
      const note = opts?.exception?.note?.trim();
      const eventReason = opts?.exception
        ? note
          ? `EXCEPTION:${opts.exception.reasonCode}:${note}`
          : `EXCEPTION:${opts.exception.reasonCode}`
        : undefined;
      await this.statusEventRepo.record(
        {
          rideId,
          fromStatus: ride.status,
          toStatus: 'DRIVER_ARRIVED',
          actorType: 'DRIVER',
          actorId: driverId,
          ...(eventReason ? { reason: eventReason } : {}),
        },
        tx,
      );
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.DRIVER_ARRIVED, ride.customerId, {
          rideId,
          driverId,
          ...(opts?.exception ? { arrivalExceptionReason: opts.exception.reasonCode } : {}),
        }),
        tx,
      );
      return {
        arrived: { ...ride, status: 'DRIVER_ARRIVED' as RideStatus, arrivedAt },
        idempotent: false,
        arrivalMeasurement,
        waitingPolicyFromReq: resolveNormalizedWaitingPolicy(
          request as unknown as RideRequestInput | null,
          { ...ride, arrivedAt } as unknown as RideInput,
        ),
      };
    });
    const { arrived, idempotent, arrivalMeasurement, waitingPolicyFromReq } = result;
    await this.invalidateEtaCache(rideId, 'DRIVER_ARRIVED');
    if (!idempotent) {
      await writePickupVerificationMeta(
        this.redisService,
        rideId,
        opts?.exception
          ? {
              arrivalMethod: 'EXCEPTION',
              arrivalLocationChecked: false,
              arrivalDistanceMeters: null,
              exceptionReasonCode: opts.exception.reasonCode,
              arrivalCheckedAt: arrived.arrivedAt?.toISOString() ?? new Date().toISOString(),
            }
          : {
              arrivalMethod: 'STANDARD_ARRIVAL',
              arrivalLocationChecked: arrivalMeasurement !== null,
              arrivalDistanceMeters:
                arrivalMeasurement != null ? Math.round(arrivalMeasurement.distanceMeters) : null,
              arrivalCheckedAt: arrived.arrivedAt?.toISOString() ?? new Date().toISOString(),
            },
      );
      void this.schedulePaidWaitingCheck(arrived, waitingPolicyFromReq);
    }
    return arrived;
  }

  /// Non-blocking BullMQ one-shot schedule at `arrivedAt + freeWaitingMin * 60_000`
  /// so the customer is notified immediately when paid waiting begins. Skips opening
  /// idle BullMQ connections in unit tests unless Redis is actively ready; minute-level
  /// maintenance cron catches any missed arrivals as fallback.
  private async schedulePaidWaitingCheck(
    arrived: Ride,
    policyFromReq?: ReturnType<typeof resolveNormalizedWaitingPolicy> | null,
  ): Promise<void> {
    try {
      if (this.redisService?.provider?.client?.status !== 'ready' || !arrived.arrivedAt) {
        return;
      }
      let policy = policyFromReq ?? null;
      if (!policy && typeof this.rideRepo?.findById === 'function') {
        const fullRide = await this.rideRepo.findById(arrived.id);
        if (fullRide) {
          const rInput = fullRide as unknown as RideInput;
          policy = resolveNormalizedWaitingPolicy(rInput.request ?? null, rInput);
        }
      }
      if (!policy?.enabled || policy.perMinute <= 0) {
        return;
      }
      const fireAtMs = arrived.arrivedAt.getTime() + policy.freeMinutes * 60_000;
      const delay = Math.max(0, fireAtMs - Date.now());
      await raceWithTimeout(
        ridesMaintenanceQueue().add(
          JOB_NAMES.WAITING_PAID_NOTIFICATION,
          { rideId: arrived.id },
          {
            delay,
            jobId: `waiting-paid-${arrived.id}`,
            removeOnComplete: true,
            removeOnFail: { age: 3600 },
          },
        ),
        500,
      );
    } catch (err) {
      logger.warn(
        { err, rideId: arrived.id },
        '[rides] failed to schedule delayed paid-waiting notification check',
      );
    }
  }

  /// Non-blocking pickup zone check captured only after PIN verification commits `IN_PROGRESS`.
  /// Never blocks or delays starting a legitimate ride; used solely to prevent claiming
  /// `Perfect Pickup` if the driver moved outside the pickup geofence before starting.
  private async recordStartPickupCheck(
    rideId: string,
    driverId: string,
    requestId: string,
  ): Promise<void> {
    try {
      if (
        typeof this.driverLocationRepository?.getLocation !== 'function' ||
        typeof this.requestRepo?.findById !== 'function'
      ) {
        return;
      }
      const [existingMeta, request, location, policy] = await Promise.all([
        readPickupVerificationMeta(this.redisService, rideId),
        this.requestRepo.findById(requestId).catch(() => null),
        this.driverLocationRepository.getLocation(driverId).catch(() => null),
        resolveArrivalAndNearbyPolicy(this.platformConfigResolver).catch(() => null),
      ]);
      const pLat = request?.pickupLat != null ? Number(request.pickupLat) : null;
      const pLng = request?.pickupLng != null ? Number(request.pickupLng) : null;
      if (
        !policy ||
        pLat == null ||
        pLng == null ||
        !Number.isFinite(pLat) ||
        !Number.isFinite(pLng) ||
        !location ||
        location.latitude == null ||
        location.longitude == null ||
        location.isMockLocation
      ) {
        return;
      }
      const recordedMs = location.recordedAt instanceof Date ? location.recordedAt.getTime() : NaN;
      if (
        !Number.isFinite(recordedMs) ||
        Date.now() - recordedMs > policy.manualArrivalFixMaxAgeMs
      ) {
        return;
      }
      const acc = location.accuracyMeters != null ? Number(location.accuracyMeters) : null;
      if (acc != null && (!Number.isFinite(acc) || acc > policy.arrivalMaxAccuracyMeters)) {
        return;
      }
      const distMeters = haversineMeters(
        Number(location.latitude),
        Number(location.longitude),
        pLat,
        pLng,
      );
      await writePickupVerificationMeta(this.redisService, rideId, {
        ...(existingMeta ?? {}),
        startInsidePickupZone: distMeters <= policy.pickupGeofenceMeters,
        startDistanceMeters: Math.round(distMeters),
        startCheckedAt: new Date().toISOString(),
      });
    } catch {
      // Non-fatal diagnostic check; never interfere with started ride response.
    }
  }

  async markDriverArrived(rideId: string, driverId: string): Promise<Ride> {
    return this.transitionToDriverArrived(rideId, driverId);
  }

  async markDriverArrivedException(
    rideId: string,
    driverId: string,
    exception: { reasonCode: string; note?: string | undefined },
  ): Promise<Ride> {
    return this.transitionToDriverArrived(rideId, driverId, { exception });
  }
  /// The rider proves who they are with their standing Ride PIN, which the
  /// driver types in. Replaces the per-ride OTP, and fixes two things about it
  /// that the OTP could not be made to do.
  ///
  /// ## The attempt counter lives outside the transaction
  ///
  /// `verifyStartOtp` counted attempts with a conditional UPDATE on `tx` and
  /// then threw — so the exception signalling a wrong code rolled back the row
  /// recording it, and the five-attempt cap never engaged in production. The
  /// throttle here is checked before the transaction opens and written after it
  /// has already rolled back. Nothing that must survive a rollback may be
  /// written by the thing being rolled back.
  ///
  /// ## The credential is the customer's, not the ride's
  ///
  /// The verifier is resolved from the locked ride's `customerId`, so the
  /// question is "is this the PIN of the rider who booked this ride" and never
  /// "is this a valid PIN". Nothing the driver's client sends chooses the
  /// account.
  ///
  /// The pre-read below is for throttle scoping and to keep an unassigned caller
  /// from spending the real driver's cooldown; it is not the authorization.
  /// `lockAndValidate` inside the transaction remains the only check that
  /// decides anything, under the row lock, exactly as before.
  async startRide(rideId: string, driverId: string, pin: string): Promise<Ride> {
    const scoping = await this.rideRepo.findById(rideId);
    if (!scoping) throw new RideNotFoundError(rideId);
    // Before the throttle, so somebody who is not the assigned driver cannot
    // hold the real one in a permanent cooldown by spamming this endpoint.
    if (scoping.driverId !== driverId) throw new RideDriverMismatchError(rideId);
    const attempt = { rideId, driverId, customerId: scoping.customerId };
    await this.ridePinThrottle.assertAllowed(attempt);

    let started: Ride;
    let idempotentReplay = false;
    try {
      started = await this.txManager.execute(async (tx) => {
        const current = await this.rideRepo.lockForUpdate(rideId, tx);
        if (current?.status === 'IN_PROGRESS' && current.driverId === driverId) {
          await this.ridePinVerificationService.verify(current.customerId, pin, tx);
          idempotentReplay = true;
          return current;
        }
        const ride = await this.lockAndValidate(
          rideId,
          { kind: 'driver', driverId },
          'IN_PROGRESS',
          tx,
        );
        await this.ridePinVerificationService.verify(ride.customerId, pin, tx);
        const startedAt = new Date();
        const waitTimeMin = this.measuredWaitingMin(ride, startedAt);
        if (
          !(await this.rideRepo.updateStatusIf(
            rideId,
            ride.status,
            'IN_PROGRESS',
            { startedAt, waitTimeMin },
            tx,
          ))
        ) {
          throw new InvalidRideStateTransitionError(ride.status, 'IN_PROGRESS');
        }
        await this.statusEventRepo.record(
          {
            rideId,
            fromStatus: ride.status,
            toStatus: 'IN_PROGRESS',
            actorType: 'DRIVER',
            actorId: driverId,
          },
          tx,
        );
        this.rideMetrics.rideStarted({ rideId });
        await this.eventPublisher.publish(
          rideEvent(RIDE_EVENT_CATALOG.STARTED, ride.customerId, { rideId, driverId }),
          tx,
        );
        return { ...ride, status: 'IN_PROGRESS' as RideStatus, startedAt, waitTimeMin };
      });
    } catch (err) {
      // Only a wrong PIN spends a budget. A refused state transition or a driver
      // mismatch is not a credential guess, and counting it would let anyone
      // able to provoke one exhaust the real driver's attempts for them.
      //
      // This runs after `execute` has already rolled back, which is the whole
      // point: the record is written by something the rollback cannot reach.
      if (err instanceof RidePinInvalidError) await this.ridePinThrottle.recordFailure(attempt);
      throw err;
    }
    if (!idempotentReplay) {
      // Forgives this ride's failed attempts now that the right PIN has been
      // given. The customer and driver budgets deliberately survive — see
      // `RidePinThrottle.clear`.
      await this.ridePinThrottle.clear(rideId);
      // Outside the transaction: Redis does not roll back with it, and a counter
      // zeroed for a start that never committed would only ever discard distance
      // from before the trip. Anything accumulated from here to `completeRide` is
      // this trip.
      await Promise.all([
        this.resetTripMeter(driverId),
        this.invalidateEtaCache(rideId, 'IN_PROGRESS'),
        this.clearNearbyState(rideId),
        this.recordStartPickupCheck(rideId, driverId, started.requestId),
      ]);
      await this.seedInitialDropTracking({ id: rideId, driverId });
    }
    return started;
  }

  async markIntermediateStopVisited(
    rideId: string,
    driverId: string,
    sequence: number,
  ): Promise<boolean> {
    const ride = await this.rideRepo.findById(rideId);
    if (!ride) throw new RideNotFoundError(rideId);
    if (ride.driverId !== driverId) throw new RideDriverMismatchError(rideId);
    if (ride.status !== 'IN_PROGRESS') {
      throw new InvalidRideStateTransitionError(ride.status, 'IN_PROGRESS');
    }
    const currentDestVersion =
      this.rideEtaService && typeof this.rideEtaService.resolveDestinationVersion === 'function'
        ? await this.rideEtaService.resolveDestinationVersion(rideId).catch(() => 1)
        : 1;
    const nextDestVersion = currentDestVersion + 1;
    const visitedAt = new Date();
    const runVisit = async (tx?: TransactionClient): Promise<boolean> => {
      const updated = await this.rideRepo.markStopVisited(rideId, sequence, visitedAt, tx);
      if (updated && this.eventPublisher && typeof this.eventPublisher.publish === 'function') {
        await this.eventPublisher.publish(
          rideEvent(RIDE_EVENT_CATALOG.DESTINATION_CHANGED, rideId, {
            rideId,
            customerId: ride.customerId,
            driverId,
            destinationVersion: nextDestVersion,
            reason: 'STOP_VISITED',
            stopSequence: sequence,
          }),
          tx as TransactionClient,
        );
      }
      return updated;
    };
    const updated =
      this.txManager && typeof this.txManager.execute === 'function'
        ? await this.txManager.execute((tx) => runVisit(tx))
        : await runVisit(undefined);
    if (updated) {
      if (
        this.rideEtaService &&
        typeof this.rideEtaService.setMinimumDestinationVersion === 'function'
      ) {
        await this.rideEtaService.setMinimumDestinationVersion(rideId, nextDestVersion);
      } else {
        await this.invalidateEtaCache(rideId, 'STOP_VISITED');
      }
    }
    return updated;
  }

  async markDriverArrivedAtDropoff(rideId: string, driverId: string): Promise<Ride> {
    const arrivedDrop = await this.txManager.execute(async (tx) => {
      // Same as pickup arrival: a repeat answers with the ride, records nothing twice.
      const current = await this.rideRepo.lockForUpdate(rideId, tx);
      if (current?.status === 'DRIVER_AT_DROPOFF' && current.driverId === driverId) return current;
      const ride = await this.lockAndValidate(
        rideId,
        { kind: 'driver', driverId },
        'DRIVER_AT_DROPOFF',
        tx,
      );
      const request = await this.requestRepo.findById(ride.requestId, tx);
      await this.assertDriverNearDropOrRoundTrip(driverId, request);
      const dropoffArrivedAt = new Date();
      if (
        !(await this.rideRepo.updateStatusIf(
          rideId,
          ride.status,
          'DRIVER_AT_DROPOFF',
          { dropoffArrivedAt },
          tx,
        ))
      ) {
        throw new InvalidRideStateTransitionError(ride.status, 'DRIVER_AT_DROPOFF');
      }
      await this.statusEventRepo.record(
        {
          rideId,
          fromStatus: ride.status,
          toStatus: 'DRIVER_AT_DROPOFF',
          actorType: 'DRIVER',
          actorId: driverId,
        },
        tx,
      );
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.DRIVER_AT_DROPOFF, ride.customerId, { rideId, driverId }),
        tx,
      );
      return { ...ride, status: 'DRIVER_AT_DROPOFF' as RideStatus, dropoffArrivedAt };
    });
    await this.invalidateEtaCache(rideId, 'DRIVER_AT_DROPOFF');
    return arrivedDrop;
  }

  private async invalidateEtaCache(rideId: string, reason: string): Promise<void> {
    if (!this.rideEtaService) return;
    try {
      if (typeof this.rideEtaService.invalidateRide === 'function') {
        await this.rideEtaService.invalidateRide(rideId, reason);
      } else {
        await this.rideEtaService.forget(rideId);
      }
    } catch (err) {
      logger.warn({ err, rideId, reason }, '[rides] failed to invalidate ride ETA cache');
    }
  }

  private async forgetEtaCache(rideId: string): Promise<void> {
    if (!this.rideEtaService) return;
    try {
      await this.rideEtaService.forget(rideId);
    } catch (err) {
      logger.warn({ err, rideId }, '[rides] failed to forget ride ETA state');
    }
  }

  private async clearNearbyState(rideId: string): Promise<void> {
    try {
      await this.redisService.provider.client.del(RedisKeys.driverNearbyActive(rideId));
    } catch {
      // Non-fatal cleanup when Redis is unavailable.
    }
  }

  /// Never allowed to fail a lifecycle transition. A meter that would not clear
  /// leaves the previous trip's distance in place, and `max(measured, quoted)`
  /// is what stops that becoming a fare nobody drove — see `billedDistanceKm`.
  private async resetTripMeter(driverId: string): Promise<void> {
    try {
      await this.redisService.tripDistance.reset(driverId);
    } catch (err) {
      logger.warn({ err, driverId }, '[rides] could not reset the trip distance meter');
    }
  }

  /// What the ride is actually billed for.
  ///
  /// `actualDistanceKm` arrives in the completion request from the driver's own
  /// app, and billing on it made the client the authority on the fare: a
  /// modified app could name its own price. The server now adds the journey up
  /// itself from the location fixes it already receives (`accrueTripDistance`),
  /// and bills the greater of that and the distance the customer was quoted.
  ///
  /// The greater, rather than the measured figure alone, because the fixes are
  /// best-effort: a driver through a tunnel, on a dead battery or with the app
  /// backgrounded produces a gappy trail that *under*-counts, and the quote is
  /// the floor that stops a real journey being billed as a short one. It also
  /// makes the Redis counter safe to lose — losing it bills the quote, which is
  /// the price the customer already agreed to.
  ///
  /// A detour longer than the quote is still paid for, because a measurement
  /// above the quote wins.
  private async billedDistanceKm(driverId: string, quotedKm: number | null): Promise<number> {
    let measuredKm = 0;
    try {
      measuredKm = await this.redisService.tripDistance.read(driverId);
    } catch (err) {
      logger.warn({ err, driverId }, '[rides] could not read the trip distance meter');
    }
    return Math.max(measuredKm, quotedKm ?? 0);
  }
  async completeRide(
    rideId: string,
    driverId: string,
    actualDistanceKm: number,
    actualDurationMin: number,
    endReason?: {
      endReasonCode?:
        | 'RIDER_REQUESTED_END'
        | 'DESTINATION_CHANGED'
        | 'RIDER_STOP_HERE'
        | 'SAFETY_CONCERN'
        | 'VEHICLE_BREAKDOWN'
        | 'ACCIDENT'
        | 'MEDICAL_EMERGENCY'
        | 'ROAD_BLOCKED'
        | 'RIDER_BEHAVIOUR'
        | 'UNABLE_TO_CONTINUE'
        | 'OTHER';
      endReasonText?: string;
    },
    options?: {
      destinationVersion?: number;
      idempotencyKey?: string;
      payloadDigest?: string;
    },
  ): Promise<Ride> {
    if (
      options?.destinationVersion != null &&
      this.rideEtaService &&
      typeof this.rideEtaService.resolveDestinationVersion === 'function'
    ) {
      const currentDestVersion = await this.rideEtaService.resolveDestinationVersion(rideId);
      if (currentDestVersion != null && currentDestVersion !== options.destinationVersion) {
        throw new DestinationVersionMismatchError();
      }
    }
    const completed = await this.txManager.execute(async (tx) => {
      const ride = await this.lockAndValidate(
        rideId,
        { kind: 'driver', driverId },
        'COMPLETED',
        tx,
      );
      const request = await this.requestRepo.findById(ride.requestId, tx);
      // Early-end reasons skip the drop geofence; otherwise normal completion (including
      // from DRIVER_AT_DROPOFF) authoritatively validates the driver's live drop location.
      if (!endReason?.endReasonCode) {
        await this.assertDriverNearDropOrRoundTrip(driverId, request);
      }
      const completedAt = new Date();
      // C-3b. `actualDistanceKm` is still checked for plausibility below, but it
      // no longer decides the fare: the server bills what it measured, floored
      // at what the customer was quoted.
      const quotedDistanceKm =
        request?.estimatedDistanceKm != null ? Number(request.estimatedDistanceKm) : null;
      const billedDistanceKm = await this.billedDistanceKm(driverId, quotedDistanceKm);
      const billedDurationMin = this.measuredDurationMin(
        ride,
        completedAt,
        request?.estimatedDurationMin ?? null,
      );
      // After the server has worked out its own figures, so the bound can be
      // measured against the trip that actually happened rather than against
      // the quote alone.
      this.assertPlausibleTripData(
        request,
        actualDistanceKm,
        actualDurationMin,
        rideId,
        billedDistanceKm,
        billedDurationMin,
      );
      if (Math.abs(billedDistanceKm - actualDistanceKm) > 1) {
        logger.info(
          { rideId, driverId, billedDistanceKm, claimedDistanceKm: actualDistanceKm },
          '[rides] billing a measured distance that differs from the one the app reported',
        );
      }
      const waitingMinutes = ride.waitTimeMin ?? 0;

      // FR-001/FR-002 + Phase 1 (M-02): Read write-once pricing snapshot when
      // `pricing.snapshot_read` is enabled, otherwise fall back to pinned pricingRuleId.
      const pricingRuleId = request?.pricingRuleId ?? null;
      const rawPricingSnapshot = (request as { pricingSnapshot?: unknown } | null)
        ?.pricingSnapshot as PricingSnapshot | null | undefined;
      const snapshotReadEnabled = this.featureFlagService
        ? await this.featureFlagService.isEnabledReadOnly(PRICING_FEATURE_FLAG_KEYS.SNAPSHOT_READ)
        : false;
      const activePricingSnapshot =
        snapshotReadEnabled && rawPricingSnapshot ? rawPricingSnapshot : null;

      const surgeMultiplier = Number(request?.surgeMultiplier ?? 1);

      const resolvedServiceType =
        request?.serviceType ?? (request?.scheduledFor ? 'SCHEDULED' : 'INSTANT');
      const rentalPackageId = request?.rentalPackageId ?? null;
      const outstationRatePlanId = request?.outstationRatePlanId ?? null;
      const outstationTripMode = request?.tripMode ?? null;
      const departureAt = request?.scheduledFor ?? ride.startedAt ?? request?.createdAt ?? null;
      const returnAt = request?.returnAt ?? null;
      const rawSnapCity = (rawPricingSnapshot as { cityCode?: unknown } | null | undefined)
        ?.cityCode;
      let snapshotCityCode =
        typeof rawSnapCity === 'string' && rawSnapCity.trim() && rawSnapCity.trim() !== 'GLOBAL'
          ? rawSnapCity.trim().toUpperCase()
          : undefined;
      if (!snapshotCityCode && request?.quoteId) {
        const quoteCityRow = await tx.rideQuote.findUnique({
          where: { id: request.quoteId },
          select: { cityCode: true },
        });
        if (quoteCityRow?.cityCode && quoteCityRow.cityCode !== 'GLOBAL') {
          snapshotCityCode = quoteCityRow.cityCode.trim().toUpperCase();
        }
      }
      const snapshotPickupLat =
        request?.pickupLat != null && Number.isFinite(Number(request.pickupLat))
          ? Number(request.pickupLat)
          : undefined;
      const snapshotPickupLng =
        request?.pickupLng != null && Number.isFinite(Number(request.pickupLng))
          ? Number(request.pickupLng)
          : undefined;

      let discountAmount = 0;
      let resolvedPromo: Awaited<ReturnType<PromotionService['validateAndResolve']>> | null = null;
      if (request?.promoCode) {
        // The preview needs the booked rule as much as the final fare does: it
        // is the subtotal a promotion's `minFare` eligibility and percentage
        // discount are computed against, so pricing it on the GLOBAL default
        // card while billing on the zone card applied the discount to a number
        // the customer was never charged.
        const preview = await this.pricingService.calculateFinalFare({
          actualDistanceKm: billedDistanceKm,
          actualDurationMin: billedDurationMin,
          vehicleTypeId: ride.vehicleTypeId,
          serviceType: resolvedServiceType,
          rentalPackageId,
          outstationRatePlanId,
          tripMode: outstationTripMode,
          departureAt,
          returnAt,
          pricingRuleId,
          ...(snapshotCityCode ? { cityCode: snapshotCityCode } : {}),
          ...(snapshotPickupLat != null ? { pickupLat: snapshotPickupLat } : {}),
          ...(snapshotPickupLng != null ? { pickupLng: snapshotPickupLng } : {}),
          ...(activePricingSnapshot ? { pricingSnapshot: activePricingSnapshot } : {}),
          surgeMultiplier,
          waitingMinutes,
        });
        try {
          resolvedPromo = await this.promotionService.validateAndResolve(
            request.promoCode,
            {
              userId: ride.customerId,
              vehicleTypeId: ride.vehicleTypeId,
              subtotal: preview.subtotal,
              ...(snapshotCityCode ? { cityCode: snapshotCityCode } : {}),
            },
            tx,
          );
          discountAmount = resolvedPromo.discountAmount;
        } catch (err) {
          if (
            err instanceof PromoCodeNotFoundError ||
            err instanceof PromoCodeInvalidError ||
            err instanceof PromoNotEligibleError ||
            err instanceof PromoLimitReachedError
          ) {
            logger.warn(
              { rideId, promoCode: request.promoCode, reason: err.message },
              '[rides] promo skipped at completion after failing re-validation',
            );
            // Promo may have expired between request and completion — complete without discount.
            discountAmount = 0;
            resolvedPromo = null;
          } else {
            throw err;
          }
        }
      }

      // P-1. The accepted quote caps the bill.
      //
      // The final fare is recomputed from measured distance and duration, so a
      // trip that sat in traffic used to bill more than quoted with nothing
      // bounding it. A request with no recorded quote — rows written before the
      // column existed — bills uncapped, as it did before.
      const quotedFare = request?.quotedFare != null ? Number(request.quotedFare) : null;
      const boostAmount =
        request?.boostAmount != null && Number.isFinite(Number(request.boostAmount))
          ? Number(request.boostAmount)
          : 0;
      const fareCeiling =
        resolvedServiceType !== 'RENTAL' &&
        resolvedServiceType !== 'OUTSTATION' &&
        quotedFare != null &&
        Number.isFinite(quotedFare) &&
        quotedFare > 0
          ? quotedFare * (1 + pricingConfig.maxFareIncreaseOverQuotePct / 100)
          : null;

      const itemizedFare = await this.pricingService.calculateFinalFare({
        actualDistanceKm: billedDistanceKm,
        actualDurationMin: billedDurationMin,
        vehicleTypeId: ride.vehicleTypeId,
        serviceType: resolvedServiceType,
        rentalPackageId,
        outstationRatePlanId,
        tripMode: outstationTripMode,
        departureAt,
        returnAt,
        pricingRuleId,
        ...(snapshotCityCode ? { cityCode: snapshotCityCode } : {}),
        ...(snapshotPickupLat != null ? { pickupLat: snapshotPickupLat } : {}),
        ...(snapshotPickupLng != null ? { pickupLng: snapshotPickupLng } : {}),
        ...(activePricingSnapshot ? { pricingSnapshot: activePricingSnapshot } : {}),
        surgeMultiplier,
        waitingMinutes,
        ...(discountAmount > 0 ? { discountAmount } : {}),
        ...(fareCeiling != null ? { fareCeiling } : {}),
      });
      if (fareCeiling != null && itemizedFare.totalFare >= fareCeiling) {
        logger.info(
          { rideId, quotedFare, boostAmount, fareCeiling, totalFare: itemizedFare.totalFare },
          '[rides] final fare capped at the quoted ceiling',
        );
      }
      const totalWithBoost = itemizedFare.totalFare + boostAmount;
      const driverEarningWithBoost = itemizedFare.driverEarning + boostAmount;
      // BD-5, extended to the whole "the customer paid the driver directly"
      // family. The customer's ride fare is never a platform transaction —
      // CASH, CARD and UPI all mean the driver already has the money in hand,
      // not the platform — so with the flag off this is byte-identical to
      // before: the ride is PAID the moment it ends, for any of the three.
      // With the flag on, all three wait for someone to say the money changed
      // hands, so completion is PENDING like a wallet ride and
      // `RideCollectionService` resolves it. WALLET is the only method that
      // is actually a platform-held balance, so it never settles here.
      const driverCollectedSettlesHere =
        ride.paymentMethod !== 'WALLET' && !cashConfirmationRequired();
      const paymentStatus = driverCollectedSettlesHere ? 'PAID' : 'PENDING';
      if (
        !(await this.rideRepo.updateStatusIf(
          rideId,
          ride.status,
          'COMPLETED',
          {
            completedAt,
            actualDistanceKm: new Decimal(billedDistanceKm),
            actualDurationMin: billedDurationMin,
            paymentStatus,
            ...(endReason?.endReasonCode !== undefined
              ? { earlyEndReasonCode: endReason.endReasonCode }
              : {}),
            ...(endReason?.endReasonText !== undefined
              ? { earlyEndReasonText: endReason.endReasonText }
              : {}),
          },
          tx,
        ))
      ) {
        throw new InvalidRideStateTransitionError(ride.status, 'COMPLETED');
      }
      // Phase 4 (Rev 5 §4.3): Execute Rev 5 Path A / Path B atomic completion settlement
      // when Rev 5 flags or snapshots are active; otherwise preserve 100% legacy behavior.
      const rev5Outcome = this.rideFinancialSettlementService
        ? await this.rideFinancialSettlementService.settleCompletedRide({ ride, itemizedFare }, tx)
        : { handledByRev5: false, skipLegacyTripLedger: false, adjustedTaxAmount: null };

      const adjustedTaxAmount = rev5Outcome.adjustedTaxAmount;
      const taxAmount = adjustedTaxAmount ?? new Decimal(itemizedFare.taxAmount);
      const taxDelta = adjustedTaxAmount
        ? new Decimal(itemizedFare.taxAmount).minus(adjustedTaxAmount)
        : new Decimal(0);
      const finalDriverEarning = new Decimal(driverEarningWithBoost).plus(taxDelta);

      await this.fareRepo.create(
        {
          rideId,
          baseFare: new Decimal(itemizedFare.baseFare),
          distanceFare: new Decimal(itemizedFare.distanceFare),
          timeFare: new Decimal(itemizedFare.timeFare),
          waitingCharge: new Decimal(itemizedFare.waitingCharge),
          surgeMultiplier: new Decimal(itemizedFare.surgeMultiplier),
          surgeAmount: new Decimal(itemizedFare.surgeAmount),
          subtotal: new Decimal(itemizedFare.subtotal),
          discountAmount: new Decimal(itemizedFare.discountAmount),
          taxAmount,
          platformFee: new Decimal(itemizedFare.platformFee),
          tipAmount: new Decimal(boostAmount),
          totalFare: new Decimal(totalWithBoost),
          driverEarning: finalDriverEarning,
          platformCommission: new Decimal(itemizedFare.platformCommission),
          ...(rawPricingSnapshot?.rateCard
            ? { ratesSnapshot: rawPricingSnapshot.rateCard as unknown as Prisma.InputJsonValue }
            : {}),
        },
        tx,
      );

      // Legacy 004 commission-wallet deduction path (runs ONLY when Rev 5 settlement is OFF).
      if (
        !rev5Outcome.handledByRev5 &&
        ride.driverPaymentModel === 'COMMISSION' &&
        ride.commissionAmount != null
      ) {
        const deduction = await this.commissionWalletService.deductInTx(
          driverId,
          rideId,
          ride.commissionAmount,
          tx,
        );
        if (deduction.outcome === 'DEDUCTED') {
          if (deduction.amount.gt(0)) {
            await this.ledgerService.postTransactionGroup(
              [
                {
                  account: 'DRIVER_COMMISSION_WALLET',
                  accountRefId: driverId,
                  direction: 'DEBIT',
                  amount: deduction.amount,
                  referenceType: 'RIDE',
                  referenceId: rideId,
                  description: `Ride commission deducted for ride ${rideId}`,
                },
                {
                  account: 'PLATFORM_COMMISSION',
                  direction: 'CREDIT',
                  amount: deduction.amount,
                  referenceType: 'RIDE',
                  referenceId: rideId,
                  description: `Platform commission for ride ${rideId} (commission wallet)`,
                },
              ],
              tx,
            );
          }
          await this.eventPublisher.publish(
            paymentEvent(PAYMENT_EVENT_CATALOG.DRIVER_COMMISSION_WALLET_DEBITED, driverId, {
              driverId,
              rideId,
              amount: deduction.amount.toNumber(),
            }),
            tx,
          );
        } else if (deduction.outcome === 'INSUFFICIENT_BALANCE') {
          // BD-1 (reversed): an exceptional invariant violation, not a normal
          // outcome — never a partial deduction, never a shortfall/debt entry.
          // The ride completes uncharged; nothing here blocks completion.
          logger.error(
            {
              rideId,
              driverId,
              commissionAmount: deduction.commissionAmount.toNumber(),
              actualBalance: deduction.actualBalance.toNumber(),
            },
            '[rides] commission wallet balance insufficient at completion — invariant violation',
          );
          await this.eventPublisher.publish(
            paymentEvent(
              PAYMENT_EVENT_CATALOG.DRIVER_COMMISSION_WALLET_COLLECTION_FAILED,
              driverId,
              {
                driverId,
                rideId,
                commissionAmount: deduction.commissionAmount.toNumber(),
                actualBalance: deduction.actualBalance.toNumber(),
              },
            ),
            tx,
          );
        }
        // ALREADY_PROCESSED: idempotent no-op — a retried completion.
      }

      if (resolvedPromo && itemizedFare.discountAmount > 0) {
        const appliedDiscount = Math.min(resolvedPromo.discountAmount, itemizedFare.discountAmount);
        await this.promotionService.redeem({
          promo: { ...resolvedPromo, discountAmount: appliedDiscount },
          userId: ride.customerId,
          rideId,
          client: tx,
        });
      }
      // Driver-collected methods only (transition 4c, extended to CARD/UPI
      // alongside CASH). The driver is holding the money the moment the ride
      // ends, so the commission group is recognised here, in the completion
      // transaction, exactly as it always was for cash.
      //
      // WALLET now posts nothing at completion. The ledger used to record a
      // wallet debit, driver earnings and platform commission for a ride
      // nobody had paid for yet, asserting a payment that had not happened
      // (FR-038). `RideCollectionService` posts that group when the money
      // actually moves.
      if (driverCollectedSettlesHere) {
        if (!rev5Outcome.skipLegacyTripLedger) {
          await this.ledgerService.recordTripPayment(
            {
              totalFare: new Decimal(totalWithBoost),
              driverEarning: new Decimal(driverEarningWithBoost),
              platformCommission: new Decimal(itemizedFare.platformCommission),
              // FR-006. Tax and the platform fee are now distinct destinations
              // rather than amounts swallowed by the commission line.
              taxAmount: new Decimal(itemizedFare.taxAmount),
              platformFee: new Decimal(itemizedFare.platformFee),
              customerUserId: ride.customerId,
              driverId: ride.driverId,
              rideId,
              paymentMethod: ride.paymentMethod,
              driverPaymentModel: ride.driverPaymentModel,
            },
            tx,
          );
        } else if (itemizedFare.platformFee > 0) {
          const feeAmount = new Decimal(itemizedFare.platformFee);
          await this.ledgerService.postTransactionGroup(
            [
              {
                account: 'DRIVER_PAYABLE',
                accountRefId: ride.driverId,
                direction: 'DEBIT',
                amount: feeAmount,
                referenceType: 'RIDE',
                referenceId: rideId,
                description: `Platform fee owed on ride ${rideId}`,
              },
              {
                account: 'PLATFORM_FEE',
                direction: 'CREDIT',
                amount: feeAmount,
                referenceType: 'RIDE',
                referenceId: rideId,
                description: `Platform fee on ride ${rideId}`,
              },
            ],
            tx,
          );
        }
        // Phase 1.7: Issue immutable customer receipt right inside the completion
        // transaction once driver-collected payment has settled.
        if (this.receiptService) {
          await this.receiptService.generateReceipt(rideId, tx);
        }
      }
      // Behind the conditional claim above, so only the completion that
      // actually won counts. `totalEarnings` is left alone on purpose: the
      // settlement pipeline owns what a driver has earned, and adding to it
      // here would double-count against `DriverSettlement` and the wallet. The
      // acceptance, completion and cancellation rates are left alone too —
      // each needs a window (lifetime? rolling 30 days?) that is a product
      // decision, not something to invent inside a completion.
      await this.driverRepository.recordCompletedRide(driverId, actualDistanceKm, completedAt, tx);
      await this.driverStatusRepository.updateStatus(driverId, 'ONLINE', {}, tx);
      await this.statusEventRepo.record(
        {
          rideId,
          fromStatus: ride.status,
          toStatus: 'COMPLETED',
          actorType: 'DRIVER',
          actorId: driverId,
        },
        tx,
      );
      if (options?.idempotencyKey && options?.payloadDigest) {
        const idempotencyModel = (
          tx as unknown as {
            idempotencyKey?: {
              upsert?: (args: {
                where: { scope_key: { scope: string; key: string } };
                create: {
                  scope: string;
                  key: string;
                  requestHash: string;
                  status: string;
                  expiresAt: Date;
                };
                update: {
                  requestHash: string;
                  status: string;
                  expiresAt: Date;
                };
              }) => Promise<unknown>;
            };
          }
        ).idempotencyKey;
        if (idempotencyModel?.upsert) {
          const pgKey = `complete:${driverId}:${rideId}:${options.idempotencyKey}`;
          const expiresAt = new Date(Date.now() + 24 * 3600 * 1000);
          await idempotencyModel.upsert({
            where: { scope_key: { scope: 'ride:complete', key: pgKey } },
            create: {
              scope: 'ride:complete',
              key: pgKey,
              requestHash: options.payloadDigest,
              status: 'DONE',
              expiresAt,
            },
            update: {
              requestHash: options.payloadDigest,
              status: 'DONE',
              expiresAt,
            },
          });
        }
      }
      this.rideMetrics.rideCompleted({ rideId });
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.COMPLETED, ride.customerId, {
          rideId,
          driverId,
          totalFare: totalWithBoost,
        }),
        tx,
      );
      return {
        ...ride,
        status: 'COMPLETED' as RideStatus,
        completedAt,
        actualDistanceKm: new Decimal(billedDistanceKm),
        actualDurationMin: billedDurationMin,
      };
    });
    // After the commit, for the same reason `startRide` resets after its own:
    // a meter cleared for a completion that rolled back would lose a trip's
    // distance that is still being driven.
    await Promise.all([
      this.resetTripMeter(driverId),
      this.forgetEtaCache(rideId),
      this.clearNearbyState(rideId),
    ]);
    return completed;
  }
  /// `adminActor` is set when an operator cancels from the admin surface: their audit row
  /// is written in this transaction, so it exists exactly when the cancellation does.
  async cancelRide(
    rideId: string,
    cancelledBy: 'CUSTOMER' | 'DRIVER' | 'SYSTEM',
    actorId?: string,
    reasonCode = 'OTHER',
    reasonText?: string,
    adminActor?: AuditActor,
  ): Promise<Ride> {
    const trimmedReason = reasonCode?.trim();
    if (!trimmedReason) {
      throw new InvalidRideStateTransitionError(
        'REASON_REQUIRED',
        'A reason code is required to cancel a ride',
      );
    }
    const toStatus: RideStatus =
      cancelledBy === 'CUSTOMER'
        ? 'CANCELLED_BY_CUSTOMER'
        : cancelledBy === 'DRIVER'
          ? 'CANCELLED_BY_DRIVER'
          : 'CANCELLED_BY_SYSTEM';
    const cancelled = await this.txManager.execute(async (tx) => {
      const actor =
        cancelledBy === 'DRIVER'
          ? ({ kind: 'driver', driverId: requireActor(actorId, 'DRIVER') } as const)
          : cancelledBy === 'CUSTOMER'
            ? ({ kind: 'customer', userId: requireActor(actorId, 'CUSTOMER') } as const)
            : ({ kind: 'system' } as const);
      const ride = await this.lockAndValidate(rideId, actor, toStatus, tx);
      const cancelledAt = new Date();
      if (
        !(await this.rideRepo.updateStatusIf(rideId, ride.status, toStatus, { cancelledAt }, tx))
      ) {
        throw new InvalidRideStateTransitionError(ride.status, toStatus);
      }
      await this.cancellationService.processCancellation(
        {
          ride,
          cancelledAt,
          cancelledBy,
          reasonCode,
          ...(actorId !== undefined ? { actorId } : {}),
          ...(reasonText !== undefined ? { reasonText } : {}),
        },
        tx,
      );
      // Phase 4 (Rev 5 §4.4): Release any ACTIVE driver wallet reservation atomically on cancel.
      if (this.rideFinancialSettlementService) {
        await this.rideFinancialSettlementService.releaseOnCancellation(rideId, tx);
      }
      // Cancellation is only reachable from ACCEPTED-and-later states (see
      // ALLOWED_TRANSITIONS above), so a driver is always assigned here and
      // was flipped to ON_TRIP at accept time — free them back up regardless
      // of who cancelled.
      await this.driverStatusRepository.updateStatus(ride.driverId, 'ONLINE', {}, tx);
      await this.statusEventRepo.record(
        {
          rideId,
          fromStatus: ride.status,
          toStatus,
          actorType: cancelledBy,
          ...(actorId !== undefined ? { actorId } : {}),
          ...(reasonText !== undefined ? { reason: reasonText } : {}),
        },
        tx,
      );
      if (adminActor) {
        await recordAdminAction(tx, {
          ...adminActor,
          action: 'UPDATE',
          entityType: 'ride',
          entityId: rideId,
          summary: `Operations admin cancelled ride ${ride.rideCode}: ${reasonText ?? reasonCode}`,
          before: { status: ride.status },
          after: { status: toStatus, reasonCode, reasonText: reasonText ?? null },
          result: 'SUCCESS',
        });
      }
      this.rideMetrics.rideCancelled({ rideId, cancelledBy });
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.CANCELLED, ride.customerId, { rideId, cancelledBy, toStatus }),
        tx,
      );
      return { ...ride, status: toStatus, cancelledAt };
    });
    await Promise.all([this.forgetEtaCache(rideId), this.clearNearbyState(rideId)]);
    return cancelled;
  }
}
