import { logger } from '@shared/logger/index.js';
import { rideConfig } from '@config';
import { haversineMeters } from '@modules/location/utils/coordinate.util.js';
import { RedisKeys } from '@core/cache/keys.js';
import type { RedisService } from '@core/cache/RedisService.js';
import type { PlatformConfigResolver } from '@modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import { resolveArrivalAndNearbyPolicy } from '@modules/drivers/services/location/location-pipeline.util.js';
import type { RideRepository } from '../../repositories/ride.repository.js';
import type { LifecycleService } from '../lifecycle/lifecycle.service.js';

export interface LocationFixInput {
  driverId: string;
  latitude: number;
  longitude: number;
  accuracyMeters?: number | null | undefined;
  isMockLocation?: boolean | undefined;
  recordedAt?: Date | string | number | null | undefined;
  arrivalMode?: 'manual' | 'auto' | undefined;
}

export interface ArrivalEvaluationResult {
  evaluated: boolean;
  target?: 'pickup' | 'drop';
  distanceMeters?: number;
  requiredMeters?: number;
  consecutiveFixes?: number;
  eligible?: boolean;
  transitioned?: boolean;
  reason?: string;
}

export class ArrivalDetectionService {
  constructor(
    private readonly rideRepository: RideRepository,
    private readonly lifecycleService: LifecycleService,
    private readonly redisService: RedisService,
    private readonly platformConfigResolver?: PlatformConfigResolver,
  ) {}

