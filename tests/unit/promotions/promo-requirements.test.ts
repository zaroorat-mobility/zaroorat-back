import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createBannerBodySchema,
  createCouponBatchBodySchema,
  createManualCouponBodySchema,
  createPromotionBodySchema,
  updateCouponBodySchema,
  updatePromotionBodySchema,
  updateSegmentBodySchema,
} from '../../../src/modules/admin/promotions-management/schemas.js';
import { AdminPromotionService } from '../../../src/modules/admin/promotions-management/promotions/promotion.service.js';
import { AdminCouponService } from '../../../src/modules/admin/promotions-management/coupons/coupon.service.js';
import { AdminPromoReportService } from '../../../src/modules/admin/promotions-management/reports/report.service.js';
import {
  PromotionConflictError,
  CouponConflictError,
  PromotionsAdminError,
} from '../../../src/modules/admin/promotions-management/promotions.errors.js';
import {
  PromoCodeInvalidError,
  PromoLimitReachedError,
} from '../../../src/modules/promotions/errors.js';
import { PromotionService } from '../../../src/modules/promotions/promotion.service.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const FUTURE = new Date('2027-01-01T00:00:00.000Z');
const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

const ACTOR = { actorId: UUID_1 };

function makeTxDb(overrides: Record<string, unknown> = {}) {
  const tx = {
    $queryRawUnsafe: async () => [],
    adminActivityLog: { create: async () => ({ id: UUID_3 }) },
    promotion: {
      findFirst: async () => null,
      findUnique: async () => null,
      findMany: async () => [],
      create: async ({ data }: { data: Record<string, unknown> }) => ({
        id: UUID_2,
        usedCount: 0,
        createdAt: NOW,
        ...data,
      }),
      update: async ({ data }: { data: Record<string, unknown> }) => ({
        id: UUID_2,
        usedCount: 0,
        createdAt: NOW,
        ...data,
      }),
    },
    coupon: {
      findFirst: async () => null,
      findUnique: async () => null,
      findMany: async () => [],
      create: async ({ data }: { data: Record<string, unknown> }) => ({
        id: UUID_3,
        userId: null,
        redeemedRideId: null,
        assignedAt: null,
        redeemedAt: null,
        createdAt: NOW,
        ...data,
      }),
      update: async ({ data }: { data: Record<string, unknown> }) => ({
        id: UUID_3,
        batchId: UUID_2,
        code: 'EDITED10',
        userId: null,
        status: 'ACTIVE',
        redeemedRideId: null,
        assignedAt: null,
        redeemedAt: null,
        expiresAt: null,
        createdAt: NOW,
        ...data,
      }),
      createMany: async () => ({ count: 0 }),
      count: async () => 1,
    },
    couponBatch: {
      findUnique: async () => ({
        id: UUID_2,
        totalCount: 5,
        generatedCount: 1,
        expiresAt: FUTURE,
        name: 'Festival Batch',
      }),
      update: async () => ({}),
    },
    vehicleType: {
      findUnique: async () => ({ id: UUID_3 }),
    },
    ...overrides,
  };

  return {
    client: tx,
    transactionManager: {
      execute: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
    },
    tx,
  };
}

