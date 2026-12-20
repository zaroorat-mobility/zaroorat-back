import { logger } from '@shared/logger/index.js';
import type { RedisService } from '@core/cache/RedisService.js';
import { RedisKeys } from '@core/cache/keys.js';
import { MapProviderService } from '../business-services/map-provider.service.js';
import type { MapProviderName } from '@modules/admin/system-settings/map/types/map-settings.types.js';
import type { Coordinate } from '../types/geo.types.js';
import { geoConfig } from '@config';

export interface ActiveRouteTarget {
  legType: 'PICKUP' | 'DROP';
  destinationVersion: number;
  latitude: number;
  longitude: number;
  waypoints?: Coordinate[];
}

export interface RideEtaSnapshot {
  rideId: string;
  driverId?: string | null;
  destinationType: 'PICKUP' | 'DROP';
  legType?: 'PICKUP' | 'DROP';
  navigationPhase?: 'TO_PICKUP' | 'TO_DROP';
  routeVersion?: number;
  destinationVersion?: number;
  epoch?: number;
  origin?: Coordinate | null;
  activeTarget?: ActiveRouteTarget;
  remainingDistanceMeters: number;
  remainingDurationSeconds: number;
  encodedPolyline?: string | null;
  routePath?: Coordinate[] | null;
  source?: 'google_routes' | 'driver_nav_sdk' | 'cached';
  providerName: string;
  stale: boolean;
  computedAt: string;
}

interface EtaCacheEntry {
  snapshot: RideEtaSnapshot;
  epoch: number;
  lastComputedAtMs: number;
  lastOrigin: Coordinate;
}

export interface LegEtaQuery {
  rideId: string;
  legType: 'PICKUP' | 'DROP' | null;
  driverId?: string | null;
  destinationVersion?: number | null;
  activeTarget?: Coordinate | null;
  waypoints?: readonly Coordinate[];
}

/// The cache is per-instance soft state backed by cross-instance Redis epochs/snapshots:
/// losing an entry costs one provider call, while epoch bumps reject stale in-flight or
/// cross-instance cached pickup geometry after arrival, OTP start, stop updates, or destination edits.
const ETA_CACHE_IDLE_MS = 10 * 60_000;
const DESTINATION_VERSION_TTL_SECONDS = 24 * 60 * 60;
const ETA_EPOCH_TTL_SECONDS = 24 * 60 * 60;
const ETA_SNAPSHOT_TTL_SECONDS = 10 * 60;
const TARGET_MATCH_TOLERANCE_METERS = 25;

function sameCoord(a: Coordinate, b: Coordinate): boolean {
  return haversineMeters(a, b) <= TARGET_MATCH_TOLERANCE_METERS;
}

function waypointsMatch(
  a?: readonly Coordinate[] | null,
  b?: readonly Coordinate[] | null,
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  return listA.every((pt, idx) => sameCoord(pt, listB[idx]!));
}

function targetMatchesQuery(
  snapshot: RideEtaSnapshot,
  query: {
    rideId: string;
    legType: 'PICKUP' | 'DROP';
    driverId?: string | null | undefined;
    destinationVersion?: number | null | undefined;
    activeTarget?: Coordinate | null | undefined;
    waypoints?: readonly Coordinate[] | undefined;
  },
): boolean {
  if (snapshot.rideId !== query.rideId) return false;
  if ((snapshot.legType ?? snapshot.destinationType) !== query.legType) return false;
  if (query.driverId && snapshot.driverId && snapshot.driverId !== query.driverId) {
    return false;
  }
  if (
    query.destinationVersion != null &&
    (snapshot.destinationVersion ?? 1) !== query.destinationVersion
  ) {
    return false;
  }
  if (query.activeTarget && snapshot.activeTarget) {
    if (!sameCoord(snapshot.activeTarget, query.activeTarget)) return false;
    if (
      query.waypoints !== undefined &&
      !waypointsMatch(snapshot.activeTarget.waypoints, query.waypoints)
    ) {
      return false;
    }
  }
  return true;
}

export class RideEtaService {
  private readonly cache = new Map<string, EtaCacheEntry>();
  private readonly destinationVersions = new Map<string, number>();
  private readonly routeVersions = new Map<string, number>();
  private readonly etaEpochs = new Map<string, number>();
  private lastSweepAtMs = 0;

