import type { ArrivalDetectionService } from '@modules/rides/services/arrival/arrival-detection.service.js';
import { driverConfig, rideConfig } from '@config';
import { realtimeConfig } from '@config/realtime/realtime.config.js';
import { logger } from '@shared/logger/index.js';
import {
  DriverLocationRepository,
  type UpdateDriverLocationInput,
} from '../../repositories/driver-location.repository.js';
import { DriverRepository } from '../../repositories/driver.repository.js';
import { DriverStatusRepository } from '../../repositories/driver-status.repository.js';
import {
  DriverNotFoundError,
  ImplausibleLocationError,
  MockLocationRejectedError,
  StaleDriverLocationError,
} from '../../errors/driver.errors.js';
import { DriverMetrics } from '../../metrics/driver.metrics.js';
import { GeoService, haversineKm } from '@modules/location';
import type { RideEtaService } from '@modules/location/services/ride-eta.service.js';
import type { RideLocationHistoryService } from '@modules/location/services/ride-location-history.service.js';
import { haversineMeters } from '@modules/location/utils/coordinate.util.js';
import { assessPlausibility, type PlausibilityVerdict } from './location-plausibility.js';
import { RedisService } from '@core/cache/RedisService.js';
import { RedisKeys } from '@core/cache/keys.js';
import { EventPublisher } from '@core/events';
import { RideRepository } from '@modules/rides/repositories/ride.repository.js';
import { rideEvent, RIDE_EVENT_CATALOG } from '@modules/rides/events/catalog.js';
import { randomUUID } from 'node:crypto';
import type { PlatformConfigResolver } from '@modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import {
  FixDedupeStore,
  LIVE_TRACKING_RIDE_STATUSES,
  buildDriverLocationPayload,
  buildEtaUpdatedPayload,
  evaluateNearbyProximityState,
  evaluateSequenceOrder,
  extractValidNavProgress,
  resolveActiveNavigationTarget,
  resolveArrivalAndNearbyPolicy,
  resolveRideTravelMode,
  resolveTrackingLegForRideStatus,
  validateRecordedAtTimestamp,
  type ActiveDriverRideLike,
  type SequenceStreamState,
} from './location-pipeline.util.js';
import type { DriverLocation } from '../../types';

export interface RestLocationBroadcastEvent {
  rideId: string;
  driverLocationEnvelopeData: Record<string, unknown>;
  etaUpdatedEnvelopeData?: Record<string, unknown>;
  occurredAt: Date;
}

export type RealtimeLocationBroadcastListener = (
  event: RestLocationBroadcastEvent,
) => void | Promise<void>;

export class LocationService {
  private readonly fixDedupe: FixDedupeStore;
  private readonly streamStates = new Map<string, SequenceStreamState>();
  private realtimeListener: RealtimeLocationBroadcastListener | null = null;

  constructor(
    private readonly locationRepo: DriverLocationRepository,
    private readonly driverRepo: DriverRepository,
    private readonly statusRepo: DriverStatusRepository,
    private readonly driverMetrics: DriverMetrics,
    private readonly geoService: GeoService,
    private readonly redisService: RedisService,
    private readonly rideRepository: RideRepository,
    private readonly eventPublisher: EventPublisher,
    private readonly arrivalDetectionService?: ArrivalDetectionService,
    private readonly rideEtaService?: RideEtaService,
    private readonly rideLocationHistoryService?: RideLocationHistoryService,
    private readonly platformConfigResolver?: PlatformConfigResolver,
  ) {
    this.fixDedupe = new FixDedupeStore(redisService);
  }

  setRealtimeLocationListener(listener: RealtimeLocationBroadcastListener | null): void {
    this.realtimeListener = listener;
  }

  async claimFixId(driverId: string, fixId?: string | null, nowMs = Date.now()): Promise<boolean> {
    if (!fixId) return true;
    return this.fixDedupe.claim(driverId, fixId, nowMs);
  }

  forgetStreamState(driverId: string): void {
    this.streamStates.delete(driverId);
    this.fixDedupe.forgetDriver(driverId);
  }