describe('PROMO-01: Manual coupon & promo codes', () => {
  it('validates format and normalizes uppercase on promo and manual coupon schemas', () => {
    const valid = createPromotionBodySchema.parse({
      code: '  winter_2026-vip ',
      discountType: 'FIXED',
      discountValue: 50,
      validFrom: NOW,
      validTo: FUTURE,
    });
    assert.equal(valid.code, 'WINTER_2026-VIP');

    assert.equal(
      createPromotionBodySchema.safeParse({
        code: 'BAD SPACE!',
        discountType: 'FIXED',
        discountValue: 50,
        validFrom: NOW,
        validTo: FUTURE,
      }).success,
      false,
    );

    assert.equal(
      createPromotionBodySchema.safeParse({
        code: 'AB',
        discountType: 'FIXED',
        discountValue: 50,
        validFrom: NOW,
        validTo: FUTURE,
      }).success,
      false,
    );

    const manualBatch = createCouponBatchBodySchema.safeParse({
      promotionId: UUID_1,
      totalCount: 2,
      manualCodes: ['fest_10', 'fest_20', 'fest_30'],
    });
    assert.equal(manualBatch.success, false, 'manualCodes cannot exceed totalCount');

    const manualCoupon = createManualCouponBodySchema.parse({
      batchId: UUID_1,
      code: 'partner_50',
    });
    assert.equal(manualCoupon.code, 'PARTNER_50');
    assert.equal(updateCouponBodySchema.safeParse({}).success, false);
  });

  it('rejects duplicate promotion code that collides with an existing coupon or promotion', async () => {
    const db = makeTxDb({
      coupon: {
        findFirst: async () => ({ id: UUID_3 }),
      },
    });
    const service = new AdminPromotionService(db as never);

    await assert.rejects(
      () =>
        service.create(
          {
            code: 'SHARED100',
            discountType: 'FIXED',
            discountValue: 100,
            minFare: 0,
            validFrom: NOW,
            validTo: FUTURE,
            isActive: true,
            usageLimitPerUser: 1,
          },
          ACTOR,
        ),
      (err: unknown) => err instanceof PromotionConflictError && err.statusCode === 409,
    );
  });

  it('allows editing unredeemed coupon and blocks editing REDEEMED coupon', async () => {
    const redeemedDb = makeTxDb({
      coupon: {
        findUnique: async () => ({
          id: UUID_3,
          batchId: UUID_2,
          code: 'USED100',
          status: 'REDEEMED',
          expiresAt: FUTURE,
        }),
      },
    });
    const couponService = new AdminCouponService(redeemedDb as never);
    await assert.rejects(
      () => couponService.updateCoupon(UUID_3, { code: 'NEWCODE' }, ACTOR),
      (err: unknown) => err instanceof CouponConflictError && err.statusCode === 409,
    );

    const activeDb = makeTxDb({
      coupon: {
        findUnique: async () => ({
          id: UUID_3,
          batchId: UUID_2,
          code: 'OLD100',
          status: 'ACTIVE',
          expiresAt: FUTURE,
        }),
        findFirst: async () => null,
        update: async ({ data }: { data: Record<string, unknown> }) => ({
          id: UUID_3,
          batchId: UUID_2,
          code: data.code ?? 'OLD100',
          userId: null,
          status: data.status ?? 'ACTIVE',
          redeemedRideId: null,
          assignedAt: null,
          redeemedAt: null,
          expiresAt: FUTURE,
          createdAt: NOW,
        }),
      },
    });
    const activeSvc = new AdminCouponService(activeDb as never);
    const updated = await activeSvc.updateCoupon(UUID_3, { code: 'NEW100' }, ACTOR);
    assert.equal(updated.code, 'NEW100');
  });
});

describe('PROMO-02: Configurable eligible ride count limit', () => {
  it('validates positive integer maxEligibleRides bounds cleanly', () => {
    const ok = createPromotionBodySchema.parse({
      code: 'FIRST3',
      discountType: 'FIXED',
      discountValue: 50,
      maxEligibleRides: 3,
      validFrom: NOW,
      validTo: FUTURE,
    });
    assert.equal(ok.maxEligibleRides, 3);

    assert.equal(
      createPromotionBodySchema.safeParse({
        code: 'ZERO0',
        discountType: 'FIXED',
        discountValue: 50,
        maxEligibleRides: 0,
        validFrom: NOW,
        validTo: FUTURE,
      }).success,
      false,
    );
    assert.equal(
      createPromotionBodySchema.safeParse({
        code: 'FLOAT3',
        discountType: 'FIXED',
        discountValue: 50,
        maxEligibleRides: 2.5,
        validFrom: NOW,
        validTo: FUTURE,
      }).success,
      false,
    );
  });

  it('grants eligibility on rides 0,1,2 for maxEligibleRides=3 and blocks ride 3', async () => {
    let ridesCount = 2;
    const promoRow = {
      id: UUID_2,
      code: 'WELCOME3',
      title: 'First 3 rides',
      description: null,
      discountType: 'FIXED',
      discountValue: 50,
      maxDiscount: null,
      minFare: 0,
      applicableCity: null,
      applicableVehicleType: null,
      firstRideOnly: false,
      maxEligibleRides: 3,
      usageLimitTotal: null,
      usageLimitPerUser: 5,
      usedCount: 0,
      validFrom: new Date(Date.now() - 3600_000),
      validTo: new Date(Date.now() + 86400_000),
      isActive: true,
    };

    const mockDb = {
      client: {
        coupon: { findFirst: async () => null },
        promotion: { findFirst: async () => promoRow },
        ride: { count: async () => ridesCount },
        promotionRedemption: { count: async () => ridesCount },
        campaignTarget: { findMany: async () => [] },
      },
    };

    const service = new PromotionService(mockDb as never);
    const eligibleOnThirdRide = await service.checkEligibility(promoRow, {
      userId: UUID_1,
      subtotal: 200,
    });
    assert.equal(eligibleOnThirdRide.eligible, true);

    ridesCount = 3;
    const ineligibleOnFourthRide = await service.checkEligibility(promoRow, {
      userId: UUID_1,
      subtotal: 200,
    });
    assert.equal(ineligibleOnFourthRide.eligible, false);
    assert.match(ineligibleOnFourthRide.reason ?? '', /first 3 eligible rides/i);
  });
});

