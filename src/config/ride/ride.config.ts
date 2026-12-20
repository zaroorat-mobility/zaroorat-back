import { numericEnv } from '../env/numeric.js';

export interface RideConfig {
  dispatchTimeoutSeconds: number;
  dispatchBatchSize: number;
  requestExpiryMinutes: number;
  /// Driver must be within this distance of pickup to mark arrived.
  pickupGeofenceMeters: number;
  /// Driver must be within this distance of drop to complete (unless early-end reason).
  dropGeofenceMeters: number;
  /// Maximum GPS accuracy (in meters) acceptable for arrival confirmation.
  arrivalMaxAccuracyMeters: number;
  /// Number of consecutive valid fixes inside radius required to confirm arrival.
  arrivalRequiredFixes: number;
  /// Maximum age in ms for an arrival fix to be trusted.
  arrivalMaxFixAgeMs: number;
  /// Fixes closer together than this count as one reading towards arrival.
  arrivalMinFixSpacingMs: number;
  /// A driver-requested arrival (pickup or drop) or completion is judged on the
  /// stored fix only while it is at most this old. The app sends a fresh fix just
  /// before asking; older apps fall back on their 45 s heartbeat fix.
  manualArrivalFixMaxAgeMs: number;
  /// Maximum dispatch search rounds before expiring the request.
  dispatchMaxRounds: number;
  /// Maximum total unique drivers attempted before expiring the request.
  dispatchMaxAttemptedDrivers: number;
  /// Maximum concurrent PENDING ride offers held by a single driver (Rapido-style queue cap).
  maxConcurrentOffersPerDriver: number;
  /// Fire a one-shot "driver nearby" push when the driver is this close to pickup.
  driverNearbyMeters: number;
  /// A location hop shorter than this is GPS jitter, not travel, and must not
  /// accrue billable distance while a car sits at lights.
  distanceNoiseFloorMeters: number;
  /// A fix reporting worse accuracy than this is not trusted to move the meter.
  distanceMaxAccuracyMeters: number;
  cancellationGraceMinutes: number;
  defaultCancellationFee: number;
  /// Earliest a scheduled pickup may be booked, measured from now.
  scheduledMinLeadMinutes: number;
  /// Furthest days ahead a scheduled pickup may be booked.
  scheduledMaxAdvanceDays: number;
  /// Whether legacy driver builds (without explicit arrivalMode='manual') still
  /// allow server auto-arrival on pickup fixes during phased rollout.
  legacyAutoPickupArrivalEnabled: boolean;
  /// Public trip-tracking link: `${shareBaseUrl}/${token}`.
  shareBaseUrl: string;
  shareTokenTtlHours: number;
}

export const rideConfig: RideConfig = Object.freeze({
  dispatchTimeoutSeconds: numericEnv('RIDE_DISPATCH_TIMEOUT_SEC', 10, { min: 1, integer: true }),
  dispatchBatchSize: numericEnv('RIDE_DISPATCH_BATCH_SIZE', 3, {
    min: 1,
    max: 20,
    integer: true,
  }),
  requestExpiryMinutes: numericEnv('RIDE_REQUEST_EXPIRY_MIN', 5, { min: 1 }),
  pickupGeofenceMeters: numericEnv('RIDE_PICKUP_GEOFENCE_M', 100, { min: 10 }),
  dropGeofenceMeters: numericEnv('RIDE_DROP_GEOFENCE_M', 100, { min: 10 }),
  arrivalMaxAccuracyMeters: numericEnv('RIDE_ARRIVAL_MAX_ACCURACY_M', 30, { min: 1 }),
  arrivalRequiredFixes: numericEnv('RIDE_ARRIVAL_REQUIRED_FIXES', 3, { min: 1, integer: true }),
  arrivalMaxFixAgeMs: numericEnv('RIDE_ARRIVAL_MAX_FIX_AGE_MS', 15000, { min: 1000 }),
  arrivalMinFixSpacingMs: numericEnv('RIDE_ARRIVAL_MIN_FIX_SPACING_MS', 2000, { min: 1 }),
  manualArrivalFixMaxAgeMs: numericEnv('RIDE_MANUAL_ARRIVAL_FIX_MAX_AGE_MS', 120_000, {
    min: 5_000,
  }),
  dispatchMaxRounds: numericEnv('RIDE_DISPATCH_MAX_ROUNDS', 5, { min: 1, integer: true }),
  dispatchMaxAttemptedDrivers: numericEnv('RIDE_DISPATCH_MAX_ATTEMPTED_DRIVERS', 20, {
    min: 1,
    integer: true,
  }),
  maxConcurrentOffersPerDriver: numericEnv('RIDE_MAX_CONCURRENT_OFFERS_PER_DRIVER', 5, {
    min: 1,
    max: 20,
    integer: true,
  }),
  driverNearbyMeters: numericEnv('RIDE_DRIVER_NEARBY_M', 500, { min: 50 }),
  distanceNoiseFloorMeters: numericEnv('RIDE_DISTANCE_NOISE_FLOOR_M', 20, { min: 0 }),
  distanceMaxAccuracyMeters: numericEnv('RIDE_DISTANCE_MAX_ACCURACY_M', 50, { min: 1 }),
  cancellationGraceMinutes: numericEnv('RIDE_CANCELLATION_GRACE_MIN', 2, { min: 0 }),
  defaultCancellationFee: numericEnv('RIDE_DEFAULT_CANCELLATION_FEE', 50, { min: 0 }),
  scheduledMinLeadMinutes: numericEnv('RIDE_SCHEDULED_MIN_LEAD_MIN', 30, { min: 0 }),
  scheduledMaxAdvanceDays: numericEnv('RIDE_SCHEDULED_MAX_ADVANCE_DAYS', 7, {
    min: 1,
    max: 30,
    integer: true,
  }),
  legacyAutoPickupArrivalEnabled: process.env.RIDE_LEGACY_AUTO_PICKUP_ARRIVAL !== 'false',
  shareBaseUrl: (process.env.RIDE_SHARE_BASE_URL ?? 'https://zaroorat.app/track').replace(
    /\/+$/,
    '',
  ),
  shareTokenTtlHours: numericEnv('RIDE_SHARE_TOKEN_TTL_HOURS', 12, { min: 1 }),
});
