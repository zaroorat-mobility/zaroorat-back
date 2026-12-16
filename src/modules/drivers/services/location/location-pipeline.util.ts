import { rideConfig } from '@config/ride/ride.config.js';
import type { ResolvedRideConfig } from '@modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import type { RedisService } from '@core/cache/RedisService.js';
import type { Coordinate } from '@modules/location/types/geo.types.js';
import type { RideEtaSnapshot } from '@modules/location/services/ride-eta.service.js';

export type TrackingLegType = 'PICKUP' | 'DROP';

export const LIVE_TRACKING_RIDE_STATUSES = new Set<string>([
  'ACCEPTED',
  'DRIVER_ARRIVING',
  'DRIVER_ARRIVED',
  'IN_PROGRESS',
  'DRIVER_AT_DROPOFF',
]);

export const ACTIVE_NAVIGATION_RIDE_STATUSES = new Set<string>([
  'ACCEPTED',
  'DRIVER_ARRIVING',
  'IN_PROGRESS',
]);

export function isBeforeTripStartStatus(status: string | null | undefined): boolean {
  return status === 'ACCEPTED' || status === 'DRIVER_ARRIVING' || status === 'DRIVER_ARRIVED';
}

export function resolveTrackingLegForRideStatus(
  status: string | null | undefined,
): TrackingLegType | null {
  if (!status || !LIVE_TRACKING_RIDE_STATUSES.has(status)) return null;
  return isBeforeTripStartStatus(status) ? 'PICKUP' : 'DROP';
}

/**
 * Active turn-by-turn / route-polyline leg:
 * - ACCEPTED / DRIVER_ARRIVING -> PICKUP
 * - IN_PROGRESS -> DROP
 * - DRIVER_ARRIVED / DRIVER_AT_DROPOFF / terminal -> null (navigation stopped)
 */
export function resolveActiveNavigationLegForRideStatus(
  status: string | null | undefined,
): TrackingLegType | null {
  if (!status || !ACTIVE_NAVIGATION_RIDE_STATUSES.has(status)) return null;
  return status === 'IN_PROGRESS' ? 'DROP' : 'PICKUP';
}

export interface TimestampValidationResult {
  valid: boolean;
  reason?: 'invalid_timestamp' | 'future_timestamp' | 'expired_timestamp';
  recordedAtMs?: number;
  recordedAt?: Date;
}

export function validateRecordedAtTimestamp(
  rawRecordedAt: Date | string | undefined | null,
  nowMs: number,
  maxAgeMs: number,
): TimestampValidationResult {
  if (rawRecordedAt == null) {
    return { valid: true, recordedAtMs: nowMs, recordedAt: new Date(nowMs) };
  }
  const parsedMs =
    rawRecordedAt instanceof Date ? rawRecordedAt.getTime() : Date.parse(String(rawRecordedAt));
  if (!Number.isFinite(parsedMs)) {
    return { valid: false, reason: 'invalid_timestamp' };
  }
  if (parsedMs > nowMs + maxAgeMs) {
    return { valid: false, reason: 'future_timestamp' };
  }
  if (nowMs - parsedMs > maxAgeMs) {
    return { valid: false, reason: 'expired_timestamp' };
  }
  return { valid: true, recordedAtMs: parsedMs, recordedAt: new Date(parsedMs) };
}

export interface SequenceStreamState {
  lastRecordedAtMs: number;
  trackingSessionId?: string | null | undefined;
  lastSequence?: number | null | undefined;
}

export interface SequenceEvaluation {
  accepted: boolean;
  reason?: 'stale_timestamp' | 'stale_sequence';
  sessionReset: boolean;
}

/**
 * Evaluates timestamp and per-session sequence ordering across REST/WS fixes
 * while allowing clean sequence resets after driver application restarts.
 */
