import { geoConfig } from '@config/geo';
import { logger } from '@shared/logger/index.js';
import { H3Provider } from '../providers/h3.provider.js';
import { PostgisProvider } from '../providers/postgis.provider.js';
import { RedisGeoProvider } from '../providers/redis-geo.provider.js';
import { CoordinateService } from './coordinate.service.js';
import { GeoMetrics } from '../metrics/location.metrics.js';
import type {
  Coordinate,
  DriverPosition,
  NearbyDriver,
  NearbyDriversResult,
  NearbySearch,
} from '../types/geo.types.js';
import { isValidCoordinate } from '../utils/coordinate.util.js';

function normalizeAngle(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return ((value % 360) + 360) % 360;
}

function sanitizeDrivers(drivers: readonly NearbyDriver[], freshAfter: Date): NearbyDriver[] {
  const seen = new Set<string>();
  const valid: NearbyDriver[] = [];
  for (const d of drivers) {
    if (!d || typeof d.driverId !== 'string' || !d.driverId.trim() || seen.has(d.driverId)) {
      continue;
    }
    if (!isValidCoordinate(d.latitude, d.longitude) || (d.latitude === 0 && d.longitude === 0)) {
      continue;
    }
    if (d.recordedAt != null) {
      if (!(d.recordedAt instanceof Date) || Number.isNaN(d.recordedAt.getTime())) continue;
      if (d.recordedAt < freshAfter) continue;
    }
    seen.add(d.driverId);
    valid.push({
      ...d,
      distanceMeters: Number.isFinite(d.distanceMeters) ? Math.max(0, d.distanceMeters) : 0,
      heading: normalizeAngle(d.heading),
      bearing: normalizeAngle(d.bearing),
    });
  }
  return valid;
}
type CandidateLookup =
  | {
      available: true;
      driverIds: string[];
    }
  | {
      available: false;
      reason: string;
    };
