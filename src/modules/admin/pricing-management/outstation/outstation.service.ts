import { randomUUID } from 'node:crypto';
import { DatabaseService } from '@core/database';
import { Prisma } from '../../../../generated/prisma/index.js';
import { SOCKET_EVENT, emitPublicInvalidation } from '@modules/realtime';
import { recordAdminAction } from '../../audit/index.js';
import {
  OutstationPlanConflictError,
  OutstationPlanNotFoundError,
  PricingAdminError,
} from '../pricing.errors.js';
import { AdminServiceZoneService } from '../service-zone/service-zone.service.js';
import {
  VehicleTypeService,
  vehicleTypeDisplayName,
} from '@modules/vehicles/services/vehicle-type.service.js';
import type {
  CreateOutstationPlanBody,
  ListOutstationPlansQuery,
  UpdateOutstationPlanBody,
} from './outstation.schemas.js';

function decNum(value: { toString(): string } | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === 'number' ? value : Number(value.toString());
}

function nullableDecNum(value: { toString(): string } | number | null | undefined): number | null {
  if (value == null) return null;
  return typeof value === 'number' ? value : Number(value.toString());
}

export interface OutstationPlanDto {
  id: string;
  code: string;
  name: string;
  description: string | null;
  originCityCode: string;
  serviceZoneId: string | null;
  serviceZoneName: string | null;
  destinationCityName: string | null;
  vehicleTypeId: string;
  vehicleTypeCode: string;
  vehicleTypeName: string;
  vehicleCategory: string;
  currency: string;
  displayOrder: number;
  oneWayEnabled: boolean;
  roundTripEnabled: boolean;
  minTripDistanceKm: number;
  minOneWayKm: number;
  oneWayBaseFare: number;
  oneWayPerKmRate: number;
  oneWayReturnFactor: number;
  oneWayDriverAllowance: number;
  minDailyKm: number;
  roundTripPerKmRate: number;
  driverAllowancePerDay: number;
  nightHaltAllowance: number;
  freeWaitingMinutes: number;
  waitingChargePerMinute: number;
  waitingEnabled: boolean;
  maxWaitingCharge: number | null;
  bookingFee: number;
  platformFeePct: number;
  platformFeeFlat: number | null;
  taxRatePct: number | null;
  commissionRatePct: number | null;
  tollIncluded: boolean;
  statePermitNote: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

type PlanWithRelations = Prisma.OutstationRatePlanGetPayload<{
  include: {
    vehicleType: true;
    serviceZone: true;
  };
}>;

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code === 'P2002') return true;
  if (err.code === 'P2010' && typeof err.meta === 'object' && err.meta !== null) {
    const cause = (err.meta as { driverAdapterError?: { cause?: { kind?: string } } })
      .driverAdapterError?.cause;
    return cause?.kind === 'UniqueConstraintViolation';
  }
  return false;
}

export class AdminOutstationService {
  constructor(
    private readonly db: DatabaseService,
    private readonly adminServiceZoneService: AdminServiceZoneService,
    private readonly vehicleTypeService: VehicleTypeService,
  ) {}

