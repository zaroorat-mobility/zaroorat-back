import { DatabaseService } from '@core/database';
import { Prisma } from '../../../../generated/prisma/index.js';
import { lockForAudit, recordAdminAction, type AuditActor } from '../../audit/index.js';
import { generateUniqueCode, normalizePromoCode } from '../shared/code.util.js';
import {
  PromotionConflictError,
  PromotionNotFoundError,
  PromotionsAdminError,
} from '../promotions.errors.js';
import type { CreatePromotionBody, ListPromotionsQuery, UpdatePromotionBody } from '../schemas.js';

function toNum(value: { toString(): string } | number | null | undefined): number | null {
  if (value == null) return null;
  return typeof value === 'number' ? value : Number(value.toString());
}

function normalizeDiscountType(raw: string): 'PERCENT' | 'FIXED' {
  const upper = raw.trim().toUpperCase();
  if (upper === 'PERCENT' || upper === 'PERCENTAGE') return 'PERCENT';
  return 'FIXED';
}

function resolveEffectiveMaxEligibleRides(
  input: { maxEligibleRides?: number | null | undefined; firstRideOnly?: boolean | undefined },
  fallback: number | null,
): number | null {
  if (input.maxEligibleRides !== undefined) {
    return input.maxEligibleRides ?? null;
  }
  if (input.firstRideOnly !== undefined) {
    return input.firstRideOnly ? 1 : null;
  }
  return fallback;
}

export interface PromotionDto {
  id: string;
  code: string;
  title: string | null;
  description: string | null;
  discountType: 'PERCENT' | 'FIXED';
  discountValue: number;
  maxDiscount: number | null;
  minFare: number;
  applicableCity: string | null;
  applicableVehicleTypeId: string | null;
  firstRideOnly: boolean;
  maxEligibleRides: number | null;
  usageLimitTotal: number | null;
  usageLimitPerUser: number | null;
  usedCount: number;
  validFrom: string;
  validTo: string;
  isActive: boolean;
  status: 'active' | 'inactive';
  createdAt: string;
}

export class AdminPromotionService {
  constructor(private readonly databaseService: DatabaseService) {}

  private toDto(row: {
    id: string;
    code: string;
    title: string | null;
    description: string | null;
    discountType: string;
    discountValue: { toString(): string };
    maxDiscount: { toString(): string } | null;
    minFare: { toString(): string };
    applicableCity: string | null;
    applicableVehicleType: string | null;
    firstRideOnly: boolean;
    maxEligibleRides?: number | null;
    usageLimitTotal: number | null;
    usageLimitPerUser: number | null;
    usedCount: number;
    validFrom: Date;
    validTo: Date;
    isActive: boolean;
    createdAt: Date;
  }): PromotionDto {
    const maxEligibleRides = row.maxEligibleRides ?? (row.firstRideOnly ? 1 : null);
    return {
      id: row.id,
      code: row.code,
      title: row.title,
      description: row.description,
      discountType: normalizeDiscountType(row.discountType),
      discountValue: toNum(row.discountValue) ?? 0,
      maxDiscount: toNum(row.maxDiscount),
      minFare: toNum(row.minFare) ?? 0,
      applicableCity: row.applicableCity,
      applicableVehicleTypeId: row.applicableVehicleType,
      firstRideOnly: maxEligibleRides === 1,
      maxEligibleRides,
      usageLimitTotal: row.usageLimitTotal,
      usageLimitPerUser: row.usageLimitPerUser,
      usedCount: row.usedCount,
      validFrom: row.validFrom.toISOString(),
      validTo: row.validTo.toISOString(),
      isActive: row.isActive,
      status: row.isActive ? 'active' : 'inactive',
      createdAt: row.createdAt.toISOString(),
    };
  }

  private async isCodeTaken(
    code: string,
    excludePromotionId?: string,
    client = this.databaseService.client,
  ): Promise<boolean> {
    const [promoClash, couponClash] = await Promise.all([
      client.promotion.findFirst({
        where: {
          code,
          ...(excludePromotionId ? { id: { not: excludePromotionId } } : {}),
        },
        select: { id: true },
      }),
      client.coupon.findFirst({
        where: { code },
        select: { id: true },
      }),
    ]);
    return Boolean(promoClash || couponClash);
  }

