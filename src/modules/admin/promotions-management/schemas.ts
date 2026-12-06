import { z } from 'zod';
import { PROMO_CODE_PATTERN } from './shared/code.util.js';

const CODE_FORMAT_MSG =
  'Code must be 3–50 characters using letters, numbers, underscores, or hyphens';

/** Optional manual code on create (blank string treated as omit -> auto-generate). */
const optionalManualCodeSchema = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? undefined : v.trim().toUpperCase()) : v),
  z.string().regex(PROMO_CODE_PATTERN, CODE_FORMAT_MSG).optional(),
);

/** Strict manual code (non-empty) when explicitly setting or updating a code. */
const strictManualCodeSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
  z.string().regex(PROMO_CODE_PATTERN, CODE_FORMAT_MSG),
);

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(120).optional(),
  status: z.enum(['all', 'active', 'inactive']).optional().default('all'),
});

const optionalCityCode = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim().toUpperCase()) : v),
  z.string().max(40).nullable().optional(),
);

export const idParamSchema = z.object({
  id: z.string().uuid(),
});

const discountTypeSchema = z.enum([
  'PERCENT',
  'FIXED',
  'percent',
  'fixed',
  'PERCENTAGE',
  'percentage',
]);

export const listPromotionsQuerySchema = paginationQuerySchema;

const promotionBaseFields = {
  title: z.string().trim().max(200).optional().nullable(),
  description: z.string().trim().max(2000).optional().nullable(),
  discountType: discountTypeSchema,
  discountValue: z.coerce.number().positive(),
  maxDiscount: z.coerce.number().positive().optional().nullable(),
  applicableCity: optionalCityCode,
  applicableVehicleTypeId: z.string().uuid().optional().nullable(),
  firstRideOnly: z.boolean().optional(),
  maxEligibleRides: z.coerce
    .number()
    .int('Eligible rides must be a whole number')
    .min(1, 'Eligible rides must be at least 1')
    .max(1000, 'Eligible rides cannot exceed 1000')
    .optional()
    .nullable(),
  usageLimitTotal: z.coerce.number().int().positive().optional().nullable(),
  validFrom: z.coerce.date(),
  validTo: z.coerce.date(),
};

const promotionBodyObjectSchema = z.object({
  ...promotionBaseFields,
  code: optionalManualCodeSchema,
  minFare: z.coerce.number().min(0).optional().default(0),
  // FR-043. Null is unlimited, matching `usageLimitTotal`. Zero is rejected
  // outright rather than silently meaning "nobody may ever use this".
  usageLimitPerUser: z.coerce.number().int().min(1).optional().nullable().default(1),
  isActive: z.boolean().optional().default(true),
});

const updatePromotionObjectSchema = z
  .object({
    ...promotionBaseFields,
    code: strictManualCodeSchema,
    minFare: z.coerce.number().min(0),
    usageLimitPerUser: z.coerce.number().int().min(1).nullable(),
    isActive: z.boolean(),
  })
  .partial();

/// FR-020. A percentage promotion needs both a sane rate and a ceiling.
/// `discountValue` had no upper bound at all, so a typo of 500 for 50 made every
/// ride free — clamped to the subtotal, so bounded at "free" rather than
/// negative, but bounded by nothing anyone chose. And an uncapped percentage is
/// open-ended on an outstation trip whose subtotal is an order of magnitude
/// larger than a city ride.
function isPercent(discountType: string): boolean {
  const upper = discountType.trim().toUpperCase();
  return upper === 'PERCENT' || upper === 'PERCENTAGE' || upper === '%';
}

function assertPercentBounds(
  b: {
    discountType?: string | undefined;
    discountValue?: number | undefined;
    maxDiscount?: number | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (b.discountType === undefined || !isPercent(b.discountType)) return;
  if (b.discountValue !== undefined && b.discountValue > 100) {
    ctx.addIssue({
      code: 'custom',
      message: 'A percentage discount cannot exceed 100',
      path: ['discountValue'],
    });
  }
  if (b.maxDiscount === undefined || b.maxDiscount === null) {
    ctx.addIssue({
      code: 'custom',
      message: 'A percentage promotion requires a maximum discount',
      path: ['maxDiscount'],
    });
  }
}

export const createPromotionBodySchema = promotionBodyObjectSchema
  .refine((b) => b.validTo > b.validFrom, {
    message: 'validTo must be after validFrom',
    path: ['validTo'],
  })
  .superRefine(assertPercentBounds);

export const updatePromotionBodySchema = updatePromotionObjectSchema
  .refine((b) => b.validFrom == null || b.validTo == null || b.validTo > b.validFrom, {
    message: 'validTo must be after validFrom',
    path: ['validTo'],
  })
  .superRefine(assertPercentBounds);

export type ListPromotionsQuery = z.infer<typeof listPromotionsQuerySchema>;
export type CreatePromotionBody = z.infer<typeof createPromotionBodySchema>;
export type UpdatePromotionBody = z.infer<typeof updatePromotionBodySchema>;

export const listCampaignsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(120).optional(),
  status: z
    .enum(['all', 'DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED'])
    .optional()
    .default('all'),
});

