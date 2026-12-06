export class PromotionsAdminError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code = 'PROMOTIONS_ADMIN_ERROR', statusCode = 400) {
    super(message);
    this.name = 'PromotionsAdminError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class PromotionNotFoundError extends PromotionsAdminError {
  constructor(message = 'Promotion was not found') {
    super(message, 'PROMOTION_NOT_FOUND', 404);
    this.name = 'PromotionNotFoundError';
  }
}

export class PromotionConflictError extends PromotionsAdminError {
  constructor(message: string) {
    super(message, 'PROMOTION_CONFLICT', 409);
    this.name = 'PromotionConflictError';
  }
}

export class CampaignNotFoundError extends PromotionsAdminError {
  constructor(message = 'Campaign was not found') {
    super(message, 'CAMPAIGN_NOT_FOUND', 404);
    this.name = 'CampaignNotFoundError';
  }
}

export class CampaignConflictError extends PromotionsAdminError {
  constructor(message: string) {
    super(message, 'CAMPAIGN_CONFLICT', 409);
    this.name = 'CampaignConflictError';
  }
}

export class SegmentNotFoundError extends PromotionsAdminError {
  constructor(message = 'Audience segment was not found') {
    super(message, 'SEGMENT_NOT_FOUND', 404);
    this.name = 'SegmentNotFoundError';
  }
}

export class SegmentConflictError extends PromotionsAdminError {
  constructor(message: string) {
    super(message, 'SEGMENT_CONFLICT', 409);
    this.name = 'SegmentConflictError';
  }
}

export class CouponBatchNotFoundError extends PromotionsAdminError {
  constructor(message = 'Coupon batch was not found') {
    super(message, 'COUPON_BATCH_NOT_FOUND', 404);
    this.name = 'CouponBatchNotFoundError';
  }
}

/// FR-019. The batch's `totalCount` is the cap an operator set. Asking for more
/// is a conflict with that decision, not a not-found or a validation error.
export class CouponBatchExhaustedError extends PromotionsAdminError {
  constructor(message = 'Coupon batch has already generated all of its coupons') {
    super(message, 'COUPON_BATCH_EXHAUSTED', 409);
    this.name = 'CouponBatchExhaustedError';
  }
}

export class BannerNotFoundError extends PromotionsAdminError {
  constructor(message = 'Promo banner was not found') {
    super(message, 'BANNER_NOT_FOUND', 404);
    this.name = 'BannerNotFoundError';
  }
}

export class CouponNotFoundError extends PromotionsAdminError {
  constructor(message = 'Coupon was not found') {
    super(message, 'COUPON_NOT_FOUND', 404);
    this.name = 'CouponNotFoundError';
  }
}

export class CouponConflictError extends PromotionsAdminError {
  constructor(message: string) {
    super(message, 'COUPON_CONFLICT', 409);
    this.name = 'CouponConflictError';
  }
}