  private toDto(row: PlanWithRelations): OutstationPlanDto {
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      description: row.description ?? null,
      originCityCode: row.originCityCode,
      serviceZoneId: row.serviceZoneId ?? null,
      serviceZoneName: row.serviceZone?.name ?? null,
      destinationCityName: row.destinationCityName ?? null,
      vehicleTypeId: row.vehicleTypeId,
      vehicleTypeCode: row.vehicleType.code,
      vehicleTypeName: vehicleTypeDisplayName(row.vehicleType),
      vehicleCategory: row.vehicleType.category,
      currency: row.currency,
      displayOrder: row.displayOrder,
      oneWayEnabled: row.oneWayEnabled,
      roundTripEnabled: row.roundTripEnabled,
      minTripDistanceKm: decNum(row.minTripDistanceKm),
      minOneWayKm: decNum(row.minOneWayKm),
      oneWayBaseFare: decNum(row.oneWayBaseFare),
      oneWayPerKmRate: decNum(row.oneWayPerKmRate),
      oneWayReturnFactor: decNum(row.oneWayReturnFactor),
      oneWayDriverAllowance: decNum(row.oneWayDriverAllowance),
      minDailyKm: decNum(row.minDailyKm),
      roundTripPerKmRate: decNum(row.roundTripPerKmRate),
      driverAllowancePerDay: decNum(row.driverAllowancePerDay),
      nightHaltAllowance: decNum(row.nightHaltAllowance),
      freeWaitingMinutes: row.freeWaitingMin,
      waitingChargePerMinute: decNum(row.waitingPerMin),
      waitingEnabled: row.waitingEnabled !== false,
      maxWaitingCharge: nullableDecNum(row.maxWaitingCharge),
      bookingFee: decNum(row.bookingFee),
      platformFeePct: decNum(row.platformFeePct),
      platformFeeFlat: nullableDecNum(row.platformFeeFlat),
      taxRatePct: nullableDecNum(row.taxRatePct),
      commissionRatePct: nullableDecNum(row.commissionRatePct),
      tollIncluded: row.tollIncluded,
      statePermitNote: row.statePermitNote ?? null,
      isActive: row.isActive,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private emitOutstationCatalogChange(
    action: string,
    entityId: string,
    originCityCode: string,
  ): void {
    emitPublicInvalidation(SOCKET_EVENT.CATALOG_OUTSTATION_UPDATED, {
      action,
      entityId,
      originCityCode,
      timestamp: Date.now(),
    });
  }

  private async normalizeCityAndZone(
    rawCityCode: string,
    serviceZoneId?: string | null,
  ): Promise<{ originCityCode: string; serviceZoneId: string | null }> {
    const originCityCode = rawCityCode.trim().toUpperCase() || 'GLOBAL';
    if (serviceZoneId) {
      if (originCityCode === 'GLOBAL') {
        throw new PricingAdminError(
          'Service-zone-scoped outstation plans require a specific originCityCode (not GLOBAL)',
          'VALIDATION',
          400,
        );
      }
      await this.adminServiceZoneService.assertZoneBelongsToCity(serviceZoneId, originCityCode);
      return { originCityCode, serviceZoneId };
    }
    return { originCityCode, serviceZoneId: null };
  }

  async listPlans(query: ListOutstationPlansQuery): Promise<{
    plans: OutstationPlanDto[];
    summary: {
      totalPlans: number;
      activePlans: number;
      citiesCount: number;
      vehiclesCount: number;
    };
  }> {
    const cityFilter = query.originCityCode?.trim().toUpperCase();
    const search = query.search?.trim().toLowerCase();

    const rows = await this.db.client.outstationRatePlan.findMany({
      where: {
        ...(cityFilter && cityFilter !== 'ALL' ? { originCityCode: cityFilter } : {}),
        ...(query.vehicleTypeId ? { vehicleTypeId: query.vehicleTypeId } : {}),
        ...(query.status === 'active'
          ? { isActive: true }
          : query.status === 'inactive'
            ? { isActive: false }
            : {}),
      },
      orderBy: [
        { displayOrder: 'asc' },
        { originCityCode: 'asc' },
        { vehicleType: { displayOrder: 'asc' } },
      ],
      include: {
        vehicleType: true,
        serviceZone: true,
      },
    });

    const filtered = search
      ? rows.filter(
          (r) =>
            r.name.toLowerCase().includes(search) ||
            r.code.toLowerCase().includes(search) ||
            r.originCityCode.toLowerCase().includes(search) ||
            (r.destinationCityName ?? '').toLowerCase().includes(search) ||
            vehicleTypeDisplayName(r.vehicleType).toLowerCase().includes(search),
        )
      : rows;

    const plans = filtered.map((r) => this.toDto(r));
    const cities = new Set(plans.map((p) => p.originCityCode));
    const vehicles = new Set(plans.map((p) => p.vehicleTypeId));

    return {
      plans,
      summary: {
        totalPlans: plans.length,
        activePlans: plans.filter((p) => p.isActive).length,
        citiesCount: cities.size,
        vehiclesCount: vehicles.size,
      },
    };
  }

  async createPlan(body: CreateOutstationPlanBody, actorId: string): Promise<OutstationPlanDto> {
    const code = body.code.trim().toUpperCase();
    const existingCode = await this.db.client.outstationRatePlan.findUnique({ where: { code } });
    if (existingCode) {
      throw new OutstationPlanConflictError(`Outstation plan code '${code}' already exists`);
    }

    await this.vehicleTypeService.requireActive(body.vehicleTypeId);
    const { originCityCode, serviceZoneId } = await this.normalizeCityAndZone(
      body.originCityCode,
      body.serviceZoneId ?? null,
    );
    const destinationCityName = body.destinationCityName?.trim() || null;

    let created: OutstationPlanDto;
    try {
      created = await this.db.client.$transaction(async (tx) => {
        const row = await tx.outstationRatePlan.create({
          data: {
            id: randomUUID(),
            code,
            name: body.name.trim(),
            description: body.description?.trim() || null,
            originCityCode,
            serviceZoneId,
            destinationCityName,
            vehicleTypeId: body.vehicleTypeId,
            displayOrder: body.displayOrder,
            oneWayEnabled: body.oneWayEnabled,
            roundTripEnabled: body.roundTripEnabled,
            minTripDistanceKm: new Prisma.Decimal(body.minTripDistanceKm),
            minOneWayKm: new Prisma.Decimal(body.minOneWayKm),
            oneWayBaseFare: new Prisma.Decimal(body.oneWayBaseFare),
            oneWayPerKmRate: new Prisma.Decimal(body.oneWayPerKmRate),
            oneWayReturnFactor: new Prisma.Decimal(body.oneWayReturnFactor),
            oneWayDriverAllowance: new Prisma.Decimal(body.oneWayDriverAllowance),
            minDailyKm: new Prisma.Decimal(body.minDailyKm),
            roundTripPerKmRate: new Prisma.Decimal(body.roundTripPerKmRate),
            driverAllowancePerDay: new Prisma.Decimal(body.driverAllowancePerDay),
            nightHaltAllowance: new Prisma.Decimal(body.nightHaltAllowance),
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
            tollIncluded: body.tollIncluded,
            statePermitNote: body.statePermitNote?.trim() || null,
            isActive: body.isActive,
            createdBy: actorId,
          },
          include: { vehicleType: true, serviceZone: true },
        });
        const dto = this.toDto(row);
        await recordAdminAction(tx, {
          actorId,
          action: 'CREATE',
          entityType: 'outstation_rate_plan',
          entityId: row.id,
          summary: `Created outstation plan ${dto.code} (${dto.name}) for ${dto.vehicleTypeName}`,
          after: dto,
        });
        return dto;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new OutstationPlanConflictError(
          'An active outstation plan already exists for this vehicle type, origin city/zone, and destination corridor',
        );
      }
      throw err;
    }

    this.emitOutstationCatalogChange('plan_created', created.id, created.originCityCode);
    return created;
  }

  async updatePlan(
    id: string,
    body: UpdateOutstationPlanBody,
    actorId: string,
  ): Promise<OutstationPlanDto> {
    const existing = await this.db.client.outstationRatePlan.findUnique({
      where: { id },
      include: { vehicleType: true, serviceZone: true },
    });
    if (!existing) {
      throw new OutstationPlanNotFoundError(id);
    }

    const nextOneWayEnabled = body.oneWayEnabled ?? existing.oneWayEnabled;
    const nextRoundTripEnabled = body.roundTripEnabled ?? existing.roundTripEnabled;
    if (!nextOneWayEnabled && !nextRoundTripEnabled) {
      throw new PricingAdminError(
        'Enable at least One-Way or Round-Trip on the outstation plan',
        'VALIDATION',
        400,
      );
    }

    const nextCode = body.code ? body.code.trim().toUpperCase() : existing.code;
    if (nextCode !== existing.code) {
      const conflict = await this.db.client.outstationRatePlan.findUnique({
        where: { code: nextCode },
      });
      if (conflict && conflict.id !== id) {
        throw new OutstationPlanConflictError(`Outstation plan code '${nextCode}' already exists`);
      }
    }

    const nextVehicleTypeId = body.vehicleTypeId ?? existing.vehicleTypeId;
    if (body.vehicleTypeId && body.vehicleTypeId !== existing.vehicleTypeId) {
      await this.vehicleTypeService.requireActive(body.vehicleTypeId);
    }

    const rawCityCode = body.originCityCode ?? existing.originCityCode;
    const rawZoneId =
      body.serviceZoneId !== undefined ? body.serviceZoneId : existing.serviceZoneId;
    const { originCityCode, serviceZoneId } = await this.normalizeCityAndZone(
      rawCityCode,
      rawZoneId,
    );

    const beforeDto = this.toDto(existing);
    let updated: OutstationPlanDto;
    try {
      updated = await this.db.client.$transaction(async (tx) => {
        const row = await tx.outstationRatePlan.update({
          where: { id },
          data: {
            code: nextCode,
            ...(body.name !== undefined ? { name: body.name.trim() } : {}),
            ...(body.description !== undefined
              ? { description: body.description?.trim() || null }
              : {}),
            originCityCode,
            serviceZoneId,
            ...(body.destinationCityName !== undefined
              ? { destinationCityName: body.destinationCityName?.trim() || null }
              : {}),
            vehicleTypeId: nextVehicleTypeId,
            ...(body.displayOrder !== undefined ? { displayOrder: body.displayOrder } : {}),
            oneWayEnabled: nextOneWayEnabled,
            roundTripEnabled: nextRoundTripEnabled,
            ...(body.minTripDistanceKm !== undefined
              ? { minTripDistanceKm: new Prisma.Decimal(body.minTripDistanceKm) }
              : {}),
            ...(body.minOneWayKm !== undefined
              ? { minOneWayKm: new Prisma.Decimal(body.minOneWayKm) }
              : {}),
            ...(body.oneWayBaseFare !== undefined
              ? { oneWayBaseFare: new Prisma.Decimal(body.oneWayBaseFare) }
              : {}),
            ...(body.oneWayPerKmRate !== undefined
              ? { oneWayPerKmRate: new Prisma.Decimal(body.oneWayPerKmRate) }
              : {}),
            ...(body.oneWayReturnFactor !== undefined
              ? { oneWayReturnFactor: new Prisma.Decimal(body.oneWayReturnFactor) }
              : {}),
            ...(body.oneWayDriverAllowance !== undefined
              ? { oneWayDriverAllowance: new Prisma.Decimal(body.oneWayDriverAllowance) }
              : {}),
            ...(body.minDailyKm !== undefined
              ? { minDailyKm: new Prisma.Decimal(body.minDailyKm) }
              : {}),
            ...(body.roundTripPerKmRate !== undefined
              ? { roundTripPerKmRate: new Prisma.Decimal(body.roundTripPerKmRate) }
              : {}),
            ...(body.driverAllowancePerDay !== undefined
              ? { driverAllowancePerDay: new Prisma.Decimal(body.driverAllowancePerDay) }
              : {}),
            ...(body.nightHaltAllowance !== undefined
              ? { nightHaltAllowance: new Prisma.Decimal(body.nightHaltAllowance) }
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
                    body.maxWaitingCharge != null
                      ? new Prisma.Decimal(body.maxWaitingCharge)
                      : null,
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
            ...(body.tollIncluded !== undefined ? { tollIncluded: body.tollIncluded } : {}),
            ...(body.statePermitNote !== undefined
              ? { statePermitNote: body.statePermitNote?.trim() || null }
              : {}),
            ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
          },
          include: { vehicleType: true, serviceZone: true },
        });
        const dto = this.toDto(row);
        await recordAdminAction(tx, {
          actorId,
          action: 'UPDATE',
          entityType: 'outstation_rate_plan',
          entityId: row.id,
          summary: `Updated outstation plan ${dto.code} (${dto.name})`,
          before: beforeDto,
          after: dto,
        });
        return dto;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new OutstationPlanConflictError(
          'Another active outstation plan already covers this vehicle type, origin city/zone, and destination corridor',
        );
      }
      throw err;
    }

    this.emitOutstationCatalogChange('plan_updated', updated.id, updated.originCityCode);
    return updated;
  }

  async deletePlan(id: string, actorId: string): Promise<void> {
    const existing = await this.db.client.outstationRatePlan.findUnique({
      where: { id },
      include: { vehicleType: true, serviceZone: true },
    });
    if (!existing) {
      throw new OutstationPlanNotFoundError(id);
    }

    const beforeDto = this.toDto(existing);
    try {
      await this.db.client.$transaction(async (tx) => {
        await tx.outstationRatePlan.delete({ where: { id } });
        await recordAdminAction(tx, {
          actorId,
          action: 'DELETE',
          entityType: 'outstation_rate_plan',
          entityId: id,
          summary: `Deleted outstation plan ${beforeDto.code}`,
          before: beforeDto,
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
        throw new OutstationPlanConflictError(
          'This outstation plan has already been used on rides and cannot be deleted; deactivate it instead',
        );
      }
      throw err;
    }

    this.emitOutstationCatalogChange('plan_deleted', id, beforeDto.originCityCode);
  }
}