export function evaluateSequenceOrder(
  previous: SequenceStreamState | undefined,
  next: {
    recordedAtMs: number;
    trackingSessionId?: string | null | undefined;
    sequence?: number | null | undefined;
  },
): SequenceEvaluation {
  if (!previous) {
    return { accepted: true, sessionReset: false };
  }
  if (next.recordedAtMs < previous.lastRecordedAtMs) {
    return { accepted: false, reason: 'stale_timestamp', sessionReset: false };
  }
  const prevSid = previous.trackingSessionId ?? null;
  const nextSid = next.trackingSessionId ?? null;
  if (prevSid && nextSid && prevSid !== nextSid) {
    return { accepted: true, sessionReset: true };
  }
  if (
    previous.lastSequence != null &&
    next.sequence != null &&
    next.sequence <= previous.lastSequence
  ) {
    // Allow legacy clients omitting trackingSessionId to restart sequences after an app reboot gap.
    const probableRestartReset =
      !prevSid &&
      !nextSid &&
      next.sequence <= 2 &&
      next.recordedAtMs >= previous.lastRecordedAtMs + 2_000;
    if (probableRestartReset) {
      return { accepted: true, sessionReset: true };
    }
    if (next.recordedAtMs === previous.lastRecordedAtMs || prevSid === nextSid) {
      return { accepted: false, reason: 'stale_sequence', sessionReset: false };
    }
  }
  return { accepted: true, sessionReset: false };
}

const DEFAULT_FIX_TTL_MS = 10 * 60_000;
const MAX_LOCAL_FIX_ENTRIES = 1_000;

/**
 * Deduplicates identical GPS fixes (same `fixId`) delivered concurrently or sequentially
 * across Socket.IO and HTTP REST fallback. Uses Redis SET NX when available with a bounded
 * in-memory LRU fallback for single-process tests and Redis degradation.
 */
export class FixDedupeStore {
  private readonly seen = new Map<string, number>();

  constructor(private readonly redisService?: RedisService) {}

  async claim(driverId: string, fixId: string, nowMs = Date.now()): Promise<boolean> {
    const key = `${driverId}:${fixId}`;
    this.evictExpired(nowMs);
    if (this.seen.has(key)) {
      return false;
    }

    if (this.redisService?.provider?.client) {
      try {
        const result = await this.redisService.provider.client.set(
          `driver:loc:fix:${key}`,
          '1',
          'EX',
          Math.ceil(DEFAULT_FIX_TTL_MS / 1000),
          'NX',
        );
        if (result !== 'OK') {
          this.rememberLocal(key, nowMs);
          return false;
        }
      } catch {
        // Degrade gracefully to process-local dedupe when Redis is transiently unavailable.
      }
    }

    this.rememberLocal(key, nowMs);
    return true;
  }

  forgetDriver(driverId: string): void {
    const prefix = `${driverId}:`;
    for (const key of this.seen.keys()) {
      if (key.startsWith(prefix)) this.seen.delete(key);
    }
  }

  private rememberLocal(key: string, nowMs: number): void {
    if (this.seen.size >= MAX_LOCAL_FIX_ENTRIES) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey !== undefined) this.seen.delete(oldestKey);
    }
    this.seen.set(key, nowMs + DEFAULT_FIX_TTL_MS);
  }

  private evictExpired(nowMs: number): void {
    for (const [key, expiresAtMs] of this.seen.entries()) {
      if (expiresAtMs <= nowMs) this.seen.delete(key);
      else break;
    }
  }
}

export interface CanonicalLocationPayloadInput {
  rideId?: string | null;
  driverId: string;
  fixId: string;
  trackingSessionId?: string | null;
  sequence?: number | null;
  latitude: number;
  longitude: number;
  heading?: number | null;
  bearing?: number | null;
  speedKmh?: number | null;
  accuracyMeters?: number | null;
  legType?: TrackingLegType | null;
  destinationVersion?: number | null;
  navRemainingMeters?: number | null;
  navRemainingSeconds?: number | null;
  isDriverNearby?: boolean;
  driverNearbyMeters?: number;
  recordedAt: Date;
}

