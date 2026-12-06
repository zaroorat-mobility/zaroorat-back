import { DatabaseService } from '@core/database';
import { Prisma } from '../../../../generated/prisma/index.js';
import { PromotionNotFoundError } from '../promotions.errors.js';
import type { ReportOverviewQuery } from '../schemas.js';

function toNum(value: { toString(): string } | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === 'number' ? value : Number(value.toString());
}

export interface ReportOverviewDto {
  totalUsage: number;
  totalDiscountAmount: number;
  revenueImpact: number;
  uniqueUsers: number;
  activePromotions: number;
  promotions: Array<{
    id: string;
    code: string;
    title: string | null;
    usedCount: number;
    usageLimitTotal: number | null;
    discountAmount: number;
    uniqueUsers: number;
  }>;
}

export interface PromotionPerformanceDto {
  id: string;
  code: string;
  title: string | null;
  usedCount: number;
  usageLimitTotal: number | null;
  usageLimitPerUser: number | null;
  totalDiscountAmount: number;
  revenueImpact: number;
  uniqueUsers: number;
  redemptionRate: number | null;
  recentRedemptions: Array<{
    id: string;
    userId: string;
    rideId: string | null;
    discountAmount: number;
    redeemedAt: string;
  }>;
}

export class AdminPromoReportService {
  constructor(private readonly databaseService: DatabaseService) {}

  private buildDateRange(query: ReportOverviewQuery): Prisma.DateTimeFilter | undefined {
    if (!query.from && !query.to) return undefined;
    const filter: Prisma.DateTimeFilter = {};
    if (query.from) filter.gte = query.from;
    if (query.to) {
      // Include full calendar day when `to` is supplied as midnight UTC.
      const to = new Date(query.to);
      if (
        to.getUTCHours() === 0 &&
        to.getUTCMinutes() === 0 &&
        to.getUTCSeconds() === 0 &&
        to.getUTCMilliseconds() === 0
      ) {
        to.setUTCHours(23, 59, 59, 999);
      }
      filter.lte = to;
    }
    return filter;
  }

  async overview(query: ReportOverviewQuery): Promise<ReportOverviewDto> {
    const now = new Date();
    const dateRange = this.buildDateRange(query);
    const where: Prisma.PromotionRedemptionWhereInput = dateRange ? { redeemedAt: dateRange } : {};

    const [agg, byPromo, activeCandidates, rideRedemptions] = await Promise.all([
      this.databaseService.client.promotionRedemption.aggregate({
        where,
        _count: { id: true },
        _sum: { discountAmount: true },
      }),
      this.databaseService.client.promotionRedemption.groupBy({
        by: ['promotionId'],
        where,
        _count: { id: true },
        _sum: { discountAmount: true },
      }),
      this.databaseService.client.promotion.findMany({
        where: {
          isActive: true,
          validFrom: { lte: now },
          validTo: { gte: now },
        },
        select: { usageLimitTotal: true, usedCount: true },
      }),
      this.databaseService.client.promotionRedemption.findMany({
        where: { ...where, rideId: { not: null } },
        select: { rideId: true, userId: true },
      }),
    ]);

    const activePromotions = activeCandidates.filter(
      (p) => p.usageLimitTotal == null || p.usedCount < p.usageLimitTotal,
    ).length;

    const rideIds = Array.from(
      new Set(rideRedemptions.map((r) => r.rideId).filter((id): id is string => Boolean(id))),
    );
    const fareAgg = rideIds.length
      ? await this.databaseService.client.rideFare.aggregate({
          where: { rideId: { in: rideIds } },
          _sum: { totalFare: true },
        })
      : null;

    // Single query for unique rider count globally and per promotion
    const uniqueUsersSet = new Set(rideRedemptions.map((r) => r.userId));
    const allRedemptionPairs =
      byPromo.length > 0
        ? await this.databaseService.client.promotionRedemption.groupBy({
            by: ['promotionId', 'userId'],
            where,
          })
        : [];
    const uniqueByPromoMap = new Map<string, number>();
    for (const pair of allRedemptionPairs) {
      uniqueUsersSet.add(pair.userId);
      uniqueByPromoMap.set(pair.promotionId, (uniqueByPromoMap.get(pair.promotionId) ?? 0) + 1);
    }

    const promoIds = byPromo.map((p) => p.promotionId);
    const promotions = promoIds.length
      ? await this.databaseService.client.promotion.findMany({
          where: { id: { in: promoIds } },
        })
      : [];
    const promoMap = new Map(promotions.map((p) => [p.id, p]));

    const totalDiscountAmount = toNum(agg._sum.discountAmount);
    const revenueImpact = toNum(fareAgg?._sum?.totalFare);

    return {
      totalUsage: agg._count.id,
      totalDiscountAmount,
      revenueImpact,
      uniqueUsers: uniqueUsersSet.size,
      activePromotions,
      promotions: byPromo.map((row) => {
        const promo = promoMap.get(row.promotionId);
        return {
          id: row.promotionId,
          code: promo?.code ?? '',
          title: promo?.title ?? null,
          usedCount: row._count.id,
          usageLimitTotal: promo?.usageLimitTotal ?? null,
          discountAmount: toNum(row._sum.discountAmount),
          uniqueUsers: uniqueByPromoMap.get(row.promotionId) ?? 0,
        };
      }),
    };
  }

  async performance(id: string, query: ReportOverviewQuery): Promise<PromotionPerformanceDto> {
    const promo = await this.databaseService.client.promotion.findUnique({ where: { id } });
    if (!promo) throw new PromotionNotFoundError();

    const dateRange = this.buildDateRange(query);
    const where: Prisma.PromotionRedemptionWhereInput = {
      promotionId: id,
      ...(dateRange ? { redeemedAt: dateRange } : {}),
    };

    const [agg, uniquePairs, recent, rideLinks] = await Promise.all([
      this.databaseService.client.promotionRedemption.aggregate({
        where,
        _count: { id: true },
        _sum: { discountAmount: true },
      }),
      this.databaseService.client.promotionRedemption.groupBy({
        by: ['userId'],
        where,
      }),
      this.databaseService.client.promotionRedemption.findMany({
        where,
        orderBy: { redeemedAt: 'desc' },
        take: 20,
      }),
      this.databaseService.client.promotionRedemption.findMany({
        where: { ...where, rideId: { not: null } },
        select: { rideId: true },
      }),
    ]);

    const rideIds = Array.from(
      new Set(rideLinks.map((r) => r.rideId).filter((rid): rid is string => Boolean(rid))),
    );
    const fareAgg = rideIds.length
      ? await this.databaseService.client.rideFare.aggregate({
          where: { rideId: { in: rideIds } },
          _sum: { totalFare: true },
        })
      : null;

    const totalDiscountAmount = toNum(agg._sum.discountAmount);
    const usedCount = agg._count.id;

    return {
      id: promo.id,
      code: promo.code,
      title: promo.title,
      usedCount,
      usageLimitTotal: promo.usageLimitTotal,
      usageLimitPerUser: promo.usageLimitPerUser,
      totalDiscountAmount,
      revenueImpact: toNum(fareAgg?._sum?.totalFare),
      uniqueUsers: uniquePairs.length,
      redemptionRate:
        promo.usageLimitTotal && promo.usageLimitTotal > 0
          ? Math.round((usedCount / promo.usageLimitTotal) * 10000) / 100
          : null,
      recentRedemptions: recent.map((r) => ({
        id: r.id,
        userId: r.userId,
        rideId: r.rideId,
        discountAmount: toNum(r.discountAmount),
        redeemedAt: r.redeemedAt.toISOString(),
      })),
    };
  }
}