  async evaluateFix(input: LocationFixInput, now = Date.now()): Promise<ArrivalEvaluationResult> {
    const policy = await resolveArrivalAndNearbyPolicy(this.platformConfigResolver);

    // 1. Reject mock locations
    if (input.isMockLocation) {
      return { evaluated: false, reason: 'MOCK_LOCATION' };
    }

    // 2. Reject missing or invalid accuracy
    if (input.accuracyMeters == null || !Number.isFinite(Number(input.accuracyMeters))) {
      return { evaluated: false, reason: 'MISSING_ACCURACY' };
    }

    // 3. Reject low-accuracy fixes beyond allowed threshold
    if (Number(input.accuracyMeters) > policy.arrivalMaxAccuracyMeters) {
      return { evaluated: false, reason: 'LOW_ACCURACY' };
    }

    // 4. Reject stale or future fixes
    if (input.recordedAt != null) {
      const recordedAtMs =
        input.recordedAt instanceof Date
          ? input.recordedAt.getTime()
          : typeof input.recordedAt === 'number'
            ? input.recordedAt
            : Date.parse(input.recordedAt);

      if (Number.isNaN(recordedAtMs)) {
        return { evaluated: false, reason: 'INVALID_TIMESTAMP' };
      }
      if (now - recordedAtMs > policy.arrivalMaxFixAgeMs) {
        return { evaluated: false, reason: 'STALE_FIX' };
      }
      if (recordedAtMs > now + policy.arrivalMaxFixAgeMs) {
        return { evaluated: false, reason: 'FUTURE_FIX' };
      }
    }

    // 5. Find active ride for driver
    const ride = await this.rideRepository.findActiveByDriver(input.driverId);
    if (!ride) {
      return { evaluated: false, reason: 'NO_ACTIVE_RIDE' };
    }

    let target: 'pickup' | 'drop';
    let targetLat: number | null;
    let targetLng: number | null;
    let radiusMeters: number;

    const req = (
      ride as {
        request?: {
          pickupLat?: unknown;
          pickupLng?: unknown;
          dropLat?: unknown;
          dropLng?: unknown;
        };
      }
    ).request;

    if (ride.status === 'ACCEPTED' || ride.status === 'DRIVER_ARRIVING') {
      target = 'pickup';
      targetLat = req?.pickupLat != null ? Number(req.pickupLat) : null;
      targetLng = req?.pickupLng != null ? Number(req.pickupLng) : null;
      radiusMeters = policy.pickupGeofenceMeters;
    } else if (ride.status === 'IN_PROGRESS') {
      target = 'drop';
      targetLat = req?.dropLat != null ? Number(req.dropLat) : null;
      targetLng = req?.dropLng != null ? Number(req.dropLng) : null;
      radiusMeters = policy.dropGeofenceMeters;
    } else {
      return { evaluated: false, reason: 'STATUS_NOT_AWAITING_ARRIVAL' };
    }

    if (
      targetLat == null ||
      targetLng == null ||
      !Number.isFinite(targetLat) ||
      !Number.isFinite(targetLng)
    ) {
      return { evaluated: false, reason: 'MISSING_TARGET_COORDINATES' };
    }

    const distanceMeters = haversineMeters(input.latitude, input.longitude, targetLat, targetLng);
    const client = this.redisService.provider.client;
    const fixKey = RedisKeys.arrivalFixCount(ride.id, target);

    if (distanceMeters <= radiusMeters) {
      // One GPS reading reaches here more than once: a persisted socket frame is
      // evaluated by updateLocation and again by the stream, and the REST copy of
      // the same fix counts too. Without this, "3 fixes" could be 2 readings.
      const counted = await client.set(
        RedisKeys.arrivalFixSpacing(ride.id, target),
        '1',
        'PX',
        rideConfig.arrivalMinFixSpacingMs,
        'NX',
      );
      if (!counted) {
        return {
          evaluated: true,
          target,
          distanceMeters,
          requiredMeters: radiusMeters,
          transitioned: false,
          reason: 'DUPLICATE_FIX',
        };
      }
      const count = await client.incr(fixKey);
      await client.expire(fixKey, 300);

      if (count >= policy.arrivalRequiredFixes) {
        // Updated driver apps (arrivalMode === 'manual') explicitly tap "Arrived";
        // evaluate eligibility without auto-committing DRIVER_ARRIVED. Legacy driver builds
        // remain supported while rideConfig.legacyAutoPickupArrivalEnabled is active, and
        // destination arrival (target === 'drop') retains its automatic behavior.
        if (
          target === 'pickup' &&
          (input.arrivalMode === 'manual' || !rideConfig.legacyAutoPickupArrivalEnabled)
        ) {
          return {
            evaluated: true,
            target,
            distanceMeters,
            requiredMeters: radiusMeters,
            consecutiveFixes: count,
            eligible: true,
            transitioned: false,
            reason: 'ELIGIBLE_MANUAL_CONFIRM',
          };
        }

        const lockKey = RedisKeys.arrivalLock(ride.id, target);
        const lockAcquired = await client.set(lockKey, '1', 'EX', 60, 'NX');
        if (!lockAcquired) {
          return {
            evaluated: true,
            target,
            distanceMeters,
            requiredMeters: radiusMeters,
            consecutiveFixes: count,
            eligible: true,
            transitioned: false,
            reason: 'LOCKED',
          };
        }

        try {
          if (target === 'pickup') {
            await this.lifecycleService.markDriverArrived(ride.id, input.driverId);
          } else {
            await this.lifecycleService.markDriverArrivedAtDropoff(ride.id, input.driverId);
          }
          await client.del(fixKey);
          return {
            evaluated: true,
            target,
            distanceMeters,
            requiredMeters: radiusMeters,
            consecutiveFixes: count,
            eligible: true,
            transitioned: true,
          };
        } catch (err) {
          logger.warn(
            { err, rideId: ride.id, target },
            '[arrival-detection] could not transition arrival state',
          );
          return {
            evaluated: true,
            target,
            distanceMeters,
            requiredMeters: radiusMeters,
            consecutiveFixes: count,
            eligible: true,
            transitioned: false,
            reason: 'TRANSITION_ERROR',
          };
        }
      }

      return {
        evaluated: true,
        target,
        distanceMeters,
        requiredMeters: radiusMeters,
        consecutiveFixes: count,
        eligible: false,
        transitioned: false,
      };
    } else {
      await client.del(fixKey);
      return {
        evaluated: true,
        target,
        distanceMeters,
        requiredMeters: radiusMeters,
        consecutiveFixes: 0,
        eligible: false,
        transitioned: false,
        reason: 'OUT_OF_RADIUS',
      };
    }
  }
}
