import { DatabaseService, TransactionManager } from '@core/database';
import { RedisService } from '@core/cache/RedisService.js';
import { logger } from '@shared/logger/index.js';
import { IntentRepository } from '../repositories/intent.repository.js';
import { PaymentReviewCaseRepository } from '../repositories/payment-review-case.repository.js';
import { IntentService } from '../services/intent/intent.service.js';
import { PaymentGatewayResolverService } from '../services/gateway/payment-gateway-resolver.service.js';
import type {
  PaymentGatewayProvider,
  ProviderPayment,
} from '../services/gateway/gateway.provider.js';
import { PaymentMetrics } from '../metrics/payment.metrics.js';
import { Decimal } from '../types/index.js';
import {
  findLastSucceededSweepWindowEnd,
  finishReconciliationRun,
  startReconciliationRun,
} from './reconciliation-run.helper.js';

export interface ProviderSweepReport {
  scanned: number;
  applied: number;
  skipped: number;
  reviewed: number;
  externalRefunds: number;
  errors: number;
}

const JOB_KEY = 'provider_sweep';
const OVERLAP_MS = 30 * 60 * 1000;
const DEFAULT_LOOKBACK_MS = 2 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/// Scheduled catch-up sweep (TD-16): polls `listPayments` over an overlapping
/// window anchored on the previous succeeded `payment_reconciliation_runs` row
/// so missed/dropped webhooks are still settled or opened for Finance review.
export class ProviderSweepJob {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly intentService: IntentService,
    private readonly intentRepo: IntentRepository,
    private readonly paymentReviewCaseRepo: PaymentReviewCaseRepository,
    private readonly gatewayResolver: PaymentGatewayResolverService,
    private readonly txManager: TransactionManager,
    private readonly paymentMetrics: PaymentMetrics,
  ) {}

  async run(now: Date = new Date()): Promise<ProviderSweepReport> {
    const lockToken = await this.redis.lock.acquire('job:payment_provider_sweep', 60_000);
    if (!lockToken) {
      logger.info('Payment provider sweep job lock held by another process');
      return { scanned: 0, applied: 0, skipped: 0, reviewed: 0, externalRefunds: 0, errors: 0 };
    }

    const lastEnd = await findLastSucceededSweepWindowEnd(this.db, JOB_KEY);
    const windowEnd = now;
    const windowStart = lastEnd
      ? new Date(lastEnd.getTime() - OVERLAP_MS)
      : new Date(now.getTime() - DEFAULT_LOOKBACK_MS);

    const runId = await startReconciliationRun(this.db, JOB_KEY, now, { windowStart, windowEnd });
    const report: ProviderSweepReport = {
      scanned: 0,
      applied: 0,
      skipped: 0,
      reviewed: 0,
      externalRefunds: 0,
      errors: 0,
    };

    try {
      const providers = await this.resolveSweepProviders();
      for (const gateway of providers) {
        await this.sweepProvider(gateway, windowStart, windowEnd, report);
      }
      await finishReconciliationRun(this.db, runId, {
        status: 'SUCCEEDED',
        counts: { ...report },
      });
      return report;
    } catch (err) {
      await finishReconciliationRun(this.db, runId, {
        status: 'FAILED',
        counts: { ...report },
        error: err,
      });
      throw err;
    } finally {
      await this.redis.lock.release('job:payment_provider_sweep', lockToken);
    }
  }

  private async resolveSweepProviders(): Promise<PaymentGatewayProvider[]> {
    const active = await this.gatewayResolver.getActiveGateway();
    const list: PaymentGatewayProvider[] = [active];
    if (active.gatewayName !== 'razorpay') {
      try {
        const rzp = await this.gatewayResolver.forProviderName('razorpay');
        list.push(rzp);
      } catch {
        // Razorpay disabled or not configured in this environment.
      }
    }
    return list;
  }

  private async sweepProvider(
    gateway: PaymentGatewayProvider,
    from: Date,
    to: Date,
    report: ProviderSweepReport,
  ): Promise<void> {
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await gateway.listPayments(from, to, page * PAGE_SIZE);
      if (batch.length === 0) break;

      for (const payment of batch) {
        if (seen.has(payment.id)) continue;
        seen.add(payment.id);
        report.scanned++;
        try {
          await this.processPayment(gateway.gatewayName, payment, report);
        } catch (err) {
          report.errors++;
          logger.warn(
            { err, gateway: gateway.gatewayName, paymentId: payment.id },
            '[payments] provider sweep failed for payment',
          );
        }
      }

      if (batch.length < PAGE_SIZE) break;
    }
  }

  private async processPayment(
    gatewayName: string,
    payment: ProviderPayment,
    report: ProviderSweepReport,
  ): Promise<void> {
    if (payment.status !== 'captured' && payment.status !== 'refunded') {
      report.skipped++;
      return;
    }

    await this.txManager.execute(async (tx) => {
      if (payment.status === 'refunded') {
        if (await this.intentRepo.hasRefundFor(payment.id, tx)) {
          report.skipped++;
          return;
        }
        const txn = await this.intentRepo.findLatestTransactionByGatewayTxnId(
          gatewayName,
          payment.id,
          tx,
        );
        if (txn) {
          const opened = await this.paymentReviewCaseRepo.openIfAbsent(
            {
              kind: 'EXTERNAL_REFUND',
              intentId: txn.intentId,
              paymentTransactionId: txn.id,
              gateway: gatewayName,
              providerPaymentId: payment.id,
              providerOrderId: payment.orderId || null,
              expectedAmount: null,
              observedAmount: new Decimal(payment.amountPaise).div(100),
              expectedCurrency: null,
              observedCurrency: payment.currency,
              evidence: {
                payment_id: payment.id,
                order_id: payment.orderId,
                amount: payment.amountPaise,
                currency: payment.currency,
                status: payment.status,
                source: 'provider_sweep',
              },
            },
            tx,
          );
          if (opened) {
            this.paymentMetrics.amountMismatch({ kind: 'EXTERNAL_REFUND' });
            report.externalRefunds++;
          } else {
            report.skipped++;
          }
          return;
        }
        report.skipped++;
        return;
      }

      const existingRecords = await this.intentRepo.findPaymentRecords(gatewayName, payment.id, tx);
      if (existingRecords.some((r) => r.status === 'SUCCEEDED' || r.status === 'CAPTURED_REVIEW')) {
        report.skipped++;
        return;
      }

      const intent = payment.orderId
        ? await this.intentRepo.findByGatewayIntentId(payment.orderId, tx)
        : null;
      const provider = { kind: 'payment' as const, payment };
      if (intent) {
        const after = await this.intentService.applyConfirmation(intent.id, provider, 'SWEEP', tx);
        if (after.status === 'SUCCEEDED') {
          report.applied++;
        } else if (after.status === 'MANUAL_REVIEW') {
          report.reviewed++;
        } else {
          report.skipped++;
        }
      } else {
        await this.intentService.reviewUnknownOrder(gatewayName, provider, 'SWEEP', tx);
        report.reviewed++;
      }
    });
  }
}