  constructor(
    private readonly mapProviderService: MapProviderService,
    private readonly redisService?: RedisService,
  ) {}

  private sweep(now: number): void {
    if (now - this.lastSweepAtMs < ETA_CACHE_IDLE_MS) return;
    this.lastSweepAtMs = now;
    for (const [rideId, entry] of this.cache) {
      if (now - entry.lastComputedAtMs >= ETA_CACHE_IDLE_MS) this.cache.delete(rideId);
    }
  }

  getDestinationVersion(rideId: string): number {
    return this.destinationVersions.get(rideId) ?? 1;
  }

  async resolveDestinationVersion(rideId: string): Promise<number> {
    const cached = this.destinationVersions.get(rideId);
    if (this.redisService?.provider?.client) {
      try {
        const raw = await this.redisService.provider.client.get(`ride:dest_version:${rideId}`);
        const parsed = raw ? Number(raw) : NaN;
        if (Number.isInteger(parsed) && parsed >= 1) {
          const best = cached ? Math.max(cached, parsed) : parsed;
          this.destinationVersions.set(rideId, best);
          return best;
        }
      } catch {
        // Fallback cleanly to in-memory version when Redis is unavailable.
      }
    }
    return cached ?? 1;
  }

  async bumpDestinationVersion(rideId: string): Promise<number> {
    const nextLocal = (await this.resolveDestinationVersion(rideId)) + 1;
    let resolved = nextLocal;
    if (this.redisService?.provider?.client) {
      try {
        const key = `ride:dest_version:${rideId}`;
        await this.redisService.provider.client.set(
          key,
          '1',
          'EX',
          DESTINATION_VERSION_TTL_SECONDS,
          'NX',
        );
        const incremented = await this.redisService.provider.client.incr(key);
        await this.redisService.provider.client.expire(key, DESTINATION_VERSION_TTL_SECONDS);
        resolved = Math.max(nextLocal, Number(incremented) || nextLocal);
      } catch {
        resolved = nextLocal;
      }
    }
    this.destinationVersions.set(rideId, resolved);
    await this.invalidateRide(rideId);
    return resolved;
  }

  /// Advances cached & Redis destinationVersion to at least `minimumVersion`
  /// so outbox events carrying a pre-committed `plannedVersion` stay in lockstep
  /// with ETA cache invalidation across instances.
  async setMinimumDestinationVersion(rideId: string, minimumVersion: number): Promise<number> {
    const target = Number.isInteger(minimumVersion) && minimumVersion >= 1 ? minimumVersion : 1;
    const current = await this.resolveDestinationVersion(rideId);
    const resolved = Math.max(current, target);
    if (this.redisService?.provider?.client) {
      try {
        await this.redisService.provider.client.set(
          `ride:dest_version:${rideId}`,
          String(resolved),
          'EX',
          DESTINATION_VERSION_TTL_SECONDS,
        );
      } catch {
        // Fallback to local map when Redis is unavailable.
      }
    }
    this.destinationVersions.set(rideId, resolved);
    await this.invalidateRide(rideId);
    return resolved;
  }

  async resolveEtaEpoch(rideId: string): Promise<number> {
    const local = this.etaEpochs.get(rideId) ?? 0;
    const client = this.redisService?.provider?.client;
    if (client) {
      try {
        const raw = await client.get(RedisKeys.rideEtaEpoch(rideId));
        const parsed = raw ? Number(raw) : NaN;
        if (Number.isInteger(parsed) && parsed >= 0) {
          const best = Math.max(local, parsed);
          this.etaEpochs.set(rideId, best);
          return best;
        }
      } catch {
        // Fall back cleanly to local epoch when Redis is unavailable.
      }
    }
    return local;
  }