  async resolveTrustedActiveRide(driverId: string): Promise<ActiveDriverRideLike | null> {
    if (typeof this.rideRepository?.findActiveByDriver !== 'function') return null;
    const ride = (await this.rideRepository.findActiveByDriver(
      driverId,
    )) as ActiveDriverRideLike | null;
    if (!ride || !LIVE_TRACKING_RIDE_STATUSES.has(ride.status)) return null;
    if (ride.driverId != null && ride.driverId !== driverId) return null;
    return ride;
  }

  async cacheEphemeralPosition(input: {
    driverId: string;
    latitude: number;
    longitude: number;
    recordedAt: Date;
    heading?: number | null;
    bearing?: number | null;
    speedKmh?: number | null;
    accuracyMeters?: number | null;
    fixId?: string | null;
    trackingSessionId?: string | null;
    sequence?: number | null;
  }): Promise<void> {
    const driver = await this.driverRepo.findById(input.driverId);
    if (
      !driver ||
      !driver.isAvailable ||
      driver.isSuspended ||
      driver.verificationStatus !== 'VERIFIED'
    ) {
      return;
    }
    await this.geoService.recordDriverPosition({
      driverId: input.driverId,
      latitude: input.latitude,
      longitude: input.longitude,
      recordedAt: input.recordedAt,
      ...(input.heading !== undefined ? { heading: input.heading } : {}),
      ...(input.bearing !== undefined ? { bearing: input.bearing } : {}),
      ...(input.speedKmh !== undefined ? { speedKmh: input.speedKmh } : {}),
      ...(input.accuracyMeters !== undefined ? { accuracyMeters: input.accuracyMeters } : {}),
      ...(input.fixId !== undefined ? { fixId: input.fixId } : {}),
      ...(input.trackingSessionId !== undefined
        ? { trackingSessionId: input.trackingSessionId }
        : {}),
      ...(input.sequence !== undefined ? { sequence: input.sequence } : {}),
    });
  }

