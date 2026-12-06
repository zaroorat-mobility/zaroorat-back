import type { Prisma } from '../../../generated/prisma/index.js';

export type TimelineEvent = {
  action: string;
  actor: string;
  timestamp: string;
  notes?: string;
};

export type PageMeta = {
  currentPage: number;
  totalPages: number;
  pageSize: number;
  totalCount: number;
};

export function pageMeta(page: number, limit: number, totalCount: number): PageMeta {
  return {
    currentPage: page,
    totalPages: Math.max(1, Math.ceil(totalCount / limit)),
    pageSize: limit,
    totalCount,
  };
}

export function dec(value: Prisma.Decimal | number | null | undefined): number {
  if (value == null) return 0;
  if (typeof value === 'number') return value;
  return value.toNumber();
}

export function asTimeline(value: unknown): TimelineEvent[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (e): e is TimelineEvent =>
      typeof e === 'object' &&
      e !== null &&
      typeof (e as TimelineEvent).action === 'string' &&
      typeof (e as TimelineEvent).actor === 'string' &&
      typeof (e as TimelineEvent).timestamp === 'string',
  );
}

export function appendTimeline(existing: unknown, event: TimelineEvent): Prisma.InputJsonValue {
  return [...asTimeline(existing), event] as unknown as Prisma.InputJsonValue;
}

export function displayName(
  profile?: { firstName?: string | null; lastName?: string | null } | null,
  fallback = 'Unknown',
): string {
  const parts = [profile?.firstName, profile?.lastName].filter(Boolean);
  return parts.length ? parts.join(' ') : fallback;
}

export function mapPaymentMethod(method?: string | null): string {
  const m = (method ?? '').toLowerCase().trim();
  if (!m) return 'unknown';
  if (m.includes('upi')) return 'upi';
  if (m.includes('card')) return 'card';
  if (m.includes('wallet')) return 'wallet';
  if (m.includes('cash')) return 'cash';
  if (m.includes('net')) return 'netbanking';
  return m;
}

/// Normalises the provider recorded on a transaction.
///
/// Razorpay and Stripe are the only integrated gateways (plus `mock`, for
/// development). Cashfree, PhonePe and Paytm are deliberately not handled:
/// none was ever an integrated provider here, so no row this platform wrote
/// can carry one. PhonePe/Paytm may still be how a CUSTOMER pays a DRIVER
/// directly over UPI — that is the rider's own rail, never a Zaroorat gateway,
/// and it never reaches this column.
///
/// An unrecognised value falls through lower-cased rather than being mapped
/// onto a provider that does not exist here, so a historical or imported
/// gateway string stays readable in the admin UI.
export function mapGateway(gateway?: string | null): string | undefined {
  if (!gateway) return undefined;
  const g = gateway.toLowerCase();
  if (g.includes('razor')) return 'razorpay';
  return g;
}

export function mapTxnStatus(
  status: string,
  refundedAmount: number,
  capturedAmount: number,
): string {
  const s = status.toUpperCase();
  if (s === 'FAILED') return 'failed';
  if (s === 'PENDING' || s === 'CREATED' || s === 'INITIATED' || s === 'CAPTURED_REVIEW') {
    return 'processing';
  }
  if (s === 'REVERSED') return 'reversed';
  if (refundedAmount > 0) {
    if (refundedAmount >= capturedAmount - 0.001) return 'fully_refunded';
    return 'partially_refunded';
  }
  if (s === 'SUCCESS' || s === 'CAPTURED' || s === 'SUCCEEDED' || s === 'COMPLETED') {
    return 'captured';
  }
  return 'initiated';
}

export function mapTxnType(
  txnType: string,
  purpose?: string | null,
): {
  type: string;
  source: string;
  entityType: string;
  direction: string;
} {
  const t = txnType.toUpperCase();
  if (t.includes('REFUND')) {
    return { type: 'refund', source: 'refund', entityType: 'refund', direction: 'debit' };
  }
  if (t.includes('SETTLE') || t.includes('PAYOUT')) {
    return {
      type: 'settlement',
      source: 'settlement',
      entityType: 'settlement',
      direction: 'debit',
    };
  }
  if (t.includes('PENALTY')) {
    return {
      type: 'penalty',
      source: 'penalty',
      entityType: 'adjustment',
      direction: 'debit',
    };
  }
  if (t.includes('BONUS') || t.includes('INCENTIVE')) {
    return { type: 'bonus', source: 'bonus', entityType: 'adjustment', direction: 'credit' };
  }
  if (t.includes('ADJUST')) {
    return {
      type: 'adjustment',
      source: 'manual_adjustment',
      entityType: 'adjustment',
      direction: 'credit',
    };
  }
  const p = (purpose ?? '').toUpperCase();
  if (p === 'DRIVER_COMMISSION_RECHARGE' || p === 'DRIVER_WALLET_RECHARGE') {
    return {
      type: 'commission_recharge',
      source: 'commission_wallet',
      entityType: 'commission_wallet',
      direction: 'credit',
    };
  }
  if (p === 'DRIVER_SUBSCRIPTION_PAYMENT' || p === 'DRIVER_SUBSCRIPTION') {
    return {
      type: 'subscription_payment',
      source: 'subscription',
      entityType: 'subscription',
      direction: 'credit',
    };
  }
  if (p === 'CUSTOMER_WALLET_TOPUP') {
    return {
      type: 'wallet_topup',
      source: 'customer_wallet',
      entityType: 'wallet',
      direction: 'credit',
    };
  }
  return { type: 'ride_payment', source: 'ride', entityType: 'ride', direction: 'credit' };
}

