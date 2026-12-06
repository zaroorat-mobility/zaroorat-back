import { DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager.js';
import type { StorageProvider } from '@modules/files/utils/storage/storage.provider.js';
import { logger } from '@shared/logger/index.js';
import { Prisma } from '../../generated/prisma/index.js';
import {
  PromoCodeInvalidError,
  PromoCodeNotFoundError,
  PromoLimitReachedError,
  PromoNotEligibleError,
} from './errors.js';
import { toClientPromotionView } from './presenters/promotion-client.presenter.js';
import type {
  ClientPromotionView,
  HomeBannerView,
  DiscountType,
  PromoEligibilityContext,
  PromoQuoteResult,
  ResolvedPromo,
  SegmentRules,
} from './types.js';

const Decimal = Prisma.Decimal;

function toNum(value: { toString(): string } | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === 'number' ? value : Number(value.toString());
}

function normalizeDiscountType(raw: string): DiscountType {
  const upper = raw.trim().toUpperCase();
  if (upper === 'PERCENT' || upper === 'PERCENTAGE' || upper === '%') return 'PERCENT';
  return 'FIXED';
}

function computeDiscountAmount(
  discountType: DiscountType,
  discountValue: number,
  maxDiscount: number | null,
  subtotal: number,
): number {
  let amount =
    discountType === 'PERCENT'
      ? (subtotal * discountValue) / 100
      : Math.min(discountValue, subtotal);
  if (maxDiscount != null && maxDiscount >= 0) {
    amount = Math.min(amount, maxDiscount);
  }
  amount = Math.min(amount, Math.max(0, subtotal));
  return Math.round(amount * 100) / 100;
}

/// FR-021. `firstRideOnly` is accepted by `createSegmentBodySchema` and was
/// evaluated by nothing, so a segment defined as "first-ride riders in
/// Bengaluru" matched every Bengaluru rider. It needs the ride count, which the
/// caller supplies rather than this function querying — `assertPromotionEligible`
/// already has it for the promotion-level `firstRideOnly` check a few lines up,
/// and running the same count twice per eligibility test would be wasteful.
function matchesSegmentRules(
  rules: SegmentRules | null | undefined,
  ctx: PromoEligibilityContext,
  completedRides: number | null,
): boolean {
  if (!rules || typeof rules !== 'object') return true;
  const rideCap = rules.maxEligibleRides ?? (rules.firstRideOnly ? 1 : null);
  if (rideCap != null) {
    // Unknown ride count means the restriction cannot be evaluated, and an
    // unevaluable restriction denies (the FR-018 rule, applied here too).
    if (completedRides === null || completedRides >= rideCap) return false;
  }
  if (rules.userIds?.length) {
    if (!ctx.userId || !rules.userIds.includes(ctx.userId)) return false;
  }
  if (rules.cityCodes?.length) {
    const normalizedCity = ctx.cityCode?.trim().toUpperCase();
    const allowedCities = rules.cityCodes.map((c) => c.trim().toUpperCase());
    if (!normalizedCity || !allowedCities.includes(normalizedCity)) return false;
  }
  if (rules.vehicleTypeIds?.length) {
    if (!ctx.vehicleTypeId || !rules.vehicleTypeIds.includes(ctx.vehicleTypeId)) return false;
  }
  return true;
}

type CampaignWindowRow = {
  id: string;
  status: string;
  startsAt: Date | null;
  endsAt: Date | null;
  budget: { toString(): string } | null;
  spent: { toString(): string };
};

function isCampaignActiveNow(campaign: CampaignWindowRow | null | undefined, now: Date): boolean {
  if (!campaign) return true;
  if (['DRAFT', 'PAUSED', 'CANCELLED', 'COMPLETED'].includes(campaign.status)) {
    return false;
  }
  if (campaign.startsAt && campaign.startsAt > now) return false;
  if (campaign.endsAt && campaign.endsAt < now) return false;
  if (campaign.budget != null && toNum(campaign.spent) >= toNum(campaign.budget)) {
    return false;
  }
  return true;
}

const MAX_SIGNED_BANNER_CACHE_ENTRIES = 500;

type DbClient = DatabaseService['client'] | TransactionClient;

/// Prisma reports a unique violation as P2002 from the query engine, and as
/// P2010 with a driver-adapter cause when it comes from a raw statement. Both
/// shapes reach this module, so both are recognised.
function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code === 'P2002') return true;
  if (err.code !== 'P2010') return false;
  const meta = err.meta as { driverAdapterError?: { cause?: { kind?: string } } } | undefined;
  return meta?.driverAdapterError?.cause?.kind === 'UniqueConstraintViolation';
}