  async updateLocation(input: UpdateDriverLocationInput): Promise<DriverLocation> {
    this.refuseMockLocation(input);
    const driver = await this.driverRepo.findById(input.driverId);
    if (!driver) throw new DriverNotFoundError(input.driverId);

    const nowMs = Date.now();
    const tsValidation = validateRecordedAtTimestamp(
      input.recordedAt,
      nowMs,
      realtimeConfig.locationMaxAgeMs,
    );
    if (!tsValidation.valid || !tsValidation.recordedAt || tsValidation.recordedAtMs == null) {
      throw new StaleDriverLocationError(
        tsValidation.reason === 'future_timestamp'
          ? 'This location fix is timestamped in the future'
          : 'This location fix is stale or has an invalid timestamp',
      );
    }
    const validatedNow = tsValidation.recordedAt;
    const validatedMs = tsValidation.recordedAtMs;

    if (input.source !== 'socket') {
      const seqEval = evaluateSequenceOrder(this.streamStates.get(input.driverId), {
        recordedAtMs: validatedMs,
        trackingSessionId: input.trackingSessionId,
        sequence: input.sequence,
      });
      if (!seqEval.accepted) {
        throw new StaleDriverLocationError();
      }
      if (input.fixId) {
        const claimed = await this.claimFixId(input.driverId, input.fixId, nowMs);
        if (!claimed) {
          const existing = await this.locationRepo.getLocation(input.driverId);
          if (existing) return existing;
        }
      }
    }

    const activeRide = await this.resolveTrustedActiveRide(input.driverId);
    const trustedRideId = activeRide?.id ?? null;

    // Read, check and write under a per-driver lock with one validated clock
    // reading, so two concurrent fixes can never both pass against the same old
    // point, and an older fix can never overwrite a newer one.
    const dbInput: UpdateDriverLocationInput = {
      ...input,
      ...(trustedRideId ? { rideId: trustedRideId } : {}),
    };
    const { previous, location, applied, baselineReset } = await this.locationRepo.withDriverLock(
      input.driverId,
      async (tx) => {
        const previous = await this.locationRepo.getLocation(input.driverId, tx);
        const verdict = this.assess(dbInput, previous, validatedNow);
        if (!verdict.plausible) throw this.implausible(dbInput, verdict);
        const location = await this.locationRepo.updateLocation(dbInput, tx, validatedNow);
        // The upsert keeps a newer stored row (only reachable with clock skew
        // between instances); this fix then was not stored and must not act as if it was.
        const applied = location.recordedAt.getTime() === validatedNow.getTime();
        return { previous, location, applied, baselineReset: verdict.baselineReset };
      },
    );
    if (!applied) {
      logger.warn(
        { driverId: input.driverId, storedRecordedAt: location.recordedAt },
        '[drivers] location fix superseded by a newer stored fix',
      );
      return location;
    }

    if (input.source !== 'socket') {
      this.streamStates.set(input.driverId, {
        lastRecordedAtMs: validatedMs,
        trackingSessionId:
          input.trackingSessionId ??
          this.streamStates.get(input.driverId)?.trackingSessionId ??
          null,
        lastSequence: input.sequence ?? this.streamStates.get(input.driverId)?.lastSequence ?? null,
      });
    }

    if (baselineReset) {
      this.driverMetrics.staleLocationBaselineReset({ driverId: input.driverId });
      logger.info(
        {
          driverId: input.driverId,
          ...baselineReset,
          ...(input.accuracyMeters !== undefined ? { accuracyMeters: input.accuracyMeters } : {}),
          staleAfterSeconds: driverConfig.locationStaleBaselineSeconds,
        },
        '[drivers] stale location baseline replaced',
      );
    }
    this.driverMetrics.locationUpdated({ driverId: input.driverId });
    // A reset is a new baseline, not distance driven — it must never reach a fare.
    await this.accrueTripDistance(input, baselineReset ? null : previous);
    if (
      driver.verificationStatus === 'VERIFIED' &&
      !driver.isSuspended &&
      driver.isAvailable === true
    ) {
      await this.geoService.recordDriverPosition({
        driverId: input.driverId,
        latitude: input.latitude,
        longitude: input.longitude,
        recordedAt: location.recordedAt,
        ...(input.heading !== undefined ? { heading: input.heading } : {}),
        ...(input.bearing !== undefined ? { bearing: input.bearing } : {}),
        ...(input.speedKmh !== undefined ? { speedKmh: input.speedKmh } : {}),
        ...(input.accuracyMeters !== undefined ? { accuracyMeters: input.accuracyMeters } : {}),
        ...(input.fixId !== undefined ? { fixId: input.fixId } : {}),
        ...(input.trackingSessionId !== undefined
          ? { trackingSessionId: input.trackingSessionId }
          : {}),
        ...(input.sequence !== undefined ? { sequence: input.sequence } : {}),
      });
    }
    await this.statusRepo.updateHeartbeat(input.driverId);
    const nearbyState = await this.evaluateNearbyForActiveRide({
      driverId: input.driverId,
      latitude: input.latitude,
      longitude: input.longitude,
    });
    if (this.arrivalDetectionService) {
      try {
        await this.arrivalDetectionService.evaluateFix({
          driverId: input.driverId,
          latitude: input.latitude,
          longitude: input.longitude,
          accuracyMeters: input.accuracyMeters,
          isMockLocation: input.isMockLocation,
          recordedAt: location.recordedAt,
          arrivalMode: input.arrivalMode,
        });
      } catch (err) {
        logger.warn(
          { err, driverId: input.driverId },
          '[drivers] arrival detection evaluation failed',
        );
      }
    }

    // Broadcast REST fallback fixes into active ride rooms identically to Socket.IO.
    if (input.source !== 'socket' && activeRide) {
      const fixId = input.fixId ?? randomUUID();
      if (this.rideLocationHistoryService) {
        try {
          await this.rideLocationHistoryService.recordPoint({
            rideId: activeRide.id,
            driverId: input.driverId,
            latitude: input.latitude,
            longitude: input.longitude,
            heading: input.heading ?? input.bearing ?? null,
            speedKmh: input.speedKmh ?? null,
            accuracyMeters: input.accuracyMeters ?? null,
            fixId,
            sequence: input.sequence ?? null,
            recordedAt: location.recordedAt,
          });
        } catch (err) {
          logger.warn(
            { err, rideId: activeRide.id, driverId: input.driverId },
            '[drivers] could not persist REST ride location history point',
          );
        }
      }

      const navTarget = resolveActiveNavigationTarget(activeRide);
      const legType = resolveTrackingLegForRideStatus(activeRide.status);
      const destinationVersion =
        this.rideEtaService && typeof this.rideEtaService.resolveDestinationVersion === 'function'
          ? await this.rideEtaService.resolveDestinationVersion(activeRide.id)
          : 1;
      let etaUpdatedEnvelopeData: Record<string, unknown> | undefined;
      if (navTarget && this.rideEtaService) {
        const travelMode = resolveRideTravelMode(activeRide);
        const navProgress = extractValidNavProgress(
          {
            legType: input.legType,
            destinationVersion: input.destinationVersion,
            navRemainingMeters: input.navRemainingMeters,
            navRemainingSeconds: input.navRemainingSeconds,
          },
          navTarget.legType,
          destinationVersion,
        );
        try {
          const eta = await this.rideEtaService.refreshEta({
            rideId: activeRide.id,
            driverId: input.driverId,
            driverPosition: { latitude: input.latitude, longitude: input.longitude },
            destination: navTarget.destination,
            ...(navTarget.waypoints.length > 0 ? { waypoints: navTarget.waypoints } : {}),
            destinationType: navTarget.legType,
            destinationVersion,
            travelMode,
            ...(navProgress ? { navProgress } : {}),
          });
          if (eta && (!eta.stale || eta.source === 'driver_nav_sdk')) {
            etaUpdatedEnvelopeData = buildEtaUpdatedPayload(eta);
          }
        } catch (err) {
          logger.warn(
            { err, rideId: activeRide.id, driverId: input.driverId },
            '[drivers] could not refresh ETA on REST location update',
          );
        }
      }

      if (this.realtimeListener) {
        try {
          await this.realtimeListener({
            rideId: activeRide.id,
            driverLocationEnvelopeData: buildDriverLocationPayload({
              rideId: activeRide.id,
              driverId: input.driverId,
              fixId,
              trackingSessionId: input.trackingSessionId ?? null,
              sequence: input.sequence ?? null,
              latitude: input.latitude,
              longitude: input.longitude,
              heading: input.heading ?? input.bearing ?? null,
              bearing: input.bearing ?? input.heading ?? null,
              speedKmh: input.speedKmh ?? null,
              accuracyMeters: input.accuracyMeters ?? null,
              legType,
              destinationVersion,
              navRemainingMeters:
                navTarget &&
                extractValidNavProgress(
                  {
                    legType: input.legType,
                    destinationVersion: input.destinationVersion,
                    navRemainingMeters: input.navRemainingMeters,
                    navRemainingSeconds: input.navRemainingSeconds,
                  },
                  navTarget.legType,
                  destinationVersion,
                )
                  ? (input.navRemainingMeters ?? null)
                  : null,
              navRemainingSeconds:
                navTarget &&
                extractValidNavProgress(
                  {
                    legType: input.legType,
                    destinationVersion: input.destinationVersion,
                    navRemainingMeters: input.navRemainingMeters,
                    navRemainingSeconds: input.navRemainingSeconds,
                  },
                  navTarget.legType,
                  destinationVersion,
                )
                  ? (input.navRemainingSeconds ?? null)
                  : null,
              ...(nearbyState
                ? {
                    isDriverNearby: nearbyState.isNearby,
                    driverNearbyMeters: nearbyState.driverNearbyMeters,
                  }
                : {}),
              recordedAt: location.recordedAt,
            }),
            ...(etaUpdatedEnvelopeData ? { etaUpdatedEnvelopeData } : {}),
            occurredAt: location.recordedAt,
          });
        } catch (err) {
          logger.warn(
            { err, rideId: activeRide.id, driverId: input.driverId },
            '[drivers] could not emit REST driver location broadcast',
          );
        }
      }
    }

    return location;
  }