describe('PROMO-03: SuperAdmin rule editing merged validation', () => {
  it('blocks partial PATCH exceeding 100% on PERCENT promotion or lowering usageLimitTotal below usedCount', async () => {
    let auditCalled = false;
    const existingRow = {
      id: UUID_2,
      code: 'SAVE20',
      title: 'Save 20%',
      description: null,
      discountType: 'PERCENT',
      discountValue: 20,
      maxDiscount: 50,
      minFare: 100,
      applicableCity: null,
      applicableVehicleType: null,
      firstRideOnly: false,
      maxEligibleRides: null,
      usageLimitTotal: 100,
      usageLimitPerUser: 1,
      usedCount: 25,
      validFrom: NOW,
      validTo: FUTURE,
      isActive: true,
      createdAt: NOW,
    };

    const db = makeTxDb({
      adminActivityLog: {
        create: async () => {
          auditCalled = true;
          return { id: UUID_3 };
        },
      },
      promotion: {
        findUnique: async () => existingRow,
        findFirst: async () => null,
        update: async ({ data }: { data: Record<string, unknown> }) => ({
          ...existingRow,
          ...data,
        }),
      },
    });
    const service = new AdminPromotionService(db as never);

    // Partial PATCH omits discountType — service must merge existing 'PERCENT' and reject > 100
    await assert.rejects(
      () => service.update(UUID_2, { discountValue: 150 }, ACTOR),
      (err: unknown) => err instanceof PromotionsAdminError && err.statusCode === 400,
    );

    await assert.rejects(
      () => service.update(UUID_2, { usageLimitTotal: 10 }, ACTOR),
      (err: unknown) => err instanceof PromotionConflictError && err.statusCode === 409,
    );

    // Valid edit succeeds & writes audit log
    const parsedValid = updatePromotionBodySchema.parse({
      discountValue: 25,
      maxEligibleRides: 4,
    });
    const updated = await service.update(UUID_2, parsedValid, ACTOR);
    assert.equal(updated.discountValue, 25);
    assert.equal(updated.maxEligibleRides, 4);
    assert.equal(auditCalled, true);
  });
});

