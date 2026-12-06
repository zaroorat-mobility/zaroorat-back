import { Prisma } from '../../../../generated/prisma';
import { Decimal } from '../../types/index.js';
import { TransactionManager } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { logger } from '@shared/logger/index.js';
import { WebhookRepository } from '../../repositories/webhook.repository.js';
import { IntentRepository } from '../../repositories/intent.repository.js';
import { RefundRepository } from '../../repositories/refund.repository.js';
import { PaymentReviewCaseRepository } from '../../repositories/payment-review-case.repository.js';
import { IntentService } from '../intent/intent.service.js';
import { RefundService } from '../refund/refund.service.js';
import { PaymentGatewayResolverService } from '../gateway/payment-gateway-resolver.service.js';
import type { PaymentGatewayName } from '@config/payment/payment.config.js';
import { verifyRazorpayWebhookSignature } from '../../../../integrations/razorpay/razorpay.client.js';
import { verifyStripeWebhookSignature } from '../../../../integrations/stripe/stripe.client.js';
import {
  parseRazorpayWebhook,
  parseStripeWebhook,
  type GatewayWebhookPayload,
  type ParsedWebhookEvent,
} from '../../utils/webhook-payload-parser.js';
import { WebhookEventIdMissingError, WebhookSignatureError } from '../../errors/payment.errors.js';
import { PaymentMetrics } from '../../metrics/payment.metrics.js';
import { paymentConfig } from '@config';

export interface WebhookProcessResult {
  processed: boolean;
  isDuplicate: boolean;
  eventId: string;
  outcome?: string | null;
}

export type { GatewayWebhookPayload };

/// Everything a provider's own webhook route hands over — the raw headers a
/// specific provider's verifier/parser needs (Razorpay's event-id header),
/// never assumed to look like any other provider's.
export interface GatewayWebhookRequest {
  gateway: PaymentGatewayName;
  rawBody: string | Buffer;
  signature: string;
  payload: GatewayWebhookPayload;
  /// Razorpay only — `X-Razorpay-Event-Id`; Razorpay puts no event id in the
  /// body at all.
  eventIdHeader?: string | undefined;
}

const SUPPORTED_GATEWAYS: readonly PaymentGatewayName[] = ['razorpay', 'stripe'];

function summarizeWebhookError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const prefix = typeof code === 'string' && code ? `${code}: ` : '';
    return `${prefix}${err.name}: ${err.message}`
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, '[redacted-email]')
      .slice(0, 240);
  }
  return 'UNKNOWN_WEBHOOK_ERROR';
}

export class WebhookService {
  constructor(
    private readonly webhookRepo: WebhookRepository,
    private readonly intentService: IntentService,
    private readonly gatewayResolver: PaymentGatewayResolverService,
    private readonly txManager: TransactionManager,
    private readonly paymentMetrics: PaymentMetrics,
    private readonly refundRepo?: RefundRepository,
    private readonly refundService?: RefundService,
    private readonly paymentReviewCaseRepo?: PaymentReviewCaseRepository,
    private readonly intentRepo?: IntentRepository,
  ) {}