type PromotionRow = {
  id: string;
  code: string;
  title: string | null;
  description?: string | null;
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
};

export class PromotionService {
  private readonly signedBannerUrlCache = new Map<string, { url: string; expiresAt: number }>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly storageProvider?: StorageProvider,
  ) {}

  private getStorage(): StorageProvider | null {
    return this.storageProvider ?? null;
  }

  private get db(): DatabaseService['client'] {
    return this.databaseService.client;
  }

  computeDiscount(
    discountType: string,
    discountValue: number,
    maxDiscount: number | null,
    subtotal: number,
  ): number {
    return computeDiscountAmount(
      normalizeDiscountType(discountType),
      discountValue,
      maxDiscount,
      subtotal,
    );
  }

  /**
   * Soft validation for fare quotes: invalid codes yield applied=false instead of throwing.
   */
  async quotePromo(
    code: string | undefined | null,
    ctx: PromoEligibilityContext,
  ): Promise<PromoQuoteResult> {
    if (!code?.trim()) {
      return { applied: false, discountAmount: 0, promo: null };
    }
    try {
      const promo = await this.validateAndResolve(code.trim(), {
        ...ctx,
        softUserChecks: ctx.userId == null,
      });
      return { applied: true, discountAmount: promo.discountAmount, promo };
    } catch (err) {
      if (
        err instanceof PromoCodeNotFoundError ||
        err instanceof PromoCodeInvalidError ||
        err instanceof PromoNotEligibleError
      ) {
        return {
          applied: false,
          discountAmount: 0,
          promo: null,
          errorCode: err.code,
          errorMessage: err.message,
        };
      }
      throw err;
    }
  }

  async validateAndResolve(
    code: string,
    ctx: PromoEligibilityContext,
    client: DbClient = this.db,
  ): Promise<ResolvedPromo> {
    const normalized = code.trim().toUpperCase();
    // FR-044. Exact match on the already-normalised value, so the unique index
    // on upper(code) answers this. `mode: 'insensitive'` compiled to ILIKE and
    // sequentially scanned a table coupon generation is built to grow large.
    const now = new Date();
    const coupon = await client.coupon.findFirst({
      where: { code: normalized },
      include: {
        batch: {
          include: {
            promotion: true,
            campaign: true,
          },
        },
      },
    });

    let promotion: PromotionRow;
    let couponId: string | null = null;
    let resolvedCode: string;
    const campaignIdSet = new Set<string>();

    if (coupon) {
      if (!coupon.batch.isActive) {
        throw new PromoCodeInvalidError('Coupon batch is inactive');
      }
      if (coupon.batch.campaign && !isCampaignActiveNow(coupon.batch.campaign, now)) {
        throw new PromoCodeInvalidError('Associated campaign is not currently active');
      }
      if (coupon.status !== 'ACTIVE' && coupon.status !== 'ASSIGNED') {
        throw new PromoCodeInvalidError(`Coupon is ${coupon.status.toLowerCase()}`);
      }
      if (coupon.expiresAt && coupon.expiresAt < now) {
        throw new PromoCodeInvalidError('Coupon has expired');
      }
      if (coupon.batch.expiresAt && coupon.batch.expiresAt < now) {
        throw new PromoCodeInvalidError('Coupon batch has expired');
      }
      if (coupon.userId && ctx.userId && coupon.userId !== ctx.userId) {
        throw new PromoNotEligibleError('Coupon is assigned to another user');
      }
      if (coupon.batch.perUserLimit != null && ctx.userId && !ctx.softUserChecks) {
        const redeemedInBatch = await client.coupon.count({
          where: {
            batchId: coupon.batchId,
            userId: ctx.userId,
            status: 'REDEEMED',
          },
        });
        if (redeemedInBatch >= coupon.batch.perUserLimit) {
          throw new PromoNotEligibleError('Coupon batch per-user limit reached');
        }
      }
      if (coupon.batch.campaignId) {
        campaignIdSet.add(coupon.batch.campaignId);
      }
      promotion = coupon.batch.promotion;
      couponId = coupon.id;
      resolvedCode = coupon.code;
    } else {
      const promo = await client.promotion.findFirst({
        where: { code: normalized },
      });
      if (!promo) {
        throw new PromoCodeNotFoundError(`Promo code "${code}" was not found`);
      }
      promotion = promo;
      resolvedCode = promo.code;
    }

    const matchedCampaignIds = await this.assertPromotionEligible(promotion, ctx, client);
    for (const cid of matchedCampaignIds) {
      campaignIdSet.add(cid);
    }

    const discountType = normalizeDiscountType(promotion.discountType);
    const discountValue = toNum(promotion.discountValue);
    const maxDiscount = promotion.maxDiscount == null ? null : toNum(promotion.maxDiscount);
    const discountAmount = computeDiscountAmount(
      discountType,
      discountValue,
      maxDiscount,
      ctx.subtotal,
    );

    return {
      promotionId: promotion.id,
      code: resolvedCode,
      title: promotion.title,
      discountType,
      discountValue,
      maxDiscount,
      minFare: toNum(promotion.minFare),
      couponId,
      discountAmount,
      ...(campaignIdSet.size > 0 ? { campaignIds: Array.from(campaignIdSet) } : {}),
    };
  }

  /// The next free ordinal for this (promotion, user) pair. Racy on its own —
  /// two callers can read the same count — which is exactly why the unique index
  /// over the triple is the thing that decides, and this is only the value that
  /// lets the winner insert without a retry loop.
  private async nextUserUseIndex(
    client: DbClient,
    promotionId: string,
    userId: string,
  ): Promise<number> {
    const used = await client.promotionRedemption.count({ where: { promotionId, userId } });
    return used + 1;
  }

  private async assertPromotionEligible(
    promotion: PromotionRow,
    ctx: PromoEligibilityContext,
    client: DbClient,
    preloaded?: {
      completedRides?: number | null;
      userUses?: number;
      targets?: Array<{
        campaignId: string;
        campaign: CampaignWindowRow | null;
        segment: { rules: unknown } | null;
      }>;
    },
  ): Promise<string[]> {
    const now = new Date();
    if (!promotion.isActive) {
      throw new PromoCodeInvalidError('Promotion is inactive');
    }
    if (promotion.validFrom > now) {
      throw new PromoCodeInvalidError('Promotion is not yet valid');
    }
    if (promotion.validTo < now) {
      throw new PromoCodeInvalidError('Promotion has expired');
    }
    if (ctx.subtotal < toNum(promotion.minFare)) {
      throw new PromoNotEligibleError(
        `Minimum ride amount of ${toNum(promotion.minFare)} required`,
      );
    }
    if (promotion.applicableCity) {
      const normalizedCtxCity = ctx.cityCode?.trim().toUpperCase();
      if (
        !normalizedCtxCity ||
        promotion.applicableCity.trim().toUpperCase() !== normalizedCtxCity
      ) {
        throw new PromoNotEligibleError('Promotion is not valid in this city');
      }
    }
    // FR-018. The city branch above treats a missing context value as a refusal;
    // this one used to treat it as a pass, so a bike-only promotion applied to a
    // premium cab whenever the caller happened not to supply a vehicle type. A
    // restriction that cannot be evaluated must deny, not admit.
    if (promotion.applicableVehicleType) {
      if (!ctx.vehicleTypeId || promotion.applicableVehicleType !== ctx.vehicleTypeId) {
        throw new PromoNotEligibleError('Promotion is not valid for this vehicle type');
      }
    }
    if (promotion.usageLimitTotal != null && promotion.usedCount >= promotion.usageLimitTotal) {
      throw new PromoCodeInvalidError('Promotion usage limit reached');
    }

    // FR-043. Null is unlimited, matching `usageLimitTotal`. The column used to be
    // a non-null Int where 0 meant "nobody may ever use this" — `userUses >= 0`
    // is true for a user who has never redeemed — which is the opposite of how
    // anyone reads a 0 limit.
    const perUserLimit = promotion.usageLimitPerUser;
    const rideCap = promotion.maxEligibleRides ?? (promotion.firstRideOnly ? 1 : null);
    const needsUser = rideCap !== null || perUserLimit !== null;
    if (needsUser && !ctx.userId && !ctx.softUserChecks) {
      throw new PromoNotEligibleError('User is required to apply this promotion');
    }

    // Counted at most once per eligibility check, and only if something actually
    // asks: the promotion's own `maxEligibleRides` / `firstRideOnly`, or a campaign segment carrying
    // the same rule. Running it unconditionally would add a `rides` count to
    // every quote for every vehicle category.
    let completedRidesCache: number | null =
      preloaded?.completedRides !== undefined ? preloaded.completedRides : null;
    const completedRides = async (): Promise<number | null> => {
      if (!ctx.userId) return null;
      if (completedRidesCache !== null) return completedRidesCache;
      completedRidesCache = await client.ride.count({
        where: { customerId: ctx.userId, status: 'COMPLETED' },
      });
      return completedRidesCache;
    };

    if (ctx.userId) {
      if (rideCap !== null) {
        const rides = (await completedRides()) ?? 0;
        if (rides >= rideCap) {
          throw new PromoNotEligibleError(
            rideCap === 1
              ? 'Promotion is for first ride only'
              : `Promotion is valid for first ${rideCap} eligible rides only`,
          );
        }
      }
      if (perUserLimit !== null) {
        const userUses =
          preloaded?.userUses !== undefined
            ? preloaded.userUses
            : await client.promotionRedemption.count({
                where: { promotionId: promotion.id, userId: ctx.userId },
              });
        if (userUses >= perUserLimit) {
          throw new PromoNotEligibleError('Per-user usage limit reached');
        }
      }
    }

    const targets =
      preloaded?.targets !== undefined
        ? preloaded.targets
        : await client.campaignTarget.findMany({
            where: { promotionId: promotion.id },
            include: { segment: true, campaign: true },
          });
    if (targets.length > 0) {
      const activeTargets = targets.filter((t) => isCampaignActiveNow(t.campaign, now));
      if (activeTargets.length === 0) {
        throw new PromoCodeInvalidError('Associated campaign is not currently active');
      }
      const needsRideCount = activeTargets.some((t) => {
        const rules = (t.segment?.rules ?? null) as SegmentRules | null;
        return Boolean(rules?.maxEligibleRides ?? rules?.firstRideOnly);
      });
      const rides = needsRideCount ? await completedRides() : null;
      const matchedTargets = activeTargets.filter((t) =>
        matchesSegmentRules((t.segment?.rules ?? null) as SegmentRules | null, ctx, rides),
      );
      if (matchedTargets.length === 0) {
        throw new PromoNotEligibleError('User does not match campaign audience');
      }
      return Array.from(new Set(matchedTargets.map((t) => t.campaignId)));
    }
    return [];
  }

  /// FR-017. The moment the caps are actually enforced.
  ///
  /// Eligibility was checked at booking; this runs inside the completion
  /// transaction minutes later, and between the two the promotion may have been
  /// exhausted by someone else. Re-reading the counts here would only narrow the
  /// window, not close it, so neither cap is decided by a read:
  ///
  ///   * the total is a conditional UPDATE whose affected-row count decides the
  ///     outcome — the `updateStatusIf` / `respondIfPending` shape this codebase
  ///     already uses for single-winner transitions (constitution 5.2);
  ///   * the per-user cap is the unique index on
  ///     (promotion_id, user_id, user_use_index). Two concurrent completions for
  ///     one rider compute the same next slot and one of them loses the insert
  ///     (constitution 5.4).
  ///
  /// Both raise `PromoLimitReachedError`, which aborts the completion
  /// transaction. That is deliberate: a ride must not complete recording a
  /// discount the platform then refuses to honour.
  async redeem(params: {
    promo: ResolvedPromo;
    userId: string;
    rideId: string;
    client: TransactionClient;
  }): Promise<void> {
    const { promo, userId, rideId, client } = params;

    const promotion = await client.promotion.findUnique({
      where: { id: promo.promotionId },
      select: { usageLimitTotal: true, usageLimitPerUser: true },
    });
    if (!promotion) throw new PromoCodeNotFoundError('Promotion no longer exists');

    // Conditional claim on the total. `updateMany` rather than `update` because
    // the guard belongs in the WHERE clause: with `usage_limit_total` null the
    // promotion is unlimited and the row always matches.
    const claimed = await client.promotion.updateMany({
      where: {
        id: promo.promotionId,
        ...(promotion.usageLimitTotal !== null
          ? { usedCount: { lt: promotion.usageLimitTotal } }
          : {}),
      },
      data: { usedCount: { increment: 1 } },
    });
    if (claimed.count !== 1) {
      throw new PromoLimitReachedError('Promotion usage limit reached');
    }

    const userUseIndex = await this.nextUserUseIndex(client, promo.promotionId, userId);
    if (promotion.usageLimitPerUser !== null && userUseIndex > promotion.usageLimitPerUser) {
      throw new PromoLimitReachedError('Per-user usage limit reached');
    }

    try {
      await client.promotionRedemption.create({
        data: {
          promotionId: promo.promotionId,
          userId,
          rideId,
          userUseIndex,
          discountAmount: new Decimal(promo.discountAmount),
        },
      });
    } catch (err) {
      // The unique index did its job: a concurrent completion for this rider took
      // the same slot. Reported as the limit it enforces, not as a raw conflict.
      if (isUniqueViolation(err)) {
        throw new PromoLimitReachedError('Per-user usage limit reached');
      }
      throw err;
    }

    await client.ridePromoApplied.create({
      data: {
        rideId,
        promoCode: promo.code,
        promoId: promo.promotionId,
        discountAmount: new Decimal(promo.discountAmount),
      },
    });

    if (promo.couponId) {
      const claimedCoupon = await client.coupon.updateMany({
        where: {
          id: promo.couponId,
          status: { in: ['ACTIVE', 'ASSIGNED'] },
          OR: [{ userId: null }, { userId }],
        },
        data: {
          status: 'REDEEMED',
          redeemedRideId: rideId,
          redeemedAt: new Date(),
          userId,
        },
      });
      if (claimedCoupon.count !== 1) {
        throw new PromoLimitReachedError('Coupon has already been redeemed or is unavailable');
      }
    }

    if (promo.campaignIds && promo.campaignIds.length > 0 && promo.discountAmount > 0) {
      await client.promoCampaign.updateMany({
        where: { id: { in: promo.campaignIds } },
        data: { spent: { increment: new Decimal(promo.discountAmount) } },
      });
    }
  }

  async checkEligibility(
    promotion: PromotionRow,
    ctx: PromoEligibilityContext,
    client: DbClient = this.db,
  ): Promise<{ eligible: boolean; reason?: string }> {
    try {
      await this.assertPromotionEligible(promotion, ctx, client);
      return { eligible: true };
    } catch (err) {
      if (
        err instanceof PromoCodeNotFoundError ||
        err instanceof PromoCodeInvalidError ||
        err instanceof PromoNotEligibleError
      ) {
        return { eligible: false, reason: err.message };
      }
      throw err;
    }
  }

  async getBannerImageReadUrl(
    fileId: string,
  ): Promise<{ url: string; contentType: string } | null> {
    const now = new Date();
    const activeBanner = await this.db.promoBanner.findFirst({
      where: {
        imageFileId: fileId,
        isActive: true,
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
      },
      include: {
        imageFile: true,
        campaign: true,
      },
    });

    if (
      !activeBanner ||
      !activeBanner.imageFile ||
      !activeBanner.imageFile.storageKey ||
      activeBanner.imageFile.status !== 'READY' ||
      activeBanner.imageFile.deletedAt !== null
    ) {
      return null;
    }
    if (!isCampaignActiveNow(activeBanner.campaign, now)) {
      return null;
    }

    const cached = this.signedBannerUrlCache.get(fileId);
    const nowMs = Date.now();
    if (cached && cached.expiresAt > nowMs + 60_000) {
      return {
        url: cached.url,
        contentType: activeBanner.imageFile.contentType || 'image/png',
      };
    }

    const storage = this.getStorage();
    if (!storage) return null;

    try {
      const contentType = activeBanner.imageFile.contentType || 'image/png';
      const signed = await storage.signDownload({
        key: activeBanner.imageFile.storageKey,
        ttlSeconds: 86400,
        contentType,
        disposition: 'inline',
        fileName: activeBanner.imageFile.fileName || 'banner.png',
      });
      if (this.signedBannerUrlCache.size >= MAX_SIGNED_BANNER_CACHE_ENTRIES) {
        const oldestKey = this.signedBannerUrlCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.signedBannerUrlCache.delete(oldestKey);
        }
      }
      this.signedBannerUrlCache.set(fileId, {
        url: signed.url,
        expiresAt: nowMs + 12 * 3600 * 1000,
      });
      return { url: signed.url, contentType };
    } catch (err) {
      logger.warn(
        { err, fileId, storageKey: activeBanner.imageFile.storageKey },
        '[Promotions] Failed to sign banner download URL',
      );
      return null;
    }
  }

  async listHomeBanners(
    placement: 'HOME' | 'RIDE' | 'WALLET' | 'SPLASH' | 'OFFERS' = 'HOME',
  ): Promise<HomeBannerView[]> {
    const now = new Date();
    const banners = await this.db.promoBanner.findMany({
      where: {
        isActive: true,
        placement,
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [
          {
            OR: [{ endsAt: null }, { endsAt: { gte: now } }],
          },
        ],
      },
      include: {
        imageFile: true,
        campaign: {
          include: {
            targets: {
              include: {
                promotion: true,
              },
            },
            batches: {
              include: {
                promotion: true,
              },
            },
          },
        },
      },
      orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
    });

    const visibleBanners = banners.filter((b) => {
      if (!b.imageFile || b.imageFile.status !== 'READY' || b.imageFile.deletedAt !== null) {
        return false;
      }
      return isCampaignActiveNow(b.campaign, now);
    });

    return visibleBanners.map((b) => {
      let linkedPromo: ClientPromotionView | null = null;
      if (b.campaign) {
        const targetPromo = b.campaign.targets.find(
          (t) =>
            t.promotion &&
            t.promotion.isActive &&
            t.promotion.validFrom <= now &&
            t.promotion.validTo >= now,
        )?.promotion;
        const batchPromo = b.campaign.batches.find(
          (batch) =>
            batch.isActive &&
            batch.promotion &&
            batch.promotion.isActive &&
            batch.promotion.validFrom <= now &&
            batch.promotion.validTo >= now,
        )?.promotion;
        const found = targetPromo ?? batchPromo;
        if (found) {
          linkedPromo = toClientPromotionView(found);
        }
      }

      return {
        id: b.id,
        campaignId: b.campaignId,
        title: b.title,
        imageFileId: b.imageFileId,
        imageUrl: b.imageFileId ? `/api/v1/promotions/banners/images/${b.imageFileId}` : null,
        placement: b.placement,
        actionUrl: b.actionUrl,
        priority: b.priority,
        startsAt: b.startsAt?.toISOString() ?? null,
        endsAt: b.endsAt?.toISOString() ?? null,
        promotion: linkedPromo,
      };
    });
  }

  async listAvailablePromotions(
    userId: string,
    ctx?: {
      cityCode?: string | undefined;
      vehicleTypeId?: string | undefined;
      subtotal?: number | undefined;
    },
  ): Promise<ClientPromotionView[]> {
    const now = new Date();
    const results: ClientPromotionView[] = [];
    const seenCodes = new Set<string>();
    const normalizedCity = ctx?.cityCode?.trim().toUpperCase() || undefined;

    const andFilters: Prisma.PromotionWhereInput[] = [];
    if (normalizedCity) {
      andFilters.push({ OR: [{ applicableCity: null }, { applicableCity: normalizedCity }] });
    }
    if (ctx?.vehicleTypeId) {
      andFilters.push({
        OR: [{ applicableVehicleType: null }, { applicableVehicleType: ctx.vehicleTypeId }],
      });
    }

    const promos = await this.db.promotion.findMany({
      where: {
        isActive: true,
        validFrom: { lte: now },
        validTo: { gte: now },
        ...(andFilters.length > 0 ? { AND: andFilters } : {}),
      },
      orderBy: [{ discountValue: 'desc' }, { validTo: 'asc' }],
      take: 200,
    });

    const coupons = await this.db.coupon.findMany({
      where: {
        status: { in: ['ACTIVE', 'ASSIGNED'] },
        userId,
        AND: [
          {
            OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
          },
          {
            batch: {
              isActive: true,
              OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
            },
          },
        ],
      },
      include: {
        batch: {
          include: {
            promotion: true,
            campaign: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    const candidatePromoIds = Array.from(
      new Set([
        ...promos.map((p) => p.id),
        ...coupons.map((c) => c.batch.promotion?.id).filter((id): id is string => Boolean(id)),
      ]),
    );
    const batchIds = Array.from(new Set(coupons.map((c) => c.batchId)));

    const [completedRidesCount, redemptionsByPromo, targetsByPromo, redeemedBatches] =
      await Promise.all([
        this.db.ride.count({ where: { customerId: userId, status: 'COMPLETED' } }),
        candidatePromoIds.length > 0
          ? this.db.promotionRedemption.groupBy({
              by: ['promotionId'],
              where: { userId, promotionId: { in: candidatePromoIds } },
              _count: { _all: true },
            })
          : Promise.resolve([]),
        candidatePromoIds.length > 0
          ? this.db.campaignTarget.findMany({
              where: { promotionId: { in: candidatePromoIds } },
              include: { segment: true, campaign: true },
            })
          : Promise.resolve([]),
        batchIds.length > 0
          ? this.db.coupon.groupBy({
              by: ['batchId'],
              where: { userId, batchId: { in: batchIds }, status: 'REDEEMED' },
              _count: { _all: true },
            })
          : Promise.resolve([]),
      ]);

    const userUsesMap = new Map<string, number>();
    for (const row of redemptionsByPromo) {
      userUsesMap.set(row.promotionId, row._count._all);
    }
    const targetMap = new Map<string, typeof targetsByPromo>();
    for (const t of targetsByPromo) {
      if (!t.promotionId) continue;
      const list = targetMap.get(t.promotionId) ?? [];
      list.push(t);
      targetMap.set(t.promotionId, list);
    }
    const batchRedeemedMap = new Map<string, number>();
    for (const row of redeemedBatches) {
      batchRedeemedMap.set(row.batchId, row._count._all);
    }

    const checkWithPreload = async (promo: PromotionRow): Promise<boolean> => {
      const checkSubtotal = ctx?.subtotal != null ? ctx.subtotal : toNum(promo.minFare);
      try {
        await this.assertPromotionEligible(
          promo,
          {
            userId,
            cityCode: normalizedCity ?? null,
            vehicleTypeId: ctx?.vehicleTypeId ?? null,
            subtotal: checkSubtotal,
          },
          this.db,
          {
            completedRides: completedRidesCount,
            userUses: userUsesMap.get(promo.id) ?? 0,
            targets: targetMap.get(promo.id) ?? [],
          },
        );
        return true;
      } catch (err) {
        if (
          err instanceof PromoCodeNotFoundError ||
          err instanceof PromoCodeInvalidError ||
          err instanceof PromoNotEligibleError
        ) {
          return false;
        }
        throw err;
      }
    };

    for (const promo of promos) {
      if (promo.usageLimitTotal != null && promo.usedCount >= promo.usageLimitTotal) {
        continue;
      }
      if (await checkWithPreload(promo)) {
        seenCodes.add(promo.code.toUpperCase());
        results.push(toClientPromotionView(promo));
      }
    }

    for (const coupon of coupons) {
      const promo = coupon.batch.promotion;
      if (!promo || !promo.isActive) continue;
      if (coupon.batch.campaign && !isCampaignActiveNow(coupon.batch.campaign, now)) continue;
      if (
        coupon.batch.perUserLimit != null &&
        (batchRedeemedMap.get(coupon.batchId) ?? 0) >= coupon.batch.perUserLimit
      ) {
        continue;
      }
      if (promo.validFrom > now || promo.validTo < now) continue;
      if (promo.usageLimitTotal != null && promo.usedCount >= promo.usageLimitTotal) continue;
      if (seenCodes.has(coupon.code.toUpperCase())) continue;

      if (await checkWithPreload(promo)) {
        seenCodes.add(coupon.code.toUpperCase());
        results.push(toClientPromotionView(promo, coupon));
      }
    }

    return results;
  }
}