  /// The checks `updateLocation` applies, for a fix that will not be written, so a
  /// socket frame cannot skip them by arriving between writes.
  ///
  /// The baseline is the stored row: the one every write is checked against and
  /// the arrival geofence reads. A copy in process memory would differ between
  /// replicas and be empty after a reconnect, letting one replica pass what another
  /// refused. For the same reason this must read the primary, never a read replica.
  ///
  /// Takes no lock because it cannot move the baseline. A fix that would have to
  /// (there is none yet, or it is stale) comes back as `mustStore`, and the caller
  /// sends it through `updateLocation`, which decides under the per-driver lock.
  async verifyUnstoredFix(input: UpdateDriverLocationInput): Promise<{ mustStore: boolean }> {
    this.refuseMockLocation(input);
    const previous = await this.locationRepo.getLocation(input.driverId);
    const verdict = this.assess(input, previous, new Date());
    if (!verdict.plausible) throw this.implausible(input, verdict);
    return { mustStore: !previous || verdict.baselineReset !== undefined };
  }

  private refuseMockLocation(input: UpdateDriverLocationInput): void {
    if (input.isMockLocation === true && driverConfig.rejectMockLocation) {
      this.driverMetrics.mockLocationRejected({ driverId: input.driverId });
      throw new MockLocationRejectedError();
    }
  }

