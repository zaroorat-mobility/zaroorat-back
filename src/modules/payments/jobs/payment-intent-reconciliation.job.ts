import { DatabaseService } from '@core/database';
import { RedisService } from '@core/cache/RedisService.js';
import { logger } from '@shared/logger/index.js';
import { IntentRepository } from '../repositories/intent.repository.js';
import { IntentService } from '../services/intent/intent.service.js';
import { PaymentMetrics } from '../metrics/payment.metrics.js';
import { finishReconciliationRun, startReconciliationRun } from './reconciliation-run.helper.js';

export interface PaymentIntentReconciliationReport {
  scanned: number;
  transitioned: number;
  expired: number;
  stillPending: number;
  failed: number;
}

const STALE_AFTER_MS = 15 * 60 * 1000;
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 100;

/// spec section 14 + D-3 intent recovery. Fair-rotated via
/// `last_reconciled_at NULLS FIRST, created_at ASC`, rechecks stale CREATED/
/// PENDING/PROCESSING intents as well as FAILED intents (to catch late Razorpay
/// captures within 5 days), and expires genuinely abandoned > 5-day intents
/// once the provider confirms no captured or authorized payment exists.
export class PaymentIntentReconciliationJob {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly intentService: IntentService,
    private readonly paymentMetrics: PaymentMetrics,
    private readonly intentRepo?: IntentRepository,
  ) {}

  async run(now: Date = new Date()): Promise<PaymentIntentReconciliationReport> {
    const lockToken = await this.redis.lock.acquire('job:payment_intent_reconciliation', 60_000);
    if (!lockToken) {
      logger.info('Payment intent reconciliation job lock held by another process');
      return { scanned: 0, transitioned: 0, expired: 0, stillPending: 0, failed: 0 };
    }
    const runId = await startReconciliationRun(this.db, 'intent_reconciliation', now);
    let scanned = 0;
    let transitioned = 0;
    let expired = 0;
    let stillPending = 0;
    let failed = 0;
    try {
      const staleBefore = new Date(now.getTime() - STALE_AFTER_MS);
      const fiveDaysAgo = new Date(now.getTime() - FIVE_DAYS_MS);
      const staleIntents = await this.db.client.$queryRaw<
        Array<{
          id: string;
          gateway: string | null;
          status: string;
          gatewayIntentId: string | null;
          createdAt: Date;
        }>
      >`
        SELECT
          "id",
          "gateway",
          "status",
          "gateway_intent_id" AS "gatewayIntentId",
          "created_at" AS "createdAt"
        FROM "payment_intents"
        WHERE (
          ("status" IN ('CREATED', 'PENDING', 'PROCESSING') AND "updated_at" < ${staleBefore})
          OR "status" = 'FAILED'
        )
        ORDER BY "last_reconciled_at" ASC NULLS FIRST, "created_at" ASC
        LIMIT ${BATCH_SIZE}
      `;

      for (const intent of staleIntents) {
        scanned++;
        try {
          const before = intent.status;
          let updatedStatus = before;

          if (intent.gatewayIntentId || (intent.gateway === 'mock' && before !== 'CREATED')) {
            const updated = await this.intentService.confirmIntent(intent.id, 'RECONCILIATION');
            updatedStatus = updated.status;
          }

          if (updatedStatus === before && intent.createdAt <= fiveDaysAgo) {
            const canExpire = await this.intentService.shouldExpireStaleIntent({
              id: intent.id,
              gateway: intent.gateway,
              gatewayIntentId: intent.gatewayIntentId,
              status: updatedStatus,
            });
            if (canExpire) {
              const reason = intent.gatewayIntentId ? 'FIVE_DAY_EXPIRY' : 'STALE_WAL_CREATED';
              const expiredRow = await this.intentService.expireStaleIntent(
                intent.id,
                'RECONCILIATION',
                reason,
              );
              updatedStatus = expiredRow.status;
              if (updatedStatus === 'EXPIRED') expired++;
            }
          }

          await this.markLastReconciled(intent.id, now);

          if (updatedStatus !== before) {
            transitioned++;
            logger.info(
              { intentId: intent.id, gateway: intent.gateway, from: before, to: updatedStatus },
              '[payments] reconciliation transitioned a stale intent',
            );
          } else {
            stillPending++;
          }
        } catch (err) {
          failed++;
          await this.markLastReconciled(intent.id, now).catch(() => undefined);
          this.paymentMetrics.reconciliationMismatch({ walletId: intent.id, difference: 0 });
          logger.warn(
            { err, intentId: intent.id, gateway: intent.gateway },
            '[payments] reconciliation could not resolve a stale intent — left as-is for the next run',
          );
        }
      }

      const report = { scanned, transitioned, expired, stillPending, failed };
      await finishReconciliationRun(this.db, runId, { status: 'SUCCEEDED', counts: report });
      return report;
    } catch (err) {
      await finishReconciliationRun(this.db, runId, {
        status: 'FAILED',
        counts: { scanned, transitioned, expired, stillPending, failed },
        error: err,
      });
      throw err;
    } finally {
      await this.redis.lock.release('job:payment_intent_reconciliation', lockToken);
    }
  }

  private async markLastReconciled(intentId: string, at: Date): Promise<void> {
    if (this.intentRepo) {
      await this.intentRepo.markReconciled(intentId, at);
    } else {
      await this.db.client.paymentIntent.update({
        where: { id: intentId },
        data: { lastReconciledAt: at },
      });
    }
  }
}
