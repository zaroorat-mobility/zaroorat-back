import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { realtimeConfig, geoConfig } from '@config';
import { updateLocationSchema } from '@modules/drivers/schemas/driver.schemas.js';
import {
  LocationService,
  type RealtimeLocationBroadcastListener,
} from '@modules/drivers/services/location/location.service.js';
import {
  FixDedupeStore,
  LIVE_TRACKING_RIDE_STATUSES,
  buildDriverLocationPayload,
  buildEtaUpdatedPayload,
  evaluateSequenceOrder,
  extractValidNavProgress,
  resolveActiveNavigationTarget,
  resolveRideTravelMode,
  resolveTrackingLegForRideStatus,
  validateRecordedAtTimestamp,
  type ActiveDriverRideLike,
} from '@modules/drivers/services/location/location-pipeline.util.js';
import { RideRepository } from '@modules/rides/repositories/ride.repository.js';
import { RideLocationHistoryService } from '@modules/location/services/ride-location-history.service.js';
import { RideEtaService } from '@modules/location/services/ride-eta.service.js';
import { haversineMeters } from '@modules/location/utils/coordinate.util.js';
import type { MapProviderName } from '@modules/admin/system-settings/map/types/map-settings.types.js';
import type { ArrivalDetectionService } from '@modules/rides/services/arrival/arrival-detection.service.js';
import type { PlatformConfigResolver } from '@modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import {
  evaluateNearbyProximityState,
  resolveArrivalAndNearbyPolicy,
} from '@modules/drivers/services/location/location-pipeline.util.js';
import { SOCKET_EVENT, socketEnvelope, type SocketEnvelope } from './events.js';
import {
  InvalidSocketPayloadError,
  LocationRateLimitedError,
  SocketForbiddenError,
  StaleLocationError,
} from './realtime.errors.js';
import type { SocketPrincipal } from './socket-auth.service.js';

export const locationFrameSchema = updateLocationSchema.omit({ rideId: true });

export type LocationFrame = z.infer<typeof locationFrameSchema>;

export interface AcceptedLocation {
  envelope: SocketEnvelope;
  etaEnvelope?: SocketEnvelope;
  persisted: boolean;
  duplicate?: boolean;
  targetRideId?: string | null;
}

interface DriverStreamState {
  lastAcceptedAtMs: number;
  lastPersistedAtMs: number;
  lastRecordedAtMs: number;
  lastHistoryAtMs: number;
  trackingSessionId?: string | null;
  lastSequence?: number | null;
}

export class LocationStreamService {
  private readonly state = new Map<string, DriverStreamState>();
  private readonly fallbackDedupe = new FixDedupeStore();

  constructor(
    private readonly locationService: LocationService,
    private readonly rideRepository: RideRepository,
    private readonly rideLocationHistoryService: RideLocationHistoryService,
    private readonly rideEtaService: RideEtaService,
    private readonly arrivalDetectionService?: ArrivalDetectionService,
    private readonly platformConfigResolver?: PlatformConfigResolver,
  ) {}

  registerRestLocationListener(listener: RealtimeLocationBroadcastListener | null): void {
    if (typeof this.locationService?.setRealtimeLocationListener === 'function') {
      this.locationService.setRealtimeLocationListener(listener);
    }
  }

  parse(payload: unknown): LocationFrame {
    const result = locationFrameSchema.safeParse(payload);
    if (!result.success) {
      throw new InvalidSocketPayloadError('Malformed location frame', result.error.issues);
    }
    return result.data;
  }

  private async claimFix(driverId: string, fixId: string, now: number): Promise<boolean> {
    if (typeof this.locationService?.claimFixId === 'function') {
      return this.locationService.claimFixId(driverId, fixId, now);
    }
    return this.fallbackDedupe.claim(driverId, fixId, now);
  }