  private assess(
    input: UpdateDriverLocationInput,
    previous: DriverLocation | null,
    now: Date,
  ): PlausibilityVerdict {
    return assessPlausibility(
      {
        latitude: input.latitude,
        longitude: input.longitude,
        ...(input.accuracyMeters !== undefined ? { accuracyMeters: input.accuracyMeters } : {}),
      },
      previous
        ? {
            latitude: Number(previous.latitude),
            longitude: Number(previous.longitude),
            recordedAt: previous.recordedAt,
          }
        : null,
      now,
    );
  }

  /// Records and logs a refused fix and returns the error to throw. Logged with
  /// the numbers that decided it — never anything from the request's auth.
  private implausible(
    input: UpdateDriverLocationInput,
    verdict: Extract<PlausibilityVerdict, { plausible: false }>,
  ): ImplausibleLocationError {
    this.driverMetrics.implausibleLocationRejected({
      driverId: input.driverId,
      reason: verdict.reason,
    });
    logger.warn(
      {
        driverId: input.driverId,
        reason: verdict.reason,
        detail: verdict.detail,
        ...verdict.facts,
        ...(input.accuracyMeters !== undefined ? { accuracyMeters: input.accuracyMeters } : {}),
      },
      '[drivers] implausible location rejected',
    );
    return new ImplausibleLocationError(verdict.reason, verdict.detail);
  }

