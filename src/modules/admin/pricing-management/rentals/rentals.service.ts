import { randomUUID } from 'node:crypto';
import { DatabaseService } from '@core/database';
import { Prisma } from '../../../../generated/prisma/index.js';
import { SOCKET_EVENT, emitPublicInvalidation } from '@modules/realtime';
import { recordAdminAction } from '../../audit/index.js';
import {
  PricingAdminError,
  RentalFareConflictError,
  RentalFareNotFoundError,
  RentalPackageConflictError,
  RentalPackageNotFoundError,
} from '../pricing.errors.js';
import { AdminServiceZoneService } from '../service-zone/service-zone.service.js';
import {
  VehicleTypeService,
  vehicleTypeDisplayName,
} from '@modules/vehicles/services/vehicle-type.service.js';
import type {
  CreateRentalFareBody,
  CreateRentalPackageBody,
  ListRentalFaresQuery,
  ListRentalPackagesQuery,
  UpdateRentalFareBody,
  UpdateRentalPackageBody,
} from './rentals.schemas.js';

function decNum(value: { toString(): string } | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === 'number' ? value : Number(value.toString());
}

function nullableDecNum(value: { toString(): string } | number | null | undefined): number | null {
  if (value == null) return null;
  return typeof value === 'number' ? value : Number(value.toString());
}

export interface RentalFareDto {
  id: string;
  packageId: string;
  packageCode: string;
  packageName: string;
  vehicleTypeId: string;
  vehicleTypeCode: string;
  vehicleTypeName: string;
  vehicleCategory: string;
  cityCode: string;
  serviceZoneId: string | null;
  serviceZoneName: string | null;
  currency: string;
  packageBaseFare: number;
  extraKmRate: number;
  extraMinuteRate: number;
  freeWaitingMinutes: number;
  waitingChargePerMinute: number;
  waitingEnabled: boolean;
  maxWaitingCharge: number | null;
  bookingFee: number;
  platformFeePct: number;
  platformFeeFlat: number | null;
  taxRatePct: number | null;
  commissionRatePct: number | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RentalPackageDto {
  id: string;
  code: string;
  name: string;
  description: string | null;
  cityCode: string;
  durationMinutes: number;
  includedKm: number;
  displayOrder: number;
  isActive: boolean;
  fareCount: number;
  activeFareCount: number;
  fares?: RentalFareDto[];
  createdAt: string;
  updatedAt: string;
}

type FareWithRelations = Prisma.RentalPackageFareGetPayload<{
  include: {
    package: true;
    vehicleType: true;
    serviceZone: true;
  };
}>;

export class AdminRentalService {
  constructor(
    private readonly db: DatabaseService,
    private readonly adminServiceZoneService: AdminServiceZoneService,
    private readonly vehicleTypeService: VehicleTypeService,
  ) {}