  /// Invalidates both process-local cache and cross-instance Redis ETA snapshots,
  /// bumping an atomic epoch token so any already in-flight `getDirections` call
  /// will be rejected before writing back to cache or emitting events.
  async invalidateRide(rideId: string, _reason?: string): Promise<number> {
    this.cache.delete(rideId);
    const nextLocal = (this.etaEpochs.get(rideId) ?? 0) + 1;
    let resolved = nextLocal;
    const client = this.redisService?.provider?.client;
    if (client) {
      try {
        const epochKey = RedisKeys.rideEtaEpoch(rideId);
        const incremented = await client.incr(epochKey);
        await client.expire(epochKey, ETA_EPOCH_TTL_SECONDS);
        await client.del(RedisKeys.rideEtaSnapshot(rideId));
        resolved = Math.max(nextLocal, Number(incremented) || nextLocal);
      } catch {
        resolved = nextLocal;
      }
    }
    this.etaEpochs.set(rideId, resolved);
    return resolved;
  }

  private bumpRouteVersion(rideId: string): number {
    const next = (this.routeVersions.get(rideId) ?? 0) + 1;
    this.routeVersions.set(rideId, next);
    return next;
  }

  getEta(rideId: string): RideEtaSnapshot | null {
    const entry = this.cache.get(rideId);
    if (!entry) return null;
    const currentEpoch = this.etaEpochs.get(rideId) ?? 0;
    if (entry.epoch !== currentEpoch) {
      this.cache.delete(rideId);
      return null;
    }
    return entry.snapshot;
  }

  async getEtaForLeg(query: LegEtaQuery): Promise<RideEtaSnapshot | null> {
    if (!query.legType) return null;
    const currentEpoch = await this.resolveEtaEpoch(query.rideId);
    const localEntry = this.cache.get(query.rideId);
    if (localEntry) {
      if (
        localEntry.epoch === currentEpoch &&
        targetMatchesQuery(localEntry.snapshot, { ...query, legType: query.legType })
      ) {
        return localEntry.snapshot;
      }
      if (localEntry.epoch !== currentEpoch) {
        this.cache.delete(query.rideId);
      }
    }

    const client = this.redisService?.provider?.client;
    if (client) {
      try {
        const raw = await client.get(RedisKeys.rideEtaSnapshot(query.rideId));
        if (raw) {
          const parsed = JSON.parse(raw) as { epoch?: number; snapshot?: RideEtaSnapshot } | null;
          if (
            parsed?.snapshot &&
            (parsed.epoch ?? 0) === currentEpoch &&
            targetMatchesQuery(parsed.snapshot, { ...query, legType: query.legType })
          ) {
            return parsed.snapshot;
          }
        }
      } catch {
        // Ignore Redis parse/read failures; next GPS frame refreshes cleanly.
      }
    }
    return null;
  }

