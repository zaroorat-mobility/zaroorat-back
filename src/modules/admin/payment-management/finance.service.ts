import { randomUUID } from 'node:crypto';
import { numericEnv } from '@config/env/numeric.js';
import { DatabaseService } from '@core/database';
import { Prisma, type SettlementStatus } from '../../../generated/prisma/index.js';
import { Decimal } from '@modules/payments/types/index.js';
import {
  isRefundableProviderReference,
  REFUNDABLE_PURPOSES,
  RefundService,
} from '@modules/payments/services/refund/refund.service.js';
import { SettlementService } from '@modules/payments/services/settlement/settlement.service.js';
import { SettlementWalletRepository } from '@modules/payments/repositories/settlement-wallet.repository.js';
import { WalletService } from '@modules/payments/services/wallet/wallet.service.js';
import { CommissionWalletService } from '@modules/payments/services/commission-wallet/commission-wallet.service.js';
import { LedgerService } from '@modules/payments/services/ledger/ledger.service.js';
import { LEDGER_ACCOUNTS } from '@modules/payments/constants/payment.constants.js';
import { lockForAuditKey, recordAdminAction, type AuditActor } from '../audit/index.js';
import { FinanceAdminError, FinanceConflictError, FinanceNotFoundError } from './finance.errors.js';
import type {
  CreateDisputeBody,
  CreateFinanceRefundBody,
  DisputeDepartment,
  GenerateSettlementBody,
  ListChargebacksQuery,
  ListDisputesQuery,
  ListDriverWalletsQuery,
  ListFinanceAuditQuery,
  ListFinanceCommissionsQuery,
  ListFinanceGstQuery,
  ListFinanceRefundsQuery,
  ListFinanceTransactionsQuery,
  ListSettlementsQuery,
  ReconcileTransactionBody,
  SettlementStatusBody,
} from './finance.schemas.js';
import {
  appendTimeline,
  asTimeline,
  actorLabel,
  dec,
  displayName,
  entityTypeFromFinanceEntity,
  isoDate,
  mapCommissionWalletTxnType,
  mapGateway,
  mapPaymentMethod,
  mapSettlementDriverStatus,
  mapTxnStatus,
  mapTxnType,
  mapWalletTxnType,
  moduleFromFinanceEntity,
  pageMeta,
  type TimelineEvent,
} from './finance.mappers.js';

type TxnRow = Prisma.PaymentTransactionGetPayload<{
  include: {
    intent: true;
    ride: {
      include: {
        fare: true;
        driver: { include: { profile: true } };
      };
    };
    user: {
      include: {
        profile: true;
        driver: { select: { id: true; driverCode: true } };
      };
    };
    refunds: true;
  };
}>;

type RefundRow = Prisma.RefundGetPayload<{
  include: {
    user: {
      include: {
        profile: true;
        driver: { select: { id: true; driverCode: true } };
      };
    };
    ride: true;
    transaction: {
      include: {
        intent: true;
        refunds: true;
      };
    };
  };
}>;

type BatchRow = Prisma.SettlementBatchGetPayload<{
  include: {
    settlements: {
      include: {
        payouts: {
          orderBy: { initiatedAt: 'desc' };
        };
        driver: {
          include: {
            profile: true;
            wallet: true;
            commissionWallet: true;
            bankAccounts: {
              where: { isActive: true };
              orderBy: [{ isDefault: 'desc' }, { payoutEnabled: 'desc' }, { createdAt: 'desc' }];
            };
            user: { include: { profile: true } };
          };
        };
      };
    };
  };
}>;

type DashboardSqlRow = {
  total_attempts: bigint;
  captured_clean_count: bigint;
  failed_count: bigint;
  processing_count: bigint;
  refunded_count: bigint;
  variance_positive_count: bigint;
  variance_found_count: bigint;
  gtv: Prisma.Decimal;
  net_revenue: Prisma.Decimal;
  today_collection: Prisma.Decimal;
  weekly_collection: Prisma.Decimal;
  monthly_collection: Prisma.Decimal;
  commission_recharge_gtv?: Prisma.Decimal;
  subscription_gtv?: Prisma.Decimal;
};

export class AdminFinanceService {
  constructor(
    private readonly db: DatabaseService,
    private readonly refundService: RefundService,
    private readonly settlementService: SettlementService,
    private readonly settlementWalletRepository: SettlementWalletRepository,
    private readonly walletService: WalletService,
    private readonly ledgerService: LedgerService,
    private readonly commissionWalletService?: CommissionWalletService,
  ) {}

  private get client() {
    return this.db.client;
  }

  // ─── Authoritative Financial Aggregators (shared across Dashboard & Detail Lists) ──

  private async aggregateCommissionSummary(from?: Date, to?: Date) {
    const fromSql = from ? Prisma.sql`AND ple."created_at" >= ${from}` : Prisma.empty;
    const toSql = to ? Prisma.sql`AND ple."created_at" <= ${to}` : Prisma.empty;
    const rows = await this.client.$queryRaw<
      Array<{ total_commission: Prisma.Decimal; entry_count: bigint }>
    >`
      SELECT
        COALESCE(
          SUM(
            CASE WHEN ple."direction" = 'CREDIT' THEN ple."amount" ELSE -ple."amount" END
          ),
          0
        ) AS total_commission,
        COUNT(*) AS entry_count
      FROM "payment_ledger_entries" ple
      WHERE ple."account" = ${LEDGER_ACCOUNTS.PLATFORM_COMMISSION}
        ${fromSql}
        ${toSql}
    `;
    return {
      totalCommissionEarned: Math.max(0, dec(rows[0]?.total_commission)),
      entryCount: Number(rows[0]?.entry_count ?? 0n),
    };
  }

  private async aggregateGstSummary(from?: Date, to?: Date) {
    const pleFrom = from ? Prisma.sql`AND ple."created_at" >= ${from}` : Prisma.empty;
    const pleTo = to ? Prisma.sql`AND ple."created_at" <= ${to}` : Prisma.empty;
    const rideFrom = from
      ? Prisma.sql`AND COALESCE(r."completed_at", r."created_at") >= ${from}`
      : Prisma.empty;
    const rideTo = to
      ? Prisma.sql`AND COALESCE(r."completed_at", r."created_at") <= ${to}`
      : Prisma.empty;

    const [ledgerRows, unpostedRows] = await Promise.all([
      this.client.$queryRaw<Array<{ ledger_gst: Prisma.Decimal; ledger_count: bigint }>>`
        SELECT
          COALESCE(
            SUM(
              CASE WHEN ple."direction" = 'CREDIT' THEN ple."amount" ELSE -ple."amount" END
            ),
            0
          ) AS ledger_gst,
          COUNT(*) AS ledger_count
        FROM "payment_ledger_entries" ple
        WHERE ple."account" = ${LEDGER_ACCOUNTS.TAX_PAYABLE}
          ${pleFrom}
          ${pleTo}
      `,
      this.client.$queryRaw<Array<{ unposted_gst: Prisma.Decimal; unposted_count: bigint }>>`
        SELECT
          COALESCE(SUM(COALESCE(f."tax_amount", 0)), 0) AS unposted_gst,
          COUNT(*) FILTER (WHERE COALESCE(f."tax_amount", 0) > 0) AS unposted_count
        FROM "rides" r
        INNER JOIN "ride_fares" f ON f."ride_id" = r."id"
        WHERE r."status" = 'COMPLETED'::"RideStatus"
          ${rideFrom}
          ${rideTo}
          AND COALESCE(f."tax_amount", 0) > 0
          AND NOT EXISTS (
            SELECT 1 FROM "payment_ledger_entries" ple
            WHERE ple."account" = ${LEDGER_ACCOUNTS.TAX_PAYABLE}
              AND ple."reference_type" = 'RIDE'
              AND ple."reference_id" = r."id"
          )
          AND NOT EXISTS (
            SELECT 1 FROM "ride_settlement_steps" rss
            WHERE rss."ride_id" = r."id"
              AND rss."step_type" = 'PASSENGER_GST_LIABILITY'
              AND rss."status" IN ('SKIPPED_DRIVER_LIABLE', 'SKIPPED_GRANDFATHERED_SUBSCRIPTION', 'SKIPPED_DISABLED')
          )
      `,
    ]);

    const ledgerGst = Math.max(0, dec(ledgerRows[0]?.ledger_gst));
    const unpostedRideGst = Math.max(0, dec(unpostedRows[0]?.unposted_gst));
    return {
      totalGst: Math.round((ledgerGst + unpostedRideGst) * 100) / 100,
      ledgerGst,
      unpostedRideGst,
      ledgerCount: Number(ledgerRows[0]?.ledger_count ?? 0n),
      unpostedCount: Number(unpostedRows[0]?.unposted_count ?? 0n),
    };
  }

  private async aggregateDriverWalletSummary() {
    const rows = await this.client.$queryRaw<
      Array<{
        total_available: Prisma.Decimal;
        total_balance: Prisma.Decimal;
        total_locked: Prisma.Decimal;
        wallet_count: bigint;
        positive_count: bigint;
      }>
    >`
      SELECT
        COALESCE(SUM(GREATEST(0, dw."balance" - dw."locked_balance")), 0) AS total_available,
        COALESCE(SUM(dw."balance"), 0) AS total_balance,
        COALESCE(SUM(dw."locked_balance"), 0) AS total_locked,
        COUNT(*) AS wallet_count,
        COUNT(*) FILTER (WHERE (dw."balance" - dw."locked_balance") > 0) AS positive_count
      FROM "driver_wallets" dw
      INNER JOIN "drivers" d ON d."id" = dw."driver_id"
      WHERE d."deleted_at" IS NULL
    `;
    const r = rows[0];
    return {
      totalAvailableBalance: dec(r?.total_available),
      totalBalance: dec(r?.total_balance),
      totalLockedBalance: dec(r?.total_locked),
      totalWallets: Number(r?.wallet_count ?? 0n),
      activeWalletsWithBalance: Number(r?.positive_count ?? 0n),
    };
  }

  // ─── Dashboard ────────────────────────────────────────────────────────────