  private toFareDto(row: FareWithRelations): RentalFareDto {
    return {
      id: row.id,
      packageId: row.packageId,
      packageCode: row.package.code,
      packageName: row.package.name,
      vehicleTypeId: row.vehicleTypeId,
      vehicleTypeCode: row.vehicleType.code,
      vehicleTypeName: vehicleTypeDisplayName(row.vehicleType),
      vehicleCategory: row.vehicleType.category,
      cityCode: row.cityCode,
      serviceZoneId: row.serviceZoneId ?? null,
      serviceZoneName: row.serviceZone?.name ?? null,
      currency: row.currency,
      packageBaseFare: decNum(row.packageBaseFare),
      extraKmRate: decNum(row.extraKmRate),
      extraMinuteRate: decNum(row.extraMinuteRate),
      freeWaitingMinutes: row.freeWaitingMin,
      waitingChargePerMinute: decNum(row.waitingPerMin),
      waitingEnabled: row.waitingEnabled !== false,
      maxWaitingCharge: nullableDecNum(row.maxWaitingCharge),
      bookingFee: decNum(row.bookingFee),
      platformFeePct: decNum(row.platformFeePct),
      platformFeeFlat: nullableDecNum(row.platformFeeFlat),
      taxRatePct: nullableDecNum(row.taxRatePct),
      commissionRatePct: nullableDecNum(row.commissionRatePct),
      isActive: row.isActive,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toPackageDto(
    pkg: Prisma.RentalPackageGetPayload<{
      include: {
        fares: {
          include: {
            package: true;
            vehicleType: true;
            serviceZone: true;
          };
        };
      };
    }>,
    includeFares: boolean,
  ): RentalPackageDto {
    const fares = pkg.fares.map((f) => this.toFareDto(f));
    return {
      id: pkg.id,
      code: pkg.code,
      name: pkg.name,
      description: pkg.description ?? null,
      cityCode: pkg.cityCode,
      durationMinutes: pkg.durationMinutes,
      includedKm: decNum(pkg.includedKm),
      displayOrder: pkg.displayOrder,
      isActive: pkg.isActive,
      fareCount: fares.length,
      activeFareCount: fares.filter((f) => f.isActive).length,
      ...(includeFares ? { fares } : {}),
      createdAt: pkg.createdAt.toISOString(),
      updatedAt: pkg.updatedAt.toISOString(),
    };
  }

  private emitRentalCatalogChange(action: string, entityId: string): void {
    emitPublicInvalidation(SOCKET_EVENT.CATALOG_RENTALS_UPDATED, {
      action,
      entityId,
      timestamp: Date.now(),
    });
  }

  private async normalizeCityAndZone(
    rawCityCode: string,
    serviceZoneId?: string | null,
  ): Promise<{ cityCode: string; serviceZoneId: string | null }> {
    const cityCode = rawCityCode.trim().toUpperCase() || 'GLOBAL';
    if (serviceZoneId) {
      if (cityCode === 'GLOBAL') {
        throw new PricingAdminError(
          'Service-zone-scoped rental fares require a specific cityCode (not GLOBAL)',
          'VALIDATION',
          400,
        );
      }
      await this.adminServiceZoneService.assertZoneBelongsToCity(serviceZoneId, cityCode);
      return { cityCode, serviceZoneId };
    }
    return { cityCode, serviceZoneId: null };
  }

  async listPackages(query: ListRentalPackagesQuery): Promise<{
    packages: RentalPackageDto[];
    summary: {
      totalPackages: number;
      activePackages: number;
      totalFares: number;
      citiesCount: number;
    };
  }> {
    const cityFilter = query.cityCode?.trim().toUpperCase();
    const search = query.search?.trim().toLowerCase();

    const rows = await this.db.client.rentalPackage.findMany({
      where: {
        ...(cityFilter && cityFilter !== 'ALL' ? { cityCode: cityFilter } : {}),
        ...(query.status === 'active'
          ? { isActive: true }
          : query.status === 'inactive'
            ? { isActive: false }
            : {}),
      },
      orderBy: [{ displayOrder: 'asc' }, { durationMinutes: 'asc' }, { includedKm: 'asc' }],
      include: {
        fares: {
          include: {
            package: true,
            vehicleType: true,
            serviceZone: true,
          },
          orderBy: [{ cityCode: 'asc' }, { vehicleType: { displayOrder: 'asc' } }],
        },
      },
    });

    const filtered = search
      ? rows.filter(
          (row) =>
            row.name.toLowerCase().includes(search) ||
            row.code.toLowerCase().includes(search) ||
            row.cityCode.toLowerCase().includes(search),
        )
      : rows;

    const packages = filtered.map((row) => this.toPackageDto(row, true));
    const cities = new Set(packages.map((p) => p.cityCode));
    return {
      packages,
      summary: {
        totalPackages: packages.length,
        activePackages: packages.filter((p) => p.isActive).length,
        totalFares: packages.reduce((sum, p) => sum + p.fareCount, 0),
        citiesCount: cities.size,
      },
    };
  }

  async createPackage(body: CreateRentalPackageBody, actorId: string): Promise<RentalPackageDto> {
    const code = body.code.trim().toUpperCase();
    const cityCode = body.cityCode.trim().toUpperCase() || 'GLOBAL';

    const existing = await this.db.client.rentalPackage.findUnique({ where: { code } });
    if (existing) {
      throw new RentalPackageConflictError(`Rental package code '${code}' already exists`);
    }

    const created = await this.db.client.$transaction(async (tx) => {
      const row = await tx.rentalPackage.create({
        data: {
          id: randomUUID(),
          code,
          name: body.name.trim(),
          description: body.description?.trim() || null,
          cityCode,
          durationMinutes: body.durationMinutes,
          includedKm: new Prisma.Decimal(body.includedKm),
          displayOrder: body.displayOrder,
          isActive: body.isActive,
          createdBy: actorId,
        },
        include: {
          fares: { include: { package: true, vehicleType: true, serviceZone: true } },
        },
      });
      const dto = this.toPackageDto(row, true);
      await recordAdminAction(tx, {
        actorId,
        action: 'CREATE',
        entityType: 'rental_package',
        entityId: row.id,
        summary: `Created rental package ${dto.code} (${dto.name})`,
        after: dto,
      });
      return dto;
    });

    this.emitRentalCatalogChange('package_created', created.id);
    return created;
  }

  async updatePackage(
    id: string,
    body: UpdateRentalPackageBody,
    actorId: string,
  ): Promise<RentalPackageDto> {
    const current = await this.db.client.rentalPackage.findUnique({
      where: { id },
      include: { fares: { include: { package: true, vehicleType: true, serviceZone: true } } },
    });
    if (!current) throw new RentalPackageNotFoundError(id);

    const nextCode = body.code?.trim().toUpperCase();
    if (nextCode && nextCode !== current.code) {
      const conflict = await this.db.client.rentalPackage.findUnique({ where: { code: nextCode } });
      if (conflict) {
        throw new RentalPackageConflictError(`Rental package code '${nextCode}' already exists`);
      }
    }

    const before = this.toPackageDto(current, false);
    const updated = await this.db.client.$transaction(async (tx) => {
      const row = await tx.rentalPackage.update({
        where: { id },
        data: {
          ...(nextCode !== undefined ? { code: nextCode } : {}),
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.description !== undefined
            ? { description: body.description?.trim() || null }
            : {}),
          ...(body.cityCode !== undefined
            ? { cityCode: body.cityCode.trim().toUpperCase() || 'GLOBAL' }
            : {}),
          ...(body.durationMinutes !== undefined ? { durationMinutes: body.durationMinutes } : {}),
          ...(body.includedKm !== undefined
            ? { includedKm: new Prisma.Decimal(body.includedKm) }
            : {}),
          ...(body.displayOrder !== undefined ? { displayOrder: body.displayOrder } : {}),
          ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        },
        include: {
          fares: { include: { package: true, vehicleType: true, serviceZone: true } },
        },
      });
      const after = this.toPackageDto(row, true);
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'rental_package',
        entityId: row.id,
        summary: `Updated rental package ${after.code}`,
        before,
        after: this.toPackageDto(row, false),
      });
      return after;
    });