  async accept(
    principal: SocketPrincipal,
    payload: unknown,
    now = Date.now(),
  ): Promise<AcceptedLocation> {
    if (!principal.driverId) {
      throw new SocketForbiddenError('Only an operable driver may publish a location');
    }
    const frame = this.parse(payload);
    const driverId = principal.driverId;
    const previous = this.state.get(driverId);

    if (previous && now - previous.lastAcceptedAtMs < realtimeConfig.locationMinIntervalMs) {
      throw new LocationRateLimitedError(
        realtimeConfig.locationMinIntervalMs - (now - previous.lastAcceptedAtMs),
      );
    }

    const tsResult = validateRecordedAtTimestamp(
      frame.recordedAt,
      now,
      realtimeConfig.locationMaxAgeMs,
    );
    if (!tsResult.valid || tsResult.recordedAtMs == null) {
      if (tsResult.reason === 'invalid_timestamp') {
        throw new InvalidSocketPayloadError('recordedAt is not a valid timestamp');
      }
      if (tsResult.reason === 'future_timestamp') {
        throw new StaleLocationError('This location frame is timestamped in the future');
      }
      throw new StaleLocationError();
    }
    const recordedAtMs = tsResult.recordedAtMs;
    const recordedAtDate = tsResult.recordedAt ?? new Date(recordedAtMs);

    const seqEval = evaluateSequenceOrder(previous, {
      recordedAtMs,
      trackingSessionId: frame.trackingSessionId,
      sequence: frame.sequence,
    });
    if (!seqEval.accepted) {
      throw new StaleLocationError();
    }

    const fixId = frame.fixId ?? randomUUID();
    if (frame.fixId) {
      const freshFix = await this.claimFix(driverId, frame.fixId, now);
      if (!freshFix) {
        return {
          persisted: false,
          duplicate: true,
          targetRideId: null,
          envelope: socketEnvelope(
            fixId,
            SOCKET_EVENT.DRIVER_LOCATION,
            buildDriverLocationPayload({
              driverId,
              fixId,
              trackingSessionId: frame.trackingSessionId ?? null,
              sequence: frame.sequence ?? null,
              latitude: frame.latitude,
              longitude: frame.longitude,
              heading: frame.heading ?? null,
              bearing: frame.bearing ?? null,
              speedKmh: frame.speedKmh ?? null,
              accuracyMeters: frame.accuracyMeters ?? null,
              recordedAt: recordedAtDate,
            }),
            recordedAtDate,
          ),
        };
      }
    }

    const activeRideRaw = (await this.rideRepository.findActiveByDriver(driverId)) as
      (ActiveDriverRideLike & { mapProvider?: string | null }) | null;
    const activeRide =
      activeRideRaw &&
      LIVE_TRACKING_RIDE_STATUSES.has(activeRideRaw.status) &&
      (activeRideRaw.driverId == null || activeRideRaw.driverId === driverId)
        ? activeRideRaw
        : null;

    const fix = {
      driverId,
      latitude: frame.latitude,
      longitude: frame.longitude,
      ...(frame.heading !== undefined ? { heading: frame.heading } : {}),
      ...(frame.bearing !== undefined ? { bearing: frame.bearing } : {}),
      ...(frame.speedKmh !== undefined ? { speedKmh: frame.speedKmh } : {}),
      ...(frame.accuracyMeters !== undefined ? { accuracyMeters: frame.accuracyMeters } : {}),
      ...(frame.isMockLocation !== undefined ? { isMockLocation: frame.isMockLocation } : {}),
      ...(activeRide ? { rideId: activeRide.id } : {}),
      ...(frame.trackingSessionId !== undefined
        ? { trackingSessionId: frame.trackingSessionId }
        : {}),
      ...(frame.sequence !== undefined ? { sequence: frame.sequence } : {}),
      ...(frame.navRemainingMeters !== undefined
        ? { navRemainingMeters: frame.navRemainingMeters }
        : {}),
      ...(frame.navRemainingSeconds !== undefined
        ? { navRemainingSeconds: frame.navRemainingSeconds }
        : {}),
      ...(frame.arrivalMode !== undefined ? { arrivalMode: frame.arrivalMode } : {}),
      fixId,
      recordedAt: recordedAtDate,
      source: 'socket' as const,
    };

    let shouldPersist =
      !previous || now - previous.lastPersistedAtMs >= realtimeConfig.locationPersistIntervalMs;
    try {
      if (!shouldPersist) {
        shouldPersist = (await this.locationService.verifyUnstoredFix(fix)).mustStore;
      }
      if (shouldPersist) {
        await this.locationService.updateLocation(fix);
      } else if (typeof this.locationService.cacheEphemeralPosition === 'function') {
        await this.locationService.cacheEphemeralPosition({
          driverId,
          latitude: frame.latitude,
          longitude: frame.longitude,
          recordedAt: recordedAtDate,
          heading: frame.heading ?? null,
          bearing: frame.bearing ?? null,
          speedKmh: frame.speedKmh ?? null,
          accuracyMeters: frame.accuracyMeters ?? null,
          fixId,
          trackingSessionId: frame.trackingSessionId ?? null,
          sequence: frame.sequence ?? null,
        });
      }
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'STALE_LOCATION') {
        throw new StaleLocationError(err instanceof Error ? err.message : undefined);
      }
      throw err;
    }