export const createCampaignBodySchema = z
  .object({
    code: optionalManualCodeSchema,
    name: z.string().trim().min(1).max(200),
    objective: z
      .enum(['ACQUISITION', 'RETENTION', 'REACTIVATION', 'AWARENESS'])
      .optional()
      .default('ACQUISITION'),
    status: z
      .enum(['DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED'])
      .optional()
      .default('DRAFT'),
    budget: z.coerce.number().min(0).optional().nullable(),
    startsAt: z.coerce.date().optional().nullable(),
    endsAt: z.coerce.date().optional().nullable(),
  })
  .refine((b) => b.startsAt == null || b.endsAt == null || b.endsAt > b.startsAt, {
    message: 'endsAt must be after startsAt',
    path: ['endsAt'],
  });

export const updateCampaignBodySchema = z
  .object({
    code: strictManualCodeSchema,
    name: z.string().trim().min(1).max(200),
    objective: z.enum(['ACQUISITION', 'RETENTION', 'REACTIVATION', 'AWARENESS']),
    status: z.enum(['DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED']),
    budget: z.coerce.number().min(0).nullable(),
    startsAt: z.coerce.date().nullable(),
    endsAt: z.coerce.date().nullable(),
  })
  .partial()
  .refine((b) => b.startsAt == null || b.endsAt == null || b.endsAt > b.startsAt, {
    message: 'endsAt must be after startsAt',
    path: ['endsAt'],
  });

export const setCampaignTargetsBodySchema = z.object({
  targets: z
    .array(
      z.object({
        segmentId: z.string().uuid(),
        promotionId: z.string().uuid().optional().nullable(),
      }),
    )
    .max(50),
});

export type ListCampaignsQuery = z.infer<typeof listCampaignsQuerySchema>;
export type CreateCampaignBody = z.infer<typeof createCampaignBodySchema>;
export type UpdateCampaignBody = z.infer<typeof updateCampaignBodySchema>;
export type SetCampaignTargetsBody = z.infer<typeof setCampaignTargetsBodySchema>;

export const listSegmentsQuerySchema = paginationQuerySchema.omit({ status: true }).extend({
  status: z.enum(['all']).optional().default('all'),
});

const segmentBaseFields = {
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional().nullable(),
  rules: z
    .object({
      cityCodes: z
        .array(
          z.preprocess(
            (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
            z.string().min(1).max(40),
          ),
        )
        .optional(),
      vehicleTypeIds: z.array(z.string().uuid()).optional(),
      firstRideOnly: z.boolean().optional(),
      maxEligibleRides: z.coerce
        .number()
        .int('Eligible rides must be a whole number')
        .min(1, 'Eligible rides must be at least 1')
        .max(1000, 'Eligible rides cannot exceed 1000')
        .optional()
        .nullable(),
      userIds: z.array(z.string().uuid()).optional(),
    })
    .optional()
    .nullable(),
  estimatedSize: z.coerce.number().int().min(0).optional().nullable(),
};

export const createSegmentBodySchema = z.object({
  ...segmentBaseFields,
  code: optionalManualCodeSchema,
  isDynamic: z.boolean().optional().default(true),
});

export const updateSegmentBodySchema = z
  .object({
    ...segmentBaseFields,
    code: strictManualCodeSchema,
    isDynamic: z.boolean(),
  })
  .partial();

export type ListSegmentsQuery = z.infer<typeof listSegmentsQuerySchema>;
export type CreateSegmentBody = z.infer<typeof createSegmentBodySchema>;
export type UpdateSegmentBody = z.infer<typeof updateSegmentBodySchema>;

const optionalCouponPrefixSchema = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim().toUpperCase()) : v),
  z
    .string()
    .regex(/^[A-Z0-9_-]{1,20}$/, 'Prefix must be 1–20 characters using A–Z, 0–9, _, or -')
    .nullable()
    .optional(),
);

export const listCouponBatchesQuerySchema = paginationQuerySchema.extend({
  promotionId: z.string().uuid().optional(),
  campaignId: z.string().uuid().optional(),
});
export const createCouponBatchBodySchema = z
  .object({
    promotionId: z.string().uuid(),
    campaignId: z.string().uuid().optional().nullable(),
    name: z.string().trim().max(200).optional().nullable(),
    prefix: optionalCouponPrefixSchema,
    totalCount: z.coerce.number().int().min(1).max(10000),
    perUserLimit: z.coerce.number().int().min(1).max(100).optional().default(1),
    expiresAt: z.coerce.date().optional().nullable(),
    isActive: z.boolean().optional().default(true),
    generateNow: z.boolean().optional().default(true),
    manualCodes: z.array(strictManualCodeSchema).max(500).optional(),
  })
  .refine((b) => !b.manualCodes || b.manualCodes.length <= b.totalCount, {
    message: 'Manual codes count cannot exceed batch totalCount',
    path: ['manualCodes'],
  });

