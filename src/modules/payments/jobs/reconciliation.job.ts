import { DatabaseService } from '@core/database';
import { RedisService } from '@core/cache/RedisService.js';
import { PaymentMetrics } from '../metrics/payment.metrics.js';
import { EventPublisher } from '@core/events';
import { paymentEvent, PAYMENT_EVENT_CATALOG } from '../events/catalog.js';
import { logger } from '@shared/logger/index.js';
import { paymentConfig } from '@config';
import { Decimal } from '../types/index.js';
import type { PricingReconciliationService } from '../services/commission-wallet/pricing-reconciliation.service.js';
import { finishReconciliationRun, startReconciliationRun } from './reconciliation-run.helper.js';

export interface ReconciliationReport {
  scanned: number;
  matched: number;
  mismatched: number;
  /// Divergence in entries older than `PAYMENT_LEDGER_CUTOVER_AT`. Reported
  /// separately and never mixed into `mismatched`, so a known-bad history
  /// cannot keep the live alarm permanently red — and is never suppressed
  /// either, because BD-7 makes it uncorrectable, not invisible.
  historicalMismatched: number;
  pricingInvariantsFailed?: number;
  staleInitiatedPayouts?: number;
}

type WalletKind = 'CUSTOMER' | 'DRIVER' | 'DRIVER_COMMISSION';

const PAGE_SIZE = 100;

