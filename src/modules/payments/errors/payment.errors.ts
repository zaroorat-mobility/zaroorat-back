export class PaymentError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(message: string, code = 'PAYMENT_ERROR', statusCode = 400) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
/// 004-driver-subscription-wallet. spec.md FR-008a.
export class InvalidRechargeAmountError extends PaymentError {
  constructor(message = 'Recharge amount is outside the allowed range') {
    super(message, 'INVALID_RECHARGE_AMOUNT', 422);
    this.name = 'InvalidRechargeAmountError';
  }
}
export class RechargeOptionNotFoundError extends PaymentError {
  constructor(message = 'That recharge option is not available') {
    super(message, 'RECHARGE_OPTION_NOT_FOUND', 404);
    this.name = 'RechargeOptionNotFoundError';
  }
}
export class InsufficientBalanceError extends PaymentError {
  constructor(message = 'Insufficient wallet balance for this operation') {
    super(message, 'INSUFFICIENT_BALANCE', 402);
    this.name = 'InsufficientBalanceError';
  }
}
export class InvalidStateTransitionError extends PaymentError {
  constructor(fromState: string, toState: string) {
    super(
      `Cannot transition payment state from ${fromState} to ${toState}`,
      'INVALID_STATE_TRANSITION',
      409,
    );
    this.name = 'InvalidStateTransitionError';
  }
}
export class DuplicateIdempotencyKeyError extends PaymentError {
  constructor(message = 'An operation with this Idempotency-Key has different payload parameters') {
    super(message, 'DUPLICATE_IDEMPOTENCY_KEY', 409);
    this.name = 'DuplicateIdempotencyKeyError';
  }
}
export class GatewayError extends PaymentError {
  readonly gateway: string;
  constructor(message: string, gateway = 'UNKNOWN') {
    super(`Gateway ${gateway} error: ${message}`, 'GATEWAY_ERROR', 502);
    this.name = 'GatewayError';
    this.gateway = gateway;
  }
}
export class RefundNotAllowedError extends PaymentError {
  constructor(message = 'Refund exceeds refundable amount or payment is not captured') {
    super(message, 'REFUND_NOT_ALLOWED', 422);
    this.name = 'RefundNotAllowedError';
  }
}
export class PaymentNotFoundError extends PaymentError {
  constructor(id: string) {
    super(`Payment intent or record with ID '${id}' was not found`, 'PAYMENT_NOT_FOUND', 404);
    this.name = 'PaymentNotFoundError';
  }
}
export class WebhookSignatureError extends PaymentError {
  constructor(message = 'Invalid webhook HMAC signature') {
    super(message, 'WEBHOOK_SIGNATURE_INVALID', 401);
    this.name = 'WebhookSignatureError';
  }
}
export class WebhookEventIdMissingError extends PaymentError {
  constructor(message = 'Webhook payload carried no gateway event id; it cannot be deduplicated') {
    super(message, 'WEBHOOK_EVENT_ID_MISSING', 400);
    this.name = 'WebhookEventIdMissingError';
  }
}
export class WebhookReplayError extends PaymentError {
  constructor(ageSeconds: number, toleranceSeconds: number) {
    super(
      `Webhook timestamp is ${ageSeconds}s from now, outside the ${toleranceSeconds}s tolerance`,
      'WEBHOOK_REPLAY_REJECTED',
      400,
    );
    this.name = 'WebhookReplayError';
  }
}
export class IdempotencyKeyRequiredError extends PaymentError {
  constructor(message = 'An Idempotency-Key header is required for this operation') {
    super(message, 'IDEMPOTENCY_KEY_REQUIRED', 400);
    this.name = 'IdempotencyKeyRequiredError';
  }
}
export class PayoutUnbackedError extends PaymentError {
  constructor(message = 'A payout must reference a settlement that establishes the amount owed') {
    super(message, 'PAYOUT_UNBACKED', 422);
    this.name = 'PayoutUnbackedError';
  }
}
export class PayoutExceedsAvailableError extends PaymentError {
  constructor(requested: string, available: string) {
    super(
      `Payout of ${requested} exceeds the ${available} still available on this settlement`,
      'PAYOUT_EXCEEDS_AVAILABLE',
      422,
    );
    this.name = 'PayoutExceedsAvailableError';
  }
}
export class InvalidPayoutAmountError extends PaymentError {
  constructor(message = 'Payout amount must be greater than zero') {
    super(message, 'INVALID_PAYOUT_AMOUNT', 400);
    this.name = 'InvalidPayoutAmountError';
  }
}
/// Payout/settlement Option A — a payout is refused unless the driver has a
/// bank account that is theirs, verified, and explicitly payout-enabled. Kept
/// as distinct codes rather than one generic rejection so finance can see
/// which precondition failed without reading logs.
export class PayoutBankAccountInvalidError extends PaymentError {
  constructor(message = 'Bank account does not exist or does not belong to this driver') {
    super(message, 'PAYOUT_BANK_ACCOUNT_INVALID', 422);
    this.name = 'PayoutBankAccountInvalidError';
  }
}
export class PayoutBankAccountNotVerifiedError extends PaymentError {
  constructor(status: string) {
    super(
      `Bank account verification status is ${status}; a payout requires VERIFIED`,
      'PAYOUT_BANK_ACCOUNT_NOT_VERIFIED',
      422,
    );
    this.name = 'PayoutBankAccountNotVerifiedError';
  }
}
export class PayoutBankAccountNotEnabledError extends PaymentError {
  constructor(message = 'Bank account is not enabled for payouts') {
    super(message, 'PAYOUT_BANK_ACCOUNT_NOT_ENABLED', 422);
    this.name = 'PayoutBankAccountNotEnabledError';
  }
}
/// The settlement has reached a state that no longer admits payment — it is
/// already fully PAID, or finance marked it FAILED.
export class SettlementNotPayableError extends PaymentError {
  constructor(status: string) {
    super(`Settlement is ${status} and can no longer be paid out`, 'SETTLEMENT_NOT_PAYABLE', 422);
    this.name = 'SettlementNotPayableError';
  }
}
/// A payout may never overdraw the driver wallet. The wallet is allowed to go
/// negative for a cash-ride debt (`SettlementWalletRepository.debit`), but that
/// is the platform reclaiming its own share — paying a driver more than they
/// hold is a different thing entirely, and is always a bug upstream.
export class PayoutExceedsWalletBalanceError extends PaymentError {
  constructor(requested: string, available: string) {
    super(
      `Payout of ${requested} exceeds the available driver wallet balance of ${available}`,
      'PAYOUT_EXCEEDS_WALLET_BALANCE',
      422,
    );
    this.name = 'PayoutExceedsWalletBalanceError';
  }
}
export class PayoutNotFoundError extends PaymentError {
  constructor(message = 'Payout was not found') {
    super(message, 'PAYOUT_NOT_FOUND', 404);
    this.name = 'PayoutNotFoundError';
  }
}
/// Confirming or failing a payout is only meaningful while it is INITIATED.
/// A second confirmation is what would double-debit the driver wallet, so this
/// is the guard that makes the wallet debit exactly-once.
export class PayoutNotPendingError extends PaymentError {
  constructor(status: string) {
    super(
      `Payout is ${status}; only an INITIATED payout can be confirmed or failed`,
      'PAYOUT_NOT_PENDING',
      409,
    );
    this.name = 'PayoutNotPendingError';
  }
}
/// A PaymentIntent was asked to fund something that is not a platform charge
/// (`GATEWAY_PAYMENT_PURPOSES`) — a customer's ride fare above all.
export class PaymentPurposeNotAllowedError extends PaymentError {
  constructor(purpose: string) {
    super(
      `Payment purpose "${purpose}" cannot be processed by a payment gateway`,
      'PAYMENT_PURPOSE_NOT_ALLOWED',
      422,
    );
    this.name = 'PaymentPurposeNotAllowedError';
  }
}
/// The purpose's kill switch is off (decisions.md TD-12). Nothing was written.
export class PaymentsUnavailableError extends PaymentError {
  constructor(message = 'Payments are temporarily unavailable') {
    super(message, 'PAYMENTS_UNAVAILABLE', 503);
    this.name = 'PaymentsUnavailableError';
  }
}
/// Commission credit is prepaid platform commission, so only a driver on (or
/// staged to switch to) the COMMISSION model may buy it. Refused before any
/// idempotency record or gateway payment exists.
/// 005 T043 (contracts/http-api.md "Error code additions"). The checkout
/// callback names an order that is not this intent's, or the provider says the
/// named payment belongs to another order (decision R1: rejected before the
/// gate, no state change).
export class PaymentOrderMismatchError extends PaymentError {
  constructor(message = 'Payment does not belong to this order') {
    super(message, 'PAYMENT_ORDER_MISMATCH', 400);
  }
}