  async refreshEta(input: {
    rideId: string;
    driverId?: string | null;
    driverPosition: Coordinate;
    destination: Coordinate;
    waypoints?: readonly Coordinate[];
    destinationType?: 'PICKUP' | 'DROP';
    destinationVersion?: number;
    pinnedProvider?: MapProviderName;
    travelMode?: 'DRIVE' | 'TWO_WHEELER';
    navProgress?: {
      remainingMeters: number;
      remainingSeconds: number;
      legType?: 'PICKUP' | 'DROP';
      destinationVersion?: number;
    } | null;
  }): Promise<RideEtaSnapshot | null> {
    const destinationType = input.destinationType ?? 'DROP';
    const [startEpoch, resolvedDestVer] = await Promise.all([
      this.resolveEtaEpoch(input.rideId),
      input.destinationVersion !== undefined
        ? Promise.resolve(input.destinationVersion)
        : this.resolveDestinationVersion(input.rideId),
    ]);
    const destinationVersion = resolvedDestVer;
    const waypoints = (input.waypoints ?? []).filter(
      (pt) => Number.isFinite(pt.latitude) && Number.isFinite(pt.longitude),
    );
    const previous = this.cache.get(input.rideId);
    const now = Date.now();
    this.sweep(now);

    const navMatches =
      input.navProgress != null &&
      Number.isFinite(input.navProgress.remainingMeters) &&
      Number.isFinite(input.navProgress.remainingSeconds) &&
      input.navProgress.remainingMeters >= 0 &&
      input.navProgress.remainingSeconds >= 0 &&
      (input.navProgress.legType == null || input.navProgress.legType === destinationType) &&
      (input.navProgress.destinationVersion == null ||
        input.navProgress.destinationVersion === destinationVersion);

    const previousMatches =
      previous != null &&
      previous.epoch === startEpoch &&
      targetMatchesQuery(previous.snapshot, {
        rideId: input.rideId,
        legType: destinationType,
        driverId: input.driverId,
        destinationVersion,
        activeTarget: input.destination,
        waypoints,
      });

    // One Directions call per ride at most every `etaRefreshMinIntervalMs`, and
    // only once the driver has moved; a driver who has not moved is re-checked
    // after `etaRefreshMaxIntervalMs`. Any change of leg, driver, active target,
    // remaining waypoints, or epoch invalidation recomputes immediately.
    if (previous && previousMatches) {
      const elapsed = now - previous.lastComputedAtMs;
      const movedEnough =
        haversineMeters(previous.lastOrigin, input.driverPosition) >=
        geoConfig.etaRefreshMinMovementMeters;
      const due =
        elapsed >= geoConfig.etaRefreshMaxIntervalMs ||
        (elapsed >= geoConfig.etaRefreshMinIntervalMs && movedEnough);
      if (!due) {
        if (navMatches && input.navProgress) {
          const updated: RideEtaSnapshot = {
            ...previous.snapshot,
            ...(input.driverId ? { driverId: input.driverId } : {}),
            legType: destinationType,
            navigationPhase: destinationType === 'PICKUP' ? 'TO_PICKUP' : 'TO_DROP',
            destinationVersion,
            epoch: startEpoch,
            origin: {
              latitude: input.driverPosition.latitude,
              longitude: input.driverPosition.longitude,
            },
            remainingDistanceMeters: Math.round(input.navProgress.remainingMeters),
            remainingDurationSeconds: Math.round(input.navProgress.remainingSeconds),
            source: 'driver_nav_sdk',
            stale: false,
            computedAt: new Date(now).toISOString(),
          };
          this.cache.set(input.rideId, {
            snapshot: updated,
            epoch: startEpoch,
            lastComputedAtMs: previous.lastComputedAtMs,
            lastOrigin: previous.lastOrigin,
          });
          await this.writeRedisSnapshot(input.rideId, startEpoch, updated);
          return updated;
        }
        return { ...previous.snapshot, stale: true };
      }
    }

    try {
      const travelMode = input.travelMode === 'TWO_WHEELER' ? 'TWO_WHEELER' : 'DRIVE';
      const route =
        waypoints.length > 0
          ? await this.mapProviderService.getDirections(
              input.driverPosition,
              input.destination,
              input.pinnedProvider,
              { intermediates: waypoints, travelMode },
            )
          : await this.mapProviderService.getDirections(
              input.driverPosition,
              input.destination,
              input.pinnedProvider,
              { travelMode },
            );

      // Guard against stale in-flight provider results after an epoch/leg/destination invalidation.
      const [endEpoch, latestDestVer] = await Promise.all([
        this.resolveEtaEpoch(input.rideId),
        input.destinationVersion !== undefined
          ? this.resolveDestinationVersion(input.rideId)
          : Promise.resolve(destinationVersion),
      ]);
      if (endEpoch !== startEpoch || latestDestVer !== destinationVersion) {
        logger.debug(
          {
            rideId: input.rideId,
            destinationType,
            startEpoch,
            endEpoch,
            destinationVersion,
            latestDestVer,
          },
          '[RideEtaService] discarded stale in-flight ETA result after invalidation',
        );
        return null;
      }

      const cleanPath = (route.path ?? []).filter(
        (pt) =>
          Number.isFinite(pt.latitude) &&
          Number.isFinite(pt.longitude) &&
          !(pt.latitude === 0 && pt.longitude === 0),
      );
      const isSyntheticTwoPointChord =
        cleanPath.length === 2 && haversineMeters(cleanPath[0]!, cleanPath[1]!) > 45;
      const hasEncodedPolyline = Boolean(route.encodedPolyline && route.encodedPolyline.trim());
      const validEncodedPolyline = !route.isSyntheticPath && hasEncodedPolyline;
      const validPathArray =
        !route.isSyntheticPath && cleanPath.length >= 2 && !isSyntheticTwoPointChord;
      const routeVersion = this.bumpRouteVersion(input.rideId);
      const activeTarget: ActiveRouteTarget = {
        legType: destinationType,
        destinationVersion,
        latitude: input.destination.latitude,
        longitude: input.destination.longitude,
        ...(waypoints.length > 0 ? { waypoints } : {}),
      };
      const snapshot: RideEtaSnapshot = {
        rideId: input.rideId,
        ...(input.driverId ? { driverId: input.driverId } : {}),
        destinationType,
        legType: destinationType,
        navigationPhase: destinationType === 'PICKUP' ? 'TO_PICKUP' : 'TO_DROP',
        routeVersion,
        destinationVersion,
        epoch: startEpoch,
        origin: {
          latitude: input.driverPosition.latitude,
          longitude: input.driverPosition.longitude,
        },
        activeTarget,
        remainingDistanceMeters: navMatches
          ? Math.round(input.navProgress!.remainingMeters)
          : route.distanceMeters,
        remainingDurationSeconds: navMatches
          ? Math.round(input.navProgress!.remainingSeconds)
          : route.durationSeconds,
        ...(validEncodedPolyline
          ? { encodedPolyline: route.encodedPolyline!.trim() }
          : { encodedPolyline: null }),
        ...(validPathArray ? { routePath: cleanPath } : { routePath: null }),
        source: navMatches ? 'driver_nav_sdk' : 'google_routes',
        providerName: route.providerName,
        stale: false,
        computedAt: new Date(now).toISOString(),
      };
      if (process.env.RIDE_ROUTE_DIAGNOSTICS === '1') {
        logger.info(
          {
            rideId: input.rideId,
            legType: destinationType,
            navigationPhase: snapshot.navigationPhase,
            routeSource: snapshot.source,
            origin: snapshot.origin,
            destination: {
              latitude: activeTarget.latitude,
              longitude: activeTarget.longitude,
            },
            waypointCount: waypoints.length,
            polylinePointCount: cleanPath.length,
            polylineStart: cleanPath[0] ?? null,
            polylineEnd: cleanPath[cleanPath.length - 1] ?? null,
            routeVersion,
            destinationVersion,
            computedAt: snapshot.computedAt,
          },
          '[route-diag] backend eta computed',
        );
      }
      this.cache.set(input.rideId, {
        snapshot,
        epoch: startEpoch,
        lastComputedAtMs: now,
        lastOrigin: input.driverPosition,
      });
      await this.writeRedisSnapshot(input.rideId, startEpoch, snapshot);
      return snapshot;
    } catch (err) {
      logger.warn({ err, rideId: input.rideId }, '[RideEtaService] ETA refresh failed');
      const endEpoch = await this.resolveEtaEpoch(input.rideId);
      if (previous && previousMatches && endEpoch === startEpoch) {
        if (navMatches && input.navProgress) {
          return {
            ...previous.snapshot,
            ...(input.driverId ? { driverId: input.driverId } : {}),
            legType: destinationType,
            destinationVersion,
            epoch: startEpoch,
            remainingDistanceMeters: Math.round(input.navProgress.remainingMeters),
            remainingDurationSeconds: Math.round(input.navProgress.remainingSeconds),
            source: 'driver_nav_sdk',
            stale: false,
            computedAt: new Date(now).toISOString(),
          };
        }
        return { ...previous.snapshot, stale: true };
      }
      return null;
    }
  }

  private async writeRedisSnapshot(
    rideId: string,
    epoch: number,
    snapshot: RideEtaSnapshot,
  ): Promise<void> {
    const client = this.redisService?.provider?.client;
    if (!client) return;
    try {
      await client.set(
        RedisKeys.rideEtaSnapshot(rideId),
        JSON.stringify({ epoch, snapshot }),
        'EX',
        ETA_SNAPSHOT_TTL_SECONDS,
      );
    } catch {
      // Redis snapshot mirroring is fail-open; local cache + epoch guard remain active.
    }
  }

  async forget(rideId: string): Promise<void> {
    await this.invalidateRide(rideId, 'forget');
    this.destinationVersions.delete(rideId);
    this.routeVersions.delete(rideId);
  }
}

function haversineMeters(a: Coordinate, b: Coordinate): number {
  const R = 6371e3;
  const φ1 = (a.latitude * Math.PI) / 180;
  const φ2 = (b.latitude * Math.PI) / 180;
  const Δφ = ((b.latitude - a.latitude) * Math.PI) / 180;
  const Δλ = ((b.longitude - a.longitude) * Math.PI) / 180;
  const x =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