export class ReconciliationJob {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly paymentMetrics: PaymentMetrics,
    private readonly eventPublisher: EventPublisher,
    private readonly pricingReconciliationService?: PricingReconciliationService,
  ) {}

  async run(now: Date = new Date()): Promise<ReconciliationReport> {
    const lockToken = await this.redis.lock.acquire('job:reconciliation', 60_000);
    if (!lockToken) {
      logger.info('Reconciliation job lock held by another process');
      return { scanned: 0, matched: 0, mismatched: 0, historicalMismatched: 0 };
    }

    const runId = await startReconciliationRun(this.db, 'wallet_reconciliation', now);
    const counters: ReconciliationReport = {
      scanned: 0,
      matched: 0,
      mismatched: 0,
      historicalMismatched: 0,
    };
    const cutover = paymentConfig.ledgerCutoverAt;

    try {
      await this.scanKeyset(
        (cursor) =>
          this.db.client.customerWallet.findMany({
            ...(cursor ? { where: { id: { gt: cursor } } } : {}),
            orderBy: { id: 'asc' },
            take: PAGE_SIZE,
          }),
        async (wallet) => {
          const txSum = await this.db.client.customerWalletTransaction.aggregate({
            where: { walletId: wallet.id },
            _sum: { amount: true },
          });
          await this.recordWalletCheck(
            {
              walletType: 'CUSTOMER',
              walletId: wallet.id,
              ledgerAccount: 'CUSTOMER_WALLET',
              ledgerRefId: wallet.userId,
              stored: wallet.balance,
              computed: txSum._sum.amount ?? new Decimal(0),
              cutover,
              asOf: now,
            },
            counters,
          );
        },
      );

      await this.scanKeyset(
        (cursor) =>
          this.db.client.driverWallet.findMany({
            ...(cursor ? { where: { id: { gt: cursor } } } : {}),
            orderBy: { id: 'asc' },
            take: PAGE_SIZE,
          }),
        async (wallet) => {
          const txSum = await this.db.client.driverWalletTransaction.aggregate({
            where: { walletId: wallet.id },
            _sum: { amount: true },
          });
          await this.recordWalletCheck(
            {
              walletType: 'DRIVER',
              walletId: wallet.id,
              ledgerAccount: null,
              ledgerRefId: wallet.driverId,
              stored: wallet.balance,
              computed: txSum._sum.amount ?? new Decimal(0),
              cutover,
              asOf: now,
            },
            counters,
          );
        },
      );

      await this.scanKeyset(
        (cursor) =>
          this.db.client.driverCommissionWallet.findMany({
            ...(cursor ? { where: { id: { gt: cursor } } } : {}),
            orderBy: { id: 'asc' },
            take: PAGE_SIZE,
          }),
        async (wallet) => {
          const txSum = await this.db.client.driverCommissionWalletTransaction.aggregate({
            where: { walletId: wallet.id },
            _sum: { amount: true },
          });
          await this.recordWalletCheck(
            {
              walletType: 'DRIVER_COMMISSION',
              walletId: wallet.id,
              ledgerAccount: 'DRIVER_COMMISSION_WALLET',
              ledgerRefId: wallet.driverId,
              stored: new Decimal(wallet.balance),
              computed: txSum._sum.amount ?? new Decimal(0),
              cutover,
              asOf: now,
            },
            counters,
          );
        },
      );

      const staleThreshold = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const staleInitiatedPayouts = await this.db.client.driverPayout.count({
        where: { status: 'INITIATED', initiatedAt: { lt: staleThreshold } },
      });
      if (staleInitiatedPayouts > 0) {
        counters.staleInitiatedPayouts = staleInitiatedPayouts;
        logger.warn(
          { staleInitiatedPayouts },
          'INITIATED driver payouts awaiting bank confirmation >24h',
        );
      }

      if (this.pricingReconciliationService) {
        const pricingReport = await this.pricingReconciliationService.runDailyInvariants();
        const failedInvariants = pricingReport.invariants.filter((inv) => !inv.passed);
        counters.pricingInvariantsFailed = failedInvariants.length;
        if (failedInvariants.length > 0) {
          logger.warn(
            {
              failedInvariants: failedInvariants.map((i) => ({
                id: i.id,
                name: i.name,
                driftAmount: i.driftAmount,
                violationCount: i.violationCount,
              })),
            },
            'Pricing/ledger invariant check flagged issues during reconciliation run',
          );
        }
      }

      await finishReconciliationRun(this.db, runId, {
        status: 'SUCCEEDED',
        counts: { ...counters },
      });
      return counters;
    } catch (err) {
      await finishReconciliationRun(this.db, runId, {
        status: 'FAILED',
        counts: { ...counters },
        error: err,
      });
      throw err;
    } finally {
      await this.redis.lock.release('job:reconciliation', lockToken);
    }
  }

  private async scanKeyset<T extends { id: string }>(
    fetchPage: (cursor?: string) => Promise<T[]>,
    handleRow: (row: T) => Promise<void>,
  ): Promise<void> {
    let cursor: string | undefined;
    while (true) {
      const page = await fetchPage(cursor);
      for (const row of page) {
        await handleRow(row);
      }
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }
  }

  private async recordWalletCheck(
    input: {
      walletType: WalletKind;
      walletId: string;
      ledgerAccount: string | null;
      ledgerRefId: string;
      stored: Decimal;
      computed: Decimal;
      cutover: Date;
      asOf: Date;
    },
    counters: ReconciliationReport,
  ): Promise<void> {
    counters.scanned++;
    const diff = input.stored.sub(input.computed);
    let ledgerLive = input.computed;
    let ledgerDiff = new Decimal(0);

    if (input.ledgerAccount) {
      const ledger = await this.ledgerPosition(
        input.ledgerAccount,
        input.ledgerRefId,
        input.cutover,
      );
      ledgerLive = ledger.live;
      const comparable = ledger.historical.isZero();
      if (!comparable) counters.historicalMismatched++;
      ledgerDiff = comparable ? input.stored.sub(ledger.live) : new Decimal(0);
    }

    const status = diff.isZero() && ledgerDiff.isZero() ? 'MATCHED' : 'MISMATCH';
    if (status === 'MISMATCH') {
      counters.mismatched++;
      this.paymentMetrics.reconciliationMismatch({
        walletId: input.walletId,
        difference: diff.isZero() ? ledgerDiff.toNumber() : diff.toNumber(),
      });
      logger.warn(
        {
          walletType: input.walletType,
          walletId: input.walletId,
          refId: input.ledgerRefId,
          stored: input.stored.toNumber(),
          computed: input.computed.toNumber(),
          ledger: ledgerLive.toNumber(),
        },
        'Reconciliation mismatch detected',
      );
      await this.publishMismatch(
        input.walletId,
        input.walletType,
        input.stored,
        input.computed,
        ledgerLive,
      );
    } else {
      counters.matched++;
    }

    await this.db.client.walletReconciliation.create({
      data: {
        walletType: input.walletType,
        walletId: input.walletId,
        asOf: input.asOf,
        storedBalance: input.stored,
        computedBalance: input.computed,
        difference: diff.isZero() ? ledgerDiff : diff,
        status,
      },
    });
  }

  private async ledgerPosition(
    account: string,
    accountRefId: string,
    cutover: Date,
  ): Promise<{ live: Decimal; historical: Decimal }> {
    const entries = await this.db.client.paymentLedgerEntry.findMany({
      where: { account, accountRefId },
      select: { direction: true, amount: true, createdAt: true },
    });
    let live = new Decimal(0);
    let historical = new Decimal(0);
    for (const entry of entries) {
      const signed = entry.direction === 'CREDIT' ? entry.amount : entry.amount.neg();
      if (entry.createdAt >= cutover) live = live.add(signed);
      else historical = historical.add(signed);
    }
    return { live, historical };
  }

  private async publishMismatch(
    walletId: string,
    walletType: WalletKind,
    stored: Decimal,
    computed: Decimal,
    ledger: Decimal,
  ): Promise<void> {
    await this.eventPublisher.publish(
      paymentEvent(PAYMENT_EVENT_CATALOG.RECONCILIATION_MISMATCH, walletId, {
        walletId,
        walletType,
        stored: stored.toNumber(),
        computed: computed.toNumber(),
        ledger: ledger.toNumber(),
      }),
    );
  }
}