export class PaymentSignatureInvalidError extends PaymentError {
  constructor(message = 'Checkout signature is invalid') {
    super(message, 'PAYMENT_SIGNATURE_INVALID', 400);
  }
}

/// The provider could not be reached or answered 5xx/429: the outcome is
/// unknown, nothing changed, and a retry with the same key is safe.
export class PaymentGatewayUnavailableError extends PaymentError {
  constructor(message = 'Payment provider unavailable; retry later') {
    super(message, 'PAYMENT_GATEWAY_UNAVAILABLE', 503);
  }
}

export class CommissionRechargeNotAllowedError extends PaymentError {
  constructor(message = 'Only a commission-model driver can recharge commission credit') {
    super(message, 'COMMISSION_RECHARGE_NOT_ALLOWED', 403);
    this.name = 'CommissionRechargeNotAllowedError';
  }
}
/// The credit a refund would reverse is no longer there — it was spent on
/// rides or commission. Refunding it anyway would return money twice.
export class RefundBalanceUnavailableError extends PaymentError {
  constructor(requested: string, available?: string) {
    super(
      available != null
        ? `Refund of ${requested} exceeds the ${available} still unused on the refunded balance`
        : `Refund of ${requested} exceeds what is still unused on the refunded balance`,
      'REFUND_BALANCE_UNAVAILABLE',
      422,
    );
    this.name = 'RefundBalanceUnavailableError';
  }
}
export class PayoutBankAccountInactiveError extends PaymentError {
  constructor(message = 'Bank account is deactivated') {
    super(message, 'PAYOUT_BANK_ACCOUNT_INACTIVE', 422);
    this.name = 'PayoutBankAccountInactiveError';
  }
}
/// Payouts stay closed until bank-account encryption has been backfilled and
/// verified (`bank_accounts.encryption_verified_at`) and the account itself
/// holds encrypted data.
export class PayoutBankSecurityNotReadyError extends PaymentError {
  constructor(message = 'Bank-account security prerequisites are not met') {
    super(message, 'PAYOUT_BANK_SECURITY_NOT_READY', 422);
    this.name = 'PayoutBankSecurityNotReadyError';
  }
}
export class LedgerImbalanceError extends PaymentError {
  constructor(debitSum: number, creditSum: number) {
    super(
      `Ledger entry group imbalance: Debits (${debitSum}) != Credits (${creditSum})`,
      'LEDGER_IMBALANCE',
      500,
    );
    this.name = 'LedgerImbalanceError';
  }
}