    this.emitRentalCatalogChange('package_updated', updated.id);
    return updated;
  }

  async deletePackage(id: string, actorId: string): Promise<void> {
    const current = await this.db.client.rentalPackage.findUnique({
      where: { id },
      include: { fares: { include: { package: true, vehicleType: true, serviceZone: true } } },
    });
    if (!current) throw new RentalPackageNotFoundError(id);

    const linkedRides = await this.db.client.rideRequest.count({
      where: { rentalPackageId: id },
    });
    if (linkedRides > 0) {
      throw new RentalPackageConflictError(
        `Cannot delete rental package '${current.code}' because it has historical rides; deactivate it instead`,
      );
    }

    const before = this.toPackageDto(current, false);
    await this.db.client.$transaction(async (tx) => {
      await tx.rentalPackage.delete({ where: { id } });
      await recordAdminAction(tx, {
        actorId,
        action: 'DELETE',
        entityType: 'rental_package',
        entityId: id,
        summary: `Deleted rental package ${current.code}`,
        before,
      });
    });

    this.emitRentalCatalogChange('package_deleted', id);
  }

  async listFares(query: ListRentalFaresQuery): Promise<RentalFareDto[]> {
    const cityFilter = query.cityCode?.trim().toUpperCase();
    const rows = await this.db.client.rentalPackageFare.findMany({
      where: {
        ...(query.packageId ? { packageId: query.packageId } : {}),
        ...(query.vehicleTypeId ? { vehicleTypeId: query.vehicleTypeId } : {}),
        ...(cityFilter && cityFilter !== 'ALL' ? { cityCode: cityFilter } : {}),
        ...(query.status === 'active'
          ? { isActive: true }
          : query.status === 'inactive'
            ? { isActive: false }
            : {}),
      },
      include: {
        package: true,
        vehicleType: true,
        serviceZone: true,
      },
      orderBy: [
        { package: { displayOrder: 'asc' } },
        { cityCode: 'asc' },
        { vehicleType: { displayOrder: 'asc' } },
      ],
    });
    return rows.map((r) => this.toFareDto(r));
  }