export function buildDriverLocationPayload(
  input: CanonicalLocationPayloadInput,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    driverId: input.driverId,
    fixId: input.fixId,
    latitude: input.latitude,
    longitude: input.longitude,
    lat: input.latitude,
    lng: input.longitude,
    heading: input.heading ?? input.bearing ?? null,
    bearing: input.bearing ?? input.heading ?? null,
    speedKmh: input.speedKmh ?? null,
    accuracyMeters: input.accuracyMeters ?? null,
    recordedAt: input.recordedAt.toISOString(),
  };
  if (input.rideId) payload.rideId = input.rideId;
  if (input.trackingSessionId) payload.trackingSessionId = input.trackingSessionId;
  if (input.sequence != null) payload.sequence = input.sequence;
  if (input.legType) payload.legType = input.legType;
  if (input.destinationVersion != null) payload.destinationVersion = input.destinationVersion;
  if (input.navRemainingMeters != null) payload.navRemainingMeters = input.navRemainingMeters;
  if (input.navRemainingSeconds != null) payload.navRemainingSeconds = input.navRemainingSeconds;
  if (input.isDriverNearby !== undefined) payload.isDriverNearby = input.isDriverNearby;
  if (input.driverNearbyMeters != null) payload.driverNearbyMeters = input.driverNearbyMeters;
  return payload;
}

export function buildEtaUpdatedPayload(eta: RideEtaSnapshot): Record<string, unknown> {
  const legType = eta.legType ?? eta.destinationType;
  return {
    rideId: eta.rideId,
    ...(eta.driverId ? { driverId: eta.driverId } : {}),
    destinationType: eta.destinationType,
    legType,
    navigationPhase: legType === 'PICKUP' ? 'TO_PICKUP' : 'TO_DROP',
    routeVersion: eta.routeVersion ?? 1,
    destinationVersion: eta.destinationVersion ?? 1,
    ...(eta.origin ? { origin: eta.origin } : {}),
    ...(eta.activeTarget ? { activeTarget: eta.activeTarget } : {}),
    remainingDistanceMeters: eta.remainingDistanceMeters,
    remainingDurationSeconds: eta.remainingDurationSeconds,
    remainingMeters: eta.remainingDistanceMeters,
    remainingSeconds: eta.remainingDurationSeconds,
    ...(eta.encodedPolyline ? { encodedPolyline: eta.encodedPolyline } : {}),
    ...(eta.encodedPolyline ? { routePolyline: eta.encodedPolyline } : {}),
    ...(eta.routePath && eta.routePath.length >= 2 ? { routePath: eta.routePath } : {}),
    ...(eta.source ? { source: eta.source } : {}),
    providerName: eta.providerName,
    stale: eta.stale,
    computedAt: eta.computedAt,
  };
}

export function isNonSyntheticRoadGeometry(
  points: ReadonlyArray<{ latitude: number; longitude: number }> | null | undefined,
): boolean {
  if (!points || points.length < 2) return false;
  for (const pt of points) {
    if (
      !Number.isFinite(pt.latitude) ||
      !Number.isFinite(pt.longitude) ||
      (pt.latitude === 0 && pt.longitude === 0)
    ) {
      return false;
    }
  }
  if (points.length === 2) {
    const first = points[0]!;
    const last = points[1]!;
    const dLat = (last.latitude - first.latitude) * 111_320;
    const avgLatRad = (((first.latitude + last.latitude) / 2) * Math.PI) / 180;
    const dLng = (last.longitude - first.longitude) * 111_320 * Math.cos(avgLatRad);
    if (Math.hypot(dLat, dLng) > 45) return false;
  }
  return true;
}

export interface NavProgressCandidate {
  legType?: TrackingLegType | undefined;
  destinationVersion?: number | undefined;
  navRemainingMeters?: number | undefined;
  navRemainingSeconds?: number | undefined;
}

export function extractValidNavProgress(
  candidate: NavProgressCandidate,
  activeLegType: TrackingLegType,
  activeDestinationVersion: number,
): {
  remainingMeters: number;
  remainingSeconds: number;
  legType: TrackingLegType;
  destinationVersion: number;
} | null {
  if (
    candidate.navRemainingMeters == null ||
    candidate.navRemainingSeconds == null ||
    !Number.isFinite(candidate.navRemainingMeters) ||
    !Number.isFinite(candidate.navRemainingSeconds) ||
    candidate.navRemainingMeters < 0 ||
    candidate.navRemainingSeconds < 0
  ) {
    return null;
  }
  if (candidate.legType && candidate.legType !== activeLegType) {
    return null;
  }
  if (
    candidate.destinationVersion != null &&
    candidate.destinationVersion !== activeDestinationVersion
  ) {
    return null;
  }
  return {
    remainingMeters: candidate.navRemainingMeters,
    remainingSeconds: candidate.navRemainingSeconds,
    legType: activeLegType,
    destinationVersion: activeDestinationVersion,
  };
}