describe('PROMO-05: Banner validation, imageUrl resolution & exclusion rules', () => {
  it('validates banner endsAt > startsAt and resolves public banner image URL instead of actionUrl', async () => {
    const invalidDates = createBannerBodySchema.safeParse({
      imageFileId: UUID_1,
      startsAt: FUTURE,
      endsAt: NOW,
    });
    assert.equal(invalidDates.success, false);

    const mockDb = {
      client: {
        promoBanner: {
          findMany: async () => [
            {
              id: UUID_1,
              campaignId: null,
              title: 'Festival Rides',
              imageFileId: UUID_2,
              placement: 'HOME',
              actionUrl: 'https://zaroorat.app/offers/festival',
              priority: 10,
              startsAt: null,
              endsAt: null,
              isActive: true,
              createdAt: NOW,
              imageFile: { id: UUID_2, status: 'READY', deletedAt: null },
              campaign: null,
            },
            {
              id: UUID_3,
              campaignId: UUID_2,
              title: 'Draft Campaign Banner (must be excluded)',
              imageFileId: UUID_3,
              placement: 'HOME',
              actionUrl: '/services',
              priority: 20,
              startsAt: null,
              endsAt: null,
              isActive: true,
              createdAt: NOW,
              imageFile: { id: UUID_3, status: 'READY', deletedAt: null },
              campaign: {
                id: UUID_2,
                status: 'DRAFT',
                startsAt: null,
                endsAt: null,
                budget: null,
                spent: 0,
                targets: [],
                batches: [],
              },
            },
          ],
          findFirst: async ({ where }: { where: { imageFileId: string } }) =>
            where.imageFileId === UUID_2
              ? {
                  id: UUID_1,
                  imageFile: {
                    id: UUID_2,
                    status: 'READY',
                    deletedAt: null,
                    storageKey: 'banners/festival.png',
                    contentType: 'image/png',
                    fileName: 'festival.png',
                  },
                  campaign: null,
                }
              : null,
        },
      },
    };

    const mockStorage = {
      signDownload: async ({ key }: { key: string }) => ({
        url: `https://cdn.zaroorat.test/${key}?sig=ok`,
        expiresAt: FUTURE,
      }),
    };

    const promoService = new PromotionService(mockDb as never, mockStorage as never);
    const homeBanners = await promoService.listHomeBanners('HOME');
    assert.equal(homeBanners.length, 1, 'DRAFT campaign banner must be excluded');
    assert.equal(homeBanners[0]?.imageUrl, `/api/v1/promotions/banners/images/${UUID_2}`);
    assert.equal(homeBanners[0]?.actionUrl, 'https://zaroorat.app/offers/festival');

    const signed = await promoService.getBannerImageReadUrl(UUID_2);
    assert.equal(signed?.url, 'https://cdn.zaroorat.test/banners/festival.png?sig=ok');
    assert.equal(await promoService.getBannerImageReadUrl(UUID_3), null);
  });
});

