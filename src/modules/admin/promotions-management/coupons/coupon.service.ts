import { randomBytes } from 'node:crypto';
import { DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { lockForAudit, recordAdminAction, type AuditActor } from '../../audit/index.js';
import { Prisma } from '../../../../generated/prisma/index.js';
import {
  CampaignNotFoundError,
  CouponBatchExhaustedError,
  CouponBatchNotFoundError,
  CouponConflictError,
  CouponNotFoundError,
  PromotionNotFoundError,
} from '../promotions.errors.js';
import { normalizePromoCode } from '../shared/code.util.js';
import type {
  CreateCouponBatchBody,
  CreateManualCouponBody,
  GenerateCouponsBody,
  ListCouponBatchesQuery,
  ListCouponsQuery,
  UpdateCouponBody,
} from '../schemas.js';

function randomSuffix(len = 8): string {
  return randomBytes(Math.ceil(len / 2))
    .toString('hex')
    .slice(0, len)
    .toUpperCase();
}

export interface CouponBatchDto {
  id: string;
  campaignId: string | null;
  promotionId: string;
  promotionCode: string;
  name: string | null;
  prefix: string | null;
  totalCount: number;
  generatedCount: number;
  perUserLimit: number;
  expiresAt: string | null;
  isActive: boolean;
  status: 'active' | 'inactive';
  createdAt: string;
}

export interface CouponDto {
  id: string;
  batchId: string;
  code: string;
  userId: string | null;
  status: string;
  redeemedRideId: string | null;
  assignedAt: string | null;
  redeemedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export class AdminCouponService {
  constructor(private readonly databaseService: DatabaseService) {}

  private toBatchDto(row: {
    id: string;
    campaignId: string | null;
    promotionId: string;
    name: string | null;
    prefix: string | null;
    totalCount: number;
    generatedCount: number;
    perUserLimit: number;
    expiresAt: Date | null;
    isActive: boolean;
    createdAt: Date;
    promotion?: { code: string };
  }): CouponBatchDto {
    return {
      id: row.id,
      campaignId: row.campaignId,
      promotionId: row.promotionId,
      promotionCode: row.promotion?.code ?? '',
      name: row.name,
      prefix: row.prefix,
      totalCount: row.totalCount,
      generatedCount: row.generatedCount,
      perUserLimit: row.perUserLimit,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      isActive: row.isActive,
      status: row.isActive ? 'active' : 'inactive',
      createdAt: row.createdAt.toISOString(),
    };
  }

  private toCouponDto(row: {
    id: string;
    batchId: string;
    code: string;
    userId: string | null;
    status: string;
    redeemedRideId: string | null;
    assignedAt: Date | null;
    redeemedAt: Date | null;
    expiresAt: Date | null;
    createdAt: Date;
  }): CouponDto {
    return {
      id: row.id,
      batchId: row.batchId,
      code: row.code,
      userId: row.userId,
      status: row.status,
      redeemedRideId: row.redeemedRideId,
      assignedAt: row.assignedAt?.toISOString() ?? null,
      redeemedAt: row.redeemedAt?.toISOString() ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async listBatches(query: ListCouponBatchesQuery): Promise<{
    data: CouponBatchDto[];
    meta: { currentPage: number; totalPages: number; pageSize: number; totalCount: number };
  }> {
    const where: Prisma.CouponBatchWhereInput = {};
    if (query.status === 'active') where.isActive = true;
    if (query.status === 'inactive') where.isActive = false;
    if (query.promotionId) where.promotionId = query.promotionId;
    if (query.campaignId) where.campaignId = query.campaignId;
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { prefix: { contains: query.search, mode: 'insensitive' } },
        { promotion: { code: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const totalCount = await this.databaseService.client.couponBatch.count({ where });
    const rows = await this.databaseService.client.couponBatch.findMany({
      where,
      include: { promotion: true },
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return {
      data: rows.map((r) => this.toBatchDto(r)),
      meta: {
        currentPage: query.page,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
        pageSize: query.limit,
        totalCount,
      },
    };
  }

  async getBatch(id: string): Promise<CouponBatchDto> {
    const row = await this.databaseService.client.couponBatch.findUnique({
      where: { id },
      include: { promotion: true },
    });
    if (!row) throw new CouponBatchNotFoundError();
    return this.toBatchDto(row);
  }

  async createBatch(body: CreateCouponBatchBody, actor: AuditActor): Promise<CouponBatchDto> {
    const promotion = await this.databaseService.client.promotion.findUnique({
      where: { id: body.promotionId },
    });
    if (!promotion) throw new PromotionNotFoundError();

    if (body.campaignId) {
      const campaign = await this.databaseService.client.promoCampaign.findUnique({
        where: { id: body.campaignId },
      });
      if (!campaign) throw new CampaignNotFoundError();
    }

    const manualCodes = (body.manualCodes ?? []).map(normalizePromoCode);
    if (manualCodes.length > 0) {
      const uniqueManual = new Set(manualCodes);
      if (uniqueManual.size !== manualCodes.length) {
        throw new CouponConflictError('Duplicate codes found in manual coupon list');
      }
      const [existingPromos, existingCoupons] = await Promise.all([
        this.databaseService.client.promotion.findMany({
          where: { code: { in: manualCodes } },
          select: { code: true },
        }),
        this.databaseService.client.coupon.findMany({
          where: { code: { in: manualCodes } },
          select: { code: true },
        }),
      ]);
      const conflict = existingPromos[0]?.code ?? existingCoupons[0]?.code;
      if (conflict) {
        throw new CouponConflictError(
          `Code "${conflict}" is already in use by a promotion or coupon`,
        );
      }
    }

    // The batch, its first coupons and the audit row are one change.
    const batchId = await this.databaseService.transactionManager.execute(async (tx) => {
      const batch = await tx.couponBatch.create({
        data: {
          promotionId: body.promotionId,
          campaignId: body.campaignId ?? null,
          name: body.name ?? null,
          prefix: body.prefix?.trim().toUpperCase() ?? null,
          totalCount: body.totalCount,
          generatedCount: 0,
          perUserLimit: body.perUserLimit ?? 1,
          expiresAt: body.expiresAt ?? null,
          isActive: body.isActive ?? true,
        },
      });
      let generatedCount = 0;
      if (manualCodes.length > 0) {
        await tx.coupon.createMany({
          data: manualCodes.map((code) => ({
            batchId: batch.id,
            code,
            status: 'ACTIVE' as const,
            expiresAt: batch.expiresAt,
          })),
        });
        generatedCount = await tx.coupon.count({ where: { batchId: batch.id } });
        await tx.couponBatch.update({
          where: { id: batch.id },
          data: { generatedCount },
        });
      }
      const remaining = Math.max(0, batch.totalCount - generatedCount);
      if (body.generateNow !== false && remaining > 0) {
        generatedCount = await this.mint(tx, batch, remaining);
      }
      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'coupon_batch',
        entityId: batch.id,
        summary: `Coupon batch created with ${generatedCount} coupons`,
        after: { ...batch, generatedCount },
        result: 'SUCCESS',
      });
      return batch.id;
    });
    return this.getBatch(batchId);
  }

  async generateCoupons(
    batchId: string,
    body: GenerateCouponsBody,
    actor: AuditActor,
  ): Promise<CouponBatchDto> {
    await this.databaseService.transactionManager.execute(async (tx) => {
      // Locked, so two concurrent requests cannot both read the same `remaining` and
      // mint past the cap, nor log the same starting count.
      await lockForAudit(tx, 'coupon_batches', batchId);
      const batch = await tx.couponBatch.findUnique({ where: { id: batchId } });
      if (!batch) throw new CouponBatchNotFoundError();
      if (!batch.isActive) {
        throw new CouponConflictError('Cannot generate coupons for an inactive batch');
      }
      if (batch.expiresAt && batch.expiresAt < new Date()) {
        throw new CouponConflictError('Cannot generate coupons for an expired batch');
      }

      // FR-019. `remaining || body.count` collapsed to `body.count` the moment the
      // batch was exhausted, because 0 is falsy — so the guard read
      // `Math.min(count, count)` and generation became unlimited. Repeated POSTs to
      // /generate minted unbounded coupons against a promotion.
      const remaining = Math.max(0, batch.totalCount - batch.generatedCount);
      if (remaining === 0) {
        throw new CouponBatchExhaustedError(
          `Batch has already generated all ${batch.totalCount} of its coupons`,
        );
      }
      const generatedCount = await this.mint(tx, batch, Math.min(body.count, remaining));
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'coupon_batch',
        entityId: batchId,
        summary: `${generatedCount - batch.generatedCount} coupons generated`,
        before: { generatedCount: batch.generatedCount, totalCount: batch.totalCount },
        after: { generatedCount, totalCount: batch.totalCount },
        result: 'SUCCESS',
      });
    });

    return this.getBatch(batchId);
  }

  private async assertCodeAvailable(
    tx: TransactionClient,
    code: string,
    excludeCouponId?: string,
  ): Promise<void> {
    const [promoClash, couponClash] = await Promise.all([
      tx.promotion.findFirst({ where: { code }, select: { id: true } }),
      tx.coupon.findFirst({
        where: { code, ...(excludeCouponId ? { id: { not: excludeCouponId } } : {}) },
        select: { id: true },
      }),
    ]);
    if (promoClash || couponClash) {
      throw new CouponConflictError(`Code "${code}" is already in use by a promotion or coupon`);
    }
  }

  async createManualCoupon(body: CreateManualCouponBody, actor: AuditActor): Promise<CouponDto> {
    const code = normalizePromoCode(body.code);
    return this.databaseService.transactionManager.execute(async (tx) => {
      await lockForAudit(tx, 'coupon_batches', body.batchId);
      const batch = await tx.couponBatch.findUnique({ where: { id: body.batchId } });
      if (!batch) throw new CouponBatchNotFoundError();
      if (batch.generatedCount >= batch.totalCount) {
        throw new CouponBatchExhaustedError(
          `Batch has reached its limit of ${batch.totalCount} coupons`,
        );
      }
      await this.assertCodeAvailable(tx, code);
      const coupon = await tx.coupon.create({
        data: {
          batchId: batch.id,
          code,
          status: body.status ?? 'ACTIVE',
          expiresAt: body.expiresAt !== undefined ? body.expiresAt : batch.expiresAt,
        },
      });
      const generated = await tx.coupon.count({ where: { batchId: batch.id } });
      await tx.couponBatch.update({
        where: { id: batch.id },
        data: { generatedCount: generated },
      });
      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'coupon',
        entityId: coupon.id,
        summary: `Manual coupon added to batch ${batch.name ?? batch.id}`,
        after: { couponId: coupon.id, batchId: batch.id, status: coupon.status },
        result: 'SUCCESS',
      });
      return this.toCouponDto(coupon);
    });
  }

  async updateCoupon(id: string, body: UpdateCouponBody, actor: AuditActor): Promise<CouponDto> {
    return this.databaseService.transactionManager.execute(async (tx) => {
      await lockForAudit(tx, 'coupons', id);
      const existing = await tx.coupon.findUnique({
        where: { id },
        include: { batch: { select: { expiresAt: true } } },
      });
      if (!existing) throw new CouponNotFoundError();
      if (existing.status === 'REDEEMED') {
        throw new CouponConflictError('Redeemed coupons cannot be modified');
      }

      const nextStatus = body.status ?? existing.status;
      const nextExpiresAt = body.expiresAt !== undefined ? body.expiresAt : existing.expiresAt;
      const batchExpiresAt = existing.batch?.expiresAt ?? null;
      const effectiveExpiry =
        nextExpiresAt && batchExpiresAt
          ? nextExpiresAt < batchExpiresAt
            ? nextExpiresAt
            : batchExpiresAt
          : (nextExpiresAt ?? batchExpiresAt);
      if (
        (nextStatus === 'ACTIVE' || nextStatus === 'ASSIGNED') &&
        effectiveExpiry &&
        effectiveExpiry < new Date()
      ) {
        throw new CouponConflictError(
          'Cannot keep or restore ACTIVE/ASSIGNED status with an expired date',
        );
      }

      const nextCode = body.code !== undefined ? normalizePromoCode(body.code) : undefined;
      if (nextCode && nextCode !== existing.code) {
        await this.assertCodeAvailable(tx, nextCode, id);
      }

      const updated = await tx.coupon.update({
        where: { id },
        data: {
          ...(nextCode !== undefined ? { code: nextCode } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
        },
      });
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'coupon',
        entityId: id,
        summary: `Coupon ${updated.id} updated`,
        before: { status: existing.status, expiresAt: existing.expiresAt },
        after: { status: updated.status, expiresAt: updated.expiresAt },
        result: 'SUCCESS',
      });
      return this.toCouponDto(updated);
    });
  }

  /// Returns the batch's new generated count. The codes themselves are redeemable
  /// value and never go into an audit row — only the counts do.
  private async mint(
    tx: TransactionClient,
    batch: { id: string; prefix: string | null; expiresAt: Date | null },
    count: number,
  ): Promise<number> {
    const prefix = (batch.prefix ?? 'CPN').toUpperCase();
    const candidates = Array.from({ length: count }, () => `${prefix}${randomSuffix(8)}`);
    const [existingPromos, existingCoupons] = await Promise.all([
      tx.promotion.findMany({
        where: { code: { in: candidates } },
        select: { code: true },
      }),
      tx.coupon.findMany({
        where: { code: { in: candidates } },
        select: { code: true },
      }),
    ]);
    const blocked = new Set([
      ...existingPromos.map((p) => p.code),
      ...existingCoupons.map((c) => c.code),
    ]);
    const codes = candidates.map((c) => {
      let current = c;
      while (blocked.has(current)) {
        current = `${prefix}${randomSuffix(8)}`;
      }
      blocked.add(current);
      return current;
    });

    await tx.coupon.createMany({
      data: codes.map((code) => ({
        batchId: batch.id,
        code,
        status: 'ACTIVE' as const,
        expiresAt: batch.expiresAt,
      })),
      skipDuplicates: true,
    });
    const generated = await tx.coupon.count({ where: { batchId: batch.id } });
    await tx.couponBatch.update({
      where: { id: batch.id },
      data: {
        generatedCount: generated,
        // `totalCount` is the cap an operator set, not a running tally. Raising
        // it to match whatever was generated made the cap unenforceable and
        // hid that it had been breached.
      },
    });
    return generated;
  }

  async listCoupons(query: ListCouponsQuery): Promise<{
    data: CouponDto[];
    meta: { currentPage: number; totalPages: number; pageSize: number; totalCount: number };
  }> {
    const where: Prisma.CouponWhereInput = {};
    if (query.batchId) where.batchId = query.batchId;
    if (query.status !== 'all') where.status = query.status;
    if (query.search) {
      where.code = { contains: query.search, mode: 'insensitive' };
    }

    const totalCount = await this.databaseService.client.coupon.count({ where });
    const rows = await this.databaseService.client.coupon.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return {
      data: rows.map((r) => this.toCouponDto(r)),
      meta: {
        currentPage: query.page,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
        pageSize: query.limit,
        totalCount,
      },
    };
  }

  async activateBatch(id: string, actor: AuditActor): Promise<CouponBatchDto> {
    return this.setBatchActive(id, true, actor);
  }

  async deactivateBatch(id: string, actor: AuditActor): Promise<CouponBatchDto> {
    return this.setBatchActive(id, false, actor);
  }

  private async setBatchActive(
    id: string,
    isActive: boolean,
    actor: AuditActor,
  ): Promise<CouponBatchDto> {
    return this.databaseService.transactionManager.execute(async (tx) => {
      await lockForAudit(tx, 'coupon_batches', id);
      const existing = await tx.couponBatch.findUnique({ where: { id } });
      if (!existing) throw new CouponBatchNotFoundError();
      const row = await tx.couponBatch.update({
        where: { id },
        data: { isActive },
        include: { promotion: true },
      });
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'coupon_batch',
        entityId: id,
        summary: `Coupon batch ${isActive ? 'activated' : 'deactivated'}`,
        before: { isActive: existing.isActive },
        after: { isActive: row.isActive },
        result: 'SUCCESS',
      });
      return this.toBatchDto(row);
    });
  }
}