import { resolveVehicleTravelMode } from '@shared/geo/road-route.util.js';

export type NavigationPhase = 'TO_PICKUP' | 'AT_PICKUP' | 'TO_DROP' | 'NONE';

/**
 * Maps an authoritative ride status to the active Rapido-style navigation phase.
 */
export function resolveNavigationPhase(status?: string | null): NavigationPhase {
  switch (String(status ?? '').toUpperCase()) {
    case 'ACCEPTED':
    case 'DRIVER_ARRIVING':
      return 'TO_PICKUP';
    case 'DRIVER_ARRIVED':
      return 'AT_PICKUP';
    case 'IN_PROGRESS':
    case 'DRIVER_AT_DROPOFF':
      return 'TO_DROP';
    default:
      return 'NONE';
  }
}

export type ActiveDriverRideLike = {
  id: string;
  driverId?: string | null;
  status: string;
  vehicleType?: {
    code?: string | null;
    category?: string | null;
  } | null;
  stops?: ReadonlyArray<{
    sequence?: number | null;
    arrivedAt?: Date | string | null;
    departedAt?: Date | string | null;
  }> | null;
  request?: {
    pickupLat?: unknown;
    pickupLng?: unknown;
    dropLat?: unknown;
    dropLng?: unknown;
    vehicleType?: {
      code?: string | null;
      category?: string | null;
    } | null;
    stops?: ReadonlyArray<{
      sequence?: number | null;
      lat?: unknown;
      lng?: unknown;
    }> | null;
  } | null;
};

/**
 * Derives the routing travel mode (`TWO_WHEELER` or `DRIVE`) for an active ride.
 */
export function resolveRideTravelMode(
  ride: ActiveDriverRideLike | null | undefined,
): 'DRIVE' | 'TWO_WHEELER' {
  return resolveVehicleTravelMode(
    ride?.vehicleType?.code ?? ride?.request?.vehicleType?.code,
    ride?.vehicleType?.category ?? ride?.request?.vehicleType?.category,
  );
}

export function resolveUnvisitedDropWaypoints(ride: ActiveDriverRideLike): Coordinate[] {
  const reqStops = ride.request?.stops ?? [];
  if (!reqStops.length) return [];
  const rideStopBySeq = new Map<
    number,
    { arrivedAt?: Date | string | null; departedAt?: Date | string | null }
  >();
  for (const s of ride.stops ?? []) {
    if (s.sequence != null && Number.isFinite(Number(s.sequence))) {
      rideStopBySeq.set(Number(s.sequence), s);
    }
  }
  const ordered = [...reqStops].sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0));
  const out: Coordinate[] = [];
  for (const stop of ordered) {
    const seq = stop.sequence != null ? Number(stop.sequence) : null;
    const statusRow = seq != null ? rideStopBySeq.get(seq) : undefined;
    if (statusRow && (statusRow.arrivedAt != null || statusRow.departedAt != null)) {
      continue;
    }
    const latitude = Number(stop.lat);
    const longitude = Number(stop.lng);
    if (
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      !(latitude === 0 && longitude === 0)
    ) {
      out.push({ latitude, longitude });
    }
  }
  return out;
}

export function resolveRideTargetCoordinate(
  ride: ActiveDriverRideLike,
): { legType: TrackingLegType; destination: Coordinate; waypoints: Coordinate[] } | null {
  const legType = resolveTrackingLegForRideStatus(ride.status);
  if (!legType || !ride.request) return null;
  const rawLat = legType === 'PICKUP' ? ride.request.pickupLat : ride.request.dropLat;
  const rawLng = legType === 'PICKUP' ? ride.request.pickupLng : ride.request.dropLng;
  if (rawLat == null || rawLng == null) return null;
  const latitude = Number(rawLat);
  const longitude = Number(rawLng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude === 0 && longitude === 0) return null;
  const waypoints = legType === 'DROP' ? resolveUnvisitedDropWaypoints(ride) : [];
  return { legType, destination: { latitude, longitude }, waypoints };
}

export function resolveActiveNavigationTarget(
  ride: ActiveDriverRideLike,
): { legType: TrackingLegType; destination: Coordinate; waypoints: Coordinate[] } | null {
  const legType = resolveActiveNavigationLegForRideStatus(ride.status);
  if (!legType) return null;
  return resolveRideTargetCoordinate(ride);
}