  async list(query: ListPromotionsQuery): Promise<{
    data: PromotionDto[];
    meta: { currentPage: number; totalPages: number; pageSize: number; totalCount: number };
  }> {
    const where: Prisma.PromotionWhereInput = {};
    if (query.status === 'active') where.isActive = true;
    if (query.status === 'inactive') where.isActive = false;
    if (query.search) {
      where.OR = [
        { code: { contains: query.search, mode: 'insensitive' } },
        { title: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const totalCount = await this.databaseService.client.promotion.count({ where });
    const rows = await this.databaseService.client.promotion.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return {
      data: rows.map((r) => this.toDto(r)),
      meta: {
        currentPage: query.page,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
        pageSize: query.limit,
        totalCount,
      },
    };
  }

  async getById(id: string): Promise<PromotionDto> {
    const row = await this.databaseService.client.promotion.findUnique({ where: { id } });
    if (!row) throw new PromotionNotFoundError();
    return this.toDto(row);
  }

  async create(body: CreatePromotionBody, actor: AuditActor): Promise<PromotionDto> {
    let code = body.code ? normalizePromoCode(body.code) : '';
    if (code) {
      if (await this.isCodeTaken(code)) {
        throw new PromotionConflictError(
          `Code "${code}" is already in use by a promotion or coupon`,
        );
      }
    } else {
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = generateUniqueCode(body.title, 'PROMO');
        if (!(await this.isCodeTaken(candidate))) {
          code = candidate;
          break;
        }
      }
      if (!code) {
        throw new PromotionConflictError('Unable to allocate a unique promotion code');
      }
    }

    if (body.applicableCity === 'GLOBAL') {
      throw new PromotionsAdminError(
        'Leave city blank for all cities instead of using "GLOBAL"',
        'VALIDATION',
        400,
      );
    }

    if (body.applicableVehicleTypeId) {
      const vt = await this.databaseService.client.vehicleType.findUnique({
        where: { id: body.applicableVehicleTypeId },
      });
      if (!vt) throw new PromotionConflictError('Vehicle type was not found');
    }

    const maxEligibleRides = resolveEffectiveMaxEligibleRides(body, null);

    return this.databaseService.transactionManager.execute(async (tx) => {
      const row = await tx.promotion.create({
        data: {
          code,
          title: body.title ?? null,
          description: body.description ?? null,
          discountType: normalizeDiscountType(body.discountType),
          discountValue: body.discountValue,
          maxDiscount: body.maxDiscount ?? null,
          minFare: body.minFare ?? 0,
          applicableCity: body.applicableCity ?? null,
          applicableVehicleType: body.applicableVehicleTypeId ?? null,
          firstRideOnly: maxEligibleRides === 1,
          maxEligibleRides,
          usageLimitTotal: body.usageLimitTotal ?? null,
          usageLimitPerUser: body.usageLimitPerUser === undefined ? 1 : body.usageLimitPerUser,
          validFrom: body.validFrom,
          validTo: body.validTo,
          isActive: body.isActive ?? true,
        },
      });
      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'promotion',
        entityId: row.id,
        summary: `Promotion ${row.code} created`,
        after: row,
        result: 'SUCCESS',
      });
      return this.toDto(row);
    });
  }