    let historyRecorded = false;
    if (
      activeRide &&
      (!previous || now - previous.lastHistoryAtMs >= geoConfig.rideLocationSampleIntervalMs)
    ) {
      historyRecorded = await this.rideLocationHistoryService.recordPoint({
        rideId: activeRide.id,
        driverId,
        latitude: frame.latitude,
        longitude: frame.longitude,
        heading: frame.heading ?? frame.bearing ?? null,
        speedKmh: frame.speedKmh ?? null,
        accuracyMeters: frame.accuracyMeters ?? null,
        fixId,
        sequence: frame.sequence ?? null,
        recordedAt: recordedAtDate,
      });
    }

    const legType = activeRide ? resolveTrackingLegForRideStatus(activeRide.status) : null;
    const navTarget = activeRide ? resolveActiveNavigationTarget(activeRide) : null;
    const destinationVersion =
      activeRide && typeof this.rideEtaService?.resolveDestinationVersion === 'function'
        ? await this.rideEtaService.resolveDestinationVersion(activeRide.id)
        : activeRide
          ? 1
          : null;

    let etaEnvelope: SocketEnvelope | undefined;
    if (activeRide && navTarget && destinationVersion != null) {
      const travelMode = resolveRideTravelMode(activeRide);
      const navProgress = extractValidNavProgress(
        {
          legType: frame.legType,
          destinationVersion: frame.destinationVersion,
          navRemainingMeters: frame.navRemainingMeters,
          navRemainingSeconds: frame.navRemainingSeconds,
        },
        navTarget.legType,
        destinationVersion,
      );
      const eta = await this.rideEtaService.refreshEta({
        rideId: activeRide.id,
        driverId,
        driverPosition: { latitude: frame.latitude, longitude: frame.longitude },
        destination: navTarget.destination,
        ...(navTarget.waypoints.length > 0 ? { waypoints: navTarget.waypoints } : {}),
        destinationType: navTarget.legType,
        destinationVersion,
        travelMode,
        ...(activeRide.mapProvider === 'google'
          ? { pinnedProvider: 'google' as MapProviderName }
          : {}),
        ...(navProgress ? { navProgress } : {}),
      });
      if (eta && (!eta.stale || eta.source === 'driver_nav_sdk')) {
        etaEnvelope = socketEnvelope(
          randomUUID(),
          SOCKET_EVENT.ETA_UPDATED,
          buildEtaUpdatedPayload(eta),
          recordedAtDate,
        );
      }
    }

    let arrivalTransitioned = false;
    if (this.arrivalDetectionService) {
      try {
        const evalResult = await this.arrivalDetectionService.evaluateFix(
          {
            driverId,
            latitude: frame.latitude,
            longitude: frame.longitude,
            accuracyMeters: frame.accuracyMeters,
            isMockLocation: frame.isMockLocation,
            recordedAt: recordedAtMs,
            arrivalMode: frame.arrivalMode,
          },
          now,
        );
        arrivalTransitioned = Boolean(evalResult?.transitioned);
      } catch (_err) {
        // Handled silently
      }
    }