/// Feature 002 — ride collection, receivables and cash confirmation.
///
/// All extend PaymentError so `handlePaymentError` surfaces them with their
/// real code and status; nothing about the envelope changes.

export class RidePaymentNotFoundError extends PaymentError {
  constructor(rideId: string) {
    super(`No payment record for ride "${rideId}"`, 'RIDE_PAYMENT_NOT_FOUND', 404);
    this.name = 'RidePaymentNotFoundError';
  }
}

export class CollectionNotRetryableError extends PaymentError {
  constructor(message = 'This ride has no outstanding amount to settle') {
    super(message, 'COLLECTION_NOT_RETRYABLE', 409);
    this.name = 'CollectionNotRetryableError';
  }
}

/// BD-1c: "outstanding until collected **or** written off" — a written-off
/// receivable is no longer outstanding, so it can no longer be settled.
/// Recovery of written-off debt is a separate flow, not in V1.
export class ObligationWrittenOffError extends PaymentError {
  constructor(message = 'This obligation was written off and can no longer be settled') {
    super(message, 'OBLIGATION_WRITTEN_OFF', 409);
    this.name = 'ObligationWrittenOffError';
  }
}

export class CashConfirmationNotApplicableError extends PaymentError {
  constructor(message = 'This ride is not awaiting cash confirmation') {
    super(message, 'CASH_CONFIRMATION_NOT_APPLICABLE', 409);
    this.name = 'CashConfirmationNotApplicableError';
  }
}