  async update(id: string, body: UpdatePromotionBody, actor: AuditActor): Promise<PromotionDto> {
    return this.databaseService.transactionManager.execute(async (tx) => {
      await lockForAudit(tx, 'promotions', id);
      const existing = await tx.promotion.findUnique({ where: { id } });
      if (!existing) throw new PromotionNotFoundError();

      const nextCode = body.code !== undefined ? normalizePromoCode(body.code) : undefined;
      if (nextCode && (await this.isCodeTaken(nextCode, id, tx as never))) {
        throw new PromotionConflictError(
          `Code "${nextCode}" is already in use by a promotion or coupon`,
        );
      }

      if (body.applicableCity === 'GLOBAL') {
        throw new PromotionsAdminError(
          'Leave city blank for all cities instead of using "GLOBAL"',
          'VALIDATION',
          400,
        );
      }

      if (body.applicableVehicleTypeId) {
        const vt = await tx.vehicleType.findUnique({
          where: { id: body.applicableVehicleTypeId },
          select: { id: true },
        });
        if (!vt) throw new PromotionConflictError('Vehicle type was not found');
      }

      const mergedDiscountType =
        body.discountType !== undefined
          ? normalizeDiscountType(body.discountType)
          : normalizeDiscountType(existing.discountType);
      const mergedDiscountValue =
        body.discountValue !== undefined
          ? body.discountValue
          : (toNum(existing.discountValue) ?? 0);
      const mergedMaxDiscount =
        body.maxDiscount !== undefined ? body.maxDiscount : toNum(existing.maxDiscount);
      const mergedValidFrom = body.validFrom !== undefined ? body.validFrom : existing.validFrom;
      const mergedValidTo = body.validTo !== undefined ? body.validTo : existing.validTo;
      const mergedUsageLimitTotal =
        body.usageLimitTotal !== undefined ? body.usageLimitTotal : existing.usageLimitTotal;

      if (mergedValidTo <= mergedValidFrom) {
        throw new PromotionsAdminError('validTo must be after validFrom', 'VALIDATION', 400);
      }
      if (mergedDiscountType === 'PERCENT') {
        if (mergedDiscountValue > 100) {
          throw new PromotionsAdminError(
            'A percentage discount cannot exceed 100',
            'VALIDATION',
            400,
          );
        }
        if (mergedMaxDiscount == null || mergedMaxDiscount <= 0) {
          throw new PromotionsAdminError(
            'A percentage promotion requires a positive maximum discount',
            'VALIDATION',
            400,
          );
        }
      }
      if (mergedUsageLimitTotal != null && mergedUsageLimitTotal < existing.usedCount) {
        throw new PromotionConflictError(
          `Usage limit (${mergedUsageLimitTotal}) cannot be lower than already redeemed count (${existing.usedCount})`,
        );
      }

      const currentMaxEligible = existing.maxEligibleRides ?? (existing.firstRideOnly ? 1 : null);
      const hasRideLimitChange =
        body.maxEligibleRides !== undefined || body.firstRideOnly !== undefined;
      const nextMaxEligibleRides = resolveEffectiveMaxEligibleRides(body, currentMaxEligible);

      const row = await tx.promotion.update({
        where: { id },
        data: {
          ...(nextCode !== undefined ? { code: nextCode } : {}),
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.discountType !== undefined
            ? { discountType: normalizeDiscountType(body.discountType) }
            : {}),
          ...(body.discountValue !== undefined ? { discountValue: body.discountValue } : {}),
          ...(body.maxDiscount !== undefined ? { maxDiscount: body.maxDiscount } : {}),
          ...(body.minFare !== undefined ? { minFare: body.minFare } : {}),
          ...(body.applicableCity !== undefined ? { applicableCity: body.applicableCity } : {}),
          ...(body.applicableVehicleTypeId !== undefined
            ? { applicableVehicleType: body.applicableVehicleTypeId }
            : {}),
          ...(hasRideLimitChange
            ? {
                maxEligibleRides: nextMaxEligibleRides,
                firstRideOnly: nextMaxEligibleRides === 1,
              }
            : {}),
          ...(body.usageLimitTotal !== undefined ? { usageLimitTotal: body.usageLimitTotal } : {}),
          ...(body.usageLimitPerUser !== undefined
            ? { usageLimitPerUser: body.usageLimitPerUser }
            : {}),
          ...(body.validFrom !== undefined ? { validFrom: body.validFrom } : {}),
          ...(body.validTo !== undefined ? { validTo: body.validTo } : {}),
          ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        },
      });
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'promotion',
        entityId: id,
        summary: `Promotion ${row.code} updated`,
        before: existing,
        after: row,
        result: 'SUCCESS',
      });
      return this.toDto(row);
    });
  }

  async activate(id: string, actor: AuditActor): Promise<PromotionDto> {
    return this.update(id, { isActive: true }, actor);
  }

  async deactivate(id: string, actor: AuditActor): Promise<PromotionDto> {
    return this.update(id, { isActive: false }, actor);
  }
}