  /// Verify signature (trying current and non-expired previous secret during
  /// rotation) → dedupe-first claim (`processed = true` skips immediately) →
  /// age limit (`TOO_OLD` 200 after 72h for Razorpay) → handle refund/payment
  /// event → persist failures & park retry storms in a short TX.
  async handleGatewayWebhook(request: GatewayWebhookRequest): Promise<WebhookProcessResult> {
    const { gateway } = request;
    this.paymentMetrics.webhookReceived({ gateway });

    if (!SUPPORTED_GATEWAYS.includes(gateway)) {
      this.paymentMetrics.webhookFailure({ gateway, reason: 'unsupported_gateway' });
      throw new WebhookSignatureError();
    }

    const secrets =
      typeof this.gatewayResolver.webhookSecretsFor === 'function'
        ? await this.gatewayResolver.webhookSecretsFor(gateway)
        : [await this.gatewayResolver.webhookSecretFor(gateway)];
    if (!secrets.some((secret) => this.verifySignature(request, secret))) {
      this.paymentMetrics.webhookFailure({ gateway, reason: 'invalid_signature' });
      throw new WebhookSignatureError();
    }

    const parsed = this.parsePayload(request);
    if (!parsed.eventId) {
      this.paymentMetrics.webhookFailure({ gateway, reason: 'missing_event_id' });
      throw new WebhookEventIdMissingError();
    }

    const persistInput = {
      gateway,
      eventType: parsed.eventType,
      gatewayEventId: parsed.eventId as string,
      payload: (request.payload ?? {}) as Prisma.InputJsonObject,
      signature: request.signature,
    };

    try {
      return await this.txManager.execute(async (tx) => {
        const { event, isDuplicate } = await this.webhookRepo.findOrPersist(persistInput, tx);
        if (isDuplicate) {
          this.paymentMetrics.webhookDuplicate({ gateway, eventId: event.id });
          return {
            processed: true,
            isDuplicate: true,
            eventId: event.id,
            outcome: (event as { outcome?: string | null }).outcome ?? null,
          };
        }

        if (this.isTooOld(parsed, gateway)) {
          this.paymentMetrics.webhookFailure({ gateway, reason: 'too_old' });
          logger.warn(
            { gateway, eventId: event.id, eventType: parsed.eventType },
            '[payments] ignoring webhook older than max age threshold',
          );
          await this.webhookRepo.markProcessed(event.id, tx, 'TOO_OLD');
          return { processed: true, isDuplicate: false, eventId: event.id, outcome: 'TOO_OLD' };
        }

        let outcome = 'IGNORED';
        if (parsed.chargeback) {
          outcome = await this.handleChargebackWebhook(gateway, parsed.chargeback, tx);
        } else if (parsed.refund) {
          outcome = await this.handleRefundWebhook(gateway, parsed.refund, tx);
        } else if (parsed.outcome != null) {
          const reference = parsed.intentReference;
          const intent = reference
            ? await this.intentService.findByGatewayReference(reference, tx)
            : null;
          if (!parsed.payment) {
            this.paymentMetrics.webhookFailure({ gateway, reason: 'unusable_payment' });
            logger.warn(
              { gateway, eventId: event.id, reference },
              '[payments] webhook payment fields missing or malformed; nothing applied',
            );
            outcome = 'UNUSABLE_PAYMENT';
          } else {
            const provider = {
              kind: 'payment' as const,
              payment: parsed.payment,
              ...(parsed.orderAmountPaidPaise !== undefined
                ? { orderAmountPaidPaise: parsed.orderAmountPaidPaise }
                : {}),
            };
            if (intent) {
              await this.intentService.applyConfirmation(intent.id, provider, 'WEBHOOK', tx);
              outcome = 'APPLIED';
            } else {
              await this.intentService.reviewUnknownOrder(gateway, provider, 'WEBHOOK', tx);
              outcome = 'UNKNOWN_ORDER';
            }
          }
        }

        await this.webhookRepo.markProcessed(event.id, tx, outcome);
        return { processed: true, isDuplicate: false, eventId: event.id, outcome };
      });
    } catch (err) {
      if (typeof this.webhookRepo.recordFailure === 'function') {
        try {
          await this.webhookRepo.recordFailure(
            persistInput,
            summarizeWebhookError(err),
            paymentConfig.razorpayWebhookMaxProcessingAttempts,
          );
        } catch (recordErr) {
          logger.error(
            { recordErr, gateway, gatewayEventId: parsed.eventId },
            '[payments] failed to persist webhook processing failure',
          );
        }
      }
      throw err;
    }
  }

  private async handleRefundWebhook(
    gateway: string,
    refund: NonNullable<ParsedWebhookEvent['refund']>,
    tx: TransactionClient,
  ): Promise<string> {
    const existing = await this.refundRepo?.findByGatewayOrPayment(refund.id, refund.paymentId, tx);
    if (existing) {
      await this.refundService?.applyProviderRefundStatus(existing.id, refund, tx);
      return 'REFUND_UPDATED';
    }

    const txn = await this.intentRepo?.findLatestTransactionByGatewayTxnId(
      gateway,
      refund.paymentId,
      tx,
    );
    if (this.paymentReviewCaseRepo) {
      const opened = await this.paymentReviewCaseRepo.openIfAbsent(
        {
          kind: 'EXTERNAL_REFUND',
          intentId: txn?.intentId ?? null,
          paymentTransactionId: txn?.id ?? null,
          gateway,
          providerPaymentId: refund.paymentId,
          providerOrderId: null,
          expectedAmount: null,
          observedAmount: new Decimal(refund.amountPaise).div(100),
          expectedCurrency: null,
          observedCurrency: refund.currency,
          evidence: {
            refund_id: refund.id,
            payment_id: refund.paymentId,
            amount: refund.amountPaise,
            currency: refund.currency,
            status: refund.status,
            source: 'webhook',
          },
        },
        tx,
      );
      if (opened) {
        this.paymentMetrics.amountMismatch({ kind: 'EXTERNAL_REFUND' });
      }
    }
    logger.warn(
      { alert: 'finance', gateway, refundId: refund.id, providerPaymentId: refund.paymentId },
      '[payments] external provider refund detected without local refund record',
    );
    return 'EXTERNAL_REFUND';
  }