export class NearbyDriverService {
  constructor(
    private readonly h3Provider: H3Provider,
    private readonly postgisProvider: PostgisProvider,
    private readonly redisGeoProvider: RedisGeoProvider,
    private readonly coordinateService: CoordinateService,
    private readonly geoMetrics: GeoMetrics,
  ) {}
  async find(search: NearbySearch): Promise<NearbyDriversResult> {
    const origin = this.coordinateService.normalize(search.origin);
    const radiusMeters = this.coordinateService.assertRadius(
      search.radiusMeters ?? geoConfig.searchRadiusMeters,
    );
    const limit = search.limit ?? geoConfig.maxCandidates;
    const freshAfter = new Date(Date.now() - geoConfig.candidateStalenessSeconds * 1000);
    const vehicleFilter = {
      ...(search.vehicleTypeId ? { vehicleTypeId: search.vehicleTypeId } : {}),
      ...(search.vehicleTypeCode ? { vehicleTypeCode: search.vehicleTypeCode } : {}),
    };
    const hasVehicleFilter = !!(search.vehicleTypeId || search.vehicleTypeCode);
    this.geoMetrics.nearbyRequested({ scope: 'nearby_drivers' });
    const lookup = await this.candidatesFromLiveStore(origin, radiusMeters);
    if (lookup.available && lookup.driverIds.length === 0) {
      // Live H3 index is healthy but empty for these cells. Still check PostGIS
      // for recently recorded positions — Redis cell membership can lag a write
      // or miss a driver who sits just outside the H3 ring while inside the radius.
      const freshDrivers = await this.postgisProvider.findNearbyDrivers({
        origin,
        radiusMeters,
        freshAfter,
        limit,
        perVehicleTypeLimit: search.perVehicleTypeLimit,
        ...vehicleFilter,
      });
      if (freshDrivers.length === 0) {
        this.geoMetrics.noLiveCandidates({ result: 'no_live_candidates' });
        return { outcome: 'no-live-candidates' };
      }
      const sanitizedFresh = sanitizeDrivers(freshDrivers, freshAfter);
      if (sanitizedFresh.length === 0) {
        this.geoMetrics.noLiveCandidates({ result: 'no_live_candidates' });
        return { outcome: 'no-live-candidates' };
      }
      this.geoMetrics.nearbyCandidates(sanitizedFresh.length, { result: 'degraded' });
      this.geoMetrics.postgisFallback({ reason: 'live_index_empty' });
      return { outcome: 'degraded', drivers: sanitizedFresh };
    }
    const drivers = sanitizeDrivers(
      await this.postgisProvider.findNearbyDrivers({
        origin,
        radiusMeters,
        freshAfter,
        limit,
        perVehicleTypeLimit: search.perVehicleTypeLimit,
        ...(lookup.available ? { driverIds: lookup.driverIds } : {}),
        ...vehicleFilter,
      }),
      freshAfter,
    );
    // Live index may contain other categories only. If we filtered by vehicle type
    // and got nothing, widen to PostGIS without the Redis id allow-list.
    if (drivers.length === 0 && hasVehicleFilter && lookup.available) {
      const freshDrivers = sanitizeDrivers(
        await this.postgisProvider.findNearbyDrivers({
          origin,
          radiusMeters,
          freshAfter,
          limit,
          perVehicleTypeLimit: search.perVehicleTypeLimit,
          ...vehicleFilter,
        }),
        freshAfter,
      );
      if (freshDrivers.length > 0) {
        this.geoMetrics.nearbyCandidates(freshDrivers.length, { result: 'degraded' });
        this.geoMetrics.postgisFallback({ reason: 'vehicle_type_mismatch_in_live_index' });
        return { outcome: 'degraded', drivers: freshDrivers };
      }
    }
    this.geoMetrics.nearbyCandidates(drivers.length, {
      result: lookup.available ? 'ok' : 'degraded',
    });
    return lookup.available ? { outcome: 'ok', drivers } : { outcome: 'degraded', drivers };
  }
  async recordPosition(position: {
    driverId: string;
    latitude: number;
    longitude: number;
    recordedAt?: Date;
    heading?: number | null;
    bearing?: number | null;
    speedKmh?: number | null;
    accuracyMeters?: number | null;
    fixId?: string | null;
    trackingSessionId?: string | null;
    sequence?: number | null;
  }): Promise<DriverPosition> {
    const coordinate = this.coordinateService.normalize(position);
    const resolved: DriverPosition = {
      driverId: position.driverId,
      ...coordinate,
      h3Cell: this.h3Provider.cellFor(coordinate),
      updatedAt: position.recordedAt ?? new Date(),
      ...(position.heading !== undefined ? { heading: position.heading } : {}),
      ...(position.bearing !== undefined ? { bearing: position.bearing } : {}),
      ...(position.speedKmh !== undefined ? { speedKmh: position.speedKmh } : {}),
      ...(position.accuracyMeters !== undefined ? { accuracyMeters: position.accuracyMeters } : {}),
      ...(position.fixId !== undefined ? { fixId: position.fixId } : {}),
      ...(position.trackingSessionId !== undefined
        ? { trackingSessionId: position.trackingSessionId }
        : {}),
      ...(position.sequence !== undefined ? { sequence: position.sequence } : {}),
    };
    try {
      if (await this.redisGeoProvider.setPosition(resolved)) {
        this.geoMetrics.positionRecorded({ driverId: resolved.driverId });
      } else {
        this.geoMetrics.positionRejectedStale({ driverId: resolved.driverId });
      }
    } catch (err) {
      this.geoMetrics.redisError({ scope: 'record_position' });
      logger.warn(
        { err, driverId: resolved.driverId },
        '[geo] live position store unavailable; PostGIS remains authoritative',
      );
    }
    return resolved;
  }
  async forgetPosition(driverId: string): Promise<void> {
    try {
      await this.redisGeoProvider.removePosition(driverId);
    } catch (err) {
      this.geoMetrics.redisError({ scope: 'forget_position' });
      logger.warn({ err, driverId }, '[geo] could not clear live position');
    }
  }
  async livePosition(driverId: string): Promise<DriverPosition | null> {
    try {
      return await this.redisGeoProvider.getPosition(driverId);
    } catch (err) {
      this.geoMetrics.redisError({ scope: 'read_position' });
      logger.warn({ err, driverId }, '[geo] live position read failed');
      return null;
    }
  }
  private async candidatesFromLiveStore(
    origin: Coordinate,
    radiusMeters: number,
  ): Promise<CandidateLookup> {
    try {
      const cells = this.h3Provider.cellsCovering(origin, radiusMeters);
      return { available: true, driverIds: await this.redisGeoProvider.driversInCells(cells) };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.geoMetrics.redisError({ scope: 'candidate_lookup' });
      this.geoMetrics.postgisFallback({ reason: 'live_store_error' });
      logger.error(
        { err, radiusMeters },
        '[geo] live candidate lookup failed; falling back to the bounded PostGIS radius query',
      );
      return { available: false, reason };
    }
  }
}
