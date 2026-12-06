import { Decimal } from '../../types/index.js';
import { TransactionManager } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { EventPublisher } from '@core/events';
import { IntentRepository } from '../../repositories/intent.repository.js';
import { PaymentReviewCaseRepository } from '../../repositories/payment-review-case.repository.js';
import type { GatewayIntentResult, PaymentGatewayProvider } from '../gateway/gateway.provider.js';
import {
  decidePaymentApplication,
  type GateDecision,
  type GateInput,
  type GatePath,
  type GateProvider,
} from './payment-application-rules.js';
import {
  PaymentGatewayDisabledError,
  PaymentGatewayNotConfiguredError,
  PaymentGatewayResolverService,
} from '../gateway/payment-gateway-resolver.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { WalletService } from '../wallet/wallet.service.js';
import { CommissionWalletService } from '../commission-wallet/commission-wallet.service.js';
import { DriverRepository } from '@modules/drivers/repositories/driver.repository.js';
import { FeatureFlagService } from '@modules/admin/system-settings/platform/services/feature-flag.service.js';
import { PAYMENT_FEATURE_FLAG_KEYS } from '@modules/admin/system-settings/platform/constants/payment-feature-flags.constants.js';
import { SystemSettingService } from '@modules/admin/system-settings/services/system-setting.service.js';
import {
  PAYMENT_SETTING_KEYS,
  parsePilotDriverIds,
  type DriverCheckoutSettings,
} from '@modules/admin/system-settings/integrations/constants/integration-settings.constants.js';
import { LEDGER_ACCOUNTS } from '../../constants/payment.constants.js';
import { logger } from '@shared/logger/index.js';
import {
  DuplicateIdempotencyKeyError,
  InvalidStateTransitionError,
  PaymentGatewayUnavailableError,
  PaymentNotFoundError,
  PaymentOrderMismatchError,
  PaymentPurposeNotAllowedError,
  PaymentSignatureInvalidError,
  PaymentsUnavailableError,
} from '../../errors/payment.errors.js';
import {
  GATEWAY_PAYMENT_PURPOSES,
  type GatewayPaymentPurpose,
} from '../../constants/payment.constants.js';
import { paymentEvent, PAYMENT_EVENT_CATALOG } from '../../events/catalog.js';
import { PaymentMetrics } from '../../metrics/payment.metrics.js';
import type { PaymentIntent } from '../../types';