  private async handleChargebackWebhook(
    gateway: string,
    chargeback: NonNullable<ParsedWebhookEvent['chargeback']>,
    tx: TransactionClient,
  ): Promise<string> {
    const chargebackRepo = (
      tx as unknown as {
        chargeback?: {
          findFirst: (args: unknown) => Promise<{ id: string } | null>;
          create: (args: unknown) => Promise<unknown>;
          update: (args: unknown) => Promise<unknown>;
        };
      }
    ).chargeback;
    if (!chargebackRepo) return 'IGNORED';

    const statusNorm = chargeback.status.toUpperCase();
    const isResolved = ['WON', 'LOST', 'CLOSED'].includes(statusNorm);
    const existing = await chargebackRepo.findFirst({
      where: { gatewayCaseId: chargeback.id },
      select: { id: true },
    });
    if (existing) {
      await chargebackRepo.update({
        where: { id: existing.id },
        data: {
          status: statusNorm,
          ...(chargeback.reasonCode ? { reasonCode: chargeback.reasonCode } : {}),
          ...(chargeback.evidenceDueAt ? { evidenceDueAt: chargeback.evidenceDueAt } : {}),
          ...(isResolved ? { resolvedAt: new Date() } : {}),
        },
      });
      return 'CHARGEBACK_UPDATED';
    }

    const txn = await this.intentRepo?.findLatestTransactionByGatewayTxnId(
      gateway,
      chargeback.paymentId,
      tx,
    );
    if (!txn) {
      logger.warn(
        { alert: 'finance', gateway, disputeId: chargeback.id, paymentId: chargeback.paymentId },
        '[payments] chargeback webhook received for unknown transaction',
      );
      return 'CHARGEBACK_UNMATCHED';
    }

    await chargebackRepo.create({
      data: {
        transactionId: txn.id,
        rideId: (txn as { rideId?: string | null }).rideId ?? null,
        amount: new Decimal(chargeback.amountPaise).div(100),
        reasonCode: chargeback.reasonCode,
        status: statusNorm,
        gatewayCaseId: chargeback.id,
        evidenceDueAt: chargeback.evidenceDueAt,
        ...(isResolved ? { resolvedAt: new Date() } : {}),
      },
    });
    logger.warn(
      {
        alert: 'finance',
        gateway,
        disputeId: chargeback.id,
        transactionId: txn.id,
        status: statusNorm,
      },
      '[payments] gateway chargeback case recorded',
    );
    return 'CHARGEBACK_RECORDED';
  }

  private verifySignature(request: GatewayWebhookRequest, secret: string): boolean {
    if (request.gateway === 'razorpay') {
      return verifyRazorpayWebhookSignature(request.rawBody, request.signature, secret);
    }
    if (request.gateway === 'stripe') {
      return verifyStripeWebhookSignature(
        request.rawBody,
        request.signature,
        secret,
        paymentConfig.webhookToleranceSeconds,
      );
    }
    return false;
  }

  private parsePayload(request: GatewayWebhookRequest): ParsedWebhookEvent {
    if (request.gateway === 'razorpay') {
      return parseRazorpayWebhook(request.payload, request.eventIdHeader ?? null);
    }
    return parseStripeWebhook(request.payload);
  }

  private isTooOld(parsed: ParsedWebhookEvent, gateway: string): boolean {
    if (gateway === 'stripe') {
      // Stripe's signed timestamp window is enforced in `verifyStripeWebhookSignature`.
      return false;
    }
    if (parsed.timestampSeconds == null) {
      this.paymentMetrics.webhookFailure({ gateway, reason: 'missing_timestamp' });
      return false;
    }
    const ageSeconds = Math.floor(Date.now() / 1000) - parsed.timestampSeconds;
    return ageSeconds > paymentConfig.razorpayWebhookMaxAgeSec;
  }
}