export function mapDocType(
  documentType: string,
): 'licence' | 'rc' | 'insurance' | 'permit' | 'kyc' | 'puc' | 'police_verification' | 'id_proof' {
  switch (documentType.toUpperCase()) {
    case 'DRIVING_LICENSE':
    case 'LICENCE':
      return 'licence';
    case 'RC':
      return 'rc';
    case 'INSURANCE':
      return 'insurance';
    case 'PUC':
      return 'puc';
    case 'PERMIT':
    case 'FITNESS':
      return 'permit';
    case 'POLICE_VERIFICATION':
      return 'police_verification';
    case 'AADHAAR':
    case 'PAN':
      return 'id_proof';
    case 'PROFILE_PHOTO':
      return 'kyc';
    default:
      return 'id_proof';
  }
}

export function daysUntil(date: Date | null | undefined, now = new Date()): number | null {
  if (!date) return null;
  const ms = date.getTime() - now.getTime();
  return Math.ceil(ms / (1000 * 60 * 60 * 24));
}

export function mapVerificationStatus(status: string): 'verified' | 'pending' | 'rejected' {
  if (status === 'VERIFIED') return 'verified';
  if (status === 'REJECTED') return 'rejected';
  return 'pending';
}

export function expiryStatus(
  expiresAt: Date | null | undefined,
  thresholdDays: number,
  now = new Date(),
): 'valid' | 'expiring_soon' | 'expired' {
  if (!expiresAt) return 'valid';
  const ms = expiresAt.getTime() - now.getTime();
  const days = ms / (1000 * 60 * 60 * 24);
  if (days < 0) return 'expired';
  if (days <= thresholdDays) return 'expiring_soon';
  return 'valid';
}

export function mapWalletTxnType(txnType: string): string {
  switch (txnType) {
    case 'RIDE_EARNING':
      return 'RIDE_EARNING';
    case 'BONUS':
      return 'BONUS';
    case 'INCENTIVE':
      return 'INCENTIVE';
    case 'PENALTY':
      return 'PENALTY';
    case 'WITHDRAWAL':
      return 'SETTLEMENT_PAYOUT';
    case 'REFUND':
      return 'REFUND_DEDUCTION';
    case 'ADJUSTMENT':
      return 'ADJUSTMENT';
    default:
      return 'ADJUSTMENT';
  }
}

export function mapCommissionWalletTxnType(txnType: string): string {
  switch (txnType) {
    case 'RIDE_COMMISSION':
      return 'PLATFORM_COMMISSION';
    case 'GST_RECOVERY':
    case 'RIDE_GST_RECOVERY':
      return 'GST_RECOVERY';
    case 'MANUAL_RECHARGE':
    case 'ADMIN_CREDIT':
      return 'BONUS';
    case 'ADMIN_DEBIT':
      return 'ADMIN_DEBIT';
    case 'REFUND':
      return 'REFUND_DEDUCTION';
    case 'REFUND_REVERSAL':
      return 'ADJUSTMENT';
    default:
      return 'ADJUSTMENT';
  }
}

export type FinanceAuditModule =
  | 'transactions'
  | 'disputes'
  | 'refunds'
  | 'settlements'
  | 'payouts'
  | 'review_cases'
  | 'outbox'
  | 'dashboard';

export function moduleFromFinanceEntity(entityType?: string | null): FinanceAuditModule {
  if (entityType === 'refund') return 'refunds';
  if (entityType === 'dispute') return 'disputes';
  if (entityType === 'settlement' || entityType === 'driver_settlement') return 'settlements';
  if (entityType === 'driver_payout') return 'payouts';
  if (entityType === 'payment_review_case') return 'review_cases';
  if (entityType === 'outbox_event') return 'outbox';
  if (entityType === 'payment' || entityType === 'commission_collection_failure') {
    return 'transactions';
  }
  return 'dashboard';
}

export function entityTypeFromFinanceEntity(
  entityType?: string | null,
): 'ride' | 'refund' | 'dispute' | 'settlement' | 'adjustment' {
  if (entityType === 'refund') return 'refund';
  if (entityType === 'dispute') return 'dispute';
  if (
    entityType === 'settlement' ||
    entityType === 'driver_settlement' ||
    entityType === 'driver_payout'
  ) {
    return 'settlement';
  }
  if (entityType === 'commission_collection_failure') return 'adjustment';
  return 'ride';
}

export function mapSettlementDriverStatus(status: string): 'pending' | 'paid' {
  const s = status.toUpperCase();
  if (s === 'PAID' || s === 'COMPLETED') return 'paid';
  return 'pending';
}

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function actorLabel(name: string | undefined, fallback = 'Admin Operator'): string {
  return name?.trim() || fallback;
}