    let effectiveRide = activeRide;
    let effectiveLegType = legType;
    let effectiveNavTarget = navTarget;
    if (arrivalTransitioned) {
      try {
        const postRaw = (await this.rideRepository.findActiveByDriver(driverId)) as
          (ActiveDriverRideLike & { mapProvider?: string | null }) | null;
        effectiveRide =
          postRaw &&
          LIVE_TRACKING_RIDE_STATUSES.has(postRaw.status) &&
          (postRaw.driverId == null || postRaw.driverId === driverId)
            ? postRaw
            : null;
        effectiveLegType = effectiveRide
          ? resolveTrackingLegForRideStatus(effectiveRide.status)
          : null;
        effectiveNavTarget = effectiveRide ? resolveActiveNavigationTarget(effectiveRide) : null;
        if (!effectiveNavTarget) {
          etaEnvelope = undefined;
        }
      } catch {
        // Keep previously resolved activeRide metadata if re-fetch fails.
      }
    }

    let nearbyState: { isNearby: boolean; driverNearbyMeters: number } | null = null;
    if (activeRide) {
      if (typeof this.locationService?.evaluateNearbyForActiveRide === 'function') {
        nearbyState = await this.locationService.evaluateNearbyForActiveRide({
          driverId,
          latitude: frame.latitude,
          longitude: frame.longitude,
        });
      } else {
        const policy = await resolveArrivalAndNearbyPolicy(this.platformConfigResolver);
        const req = (activeRide as { request?: { pickupLat?: unknown; pickupLng?: unknown } })
          .request;
        const pLat = req?.pickupLat != null ? Number(req.pickupLat) : NaN;
        const pLng = req?.pickupLng != null ? Number(req.pickupLng) : NaN;
        const d =
          Number.isFinite(pLat) && Number.isFinite(pLng)
            ? haversineMeters(frame.latitude, frame.longitude, pLat, pLng)
            : null;
        nearbyState = {
          isNearby: evaluateNearbyProximityState({
            wasNearby: false,
            distanceMeters: d,
            entryRadiusMeters: policy.driverNearbyMeters,
            rideStatus: activeRide.status,
          }).isNearby,
          driverNearbyMeters: policy.driverNearbyMeters,
        };
      }
    }

    this.state.set(driverId, {
      lastAcceptedAtMs: now,
      lastRecordedAtMs: recordedAtMs,
      lastPersistedAtMs: shouldPersist ? now : (previous?.lastPersistedAtMs ?? now),
      lastHistoryAtMs: historyRecorded ? now : (previous?.lastHistoryAtMs ?? 0),
      trackingSessionId: frame.trackingSessionId ?? previous?.trackingSessionId ?? null,
      lastSequence: frame.sequence ?? previous?.lastSequence ?? null,
    });

    return {
      persisted: shouldPersist,
      duplicate: false,
      targetRideId: effectiveRide?.id ?? null,
      ...(etaEnvelope ? { etaEnvelope } : {}),
      envelope: socketEnvelope(
        fixId,
        SOCKET_EVENT.DRIVER_LOCATION,
        buildDriverLocationPayload({
          rideId: effectiveRide?.id ?? null,
          driverId,
          fixId,
          trackingSessionId: frame.trackingSessionId ?? null,
          sequence: frame.sequence ?? null,
          latitude: frame.latitude,
          longitude: frame.longitude,
          heading: frame.heading ?? null,
          bearing: frame.bearing ?? null,
          speedKmh: frame.speedKmh ?? null,
          accuracyMeters: frame.accuracyMeters ?? null,
          legType: effectiveLegType,
          destinationVersion,
          navRemainingMeters:
            effectiveNavTarget &&
            destinationVersion != null &&
            extractValidNavProgress(frame, effectiveNavTarget.legType, destinationVersion)
              ? (frame.navRemainingMeters ?? null)
              : null,
          navRemainingSeconds:
            effectiveNavTarget &&
            destinationVersion != null &&
            extractValidNavProgress(frame, effectiveNavTarget.legType, destinationVersion)
              ? (frame.navRemainingSeconds ?? null)
              : null,
          ...(nearbyState
            ? {
                isDriverNearby: nearbyState.isNearby,
                driverNearbyMeters: nearbyState.driverNearbyMeters,
              }
            : {}),
          recordedAt: recordedAtDate,
        }),
        recordedAtDate,
      ),
    };
  }

  forget(driverId: string): void {
    this.state.delete(driverId);
    this.fallbackDedupe.forgetDriver(driverId);
  }
}