export interface ArrivalAndNearbyPolicy {
  pickupGeofenceMeters: number;
  dropGeofenceMeters: number;
  driverNearbyMeters: number;
  arrivalMaxAccuracyMeters: number;
  arrivalRequiredFixes: number;
  arrivalMaxFixAgeMs: number;
  manualArrivalFixMaxAgeMs: number;
  configVersion: number;
}

export const DEFAULT_ARRIVAL_AND_NEARBY_POLICY: ArrivalAndNearbyPolicy = Object.freeze({
  pickupGeofenceMeters: rideConfig.pickupGeofenceMeters,
  dropGeofenceMeters: rideConfig.dropGeofenceMeters,
  driverNearbyMeters: rideConfig.driverNearbyMeters,
  arrivalMaxAccuracyMeters: rideConfig.arrivalMaxAccuracyMeters,
  arrivalRequiredFixes: rideConfig.arrivalRequiredFixes,
  arrivalMaxFixAgeMs: rideConfig.arrivalMaxFixAgeMs,
  manualArrivalFixMaxAgeMs: rideConfig.manualArrivalFixMaxAgeMs,
  configVersion: 1,
});

export async function resolveArrivalAndNearbyPolicy(
  resolver?: { getRideConfig: () => Promise<ResolvedRideConfig> } | null,
): Promise<ArrivalAndNearbyPolicy> {
  if (!resolver || typeof resolver.getRideConfig !== 'function') {
    return DEFAULT_ARRIVAL_AND_NEARBY_POLICY;
  }
  try {
    const cfg = await resolver.getRideConfig();
    return {
      pickupGeofenceMeters: cfg.pickupGeofenceMeters ?? rideConfig.pickupGeofenceMeters,
      dropGeofenceMeters: cfg.dropGeofenceMeters ?? rideConfig.dropGeofenceMeters,
      driverNearbyMeters: cfg.driverNearbyMeters ?? rideConfig.driverNearbyMeters,
      arrivalMaxAccuracyMeters: cfg.arrivalMaxAccuracyMeters ?? rideConfig.arrivalMaxAccuracyMeters,
      arrivalRequiredFixes: cfg.arrivalRequiredFixes ?? rideConfig.arrivalRequiredFixes,
      arrivalMaxFixAgeMs: cfg.arrivalMaxFixAgeMs ?? rideConfig.arrivalMaxFixAgeMs,
      manualArrivalFixMaxAgeMs: cfg.manualArrivalFixMaxAgeMs ?? rideConfig.manualArrivalFixMaxAgeMs,
      configVersion: cfg.configVersion ?? 1,
    };
  } catch {
    return DEFAULT_ARRIVAL_AND_NEARBY_POLICY;
  }
}

export function computeNearbyExitRadiusMeters(entryRadiusMeters: number): number {
  const safeEntry = Math.max(50, Math.round(entryRadiusMeters));
  return safeEntry + Math.max(50, Math.round(safeEntry * 0.2));
}

/**
 * Evaluates driver proximity to pickup using entry/exit hysteresis strictly from current
 * live distance — independent of whether a one-shot push notification was already sent.
 */
export function evaluateNearbyProximityState(input: {
  wasNearby: boolean;
  distanceMeters: number | null | undefined;
  entryRadiusMeters: number;
  rideStatus?: string | null;
}): { isNearby: boolean; exitRadiusMeters: number } {
  const entry = Math.max(50, Math.round(input.entryRadiusMeters));
  const exitRadiusMeters = computeNearbyExitRadiusMeters(entry);
  if (
    input.rideStatus &&
    input.rideStatus !== 'ACCEPTED' &&
    input.rideStatus !== 'DRIVER_ARRIVING'
  ) {
    return { isNearby: false, exitRadiusMeters };
  }
  const d = input.distanceMeters;
  if (d == null || !Number.isFinite(d) || d < 0) {
    return { isNearby: false, exitRadiusMeters };
  }
  if (d <= entry) {
    return { isNearby: true, exitRadiusMeters };
  }
  if (d > exitRadiusMeters) {
    return { isNearby: false, exitRadiusMeters };
  }
  return { isNearby: Boolean(input.wasNearby), exitRadiusMeters };
}