export const createManualCouponBodySchema = z.object({
  batchId: z.string().uuid(),
  code: strictManualCodeSchema,
  expiresAt: z.coerce.date().optional().nullable(),
  status: z.enum(['ACTIVE', 'ASSIGNED']).optional().default('ACTIVE'),
});

export const updateCouponBodySchema = z
  .object({
    code: strictManualCodeSchema.optional(),
    status: z.enum(['ACTIVE', 'ASSIGNED', 'EXPIRED', 'VOID']).optional(),
    expiresAt: z.coerce.date().optional().nullable(),
  })
  .refine((b) => b.code !== undefined || b.status !== undefined || b.expiresAt !== undefined, {
    message: 'At least one coupon field must be provided',
  });

export const generateCouponsBodySchema = z.object({
  count: z.coerce.number().int().min(1).max(5000),
});

export const listCouponsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  batchId: z.string().uuid().optional(),
  status: z
    .enum(['all', 'ACTIVE', 'ASSIGNED', 'REDEEMED', 'EXPIRED', 'VOID'])
    .optional()
    .default('all'),
  search: z.string().trim().max(50).optional(),
});

export type ListCouponBatchesQuery = z.infer<typeof listCouponBatchesQuerySchema>;
export type CreateCouponBatchBody = z.infer<typeof createCouponBatchBodySchema>;
export type GenerateCouponsBody = z.infer<typeof generateCouponsBodySchema>;
export type ListCouponsQuery = z.infer<typeof listCouponsQuerySchema>;
export type CreateManualCouponBody = z.infer<typeof createManualCouponBodySchema>;
export type UpdateCouponBody = z.infer<typeof updateCouponBodySchema>;

/** Deep link or in-app path (e.g. `/offers/welcome`) or absolute http(s) URL. */
const optionalActionUrl = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v),
  z
    .union([
      z.string().url().max(2000),
      z
        .string()
        .regex(/^\/[^\s]*$/, 'Relative action URL must start with /')
        .max(2000),
    ])
    .nullable()
    .optional(),
);

export const listBannersQuerySchema = paginationQuerySchema.extend({
  placement: z
    .enum(['all', 'HOME', 'RIDE', 'WALLET', 'SPLASH', 'OFFERS'])
    .optional()
    .default('all'),
  campaignId: z.string().uuid().optional(),
});
export const createBannerBodySchema = z
  .object({
    campaignId: z.string().uuid().optional().nullable(),
    title: z.string().trim().max(200).optional().nullable(),
    imageFileId: z.string().uuid(),
    placement: z.enum(['HOME', 'RIDE', 'WALLET', 'SPLASH', 'OFFERS']).optional().default('HOME'),
    actionUrl: optionalActionUrl,
    priority: z.coerce.number().int().min(0).max(1000).optional().default(0),
    startsAt: z.coerce.date().optional().nullable(),
    endsAt: z.coerce.date().optional().nullable(),
    isActive: z.boolean().optional().default(true),
  })
  .refine((b) => b.startsAt == null || b.endsAt == null || b.endsAt > b.startsAt, {
    message: 'endsAt must be after startsAt',
    path: ['endsAt'],
  });

export const updateBannerBodySchema = z
  .object({
    campaignId: z.string().uuid().optional().nullable(),
    title: z.string().trim().max(200).optional().nullable(),
    imageFileId: z.string().uuid().optional(),
    placement: z.enum(['HOME', 'RIDE', 'WALLET', 'SPLASH', 'OFFERS']).optional(),
    actionUrl: optionalActionUrl,
    priority: z.coerce.number().int().min(0).max(1000).optional(),
    startsAt: z.coerce.date().optional().nullable(),
    endsAt: z.coerce.date().optional().nullable(),
    isActive: z.boolean().optional(),
  })
  .refine((b) => b.startsAt == null || b.endsAt == null || b.endsAt > b.startsAt, {
    message: 'endsAt must be after startsAt',
    path: ['endsAt'],
  });

export type ListBannersQuery = z.infer<typeof listBannersQuerySchema>;
export type CreateBannerBody = z.infer<typeof createBannerBodySchema>;
export type UpdateBannerBody = z.infer<typeof updateBannerBodySchema>;

export const reportOverviewQuerySchema = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .refine((q) => !q.from || !q.to || q.to >= q.from, {
    message: 'to date must be on or after from date',
    path: ['to'],
  });

export type ReportOverviewQuery = z.infer<typeof reportOverviewQuerySchema>;