  async getDashboard(query?: { from?: Date | undefined; to?: Date | undefined }) {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekAgo = new Date(todayStart.getTime() - 7 * 86400000);
    const monthAgo = new Date(todayStart.getTime() - 30 * 86400000);
    const expiryHorizon = new Date(now.getTime() + 72 * 3600000);

    const fromFilter = query?.from
      ? Prisma.sql`AND pt."created_at" >= ${query.from}`
      : Prisma.empty;
    const toFilter = query?.to ? Prisma.sql`AND pt."created_at" <= ${query.to}` : Prisma.empty;

    const [
      txnStatsRows,
      razorpayFeeRows,
      commissionSummary,
      gstSummary,
      driverWalletSummary,
      refundPending,
      openDisputes,
      openDisputeAgg,
      pendingSettlements,
      refundOutstanding,
      settlementTotal,
      settlementPaid,
      openReviewCases,
      initiatedPayoutAgg,
      failedPayouts,
      parkedWebhooks,
      deadLetterEvents,
      suspenseEntries,
      pendingBankVerifications,
      commissionWalletAgg,
      commissionWalletReservedAgg,
      blockedCommissionDriversCount,
      openFeeRecoveriesAgg,
      activeSubscriptionsCount,
      expiringSubscriptionsCount,
      openChargebacksAgg,
    ] = await Promise.all([
      this.client.$queryRaw<DashboardSqlRow[]>`
        WITH tx_agg AS (
          SELECT
            pt."id",
            pt."amount",
            pt."status",
            pt."variance_status",
            pt."created_at",
            pi."purpose" AS intent_purpose,
            COALESCE(SUM(r."amount") FILTER (WHERE r."status" IN ('PENDING', 'PROCESSING', 'SUCCEEDED')), 0) AS refunded_amount
          FROM "payment_transactions" pt
          LEFT JOIN "payment_intents" pi ON pi."id" = pt."intent_id"
          LEFT JOIN "refunds" r ON r."transaction_id" = pt."id"
          WHERE 1 = 1 ${fromFilter} ${toFilter}
          GROUP BY pt."id", pi."purpose"
        ),
        classified AS (
          SELECT
            *,
            CASE
              WHEN UPPER("status") = 'FAILED' THEN 'failed'
              WHEN UPPER("status") IN ('PENDING', 'CREATED', 'INITIATED', 'CAPTURED_REVIEW') THEN 'processing'
              WHEN UPPER("status") = 'REVERSED' THEN 'reversed'
              WHEN "refunded_amount" > 0 AND "refunded_amount" >= "amount" - 0.001 THEN 'fully_refunded'
              WHEN "refunded_amount" > 0 THEN 'partially_refunded'
              WHEN UPPER("status") IN ('SUCCESS', 'CAPTURED', 'SUCCEEDED', 'COMPLETED') THEN 'captured'
              ELSE 'initiated'
            END AS mapped_status
          FROM tx_agg
        )
        SELECT
          COUNT(*) AS total_attempts,
          COUNT(*) FILTER (WHERE mapped_status = 'captured') AS captured_clean_count,
          COUNT(*) FILTER (WHERE mapped_status = 'failed') AS failed_count,
          COUNT(*) FILTER (WHERE mapped_status = 'processing') AS processing_count,
          COUNT(*) FILTER (WHERE mapped_status IN ('fully_refunded', 'partially_refunded')) AS refunded_count,
          COUNT(*) FILTER (WHERE mapped_status IN ('failed', 'processing', 'initiated') AND "amount" > 0) AS variance_positive_count,
          COUNT(*) FILTER (
            WHERE COALESCE("variance_status", CASE WHEN mapped_status IN ('failed', 'processing', 'initiated') AND "amount" > 0 THEN 'variance_found' ELSE 'matched' END) = 'variance_found'
          ) AS variance_found_count,
          COALESCE(SUM("amount") FILTER (WHERE mapped_status IN ('captured', 'partially_refunded')), 0) AS gtv,
          COALESCE(SUM("amount" - "refunded_amount") FILTER (WHERE mapped_status IN ('captured', 'partially_refunded')), 0) AS net_revenue,
          COALESCE(SUM("amount" - "refunded_amount") FILTER (WHERE mapped_status IN ('captured', 'partially_refunded') AND "created_at" >= ${todayStart}), 0) AS today_collection,
          COALESCE(SUM("amount" - "refunded_amount") FILTER (WHERE mapped_status IN ('captured', 'partially_refunded') AND "created_at" >= ${weekAgo}), 0) AS weekly_collection,
          COALESCE(SUM("amount" - "refunded_amount") FILTER (WHERE mapped_status IN ('captured', 'partially_refunded') AND "created_at" >= ${monthAgo}), 0) AS monthly_collection,
          COALESCE(SUM("amount") FILTER (WHERE mapped_status IN ('captured', 'partially_refunded') AND "intent_purpose" IN ('DRIVER_COMMISSION_RECHARGE', 'DRIVER_WALLET_RECHARGE')), 0) AS commission_recharge_gtv,
          COALESCE(SUM("amount") FILTER (WHERE mapped_status IN ('captured', 'partially_refunded') AND "intent_purpose" IN ('DRIVER_SUBSCRIPTION_PAYMENT', 'DRIVER_SUBSCRIPTION')), 0) AS subscription_gtv
        FROM classified
      `,
      this.client.$queryRaw<
        Array<{ total_fee: Prisma.Decimal; total_tax: Prisma.Decimal; fee_txn_count: bigint }>
      >`
        SELECT
          COALESCE(SUM(pt."gateway_fee"), 0) AS total_fee,
          COALESCE(SUM(pt."gateway_tax"), 0) AS total_tax,
          COUNT(*) FILTER (WHERE pt."gateway_fee" > 0) AS fee_txn_count
        FROM "payment_transactions" pt
        WHERE LOWER(COALESCE(pt."gateway", '')) = 'razorpay'
          AND UPPER(pt."status") IN ('SUCCESS', 'CAPTURED', 'SUCCEEDED', 'COMPLETED')
          ${fromFilter}
          ${toFilter}
      `,
      this.aggregateCommissionSummary(query?.from, query?.to),
      this.aggregateGstSummary(query?.from, query?.to),
      this.aggregateDriverWalletSummary(),
      this.client.refund.count({
        where: { workflowStatus: { in: ['requested', 'under_review'] } },
      }),
      this.client.paymentDispute.count({
        where: { status: { in: ['open', 'assigned', 'investigating', 'pending_approval'] } },
      }),
      this.client.paymentDispute.aggregate({
        where: { status: { in: ['open', 'assigned', 'investigating', 'pending_approval'] } },
        _sum: { amount: true },
      }),
      this.client.driverSettlement.aggregate({
        where: { status: { in: ['PENDING', 'PROCESSING'] } },
        _sum: { netPayable: true },
      }),
      this.client.refund.aggregate({
        where: {
          workflowStatus: { in: ['requested', 'under_review', 'approved', 'processing'] },
        },
        _sum: { amount: true },
      }),
      this.client.driverSettlement.count(),
      // 'COMPLETED' was never a status this table wrote — PAID is the only settled state,
      // written strictly by a confirmed bank payout.
      this.client.driverSettlement.count({
        where: { status: 'PAID' },
      }),
      this.client.paymentReviewCase.count({ where: { status: 'OPEN' } }),
      this.client.driverPayout.aggregate({
        where: { status: 'INITIATED' },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      this.client.driverPayout.count({ where: { status: 'FAILED' } }),
      this.client.gatewayEvent.count({ where: { outcome: 'PARKED' } }),
      this.client.outboxEvent.count({ where: { status: 'FAILED' } }),
      this.client.paymentLedgerEntry.groupBy({
        by: ['direction'],
        where: { account: LEDGER_ACCOUNTS.PAYMENT_SUSPENSE },
        _sum: { amount: true },
      }),
      this.client.driverBankAccount.count({
        where: { verificationStatus: 'PENDING', isActive: true },
      }),
      this.client.driverCommissionWallet?.aggregate
        ? this.client.driverCommissionWallet.aggregate({
            where: { driver: { deletedAt: null } },
            _sum: { balance: true },
            _count: { _all: true },
          })
        : Promise.resolve({ _sum: { balance: null }, _count: { _all: 0 } }),
      this.client.driverWalletReservation?.aggregate
        ? this.client.driverWalletReservation.aggregate({
            where: { status: 'ACTIVE', driver: { deletedAt: null } },
            _sum: { totalReservedAmount: true },
            _count: { _all: true },
          })
        : Promise.resolve({ _sum: { totalReservedAmount: null }, _count: { _all: 0 } }),
      this.client.driver?.count
        ? this.client.driver.count({
            where: {
              deletedAt: null,
              paymentModel: 'COMMISSION',
              OR: [
                { commissionWallet: { is: null } },
                { commissionWallet: { balance: { lte: 0 } } },
              ],
            },
          })
        : Promise.resolve(0),
      this.client.commissionCollectionFailure?.aggregate
        ? this.client.commissionCollectionFailure.aggregate({
            where: { status: 'OPEN' },
            _sum: { amount: true },
            _count: { _all: true },
          })
        : Promise.resolve({ _sum: { amount: null }, _count: { _all: 0 } }),
      this.client.driverSubscription?.count
        ? this.client.driverSubscription.count({
            where: { status: 'ACTIVE' },
          })
        : Promise.resolve(0),
      this.client.driverSubscription?.count
        ? this.client.driverSubscription.count({
            where: {
              status: 'ACTIVE',
              expiryDate: { gte: now, lte: expiryHorizon },
            },
          })
        : Promise.resolve(0),
      this.client.chargeback?.aggregate
        ? this.client.chargeback.aggregate({
            where: { status: 'OPEN' },
            _sum: { amount: true },
            _count: { _all: true },
          })
        : Promise.resolve({ _sum: { amount: null }, _count: { _all: 0 } }),
    ]);

    const row = txnStatsRows[0];
    const totalAttemptsRaw = Number(row?.total_attempts ?? 0n);
    const totalAttempts = totalAttemptsRaw || 1;
    const successCount = Number(row?.captured_clean_count ?? 0n);
    const refundedCount = Number(row?.refunded_count ?? 0n);

    const suspenseCredit = dec(suspenseEntries.find((e) => e.direction === 'CREDIT')?._sum.amount);
    const suspenseDebit = dec(suspenseEntries.find((e) => e.direction === 'DEBIT')?._sum.amount);
    const suspenseBalance = Math.max(0, Math.round((suspenseCredit - suspenseDebit) * 100) / 100);
    const totalCommissionWalletBalance = dec(commissionWalletAgg._sum.balance);
    const totalCommissionWalletReserved = dec(commissionWalletReservedAgg._sum.totalReservedAmount);
    const totalCommissionWalletAvailable = Math.max(
      0,
      Math.round((totalCommissionWalletBalance - totalCommissionWalletReserved) * 100) / 100,
    );

    return {
      revenue: {
        gtv: dec(row?.gtv),
        netRevenue: dec(row?.net_revenue),
        todayCollection: dec(row?.today_collection),
        weeklyCollection: dec(row?.weekly_collection),
        monthlyCollection: dec(row?.monthly_collection),
        commissionRechargeGtv: dec(row?.commission_recharge_gtv),
        subscriptionRevenueGtv: dec(row?.subscription_gtv),
        outstandingRefunds: dec(refundOutstanding._sum.amount),
        outstandingSettlements: dec(pendingSettlements._sum.netPayable),
        openDisputesValue: dec(openDisputeAgg._sum.amount),
        openChargebacksValue: dec(openChargebacksAgg._sum.amount),
        suspenseBalance,
        pendingPayoutsAmount: dec(initiatedPayoutAgg._sum.amount),
        totalCommissionEarned: commissionSummary.totalCommissionEarned,
        totalGst: gstSummary.totalGst,
        ledgerGst: gstSummary.ledgerGst,
        unpostedRideGst: gstSummary.unpostedRideGst,
        totalRazorpayFee: dec(razorpayFeeRows[0]?.total_fee),
        totalRazorpayTax: dec(razorpayFeeRows[0]?.total_tax),
        razorpayFeeTxnCount: Number(razorpayFeeRows[0]?.fee_txn_count ?? 0n),
        totalDriverWalletBalance: driverWalletSummary.totalAvailableBalance,
        totalDriverWalletLocked: driverWalletSummary.totalLockedBalance,
        driverWalletCount: driverWalletSummary.totalWallets,
        totalCommissionWalletBalance,
        totalCommissionWalletReserved,
        totalCommissionWalletAvailable,
        commissionWalletCount: commissionWalletAgg._count._all,
        blockedCommissionDriversCount,
        pendingFeeRecoveriesAmount: dec(openFeeRecoveriesAgg._sum.amount),
        activeSubscriptionsCount,
        expiringSubscriptionsCount,
      },
      actions: {
        failedTransactions: Number(row?.failed_count ?? 0n),
        openDisputes,
        openChargebacks: openChargebacksAgg._count._all,
        refundsPendingReview: refundPending,
        settlementVariances: Number(row?.variance_positive_count ?? 0n),
        unreconciledTransactions: Number(row?.variance_found_count ?? 0n),
        transactionsStuck: Number(row?.processing_count ?? 0n),
        openReviewCases,
        initiatedPayouts: initiatedPayoutAgg._count._all,
        failedPayouts,
        parkedWebhooks,
        deadLetterEvents,
        pendingBankVerifications,
        pendingFeeRecoveries: openFeeRecoveriesAgg._count._all,
        activeWalletReservationsCount: commissionWalletReservedAgg._count._all,
      },
      health: {
        successRate: Math.round((successCount / totalAttempts) * 1000) / 10,
        refundRatio: Math.round((refundedCount / totalAttempts) * 1000) / 10,
        disputeRatio: Math.round((openDisputes / Math.max(1, totalAttemptsRaw)) * 1000) / 10,
        settlementSuccessRate:
          settlementTotal > 0 ? Math.round((settlementPaid / settlementTotal) * 1000) / 10 : 100,
      },
    };
  }

  // ─── Transactions ─────────────────────────────────────────────────────────

  private toTransactionDto(row: TxnRow) {
    const refundAmount = row.refunds
      .filter((r) => ['PENDING', 'PROCESSING', 'SUCCEEDED'].includes(r.status))
      .reduce((s, r) => s + dec(r.amount), 0);
    const amount = dec(row.amount);
    const fareRow = row.ride?.fare ?? null;
    const rideFare = fareRow ? dec(fareRow.totalFare) : 0;
    const mapped = mapTxnType(row.txnType, row.intent.purpose);
    const status = mapTxnStatus(row.status, refundAmount, amount);
    const amountCaptured =
      status === 'failed' || status === 'processing' || status === 'initiated' ? 0 : amount;
    const variance = amount - amountCaptured;
    const varianceStatus = row.varianceStatus ?? (variance !== 0 ? 'variance_found' : 'matched');
    const driverEarning = fareRow?.driverEarning != null ? dec(fareRow.driverEarning) : null;
    const gatewayFee = dec(row.gatewayFee);
    const gatewayTax = dec(row.gatewayTax);
    const settlementImpact = mapped.direction === 'credit' && row.rideId ? (driverEarning ?? 0) : 0;
    const activeRefund =
      row.refunds.find((r) => r.status !== 'FAILED' && r.workflowStatus !== 'rejected') ??
      row.refunds[0];

    return {
      id: row.id,
      transactionId: row.gatewayTxnId ?? row.id,
      rideId: row.rideId ?? undefined,
      riderId: row.ride ? row.userId : undefined,
      payerUserId: row.userId,
      driverId: row.ride?.driverId ?? row.user?.driver?.id ?? undefined,
      driverCode: row.ride?.driver?.driverCode ?? row.user?.driver?.driverCode ?? undefined,
      entityType: mapped.entityType,
      entityId: row.rideId ?? row.id,
      linkedRefundId: activeRefund?.id,
      linkedRefunds: row.refunds.map((r) => ({
        id: r.id,
        refundId: r.displayCode ?? `REF-${r.id.slice(0, 8).toUpperCase()}`,
        refundType: r.refundType ?? undefined,
        status: r.workflowStatus || 'requested',
        gatewayStatus: r.status,
        amount: dec(r.amount),
        createdAt: r.createdAt.toISOString(),
      })),
      fareBreakdown: fareRow
        ? {
            baseFare: dec(fareRow.baseFare),
            distanceFare: dec(fareRow.distanceFare),
            timeFare: dec(fareRow.timeFare),
            waitingCharge: dec(fareRow.waitingCharge),
            surgeAmount: dec(fareRow.surgeAmount),
            tollAmount: dec(fareRow.tollAmount),
            discountAmount: dec(fareRow.discountAmount),
            taxAmount: dec(fareRow.taxAmount),
            platformFee: dec(fareRow.platformFee),
            platformCommission: dec(fareRow.platformCommission),
            driverEarning: dec(fareRow.driverEarning),
            totalFare: dec(fareRow.totalFare),
          }
        : undefined,
      type: mapped.type,
      source: mapped.source,
      purpose: row.intent.purpose,
      accountHolderName: displayName(row.user?.profile, row.userId),
      direction: mapped.direction,
      amount,
      currency: 'INR' as const,
      paymentMethod: mapPaymentMethod(row.intent.methodType),
      paymentGateway: mapGateway(row.gateway),
      gatewayReference: row.gatewayTxnId ?? undefined,
      gatewayStatus: row.status,
      gatewayFee,
      gatewayTax,
      gatewayErrorCode: row.errorCode ?? undefined,
      gatewayErrorMessage: row.errorMessage ?? undefined,
      rideFare,
      amountCharged: amount,
      amountCaptured,
      refundAmount,
      settlementImpact,
      variance,
      varianceStatus,
      reconciledBy: row.reconciledBy ?? undefined,
      lastReconciledAt: row.lastReconciledAt?.toISOString(),
      status,
      createdAt: row.createdAt.toISOString(),
      completedAt:
        status === 'captured' || status === 'partially_refunded' || status === 'fully_refunded'
          ? row.createdAt.toISOString()
          : undefined,
      updatedAt: row.createdAt.toISOString(),
    };
  }

  private txnInclude = {
    intent: true,
    ride: {
      include: {
        fare: true,
        driver: { include: { profile: true } },
      },
    },
    user: {
      include: {
        profile: true,
        driver: { select: { id: true, driverCode: true } },
      },
    },
    refunds: true,
  } satisfies Prisma.PaymentTransactionInclude;

  private paymentMethodWhere(method: string): Prisma.PaymentIntentWhereInput {
    const m = method.toLowerCase();
    if (m === 'upi') return { methodType: { contains: 'upi', mode: 'insensitive' } };
    if (m === 'card') return { methodType: { contains: 'card', mode: 'insensitive' } };
    if (m === 'wallet') return { methodType: { contains: 'wallet', mode: 'insensitive' } };
    if (m === 'cash') return { methodType: { contains: 'cash', mode: 'insensitive' } };
    if (m === 'netbanking') return { methodType: { contains: 'net', mode: 'insensitive' } };
    if (m === 'unknown') return { methodType: '' };
    return { methodType: { equals: method, mode: 'insensitive' } };
  }

  private txnTypeWhere(type: string): Prisma.PaymentTransactionWhereInput {
    switch (type) {
      case 'refund':
        return { txnType: { contains: 'REFUND', mode: 'insensitive' } };
      case 'settlement':
        return {
          OR: [
            { txnType: { contains: 'SETTLE', mode: 'insensitive' } },
            { txnType: { contains: 'PAYOUT', mode: 'insensitive' } },
          ],
        };
      case 'penalty':
        return { txnType: { contains: 'PENALTY', mode: 'insensitive' } };
      case 'bonus':
        return {
          OR: [
            { txnType: { contains: 'BONUS', mode: 'insensitive' } },
            { txnType: { contains: 'INCENTIVE', mode: 'insensitive' } },
          ],
        };
      case 'adjustment':
        return { txnType: { contains: 'ADJUST', mode: 'insensitive' } };
      case 'commission_recharge':
        return {
          intent: { purpose: { in: ['DRIVER_COMMISSION_RECHARGE', 'DRIVER_WALLET_RECHARGE'] } },
        };
      case 'subscription_payment':
        return {
          intent: { purpose: { in: ['DRIVER_SUBSCRIPTION_PAYMENT', 'DRIVER_SUBSCRIPTION'] } },
        };
      case 'wallet_topup':
        return { intent: { purpose: 'CUSTOMER_WALLET_TOPUP' } };
      case 'ride_payment':
        return {
          NOT: {
            OR: [
              { txnType: { contains: 'REFUND', mode: 'insensitive' } },
              { txnType: { contains: 'SETTLE', mode: 'insensitive' } },
              { txnType: { contains: 'PAYOUT', mode: 'insensitive' } },
              { txnType: { contains: 'PENALTY', mode: 'insensitive' } },
              { txnType: { contains: 'BONUS', mode: 'insensitive' } },
              { txnType: { contains: 'INCENTIVE', mode: 'insensitive' } },
              { txnType: { contains: 'ADJUST', mode: 'insensitive' } },
              {
                intent: {
                  purpose: {
                    in: [
                      'DRIVER_COMMISSION_RECHARGE',
                      'DRIVER_WALLET_RECHARGE',
                      'DRIVER_SUBSCRIPTION_PAYMENT',
                      'DRIVER_SUBSCRIPTION',
                      'CUSTOMER_WALLET_TOPUP',
                    ],
                  },
                },
              },
            ],
          },
        };
      default:
        return { txnType: { equals: type, mode: 'insensitive' } };
    }
  }

  async listTransactions(query: ListFinanceTransactionsQuery) {
    const andClauses: Prisma.PaymentTransactionWhereInput[] = [];
    if (query.search) {
      const s = query.search;
      const or: Prisma.PaymentTransactionWhereInput[] = [
        { gatewayTxnId: { contains: s, mode: 'insensitive' } },
      ];
      if (s.length === 36) {
        or.push({ id: s }, { rideId: s }, { userId: s });
      }
      andClauses.push({ OR: or });
    }
    if (query.paymentGateway && query.paymentGateway !== 'all') {
      andClauses.push({ gateway: { contains: query.paymentGateway, mode: 'insensitive' } });
    }
    if (query.varianceStatus && query.varianceStatus !== 'all') {
      andClauses.push({ varianceStatus: query.varianceStatus });
    }
    if (query.paymentMethod && query.paymentMethod !== 'all') {
      andClauses.push({ intent: this.paymentMethodWhere(query.paymentMethod) });
    }
    if (query.type && query.type !== 'all') {
      andClauses.push(this.txnTypeWhere(query.type));
    }
    if (query.purpose && query.purpose !== 'all') {
      if (query.purpose === 'DRIVER_COMMISSION_RECHARGE') {
        andClauses.push({
          intent: { purpose: { in: ['DRIVER_COMMISSION_RECHARGE', 'DRIVER_WALLET_RECHARGE'] } },
        });
      } else if (query.purpose === 'DRIVER_SUBSCRIPTION_PAYMENT') {
        andClauses.push({
          intent: { purpose: { in: ['DRIVER_SUBSCRIPTION_PAYMENT', 'DRIVER_SUBSCRIPTION'] } },
        });
      } else {
        andClauses.push({ intent: { purpose: query.purpose } });
      }
    }
    if (query.from) {
      andClauses.push({ createdAt: { gte: query.from } });
    }
    if (query.to) {
      andClauses.push({ createdAt: { lte: query.to } });
    }
    if (query.hasGatewayFee) {
      andClauses.push({ gatewayFee: { gt: new Decimal(0) } });
    }
    if (query.status && query.status !== 'all') {
      if (query.status === 'failed') {
        andClauses.push({ status: { equals: 'FAILED', mode: 'insensitive' } });
      } else if (query.status === 'processing') {
        andClauses.push({ status: { in: ['PENDING', 'CREATED', 'INITIATED'] } });
      } else if (query.status === 'reversed') {
        andClauses.push({ status: { equals: 'REVERSED', mode: 'insensitive' } });
      } else if (query.status === 'captured') {
        andClauses.push({
          status: { in: ['SUCCESS', 'CAPTURED', 'SUCCEEDED', 'COMPLETED'] },
          refunds: { none: { status: { in: ['PENDING', 'SUCCEEDED'] } } },
        });
      } else if (query.status === 'initiated') {
        andClauses.push({
          NOT: {
            status: {
              in: [
                'FAILED',
                'PENDING',
                'CREATED',
                'INITIATED',
                'REVERSED',
                'SUCCESS',
                'CAPTURED',
                'SUCCEEDED',
                'COMPLETED',
              ],
            },
          },
        });
      } else if (query.status === 'fully_refunded' || query.status === 'partially_refunded') {
        const wantFull = query.status === 'fully_refunded';
        const matchingIds = await this.client.$queryRaw<{ id: string }[]>`
          SELECT pt."id"
          FROM "payment_transactions" pt
          INNER JOIN "refunds" r ON r."transaction_id" = pt."id"
            WHERE UPPER(pt."status") NOT IN ('FAILED', 'PENDING', 'CREATED', 'INITIATED', 'REVERSED', 'CAPTURED_REVIEW')
            AND r."status" IN ('PENDING', 'PROCESSING', 'SUCCEEDED')
          GROUP BY pt."id", pt."amount"
          HAVING ${
            wantFull
              ? Prisma.sql`SUM(r."amount") >= pt."amount" - 0.001`
              : Prisma.sql`SUM(r."amount") > 0 AND SUM(r."amount") < pt."amount" - 0.001`
          }
        `;
        andClauses.push({ id: { in: matchingIds.map((m) => m.id) } });
      }
    }

    const where: Prisma.PaymentTransactionWhereInput =
      andClauses.length > 0 ? { AND: andClauses } : {};

    const [rows, totalCount] = await Promise.all([
      this.client.paymentTransaction.findMany({
        where,
        include: this.txnInclude,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.client.paymentTransaction.count({ where }),
    ]);

    return {
      data: rows.map((r) => this.toTransactionDto(r as TxnRow)),
      meta: pageMeta(query.page, query.limit, totalCount),
    };
  }

  async getTransaction(id: string) {
    const row = await this.client.paymentTransaction.findUnique({
      where: { id },
      include: this.txnInclude,
    });
    if (!row) throw new FinanceNotFoundError('Transaction was not found');

    const baseDto = this.toTransactionDto(row as TxnRow);
    const [linkedDisputes, linkedSettlement] = await Promise.all([
      row.rideId
        ? this.client.paymentDispute.findMany({
            where: { rideId: row.rideId },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              type: true,
              status: true,
              amount: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
      row.ride?.driverId
        ? this.client.driverSettlement.findFirst({
            where: {
              driverId: row.ride.driverId,
              periodStart: { lte: row.createdAt },
              periodEnd: { gt: row.createdAt },
            },
            include: {
              settlementBatch: {
                select: { id: true, batchNumber: true, status: true },
              },
              payouts: {
                orderBy: { initiatedAt: 'desc' },
                take: 1,
                select: { id: true, status: true, amount: true, externalReference: true },
              },
            },
          })
        : Promise.resolve(null),
    ]);

    return {
      ...baseDto,
      linkedDisputes: linkedDisputes.map((d) => ({
        id: d.id,
        disputeCode: `DSP-${d.id.slice(0, 8).toUpperCase()}`,
        type: d.type,
        status: d.status,
        amount: dec(d.amount),
        createdAt: d.createdAt.toISOString(),
      })),
      linkedSettlement: linkedSettlement
        ? {
            settlementId: linkedSettlement.id,
            batchId: linkedSettlement.settlementBatch?.id ?? undefined,
            batchNumber: linkedSettlement.settlementBatch?.batchNumber ?? undefined,
            batchStatus: linkedSettlement.settlementBatch?.status ?? undefined,
            settlementStatus: linkedSettlement.status,
            payoutStatus: linkedSettlement.payouts[0]?.status ?? undefined,
            payoutReference: linkedSettlement.payouts[0]?.externalReference ?? undefined,
          }
        : undefined,
    };
  }

  async reconcileTransaction(id: string, body: ReconcileTransactionBody, actorId: string) {
    const existing = await this.client.paymentTransaction.findUnique({ where: { id } });
    if (!existing) throw new FinanceNotFoundError('Transaction was not found');

    const updated = await this.client.$transaction(async (tx) => {
      const row = await tx.paymentTransaction.update({
        where: { id },
        data: {
          varianceStatus: body.varianceStatus,
          reconciledBy: actorLabel(await this.adminName(actorId), actorId),
          lastReconciledAt: new Date(),
        },
        include: this.txnInclude,
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'payment',
        entityId: id,
        summary: `Reconciled transaction to ${body.varianceStatus}`,
        before: { varianceStatus: existing.varianceStatus },
        after: { varianceStatus: body.varianceStatus, notes: body.notes },
      });
      return row;
    });

    return this.toTransactionDto(updated as TxnRow);
  }

  // ─── Refunds ──────────────────────────────────────────────────────────────

  private refundTransactionState(txn?: RefundRow['transaction'] | null) {
    if (!txn) {
      return { purpose: undefined, isGatewayRefundable: false, remainingRefundable: 0 };
    }
    const purpose = txn.intent?.purpose;
    const capturedStatuses = ['SUCCEEDED', 'SUCCESS', 'CAPTURED', 'COMPLETED'];
    const isCaptured = capturedStatuses.includes(txn.status.toUpperCase());
    const committed = txn.refunds
      .filter((r) => r.status !== 'FAILED' && r.workflowStatus !== 'rejected')
      .reduce((s, r) => s.add(r.amount), new Decimal(0));
    const remaining = isCaptured
      ? Decimal.max(0, new Decimal(txn.amount).sub(committed))
      : new Decimal(0);
    const isGatewayRefundable =
      isCaptured &&
      txn.rideId == null &&
      typeof purpose === 'string' &&
      (REFUNDABLE_PURPOSES as readonly string[]).includes(purpose) &&
      isRefundableProviderReference(txn.gateway, txn.gatewayTxnId);

    return {
      purpose,
      isGatewayRefundable,
      remainingRefundable: dec(remaining),
    };
  }

  private toRefundDto(row: RefundRow) {
    const timeline = asTimeline(row.timeline);
    const workflow = row.workflowStatus || 'requested';
    const approved = ['approved', 'processing', 'completed'].includes(workflow)
      ? dec(row.amount)
      : undefined;
    const txnState = this.refundTransactionState(row.transaction);
    const holderName = row.riderName ?? (row.user ? displayName(row.user.profile, '—') : '—');
    const driver = (row.user as { driver?: { id: string; driverCode: string } | null } | null)
      ?.driver;

    return {
      id: row.id,
      refundId: row.displayCode ?? `REF-${row.id.slice(0, 8).toUpperCase()}`,
      transactionId: row.transactionId ?? undefined,
      gateway: row.gateway ?? row.transaction?.gateway ?? undefined,
      gatewayTxnId: row.transaction?.gatewayTxnId ?? row.providerPaymentId ?? undefined,
      amountCaptured: row.transaction ? dec(row.transaction.amount) : undefined,
      rideId: row.rideId ?? undefined,
      disputeId: row.disputeId ?? undefined,
      payerUserId: row.userId ?? undefined,
      accountHolderName: holderName,
      driverId: driver?.id ?? undefined,
      driverCode: driver?.driverCode ?? undefined,
      riderId: row.rideId ? (row.userId ?? '') : '',
      riderName: holderName,
      refundType: row.refundType ?? 'SERVICE_ISSUE',
      requestedAmount: dec(row.amount),
      approvedAmount: approved,
      reason: row.reason ?? '',
      status: workflow,
      requestedAt: row.createdAt.toISOString(),
      reviewedBy: row.reviewedBy ?? undefined,
      reviewedAt: row.reviewedAt?.toISOString(),
      approvedBy: workflow !== 'rejected' ? (row.reviewedBy ?? undefined) : undefined,
      approvedAt: workflow !== 'rejected' ? row.reviewedAt?.toISOString() : undefined,
      processedBy: row.processedBy ?? undefined,
      processedAt: row.completedAt?.toISOString(),
      gatewayStatus: row.status,
      gatewayRefundId: row.gatewayRefundId ?? undefined,
      failureReason: row.failureReason ?? row.lastDispatchError ?? undefined,
      dispatchAttempts: row.dispatchAttempts,
      notes: row.adminNotes ?? undefined,
      approvalLevel:
        row.approvalLevel ??
        (dec(row.amount) > numericEnv('FINANCE_MAKER_CHECKER_THRESHOLD', 500, { min: 0 })
          ? 'finance'
          : 'support'),
      refundSource: row.refundSource ?? 'manual',
      purpose: row.purpose ?? txnState.purpose,
      isGatewayRefundable: txnState.isGatewayRefundable,
      remainingRefundable: txnState.remainingRefundable,
      timeline,
      createdAt: row.createdAt.toISOString(),
      updatedAt: (row.reviewedAt ?? row.completedAt ?? row.createdAt).toISOString(),
    };
  }

  private refundInclude = {
    user: {
      include: {
        profile: true,
        driver: { select: { id: true, driverCode: true } },
      },
    },
    ride: true,
    transaction: {
      include: {
        intent: true,
        refunds: true,
      },
    },
  } satisfies Prisma.RefundInclude;

  async listRefunds(query: ListFinanceRefundsQuery) {
    const where: Prisma.RefundWhereInput = {};
    if (query.status && query.status !== 'all') {
      where.workflowStatus = query.status;
    }
    if (query.search) {
      const s = query.search;
      where.OR = [
        { displayCode: { contains: s, mode: 'insensitive' } },
        { riderName: { contains: s, mode: 'insensitive' } },
        { refundType: { contains: s, mode: 'insensitive' } },
        { providerPaymentId: { contains: s, mode: 'insensitive' } },
        { gatewayRefundId: { contains: s, mode: 'insensitive' } },
        { transaction: { gatewayTxnId: { contains: s, mode: 'insensitive' } } },
        { user: { driver: { driverCode: { contains: s, mode: 'insensitive' } } } },
        ...(s.length === 36
          ? [{ id: s }, { rideId: s }, { disputeId: s }, { userId: s }, { transactionId: s }]
          : []),
      ];
    }

    const [rows, totalCount] = await Promise.all([
      this.client.refund.findMany({
        where,
        include: this.refundInclude,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.client.refund.count({ where }),
    ]);

    return {
      data: rows.map((r) => this.toRefundDto(r as RefundRow)),
      meta: pageMeta(query.page, query.limit, totalCount),
    };
  }

  async getRefund(id: string) {
    const row = await this.client.refund.findUnique({
      where: { id },
      include: this.refundInclude,
    });
    if (!row) throw new FinanceNotFoundError('Refund was not found');
    return this.toRefundDto(row as RefundRow);
  }

  async createRefund(body: CreateFinanceRefundBody, actorId: string) {
    let txnLookupId = body.transactionId;
    if (!txnLookupId && body.gatewayTxnId) {
      const byGateway = await this.client.paymentTransaction.findFirst({
        where: {
          gatewayTxnId: body.gatewayTxnId,
          status: { in: ['SUCCEEDED', 'SUCCESS', 'CAPTURED', 'COMPLETED'] },
        },
        select: { id: true },
        orderBy: { createdAt: 'desc' },
      });
      txnLookupId = byGateway?.id;
    }
    if (!txnLookupId && body.rideId) {
      const rideTxn = await this.client.paymentTransaction.findFirst({
        where: {
          rideId: body.rideId,
          status: { in: ['SUCCEEDED', 'SUCCESS', 'CAPTURED', 'COMPLETED'] },
        },
        select: { id: true },
        orderBy: { createdAt: 'desc' },
      });
      txnLookupId = rideTxn?.id;
    }
    if (!txnLookupId) throw new FinanceNotFoundError('Payment transaction was not found');

    const now = new Date();
    const actor = actorLabel(await this.adminName(actorId));
    const amount = new Decimal(body.requestedAmount);

    const created = await this.db.transactionManager.execute(async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "payment_transactions" WHERE "id" = ${txnLookupId}::uuid FOR UPDATE
      `;
      const txn = await tx.paymentTransaction.findUnique({
        where: { id: txnLookupId },
        include: {
          user: {
            include: {
              profile: true,
              driver: { select: { id: true, driverCode: true } },
            },
          },
          ride: true,
          intent: true,
          refunds: true,
        },
      });
      if (!txn) throw new FinanceNotFoundError('Payment transaction was not found');

      if (!['SUCCEEDED', 'SUCCESS', 'CAPTURED', 'COMPLETED'].includes(txn.status.toUpperCase())) {
        throw new FinanceConflictError(`Transaction status ${txn.status} cannot be refunded`);
      }

      const purpose = txn.intent?.purpose ?? null;
      if (
        !txn.rideId &&
        purpose === 'DRIVER_SUBSCRIPTION_PAYMENT' &&
        !amount.equals(new Decimal(txn.amount))
      ) {
        throw new FinanceConflictError(
          'A driver subscription plan payment can only be refunded in full',
        );
      }

      const committed = txn.refunds
        .filter((r) => r.status !== 'FAILED' && r.workflowStatus !== 'rejected')
        .reduce((s, r) => s.add(r.amount), new Decimal(0));
      const remaining = Decimal.max(0, new Decimal(txn.amount).sub(committed));
      if (amount.gt(remaining)) {
        throw new FinanceConflictError(
          `Requested refund ₹${amount.toFixed(2)} exceeds remaining refundable ₹${remaining.toFixed(2)}`,
        );
      }

      await lockForAuditKey(tx, 'refunds');
      const count = await tx.refund.count();
      const displayCode = `REF-${now.getFullYear()}-${String(1001 + count).padStart(4, '0')}`;
      const timeline: TimelineEvent[] = [
        {
          action: 'Refund Requested',
          actor,
          timestamp: now.toISOString(),
          notes: `Reason: ${body.reason.slice(0, 45)}...`,
        },
      ];
      const defaultHolderFallback = txn.rideId
        ? 'Rider'
        : (txn.user.driver?.driverCode ?? 'Driver');

      const row = await tx.refund.create({
        data: {
          transactionId: txn.id,
          rideId: body.rideId ?? txn.rideId,
          userId: txn.userId,
          amount,
          reason: body.reason,
          status: 'PENDING',
          purpose,
          gateway: txn.gateway ?? null,
          providerPaymentId: txn.gatewayTxnId ?? null,
          idempotencyKey: `admin-refund-${randomUUID()}`,
          displayCode,
          refundType: body.refundType,
          workflowStatus: 'requested',
          approvalLevel:
            body.requestedAmount > numericEnv('FINANCE_MAKER_CHECKER_THRESHOLD', 500, { min: 0 })
              ? 'finance'
              : 'support',
          refundSource: body.refundSource,
          disputeId: body.disputeId ?? null,
          adminNotes: body.notes ?? null,
          riderName: body.riderName ?? displayName(txn.user.profile, defaultHolderFallback),
          timeline: timeline as unknown as Prisma.InputJsonValue,
        },
        include: this.refundInclude,
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'CREATE',
        entityType: 'refund',
        entityId: row.id,
        summary: `Refund requested ${displayCode} for ₹${body.requestedAmount}`,
        after: { displayCode, amount: body.requestedAmount, refundType: body.refundType },
      });
      return row;
    });

    return this.toRefundDto(created as RefundRow);
  }

  /// Name shown on refund timelines and reviewedBy/processedBy. Resolved from the
  /// authenticated admin so a request body cannot put someone else's name there.
  private async adminName(actorId: string): Promise<string | undefined> {
    const user = await this.client.user.findUnique({
      where: { id: actorId },
      select: { phoneNumber: true, profile: { select: { firstName: true, lastName: true } } },
    });
    if (!user) return undefined;
    return (
      [user.profile?.firstName, user.profile?.lastName].filter(Boolean).join(' ') ||
      user.phoneNumber
    );
  }

  private async updateRefundWorkflow(
    id: string,
    actorId: string,
    mutator: (
      row: RefundRow,
      now: Date,
      actor: string,
    ) => {
      data: Prisma.RefundUpdateInput;
      summary: string;
      event: TimelineEvent;
    },
  ) {
    const now = new Date();
    const actor = actorLabel(await this.adminName(actorId));

    const updated = await this.db.transactionManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "refunds" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new FinanceNotFoundError('Refund was not found');

      const existing = await tx.refund.findUniqueOrThrow({
        where: { id },
        include: this.refundInclude,
      });
      const { data, summary, event } = mutator(existing as RefundRow, now, actor);

      const row = await tx.refund.update({
        where: { id },
        data: {
          ...data,
          timeline: appendTimeline(existing.timeline, event),
        },
        include: this.refundInclude,
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'refund',
        entityId: id,
        summary,
        before: { workflowStatus: existing.workflowStatus },
        after: { workflowStatus: row.workflowStatus },
      });
      return row;
    });

    return this.toRefundDto(updated as RefundRow);
  }

  async startRefundReview(id: string, actorId: string) {
    return this.updateRefundWorkflow(id, actorId, (row, now, actor) => {
      if (!['requested', 'under_review'].includes(row.workflowStatus)) {
        throw new FinanceConflictError(`Cannot start review from status ${row.workflowStatus}`);
      }
      return {
        data: { workflowStatus: 'under_review' },
        summary: `Started review for refund ${row.displayCode ?? row.id}`,
        event: {
          action: 'Review Started',
          actor,
          timestamp: now.toISOString(),
          notes: `Review started by ${actor}`,
        },
      };
    });
  }

  async approveRefund(id: string, actorId: string, approvedAmount: number, notes?: string) {
    const name = actorLabel(await this.adminName(actorId));
    const now = new Date();
    const nextAmount = new Decimal(approvedAmount);

    const updated = await this.db.transactionManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "refunds" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new FinanceNotFoundError('Refund was not found');

      const existing = await tx.refund.findUniqueOrThrow({
        where: { id },
        include: this.refundInclude,
      });
      if (!['requested', 'under_review'].includes(existing.workflowStatus)) {
        throw new FinanceConflictError(
          `Refund cannot be approved from status '${existing.workflowStatus}'`,
        );
      }

      const makerCheckerLimit = numericEnv('FINANCE_MAKER_CHECKER_THRESHOLD', 500, { min: 0 });
      const resolvedLevel =
        approvedAmount > makerCheckerLimit || existing.approvalLevel === 'finance'
          ? 'finance'
          : 'support';
      if (resolvedLevel === 'finance') {
        const creator = await tx.adminActivityLog.findFirst({
          where: { entityType: 'refund', entityId: id, action: 'CREATE' },
          select: { actorId: true },
          orderBy: { createdAt: 'asc' },
        });
        if (creator?.actorId && creator.actorId === actorId) {
          throw new FinanceConflictError(
            `Refunds above ₹${makerCheckerLimit} require approval from a different operator (Maker-Checker)`,
          );
        }
      }

      if (existing.transactionId) {
        await tx.$queryRaw`
          SELECT "id" FROM "payment_transactions" WHERE "id" = ${existing.transactionId}::uuid FOR UPDATE
        `;
        const txn = await tx.paymentTransaction.findUnique({
          where: { id: existing.transactionId },
          include: { refunds: true },
        });
        if (txn) {
          const otherCommitted = txn.refunds
            .filter((r) => r.id !== id && r.status !== 'FAILED' && r.workflowStatus !== 'rejected')
            .reduce((s, r) => s.add(r.amount), new Decimal(0));
          const remaining = Decimal.max(0, new Decimal(txn.amount).sub(otherCommitted));
          if (nextAmount.gt(remaining)) {
            throw new FinanceConflictError(
              `Approved amount ₹${nextAmount.toFixed(2)} exceeds remaining refundable ₹${remaining.toFixed(2)}`,
            );
          }
        }
      }

      const row = await tx.refund.update({
        where: { id },
        data: {
          workflowStatus: 'approved',
          amount: nextAmount,
          approvalLevel: resolvedLevel,
          reviewedBy: name,
          reviewedAt: now,
          adminNotes: notes ?? existing.adminNotes,
          timeline: appendTimeline(existing.timeline, {
            action: 'Refund Approved',
            actor: name,
            timestamp: now.toISOString(),
            notes: `Approved amount: ₹${approvedAmount}. Notes: ${notes ?? ''}`,
          }),
        },
        include: this.refundInclude,
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'refund',
        entityId: id,
        summary: `Approved refund ${existing.displayCode ?? existing.id} for ₹${approvedAmount} by ${name} at ${now.toISOString()}`,
        before: { workflowStatus: existing.workflowStatus, amount: dec(existing.amount) },
        after: {
          workflowStatus: row.workflowStatus,
          amount: approvedAmount,
          approvedBy: name,
          approvedAt: now.toISOString(),
        },
      });
      return row;
    });

    return this.toRefundDto(updated as RefundRow);
  }

  async rejectRefund(id: string, actorId: string, reason: string) {
    return this.updateRefundWorkflow(id, actorId, (row, now, actor) => {
      if (['completed', 'rejected'].includes(row.workflowStatus)) {
        throw new FinanceConflictError(`Cannot reject from status ${row.workflowStatus}`);
      }
      // A PROCESSING refund has its amount reserved and may already be with
      // the provider; flipping it to FAILED here would strand that reservation.
      if (row.status === 'PROCESSING' || row.status === 'SUCCEEDED') {
        throw new FinanceConflictError(
          `A refund that is ${row.status} with the provider cannot be rejected`,
        );
      }
      const name = actor;
      return {
        data: {
          workflowStatus: 'rejected',
          reviewedBy: name,
          reviewedAt: now,
          adminNotes: reason,
          status: 'FAILED',
        },
        summary: `Rejected refund ${row.displayCode ?? row.id}`,
        event: {
          action: 'Refund Rejected',
          actor: name,
          timestamp: now.toISOString(),
          notes: reason,
        },
      };
    });
  }

  private async markFailedAfterProviderRejection(id: string, actorId: string, reason: string) {
    const actor = actorLabel(await this.adminName(actorId));
    const now = new Date();
    const existing = await this.client.refund.findUnique({ where: { id } });
    if (!existing) return;
    await this.client.$transaction(async (tx) => {
      await tx.refund.update({
        where: { id },
        data: {
          workflowStatus: 'failed',
          failureReason: reason,
          failedAt: existing.failedAt ?? now,
          timeline: appendTimeline(existing.timeline, {
            action: 'Refund Dispatch Failed',
            actor,
            timestamp: now.toISOString(),
            notes: reason,
          }),
        },
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'refund',
        entityId: id,
        summary: `Refund ${existing.displayCode ?? existing.id} failed during processing: ${reason}`,
        before: { workflowStatus: existing.workflowStatus, gatewayStatus: existing.status },
        after: { workflowStatus: 'failed', gatewayStatus: 'FAILED', failureReason: reason },
      });
    });
  }

  async markRefundProcessing(id: string, actorId: string) {
    const name = actorLabel(await this.adminName(actorId));
    const now = new Date();

    const preState = await this.db.transactionManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "refunds" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new FinanceNotFoundError('Refund was not found');

      const row = await tx.refund.findUniqueOrThrow({
        where: { id },
        include: { transaction: { include: { intent: true, refunds: true } } },
      });
      if (row.workflowStatus === 'rejected') {
        throw new FinanceConflictError('Rejected refunds cannot be processed');
      }
      if (row.workflowStatus === 'completed') {
        throw new FinanceConflictError('Refund has already been completed');
      }
      if (!['approved', 'processing'].includes(row.workflowStatus)) {
        throw new FinanceConflictError(
          `Refund must be approved before processing (current status: ${row.workflowStatus})`,
        );
      }
      if (row.status !== 'SUCCEEDED' && row.transaction) {
        const txnState = this.refundTransactionState(row.transaction as RefundRow['transaction']);
        if (!txnState.isGatewayRefundable) {
          throw new FinanceConflictError(
            'Only captured non-ride gateway transactions (subscriptions & wallet recharges) can be dispatched to the gateway',
          );
        }
      }

      await tx.refund.update({
        where: { id },
        data: {
          workflowStatus: 'processing',
          processedBy: name,
          timeline: appendTimeline(row.timeline, {
            action: 'Refund Processing',
            actor: name,
            timestamp: now.toISOString(),
          }),
        },
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'refund',
        entityId: id,
        summary: `Refund ${row.displayCode ?? row.id} marked processing by ${name}`,
        before: { workflowStatus: row.workflowStatus },
        after: { workflowStatus: 'processing', processedBy: name },
      });
      return row;
    });

    if (preState.status !== 'SUCCEEDED') {
      await this.refundService.processPendingRefund(id);
      const refreshed = await this.client.refund.findUnique({ where: { id } });
      if (refreshed?.status === 'FAILED') {
        await this.markFailedAfterProviderRejection(
          id,
          actorId,
          refreshed.failureReason ?? refreshed.lastDispatchError ?? 'Gateway rejected refund',
        );
      } else if (refreshed?.status === 'SUCCEEDED' && refreshed.workflowStatus !== 'completed') {
        return this.markRefundCompleted(id, actorId);
      }
    }
    return this.getRefund(id);
  }

  async markRefundCompleted(id: string, actorId: string, notes?: string) {
    const preCheck = await this.db.transactionManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "refunds" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new FinanceNotFoundError('Refund was not found');

      const row = await tx.refund.findUniqueOrThrow({ where: { id } });
      if (row.workflowStatus === 'rejected') {
        throw new FinanceConflictError('Rejected refunds cannot be processed');
      }
      if (row.workflowStatus === 'completed') {
        throw new FinanceConflictError('Refund has already been completed');
      }
      if (!['approved', 'processing'].includes(row.workflowStatus)) {
        throw new FinanceConflictError(
          `Refund must be approved before completion (current status: ${row.workflowStatus})`,
        );
      }
      return row;
    });

    if (preCheck.status !== 'SUCCEEDED') {
      await this.refundService.processPendingRefund(id);
      // The provider may not have answered yet (timeout, 5xx, still pending).
      // Completion records a confirmed refund; it never assumes one.
      const settled = await this.client.refund.findUnique({ where: { id } });
      if (settled?.status === 'FAILED') {
        const failReason =
          settled.failureReason ?? settled.lastDispatchError ?? 'Gateway rejected refund';
        await this.markFailedAfterProviderRejection(id, actorId, failReason);
        throw new FinanceConflictError(`Refund dispatch failed: ${failReason}`);
      }
      if (settled?.status !== 'SUCCEEDED') {
        throw new FinanceConflictError(
          `Refund is ${settled?.status ?? 'missing'}; it can only be completed once the provider confirms it`,
        );
      }
    }

    return this.updateRefundWorkflow(id, actorId, (current, now, actor) => {
      if (current.workflowStatus === 'completed') {
        throw new FinanceConflictError('Refund has already been completed');
      }
      const name = actor;
      return {
        data: {
          workflowStatus: 'completed',
          processedBy: name,
          completedAt: current.completedAt ?? now,
          adminNotes: notes ?? current.adminNotes,
        },
        summary: `Completed refund ${current.displayCode ?? current.id}`,
        event: {
          action: 'Refund Completed',
          actor: name,
          timestamp: now.toISOString(),
          ...(notes ? { notes } : {}),
        },
      };
    });
  }

  async retryRefund(id: string, actorId: string, notes?: string) {
    const name = actorLabel(await this.adminName(actorId));
    const now = new Date();

    await this.db.transactionManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "refunds" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new FinanceNotFoundError('Refund was not found');

      const existing = await tx.refund.findUniqueOrThrow({ where: { id } });
      if (existing.workflowStatus === 'rejected') {
        throw new FinanceConflictError('Rejected refunds cannot be retried');
      }
      if (existing.workflowStatus === 'completed' || existing.status === 'SUCCEEDED') {
        throw new FinanceConflictError('Succeeded refunds cannot be retried');
      }
      if (existing.workflowStatus === 'requested' || existing.workflowStatus === 'under_review') {
        throw new FinanceConflictError('Refund must be approved before retrying');
      }
      if (existing.status === 'PROCESSING') {
        throw new FinanceConflictError(
          'Refund is currently processing with the gateway and cannot be re-dispatched yet',
        );
      }

      await tx.refund.update({
        where: { id },
        data: {
          status: 'PENDING',
          workflowStatus: 'processing',
          idempotencyKey: `admin-refund-retry-${randomUUID()}`,
          processedBy: name,
          failedAt: null,
          failureReason: null,
          lastDispatchError: null,
          ...(notes ? { adminNotes: notes } : {}),
          timeline: appendTimeline(existing.timeline, {
            action: 'Refund Retry Initiated',
            actor: name,
            timestamp: now.toISOString(),
            ...(notes ? { notes } : {}),
          }),
        },
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'refund',
        entityId: id,
        summary: `Retried failed refund ${existing.displayCode ?? existing.id} by ${name}`,
        before: { workflowStatus: existing.workflowStatus, gatewayStatus: existing.status },
        after: { workflowStatus: 'processing', gatewayStatus: 'PENDING' },
      });
    });

    await this.refundService.processPendingRefund(id);
    const refreshed = await this.client.refund.findUnique({ where: { id } });
    if (refreshed?.status === 'FAILED') {
      await this.markFailedAfterProviderRejection(
        id,
        actorId,
        refreshed.failureReason ?? refreshed.lastDispatchError ?? 'Gateway rejected refund retry',
      );
    } else if (refreshed?.status === 'SUCCEEDED') {
      if (refreshed.workflowStatus !== 'completed') {
        return this.markRefundCompleted(id, actorId, notes);
      }
      return this.getRefund(id);
    }
    return this.getRefund(id);
  }

  // ─── Settlements ──────────────────────────────────────────────────────────

  private toDriverSettlementDto(s: BatchRow['settlements'][number]) {
    const name = s.driver.profile?.fullLegalName ?? displayName(s.driver.user?.profile, s.driverId);
    const gross = dec(s.grossEarnings);
    const commission = dec(s.commission);
    const adjustments = dec(s.adjustments);
    const refundAdjustments = adjustments < 0 ? Math.abs(adjustments) : 0;
    const bonuses = adjustments > 0 ? adjustments : 0;
    const commissionPercent = gross > 0 ? Math.round((commission / gross) * 1000) / 10 : 0;
    const walletBalance = dec(s.driver.wallet?.balance);
    const lockedBalance = dec(s.driver.wallet?.lockedBalance);
    const availableWalletBalance = Math.max(
      0,
      Math.round((walletBalance - lockedBalance) * 100) / 100,
    );
    const primaryBank =
      s.driver.bankAccounts?.find((b) => b.payoutEnabled) ?? s.driver.bankAccounts?.[0] ?? null;
    const activePayout =
      s.payouts?.find((p) => p.status === 'INITIATED' || p.status === 'COMPLETED') ??
      s.payouts?.[0] ??
      null;

    return {
      settlementId: s.id,
      driverId: s.driverId,
      driverName: name,
      totalTrips: s.driver.totalRides ?? 0,
      grossEarnings: gross,
      commissionAmount: commission,
      commissionPercent,
      refundAdjustments,
      penalties: 0,
      bonuses,
      incentives: 0,
      netPayable: dec(s.netPayable),
      walletBalance,
      availableWalletBalance,
      commissionWalletBalance: dec(s.driver.commissionWallet?.balance),
      status: mapSettlementDriverStatus(s.status),
      settlementStatus: s.status,
      bankAccount: primaryBank
        ? {
            id: primaryBank.id,
            bankName: primaryBank.bankName ?? 'Bank Account',
            accountHolderName: primaryBank.accountHolderName ?? name,
            ifscCode: primaryBank.ifscCode ?? '',
            last4: primaryBank.accountNumberLast4 ?? null,
            payoutEnabled: primaryBank.payoutEnabled,
            verificationStatus: primaryBank.verificationStatus,
          }
        : null,
      payout: activePayout
        ? {
            id: activePayout.id,
            status: activePayout.status,
            amount: dec(activePayout.amount),
            externalReference: activePayout.externalReference,
            failureReason: activePayout.failureReason,
            initiatedAt: activePayout.initiatedAt.toISOString(),
            completedAt: activePayout.completedAt?.toISOString() ?? null,
          }
        : null,
    };
  }

  private toBatchDto(row: BatchRow) {
    return {
      id: row.id,
      batchNumber: row.batchNumber,
      periodStart: isoDate(row.periodStart),
      periodEnd: isoDate(row.periodEnd),
      totalDrivers: row.totalDrivers,
      totalGrossAmount: dec(row.totalGrossAmount),
      totalCommission: dec(row.totalCommission),
      totalRefundAdjustments: dec(row.totalRefundAdjustments),
      totalPenalties: dec(row.totalPenalties),
      totalBonuses: dec(row.totalBonuses),
      totalNetPayable: dec(row.totalNetPayable),
      status: row.status,
      generatedBy: row.generatedBy,
      processedAt: row.processedAt?.toISOString(),
      completedAt: row.completedAt?.toISOString(),
      drivers: row.settlements.map((s) => this.toDriverSettlementDto(s)),
      adjustments: [] as Array<{
        id: string;
        driverId: string;
        driverName: string;
        type: 'deduction' | 'addition';
        reason: string;
        amount: number;
        appliedAt: string;
      }>,
      timeline: asTimeline(row.timeline),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private batchInclude = {
    settlements: {
      include: {
        payouts: {
          orderBy: { initiatedAt: 'desc' },
        },
        driver: {
          include: {
            profile: true,
            wallet: true,
            commissionWallet: true,
            bankAccounts: {
              where: { isActive: true },
              orderBy: [{ isDefault: 'desc' }, { payoutEnabled: 'desc' }, { createdAt: 'desc' }],
            },
            user: { include: { profile: true } },
          },
        },
      },
    },
  } satisfies Prisma.SettlementBatchInclude;

  async listSettlements(query: ListSettlementsQuery) {
    const where: Prisma.SettlementBatchWhereInput = {};
    if (query.status && query.status !== 'all') where.status = query.status;
    if (query.search) {
      const s = query.search;
      where.OR = [
        { batchNumber: { contains: s, mode: 'insensitive' } },
        { status: { contains: s, mode: 'insensitive' } },
        { generatedBy: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [rows, totalCount] = await Promise.all([
      this.client.settlementBatch.findMany({
        where,
        include: this.batchInclude,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.client.settlementBatch.count({ where }),
    ]);

    return {
      data: rows.map((r) => this.toBatchDto(r as BatchRow)),
      meta: pageMeta(query.page, query.limit, totalCount),
    };
  }

  async getSettlement(id: string) {
    const row = await this.client.settlementBatch.findUnique({
      where: { id },
      include: this.batchInclude,
    });
    if (!row) throw new FinanceNotFoundError('Settlement batch was not found');
    return this.toBatchDto(row as BatchRow);
  }

  async getSettlementDrivers(id: string) {
    const batch = await this.getSettlement(id);
    return batch.drivers;
  }

  /// Two consistency boundaries, both closed:
  ///
  /// - Each driver's settlement row, wallet credit and audit row commit together
  ///   (`SettlementService.calculateSettlement` with the actor), so no credit exists
  ///   without its record. Nothing here calls a provider; it is all ledger.
  /// - If any driver's settlement rolled back, no batch is made: the request fails and a
  ///   retry settles only who is missing (per-driver settlement is idempotent on its
  ///   unique key), so nobody is credited twice and the batch, once made, is complete.
  ///
  /// The batch is created under an advisory lock and re-checked inside it, so concurrent
  /// requests for one period produce one batch and one audit row — and batch numbers,
  /// derived from a count, cannot collide.
  async generateSettlement(body: GenerateSettlementBody, actor: AuditActor) {
    if (body.periodEnd < body.periodStart) {
      throw new FinanceConflictError('periodEnd must be on or after periodStart');
    }

    const selectedDriverIds =
      body.driverIds && body.driverIds.length > 0 ? Array.from(new Set(body.driverIds)) : undefined;

    if (!selectedDriverIds) {
      const existing = await this.client.settlementBatch.findFirst({
        where: { periodStart: body.periodStart, periodEnd: body.periodEnd },
        include: this.batchInclude,
      });
      if (existing) return this.toBatchDto(existing as BatchRow);
    }

    const { failed } = await this.settlementService.calculateSettlementsForPeriod(
      body.periodStart,
      body.periodEnd,
      actor,
      selectedDriverIds,
    );
    if (failed.length > 0) {
      throw new FinanceConflictError(
        `Settlement incomplete: ${failed.length} driver(s) could not be settled, so no batch was created. Retry to finish — drivers already settled are not settled again.`,
      );
    }

    const label = actorLabel(await this.adminName(actor.actorId));
    const batch = await this.db.transactionManager.execute(async (tx) => {
      await lockForAuditKey(tx, 'settlement_batches');
      if (!selectedDriverIds) {
        const already = await tx.settlementBatch.findFirst({
          where: { periodStart: body.periodStart, periodEnd: body.periodEnd },
          include: this.batchInclude,
        });
        if (already) return already;
      }

      const settlements = await tx.driverSettlement.findMany({
        where: {
          periodStart: body.periodStart,
          periodEnd: body.periodEnd,
          settlementBatchId: null,
          ...(selectedDriverIds ? { driverId: { in: selectedDriverIds } } : {}),
        },
      });
      const now = new Date();
      const count = await tx.settlementBatch.count();
      const batchNumber = `SET-${now.getFullYear()}-${1000 + count + 1}`;

      let totalGross = new Decimal(0);
      let totalCommission = new Decimal(0);
      let totalRefundAdj = new Decimal(0);
      let totalBonuses = new Decimal(0);
      let totalNet = new Decimal(0);
      for (const s of settlements) {
        totalGross = totalGross.add(s.grossEarnings);
        totalCommission = totalCommission.add(s.commission);
        totalNet = totalNet.add(s.netPayable);
        if (s.adjustments.lt(0)) totalRefundAdj = totalRefundAdj.add(s.adjustments.abs());
        if (s.adjustments.gt(0)) totalBonuses = totalBonuses.add(s.adjustments);
      }

      const timeline: TimelineEvent[] = [
        {
          action: 'Settlement Generated',
          actor: label,
          timestamp: now.toISOString(),
          notes: `Period: ${isoDate(body.periodStart)} → ${isoDate(body.periodEnd)}. ${settlements.length} drivers, ₹${totalNet.toFixed(2)} net payable.`,
        },
      ];

      const created = await tx.settlementBatch.create({
        data: {
          batchNumber,
          periodStart: body.periodStart,
          periodEnd: body.periodEnd,
          status: 'draft',
          generatedBy: label,
          totalDrivers: settlements.length,
          totalGrossAmount: totalGross,
          totalCommission,
          totalRefundAdjustments: totalRefundAdj,
          totalPenalties: 0,
          totalBonuses,
          totalNetPayable: totalNet,
          timeline: timeline as unknown as Prisma.InputJsonValue,
        },
      });

      if (settlements.length > 0) {
        await tx.driverSettlement.updateMany({
          where: { id: { in: settlements.map((s) => s.id) } },
          data: { settlementBatchId: created.id },
        });
      }

      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'settlement',
        entityId: created.id,
        summary: `Generated settlement batch ${batchNumber}`,
        after: {
          batchNumber,
          periodStart: isoDate(body.periodStart),
          periodEnd: isoDate(body.periodEnd),
          totalDrivers: settlements.length,
          totalNetPayable: totalNet.toFixed(2),
        },
        result: 'SUCCESS',
      });

      return tx.settlementBatch.findUniqueOrThrow({
        where: { id: created.id },
        include: this.batchInclude,
      });
    });

    return this.toBatchDto(batch as BatchRow);
  }

  async updateSettlementStatus(id: string, body: SettlementStatusBody, actorId: string) {
    const actor = actorLabel(await this.adminName(actorId));
    const now = new Date();
    const actionMap: Record<string, string> = {
      pending: 'Settlement Approved for Processing',
      processing: 'Settlement Processing Started',
      completed: 'Settlement Completed',
      failed: 'Settlement Failed',
      draft: 'Settlement Reverted to Draft',
    };

    const updated = await this.db.transactionManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "settlement_batches" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new FinanceNotFoundError('Settlement batch was not found');

      const existing = await tx.settlementBatch.findUniqueOrThrow({
        where: { id },
        include: this.batchInclude,
      });

      if (['completed', 'failed'].includes(existing.status) && existing.status !== body.status) {
        throw new FinanceConflictError(
          `Settlement batch ${existing.batchNumber} is already ${existing.status} and cannot transition to ${body.status}`,
        );
      }

      if (body.status === 'failed' || body.status === 'draft') {
        const initiatedPayoutCount = await tx.driverPayout.count({
          where: {
            settlement: { settlementBatchId: id },
            status: 'INITIATED',
          },
        });
        if (initiatedPayoutCount > 0) {
          throw new FinanceConflictError(
            `Cannot change settlement batch status to ${body.status} while ${initiatedPayoutCount} driver payout(s) are INITIATED`,
          );
        }
      }

      const data: Prisma.SettlementBatchUpdateInput = {
        status: body.status,
        timeline: appendTimeline(existing.timeline, {
          action: actionMap[body.status] ?? `Status changed to ${body.status}`,
          actor,
          timestamp: now.toISOString(),
        }),
      };
      if (body.status === 'processing') data.processedAt = existing.processedAt ?? now;
      if (body.status === 'completed') data.completedAt = existing.completedAt ?? now;

      const batch = await tx.settlementBatch.update({
        where: { id },
        data,
        include: this.batchInclude,
      });

      const driverStatus: SettlementStatus | null =
        body.status === 'failed'
          ? 'FAILED'
          : body.status === 'processing'
            ? 'PROCESSING'
            : body.status === 'pending'
              ? 'APPROVED'
              : body.status === 'draft'
                ? 'PENDING'
                : null;

      if (driverStatus !== null) {
        await tx.driverSettlement.updateMany({
          where: { settlementBatchId: id, status: { not: 'PAID' } },
          data: { status: driverStatus },
        });
      }

      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'settlement',
        entityId: id,
        summary: `Settlement batch ${existing.batchNumber} → ${body.status}`,
        before: { status: existing.status },
        after: { status: body.status },
      });

      return tx.settlementBatch.findUniqueOrThrow({
        where: { id: batch.id },
        include: this.batchInclude,
      });
    });

    return this.toBatchDto(updated as BatchRow);
  }

  async searchDrivers(q: string) {
    const drivers = await this.client.driver.findMany({
      where: {
        deletedAt: null,
        OR: [
          { driverCode: { contains: q, mode: 'insensitive' } },
          { profile: { fullLegalName: { contains: q, mode: 'insensitive' } } },
          { user: { phoneNumber: { contains: q } } },
        ],
      },
      take: 20,
      include: {
        profile: true,
        user: { include: { profile: true } },
      },
    });

    return drivers.map((d) => ({
      driverId: d.id,
      driverName: d.profile?.fullLegalName ?? displayName(d.user.profile, d.driverCode),
    }));
  }

  // ─── Commission Earned Ledger List (FIN-05) ───────────────────────────────

  async listCommissions(query: ListFinanceCommissionsQuery) {
    const where: Prisma.PaymentLedgerEntryWhereInput = {
      account: LEDGER_ACCOUNTS.PLATFORM_COMMISSION,
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: query.from } : {}),
              ...(query.to ? { lte: query.to } : {}),
            },
          }
        : {}),
      ...(query.search
        ? {
            OR: [
              { description: { contains: query.search, mode: 'insensitive' } },
              { referenceType: { contains: query.search, mode: 'insensitive' } },
              ...(query.search.length === 36
                ? [{ referenceId: query.search }, { entryGroup: query.search }]
                : []),
            ],
          }
        : {}),
    };

    const [summary, ledgerRows, totalCount] = await Promise.all([
      this.aggregateCommissionSummary(query.from, query.to),
      this.client.paymentLedgerEntry.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.client.paymentLedgerEntry.count({ where }),
    ]);

    const directRideIds = ledgerRows
      .filter((r) => r.referenceType === 'RIDE' && Boolean(r.referenceId))
      .map((r) => r.referenceId!);
    const failureIds = ledgerRows
      .filter((r) => r.referenceType === 'COLLECTION_FAILURE' && Boolean(r.referenceId))
      .map((r) => r.referenceId!);
    const failureRows =
      failureIds.length && this.client.commissionCollectionFailure?.findMany
        ? await this.client.commissionCollectionFailure.findMany({
            where: { id: { in: failureIds } },
            select: { id: true, rideId: true },
          })
        : [];
    const rideIdByFailureId = new Map(failureRows.map((f) => [f.id, f.rideId]));
    const rideIds = Array.from(new Set([...directRideIds, ...failureRows.map((f) => f.rideId)]));
    const rides = rideIds.length
      ? await this.client.ride.findMany({
          where: { id: { in: rideIds } },
          select: {
            id: true,
            rideCode: true,
            status: true,
            completedAt: true,
            fare: { select: { totalFare: true, platformCommission: true } },
            driver: {
              select: {
                id: true,
                driverCode: true,
                profile: { select: { fullLegalName: true } },
                user: {
                  select: {
                    phoneNumber: true,
                    profile: { select: { firstName: true, lastName: true } },
                  },
                },
              },
            },
          },
        })
      : [];
    const rideById = new Map(rides.map((r) => [r.id, r]));

    return {
      summary,
      data: ledgerRows.map((entry) => {
        const resolvedRideId =
          entry.referenceType === 'COLLECTION_FAILURE' && entry.referenceId
            ? rideIdByFailureId.get(entry.referenceId)
            : entry.referenceType === 'RIDE'
              ? (entry.referenceId ?? undefined)
              : undefined;
        const linkedRide = resolvedRideId ? rideById.get(resolvedRideId) : undefined;
        const rawAmount = dec(entry.amount);
        const signedCommission = entry.direction === 'CREDIT' ? rawAmount : -rawAmount;
        const driverName = linkedRide?.driver
          ? (linkedRide.driver.profile?.fullLegalName ??
            displayName(linkedRide.driver.user?.profile, linkedRide.driver.driverCode))
          : undefined;
        return {
          id: entry.id,
          entryGroup: entry.entryGroup,
          direction: entry.direction,
          commissionAmount: signedCommission,
          grossFare: linkedRide?.fare ? dec(linkedRide.fare.totalFare) : null,
          referenceType: entry.referenceType ?? 'LEDGER',
          referenceId: entry.referenceId ?? undefined,
          rideId: linkedRide?.id,
          rideCode: linkedRide?.rideCode,
          driverId: linkedRide?.driver?.id,
          driverCode: linkedRide?.driver?.driverCode,
          driverName,
          description: entry.description ?? 'Platform commission entry',
          createdAt: entry.createdAt.toISOString(),
        };
      }),
      meta: pageMeta(query.page, query.limit, totalCount),
    };
  }

  // ─── GST Ledger & Unposted Ride Tax List (FIN-06) ─────────────────────────

  async listGstRecords(query: ListFinanceGstQuery) {
    const summary = await this.aggregateGstSummary(query.from, query.to);

    const pleFrom = query.from ? Prisma.sql`AND ple."created_at" >= ${query.from}` : Prisma.empty;
    const pleTo = query.to ? Prisma.sql`AND ple."created_at" <= ${query.to}` : Prisma.empty;
    const rideFrom = query.from
      ? Prisma.sql`AND COALESCE(r."completed_at", r."created_at") >= ${query.from}`
      : Prisma.empty;
    const rideTo = query.to
      ? Prisma.sql`AND COALESCE(r."completed_at", r."created_at") <= ${query.to}`
      : Prisma.empty;

    const searchLike = query.search ? `%${query.search}%` : null;

    type GstUnionRow = {
      id: string;
      source: 'ledger' | 'unposted_ride_fare';
      gst_amount: Prisma.Decimal;
      gross_fare: Prisma.Decimal | null;
      reference_type: string | null;
      reference_id: string | null;
      ride_code: string | null;
      description: string | null;
      event_at: Date;
    };

    const ledgerBranch = Prisma.sql`
      SELECT
        ple."id"::text AS id,
        'ledger'::text AS source,
        CASE WHEN ple."direction" = 'CREDIT' THEN ple."amount" ELSE -ple."amount" END AS gst_amount,
        rf."total_fare" AS gross_fare,
        ple."reference_type" AS reference_type,
        ple."reference_id"::text AS reference_id,
        r."ride_code" AS ride_code,
        COALESCE(ple."description", 'Tax payable ledger entry') AS description,
        ple."created_at" AS event_at
      FROM "payment_ledger_entries" ple
      LEFT JOIN "rides" r ON ple."reference_type" = 'RIDE' AND r."id" = ple."reference_id"
      LEFT JOIN "ride_fares" rf ON rf."ride_id" = r."id"
      WHERE ple."account" = ${LEDGER_ACCOUNTS.TAX_PAYABLE}
        ${pleFrom}
        ${pleTo}
        ${
          searchLike
            ? Prisma.sql`AND (
                COALESCE(r."ride_code", '') ILIKE ${searchLike}
                OR COALESCE(ple."description", '') ILIKE ${searchLike}
                OR COALESCE(ple."reference_id"::text, '') ILIKE ${searchLike}
              )`
            : Prisma.empty
        }
    `;

    const unpostedBranch = Prisma.sql`
      SELECT
        r."id"::text AS id,
        'unposted_ride_fare'::text AS source,
        COALESCE(rf."tax_amount", 0) AS gst_amount,
        rf."total_fare" AS gross_fare,
        'RIDE'::text AS reference_type,
        r."id"::text AS reference_id,
        r."ride_code" AS ride_code,
        'Completed ride passenger GST (unposted to ledger)'::text AS description,
        COALESCE(r."completed_at", r."created_at") AS event_at
      FROM "rides" r
      INNER JOIN "ride_fares" rf ON rf."ride_id" = r."id"
      WHERE r."status" = 'COMPLETED'::"RideStatus"
        ${rideFrom}
        ${rideTo}
        AND COALESCE(rf."tax_amount", 0) > 0
        AND NOT EXISTS (
          SELECT 1 FROM "payment_ledger_entries" ple
          WHERE ple."account" = ${LEDGER_ACCOUNTS.TAX_PAYABLE}
            AND ple."reference_type" = 'RIDE'
            AND ple."reference_id" = r."id"
        )
        AND NOT EXISTS (
          SELECT 1 FROM "ride_settlement_steps" rss
          WHERE rss."ride_id" = r."id"
            AND rss."step_type" = 'PASSENGER_GST_LIABILITY'
            AND rss."status" IN ('SKIPPED_DRIVER_LIABLE', 'SKIPPED_GRANDFATHERED_SUBSCRIPTION', 'SKIPPED_DISABLED')
        )
        ${
          searchLike
            ? Prisma.sql`AND (
                COALESCE(r."ride_code", '') ILIKE ${searchLike}
                OR r."id"::text ILIKE ${searchLike}
              )`
            : Prisma.empty
        }
    `;

    const unionSql =
      query.source === 'ledger'
        ? ledgerBranch
        : query.source === 'unposted'
          ? unpostedBranch
          : Prisma.sql`${ledgerBranch} UNION ALL ${unpostedBranch}`;

    const offset = (query.page - 1) * query.limit;
    const [countRows, items] = await Promise.all([
      this.client.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*) AS total FROM (${unionSql}) AS gst_rows
      `,
      this.client.$queryRaw<GstUnionRow[]>`
        SELECT * FROM (${unionSql}) AS gst_rows
        ORDER BY gst_rows.event_at DESC
        LIMIT ${query.limit} OFFSET ${offset}
      `,
    ]);

    const totalCount = Number(countRows[0]?.total ?? 0n);

    return {
      summary,
      data: items.map((item) => ({
        id: item.id,
        source: item.source,
        gstAmount: dec(item.gst_amount),
        grossFare: item.gross_fare != null ? dec(item.gross_fare) : null,
        referenceType: item.reference_type ?? 'LEDGER',
        referenceId: item.reference_id ?? undefined,
        rideCode: item.ride_code ?? undefined,
        description: item.description ?? 'GST record',
        createdAt: item.event_at.toISOString(),
      })),
      meta: pageMeta(query.page, query.limit, totalCount),
    };
  }

  // ─── Driver Wallet Balances List (FIN-08) ─────────────────────────────────

  async listDriverWallets(query: ListDriverWalletsQuery) {
    const searchLike = query.search ? `%${query.search}%` : null;
    const searchSql = searchLike
      ? Prisma.sql`AND (
          d."driver_code" ILIKE ${searchLike}
          OR d."id"::text ILIKE ${searchLike}
          OR COALESCE(dp."full_legal_name", '') ILIKE ${searchLike}
          OR COALESCE(up."first_name", '') ILIKE ${searchLike}
          OR COALESCE(up."last_name", '') ILIKE ${searchLike}
          OR COALESCE(u."phone_number", '') ILIKE ${searchLike}
        )`
      : Prisma.empty;

    const statusSql =
      query.status === 'locked'
        ? Prisma.sql`AND dw."locked_balance" > 0`
        : query.status === 'zero'
          ? Prisma.sql`AND (dw."balance" - dw."locked_balance") <= 0`
          : query.status === 'active'
            ? Prisma.sql`AND (dw."balance" - dw."locked_balance") > 0`
            : Prisma.empty;

    const offset = (query.page - 1) * query.limit;

    type WalletSqlRow = {
      wallet_id: string;
      driver_id: string;
      driver_code: string;
      driver_name: string | null;
      first_name: string | null;
      last_name: string | null;
      phone_number: string;
      driver_status: string;
      balance: Prisma.Decimal;
      locked_balance: Prisma.Decimal;
      available_balance: Prisma.Decimal;
      currency: string;
      last_transaction_at: Date | null;
      pending_withdrawals: bigint;
      initiated_payouts: bigint;
    };

    const [summary, countRows, rows] = await Promise.all([
      this.aggregateDriverWalletSummary(),
      this.client.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*) AS total
        FROM "driver_wallets" dw
        INNER JOIN "drivers" d ON d."id" = dw."driver_id"
        INNER JOIN "users" u ON u."id" = d."user_id"
        LEFT JOIN "driver_profiles" dp ON dp."driver_id" = d."id"
        LEFT JOIN "user_profiles" up ON up."user_id" = u."id"
        WHERE d."deleted_at" IS NULL
          ${searchSql}
          ${statusSql}
      `,
      this.client.$queryRaw<WalletSqlRow[]>`
        SELECT
          dw."id"::text AS wallet_id,
          d."id"::text AS driver_id,
          d."driver_code" AS driver_code,
          dp."full_legal_name" AS driver_name,
          up."first_name" AS first_name,
          up."last_name" AS last_name,
          u."phone_number" AS phone_number,
          d."status"::text AS driver_status,
          dw."balance" AS balance,
          dw."locked_balance" AS locked_balance,
          GREATEST(0, dw."balance" - dw."locked_balance") AS available_balance,
          dw."currency" AS currency,
          dw."last_transaction_at" AS last_transaction_at,
          (
            SELECT COUNT(*) FROM "withdrawal_requests" wr
            WHERE wr."driver_id" = d."id" AND wr."status" IN ('REQUESTED', 'APPROVED', 'PROCESSING')
          ) AS pending_withdrawals,
          (
            SELECT COUNT(*) FROM "driver_payouts" p
            WHERE p."driver_id" = d."id" AND p."status" = 'INITIATED'
          ) AS initiated_payouts
        FROM "driver_wallets" dw
        INNER JOIN "drivers" d ON d."id" = dw."driver_id"
        INNER JOIN "users" u ON u."id" = d."user_id"
        LEFT JOIN "driver_profiles" dp ON dp."driver_id" = d."id"
        LEFT JOIN "user_profiles" up ON up."user_id" = u."id"
        WHERE d."deleted_at" IS NULL
          ${searchSql}
          ${statusSql}
        ORDER BY available_balance DESC, dw."last_transaction_at" DESC NULLS LAST
        LIMIT ${query.limit} OFFSET ${offset}
      `,
    ]);

    const totalCount = Number(countRows[0]?.total ?? 0n);

    return {
      summary,
      data: rows.map((row) => {
        const balance = dec(row.balance);
        const lockedBalance = dec(row.locked_balance);
        const availableBalance = dec(row.available_balance);
        const fullName =
          row.driver_name ||
          [row.first_name, row.last_name].filter(Boolean).join(' ') ||
          row.driver_code;
        const pendingWithdrawals = Number(row.pending_withdrawals ?? 0n);
        const initiatedPayouts = Number(row.initiated_payouts ?? 0n);
        const walletStatus =
          lockedBalance > 0 ? 'LOCKED_HOLD' : availableBalance > 0 ? 'ACTIVE' : 'ZERO_BALANCE';

        return {
          walletId: row.wallet_id,
          driverId: row.driver_id,
          driverCode: row.driver_code,
          driverName: fullName,
          phoneNumber: row.phone_number,
          driverStatus: row.driver_status,
          walletStatus,
          balance,
          lockedBalance,
          availableBalance,
          pendingWithdrawals,
          initiatedPayouts,
          currency: row.currency,
          lastTransactionAt: row.last_transaction_at?.toISOString() ?? null,
        };
      }),
      meta: pageMeta(query.page, query.limit, totalCount),
    };
  }

  async getDriverLedger(driverId: string) {
    const driver = await this.client.driver.findUnique({
      where: { id: driverId },
      include: { profile: true, user: { include: { profile: true } } },
    });
    if (!driver) throw new FinanceNotFoundError('Driver was not found');

    const name =
      driver.profile?.fullLegalName ?? displayName(driver.user.profile, driver.driverCode);

    const [walletRows, commissionRows] = await Promise.all([
      this.client.driverWalletTransaction.findMany({
        where: { driverId },
        orderBy: { createdAt: 'desc' },
        take: 150,
      }),
      this.client.driverCommissionWalletTransaction.findMany({
        where: { driverId },
        orderBy: { createdAt: 'desc' },
        take: 150,
      }),
    ]);

    const earningsEntries = walletRows.map((r) => {
      const amount = dec(r.amount);
      const isDebit = ['PENALTY', 'WITHDRAWAL', 'REFUND'].includes(r.txnType);
      return {
        id: r.id,
        driverId,
        driverName: name,
        walletKind: 'earnings' as const,
        type: mapWalletTxnType(r.txnType),
        description: r.description ?? r.txnType,
        amount: isDebit ? -Math.abs(amount) : Math.abs(amount),
        rideId: r.referenceType === 'RIDE' ? (r.referenceId ?? undefined) : undefined,
        settlementBatchId:
          r.referenceType === 'SETTLEMENT' ? (r.referenceId ?? undefined) : undefined,
        balance: dec(r.balanceAfter),
        entryDate: r.createdAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.createdAt.toISOString(),
      };
    });

    const commissionEntries = commissionRows.map((r) => {
      const amount = dec(r.amount);
      const isDebit = [
        'RIDE_COMMISSION',
        'RIDE_GST_RECOVERY',
        'GST_RECOVERY',
        'ADMIN_DEBIT',
        'REFUND',
      ].includes(r.txnType);
      return {
        id: r.id,
        driverId,
        driverName: name,
        walletKind: 'commission' as const,
        rawTxnType: r.txnType,
        type: mapCommissionWalletTxnType(r.txnType),
        description: `[Commission Wallet] ${r.description ?? r.txnType}`,
        amount: isDebit ? -Math.abs(amount) : Math.abs(amount),
        rideId: r.rideId ?? undefined,
        settlementBatchId: undefined,
        balance: dec(r.balanceAfter),
        entryDate: r.createdAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.createdAt.toISOString(),
      };
    });

    return [...earningsEntries, ...commissionEntries]
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .slice(0, 200);
  }

  async getDriverFinancialSummary(driverId: string) {
    const driver = await this.client.driver.findUnique({
      where: { id: driverId },
      include: {
        profile: true,
        user: { include: { profile: true } },
        wallet: true,
        commissionWallet: true,
      },
    });
    if (!driver) throw new FinanceNotFoundError('Driver was not found');

    const name =
      driver.profile?.fullLegalName ?? displayName(driver.user.profile, driver.driverCode);

    const [txnSums, activeReservations, openFailures, activeSubscription] = await Promise.all([
      this.client.driverCommissionWalletTransaction.groupBy({
        by: ['txnType'],
        where: { driverId },
        _sum: { amount: true },
      }),
      this.client.driverWalletReservation.findMany({
        where: { driverId, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
        include: {
          ride: { select: { id: true, rideCode: true, status: true } },
        },
      }),
      this.client.commissionCollectionFailure.findMany({
        where: { driverId, status: 'OPEN' },
        orderBy: { createdAt: 'desc' },
        include: {
          ride: { select: { id: true, rideCode: true, completedAt: true } },
        },
      }),
      this.client.driverSubscription.findFirst({
        where: { driverId, status: 'ACTIVE' },
        orderBy: { expiryDate: 'desc' },
        include: { plan: true },
      }),
    ]);

    const sumFor = (types: string[]) =>
      txnSums
        .filter((s) => types.includes(s.txnType))
        .reduce((acc, s) => acc + dec(s._sum.amount), 0);

    const balance = dec(driver.commissionWallet?.balance);
    const reservedBalance = activeReservations.reduce(
      (acc, r) => acc + dec(r.totalReservedAmount),
      0,
    );
    const availableBalance = Math.max(0, Math.round((balance - reservedBalance) * 100) / 100);
    const earningsBalance = dec(driver.wallet?.balance);
    const earningsLocked = dec(driver.wallet?.lockedBalance);

    return {
      driverId: driver.id,
      driverCode: driver.driverCode,
      driverName: name,
      phoneNumber: driver.user.phoneNumber,
      driverStatus: driver.isSuspended ? 'SUSPENDED' : driver.verificationStatus,
      paymentModel: driver.paymentModel,
      pendingPaymentModel: driver.pendingPaymentModel,
      commissionWallet: {
        id: driver.commissionWallet?.id ?? null,
        balance,
        reservedBalance: Math.round(reservedBalance * 100) / 100,
        availableBalance,
        currency: driver.commissionWallet?.currency ?? 'INR',
        lastTransactionAt: driver.commissionWallet?.lastTransactionAt?.toISOString() ?? null,
        canCoverCommission: availableBalance > 0,
        totals: {
          recharged: sumFor(['MANUAL_RECHARGE']),
          commissionDeducted: Math.abs(sumFor(['RIDE_COMMISSION'])),
          gstRecovered: Math.abs(sumFor(['RIDE_GST_RECOVERY', 'GST_RECOVERY'])),
          adminCredited: sumFor(['ADMIN_CREDIT']),
          adminDebited: Math.abs(sumFor(['ADMIN_DEBIT'])),
          refunded: Math.abs(sumFor(['REFUND', 'REFUND_REVERSAL'])),
        },
      },
      earningsWallet: {
        balance: earningsBalance,
        lockedBalance: earningsLocked,
        availableBalance: Math.max(0, Math.round((earningsBalance - earningsLocked) * 100) / 100),
      },
      activeSubscription: activeSubscription
        ? {
            id: activeSubscription.id,
            planId: activeSubscription.planId,
            planName: activeSubscription.plan.name,
            billingPeriod: activeSubscription.plan.billingPeriod,
            price: dec(activeSubscription.plan.price),
            status: activeSubscription.status,
            startDate: activeSubscription.startDate?.toISOString() ?? null,
            expiryDate: activeSubscription.expiryDate?.toISOString() ?? null,
            autoRenew: activeSubscription.autoRenew,
            cancelRequested: activeSubscription.cancelRequested,
          }
        : null,
      openFailuresCount: openFailures.length,
      openFailuresAmount:
        Math.round(openFailures.reduce((acc, f) => acc + dec(f.amount), 0) * 100) / 100,
      openFailures: openFailures.map((f) => ({
        id: f.id,
        rideId: f.rideId,
        rideCode: f.ride.rideCode,
        kind: f.kind,
        amount: dec(f.amount),
        createdAt: f.createdAt.toISOString(),
      })),
      activeReservations: activeReservations.map((r) => ({
        id: r.id,
        rideId: r.rideId,
        rideCode: r.ride.rideCode,
        rideStatus: r.ride.status,
        commissionAmount: dec(r.commissionAmount),
        gstRecoveryAmount: dec(r.gstRecoveryAmount),
        totalReservedAmount: dec(r.totalReservedAmount),
        revision: r.revision,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  async listChargebacks(query: ListChargebacksQuery) {
    const andClauses: Prisma.ChargebackWhereInput[] = [];
    if (query.status && query.status !== 'all') {
      andClauses.push({ status: { equals: query.status, mode: 'insensitive' } });
    }
    if (query.search) {
      const s = query.search;
      andClauses.push({
        OR: [
          { gatewayCaseId: { contains: s, mode: 'insensitive' } },
          { reasonCode: { contains: s, mode: 'insensitive' } },
          { transaction: { gatewayTxnId: { contains: s, mode: 'insensitive' } } },
        ],
      });
    }
    const where: Prisma.ChargebackWhereInput = andClauses.length > 0 ? { AND: andClauses } : {};
    const [rows, totalCount] = await Promise.all([
      this.client.chargeback.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: {
          transaction: {
            include: {
              intent: true,
              user: { include: { profile: true } },
            },
          },
          ride: { select: { id: true, rideCode: true } },
        },
      }),
      this.client.chargeback.count({ where }),
    ]);

    return {
      data: rows.map((c) => ({
        id: c.id,
        transactionId: c.transactionId,
        gatewayTxnId: c.transaction.gatewayTxnId ?? null,
        gateway: c.transaction.gateway ?? null,
        purpose: c.transaction.intent.purpose,
        userId: c.transaction.userId,
        accountHolderName: displayName(c.transaction.user?.profile, c.transaction.userId),
        rideId: c.rideId ?? null,
        rideCode: c.ride?.rideCode ?? null,
        amount: dec(c.amount),
        reasonCode: c.reasonCode ?? null,
        status: c.status,
        gatewayCaseId: c.gatewayCaseId ?? null,
        evidenceDueAt: c.evidenceDueAt?.toISOString() ?? null,
        resolvedAt: c.resolvedAt?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
      })),
      meta: pageMeta(query.page, query.limit, totalCount),
    };
  }

  async getDriverBreakdown(driverId: string, periodStart: Date, periodEnd: Date) {
    const driver = await this.client.driver.findUnique({
      where: { id: driverId },
      include: {
        profile: true,
        wallet: true,
        commissionWallet: true,
        bankAccounts: {
          where: { isActive: true },
          orderBy: [{ isDefault: 'desc' }, { payoutEnabled: 'desc' }, { createdAt: 'desc' }],
        },
        user: { include: { profile: true } },
      },
    });
    if (!driver) throw new FinanceNotFoundError('Driver was not found');

    const settlement = await this.client.driverSettlement.findUnique({
      where: {
        driverId_periodStart_periodEnd: { driverId, periodStart, periodEnd },
      },
      include: {
        payouts: { orderBy: { initiatedAt: 'desc' } },
      },
    });

    const name =
      driver.profile?.fullLegalName ?? displayName(driver.user.profile, driver.driverCode);

    if (settlement) {
      return this.toDriverSettlementDto({
        ...settlement,
        driver: {
          ...driver,
          totalRides: driver.totalRides,
        },
      } as BatchRow['settlements'][number]);
    }

    const completedRides = await this.client.ride.findMany({
      where: {
        driverId,
        status: 'COMPLETED',
        completedAt: { gte: periodStart, lte: periodEnd },
      },
      include: { fare: true },
    });

    let grossEarnings = 0;
    let commissionAmount = 0;
    let driverEarnings = 0;
    for (const r of completedRides) {
      grossEarnings += dec(r.fare?.totalFare);
      commissionAmount += dec(r.fare?.platformCommission);
      driverEarnings += dec(r.fare?.driverEarning);
    }
    const walletBalance = dec(driver.wallet?.balance);
    const lockedBalance = dec(driver.wallet?.lockedBalance);

    return {
      driverId,
      driverName: name,
      totalTrips: completedRides.length,
      grossEarnings: Math.round(grossEarnings * 100) / 100,
      commissionAmount: Math.round(commissionAmount * 100) / 100,
      commissionPercent:
        grossEarnings > 0 ? Math.round((commissionAmount / grossEarnings) * 1000) / 10 : 0,
      refundAdjustments: 0,
      penalties: 0,
      bonuses: 0,
      incentives: 0,
      netPayable: Math.round(driverEarnings * 100) / 100,
      walletBalance,
      availableWalletBalance: Math.max(0, Math.round((walletBalance - lockedBalance) * 100) / 100),
      commissionWalletBalance: dec(driver.commissionWallet?.balance),
      status: 'pending' as const,
      bankAccount: driver.bankAccounts[0]
        ? {
            id: driver.bankAccounts[0].id,
            bankName: driver.bankAccounts[0].bankName ?? 'Bank Account',
            accountHolderName: driver.bankAccounts[0].accountHolderName ?? name,
            ifscCode: driver.bankAccounts[0].ifscCode ?? '',
            last4: driver.bankAccounts[0].accountNumberLast4 ?? null,
            payoutEnabled: driver.bankAccounts[0].payoutEnabled,
            verificationStatus: driver.bankAccounts[0].verificationStatus,
          }
        : null,
      payout: null,
    };
  }

  // ─── Disputes ─────────────────────────────────────────────────────────────

  private toDisputeDto(row: Prisma.PaymentDisputeGetPayload<object>) {
    return {
      id: row.id,
      rideId: row.rideId,
      complaintId: row.complaintId ?? undefined,
      type: row.type,
      status: row.status,
      riderId: row.riderUserId,
      riderName: row.riderName,
      driverId: row.driverId,
      driverName: row.driverName,
      amount: dec(row.amount),
      requestedAmount: row.requestedAmount != null ? dec(row.requestedAmount) : undefined,
      reason: row.reason,
      concernedDepartment: row.concernedDepartment ?? undefined,
      assignedTo: row.assignedTo ?? undefined,
      assignedAt: row.assignedAt?.toISOString(),
      resolvedBy: row.resolvedBy ?? undefined,
      resolvedAt: row.resolvedAt?.toISOString(),
      resolutionType: row.resolutionType ?? undefined,
      resolutionNotes: row.resolutionNotes ?? undefined,
      adjustmentAmount: row.adjustmentAmount != null ? dec(row.adjustmentAmount) : undefined,
      version: row.version,
      timeline: asTimeline(row.timeline),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listDisputes(query: ListDisputesQuery) {
    const where: Prisma.PaymentDisputeWhereInput = {};
    if (query.status && query.status !== 'all') where.status = query.status;
    if (query.type && query.type !== 'all') where.type = query.type;
    if (query.concernedDepartment && query.concernedDepartment !== 'all') {
      where.concernedDepartment = query.concernedDepartment;
    }
    if (query.search) {
      const s = query.search;
      where.OR = [
        { riderName: { contains: s, mode: 'insensitive' } },
        { driverName: { contains: s, mode: 'insensitive' } },
        { type: { contains: s, mode: 'insensitive' } },
        ...(s.length === 36 ? [{ id: s }, { rideId: s }] : []),
      ];
    }

    const [rows, totalCount] = await Promise.all([
      this.client.paymentDispute.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.client.paymentDispute.count({ where }),
    ]);

    return {
      data: rows.map((r) => this.toDisputeDto(r)),
      meta: pageMeta(query.page, query.limit, totalCount),
    };
  }

  async getDispute(id: string) {
    const row = await this.client.paymentDispute.findUnique({ where: { id } });
    if (!row) throw new FinanceNotFoundError('Dispute was not found');
    return this.toDisputeDto(row);
  }

  async createDispute(body: CreateDisputeBody, actorId: string) {
    const ride = await this.client.ride.findUnique({
      where: { id: body.rideId },
      include: {
        customer: { include: { profile: true } },
        driver: {
          include: {
            profile: true,
            user: { include: { profile: true } },
          },
        },
      },
    });
    if (!ride) throw new FinanceNotFoundError('Ride was not found');

    const resolvedDriverId = body.driverId ?? ride.driverId;
    if (!resolvedDriverId) {
      throw new FinanceAdminError(
        'Cannot create a payment dispute for a ride that has no assigned driver.',
        'FINANCE_VALIDATION',
        400,
      );
    }

    const now = new Date();
    const actor = actorLabel(await this.adminName(actorId));
    const riderName = body.riderName ?? displayName(ride.customer.profile, 'Rider');
    const driverName =
      body.driverName ??
      ride.driver?.profile?.fullLegalName ??
      displayName(ride.driver?.user?.profile, 'Driver');

    const timeline: TimelineEvent[] = [
      {
        action: 'Dispute Created',
        actor,
        timestamp: now.toISOString(),
        notes: `Reason: ${body.reason.slice(0, 45)}...`,
      },
    ];

    const created = await this.client.$transaction(async (tx) => {
      const row = await tx.paymentDispute.create({
        data: {
          rideId: body.rideId,
          complaintId: body.complaintId ?? null,
          type: body.type,
          status: 'open',
          riderUserId: body.riderId ?? ride.customerId,
          riderName,
          driverId: resolvedDriverId,
          driverName,
          amount: new Decimal(body.amount),
          requestedAmount: body.requestedAmount != null ? new Decimal(body.requestedAmount) : null,
          reason: body.reason,
          concernedDepartment: body.concernedDepartment ?? null,
          timeline: timeline as unknown as Prisma.InputJsonValue,
        },
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'CREATE',
        entityType: 'dispute',
        entityId: row.id,
        summary: `Dispute created for ride ${body.rideId}`,
        after: {
          type: body.type,
          amount: body.amount,
          ...(body.concernedDepartment ? { concernedDepartment: body.concernedDepartment } : {}),
        },
      });
      return row;
    });

    return this.toDisputeDto(created);
  }

  async assignDispute(
    id: string,
    agentName: string | undefined,
    actorId: string,
    concernedDepartment?: DisputeDepartment,
  ) {
    const existing = await this.client.paymentDispute.findUnique({ where: { id } });
    if (!existing) throw new FinanceNotFoundError('Dispute was not found');

    const now = new Date();
    const actor = actorLabel(await this.adminName(actorId));
    const resolvedAgent = agentName?.trim() || existing.assignedTo || actor;
    const deptNote = concernedDepartment ? ` (Department: ${concernedDepartment})` : '';

    const updated = await this.client.$transaction(async (tx) => {
      const row = await tx.paymentDispute.update({
        where: { id },
        data: {
          status: 'assigned',
          assignedTo: resolvedAgent,
          assignedAt: now,
          ...(concernedDepartment ? { concernedDepartment } : {}),
          timeline: appendTimeline(existing.timeline, {
            action: 'Dispute Assigned',
            actor,
            timestamp: now.toISOString(),
            notes: `Assigned to ${resolvedAgent}${deptNote}`,
          }),
        },
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'dispute',
        entityId: id,
        summary: `Dispute assigned to ${resolvedAgent}${deptNote}`,
        before: {
          assignedTo: existing.assignedTo,
          concernedDepartment: existing.concernedDepartment,
        },
        after: {
          assignedTo: resolvedAgent,
          concernedDepartment: row.concernedDepartment,
        },
      });
      return row;
    });
    return this.toDisputeDto(updated);
  }

  async assignDisputeDepartment(
    id: string,
    concernedDepartment: DisputeDepartment,
    actorId: string,
    notes?: string,
  ) {
    const existing = await this.client.paymentDispute.findUnique({ where: { id } });
    if (!existing) throw new FinanceNotFoundError('Dispute was not found');

    const now = new Date();
    const actor = actorLabel(await this.adminName(actorId));
    const prevDept = existing.concernedDepartment ?? 'Unassigned';

    const updated = await this.client.$transaction(async (tx) => {
      const row = await tx.paymentDispute.update({
        where: { id },
        data: {
          concernedDepartment,
          timeline: appendTimeline(existing.timeline, {
            action: 'Department Assigned',
            actor,
            timestamp: now.toISOString(),
            notes: notes
              ? `${prevDept} → ${concernedDepartment}. ${notes}`
              : `Concerned department set to ${concernedDepartment} (previously ${prevDept})`,
          }),
        },
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'dispute',
        entityId: id,
        summary: `Concerned department changed from ${prevDept} to ${concernedDepartment}`,
        before: { concernedDepartment: existing.concernedDepartment },
        after: { concernedDepartment },
      });
      return row;
    });
    return this.toDisputeDto(updated);
  }

  async updateDisputeStatus(id: string, status: string, actorId: string, notes?: string) {
    const now = new Date();
    const actor = actorLabel(await this.adminName(actorId));

    const updated = await this.db.transactionManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "payment_disputes" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new FinanceNotFoundError('Dispute was not found');

      const existing = await tx.paymentDispute.findUniqueOrThrow({ where: { id } });
      if (['resolved', 'closed'].includes(existing.status)) {
        if (existing.status === 'closed') {
          throw new FinanceConflictError('Closed disputes cannot transition to another status');
        }
        if (status !== 'closed') {
          throw new FinanceConflictError(
            `Resolved dispute cannot be reopened to ${status}; only closure is permitted`,
          );
        }
      }
      if (status === 'resolved') {
        throw new FinanceConflictError(
          'Use the dispute resolution action to mark a dispute as resolved with accounting details',
        );
      }

      const row = await tx.paymentDispute.update({
        where: { id },
        data: {
          status,
          timeline: appendTimeline(existing.timeline, {
            action: `Status → ${status}`,
            actor,
            timestamp: now.toISOString(),
            ...(notes ? { notes } : {}),
          }),
        },
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'dispute',
        entityId: id,
        summary: `Dispute status ${existing.status} → ${status}`,
        before: { status: existing.status },
        after: { status },
      });
      return row;
    });
    return this.toDisputeDto(updated);
  }

  private async creditDriverForDisputeInTx(
    tx: Parameters<Parameters<DatabaseService['transactionManager']['execute']>[0]>[0],
    input: {
      disputeId: string;
      driverId: string;
      amount: Decimal;
      description: string;
      ledgerDescription: string;
    },
  ): Promise<string> {
    const driver = await tx.driver?.findUnique?.({
      where: { id: input.driverId },
      select: { id: true, paymentModel: true },
    });

    if (driver?.paymentModel === 'COMMISSION' && this.commissionWalletService?.adminCreditInTx) {
      await this.commissionWalletService.adminCreditInTx(input.driverId, input.amount, tx, {
        referenceId: input.disputeId,
        description: input.description,
      });
      await this.ledgerService.postTransactionGroup(
        [
          {
            account: LEDGER_ACCOUNTS.ADMIN_ADJUSTMENT_CLEARING,
            direction: 'DEBIT',
            amount: input.amount,
            referenceType: 'DISPUTE',
            referenceId: input.disputeId,
            description: input.ledgerDescription,
          },
          {
            account: LEDGER_ACCOUNTS.DRIVER_COMMISSION_WALLET,
            accountRefId: input.driverId,
            direction: 'CREDIT',
            amount: input.amount,
            referenceType: 'DISPUTE',
            referenceId: input.disputeId,
            description: `${input.ledgerDescription} (commission wallet)`,
          },
        ],
        tx,
      );
      return `Credited ₹${input.amount.toFixed(2)} to driver commission wallet`;
    }

    await this.settlementWalletRepository.credit(
      {
        driverId: input.driverId,
        amount: input.amount,
        referenceType: 'DISPUTE',
        referenceId: input.disputeId,
        txnType: 'ADJUSTMENT',
        description: input.description,
      },
      tx,
    );
    await this.ledgerService.postTransactionGroup(
      [
        {
          account: LEDGER_ACCOUNTS.ADMIN_ADJUSTMENT_CLEARING,
          direction: 'DEBIT',
          amount: input.amount,
          referenceType: 'DISPUTE',
          referenceId: input.disputeId,
          description: input.ledgerDescription,
        },
        {
          account: LEDGER_ACCOUNTS.DRIVER_PAYABLE,
          accountRefId: input.driverId,
          direction: 'CREDIT',
          amount: input.amount,
          referenceType: 'DISPUTE',
          referenceId: input.disputeId,
          description: `${input.ledgerDescription} (driver wallet)`,
        },
      ],
      tx,
    );
    return `Credited ₹${input.amount.toFixed(2)} to driver wallet`;
  }

  async resolveDispute(
    id: string,
    input: {
      resolutionType: string;
      resolutionNotes?: string;
      adjustmentAmount?: number;
      expectedVersion?: number;
    },
    actorId: string,
  ) {
    const now = new Date();
    const resolver = actorLabel(await this.adminName(actorId));

    const updated = await this.db.transactionManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "payment_disputes" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new FinanceNotFoundError('Dispute was not found');

      const existing = await tx.paymentDispute.findUniqueOrThrow({ where: { id } });
      if (['resolved', 'closed'].includes(existing.status)) {
        throw new FinanceConflictError(`Dispute is already ${existing.status}`);
      }
      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        throw new FinanceConflictError('Dispute was updated by another operator; please refresh');
      }

      const rawAmount = input.adjustmentAmount ?? dec(existing.requestedAmount ?? existing.amount);
      const amountDec = new Decimal(rawAmount);
      if (input.resolutionType !== 'Adjust Fare' && amountDec.lt(0)) {
        throw new FinanceAdminError(
          `Adjustment amount cannot be negative for ${input.resolutionType}`,
          'FINANCE_VALIDATION',
          400,
        );
      }
      const absAmount = amountDec.abs();
      let accountingNote = '';

      if (absAmount.gt(0)) {
        if (input.resolutionType === 'Approve Refund') {
          await this.walletService.creditInTx(existing.riderUserId, absAmount, tx, {
            referenceType: 'DISPUTE',
            referenceId: id,
            txnType: 'REFUND',
            description: `Dispute refund credit (${existing.rideId})`,
          });
          await this.ledgerService.postTransactionGroup(
            [
              {
                account: LEDGER_ACCOUNTS.ADMIN_ADJUSTMENT_CLEARING,
                direction: 'DEBIT',
                amount: absAmount,
                referenceType: 'DISPUTE',
                referenceId: id,
                description: `Dispute ${id} refund approved`,
              },
              {
                account: LEDGER_ACCOUNTS.CUSTOMER_WALLET,
                accountRefId: existing.riderUserId,
                direction: 'CREDIT',
                amount: absAmount,
                referenceType: 'DISPUTE',
                referenceId: id,
                description: `Dispute ${id} refund credited to customer wallet`,
              },
            ],
            tx,
          );
          accountingNote = `Credited ₹${absAmount.toFixed(2)} to rider wallet`;
        } else if (input.resolutionType === 'Adjust Fare') {
          if (amountDec.gt(0)) {
            await this.walletService.creditInTx(existing.riderUserId, absAmount, tx, {
              referenceType: 'DISPUTE',
              referenceId: id,
              txnType: 'ADJUSTMENT',
              description: `Dispute fare adjustment (${existing.rideId})`,
            });
            await this.ledgerService.postTransactionGroup(
              [
                {
                  account: LEDGER_ACCOUNTS.ADMIN_ADJUSTMENT_CLEARING,
                  direction: 'DEBIT',
                  amount: absAmount,
                  referenceType: 'DISPUTE',
                  referenceId: id,
                  description: `Dispute ${id} fare adjustment for rider`,
                },
                {
                  account: LEDGER_ACCOUNTS.CUSTOMER_WALLET,
                  accountRefId: existing.riderUserId,
                  direction: 'CREDIT',
                  amount: absAmount,
                  referenceType: 'DISPUTE',
                  referenceId: id,
                  description: `Dispute ${id} fare credit`,
                },
              ],
              tx,
            );
            accountingNote = `Credited ₹${absAmount.toFixed(2)} fare adjustment to rider`;
          } else {
            accountingNote = await this.creditDriverForDisputeInTx(tx, {
              disputeId: id,
              driverId: existing.driverId,
              amount: absAmount,
              description: `Dispute driver fare adjustment (${existing.rideId})`,
              ledgerDescription: `Dispute ${id} driver fare adjustment`,
            });
          }
        } else if (input.resolutionType === 'Reverse Driver Due') {
          accountingNote = await this.creditDriverForDisputeInTx(tx, {
            disputeId: id,
            driverId: existing.driverId,
            amount: absAmount,
            description: `Dispute due reversal (${existing.rideId})`,
            ledgerDescription: `Dispute ${id} due reversal`,
          });
        } else if (input.resolutionType === 'Write Off') {
          const ride = await tx.ride.findUnique({
            where: { id: existing.rideId },
            select: { paymentStatus: true, customerId: true },
          });
          if (ride && ride.paymentStatus === 'FAILED') {
            const alreadyWrittenOff = await tx.ridePayment.findFirst({
              where: { rideId: existing.rideId, status: 'WRITTEN_OFF' },
              select: { id: true },
            });
            if (!alreadyWrittenOff) {
              await tx.ridePayment.create({
                data: {
                  rideId: existing.rideId,
                  amount: absAmount,
                  method: 'WRITE_OFF',
                  status: 'WRITTEN_OFF',
                },
              });
            }
          }
          await this.ledgerService.postTransactionGroup(
            [
              {
                account: LEDGER_ACCOUNTS.BAD_DEBT_EXPENSE,
                direction: 'DEBIT',
                amount: absAmount,
                referenceType: 'DISPUTE',
                referenceId: id,
                description: `Dispute ${id} bad debt write-off`,
              },
              {
                account: LEDGER_ACCOUNTS.CUSTOMER_RECEIVABLE,
                accountRefId: ride?.customerId ?? existing.riderUserId,
                direction: 'CREDIT',
                amount: absAmount,
                referenceType: 'DISPUTE',
                referenceId: id,
                description: `Dispute ${id} customer receivable write-off`,
              },
            ],
            tx,
          );
          accountingNote = `Wrote off ₹${absAmount.toFixed(2)} against customer receivable & bad debt expense`;
        } else if (input.resolutionType === 'Mark Paid') {
          const ride = await tx.ride.findUnique({
            where: { id: existing.rideId },
            select: { paymentStatus: true, customerId: true },
          });
          if (ride && ride.paymentStatus !== 'PAID') {
            await tx.ride.update({
              where: { id: existing.rideId },
              data: { paymentStatus: 'PAID' },
            });
            await tx.ridePayment.create({
              data: {
                rideId: existing.rideId,
                amount: absAmount,
                method: 'ADMIN_MANUAL',
                status: 'SUCCEEDED',
                settledAt: now,
              },
            });
          }
          await this.ledgerService.postTransactionGroup(
            [
              {
                account: LEDGER_ACCOUNTS.ADMIN_ADJUSTMENT_CLEARING,
                direction: 'DEBIT',
                amount: absAmount,
                referenceType: 'DISPUTE',
                referenceId: id,
                description: `Dispute ${id} marked paid manually by admin`,
              },
              {
                account: LEDGER_ACCOUNTS.CUSTOMER_RECEIVABLE,
                accountRefId: ride?.customerId ?? existing.riderUserId,
                direction: 'CREDIT',
                amount: absAmount,
                referenceType: 'DISPUTE',
                referenceId: id,
                description: `Dispute ${id} receivable cleared via manual payment`,
              },
            ],
            tx,
          );
          accountingNote = `Marked ₹${absAmount.toFixed(2)} paid and cleared customer receivable`;
        }
      }

      const timelineNote = [input.resolutionNotes ?? input.resolutionType, accountingNote]
        .filter(Boolean)
        .join(' · ');

      const row = await tx.paymentDispute.update({
        where: { id },
        data: {
          status: 'resolved',
          resolvedBy: resolver,
          resolvedAt: now,
          resolutionType: input.resolutionType,
          resolutionNotes: input.resolutionNotes ?? null,
          adjustmentAmount: input.adjustmentAmount != null ? amountDec : null,
          version: { increment: 1 },
          timeline: appendTimeline(existing.timeline, {
            action: 'Dispute Resolved',
            actor: resolver,
            timestamp: now.toISOString(),
            notes: timelineNote,
          }),
        },
      });
      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'dispute',
        entityId: id,
        summary: `Dispute resolved: ${input.resolutionType}${accountingNote ? ` (${accountingNote})` : ''}`,
        before: { status: existing.status, version: existing.version },
        after: {
          status: 'resolved',
          version: row.version,
          resolutionType: input.resolutionType,
          adjustmentAmount: input.adjustmentAmount ?? null,
        },
      });
      return row;
    });

    return this.toDisputeDto(updated);
  }

  async closeDispute(id: string, actorId: string, notes?: string) {
    return this.updateDisputeStatus(id, 'closed', actorId, notes);
  }

  // ─── Audit ────────────────────────────────────────────────────────────────

  async listAuditLogs(query: ListFinanceAuditQuery) {
    const financeEntities = [
      'payment',
      'refund',
      'settlement',
      'dispute',
      'driver_payout',
      'driver_settlement',
      'payment_review_case',
      'outbox_event',
      'commission_collection_failure',
    ];
    const baseScope: Prisma.AdminActivityLogWhereInput = {
      OR: [
        { entityType: { in: financeEntities } },
        { summary: { contains: 'refund', mode: 'insensitive' } },
        { summary: { contains: 'settlement', mode: 'insensitive' } },
        { summary: { contains: 'dispute', mode: 'insensitive' } },
        { summary: { contains: 'payout', mode: 'insensitive' } },
        { summary: { contains: 'finance', mode: 'insensitive' } },
        { summary: { contains: 'transaction', mode: 'insensitive' } },
      ],
    };

    const andClauses: Prisma.AdminActivityLogWhereInput[] = [baseScope];

    if (query.search) {
      const s = query.search;
      const searchOr: Prisma.AdminActivityLogWhereInput[] = [
        { summary: { contains: s, mode: 'insensitive' } },
        { actor: { profile: { firstName: { contains: s, mode: 'insensitive' } } } },
      ];
      if (s.length === 36) {
        searchOr.push({ entityId: s });
      }
      andClauses.push({ OR: searchOr });
    }

    if (query.module && query.module !== 'all') {
      const moduleEntities: Record<string, string[]> = {
        refunds: ['refund'],
        disputes: ['dispute'],
        settlements: ['settlement', 'driver_settlement'],
        payouts: ['driver_payout'],
        review_cases: ['payment_review_case'],
        outbox: ['outbox_event'],
        transactions: ['payment', 'commission_collection_failure'],
      };
      const entities = moduleEntities[query.module];
      if (entities) {
        andClauses.push({ entityType: { in: entities } });
      } else if (query.module === 'dashboard') {
        andClauses.push({
          OR: [
            { entityType: null },
            { entityType: { notIn: Object.values(moduleEntities).flat() } },
          ],
        });
      }
    }

    if (query.severity && query.severity !== 'all') {
      if (query.severity === 'critical') {
        andClauses.push({
          OR: [{ action: 'REJECT' }, { summary: { contains: 'fail', mode: 'insensitive' } }],
        });
      } else if (query.severity === 'warning') {
        andClauses.push({
          action: 'APPROVE',
          NOT: { summary: { contains: 'fail', mode: 'insensitive' } },
        });
      } else if (query.severity === 'info') {
        andClauses.push({
          NOT: {
            OR: [
              { action: 'REJECT' },
              { action: 'APPROVE' },
              { summary: { contains: 'fail', mode: 'insensitive' } },
            ],
          },
        });
      }
    }

    const where: Prisma.AdminActivityLogWhereInput = { AND: andClauses };

    const [rows, totalCount] = await Promise.all([
      this.client.adminActivityLog.findMany({
        where,
        include: { actor: { include: { profile: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.client.adminActivityLog.count({ where }),
    ]);

    const data = rows.map((r) => {
      const meta = (r.metadata ?? {}) as Record<string, unknown>;
      const module = moduleFromFinanceEntity(r.entityType);
      const severity =
        r.action === 'REJECT' || (r.summary ?? '').toLowerCase().includes('fail')
          ? 'critical'
          : r.action === 'APPROVE'
            ? 'warning'
            : 'info';

      return {
        id: r.id,
        correlationId: `CORR-FIN-${r.id.slice(0, 8).toUpperCase()}`,
        user: displayName(r.actor?.profile, r.actorId ?? 'System'),
        ipAddress: r.ipAddress ?? undefined,
        action: r.summary ?? r.action,
        module,
        entityType: entityTypeFromFinanceEntity(r.entityType),
        entityId: r.entityId ?? r.id,
        oldValue: meta.before ? JSON.stringify(meta.before) : undefined,
        newValue: meta.after ? JSON.stringify(meta.after) : undefined,
        severity: severity as 'info' | 'warning' | 'critical',
        notes: r.summary ?? undefined,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.createdAt.toISOString(),
      };
    });

    return { data, meta: pageMeta(query.page, query.limit, totalCount) };
  }
}