  async createFare(body: CreateRentalFareBody, actorId: string): Promise<RentalFareDto> {
    const pkg = await this.db.client.rentalPackage.findUnique({ where: { id: body.packageId } });
    if (!pkg) throw new RentalPackageNotFoundError(body.packageId);

    const vehicleType = await this.vehicleTypeService.requireActive(body.vehicleTypeId);
    const { cityCode, serviceZoneId } = await this.normalizeCityAndZone(
      body.cityCode,
      body.serviceZoneId ?? null,
    );

    const existing = await this.db.client.rentalPackageFare.findFirst({
      where: {
        packageId: pkg.id,
        vehicleTypeId: vehicleType.id,
        cityCode,
        serviceZoneId,
      },
    });
    if (existing) {
      throw new RentalFareConflictError(
        `A rental fare already exists for ${pkg.code} + ${vehicleType.name} in ${cityCode}${serviceZoneId ? ' (zone)' : ''}`,
      );
    }

    const created = await this.db.client.$transaction(async (tx) => {
      const row = await tx.rentalPackageFare.create({
        data: {
          id: randomUUID(),
          packageId: pkg.id,
          vehicleTypeId: vehicleType.id,
          cityCode,
          serviceZoneId,
          packageBaseFare: new Prisma.Decimal(body.packageBaseFare),
          extraKmRate: new Prisma.Decimal(body.extraKmRate),
          extraMinuteRate: new Prisma.Decimal(body.extraMinuteRate),
          freeWaitingMin: body.freeWaitingMinutes,
          waitingPerMin: new Prisma.Decimal(body.waitingChargePerMinute),
          waitingEnabled: body.waitingEnabled,
          maxWaitingCharge:
            body.maxWaitingCharge != null ? new Prisma.Decimal(body.maxWaitingCharge) : null,
          bookingFee: new Prisma.Decimal(body.bookingFee),
          platformFeePct: new Prisma.Decimal(body.platformFeePct),
          platformFeeFlat:
            body.platformFeeFlat != null ? new Prisma.Decimal(body.platformFeeFlat) : null,
          taxRatePct: body.taxRatePct != null ? new Prisma.Decimal(body.taxRatePct) : null,
          commissionRatePct:
            body.commissionRatePct != null ? new Prisma.Decimal(body.commissionRatePct) : null,
          isActive: body.isActive,
          createdBy: actorId,
        },
        include: { package: true, vehicleType: true, serviceZone: true },
      });
      const dto = this.toFareDto(row);
      await recordAdminAction(tx, {
        actorId,
        action: 'CREATE',
        entityType: 'rental_package_fare',
        entityId: row.id,
        summary: `Configured rental fare for ${pkg.code} · ${vehicleType.name} (${cityCode})`,
        after: dto,
      });
      return dto;
    });

    this.emitRentalCatalogChange('fare_created', created.id);
    return created;
  }

