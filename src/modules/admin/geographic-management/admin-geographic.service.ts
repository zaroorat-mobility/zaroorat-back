import fs from 'node:fs';
import path from 'node:path';
import { DatabaseService } from '@core/database';
import type { ProviderClient } from '@core/database/index.js';
import { inForce } from '@modules/pricing/repositories/pricing-rule.repository.js';
import { uuidV7 } from '@shared/crypto';
import { recordAdminAction } from '../audit/index.js';
import { Prisma } from '../../../generated/prisma/index.js';
import type {
  CityCoverageMode,
  ServiceZoneType,
  StateDivisionType,
} from '../../../generated/prisma/index.js';
import {
  assertValidPolygon,
  assertZoneWithinCity,
  pointGeoJson,
  polygonGeoJson,
} from '@modules/location';
import type {
  CreateCityBody,
  CreateServiceZoneBody,
  CreateStateBody,
  UpdateCityBody,
  UpdateServiceZoneBody,
  UpdateStateBody,
} from './geo.schemas.js';
import {
  CityNotFoundError,
  GeographicConflictError,
  GeographicValidationError,
  ServiceZoneNotFoundError,
  StateNotFoundError,
} from './geographic.errors.js';
import {
  citySetupIssues,
  type CitySetupFacts,
  type FareLevel,
  type SetupIssue,
} from './city-setup.logic.js';

/// The subset of the client `syncZoneVehicleTypes` needs, so it can run either
/// standalone or inside a transaction handle.
type ZoneVehicleTypeWriter = Pick<ProviderClient, 'serviceZoneVehicleType'>;

/// The driver adapter reports a unique violation as `P2010` with the real cause
/// nested, because the insert goes through raw SQL rather than through Prisma's
/// query builder. Without unwrapping it, a duplicate zone code surfaced as a 500.
function isUniqueViolation(err: unknown): boolean {
  if (
    !(err instanceof Prisma.PrismaClientKnownRequestError) ||
    err.code !== 'P2010' ||
    typeof err.meta !== 'object' ||
    err.meta === null ||
    !('driverAdapterError' in err.meta)
  ) {
    return false;
  }
  const cause = (err.meta as { driverAdapterError?: { cause?: { kind?: string } } })
    .driverAdapterError?.cause;
  return cause?.kind === 'UniqueConstraintViolation';
}

interface DuplicateCityCandidate {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
}

function buildDuplicateCityError(
  existing: DuplicateCityCandidate,
  matchBy: 'code' | 'name',
): GeographicConflictError {
  const details = {
    existingCityId: existing.id,
    existingCityCode: existing.code,
    existingCityName: existing.name,
    isActive: existing.isActive,
    matchBy,
  };
  if (!existing.isActive) {
    return new GeographicConflictError(
      `City "${existing.name}" (${existing.code}) already exists and is currently Inactive. Edit or reactivate the existing city instead of creating a duplicate.`,
      'CITY_EXISTS_INACTIVE',
      details,
    );
  }
  return new GeographicConflictError(
    `City "${existing.name}" (${existing.code}) already exists and is currently Active.`,
    'CITY_ALREADY_EXISTS',
    details,
  );
}

/// A restricted zone exists to block, and one that blocks nothing looks enforced
/// while doing nothing.
function assertRestrictedBlocksSomething(
  zoneType: ServiceZoneType,
  allowsPickup: boolean,
  allowsDropoff: boolean,
): void {
  if (zoneType === 'RESTRICTED' && allowsPickup && allowsDropoff) {
    throw new GeographicValidationError('A restricted zone must block pickups, drop-offs, or both');
  }
}

const parseBoundary = (geoJson: string | null | undefined): number[][][] | null =>
  geoJson ? (JSON.parse(geoJson) as { coordinates: number[][][] }).coordinates : null;

export interface CountryDto {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
}

export interface StateDto {
  id: string;
  countryCode: string;
  code: string;
  name: string;
  nativeName: string | null;
  divisionType: StateDivisionType;
  lgdCode: number | null;
  isoCode: string | null;
  censusCode: string | null;
  isActive: boolean;
}

export interface CanonicalStateRecord {
  lgdCode: number;
  code: string;
  name: string;
  nativeName?: string | null;
  divisionType: StateDivisionType;
  isoCode: string;
  censusCode?: string | null;
}

export interface CanonicalDataset {
  metadata: {
    source: string;
    sourceUrl: string;
    standard: string;
    version: string;
    retrievedAt: string;
    countryCode: string;
    totalRecords: number;
    breakdown: {
      states: number;
      unionTerritories: number;
    };
  };
  records: CanonicalStateRecord[];
}

export type ReconcileActionType = 'CREATE' | 'UPDATE' | 'NO_OP' | 'EXTRA_IN_DB';

export interface ReconcileDiffItem {
  code: string;
  name: string;
  action: ReconcileActionType;
  reason?: string;
  stateId?: string;
  changes?: Record<string, { before: unknown; after: unknown }>;
  affectedCities?: number;
  canonical?: CanonicalStateRecord;
}

export interface ReconcileResultDto {
  countryCode: string;
  canonicalSource: {
    authority: string;
    version: string;
    publishedDate: string;
    totalStates: number;
    totalUnionTerritories: number;
    totalRecords: number;
  };
  mode: 'PREVIEW' | 'APPLY';
  applied: boolean;
  summary: {
    canonicalTotal: number;
    dbTotal: number;
    toCreate: number;
    toUpdate: number;
    unchanged: number;
    extraInDb: number;
    affectedCities: number;
  };
  details: ReconcileDiffItem[];
}

function loadIndiaLgdDataset(): CanonicalDataset {
  const candidatePaths = [
    path.resolve(process.cwd(), 'prisma/seed/reference/india-states-lgd.json'),
    path.resolve(__dirname, '../../../../prisma/seed/reference/india-states-lgd.json'),
    path.resolve(__dirname, '../../../prisma/seed/reference/india-states-lgd.json'),
  ];
  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      return JSON.parse(fs.readFileSync(candidate, 'utf-8')) as CanonicalDataset;
    }
  }
  throw new GeographicValidationError(
    'Canonical India LGD reference dataset file (india-states-lgd.json) not found',
  );
}

export interface CityListDto {
  id: string;
  code: string;
  name: string;
  state: string | null;
  stateId: string | null;
  country: string;
  isActive: boolean;
  hasBoundary: boolean;
  zoneCount: number;
  coverageMode: CityCoverageMode;
  maxSurgeMultiplier: number;
}

export interface CityDetailDto extends CityListDto {
  timezone: string;
  currency: string;
  launchedAt: string | null;
  center: { lng: number; lat: number } | null;
  boundary: number[][][] | null;
}