function requireStoredGateway(gateway: string | null | undefined): string {
  const normalized = gateway?.trim();
  if (!normalized) {
    throw new PaymentGatewayNotConfiguredError('razorpay');
  }
  return normalized;
}
/// Contract: a timeout, 5xx, 429 or 408 from the provider is an unknown
/// outcome, never a failure (INV-8).
function isTransientProviderError(err: unknown): boolean {
  const status = (err as { statusCode?: number }).statusCode;
  return status !== undefined && (status >= 500 || status === 429 || status === 408);
}
/// contracts/http-api.md `checkout`: everything the app's native checkout
/// needs, and nothing secret.
export interface CheckoutPayload {
  provider: string;
  keyId: string;
  orderId: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  /// UD-9 (a): the paying driver's own number, so checkout does not ask for it,
  /// plus the company checkout email from Admin (never the driver's own).
  prefill?: { contact: string; email?: string };
}
/// `GET /payments/driver-wallet/recharge-options?include=checkout`: the active
/// gateway's PUBLIC key id, for the Driver App's payment-method discovery
/// before any order exists. Never a secret. `checkout` is null when the
/// provider has no client checkout (the mock in development) or is not usable,
/// and then `checkoutError` says why when it is a configuration problem.
export interface CheckoutConfigView {
  checkout: {
    provider: string;
    keyId: string;
    /// Admin's method switches; UPI is always on.
    methods: DriverCheckoutSettings['methods'];
  } | null;
  checkoutError: {
    code: 'PAYMENT_GATEWAY_NOT_CONFIGURED' | 'PAYMENT_GATEWAY_DISABLED' | 'PAYMENT_EMAIL_NOT_SET';
  } | null;
}
/// A Razorpay public key id; anything else is treated as not configured.
const RAZORPAY_KEY_ID = /^rzp_(test|live)_[A-Za-z0-9]{6,}$/;
/// contracts/http-api.md `GET /payments/intents/:intentId`.
export interface IntentStatusView {
  intentId: string;
  purpose: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'EXPIRED' | 'IN_REVIEW' | 'REFUNDED';
  amount: number;
  currency: string;
  createdAt: Date;
  effect:
    | { walletBalance: number }
    | {
        subscriptionId: string;
        subscriptionStatus: string;
        startDate: Date | null;
        expiryDate: Date | null;
      }
    | null;
  supportReference: string;
}
export interface CheckoutCallback {
  razorpayPaymentId: string;
  razorpayOrderId: string;
  razorpaySignature: string;
}
const CHECKOUT_MERCHANT_NAME = 'Zaroorat';
/// data-model.md §2. MANUAL_REVIEW leaves only through a Finance resolution
/// (UD-1, T081); SUCCEEDED never goes back.
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  CREATED: ['PENDING', 'PROCESSING', 'FAILED', 'CANCELLED', 'EXPIRED'],
  PENDING: ['PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED', 'MANUAL_REVIEW'],
  PROCESSING: ['SUCCEEDED', 'FAILED', 'CANCELLED', 'MANUAL_REVIEW'],
  SUCCEEDED: ['REFUND_PENDING', 'REFUNDED'],
  FAILED: ['SUCCEEDED', 'EXPIRED', 'CANCELLED', 'MANUAL_REVIEW'],
  EXPIRED: ['SUCCEEDED', 'CANCELLED', 'MANUAL_REVIEW'],
  CANCELLED: ['MANUAL_REVIEW'],
  MANUAL_REVIEW: ['SUCCEEDED', 'CANCELLED'],
  REFUND_PENDING: ['REFUNDED'],
  REFUNDED: [],
};
/// Review kinds that write a CAPTURED_REVIEW hold row (INV-2). Not
/// PAYMENT_ID_REUSED (the payment already has its SUCCEEDED row, data-model
/// §3), EXTERNAL_REFUND (already recorded, or never ours), UNKNOWN_ORDER (no
/// intent), nor ORDER_MISMATCH: that payment may be another intent's, and a
/// hold here would block it there.
const HOLD_ROW_KINDS = new Set([
  'AMOUNT_MISMATCH',
  'CURRENCY_MISMATCH',
  'MULTIPLE_CAPTURES',
  'UNMATCHED_CAPTURE',
]);
type GatePayment = Extract<GateProvider, { kind: 'payment' }>;
const toPaise = (amount: Decimal): number => amount.mul(100).toDecimalPlaces(0).toNumber();
const CHECKOUT_FLAG_BY_PURPOSE: Readonly<Record<GatewayPaymentPurpose, string>> = {
  DRIVER_COMMISSION_RECHARGE: PAYMENT_FEATURE_FLAG_KEYS.DRIVER_CHECKOUT,
  DRIVER_SUBSCRIPTION_PAYMENT: PAYMENT_FEATURE_FLAG_KEYS.SUBSCRIPTION_CHECKOUT,
};
export class IntentService {
  constructor(
    private readonly intentRepo: IntentRepository,
    private readonly gatewayResolver: PaymentGatewayResolverService,
    private readonly ledgerService: LedgerService,
    private readonly txManager: TransactionManager,
    private readonly eventPublisher: EventPublisher,
    private readonly paymentMetrics: PaymentMetrics,
    private readonly walletService: WalletService,
    private readonly commissionWalletService: CommissionWalletService,
    private readonly driverRepository: DriverRepository,
    private readonly featureFlagService: FeatureFlagService,
    private readonly paymentReviewCaseRepo: PaymentReviewCaseRepository,
    private readonly systemSettingService?: SystemSettingService,
  ) {}
  /// decisions.md TD-12 & TD-19: each purpose has its own kill switch (seeded OFF),
  /// and while `payments.pilot_mode` is ON only allowlisted driver IDs may start checkout.
  /// Callers run this before their first write. Confirmation never calls it,
  /// so an intent created while the switch was on can still be confirmed.
  async assertCheckoutOpen(
    purpose: GatewayPaymentPurpose,
    driverId?: string | null,
  ): Promise<void> {
    if (!(await this.featureFlagService.isEnabled(CHECKOUT_FLAG_BY_PURPOSE[purpose]))) {
      throw new PaymentsUnavailableError();
    }
    await this.assertPilotAllowed(driverId);
  }