  /// Evaluates live proximity to pickup with hysteresis (independent of push notification
  /// history) and emits at most one push event when entering `driverNearbyMeters`.
  async evaluateNearbyForActiveRide(input: {
    driverId: string;
    latitude: number;
    longitude: number;
  }): Promise<{ isNearby: boolean; driverNearbyMeters: number } | null> {
    try {
      const ride = await this.rideRepository.findActiveByDriver(input.driverId);
      const policy = await resolveArrivalAndNearbyPolicy(this.platformConfigResolver);
      if (!ride) return null;
      if (ride.status !== 'ACCEPTED' && ride.status !== 'DRIVER_ARRIVING') {
        const client = this.redisService?.provider?.client;
        if (client) {
          await client.del(RedisKeys.driverNearbyActive(ride.id)).catch(() => undefined);
        }
        return { isNearby: false, driverNearbyMeters: policy.driverNearbyMeters };
      }
      const request = (
        ride as {
          request?: {
            pickupLat?: unknown;
            pickupLng?: unknown;
          };
        }
      ).request;
      if (request?.pickupLat == null || request?.pickupLng == null) {
        return { isNearby: false, driverNearbyMeters: policy.driverNearbyMeters };
      }
      const distance = haversineMeters(
        input.latitude,
        input.longitude,
        Number(request.pickupLat),
        Number(request.pickupLng),
      );
      const client = this.redisService?.provider?.client;
      const activeKey = RedisKeys.driverNearbyActive(ride.id);
      const wasNearby = client ? (await client.get(activeKey).catch(() => null)) === '1' : false;
      const { isNearby } = evaluateNearbyProximityState({
        wasNearby,
        distanceMeters: distance,
        entryRadiusMeters: policy.driverNearbyMeters,
        rideStatus: ride.status,
      });

      if (client) {
        if (isNearby && !wasNearby) {
          await client.set(activeKey, '1', 'EX', 60 * 60 * 6).catch(() => undefined);
        } else if (!isNearby && wasNearby) {
          await client.del(activeKey).catch(() => undefined);
        }
      }

      if (distance <= policy.driverNearbyMeters && client) {
        const sentKey = RedisKeys.driverNearbySent(ride.id);
        const set = await client.set(sentKey, '1', 'EX', 60 * 60 * 6, 'NX');
        if (set === 'OK') {
          await this.eventPublisher.publish(
            rideEvent(RIDE_EVENT_CATALOG.DRIVER_NEARBY, ride.customerId, {
              rideId: ride.id,
              driverId: input.driverId,
              distanceMeters: Math.round(distance),
              driverNearbyMeters: policy.driverNearbyMeters,
            }),
          );
        }
      }
      return { isNearby, driverNearbyMeters: policy.driverNearbyMeters };
    } catch (err) {
      logger.warn(
        { err, driverId: input.driverId },
        '[drivers] could not evaluate driver-nearby notification',
      );
      return null;
    }
  }

  /// Moves the trip meter by the distance since the last fix.
  ///
  /// This is what stops a ride's fare being whatever number the driver's app
  /// puts in the completion request. The server adds up the journey from the
  /// fixes the app is already sending, and `LifecycleService.completeRide`
  /// bills on that rather than on the client's claim.
  ///
  /// Accumulated for every fix, not just in-trip ones, and deliberately so: the
  /// counter is reset when a trip starts and read when it ends, so only the
  /// movement between those two points can ever reach a fare. That keeps this
  /// endpoint from having to resolve which ride a driver is on — and a
  /// client-supplied `rideId` must never decide it, because the fare depends on
  /// it.
  ///
  /// Never allowed to fail a location update. A dropped fix costs a little
  /// measured distance, and `max(measured, quoted)` means the fare falls back
  /// towards the quote rather than to nothing.
  private async accrueTripDistance(
    input: UpdateDriverLocationInput,
    previous: DriverLocation | null,
  ): Promise<void> {
    if (!previous || previous.latitude == null || previous.longitude == null) return;
    // A fix that does not know where it is cannot be trusted to move the meter.
    if (
      input.accuracyMeters != null &&
      input.accuracyMeters > rideConfig.distanceMaxAccuracyMeters
    ) {
      return;
    }
    const km = haversineKm(
      Number(previous.latitude),
      Number(previous.longitude),
      input.latitude,
      input.longitude,
    );
    // Below the floor this is jitter, not travel: a parked car with a noisy
    // fix would otherwise earn kilometres for standing still.
    if (km * 1000 < rideConfig.distanceNoiseFloorMeters) return;
    try {
      await this.redisService.tripDistance.add(input.driverId, km);
    } catch (err) {
      logger.warn(
        { err, driverId: input.driverId },
        '[drivers] could not add to the trip distance meter',
      );
    }
  }

  async getLocation(driverId: string): Promise<DriverLocation | null> {
    return this.locationRepo.getLocation(driverId);
  }
}