  async updateFare(
    id: string,
    body: UpdateRentalFareBody,
    actorId: string,
  ): Promise<RentalFareDto> {
    const existing = await this.db.client.rentalPackageFare.findUnique({
      where: { id },
      include: { package: true, vehicleType: true, serviceZone: true },
    });
    if (!existing) throw new RentalFareNotFoundError(id);

    const nextCityCodeRaw = body.cityCode ?? existing.cityCode;
    const nextZoneRaw =
      body.serviceZoneId !== undefined ? body.serviceZoneId : existing.serviceZoneId;
    const { cityCode, serviceZoneId } = await this.normalizeCityAndZone(
      nextCityCodeRaw,
      nextZoneRaw,
    );

    if (cityCode !== existing.cityCode || serviceZoneId !== existing.serviceZoneId) {
      const conflict = await this.db.client.rentalPackageFare.findFirst({
        where: {
          id: { not: id },
          packageId: existing.packageId,
          vehicleTypeId: existing.vehicleTypeId,
          cityCode,
          serviceZoneId,
        },
      });
      if (conflict) {
        throw new RentalFareConflictError(
          `Another rental fare already covers this package and vehicle in ${cityCode}`,
        );
      }
    }

    const before = this.toFareDto(existing);
    const updated = await this.db.client.$transaction(async (tx) => {
      const row = await tx.rentalPackageFare.update({
        where: { id },
        data: {
          cityCode,
          serviceZoneId,
          ...(body.packageBaseFare !== undefined
            ? { packageBaseFare: new Prisma.Decimal(body.packageBaseFare) }
            : {}),
          ...(body.extraKmRate !== undefined
            ? { extraKmRate: new Prisma.Decimal(body.extraKmRate) }
            : {}),
          ...(body.extraMinuteRate !== undefined
            ? { extraMinuteRate: new Prisma.Decimal(body.extraMinuteRate) }
            : {}),
          ...(body.freeWaitingMinutes !== undefined
            ? { freeWaitingMin: body.freeWaitingMinutes }
            : {}),
          ...(body.waitingChargePerMinute !== undefined
            ? { waitingPerMin: new Prisma.Decimal(body.waitingChargePerMinute) }
            : {}),
          ...(body.waitingEnabled !== undefined ? { waitingEnabled: body.waitingEnabled } : {}),
          ...(body.maxWaitingCharge !== undefined
            ? {
                maxWaitingCharge:
                  body.maxWaitingCharge != null ? new Prisma.Decimal(body.maxWaitingCharge) : null,
              }
            : {}),
          ...(body.bookingFee !== undefined
            ? { bookingFee: new Prisma.Decimal(body.bookingFee) }
            : {}),
          ...(body.platformFeePct !== undefined
            ? { platformFeePct: new Prisma.Decimal(body.platformFeePct) }
            : {}),
          ...(body.platformFeeFlat !== undefined
            ? {
                platformFeeFlat:
                  body.platformFeeFlat != null ? new Prisma.Decimal(body.platformFeeFlat) : null,
              }
            : {}),
          ...(body.taxRatePct !== undefined
            ? { taxRatePct: body.taxRatePct != null ? new Prisma.Decimal(body.taxRatePct) : null }
            : {}),
          ...(body.commissionRatePct !== undefined
            ? {
                commissionRatePct:
                  body.commissionRatePct != null
                    ? new Prisma.Decimal(body.commissionRatePct)
                    : null,
              }
            : {}),
          ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        },
        include: { package: true, vehicleType: true, serviceZone: true },
      });
      const after = this.toFareDto(row);
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'rental_package_fare',
        entityId: row.id,
        summary: `Updated rental fare for ${after.packageCode} · ${after.vehicleTypeName}`,
        before,
        after,
      });
      return after;
    });

    this.emitRentalCatalogChange('fare_updated', updated.id);
    return updated;
  }

  async deleteFare(id: string, actorId: string): Promise<void> {
    const existing = await this.db.client.rentalPackageFare.findUnique({
      where: { id },
      include: { package: true, vehicleType: true, serviceZone: true },
    });
    if (!existing) throw new RentalFareNotFoundError(id);

    const before = this.toFareDto(existing);
    await this.db.client.$transaction(async (tx) => {
      await tx.rentalPackageFare.delete({ where: { id } });
      await recordAdminAction(tx, {
        actorId,
        action: 'DELETE',
        entityType: 'rental_package_fare',
        entityId: id,
        summary: `Deleted rental fare for ${before.packageCode} · ${before.vehicleTypeName}`,
        before,
      });
    });

    this.emitRentalCatalogChange('fare_deleted', id);
  }
}
