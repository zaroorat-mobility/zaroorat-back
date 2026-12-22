import { DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import type { VehicleType } from '../types/index.js';

export interface FindActiveTypesOptions {
  /// Reserved for the city/service-zone scoping the schema already models via
  /// `ServiceZone` but nothing yet writes. Accepting it here means callers do
  /// not change shape when that lands; today it is intentionally ignored.
  cityId?: string;
}

export interface CreateVehicleTypeInput {
  code: string;
  name: string;
  category?: string;
  hasAc?: boolean;
  badge?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  imageFileId?: string | null;
  icon?: string | null;
  passengerCapacity?: number;
  luggageCapacity?: number;
  displayOrder?: number;
  isActive?: boolean;
}

export type UpdateVehicleTypeInput = Partial<CreateVehicleTypeInput>;

export interface VehicleTypeAdminPricingSummary {
  cityCode: string;
  currency: string;
  baseFare: number;
  minimumFare: number;
  perKmRate: number;
  perMinuteRate: number;
  freeWaitingMin: number;
  waitingPerMin: number;
  bookingFee: number;
  platformFeePct: number;
  platformFeeFlat: number | null;
  commissionRatePct: number | null;
  taxRatePct: number | null;
  activeRulesCount: number;
}

export interface VehicleTypeAdminCancellationSummary {
  id: string;
  ruleName: string | null;
  cityCode: string | null;
  cancelledBy: string;
  freeCancelWindowSec: number;
  feeType: string;
  feeAmount: number;
  maxFee: number | null;
  driverCompensationType: string;
  driverCompensationAmount: number;
  driverPenaltyAmount: number | null;
}

export interface VehicleTypeAdminZoneSummary {
  id: string;
  code: string;
  name: string;
  cityCode: string;
  cityName: string;
  zoneType: string;
  isActive: boolean;
}

export interface VehicleTypeAdminVehicleStats {
  total: number;
  active: number;
  verified: number;
  pending: number;
}

export interface VehicleTypeAdminMetadata {
  pricingSummary: VehicleTypeAdminPricingSummary | null;
  cancellationPolicies: VehicleTypeAdminCancellationSummary[];
  serviceZones: VehicleTypeAdminZoneSummary[];
  vehicleStats: VehicleTypeAdminVehicleStats;
}

/// The single Prisma entry point for `VehicleType`. No other module queries the
/// table directly — rides and drivers both go through `VehicleTypeService`.
interface ExtendedPrismaDelegate {
  count?: (args: { where: Record<string, unknown> }) => Promise<number>;
  findMany?: (args: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>;
  groupBy?: (args: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>;
  deleteMany?: (args: { where: Record<string, unknown> }) => Promise<unknown>;
  update?: (args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }) => Promise<unknown>;
  updateMany?: (args: {
    where: Record<string, unknown>;
    data?: Record<string, unknown>;
  }) => Promise<unknown>;
  findUnique?: (args: {
    where: Record<string, unknown>;
    select?: Record<string, boolean>;
  }) => Promise<{
    id: string;
    storageKey: string;
    storageProvider?: string;
    storageBucket?: string | null;
    contentType?: string;
  } | null>;
}

type ExtendedPrismaClient = Record<string, ExtendedPrismaDelegate | undefined>;

export class VehicleTypeRepository {
  constructor(private readonly db: DatabaseService) {}

  async findActive(
    _options: FindActiveTypesOptions = {},
    tx?: TransactionClient,
  ): Promise<VehicleType[]> {
    const client = tx ?? this.db.client;
    return client.vehicleType.findMany({
      where: { isActive: true, displayOrder: { gte: 0 } },
      orderBy: [{ displayOrder: 'asc' }, { code: 'asc' }],
    });
  }

  async findById(id: string, tx?: TransactionClient): Promise<VehicleType | null> {
    const client = tx ?? this.db.client;
    return client.vehicleType.findUnique({ where: { id } });
  }

  async findByCode(code: string, tx?: TransactionClient): Promise<VehicleType | null> {
    const client = tx ?? this.db.client;
    return client.vehicleType.findUnique({ where: { code } });
  }

  /// One query for many ids — the multi-category quote resolves every option's
  /// type in a single round trip rather than one per option.
  async findManyByIds(ids: readonly string[], tx?: TransactionClient): Promise<VehicleType[]> {
    if (ids.length === 0) return [];
    const client = tx ?? this.db.client;
    return client.vehicleType.findMany({ where: { id: { in: [...ids] } } });
  }

  async findAll(
    options: { includeInactive?: boolean } = { includeInactive: true },
    tx?: TransactionClient,
  ): Promise<VehicleType[]> {
    const client = tx ?? this.db.client;
    const where = options.includeInactive
      ? { displayOrder: { gte: 0 } }
      : { isActive: true, displayOrder: { gte: 0 } };
    return client.vehicleType.findMany({
      where,
      orderBy: [{ displayOrder: 'asc' }, { code: 'asc' }],
    });
  }

  async create(data: CreateVehicleTypeInput, tx?: TransactionClient): Promise<VehicleType> {
    const client = tx ?? this.db.client;

    const createPayload: Record<string, unknown> = {
      code: data.code,
      name: data.name,
      category: data.category || 'car',
      hasAc: Boolean(data.hasAc),
      badge: data.badge || null,
      description: data.description || null,
      imageUrl: data.imageUrl || null,
      icon: data.icon || null,
      passengerCapacity: data.passengerCapacity ?? 4,
      luggageCapacity: data.luggageCapacity ?? 2,
      displayOrder: data.displayOrder ?? 0,
      isActive: data.isActive ?? true,
    };

    if (data.imageFileId) {
      createPayload.imageFile = { connect: { id: data.imageFileId } };
    }

    try {
      return await (
        client.vehicleType as unknown as {
          create: (args: { data: unknown }) => Promise<VehicleType>;
        }
      ).create({ data: createPayload });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (
        createPayload.imageFile &&
        (errMsg.includes('imageFile') || errMsg.includes('Foreign key'))
      ) {
        delete createPayload.imageFile;
        return await (
          client.vehicleType as unknown as {
            create: (args: { data: unknown }) => Promise<VehicleType>;
          }
        ).create({ data: createPayload });
      }
      throw err;
    }
  }

  async update(
    id: string,
    data: UpdateVehicleTypeInput,
    tx?: TransactionClient,
  ): Promise<VehicleType> {
    const client = tx ?? this.db.client;

    const updatePayload: Record<string, unknown> = {};
    if (data.name !== undefined) updatePayload.name = data.name;
    if (data.category !== undefined) updatePayload.category = data.category;
    if (data.hasAc !== undefined) updatePayload.hasAc = Boolean(data.hasAc);
    if (data.badge !== undefined) updatePayload.badge = data.badge;
    if (data.description !== undefined) updatePayload.description = data.description;
    if (data.imageUrl !== undefined) updatePayload.imageUrl = data.imageUrl;
    if (data.icon !== undefined) updatePayload.icon = data.icon;
    if (data.passengerCapacity !== undefined)
      updatePayload.passengerCapacity = data.passengerCapacity;
    if (data.luggageCapacity !== undefined) updatePayload.luggageCapacity = data.luggageCapacity;
    if (data.displayOrder !== undefined) updatePayload.displayOrder = data.displayOrder;
    if (data.isActive !== undefined) updatePayload.isActive = data.isActive;

    if (data.imageFileId) {
      updatePayload.imageFile = { connect: { id: data.imageFileId } };
    } else if (data.imageFileId === null) {
      updatePayload.imageFile = { disconnect: true };
    }

    try {
      return await (
        client.vehicleType as unknown as {
          update: (args: { where: { id: string }; data: unknown }) => Promise<VehicleType>;
        }
      ).update({
        where: { id },
        data: updatePayload,
      });
    } catch {
      // If imageFile relation fails (e.g. disconnect on disconnected or FK), update all scalars directly
      delete updatePayload.imageFile;
      return await (
        client.vehicleType as unknown as {
          update: (args: { where: { id: string }; data: unknown }) => Promise<VehicleType>;
        }
      ).update({
        where: { id },
        data: updatePayload,
      });
    }
  }

  async updateOrderings(
    orderings: Array<{ id: string; displayOrder: number }>,
    tx?: TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.db.client;
    for (const item of orderings) {
      await client.vehicleType.update({
        where: { id: item.id },
        data: { displayOrder: item.displayOrder },
      });
    }
  }

  async delete(id: string, tx?: TransactionClient): Promise<'deleted' | 'archived'> {
    const run = async (client: TransactionClient): Promise<'deleted' | 'archived'> => {
      const extendedClient = client as unknown as ExtendedPrismaClient;

      // Check every non-null RESTRICT foreign key referencing vehicle_types so we never
      // run a destructive partial cleanup before hitting P2003.
      const countRefs = async (model: string): Promise<number> => {
        const delegate = extendedClient[model];
        if (!delegate?.count) return 0;
        return delegate.count({ where: { vehicleTypeId: id } });
      };

      const [
        vehiclesCount,
        ridesCount,
        rideRequestsCount,
        quoteOptionsCount,
        rentalFaresCount,
        outstationPlansCount,
      ] = await Promise.all([
        countRefs('vehicle'),
        countRefs('ride'),
        countRefs('rideRequest'),
        countRefs('rideQuoteOption'),
        countRefs('rentalPackageFare'),
        countRefs('outstationRatePlan'),
      ]);

      const hasDependencies =
        vehiclesCount > 0 ||
        ridesCount > 0 ||
        rideRequestsCount > 0 ||
        quoteOptionsCount > 0 ||
        rentalFaresCount > 0 ||
        outstationPlansCount > 0;

      // Remove this vehicle type from surge windows (both legacy scalar FK and UUID[] list).
      await extendedClient.serviceZoneVehicleType?.deleteMany?.({ where: { vehicleTypeId: id } });
      await extendedClient.surgeWindow?.updateMany?.({
        where: { vehicleTypeId: id },
        data: { vehicleTypeId: null },
      });
      const surgeWithArray = await extendedClient.surgeWindow?.findMany?.({
        where: { vehicleTypeIds: { has: id } },
        select: { id: true, vehicleTypeIds: true },
      });
      if (Array.isArray(surgeWithArray) && extendedClient.surgeWindow?.update) {
        for (const row of surgeWithArray) {
          const rowId = row.id;
          const ids = Array.isArray(row.vehicleTypeIds)
            ? (row.vehicleTypeIds as string[]).filter((vtId) => vtId !== id)
            : [];
          if (typeof rowId === 'string') {
            await extendedClient.surgeWindow.update({
              where: { id: rowId },
              data: { vehicleTypeIds: ids },
            });
          }
        }
      }
      await extendedClient.promotion?.updateMany?.({
        where: { applicableVehicleType: id },
        data: { applicableVehicleType: null },
      });

      if (!hasDependencies) {
        // ───── CASE 1: FULL ATOMIC HARD-DELETE (No RESTRICT dependencies exist) ─────
        await extendedClient.cancellationPolicy?.updateMany?.({
          where: { vehicleTypeId: id },
          data: { vehicleTypeId: null },
        });
        await extendedClient.pricingRule?.deleteMany?.({ where: { vehicleTypeId: id } });

        await client.vehicleType.delete({ where: { id } });
        return 'deleted';
      }

      // ───── CASE 2: SAFE PRODUCTION RETIREMENT / SOFT-DELETE ─────
      // Preserve historical records and deactivate associated active pricing rules.
      await extendedClient.pricingRule?.updateMany?.({
        where: { vehicleTypeId: id },
        data: { isActive: false },
      });
      await extendedClient.rentalPackageFare?.updateMany?.({
        where: { vehicleTypeId: id },
        data: { isActive: false },
      });
      await extendedClient.outstationRatePlan?.updateMany?.({
        where: { vehicleTypeId: id },
        data: { isActive: false },
      });

      await client.vehicleType.update({
        where: { id },
        data: {
          isActive: false,
          displayOrder: -1,
        },
      });
      return 'archived';
    };

    if (tx) {
      return run(tx);
    }
    return this.db.transactionManager.execute((innerTx) => run(innerTx));
  }

  async findFileById(
    fileId: string,
    tx?: TransactionClient,
  ): Promise<{
    id: string;
    storageKey: string;
    storageProvider?: string;
    storageBucket?: string | null;
    contentType?: string;
  } | null> {
    const client = tx ?? this.db.client;
    const extendedClient = client as unknown as ExtendedPrismaClient;
    try {
      return (
        (await extendedClient.file?.findUnique?.({
          where: { id: fileId },
          select: {
            id: true,
            storageKey: true,
            storageProvider: true,
            storageBucket: true,
            contentType: true,
          },
        })) ?? null
      );
    } catch {
      return null;
    }
  }

  /// The public image route may serve a file only when it is a vehicle image some
  /// vehicle type points at. Without this, any stored file (driver licences, KYC,
  /// SOS evidence) was downloadable by id with no token.
  async isVehicleTypeImage(fileId: string): Promise<boolean> {
    const file = await this.db.client.file.findFirst({
      where: { id: fileId, purpose: 'VEHICLE_IMAGE' },
      select: { id: true },
    });
    if (!file) return false;
    const count = await this.db.client.vehicleType.count({
      where: {
        OR: [
          { imageFileId: fileId },
          { imageUrl: { contains: fileId } },
          { icon: { contains: fileId } },
        ],
      },
    });
    return count > 0;
  }

  async retireFileRecord(fileId: string, tx?: TransactionClient): Promise<void> {
    const client = tx ?? this.db.client;
    const extendedClient = client as unknown as ExtendedPrismaClient;
    try {
      const remainingCount = await client.vehicleType.count({
        where: { imageFileId: fileId },
      });
      if (remainingCount === 0) {
        await extendedClient.file?.updateMany?.({
          where: { id: fileId },
          data: {
            status: 'DELETED',
            deletedAt: new Date(),
            erasedAt: new Date(),
          },
        });
      }
    } catch {
      // non-blocking
    }
  }

  /**
   * Batch-fetches active PricingRule summaries, CancellationPolicy entries,
   * ServiceZone assignments, and Vehicle fleet counts per VehicleType ID without N+1 queries.
   */
  async findAdminMetadataByTypeIds(
    ids: readonly string[],
    tx?: TransactionClient,
  ): Promise<Map<string, VehicleTypeAdminMetadata>> {
    const result = new Map<string, VehicleTypeAdminMetadata>();
    if (ids.length === 0) return result;

    for (const id of ids) {
      result.set(id, {
        pricingSummary: null,
        cancellationPolicies: [],
        serviceZones: [],
        vehicleStats: { total: 0, active: 0, verified: 0, pending: 0 },
      });
    }

    const client = tx ?? this.db.client;
    const ext = client as unknown as ExtendedPrismaClient;
    const idFilter = { in: [...ids] };

    const [pricingRows, cancellationRows, zoneLinks, vehicleGroups] = await Promise.all([
      ext.pricingRule?.findMany
        ? ext.pricingRule.findMany({
            where: { vehicleTypeId: idFilter, isActive: true },
            orderBy: [{ cityCode: 'asc' }, { version: 'desc' }],
          })
        : Promise.resolve([]),
      ext.cancellationPolicy?.findMany
        ? ext.cancellationPolicy.findMany({
            where: { vehicleTypeId: idFilter, isActive: true },
            orderBy: [{ version: 'desc' }],
          })
        : Promise.resolve([]),
      ext.serviceZoneVehicleType?.findMany
        ? ext.serviceZoneVehicleType.findMany({
            where: { vehicleTypeId: idFilter },
            include: {
              serviceZone: {
                select: {
                  id: true,
                  code: true,
                  name: true,
                  zoneType: true,
                  isActive: true,
                  city: { select: { name: true, code: true } },
                },
              },
            },
          })
        : Promise.resolve([]),
      ext.vehicle?.groupBy
        ? ext.vehicle.groupBy({
            by: ['vehicleTypeId', 'verificationStatus', 'isActive'],
            where: { vehicleTypeId: idFilter },
            _count: { _all: true },
          })
        : Promise.resolve([]),
    ]);

    const rulesByType = new Map<string, Array<Record<string, unknown>>>();
    for (const row of pricingRows) {
      const vtId = String(row.vehicleTypeId ?? '');
      if (!vtId) continue;
      const list = rulesByType.get(vtId) ?? [];
      list.push(row);
      rulesByType.set(vtId, list);
    }

    const num = (v: unknown, fallback = 0): number =>
      v === null || v === undefined ? fallback : Number(v);
    const nullableNum = (v: unknown): number | null =>
      v === null || v === undefined ? null : Number(v);

    for (const [vtId, rules] of rulesByType) {
      const entry = result.get(vtId);
      if (!entry || rules.length === 0) continue;
      // Prefer GLOBAL baseline without zone scoping; fall back to highest-priority active rule.
      const primary =
        rules.find((r) => r.cityCode === 'GLOBAL' && !r.serviceZoneId) ??
        rules.find((r) => r.cityCode === 'GLOBAL') ??
        rules[0]!;
      entry.pricingSummary = {
        cityCode: String(primary.cityCode ?? 'GLOBAL'),
        currency: String(primary.currency ?? 'INR'),
        baseFare: num(primary.baseFare),
        minimumFare: num(primary.minimumFare),
        perKmRate: num(primary.perKmRate),
        perMinuteRate: num(primary.perMinuteRate),
        freeWaitingMin: num(primary.freeWaitingMin, 3),
        waitingPerMin: num(primary.waitingPerMin),
        bookingFee: num(primary.bookingFee),
        platformFeePct: num(primary.platformFeePct),
        platformFeeFlat: nullableNum(primary.platformFeeFlat),
        commissionRatePct: nullableNum(primary.commissionRatePct),
        taxRatePct: nullableNum(primary.taxRatePct),
        activeRulesCount: rules.length,
      };
    }

    for (const row of cancellationRows) {
      const vtId = String(row.vehicleTypeId ?? '');
      const entry = result.get(vtId);
      if (!entry) continue;
      entry.cancellationPolicies.push({
        id: String(row.id ?? ''),
        ruleName: typeof row.ruleName === 'string' ? row.ruleName : null,
        cityCode: typeof row.cityCode === 'string' ? row.cityCode : null,
        cancelledBy: String(row.cancelledBy ?? ''),
        freeCancelWindowSec: num(row.freeCancelWindowSec, 120),
        feeType: String(row.feeType ?? 'FLAT'),
        feeAmount: num(row.feeAmount),
        maxFee: nullableNum(row.maxFee),
        driverCompensationType: String(row.driverCompensationType ?? 'NONE'),
        driverCompensationAmount: num(row.driverCompensationAmount),
        driverPenaltyAmount: nullableNum(row.driverPenaltyAmount),
      });
    }

    for (const link of zoneLinks) {
      const vtId = String(link.vehicleTypeId ?? '');
      const entry = result.get(vtId);
      const zone = link.serviceZone as Record<string, unknown> | undefined;
      if (!entry || !zone) continue;
      const city = (zone.city as Record<string, unknown> | undefined) ?? {};
      entry.serviceZones.push({
        id: String(zone.id ?? ''),
        code: String(zone.code ?? ''),
        name: String(zone.name ?? ''),
        cityCode: String(city.code ?? ''),
        cityName: String(city.name ?? ''),
        zoneType: String(zone.zoneType ?? 'SERVICE'),
        isActive: Boolean(zone.isActive),
      });
    }

    for (const group of vehicleGroups) {
      const vtId = String(group.vehicleTypeId ?? '');
      const entry = result.get(vtId);
      if (!entry) continue;
      const countMeta = group._count as { _all?: number } | undefined;
      const count = Number(countMeta?._all ?? 0);
      const verificationStatus = String(group.verificationStatus ?? '');
      const isActive = Boolean(group.isActive);
      entry.vehicleStats.total += count;
      if (verificationStatus === 'VERIFIED') {
        entry.vehicleStats.verified += count;
        if (isActive) entry.vehicleStats.active += count;
      } else if (verificationStatus === 'PENDING') {
        entry.vehicleStats.pending += count;
      }
    }

    return result;
  }
}