/// BD-2. Raised only when creating a NEW ride request — never when settling an
/// existing obligation, because refusing someone permission to pay you is
/// self-defeating.
export class RiderDebtLimitExceededError extends PaymentError {
  constructor(outstanding: string, limit: string) {
    super(
      `Outstanding balance of ${outstanding} reaches the ${limit} limit. ` +
        'Settle an unpaid ride to request a new one.',
      'RIDER_DEBT_LIMIT_EXCEEDED',
      409,
    );
    this.name = 'RiderDebtLimitExceededError';
  }
}

/// Phase 4 (Rev 5 §1.6, §1.7, §4.5): Wallet reservation & atomic failure recovery errors.
export class InsufficientAvailableBalanceDueToReservationsError extends PaymentError {
  constructor(requested: string, available: string, reserved: string) {
    super(
      `Cannot debit ${requested}: available balance is ${available} (${reserved} is reserved for active rides).`,
      'INSUFFICIENT_AVAILABLE_BALANCE_DUE_TO_RESERVATIONS',
      409,
    );
    this.name = 'InsufficientAvailableBalanceDueToReservationsError';
  }
}

export class DestinationChangeInsufficientWalletCoverageError extends PaymentError {
  constructor(delta: string, available: string) {
    super(
      `Destination/fare change requires an additional ${delta} wallet coverage, but only ${available} is available.`,
      'DESTINATION_CHANGE_INSUFFICIENT_WALLET_COVERAGE',
      409,
    );
    this.name = 'DestinationChangeInsufficientWalletCoverageError';
  }
}

export class SettlementFailureNotFoundError extends PaymentError {
  constructor(id: string) {
    super(
      `Settlement collection failure '${id}' was not found`,
      'SETTLEMENT_FAILURE_NOT_FOUND',
      404,
    );
    this.name = 'SettlementFailureNotFoundError';
  }
}

export class FailureAlreadyResolvedError extends PaymentError {
  constructor(id: string, status: string) {
    super(
      `Settlement collection failure '${id}' is already resolved with status '${status}'.`,
      'FAILURE_ALREADY_RESOLVED',
      409,
    );
    this.name = 'FailureAlreadyResolvedError';
  }
}

export class StepAlreadyPostedError extends PaymentError {
  constructor(rideId: string, stepType: string) {
    super(
      `Settlement step '${stepType}' for ride '${rideId}' is already POSTED.`,
      'STEP_ALREADY_POSTED',
      409,
    );
    this.name = 'StepAlreadyPostedError';
  }
}

export class InsufficientAvailableBalanceForRecoveryError extends PaymentError {
  constructor(required: string, available: string) {
    super(
      `Cannot recover ${required}: driver available balance is ${available} (after active reservations).`,
      'INSUFFICIENT_AVAILABLE_BALANCE',
      409,
    );
    this.name = 'InsufficientAvailableBalanceForRecoveryError';
  }
}

export class ReviewCaseNotFoundError extends PaymentError {
  constructor(id: string) {
    super(`Payment review case '${id}' was not found`, 'REVIEW_CASE_NOT_FOUND', 404);
    this.name = 'ReviewCaseNotFoundError';
  }
}

export class ReviewCaseAlreadyResolvedError extends PaymentError {
  constructor(id: string, status: string) {
    super(
      `Payment review case '${id}' is already resolved (${status})`,
      'REVIEW_CASE_ALREADY_RESOLVED',
      409,
    );
    this.name = 'ReviewCaseAlreadyResolvedError';
  }
}

export class ReviewCreditNotAllowedError extends PaymentError {
  constructor(reason: string) {
    super(reason, 'REVIEW_CREDIT_NOT_ALLOWED', 422);
    this.name = 'ReviewCreditNotAllowedError';
  }
}

export class ReviewActionInvalidError extends PaymentError {
  constructor(reason: string) {
    super(reason, 'REVIEW_ACTION_INVALID', 422);
    this.name = 'ReviewActionInvalidError';
  }
}
