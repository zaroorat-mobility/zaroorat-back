import { DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { Prisma } from '../../../generated/prisma';
import type { Coordinate, NearbyDriver } from '../types/geo.types.js';

interface NearbyRow {
  driver_id: string;
  latitude: string | number | null;
  longitude: string | number | null;
  distance_m: number;
  recorded_at: Date;
  heading: string | number | null;
  bearing: string | number | null;
  vehicle_type_id: string | null;
  vehicle_type_code: string | null;
  vehicle_type_icon?: string | null;
}

export interface NearbyDriverQuery {
  origin: Coordinate;
  radiusMeters: number;
  freshAfter: Date;
  limit: number;
  perVehicleTypeLimit?: number | undefined;
  driverIds?: readonly string[];
  vehicleTypeId?: string;
  vehicleTypeCode?: string;
}

export class PostgisProvider {
  constructor(private readonly db: DatabaseService) {}

  async findNearbyDrivers(
    query: NearbyDriverQuery,
    tx?: TransactionClient,
  ): Promise<NearbyDriver[]> {
    if (query.driverIds && query.driverIds.length === 0) return [];
    const client = tx ?? this.db.client;
    const point = this.pointSql(query.origin);
    const candidateFilter = query.driverIds
      ? Prisma.sql`AND dl."driver_id" IN (${Prisma.join(
          query.driverIds.map((id) => Prisma.sql`${id}::uuid`),
        )})`
      : Prisma.empty;
    const vehicleTypeFilter = query.vehicleTypeId
      ? Prisma.sql`AND v."vehicle_type_id" = ${query.vehicleTypeId}::uuid`
      : query.vehicleTypeCode
        ? Prisma.sql`AND UPPER(vt."code") = UPPER(${query.vehicleTypeCode})`
        : Prisma.empty;

    const perCategoryLimit =
      query.perVehicleTypeLimit &&
      query.perVehicleTypeLimit > 0 &&
      !query.vehicleTypeId &&
      !query.vehicleTypeCode
        ? Math.floor(query.perVehicleTypeLimit)
        : null;

    const rows = perCategoryLimit
      ? await client.$queryRaw<NearbyRow[]>`
          SELECT
            ranked."driver_id",
            ranked."latitude",
            ranked."longitude",
            ranked."distance_m",
            ranked."recorded_at",
            ranked."heading",
            ranked."bearing",
            ranked."vehicle_type_id",
            ranked."vehicle_type_code",
            ranked."vehicle_type_icon"
          FROM (
            SELECT
              dl."driver_id",
              dl."latitude",
              dl."longitude",
              ST_Distance(dl."location", ${point}) AS distance_m,
              dl."recorded_at",
              dl."heading",
              dl."bearing",
              vt."id" AS vehicle_type_id,
              vt."code" AS vehicle_type_code,
              vt."icon" AS vehicle_type_icon,
              ROW_NUMBER() OVER (
                PARTITION BY vt."id"
                ORDER BY ST_Distance(dl."location", ${point}) ASC
              ) AS category_rank
            FROM "driver_locations" dl
            INNER JOIN "drivers" d
              ON d."id" = dl."driver_id"
             AND d."verification_status" = 'VERIFIED'
             AND d."is_suspended" = false
             AND d."deleted_at" IS NULL
            INNER JOIN "driver_online_status" dos
              ON dos."driver_id" = dl."driver_id"
             AND dos."status" = 'ONLINE'
            INNER JOIN "vehicle_assignments" va
              ON va."driver_id" = dl."driver_id"
             AND va."status" = 'ACTIVE'
            INNER JOIN "vehicles" v
              ON v."id" = va."vehicle_id"
             AND v."is_active" = true
             AND v."verification_status" = 'VERIFIED'
            INNER JOIN "vehicle_types" vt
              ON vt."id" = v."vehicle_type_id"
             AND vt."is_active" = true
            WHERE ST_DWithin(dl."location", ${point}, ${query.radiusMeters})
              AND dl."recorded_at" >= ${query.freshAfter}
              AND dl."is_mock_location" = false
              AND dl."latitude" IS NOT NULL
              AND dl."longitude" IS NOT NULL
              AND NOT EXISTS (
                SELECT 1
                FROM "rides" r
                WHERE r."driver_id" = dl."driver_id"
                  AND r."status" IN (
                    'ACCEPTED',
                    'DRIVER_ARRIVING',
                    'DRIVER_ARRIVED',
                    'IN_PROGRESS',
                    'DRIVER_AT_DROPOFF'
                  )
              )
              ${candidateFilter}
          ) ranked
          WHERE ranked."category_rank" <= ${perCategoryLimit}
          ORDER BY ranked."distance_m" ASC
          LIMIT ${query.limit}
        `
      : await client.$queryRaw<NearbyRow[]>`
          SELECT
            dl."driver_id",
            dl."latitude",
            dl."longitude",
            ST_Distance(dl."location", ${point}) AS distance_m,
            dl."recorded_at",
            dl."heading",
            dl."bearing",
            vt."id" AS vehicle_type_id,
            vt."code" AS vehicle_type_code,
            vt."icon" AS vehicle_type_icon
          FROM "driver_locations" dl
          INNER JOIN "drivers" d
            ON d."id" = dl."driver_id"
           AND d."verification_status" = 'VERIFIED'
           AND d."is_suspended" = false
           AND d."deleted_at" IS NULL
          INNER JOIN "driver_online_status" dos
            ON dos."driver_id" = dl."driver_id"
           AND dos."status" = 'ONLINE'
          INNER JOIN "vehicle_assignments" va
            ON va."driver_id" = dl."driver_id"
           AND va."status" = 'ACTIVE'
          INNER JOIN "vehicles" v
            ON v."id" = va."vehicle_id"
           AND v."is_active" = true
           AND v."verification_status" = 'VERIFIED'
          INNER JOIN "vehicle_types" vt
            ON vt."id" = v."vehicle_type_id"
           AND vt."is_active" = true
          WHERE ST_DWithin(dl."location", ${point}, ${query.radiusMeters})
            AND dl."recorded_at" >= ${query.freshAfter}
            AND dl."is_mock_location" = false
            AND dl."latitude" IS NOT NULL
            AND dl."longitude" IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM "rides" r
              WHERE r."driver_id" = dl."driver_id"
                AND r."status" IN (
                  'ACCEPTED',
                  'DRIVER_ARRIVING',
                  'DRIVER_ARRIVED',
                  'IN_PROGRESS',
                  'DRIVER_AT_DROPOFF'
                )
            )
            ${candidateFilter}
            ${vehicleTypeFilter}
          ORDER BY distance_m ASC
          LIMIT ${query.limit}
        `;

    const seen = new Set<string>();
    const results: NearbyDriver[] = [];
    for (const row of rows) {
      if (!row.driver_id || seen.has(row.driver_id)) continue;
      const latitude = Number(row.latitude);
      const longitude = Number(row.longitude);
      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180 ||
        (latitude === 0 && longitude === 0)
      ) {
        continue;
      }
      if (!(row.recorded_at instanceof Date) || Number.isNaN(row.recorded_at.getTime())) {
        continue;
      }
      if (row.recorded_at < query.freshAfter) {
        continue;
      }
      const normalizeAngle = (val: string | number | null): number | null => {
        if (val == null) return null;
        const n = Number(val);
        return Number.isFinite(n) ? ((n % 360) + 360) % 360 : null;
      };
      seen.add(row.driver_id);
      results.push({
        driverId: row.driver_id,
        latitude,
        longitude,
        distanceMeters: Number.isFinite(Number(row.distance_m)) ? Number(row.distance_m) : 0,
        recordedAt: row.recorded_at,
        heading: normalizeAngle(row.heading),
        bearing: normalizeAngle(row.bearing),
        vehicleTypeId: row.vehicle_type_id,
        vehicleTypeCode: row.vehicle_type_code,
        vehicleTypeIcon: row.vehicle_type_icon ?? null,
      });
    }
    return results;
  }

  async distanceMeters(from: Coordinate, to: Coordinate, tx?: TransactionClient): Promise<number> {
    const client = tx ?? this.db.client;
    const rows = await client.$queryRaw<
      {
        distance_m: number;
      }[]
    >`
      SELECT ST_Distance(${this.pointSql(from)}, ${this.pointSql(to)}) AS distance_m
    `;
    return Number(rows[0]?.distance_m ?? 0);
  }

  async isWithin(
    from: Coordinate,
    to: Coordinate,
    radiusMeters: number,
    tx?: TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.db.client;
    const rows = await client.$queryRaw<
      {
        within: boolean;
      }[]
    >`
      SELECT ST_DWithin(${this.pointSql(from)}, ${this.pointSql(to)}, ${radiusMeters}) AS within
    `;
    return rows[0]?.within === true;
  }

  private pointSql(coordinate: Coordinate): Prisma.Sql {
    return Prisma.sql`ST_SetSRID(ST_MakePoint(${coordinate.longitude}, ${coordinate.latitude}), 4326)::geography`;
  }
}