export interface ServiceZoneListDto {
  id: string;
  code: string;
  name: string;
  zoneType: ServiceZoneType;
  cityCode: string;
  cityId: string;
  isActive: boolean;
  allowsPickup: boolean;
  allowsDropoff: boolean;
  riderMessage: string | null;
  fareRuleCount: number;
}

export interface ServiceZoneDetailDto extends ServiceZoneListDto {
  boundary: number[][][];
  vehicleTypeIds: string[];
  vehicleTypeCodes: string[];
}

export interface CitySetupDto {
  area: { km2: number };
  coverageMode: CityCoverageMode;
  /// How much of the Operating Area a ride can start in, as a percentage.
  coveredPct: number;
  /// What active service and airport zones cover, whatever the setting, so the
  /// admin sees what switching to ZONES_ONLY would leave open before saving it.
  zonesCoveredPct: number;
  zones: { service: number; airport: number; restricted: number; surge: number };
  fares: Array<{ code: string; name: string; level: FareLevel }>;
  surgeActive: number;
  issues: SetupIssue[];
}

export class AdminGeographicService {
  constructor(private readonly databaseService: DatabaseService) {}

  async listCountries(): Promise<{ data: CountryDto[] }> {
    const rows = await this.databaseService.client.country.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    });
    return {
      data: rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        isActive: r.isActive,
      })),
    };
  }

  async listStates(options?: {
    countryCode?: string;
    divisionType?: StateDivisionType;
    activeOnly?: boolean;
  }): Promise<{ data: StateDto[] }> {
    const rows = await this.databaseService.client.state.findMany({
      where: {
        ...(options?.activeOnly ? { isActive: true } : {}),
        ...(options?.countryCode ? { country: { code: options.countryCode } } : {}),
        ...(options?.divisionType ? { divisionType: options.divisionType } : {}),
      },
      include: { country: true },
      orderBy: { name: 'asc' },
    });
    return {
      data: rows.map((r) => ({
        id: r.id,
        countryCode: r.country.code,
        code: r.code,
        name: r.name,
        nativeName: r.nativeName,
        divisionType: r.divisionType,
        lgdCode: r.lgdCode,
        isoCode: r.isoCode,
        censusCode: r.censusCode,
        isActive: r.isActive,
      })),
    };
  }

  async createState(body: CreateStateBody, actorId?: string): Promise<StateDto> {
    const country = await this.databaseService.client.country.findUnique({
      where: { code: body.countryCode },
    });
    if (!country) throw new GeographicValidationError(`Country ${body.countryCode} not found`);

    const codeUpper = body.code.toUpperCase();

    // If the state already exists in the canonical catalog (e.g. seeded as inactive), activate it
    const existing = await this.databaseService.client.state.findUnique({
      where: {
        countryId_code: {
          countryId: country.id,
          code: codeUpper,
        },
      },
      include: { country: true },
    });

    if (existing) {
      const before: StateDto = {
        id: existing.id,
        countryCode: existing.country.code,
        code: existing.code,
        name: existing.name,
        nativeName: existing.nativeName,
        divisionType: existing.divisionType,
        lgdCode: existing.lgdCode,
        isoCode: existing.isoCode,
        censusCode: existing.censusCode,
        isActive: existing.isActive,
      };

      return this.databaseService.transactionManager.execute(async (tx) => {
        const row = await tx.state.update({
          where: { id: existing.id },
          data: {
            isActive: body.isActive ?? true,
            ...(body.name ? { name: body.name } : {}),
            ...(body.nativeName !== undefined ? { nativeName: body.nativeName } : {}),
            ...(body.divisionType ? { divisionType: body.divisionType } : {}),
            ...(body.lgdCode !== undefined ? { lgdCode: body.lgdCode } : {}),
            ...(body.isoCode !== undefined ? { isoCode: body.isoCode } : {}),
            ...(body.censusCode !== undefined ? { censusCode: body.censusCode } : {}),
          },
          include: { country: true },
        });
        const dto: StateDto = {
          id: row.id,
          countryCode: row.country.code,
          code: row.code,
          name: row.name,
          nativeName: row.nativeName,
          divisionType: row.divisionType,
          lgdCode: row.lgdCode,
          isoCode: row.isoCode,
          censusCode: row.censusCode,
          isActive: row.isActive,
        };
        await recordAdminAction(tx, {
          actorId,
          action: 'UPDATE',
          entityType: 'state',
          entityId: row.id,
          summary: `Activated state ${row.code}`,
          before,
          after: dto,
        });
        return dto;
      });
    }

    try {
      const created = await this.databaseService.transactionManager.execute(async (tx) => {
        const row = await tx.state.create({
          data: {
            countryId: country.id,
            code: codeUpper,
            name: body.name,
            nativeName: body.nativeName ?? null,
            divisionType: body.divisionType ?? 'STATE',
            lgdCode: body.lgdCode ?? null,
            isoCode: body.isoCode ?? null,
            censusCode: body.censusCode ?? null,
            isActive: body.isActive ?? true,
          },
          include: { country: true },
        });
        const dto: StateDto = {
          id: row.id,
          countryCode: row.country.code,
          code: row.code,
          name: row.name,
          nativeName: row.nativeName,
          divisionType: row.divisionType,
          lgdCode: row.lgdCode,
          isoCode: row.isoCode,
          censusCode: row.censusCode,
          isActive: row.isActive,
        };
        await recordAdminAction(tx, {
          actorId,
          action: 'CREATE',
          entityType: 'state',
          entityId: row.id,
          summary: `Created state ${row.code}`,
          after: dto,
        });
        return dto;
      });
      return created;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = (err.meta?.target as string[]) || [];
        throw new GeographicConflictError(
          `A state with this ${target.join(', ') || 'code, name, or LGD code'} already exists in country ${body.countryCode}`,
        );
      }
      throw err;
    }
  }

  async updateState(id: string, body: UpdateStateBody, actorId?: string): Promise<StateDto> {
    const existing = await this.databaseService.client.state.findUnique({
      where: { id },
      include: { country: true },
    });
    if (!existing) throw new StateNotFoundError();

    if (body.isActive === false && existing.isActive) {
      const activeCityCount = await this.databaseService.client.city.count({
        where: { stateId: id, isActive: true },
      });
      if (activeCityCount > 0) {
        throw new GeographicConflictError(
          `Cannot deactivate state "${existing.name}" because it still has ${activeCityCount} active city/cities. Deactivate or reassign them first.`,
        );
      }
    }

    const before: StateDto = {
      id: existing.id,
      countryCode: existing.country.code,
      code: existing.code,
      name: existing.name,
      nativeName: existing.nativeName,
      divisionType: existing.divisionType,
      lgdCode: existing.lgdCode,
      isoCode: existing.isoCode,
      censusCode: existing.censusCode,
      isActive: existing.isActive,
    };

    try {
      return await this.databaseService.transactionManager.execute(async (tx) => {
        const updated = await tx.state.update({
          where: { id },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.nativeName !== undefined ? { nativeName: body.nativeName } : {}),
            ...(body.divisionType !== undefined ? { divisionType: body.divisionType } : {}),
            ...(body.lgdCode !== undefined ? { lgdCode: body.lgdCode } : {}),
            ...(body.isoCode !== undefined ? { isoCode: body.isoCode } : {}),
            ...(body.censusCode !== undefined ? { censusCode: body.censusCode } : {}),
            ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
          },
          include: { country: true },
        });

        if (body.name && body.name !== existing.name) {
          await tx.city.updateMany({
            where: { stateId: id },
            data: { state: body.name },
          });
        }

        const after: StateDto = {
          id: updated.id,
          countryCode: updated.country.code,
          code: updated.code,
          name: updated.name,
          nativeName: updated.nativeName,
          divisionType: updated.divisionType,
          lgdCode: updated.lgdCode,
          isoCode: updated.isoCode,
          censusCode: updated.censusCode,
          isActive: updated.isActive,
        };
        await recordAdminAction(tx, {
          actorId,
          action: 'UPDATE',
          entityType: 'state',
          entityId: id,
          summary: `Updated state ${after.code}`,
          before,
          after,
        });
        return after;
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = (err.meta?.target as string[]) || [];
        throw new GeographicConflictError(
          `A state with this ${target.join(', ') || 'code, name, or LGD code'} already exists in this country`,
        );
      }
      throw err;
    }
  }

  async reconcileStates(
    options: {
      countryCode: string;
      mode: 'PREVIEW' | 'APPLY';
      expectedVersion?: string | undefined;
    },
    actorId?: string,
  ): Promise<ReconcileResultDto> {
    const country = await this.databaseService.client.country.findUnique({
      where: { code: options.countryCode },
    });
    if (!country) {
      throw new GeographicValidationError(`Country ${options.countryCode} not found`);
    }

    if (options.countryCode !== 'IN') {
      throw new GeographicValidationError(
        `Canonical reference dataset is currently only available for country IN`,
      );
    }

    const canonicalData = loadIndiaLgdDataset();
    if (options.expectedVersion && options.expectedVersion !== canonicalData.metadata.version) {
      throw new GeographicValidationError(
        `Version mismatch: dataset version is "${canonicalData.metadata.version}", but expectedVersion was "${options.expectedVersion}"`,
      );
    }

    const dbStates = await this.databaseService.client.state.findMany({
      where: { countryId: country.id },
      include: {
        _count: {
          select: { cities: true },
        },
      },
      orderBy: { name: 'asc' },
    });

    const dbStateByCode = new Map<string, (typeof dbStates)[0]>();
    for (const s of dbStates) {
      dbStateByCode.set(s.code.toUpperCase(), s);
    }

    const canonicalCodeSet = new Set<string>();
    const details: ReconcileDiffItem[] = [];

    let toCreate = 0;
    let toUpdate = 0;
    let unchanged = 0;
    let affectedCitiesTotal = 0;

    for (const canonical of canonicalData.records) {
      canonicalCodeSet.add(canonical.code.toUpperCase());
      const existing = dbStateByCode.get(canonical.code.toUpperCase());

      if (!existing) {
        toCreate++;
        details.push({
          code: canonical.code,
          name: canonical.name,
          action: 'CREATE',
          reason: 'Official state/UT missing from database',
          canonical,
        });
        continue;
      }

      // Check differences
      const changes: Record<string, { before: unknown; after: unknown }> = {};
      if (existing.name !== canonical.name) {
        changes.name = { before: existing.name, after: canonical.name };
      }
      if ((existing.nativeName ?? null) !== (canonical.nativeName ?? null)) {
        changes.nativeName = {
          before: existing.nativeName ?? null,
          after: canonical.nativeName ?? null,
        };
      }
      if (existing.divisionType !== canonical.divisionType) {
        changes.divisionType = {
          before: existing.divisionType,
          after: canonical.divisionType,
        };
      }
      if (existing.lgdCode !== canonical.lgdCode) {
        changes.lgdCode = { before: existing.lgdCode, after: canonical.lgdCode };
      }
      if ((existing.isoCode ?? null) !== (canonical.isoCode ?? null)) {
        changes.isoCode = { before: existing.isoCode ?? null, after: canonical.isoCode ?? null };
      }
      if ((existing.censusCode ?? null) !== (canonical.censusCode ?? null)) {
        changes.censusCode = {
          before: existing.censusCode ?? null,
          after: canonical.censusCode ?? null,
        };
      }

      if (Object.keys(changes).length > 0) {
        toUpdate++;
        const affectedCities = changes.name ? existing._count.cities : 0;
        affectedCitiesTotal += affectedCities;
        details.push({
          code: canonical.code,
          name: canonical.name,
          action: 'UPDATE',
          stateId: existing.id,
          changes,
          affectedCities,
          canonical,
        });
      } else {
        unchanged++;
        details.push({
          code: canonical.code,
          name: canonical.name,
          action: 'NO_OP',
          stateId: existing.id,
        });
      }
    }

    // Check for extra states in DB not in canonical
    let extraInDb = 0;
    for (const existing of dbStates) {
      if (!canonicalCodeSet.has(existing.code.toUpperCase())) {
        extraInDb++;
        details.push({
          code: existing.code,
          name: existing.name,
          action: 'EXTRA_IN_DB',
          stateId: existing.id,
          reason: 'State exists in database but is not present in official GoI canonical reference',
          affectedCities: existing._count.cities,
        });
      }
    }

    const summary = {
      canonicalTotal: canonicalData.records.length,
      dbTotal: dbStates.length,
      toCreate,
      toUpdate,
      unchanged,
      extraInDb,
      affectedCities: affectedCitiesTotal,
    };

    const canonicalSource = {
      authority: canonicalData.metadata.source,
      version: canonicalData.metadata.version,
      publishedDate: canonicalData.metadata.retrievedAt,
      totalStates: canonicalData.metadata.breakdown.states,
      totalUnionTerritories: canonicalData.metadata.breakdown.unionTerritories,
      totalRecords: canonicalData.metadata.totalRecords,
    };

    if (options.mode === 'PREVIEW') {
      return {
        countryCode: options.countryCode,
        canonicalSource,
        mode: 'PREVIEW',
        applied: false,
        summary,
        details,
      };
    }

    // APPLY MODE
    await this.databaseService.transactionManager.execute(async (tx) => {
      for (const item of details) {
        if (item.action === 'CREATE' && item.canonical) {
          await tx.state.create({
            data: {
              countryId: country.id,
              code: item.canonical.code,
              name: item.canonical.name,
              nativeName: item.canonical.nativeName ?? null,
              divisionType: item.canonical.divisionType,
              lgdCode: item.canonical.lgdCode,
              isoCode: item.canonical.isoCode,
              censusCode: item.canonical.censusCode ?? null,
              isActive: true,
            },
          });
        } else if (item.action === 'UPDATE' && item.stateId && item.canonical) {
          await tx.state.update({
            where: { id: item.stateId },
            data: {
              name: item.canonical.name,
              nativeName: item.canonical.nativeName ?? null,
              divisionType: item.canonical.divisionType,
              lgdCode: item.canonical.lgdCode,
              isoCode: item.canonical.isoCode,
              censusCode: item.canonical.censusCode ?? null,
            },
          });
          if (item.changes?.name) {
            await tx.city.updateMany({
              where: { stateId: item.stateId },
              data: { state: item.canonical.name },
            });
          }
        }
      }

      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'state_reconciliation',
        entityId: country.id,
        summary: `Reconciled states for ${country.code}: created ${summary.toCreate}, updated ${summary.toUpdate}`,
        after: {
          summary,
          version: canonicalData.metadata.version,
        },
      });
    });

    return {
      countryCode: options.countryCode,
      canonicalSource,
      mode: 'APPLY',
      applied: true,
      summary,
      details,
    };
  }

  async listCities(options: {
    countryCode?: string;
    stateId?: string;
    activeOnly?: boolean;
  }): Promise<{ data: CityListDto[] }> {
    const rows = await this.databaseService.client.city.findMany({
      where: {
        ...(options.activeOnly ? { isActive: true } : {}),
        ...(options.stateId ? { stateId: options.stateId } : {}),
        ...(options.countryCode ? { country: options.countryCode } : {}),
      },
      include: {
        stateRef: true,
        zones: { select: { id: true } },
      },
      orderBy: { name: 'asc' },
    });

    if (rows.length === 0) {
      return { data: [] };
    }

    const idParams = rows.map((r) => Prisma.sql`${r.id}::uuid`);
    const boundaryFlags = await this.databaseService.client.$queryRaw<
      Array<{ id: string; has_boundary: boolean }>
    >`
      SELECT id, boundary IS NOT NULL AS has_boundary
      FROM cities
      WHERE id IN (${Prisma.join(idParams)})
    `;
    const hasBoundaryById = new Map(boundaryFlags.map((r) => [r.id, r.has_boundary]));

    return {
      data: rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        state: r.stateRef?.name ?? r.state,
        stateId: r.stateId,
        country: r.country,
        isActive: r.isActive,
        hasBoundary: hasBoundaryById.get(r.id) ?? false,
        zoneCount: r.zones.length,
        coverageMode: r.coverageMode,
        maxSurgeMultiplier: Number(r.maxSurgeMultiplier),
      })),
    };
  }

  /** Legacy promotions/fare list shape */
  async listActiveCityCatalog(): Promise<
    Array<{ id: string; code: string; name: string; state: string | null; isActive: boolean }>
  > {
    const { data } = await this.listCities({ activeOnly: true });
    return data.map((c) => ({
      id: c.id,
      code: c.code,
      name: c.name,
      state: c.state,
      isActive: c.isActive,
    }));
  }

  async getCityById(id: string): Promise<CityDetailDto> {
    const row = await this.databaseService.client.city.findUnique({
      where: { id },
      include: { stateRef: true, zones: { select: { id: true } } },
    });
    if (!row) throw new CityNotFoundError();

    const geo = await this.databaseService.client.$queryRaw<
      Array<{
        has_boundary: boolean;
        center_lng: number | null;
        center_lat: number | null;
        boundary: string | null;
      }>
    >`
      SELECT
        boundary IS NOT NULL AS has_boundary,
        ST_X(center::geometry) AS center_lng,
        ST_Y(center::geometry) AS center_lat,
        ST_AsGeoJSON(boundary::geometry) AS boundary
      FROM cities WHERE id = ${id}::uuid
    `;
    const g = geo[0];
    let boundary: number[][][] | null = null;
    if (g?.boundary) {
      const parsed = JSON.parse(g.boundary) as { coordinates: number[][][] };
      boundary = parsed.coordinates;
    }

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      state: row.stateRef?.name ?? row.state,
      stateId: row.stateId,
      country: row.country,
      isActive: row.isActive,
      hasBoundary: g?.has_boundary ?? false,
      zoneCount: row.zones.length,
      coverageMode: row.coverageMode,
      maxSurgeMultiplier: Number(row.maxSurgeMultiplier),
      timezone: row.timezone,
      currency: row.currency,
      launchedAt: row.launchedAt?.toISOString().slice(0, 10) ?? null,
      center:
        g?.center_lng != null && g?.center_lat != null
          ? { lng: g.center_lng, lat: g.center_lat }
          : null,
      boundary,
    };
  }

  /// FR-031. The row and its two PostGIS columns are one change.
  ///
  /// Prisma cannot write `geography` columns, so a city is created by a `create`
  /// followed by raw `UPDATE`s. Untransacted, a failure between them left a city
  /// row with no boundary — and if it was created active, an active city with no
  /// boundary is exactly the state FR-030 exists to prevent, reached by a path
  /// FR-030 does not guard.
  async createCity(body: CreateCityBody, actorId?: string): Promise<CityDetailDto> {
    const normalizedCode = body.code.trim().toUpperCase();
    const normalizedName = body.name.trim();

    await this.assertNoDuplicateCity({
      code: normalizedCode,
      name: normalizedName,
      stateId: body.stateId ?? null,
    });

    if (body.isActive && normalizedCode !== 'GLOBAL' && !body.boundary) {
      throw new GeographicValidationError('Active cities require a boundary polygon');
    }
    if (body.boundary) {
      await assertValidPolygon(this.databaseService, body.boundary).catch(() => {
        throw new GeographicValidationError('Invalid city boundary polygon');
      });
      if (body.isActive !== false) {
        await this.assertNoCityOverlap(null, polygonGeoJson(body.boundary));
      }
    }

    const state = body.stateId
      ? await this.databaseService.client.state.findUnique({ where: { id: body.stateId } })
      : null;

    let createdId: string;
    try {
      createdId = await this.databaseService.transactionManager.execute(async (tx) => {
        const created = await tx.city.create({
          data: {
            code: normalizedCode,
            name: normalizedName,
            ...(body.stateId ? { stateId: body.stateId } : {}),
            state: state?.name ?? null,
            timezone: body.timezone ?? 'Asia/Kolkata',
            currency: body.currency ?? 'INR',
            isActive: body.isActive ?? true,
            ...(body.launchedAt ? { launchedAt: new Date(body.launchedAt) } : {}),
            ...(body.coverageMode ? { coverageMode: body.coverageMode } : {}),
          },
        });

        if (body.center) {
          const centerJson = pointGeoJson(body.center.lng, body.center.lat);
          await tx.$executeRaw`
            UPDATE cities SET center = ST_GeomFromGeoJSON(${centerJson}) WHERE id = ${created.id}::uuid
          `;
        }
        if (body.boundary) {
          const boundaryJson = polygonGeoJson(body.boundary);
          await tx.$executeRaw`
            UPDATE cities SET boundary = ST_GeomFromGeoJSON(${boundaryJson}) WHERE id = ${created.id}::uuid
          `;
        }

        await recordAdminAction(tx, {
          actorId,
          action: 'CREATE',
          entityType: 'city',
          entityId: created.id,
          summary: `Created city ${created.code}`,
          after: {
            code: created.code,
            name: created.name,
            isActive: created.isActive,
            timezone: created.timezone,
            currency: created.currency,
            stateId: created.stateId,
            hasBoundary: Boolean(body.boundary),
          },
        });

        return created.id;
      });
    } catch (err) {
      if (
        (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') ||
        isUniqueViolation(err)
      ) {
        const existing = await this.databaseService.client.city.findFirst({
          where: { code: { equals: normalizedCode, mode: 'insensitive' } },
          select: { id: true, code: true, name: true, isActive: true },
        });
        if (existing) {
          throw buildDuplicateCityError(existing, 'code');
        }
        throw new GeographicConflictError(
          `A city with code ${normalizedCode} already exists.`,
          'CITY_ALREADY_EXISTS',
        );
      }
      throw err;
    }

    return this.getCityById(createdId);
  }

  private async assertNoDuplicateCity(params: {
    code?: string;
    name: string;
    stateId: string | null;
    excludeCityId?: string;
  }): Promise<void> {
    const exclude = params.excludeCityId ? { id: { not: params.excludeCityId } } : {};
    if (params.code) {
      const byCode = await this.databaseService.client.city.findFirst({
        where: {
          ...exclude,
          code: { equals: params.code, mode: 'insensitive' },
        },
        select: { id: true, code: true, name: true, isActive: true },
      });
      if (byCode) {
        throw buildDuplicateCityError(byCode, 'code');
      }
    }

    const byName = await this.databaseService.client.city.findFirst({
      where: {
        ...exclude,
        name: { equals: params.name, mode: 'insensitive' },
        ...(params.stateId ? { stateId: params.stateId } : { stateId: null }),
      },
      select: { id: true, code: true, name: true, isActive: true },
    });
    if (byName) {
      throw buildDuplicateCityError(byName, 'name');
    }
  }

  async updateCity(id: string, body: UpdateCityBody, actorId?: string): Promise<CityDetailDto> {
    const existing = await this.databaseService.client.city.findUnique({ where: { id } });
    if (!existing) throw new CityNotFoundError();

    /// FR-029. `City.code` is a natural key that other tables reference as a
    /// plain string with no foreign key: `pricing_rules.city_code`,
    /// `surge_zones.city_code`, the promotion and coupon city columns, and the
    /// analytics rollups. Renaming a city therefore orphaned every fare rule,
    /// promotion and surge polygon in it — silently, because a rule whose
    /// `city_code` matches nothing is not an error. It simply never resolves
    /// again, and the city quietly falls back to GLOBAL pricing.
    ///
    /// Making the code immutable is the cheap half of the requirement. Turning
    /// those columns into real foreign keys is the other half, and is a
    /// migration this feature does not own.
    if (body.code !== undefined && body.code.toUpperCase() !== existing.code) {
      throw new GeographicConflictError(
        `City code cannot be changed: ${existing.code} is referenced by fare rules, promotions and surge zones`,
      );
    }

    if (existing.code === 'GLOBAL' && body.isActive === false) {
      throw new GeographicConflictError(
        'The GLOBAL placeholder city cannot be deactivated because global pricing and catalog rules depend on it.',
      );
    }

    if (existing.code === 'GLOBAL' && body.boundary) {
      throw new GeographicConflictError(
        'The GLOBAL placeholder city cannot have a boundary polygon.',
      );
    }

    if (body.name !== undefined || body.stateId !== undefined) {
      const nextName = (body.name ?? existing.name).trim();
      const nextStateId = body.stateId !== undefined ? body.stateId : existing.stateId;
      await this.assertNoDuplicateCity({
        name: nextName,
        stateId: nextStateId,
        excludeCityId: id,
      });
    }

    /// FR-030. This guard used to be unreachable. The outer condition required
    /// `body.boundary === null` and the inner one required the same value to be
    /// `undefined`, so no request could satisfy both — and `updateCityBodySchema`
    /// does not accept null at all, so the outer test was never true. Any city
    /// could be activated with no polygon, after which every containment query
    /// against it returned nothing and the city served no zones whatsoever.
    const nextActive = body.isActive ?? existing.isActive;
    if (nextActive && existing.code !== 'GLOBAL' && !body.boundary) {
      const geo = await this.databaseService.client.$queryRaw<Array<{ has_boundary: boolean }>>`
        SELECT boundary IS NOT NULL AS has_boundary FROM cities WHERE id = ${id}::uuid
      `;
      if (!geo[0]?.has_boundary) {
        throw new GeographicValidationError('Active cities require a boundary polygon');
      }
    }

    if (body.boundary) {
      await assertValidPolygon(this.databaseService, body.boundary).catch(() => {
        throw new GeographicValidationError('Invalid city boundary polygon');
      });
    }

    const nextShape = body.boundary ? polygonGeoJson(body.boundary) : null;
    const turningOn = nextActive && !existing.isActive;
    const currentShape =
      nextShape || turningOn
        ? ((
            await this.databaseService.client.$queryRaw<Array<{ boundary: string | null }>>`
              SELECT ST_AsGeoJSON(boundary::geometry) AS boundary FROM cities WHERE id = ${id}::uuid
            `
          )[0]?.boundary ?? null)
        : null;
    if (nextShape) await this.assertZonesStayInside(id, nextShape);
    const shapeToCheck = nextShape ?? (turningOn ? currentShape : null);
    if (nextActive && shapeToCheck) await this.assertNoCityOverlap(id, shapeToCheck);
    if (turningOn) {
      const { facts } = await this.loadCitySetup(id);
      const red = citySetupIssues({
        ...facts,
        // This request's own changes, and the boundary rule is checked above.
        coverageMode: body.coverageMode ?? facts.coverageMode,
        hasBoundary: true,
      }).filter((issue) => issue.severity === 'RED');
      if (red.length > 0) {
        throw new GeographicConflictError(
          `This city cannot be turned on yet. ${red.map((issue) => issue.message).join(' ')}`,
        );
      }
    }

    const state = body.stateId
      ? await this.databaseService.client.state.findUnique({ where: { id: body.stateId } })
      : null;

    await this.databaseService.transactionManager.execute(async (tx) => {
      const updated = await tx.city.update({
        where: { id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.stateId !== undefined ? { stateId: body.stateId } : {}),
          ...(body.stateId === null ? { state: null } : state ? { state: state.name } : {}),
          ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
          ...(body.currency !== undefined ? { currency: body.currency } : {}),
          ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
          ...(body.launchedAt !== undefined
            ? { launchedAt: body.launchedAt ? new Date(body.launchedAt) : null }
            : {}),
          ...(body.coverageMode !== undefined ? { coverageMode: body.coverageMode } : {}),
        },
      });

      if (body.center) {
        const centerJson = pointGeoJson(body.center.lng, body.center.lat);
        await tx.$executeRaw`
          UPDATE cities SET center = ST_GeomFromGeoJSON(${centerJson}) WHERE id = ${id}::uuid
        `;
      }
      if (body.boundary) {
        const boundaryJson = polygonGeoJson(body.boundary);
        await tx.$executeRaw`
          UPDATE cities SET boundary = ST_GeomFromGeoJSON(${boundaryJson}) WHERE id = ${id}::uuid
        `;
      }

      const statusChanged = body.isActive !== undefined && body.isActive !== existing.isActive;
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'city',
        entityId: id,
        summary: statusChanged
          ? `${updated.isActive ? 'Activated' : 'Deactivated'} city ${existing.code}`
          : `Updated city ${existing.code}`,
        before: {
          name: existing.name,
          isActive: existing.isActive,
          timezone: existing.timezone,
          currency: existing.currency,
          stateId: existing.stateId,
          launchedAt: existing.launchedAt,
          coverageMode: existing.coverageMode,
          // The old shape, so a bad edit can be put back.
          ...(body.boundary ? { boundary: parseBoundary(currentShape) } : {}),
        },
        after: {
          name: updated.name,
          isActive: updated.isActive,
          timezone: updated.timezone,
          currency: updated.currency,
          stateId: updated.stateId,
          launchedAt: updated.launchedAt,
          coverageMode: updated.coverageMode,
          ...(body.boundary ? { boundaryReplaced: true } : {}),
        },
      });
    });

    return this.getCityById(id);
  }

  async getCitySetup(id: string): Promise<CitySetupDto> {
    const { facts, areaKm2, coveredKm2, zoneCounts, surgeActive } = await this.loadCitySetup(id);
    const zonesCoveredPct = areaKm2 > 0 ? Number(((coveredKm2 / areaKm2) * 100).toFixed(1)) : 0;
    return {
      area: { km2: Number(areaKm2.toFixed(1)) },
      coverageMode: facts.coverageMode,
      coveredPct: facts.coverageMode === 'WHOLE_CITY' ? 100 : zonesCoveredPct,
      zonesCoveredPct,
      zones: zoneCounts,
      fares: facts.fares,
      surgeActive,
      issues: citySetupIssues(facts),
    };
  }

  private async loadCitySetup(id: string) {
    const client = this.databaseService.client;
    const city = await client.city.findUnique({ where: { id } });
    if (!city) throw new CityNotFoundError();

    const [area] = await client.$queryRaw<
      Array<{ has_boundary: boolean; area_km2: number | null; covered_km2: number | null }>
    >`
      SELECT
        c.boundary IS NOT NULL AS has_boundary,
        (ST_Area(c.boundary) / 1000000)::float8 AS area_km2,
        (
          SELECT ST_Area(ST_Union(ST_Intersection(z.boundary::geometry, c.boundary::geometry))::geography) / 1000000
          FROM service_zones z
          WHERE z.city_id = c.id AND z.is_active = true AND z.zone_type IN ('SERVICE', 'AIRPORT')
        )::float8 AS covered_km2
      FROM cities c WHERE c.id = ${id}::uuid
    `;
    const zones = await client.$queryRaw<
      Array<{
        id: string;
        code: string;
        zone_type: ServiceZoneType;
        allows_pickup: boolean;
        allows_dropoff: boolean;
        inside: boolean | null;
      }>
    >`
      SELECT z.id, z.code, z.zone_type, z.allows_pickup, z.allows_dropoff,
        ST_Contains(c.boundary::geometry, z.boundary::geometry) AS inside
      FROM service_zones z JOIN cities c ON c.id = z.city_id
      WHERE z.city_id = ${id}::uuid AND z.is_active = true
      ORDER BY z.code
    `;
    const countOf = (type: ServiceZoneType) => zones.filter((z) => z.zone_type === type).length;

    const now = new Date();
    const [vehicleTypes, rules, surgeActive] = await Promise.all([
      client.vehicleType.findMany({
        where: { isActive: true },
        select: { id: true, code: true, name: true, hasAc: true },
        orderBy: { displayOrder: 'asc' },
      }),
      client.pricingRule.findMany({
        where: { cityCode: { in: [city.code, 'GLOBAL'] }, ...inForce(now) },
        select: { vehicleTypeId: true, cityCode: true, serviceZoneId: true },
      }),
      client.surgeWindow.count({
        where: {
          isActive: true,
          startsAt: { lte: now },
          AND: [
            { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
            {
              OR: [
                { cityCode: city.code },
                { serviceZone: { cityId: id } },
                { serviceZoneId: null, zone: { cityCode: city.code } },
              ],
            },
          ],
        },
      }),
    ]);
    const fareLevel = (vehicleTypeId: string): FareLevel => {
      const mine = rules.filter((rule) => rule.vehicleTypeId === vehicleTypeId);
      if (mine.some((rule) => rule.cityCode === city.code && rule.serviceZoneId === null)) {
        return 'CITY';
      }
      return mine.some((rule) => rule.cityCode === 'GLOBAL') ? 'GLOBAL' : 'NONE';
    };

    const facts: CitySetupFacts = {
      cityId: id,
      cityCode: city.code,
      hasBoundary: area?.has_boundary ?? false,
      coverageMode: city.coverageMode,
      activeCoverageZones: countOf('SERVICE') + countOf('AIRPORT'),
      restrictedBlockingNothing: zones
        .filter((z) => z.zone_type === 'RESTRICTED' && z.allows_pickup && z.allows_dropoff)
        .map((z) => ({ id: z.id, code: z.code })),
      zonesOutsideArea: zones.filter((z) => z.inside === false).map((z) => z.code),
      fares: vehicleTypes.map((type) => ({
        code: type.code,
        // AC and Non-AC variants share a name, e.g. two "Cab Economy" rows.
        name: type.hasAc ? `${type.name} (AC)` : type.name,
        level: fareLevel(type.id),
      })),
    };
    return {
      facts,
      areaKm2: area?.area_km2 ?? 0,
      coveredKm2: area?.covered_km2 ?? 0,
      zoneCounts: {
        service: countOf('SERVICE'),
        airport: countOf('AIRPORT'),
        restricted: countOf('RESTRICTED'),
        surge: countOf('SURGE'),
      },
      surgeActive,
    };
  }

  /// A shrunk city must not strand a zone: the zone would stop working without
  /// anything saying so, because a point outside every city never reaches it.
  private async assertZonesStayInside(cityId: string, shape: string): Promise<void> {
    const outside = await this.databaseService.client.$queryRaw<Array<{ code: string }>>`
      SELECT code FROM service_zones
      WHERE city_id = ${cityId}::uuid
        AND is_active = true
        AND NOT ST_Contains(ST_GeomFromGeoJSON(${shape}), boundary::geometry)
      ORDER BY code
    `;
    if (outside.length > 0) {
      const codes = outside.map((zone) => zone.code).join(', ');
      throw new GeographicConflictError(
        `This Operating Area would leave these zones outside it: ${codes}. Move or deactivate them first.`,
      );
    }
  }

  /// A point in two cities would resolve to whichever launched last. Sharing an
  /// edge is fine: no point is inside both.
  private async assertNoCityOverlap(cityId: string | null, shape: string): Promise<void> {
    const overlapping = await this.databaseService.client.$queryRaw<Array<{ code: string }>>`
      SELECT code FROM cities
      WHERE is_active = true
        AND code != 'GLOBAL'
        AND boundary IS NOT NULL
        AND (${cityId}::uuid IS NULL OR id != ${cityId}::uuid)
        AND ST_Intersects(boundary::geometry, ST_GeomFromGeoJSON(${shape}))
        AND NOT ST_Touches(boundary::geometry, ST_GeomFromGeoJSON(${shape}))
      ORDER BY code
    `;
    if (overlapping.length > 0) {
      const codes = overlapping.map((city) => city.code).join(', ');
      throw new GeographicConflictError(
        `This Operating Area overlaps another active city: ${codes}.`,
      );
    }
  }

  async listServiceZones(options: {
    cityCode?: string;
    zoneType?: ServiceZoneType;
    activeOnly?: boolean;
  }): Promise<{ data: ServiceZoneListDto[] }> {
    const rows = await this.databaseService.client.serviceZone.findMany({
      where: {
        ...(options.activeOnly ? { isActive: true } : {}),
        // A surge area is pricing's, and has no place in a list of coverage zones.
        zoneType: options.zoneType ?? { not: 'SURGE' },
        ...(options.cityCode ? { city: { code: options.cityCode } } : {}),
      },
      include: {
        city: true,
        pricingRules: { where: { isActive: true }, select: { id: true } },
      },
      orderBy: [{ city: { name: 'asc' } }, { name: 'asc' }],
    });

    return {
      data: rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        zoneType: r.zoneType,
        cityCode: r.city.code,
        cityId: r.cityId,
        isActive: r.isActive,
        allowsPickup: r.allowsPickup,
        allowsDropoff: r.allowsDropoff,
        riderMessage: r.riderMessage,
        fareRuleCount: r.pricingRules.length,
      })),
    };
  }

  /** Legacy fare-rule dropdown */
  async listActiveServiceZonesByCity(cityCode: string): Promise<
    Array<{
      id: string;
      code: string;
      name: string;
      zoneType: string;
      cityCode: string;
      isActive: boolean;
    }>
  > {
    const { data } = await this.listServiceZones({ cityCode, activeOnly: true });
    return data
      .filter((z) => z.zoneType === 'SERVICE' || z.zoneType === 'AIRPORT')
      .map((z) => ({
        id: z.id,
        code: z.code,
        name: z.name,
        zoneType: z.zoneType,
        cityCode: z.cityCode,
        isActive: z.isActive,
      }));
  }

  async assertZoneBelongsToCity(serviceZoneId: string, cityCode: string): Promise<void> {
    const zone = await this.databaseService.client.serviceZone.findFirst({
      where: { id: serviceZoneId, city: { code: cityCode } },
    });
    if (!zone) {
      throw new GeographicConflictError(`Service zone does not belong to city ${cityCode}`);
    }
  }

  async getServiceZoneById(id: string): Promise<ServiceZoneDetailDto> {
    const row = await this.databaseService.client.serviceZone.findUnique({
      where: { id },
      include: {
        city: true,
        pricingRules: { where: { isActive: true }, select: { id: true } },
        vehicleTypes: { include: { vehicleType: true } },
      },
    });
    if (!row) throw new ServiceZoneNotFoundError();

    const geo = await this.databaseService.client.$queryRaw<Array<{ boundary: string }>>`
      SELECT ST_AsGeoJSON(boundary::geometry) AS boundary FROM service_zones WHERE id = ${id}::uuid
    `;
    const parsed = JSON.parse(geo[0]?.boundary ?? '{"coordinates":[]}') as {
      coordinates: number[][][];
    };

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      zoneType: row.zoneType,
      cityCode: row.city.code,
      cityId: row.cityId,
      isActive: row.isActive,
      allowsPickup: row.allowsPickup,
      allowsDropoff: row.allowsDropoff,
      riderMessage: row.riderMessage,
      fareRuleCount: row.pricingRules.length,
      boundary: parsed.coordinates,
      vehicleTypeIds: row.vehicleTypes.map((v) => v.vehicleTypeId),
      vehicleTypeCodes: row.vehicleTypes.map((v) => v.vehicleType.code),
    };
  }

  /// FR-031. The zone row and its vehicle-type links are one change.
  ///
  /// Untransacted, a failed `syncZoneVehicleTypes` left a live zone serving no
  /// vehicle types, which reads at the API as a zone that exists and covers
  /// nothing — indistinguishable from a deliberately empty one.
  async createServiceZone(
    body: CreateServiceZoneBody,
    actorId?: string,
  ): Promise<ServiceZoneDetailDto> {
    const city = await this.databaseService.client.city.findUnique({
      where: { code: body.cityCode },
    });
    if (!city) throw new GeographicValidationError(`City ${body.cityCode} not found`);

    assertRestrictedBlocksSomething(
      body.zoneType,
      body.allowsPickup ?? true,
      body.allowsDropoff ?? true,
    );

    await assertValidPolygon(this.databaseService, body.coordinates).catch(() => {
      throw new GeographicValidationError('Invalid zone polygon');
    });
    /// FR-042. Now throws when the city has no boundary rather than treating an
    /// unanswerable containment question as a satisfied one.
    await assertZoneWithinCity(this.databaseService, city.id, body.coordinates).catch(() => {
      throw new GeographicValidationError('Zone must be within city boundary');
    });

    const geoJson = polygonGeoJson(body.coordinates);
    const id = await this.databaseService.transactionManager.execute(async (tx) => {
      let zoneId: string;
      try {
        // D5. `@default(uuid(7))` is generated by the Prisma client, not by the
        // database — `service_zones.id` has no column default at all — so
        // `gen_random_uuid()` here was not overriding a default, it was the only
        // thing supplying an id, and it made this one table's ids v4 while every
        // Prisma-written row in the schema is v7. `uuidV7` is the generator the
        // rest of the codebase already uses.
        const inserted = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO service_zones (
            id, city_id, code, name, zone_type, boundary, allows_pickup, allows_dropoff, rider_message, is_active, created_at, updated_at
          )
          VALUES (
            ${uuidV7()}::uuid,
            ${city.id}::uuid,
            ${body.code},
            ${body.name},
            ${body.zoneType}::"ServiceZoneType",
            ST_GeomFromGeoJSON(${geoJson}),
            ${body.allowsPickup ?? true},
            ${body.allowsDropoff ?? true},
            ${body.riderMessage ?? null},
            ${body.isActive ?? true},
            NOW(),
            NOW()
          )
          RETURNING id
        `;
        zoneId = inserted[0]!.id;
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new GeographicConflictError(
            `Zone code ${body.code} already exists for city ${body.cityCode}`,
          );
        }
        throw err;
      }

      if (body.vehicleTypeIds?.length) {
        await this.syncZoneVehicleTypes(zoneId, body.vehicleTypeIds, tx);
      }

      await recordAdminAction(tx, {
        actorId,
        action: 'CREATE',
        entityType: 'service_zone',
        entityId: zoneId,
        summary: `Created service zone ${body.code} in ${body.cityCode}`,
        after: {
          code: body.code,
          name: body.name,
          zoneType: body.zoneType,
          cityCode: body.cityCode,
          allowsPickup: body.allowsPickup ?? true,
          allowsDropoff: body.allowsDropoff ?? true,
          isActive: body.isActive ?? true,
          vehicleTypeIds: body.vehicleTypeIds ?? [],
        },
      });

      return zoneId;
    });

    return this.getServiceZoneById(id);
  }

  async updateServiceZone(
    id: string,
    body: UpdateServiceZoneBody,
    actorId?: string,
  ): Promise<ServiceZoneDetailDto> {
    const existing = await this.databaseService.client.serviceZone.findUnique({
      where: { id },
      include: { city: true },
    });
    if (!existing) throw new ServiceZoneNotFoundError();

    // Only when access is being changed, so an older zone can still be deactivated.
    if (
      body.zoneType !== undefined ||
      body.allowsPickup !== undefined ||
      body.allowsDropoff !== undefined
    ) {
      assertRestrictedBlocksSomething(
        body.zoneType ?? existing.zoneType,
        body.allowsPickup ?? existing.allowsPickup,
        body.allowsDropoff ?? existing.allowsDropoff,
      );
    }

    const oldShape = body.coordinates
      ? ((
          await this.databaseService.client.$queryRaw<Array<{ boundary: string | null }>>`
            SELECT ST_AsGeoJSON(boundary::geometry) AS boundary FROM service_zones WHERE id = ${id}::uuid
          `
        )[0]?.boundary ?? null)
      : null;

    if (body.coordinates) {
      await assertValidPolygon(this.databaseService, body.coordinates).catch(() => {
        throw new GeographicValidationError('Invalid zone polygon');
      });
      await assertZoneWithinCity(this.databaseService, existing.cityId, body.coordinates).catch(
        () => {
          throw new GeographicValidationError('Zone must be within city boundary');
        },
      );
    }

    /// FR-031. The boundary write, the column write and the vehicle-type sync
    /// are one change. `syncZoneVehicleTypes` deletes before it inserts, so an
    /// untransacted failure between the two left the zone serving nothing.
    await this.databaseService.transactionManager.execute(async (tx) => {
      if (body.coordinates) {
        const geoJson = polygonGeoJson(body.coordinates);
        await tx.$executeRaw`
          UPDATE service_zones SET boundary = ST_GeomFromGeoJSON(${geoJson}), updated_at = NOW()
          WHERE id = ${id}::uuid
        `;
      }

      const updated = await tx.serviceZone.update({
        where: { id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.zoneType !== undefined ? { zoneType: body.zoneType } : {}),
          ...(body.allowsPickup !== undefined ? { allowsPickup: body.allowsPickup } : {}),
          ...(body.allowsDropoff !== undefined ? { allowsDropoff: body.allowsDropoff } : {}),
          ...(body.riderMessage !== undefined ? { riderMessage: body.riderMessage } : {}),
          ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        },
      });

      if (body.vehicleTypeIds) {
        await this.syncZoneVehicleTypes(id, body.vehicleTypeIds, tx);
      }

      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'service_zone',
        entityId: id,
        summary: `Updated service zone ${existing.code} in ${existing.city.code}`,
        before: {
          name: existing.name,
          zoneType: existing.zoneType,
          allowsPickup: existing.allowsPickup,
          allowsDropoff: existing.allowsDropoff,
          riderMessage: existing.riderMessage,
          isActive: existing.isActive,
          // The old shape, so a bad edit can be put back.
          ...(body.coordinates ? { boundary: parseBoundary(oldShape) } : {}),
        },
        after: {
          name: updated.name,
          zoneType: updated.zoneType,
          allowsPickup: updated.allowsPickup,
          allowsDropoff: updated.allowsDropoff,
          riderMessage: updated.riderMessage,
          isActive: updated.isActive,
          ...(body.coordinates ? { boundaryReplaced: true } : {}),
          ...(body.vehicleTypeIds ? { vehicleTypeIds: body.vehicleTypeIds } : {}),
        },
      });
    });

    return this.getServiceZoneById(id);
  }

  async activateServiceZone(id: string, actorId?: string): Promise<ServiceZoneDetailDto> {
    return this.updateServiceZone(id, { isActive: true }, actorId);
  }

  async deactivateServiceZone(id: string, actorId?: string): Promise<ServiceZoneDetailDto> {
    return this.updateServiceZone(id, { isActive: false }, actorId);
  }

  private async syncZoneVehicleTypes(
    zoneId: string,
    vehicleTypeIds: string[],
    tx: ZoneVehicleTypeWriter = this.databaseService.client,
  ): Promise<void> {
    await tx.serviceZoneVehicleType.deleteMany({ where: { serviceZoneId: zoneId } });
    if (vehicleTypeIds.length === 0) return;
    await tx.serviceZoneVehicleType.createMany({
      data: vehicleTypeIds.map((vehicleTypeId) => ({ serviceZoneId: zoneId, vehicleTypeId })),
      skipDuplicates: true,
    });
  }
}