describe('Production hardening: partial PATCH preservation, coupon privacy, campaign enforcement & reports', () => {
  it('omits defaults in partial PATCH schemas so minFare/usageLimitPerUser/isActive/isDynamic are not reset', () => {
    const promoPatch = updatePromotionBodySchema.parse({ title: 'Renamed Only' });
    assert.equal('minFare' in promoPatch, false);
    assert.equal('usageLimitPerUser' in promoPatch, false);
    assert.equal('isActive' in promoPatch, false);

    const segmentPatch = updateSegmentBodySchema.parse({ name: 'Renamed Segment' });
    assert.equal('isDynamic' in segmentPatch, false);
  });

  it('rejects draft/paused/budget-exhausted campaigns and enforces atomic coupon redemption + spent increment', async () => {
    const basePromo = {
      id: UUID_2,
      code: 'CMPONLY',
      title: 'Campaign Offer',
      description: null,
      discountType: 'FIXED',
      discountValue: 40,
      maxDiscount: null,
      minFare: 100,
      applicableCity: null,
      applicableVehicleType: null,
      firstRideOnly: false,
      maxEligibleRides: null,
      usageLimitTotal: 100,
      usageLimitPerUser: 5,
      usedCount: 0,
      validFrom: new Date(Date.now() - 3600_000),
      validTo: new Date(Date.now() + 86400_000),
      isActive: true,
    };

    let campaignStatus = 'DRAFT';
    let campaignSpent = 0;
    let couponUpdateCount = 1;
    let spentIncremented = 0;

    const mockDb = {
      client: {
        coupon: {
          findFirst: async () => null,
          updateMany: async () => ({ count: couponUpdateCount }),
        },
        promotion: {
          findFirst: async () => basePromo,
          findUnique: async () => ({ usageLimitTotal: 100, usageLimitPerUser: 5 }),
          updateMany: async () => ({ count: 1 }),
        },
        promotionRedemption: {
          count: async () => 0,
          create: async () => ({ id: UUID_3 }),
        },
        ridePromoApplied: {
          create: async () => ({ id: UUID_3 }),
        },
        promoCampaign: {
          updateMany: async ({ data }: { data: { spent?: { increment: unknown } } }) => {
            spentIncremented = Number(String(data.spent?.increment ?? 0));
            return { count: 1 };
          },
        },
        campaignTarget: {
          findMany: async () => [
            {
              campaignId: UUID_1,
              segment: { rules: null },
              campaign: {
                id: UUID_1,
                status: campaignStatus,
                startsAt: null,
                endsAt: null,
                budget: 100,
                spent: campaignSpent,
              },
            },
          ],
        },
      },
    };

    const service = new PromotionService(mockDb as never);
    await assert.rejects(
      () => service.validateAndResolve('CMPONLY', { userId: UUID_1, subtotal: 200 }),
      (err: unknown) => err instanceof PromoCodeInvalidError,
    );

    campaignStatus = 'RUNNING';
    campaignSpent = 100;
    await assert.rejects(
      () => service.validateAndResolve('CMPONLY', { userId: UUID_1, subtotal: 200 }),
      (err: unknown) => err instanceof PromoCodeInvalidError,
    );

    campaignSpent = 20;
    const resolved = await service.validateAndResolve('CMPONLY', {
      userId: UUID_1,
      subtotal: 200,
    });
    assert.deepEqual(resolved.campaignIds, [UUID_1]);

    // Atomic coupon guard fails when updateMany matches 0 rows
    await service.redeem({
      promo: { ...resolved, couponId: UUID_3 },
      userId: UUID_1,
      rideId: UUID_2,
      client: mockDb.client as never,
    });
    assert.equal(spentIncremented, 40);

    couponUpdateCount = 0;
    await assert.rejects(
      () =>
        service.redeem({
          promo: { ...resolved, couponId: UUID_3 },
          userId: UUID_1,
          rideId: UUID_2,
          client: mockDb.client as never,
        }),
      (err: unknown) => err instanceof PromoLimitReachedError,
    );
  });

  it('never leaks unassigned coupons (userId: null) in listAvailablePromotions', async () => {
    let queriedCouponWhere: Record<string, unknown> = {};
    const mockDb = {
      client: {
        promotion: { findMany: async () => [] },
        coupon: {
          findMany: async (args: { where: Record<string, unknown> }) => {
            queriedCouponWhere = args.where;
            return [];
          },
        },
        ride: { count: async () => 0 },
        promotionRedemption: { groupBy: async () => [] },
        campaignTarget: { findMany: async () => [] },
      },
    };
    const service = new PromotionService(mockDb as never);
    const items = await service.listAvailablePromotions(UUID_1, { cityCode: 'sgr' });
    assert.equal(items.length, 0);
    assert.equal(queriedCouponWhere.userId, UUID_1);
    assert.equal('OR' in queriedCouponWhere, false);
  });

  it('computes real RideFare revenueImpact instead of mirroring totalDiscountAmount in reports', async () => {
    const mockDb = {
      client: {
        promotion: {
          count: async () => 4,
          findMany: async () => [
            { usageLimitTotal: 10, usedCount: 2 },
            { usageLimitTotal: 5, usedCount: 5 },
          ],
          findFirst: async () => null,
        },
        promoCampaign: { count: async () => 2 },
        couponBatch: { count: async () => 1 },
        coupon: { count: async () => 10 },
        promotionRedemption: {
          aggregate: async () => ({ _count: { id: 3 }, _sum: { discountAmount: 150 } }),
          groupBy: async ({ by }: { by: string[] }) =>
            by.includes('userId')
              ? [{ promotionId: UUID_2, userId: UUID_1 }]
              : [{ promotionId: UUID_2, _count: { id: 3 }, _sum: { discountAmount: 150 } }],
          findMany: async () => [{ rideId: 'ride-1', userId: UUID_1 }],
        },
        ridePromoApplied: {
          aggregate: async () => ({ _count: { id: 3 }, _sum: { discountAmount: 150 } }),
        },
        rideFare: {
          aggregate: async () => ({ _sum: { totalFare: 1200 } }),
        },
      },
    };
    const reportService = new AdminPromoReportService(mockDb as never);
    const summary = await reportService.overview({});
    assert.equal(summary.activePromotions, 1);
    assert.equal(summary.totalDiscountAmount, 150);
    assert.equal(summary.revenueImpact, 1200);
    assert.equal(summary.uniqueUsers, 1);
  });
});