  private async assertPilotAllowed(driverId?: string | null): Promise<void> {
    if (!(await this.featureFlagService.isEnabled(PAYMENT_FEATURE_FLAG_KEYS.PILOT_MODE))) {
      return;
    }
    if (!driverId) {
      throw new PaymentsUnavailableError();
    }
    const raw = await this.systemSettingService?.getSettingValue(
      PAYMENT_SETTING_KEYS.PILOT_DRIVER_IDS,
    );
    const allowlist = parsePilotDriverIds(raw);
    if (!allowlist.has(driverId)) {
      throw new PaymentsUnavailableError();
    }
  }
  validateTransition(fromState: string, toState: string): void {
    const allowed = ALLOWED_TRANSITIONS[fromState] ?? [];
    if (!allowed.includes(toState)) {
      throw new InvalidStateTransitionError(fromState, toState);
    }
  }
  async createIntent(data: {
    userId: string;
    rideId?: string;
    amount: Decimal;
    methodType: string;
    paymentMethodId?: string;
    idempotencyKey: string;
    /// Required, and only a platform charge: a customer's ride fare is paid to
    /// the driver directly and never reaches a gateway.
    purpose: GatewayPaymentPurpose;
  }): Promise<PaymentIntent> {
    // Checked before anything else — before the idempotency lookup and before
    // any provider call — so nothing outside the invariant is ever created or
    // sent to a gateway, whatever a caller passes at runtime.
    if (!(GATEWAY_PAYMENT_PURPOSES as readonly string[]).includes(data.purpose)) {
      throw new PaymentPurposeNotAllowedError(String(data.purpose));
    }
    // Check purpose kill switch BEFORE any driver lookup, intent read, or DB WAL write.
    if (!(await this.featureFlagService.isEnabled(CHECKOUT_FLAG_BY_PURPOSE[data.purpose]))) {
      throw new PaymentsUnavailableError();
    }
    const pilotOn = await this.featureFlagService.isEnabled(PAYMENT_FEATURE_FLAG_KEYS.PILOT_MODE);
    let driver: Awaited<ReturnType<DriverRepository['findByUserId']>> | undefined;
    if (pilotOn) {
      driver = await this.driverRepository.findByUserId(data.userId);
      const rawAllowlist = await this.systemSettingService?.getSettingValue(
        PAYMENT_SETTING_KEYS.PILOT_DRIVER_IDS,
      );
      if (!driver || !parsePilotDriverIds(rawAllowlist).has(driver.id)) {
        throw new PaymentsUnavailableError();
      }
    }
    const existing = await this.intentRepo.findByIdempotencyKey(data.idempotencyKey);
    if (existing) {
      if (existing.userId !== data.userId) {
        logger.warn(
          { userId: data.userId, intentId: existing.id },
          "[payments] idempotency key matched another user's payment intent",
        );
        throw new DuplicateIdempotencyKeyError();
      }
      if (existing.purpose !== data.purpose) throw new DuplicateIdempotencyKeyError();
      if (existing.status !== 'CREATED') return existing;
      if (!new Decimal(existing.amount).equals(data.amount)) {
        throw new DuplicateIdempotencyKeyError();
      }
    }
    // The active provider is resolved ONCE at creation and pinned on PaymentIntent.gateway
    // for the intent's entire lifetime.
    const gateway = await this.gatewayResolver.getActiveGateway();
    if (driver === undefined) {
      driver = await this.driverRepository.findByUserId(data.userId);
    }
    let walIntent: PaymentIntent;
    if (existing) {
      walIntent = existing;
    } else {
      try {
        walIntent = await this.txManager.execute(async (tx) => {
          // DB Write-Ahead Pre-Intent: persist CREATED row + WAL event BEFORE calling gateway.
          const row = await this.intentRepo.create(
            {
              userId: data.userId,
              rideId: data.rideId ?? null,
              amount: data.amount,
              methodType: data.methodType,
              paymentMethodId: data.paymentMethodId ?? null,
              idempotencyKey: data.idempotencyKey,
              status: 'CREATED',
              gateway: gateway.gatewayName,
              gatewayIntentId: null,
              purpose: data.purpose,
            },
            tx,
          );
          await this.intentRepo.appendWalEvent(
            {
              intentId: row.id,
              eventType: 'WAL_CREATED',
              fromStatus: null,
              toStatus: 'CREATED',
              path: 'checkout',
              metadata: { purpose: data.purpose, gateway: gateway.gatewayName },
            },
            tx,
          );
          return row;
        });
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') {
          const concurrent = await this.intentRepo.findByIdempotencyKey(data.idempotencyKey);
          if (
            !concurrent ||
            concurrent.userId !== data.userId ||
            concurrent.purpose !== data.purpose
          ) {
            throw new DuplicateIdempotencyKeyError();
          }
          if (concurrent.status !== 'CREATED') return concurrent;
          if (!new Decimal(concurrent.amount).equals(data.amount)) {
            throw new DuplicateIdempotencyKeyError();
          }
          walIntent = concurrent;
        } else {
          throw err;
        }
      }
    }
    if (walIntent.gatewayIntentId) {
      return this.txManager.execute(async (tx) => {
        const locked = (await this.intentRepo.lockForUpdate(walIntent.id, tx)) ?? walIntent;
        if (locked.status !== 'CREATED') return locked;
        this.validateTransition(locked.status, 'PENDING');
        const updated = await this.intentRepo.updateStatus(
          locked.id,
          'PENDING',
          locked.gatewayIntentId,
          tx,
        );
        await this.intentRepo.appendWalEvent(
          {
            intentId: locked.id,
            eventType: 'GATEWAY_ORDER_CREATED',
            fromStatus: locked.status,
            toStatus: 'PENDING',
            path: 'checkout',
            providerOrderId: locked.gatewayIntentId,
            metadata: { gateway: locked.gateway ?? gateway.gatewayName },
          },
          tx,
        );
        return updated;
      });
    }
    let gatewayRes: GatewayIntentResult;
    try {
      gatewayRes = await gateway.createIntent({
        amount: data.amount,
        currency: 'INR',
        idempotencyKey: data.idempotencyKey,
        metadata: {
          purpose: data.purpose,
          intent_id: walIntent.id,
          ...(driver ? { driver_ref: driver.id } : {}),
        },
      });
    } catch (err) {
      const errCode = String(
        (err as { code?: string; statusCode?: number }).code ??
          (err as { statusCode?: number }).statusCode ??
          'GATEWAY_ERROR',
      ).slice(0, 64);
      try {
        await this.txManager.execute(async (tx) => {
          await this.intentRepo.appendWalEvent(
            {
              intentId: walIntent.id,
              eventType: 'GATEWAY_CREATE_FAILED',
              fromStatus: walIntent.status,
              toStatus: walIntent.status,
              path: 'checkout',
              reason: errCode,
            },
            tx,
          );
        });
      } catch {
        // Preserve gateway error if WAL failure event fails to record.
      }
      if (isTransientProviderError(err)) throw new PaymentGatewayUnavailableError();
      throw err;
    }
    return this.txManager.execute(async (tx) => {
      const locked = (await this.intentRepo.lockForUpdate(walIntent.id, tx)) ?? walIntent;
      if (locked.status !== 'CREATED') return locked;
      this.validateTransition(locked.status, 'PENDING');
      const updated = await this.intentRepo.updateStatus(
        locked.id,
        'PENDING',
        gatewayRes.gatewayIntentId,
        tx,
      );
      await this.intentRepo.appendWalEvent(
        {
          intentId: locked.id,
          eventType: 'GATEWAY_ORDER_CREATED',
          fromStatus: locked.status,
          toStatus: 'PENDING',
          path: 'checkout',
          providerOrderId: gatewayRes.gatewayIntentId,
          metadata: { gateway: locked.gateway ?? gateway.gatewayName },
        },
        tx,
      );
      await this.eventPublisher.publish(
        paymentEvent(PAYMENT_EVENT_CATALOG.INTENT_CREATED, data.userId, {
          intentId: updated.id,
          amount: data.amount.toNumber(),
          gatewayIntentId: gatewayRes.gatewayIntentId,
        }),
        tx,
      );
      return updated;
    });
  }
  async findById(intentId: string): Promise<PaymentIntent | null> {
    return this.intentRepo.findById(intentId);
  }
  async findByGatewayReference(
    reference: string,
    tx?: TransactionClient,
  ): Promise<PaymentIntent | null> {
    // Decision R1 (2026-10-21): only the intent that owns the provider's order
    // id. The former fallback to our own intent id let a payload carrying an
    // intent UUID as its order claim that intent.
    return this.intentRepo.findByGatewayIntentId(reference, tx);
  }
  /// Reconciliation and staff confirm: provider truth for the intent's own
  /// order (TD-2) through the gate. Every further capture on the order goes
  /// through the gate as well, and so to review (A7).
  async confirmIntent(intentId: string, path: GatePath = 'RECONCILIATION'): Promise<PaymentIntent> {
    const intent = await this.intentRepo.findById(intentId);
    if (!intent) throw new PaymentNotFoundError(intentId);
    if (intent.status === 'SUCCEEDED') return intent;
    if (!intent.gatewayIntentId?.trim()) {
      throw new PaymentOrderMismatchError('Payment intent has no provider order reference');
    }
    // Resolved by the intent's OWN stored provider — never by current
    // routing, which may have changed since this intent was created.
    const gateway = await this.gatewayResolver.forProviderName(
      requireStoredGateway(intent.gateway),
    );
    const records = await this.fetchOrderPayments(gateway, intent.gatewayIntentId, {
      throwOnTransient: true,
    });
    if (records.length === 0) return intent;
    return this.txManager.execute(async (tx) => {
      let updated: PaymentIntent = intent;
      for (const provider of records) {
        updated = await this.applyConfirmation(intentId, provider, path, tx);
      }
      return updated;
    });
  }
  /// Contract: a timeout, 5xx or 429 is an unknown outcome, never a failure
  /// (INV-8); background sweeps leave the row unchanged, whereas interactive
  /// confirmation surfaces 503 `PaymentGatewayUnavailableError`.
  private async fetchOrderPayments(
    gateway: PaymentGatewayProvider,
    orderId: string,
    options: { throwOnTransient?: boolean } = {},
  ): Promise<GatePayment[]> {
    try {
      const { payment, additionalCaptures } = await gateway.fetchOrderPayments(orderId);
      if (!payment) return [];
      return [payment, ...additionalCaptures].map((p) => ({ kind: 'payment', payment: p }));
    } catch (err) {
      if (!isTransientProviderError(err)) throw err;
      logger.warn(
        { orderId, statusCode: (err as { statusCode?: number }).statusCode },
        '[payments] provider lookup failed; outcome unknown',
      );
      if (options.throwOnTransient) {
        throw new PaymentGatewayUnavailableError();
      }
      return [];
    }
  }
  /// The validation gate (T024): one decision per provider record, under the
  /// intent lock, from spec.md's rules. Only APPLY moves money.
  async applyConfirmation(
    intentId: string,
    provider: GateProvider,
    path: GatePath,
    tx: TransactionClient,
    verify?: GateInput['verify'],
  ): Promise<PaymentIntent> {
    const locked = await this.intentRepo.lockForUpdate(intentId, tx);
    if (!locked) throw new PaymentNotFoundError(intentId);
    if (provider.kind === 'unknown') return locked;
    const payment = provider.payment;
    // Decision R1: a payment is judged only against the intent that owns its
    // order. Another order's payment never changes this intent; it goes to its
    // owner, or to review as UNKNOWN_ORDER when no intent of ours owns it.
    if (payment.orderId !== (locked.gatewayIntentId ?? '')) {
      logger.warn(
        { intentId, providerPaymentId: payment.id, path },
        '[payments] payment for another order routed to its owning intent',
      );
      const owner = await this.intentRepo.findByGatewayIntentId(payment.orderId, tx);
      if (owner) await this.applyConfirmation(owner.id, provider, path, tx);
      else await this.reviewUnknownOrder(requireStoredGateway(locked.gateway), provider, path, tx);
      return locked;
    }
    const records = await this.intentRepo.findPaymentRecords(locked.gateway, payment.id, tx);
    const succeeded = await this.intentRepo.findSucceededPayment(intentId, tx);
    const decision = decidePaymentApplication({
      path,
      intent: {
        status: locked.status,
        orderId: locked.gatewayIntentId ?? '',
        amountPaise: toPaise(locked.amount),
        currency: locked.currency,
        succeededPaymentId: succeeded?.gatewayTxnId ?? null,
      },
      provider,
      paymentAppliedElsewhere: records.some(
        (r) => r.status === 'SUCCEEDED' && r.intentId !== intentId,
      ),
      paymentHeldOnIntent: records.some(
        (r) => r.status === 'CAPTURED_REVIEW' && r.intentId === intentId,
      ),
      ...(payment.status === 'refunded'
        ? { refundRecorded: await this.intentRepo.hasRefundFor(payment.id, tx) }
        : {}),
      ...(verify ? { verify } : {}),
    });
    this.auditGate(intentId, payment.id, decision, path);
    if (decision.outcome === 'REVIEW') {
      await this.holdForReview(
        locked,
        requireStoredGateway(locked.gateway),
        provider,
        decision,
        records,
        path,
        tx,
      );
      return (await this.intentRepo.findById(intentId, tx)) ?? locked;
    }
    if (decision.outcome !== 'APPLY' && decision.outcome !== 'MARK_FAILED') return locked;
    const nextStatus = decision.intentStatusAfter as string;
    if (decision.alert) {
      logger.warn(
        { alert: 'finance', intentId, providerPaymentId: payment.id },
        '[payments] capture applied to an EXPIRED intent',
      );
    }
    const gatewayTxnId = payment.id;
    this.validateTransition(locked.status, nextStatus);
    const intent = locked;
    const updated = await this.intentRepo.updateStatus(
      intentId,
      nextStatus,
      intent.gatewayIntentId,
      tx,
    );
    await this.intentRepo.appendWalEvent(
      {
        intentId,
        eventType: 'STATUS_TRANSITION',
        fromStatus: intent.status,
        toStatus: nextStatus,
        path,
        providerOrderId: intent.gatewayIntentId,
        providerPaymentId: gatewayTxnId,
        metadata: { rule: decision.rule },
      },
      tx,
    );
    const gatewayFee =
      typeof payment.feePaise === 'number' && payment.feePaise > 0
        ? new Decimal(payment.feePaise).div(100)
        : new Decimal(0);
    const gatewayTax =
      typeof payment.taxPaise === 'number' && payment.taxPaise > 0
        ? new Decimal(payment.taxPaise).div(100)
        : new Decimal(0);

    await this.intentRepo.recordTransaction(
      {
        intentId,
        userId: intent.userId,
        rideId: intent.rideId,
        txnType: 'PAYMENT',
        amount: intent.amount,
        status: nextStatus,
        gateway: intent.gateway,
        // Always the provider payment id (`pay_…`), never the order id (F-01).
        gatewayTxnId,
        gatewayFee,
        gatewayTax,
        ...(payment.errorCode ? { errorCode: payment.errorCode } : {}),
        ...(payment.errorDescription ? { errorMessage: payment.errorDescription } : {}),
      },
      tx,
    );
    if (nextStatus === 'SUCCEEDED') {
      await this.settleIntentPurposeInTx(intent, LEDGER_ACCOUNTS.GATEWAY_CLEARING, tx);
    } else {
      this.paymentMetrics.failure({ intentId });
      await this.eventPublisher.publish(
        paymentEvent(PAYMENT_EVENT_CATALOG.PAYMENT_FAILED, intent.userId, {
          intentId,
          amount: intent.amount.toNumber(),
        }),
        tx,
      );
    }
    return updated;
  }

  /// Credits the intent's target balance/revenue and emits completion events
  /// against `debitAccount` (`GATEWAY_CLEARING` on normal capture, or
  /// `PAYMENT_SUSPENSE` when Finance resolves a held review case as CREDIT).
  async settleIntentPurposeInTx(
    intent: PaymentIntent,
    debitAccount: 'GATEWAY_CLEARING' | 'PAYMENT_SUSPENSE',
    tx: TransactionClient,
  ): Promise<void> {
    const intentId = intent.id;
    this.paymentMetrics.success({ intentId });
    const purpose = intent.purpose;
    if (purpose === 'DRIVER_COMMISSION_RECHARGE') {
      const driver = await this.driverRepository.findByUserId(intent.userId, tx);
      if (!driver) {
        throw new Error(
          `Cannot credit Commission Wallet: no driver profile for user ${intent.userId}`,
        );
      }
      await this.ledgerService.postTransactionGroup(
        [
          {
            account: debitAccount,
            direction: 'DEBIT',
            amount: intent.amount,
            referenceType: 'PAYMENT_INTENT',
            referenceId: intentId,
            description: `Commission wallet recharge ${intentId} settled`,
          },
          {
            account: 'DRIVER_COMMISSION_WALLET',
            accountRefId: driver.id,
            direction: 'CREDIT',
            amount: intent.amount,
            referenceType: 'PAYMENT_INTENT',
            referenceId: intentId,
            description: `Commission wallet recharge ${intentId} credited`,
          },
        ],
        tx,
      );
      await this.commissionWalletService.creditInTx(driver.id, intent.amount, tx, {
        referenceType: 'PAYMENT_INTENT',
        referenceId: intentId,
        description: `Commission wallet funded by payment intent ${intentId}`,
      });
    } else if (purpose === 'DRIVER_SUBSCRIPTION_PAYMENT') {
      await this.ledgerService.postTransactionGroup(
        [
          {
            account: debitAccount,
            direction: 'DEBIT',
            amount: intent.amount,
            referenceType: 'PAYMENT_INTENT',
            referenceId: intentId,
            description: `Subscription payment ${intentId} settled`,
          },
          {
            account: 'SUBSCRIPTION_REVENUE',
            direction: 'CREDIT',
            amount: intent.amount,
            referenceType: 'PAYMENT_INTENT',
            referenceId: intentId,
            description: `Subscription payment ${intentId} recognised`,
          },
        ],
        tx,
      );
      await this.eventPublisher.publish(
        paymentEvent(PAYMENT_EVENT_CATALOG.DRIVER_SUBSCRIPTION_PAYMENT_COMPLETED, intent.userId, {
          paymentIntentId: intentId,
          driverUserId: intent.userId,
          amount: intent.amount.toNumber(),
        }),
        tx,
      );
    } else {
      await this.ledgerService.postTransactionGroup(
        [
          {
            account: debitAccount,
            direction: 'DEBIT',
            amount: intent.amount,
            referenceType: 'PAYMENT_INTENT',
            referenceId: intentId,
            description: `Payment intent ${intentId} settled`,
          },
          {
            account: 'CUSTOMER_WALLET',
            accountRefId: intent.userId,
            direction: 'CREDIT',
            amount: intent.amount,
            referenceType: 'PAYMENT_INTENT',
            referenceId: intentId,
            description: `Payment intent ${intentId} credited`,
          },
        ],
        tx,
      );
      await this.walletService.creditInTx(intent.userId, intent.amount, tx, {
        referenceType: 'PAYMENT_INTENT',
        referenceId: intentId,
        description: `Wallet funded by payment intent ${intentId}`,
      });
    }
    await this.eventPublisher.publish(
      paymentEvent(PAYMENT_EVENT_CATALOG.PAYMENT_SUCCEEDED, intent.userId, {
        intentId,
        amount: intent.amount.toNumber(),
      }),
      tx,
    );
  }
  /// contracts/http-api.md `checkout` for a freshly created or replayed intent,
  /// or null when its provider has no client checkout (the mock in development).
  async checkoutFor(intent: PaymentIntent, description: string): Promise<CheckoutPayload | null> {
    if (!intent.gateway || !intent.gatewayIntentId) return null;
    const gateway = await this.gatewayResolver.forProviderName(intent.gateway);
    const keyId = gateway.checkoutKeyId();
    if (!keyId) return null;
    // From our database for the intent's owner, never from the request (UD-9 a);
    // the email is Admin's company address, never the driver's own.
    const contact = await this.driverRepository.findPhoneByUserId(intent.userId);
    const { email } = await this.gatewayResolver.driverCheckoutSettings();
    return {
      provider: gateway.gatewayName,
      keyId,
      orderId: intent.gatewayIntentId,
      amount: toPaise(intent.amount),
      currency: intent.currency,
      name: CHECKOUT_MERCHANT_NAME,
      description,
      ...(contact ? { prefill: { contact, ...(email ? { email } : {}) } } : {}),
    };
  }
  /// The same key id every new order's `checkout` carries: the active gateway as
  /// admin settings (then env) configure it. The secret stays in the adapter.
  async checkoutConfig(): Promise<CheckoutConfigView> {
    let gateway: PaymentGatewayProvider;
    try {
      gateway = await this.gatewayResolver.getActiveGateway();
    } catch (err) {
      if (err instanceof PaymentGatewayNotConfiguredError) {
        return { checkout: null, checkoutError: { code: 'PAYMENT_GATEWAY_NOT_CONFIGURED' } };
      }
      if (err instanceof PaymentGatewayDisabledError) {
        return { checkout: null, checkoutError: { code: 'PAYMENT_GATEWAY_DISABLED' } };
      }
      throw err;
    }
    const keyId = gateway.checkoutKeyId();
    if (keyId === null) return { checkout: null, checkoutError: null };
    if (gateway.gatewayName === 'razorpay' && !RAZORPAY_KEY_ID.test(keyId)) {
      return { checkout: null, checkoutError: { code: 'PAYMENT_GATEWAY_NOT_CONFIGURED' } };
    }
    const { email, methods } = await this.gatewayResolver.driverCheckoutSettings();
    // Razorpay refuses every payment without an email: say so before the
    // driver picks a method, instead of letting each payment fail.
    if (gateway.gatewayName === 'razorpay' && !email) {
      return { checkout: null, checkoutError: { code: 'PAYMENT_EMAIL_NOT_SET' } };
    }
    return { checkout: { provider: gateway.gatewayName, keyId, methods }, checkoutError: null };
  }
  /// `GET /payments/intents/:intentId`: our database only, never the provider.
  async statusView(intent: PaymentIntent): Promise<IntentStatusView> {
    let status: IntentStatusView['status'];
    switch (intent.status) {
      case 'SUCCEEDED':
      case 'REFUND_PENDING':
        status = 'SUCCEEDED';
        break;
      case 'FAILED':
        status = 'FAILED';
        break;
      case 'EXPIRED':
        status = 'EXPIRED';
        break;
      case 'MANUAL_REVIEW':
        status = 'IN_REVIEW';
        break;
      case 'REFUNDED':
        status = 'REFUNDED';
        break;
      case 'CANCELLED':
        status = (await this.intentRepo.hasRefundResolvedReviewCase(intent.id))
          ? 'REFUNDED'
          : 'EXPIRED';
        break;
      default:
        status = 'PENDING'; // PENDING, PROCESSING, CREATED
    }
    let effect: IntentStatusView['effect'] = null;
    if (status === 'SUCCEEDED' && intent.purpose === 'DRIVER_COMMISSION_RECHARGE') {
      const balance = await this.intentRepo.findCommissionWalletBalance(intent.userId);
      if (balance) effect = { walletBalance: balance.toNumber() };
    } else if (status === 'SUCCEEDED' && intent.purpose === 'DRIVER_SUBSCRIPTION_PAYMENT') {
      // Activation commits later, in the outbox consumer: null until then.
      const sub = await this.intentRepo.findSubscriptionFundedBy(intent.id);
      if (sub && sub.status !== 'PENDING_PAYMENT') {
        effect = {
          subscriptionId: sub.id,
          subscriptionStatus: sub.status,
          startDate: sub.startDate,
          expiryDate: sub.expiryDate,
        };
      }
    }
    return {
      intentId: intent.id,
      purpose: intent.purpose,
      status,
      amount: intent.amount.toNumber(),
      currency: intent.currency,
      createdAt: intent.createdAt,
      effect,
      supportReference: `PAY-${intent.id.replace(/-/g, '').slice(-8).toUpperCase()}`,
    };
  }
  /// `POST /payments/intents/:intentId/verify` (contract steps 2–5, TD-4). The
  /// caller's ownership is checked by the controller. A valid signature only
  /// proves the callback came from checkout for OUR order; money moves only if
  /// the provider's own record of the payment passes the gate.
  async verifyCheckout(intent: PaymentIntent, callback: CheckoutCallback): Promise<PaymentIntent> {
    const storedOrderId = intent.gatewayIntentId ?? '';
    if (callback.razorpayOrderId !== storedOrderId) {
      this.securityEvent('order_mismatch', intent.id);
      throw new PaymentOrderMismatchError();
    }
    const gateway = await this.gatewayResolver.forProviderName(
      requireStoredGateway(intent.gateway),
    );
    if (
      !gateway.verifyCheckoutSignature(
        storedOrderId,
        callback.razorpayPaymentId,
        callback.razorpaySignature,
      )
    ) {
      this.securityEvent('signature_invalid', intent.id);
      throw new PaymentSignatureInvalidError();
    }
    // Outside any transaction (constitution §4.2).
    let payment;
    try {
      payment = await gateway.fetchPayment(callback.razorpayPaymentId);
    } catch (err) {
      if (isTransientProviderError(err)) throw new PaymentGatewayUnavailableError();
      // A payment the provider does not know cannot be this order's (spec
      // failure table): same answer as a mismatch, nothing changes.
      this.securityEvent('payment_not_found', intent.id);
      throw new PaymentOrderMismatchError();
    }
    // Decision R1: another order's payment is rejected here, before the gate.
    if (payment.orderId !== storedOrderId) {
      this.securityEvent('order_mismatch', intent.id);
      throw new PaymentOrderMismatchError();
    }
    return this.txManager.execute((tx) =>
      this.applyConfirmation(intent.id, { kind: 'payment', payment }, 'VERIFY', tx, {
        callerOwnsIntent: true,
        signatureValid: true,
        callbackOrderId: callback.razorpayOrderId,
      }),
    );
  }
  private securityEvent(reason: string, intentId: string): void {
    this.paymentMetrics.verifyRejected({ reason });
    logger.warn({ security: true, intentId, reason }, '[payments] checkout verify rejected');
  }
  /// A9: a provider payment for an order no intent of ours has.
  async reviewUnknownOrder(
    gateway: string,
    provider: GatePayment,
    path: GatePath,
    tx: TransactionClient,
  ): Promise<void> {
    const decision = decidePaymentApplication({
      path,
      intent: null,
      provider,
      paymentAppliedElsewhere: false,
    });
    this.auditGate(null, provider.payment.id, decision, path);
    if (decision.outcome === 'REVIEW') {
      await this.holdForReview(null, gateway, provider, decision, [], path, tx);
    }
  }
  /// spec.md "Review": a durable case, MANUAL_REVIEW unless the intent is
  /// already SUCCEEDED, an alert, and no wallet, subscription or ledger
  /// effect. The ledger holding entry waits for UD-2, so none is posted.
  private async holdForReview(
    intent: PaymentIntent | null,
    gateway: string,
    provider: GatePayment,
    decision: GateDecision,
    records: { id: string; intentId: string; status: string }[],
    path: GatePath,
    tx: TransactionClient,
  ): Promise<void> {
    const payment = provider.payment;
    const kind = decision.reviewKind!;
    const observed = new Decimal(payment.amountPaise).div(100);
    // An existing record of this payment is linked, never duplicated: the
    // other intent's SUCCEEDED row (A6), or an earlier hold (redelivery).
    let paymentTransactionId =
      records.find((r) => r.status === 'SUCCEEDED')?.id ?? records[0]?.id ?? null;
    let createdHoldRow = false;
    if (intent && !paymentTransactionId && HOLD_ROW_KINDS.has(kind)) {
      const gatewayFee =
        typeof payment.feePaise === 'number' && payment.feePaise > 0
          ? new Decimal(payment.feePaise).div(100)
          : new Decimal(0);
      const gatewayTax =
        typeof payment.taxPaise === 'number' && payment.taxPaise > 0
          ? new Decimal(payment.taxPaise).div(100)
          : new Decimal(0);

      const held = await this.intentRepo.recordTransaction(
        {
          intentId: intent.id,
          userId: intent.userId,
          rideId: intent.rideId,
          txnType: 'PAYMENT',
          amount: observed,
          currency: payment.currency,
          status: 'CAPTURED_REVIEW',
          gateway,
          gatewayTxnId: payment.id,
          gatewayFee,
          gatewayTax,
        },
        tx,
      );
      paymentTransactionId = held.id;
      createdHoldRow = true;
    }
    if (intent && decision.intentStatusAfter && intent.status !== decision.intentStatusAfter) {
      this.validateTransition(intent.status, decision.intentStatusAfter);
      await this.intentRepo.updateStatus(intent.id, decision.intentStatusAfter, null, tx);
      await this.intentRepo.appendWalEvent(
        {
          intentId: intent.id,
          eventType: 'STATUS_TRANSITION',
          fromStatus: intent.status,
          toStatus: decision.intentStatusAfter,
          path,
          providerOrderId: payment.orderId || intent.gatewayIntentId,
          providerPaymentId: payment.id,
          reason: kind,
          metadata: { rule: decision.rule },
        },
        tx,
      );
    }
    const postsSuspense =
      ((HOLD_ROW_KINDS.has(kind) && createdHoldRow) || kind === 'UNKNOWN_ORDER') && observed.gt(0);
    const opened = await this.paymentReviewCaseRepo.openIfAbsent(
      {
        kind,
        intentId: intent?.id ?? null,
        paymentTransactionId,
        gateway,
        providerPaymentId: payment.id,
        providerOrderId: payment.orderId || null,
        expectedAmount: intent?.amount ?? null,
        observedAmount: observed,
        expectedCurrency: intent?.currency ?? null,
        observedCurrency: payment.currency,
        evidence: {
          id: payment.id,
          order_id: payment.orderId,
          amount: payment.amountPaise,
          currency: payment.currency,
          status: payment.status,
          ...(provider.orderAmountPaidPaise !== undefined
            ? { order_amount_paid: provider.orderAmountPaidPaise }
            : {}),
          rule: decision.rule,
          path,
          ledger: postsSuspense ? 'POSTED_PAYMENT_SUSPENSE' : 'NONE_REQUIRED',
        },
      },
      tx,
    );
    if (opened && postsSuspense) {
      const reviewCase = await this.paymentReviewCaseRepo.findByKindAndPayment(
        kind,
        payment.id,
        tx,
      );
      await this.ledgerService.postTransactionGroup(
        [
          {
            account: LEDGER_ACCOUNTS.GATEWAY_CLEARING,
            direction: 'DEBIT',
            amount: observed,
            currency: payment.currency,
            referenceType: 'PAYMENT_REVIEW_CASE',
            referenceId: reviewCase?.id ?? intent?.id ?? null,
            description: `Gateway capture held pending review (${kind})`,
          },
          {
            account: LEDGER_ACCOUNTS.PAYMENT_SUSPENSE,
            direction: 'CREDIT',
            amount: observed,
            currency: payment.currency,
            referenceType: 'PAYMENT_REVIEW_CASE',
            referenceId: reviewCase?.id ?? intent?.id ?? null,
            description: `Suspense liability for held capture (${kind})`,
          },
        ],
        tx,
      );
    }
    if (opened) {
      this.paymentMetrics.amountMismatch({ kind });
      logger.warn(
        { alert: 'finance', kind, intentId: intent?.id ?? null, providerPaymentId: payment.id },
        '[payments] captured payment held for review',
      );
    }
  }

  /// Checks whether a stale unpaid intent (> 5 days) is confirmed by the
  /// gateway to hold neither a captured nor an authorized payment. Transient
  /// gateway failures fail closed (`false`) so live checkouts are never expired.
  async shouldExpireStaleIntent(
    intent: Pick<PaymentIntent, 'id' | 'gateway' | 'gatewayIntentId' | 'status'>,
  ): Promise<boolean> {
    if (!['CREATED', 'PENDING', 'PROCESSING', 'FAILED'].includes(intent.status)) {
      return false;
    }
    if (!intent.gatewayIntentId) {
      return intent.status === 'CREATED';
    }
    try {
      const gateway = await this.gatewayResolver.forProviderName(
        requireStoredGateway(intent.gateway),
      );
      const { kind, payment } = await gateway.fetchOrderPayments(intent.gatewayIntentId);
      return kind !== 'captured' && payment?.status !== 'authorized';
    } catch (err) {
      logger.warn(
        { err, intentId: intent.id, gateway: intent.gateway },
        '[payments] stale intent expiry check failed closed',
      );
      return false;
    }
  }

  /// Transitions an abandoned unpaid intent to EXPIRED under row lock while
  /// recording the append-only WAL transition.
  async expireStaleIntent(
    intentId: string,
    path: GatePath,
    reason: string,
  ): Promise<PaymentIntent> {
    return this.txManager.execute(async (tx) => {
      const locked = await this.intentRepo.lockForUpdate(intentId, tx);
      if (!locked) throw new PaymentNotFoundError(intentId);
      if (!['CREATED', 'PENDING', 'PROCESSING', 'FAILED'].includes(locked.status)) {
        return locked;
      }
      const existingPaid = await this.intentRepo.findSucceededPayment(locked.id, tx);
      if (existingPaid) return locked;
      this.validateTransition(locked.status, 'EXPIRED');
      const updated = await this.intentRepo.updateStatus(locked.id, 'EXPIRED', null, tx);
      await this.intentRepo.appendWalEvent(
        {
          intentId: locked.id,
          eventType: 'STATUS_TRANSITION',
          fromStatus: locked.status,
          toStatus: 'EXPIRED',
          path,
          providerOrderId: locked.gatewayIntentId,
          reason,
        },
        tx,
      );
      return updated;
    });
  }
  /// FR-035: one line per gate run with a provider record. Ids, rule and
  /// outcome only; no payload, VPA, card, email or contact data.
  private auditGate(
    intentId: string | null,
    providerPaymentId: string,
    decision: GateDecision,
    path: GatePath,
  ): void {
    logger.info(
      {
        audit: 'payment_gate',
        intentId,
        providerPaymentId,
        rule: decision.rule,
        outcome: decision.outcome,
        path,
      },
      '[payments] gate decision',
    );
  }
}
