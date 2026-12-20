import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { MOCK_WEBHOOK_SECRET } from '../../../src/config/payment/payment.config.js';
import { Prisma } from '../../../src/generated/prisma/index.js';
import {
  RazorpayGatewayProvider,
  verifyRazorpayWebhookSignature,
} from '../../../src/integrations/razorpay/razorpay.client.js';
import { verifyStripeWebhookSignature } from '../../../src/integrations/stripe/stripe.client.js';
import { AdminDriverMonetizationService } from '../../../src/modules/admin/payment-management/driver-monetization.service.js';
import {
  FinanceAdminError,
  FinanceConflictError,
} from '../../../src/modules/admin/payment-management/finance.errors.js';
import { AdminFinanceService } from '../../../src/modules/admin/payment-management/finance.service.js';
import { InsufficientAvailableBalanceDueToReservationsError } from '../../../src/modules/payments/errors/payment.errors.js';
import { Decimal } from '../../../src/modules/payments/types/index.js';
import { PAYMENT_SETTING_KEYS } from '../../../src/modules/admin/system-settings/integrations/constants/integration-settings.constants.js';
import { PaymentGatewayResolverService } from '../../../src/modules/payments/services/gateway/payment-gateway-resolver.service.js';
import { parseRazorpayWebhook } from '../../../src/modules/payments/utils/webhook-payload-parser.js';
import { WebhookService } from '../../../src/modules/payments/services/webhook/webhook.service.js';

type UnknownRecord = Record<string, unknown>;

let restoreFetch: (() => void) | null = null;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
});

function createFinanceService(
  overrides: {
    client?: UnknownRecord;
    txClient?: UnknownRecord;
    refundService?: UnknownRecord;
    ledgerService?: UnknownRecord;
    commissionWalletService?: UnknownRecord;
  } = {},
) {
  const auditWrites: UnknownRecord[] = [];
  const defaultTx: UnknownRecord = {
    $queryRaw: async () => [{ id: '00000000-0000-4000-8000-000000000001' }],
    adminActivityLog: {
      create: async (args: { data: UnknownRecord }) => {
        auditWrites.push(args.data);
        return args.data;
      },
      findFirst: async () => null,
    },
    ...(overrides.txClient ?? {}),
  };

  const defaultClient: UnknownRecord = {
    user: {
      findUnique: async () => ({
        phoneNumber: '+919999999999',
        profile: { firstName: 'Finance', lastName: 'Admin' },
      }),
    },
    adminActivityLog: {
      create: async (args: { data: UnknownRecord }) => {
        auditWrites.push(args.data);
        return args.data;
      },
      findFirst: async () => null,
    },
    $transaction: async <T>(fn: (tx: UnknownRecord) => Promise<T>) => fn(defaultTx),
    ...(overrides.client ?? {}),
  };

  const db = {
    client: defaultClient,
    transactionManager: {
      execute: async <T>(fn: (tx: UnknownRecord) => Promise<T>) => fn(defaultTx),
    },
  };

  const refundService = {
    processPendingRefund: async () => {},
    ...(overrides.refundService ?? {}),
  };

  const service = new AdminFinanceService(
    db as never,
    refundService as never,
    {} as never,
    {} as never,
    {} as never,
    (overrides.ledgerService ?? {}) as never,
    overrides.commissionWalletService as never,
  );

  return { service, auditWrites };
}

describe('FIN-01..FIN-08 Financial Operations Backend Unit Suite', () => {
  describe('FIN-02 / FIN-07 Razorpay fee & error extraction', () => {
    it('extracts feePaise, taxPaise, errorCode and errorDescription from webhook payloads', () => {
      const captured = parseRazorpayWebhook(
        {
          event: 'payment.captured',
          created_at: 1_760_000_000,
          payload: {
            payment: {
              entity: {
                id: 'pay_rzp_fee_1',
                order_id: 'order_1',
                amount: 100000,
                currency: 'INR',
                status: 'captured',
                fee: 2360,
                tax: 360,
              },
            },
          },
        },
        'evt_fee_1',
      );

      assert.equal(captured.payment?.feePaise, 2360);
      assert.equal(captured.payment?.taxPaise, 360);
      assert.equal('errorCode' in (captured.payment ?? {}), false);

      const failed = parseRazorpayWebhook(
        {
          event: 'payment.failed',
          created_at: 1_760_000_001,
          payload: {
            payment: {
              entity: {
                id: 'pay_rzp_fail_1',
                order_id: 'order_2',
                amount: 50000,
                currency: 'INR',
                status: 'failed',
                error_code: 'BAD_REQUEST_ERROR',
                error_description: 'Insufficient funds in UPI account',
              },
            },
          },
        },
        'evt_fail_1',
      );

      assert.equal(failed.payment?.errorCode, 'BAD_REQUEST_ERROR');
      assert.equal(failed.payment?.errorDescription, 'Insufficient funds in UPI account');
    });

    it('normalises fee, tax and failure fields in RazorpayGatewayProvider.fetchPayment', async () => {
      const original = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            id: 'pay_live_check_1',
            entity: 'payment',
            order_id: 'order_99',
            amount: 50000,
            currency: 'INR',
            status: 'captured',
            fee: 1180,
            tax: 180,
            error_code: null,
            error_description: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch;
      restoreFetch = () => {
        globalThis.fetch = original;
      };

      const provider = new RazorpayGatewayProvider('rzp_test_key123', 'secret');
      const payment = await provider.fetchPayment('pay_live_check_1');

      assert.equal(payment.feePaise, 1180);
      assert.equal(payment.taxPaise, 180);
      assert.equal(payment.errorCode, undefined);
    });
  });

  function flattenSql(input: unknown, args: unknown[] = []): string {
    if (Array.isArray(input)) {
      return `${input.join(' ')} ${args.map((a) => flattenSql(a)).join(' ')}`;
    }
    if (input && typeof input === 'object' && 'strings' in input) {
      const sqlObj = input as { strings?: readonly string[]; values?: unknown[] };
      return `${(sqlObj.strings ?? []).join(' ')} ${(sqlObj.values ?? []).map((v) => flattenSql(v)).join(' ')}`;
    }
    return '';
  }

  describe('FIN-01 / FIN-05 / FIN-06 / FIN-07 / FIN-08 Dashboard & Breakdown APIs', () => {
    it('returns commission, GST (ledger + unposted deduplicated), Razorpay fee and driver wallet totals on dashboard', async () => {
      const queryCalls: string[] = [];
      const from = new Date('2026-12-01T00:00:00.000Z');
      const to = new Date('2026-12-03T23:59:59.999Z');

      const client: UnknownRecord = {
        $queryRaw: async (sql: unknown, ...args: unknown[]) => {
          const text = flattenSql(sql, args);
          queryCalls.push(text);
          if (text.includes('WITH tx_agg AS')) {
            return [
              {
                total_attempts: 10n,
                captured_clean_count: 8n,
                failed_count: 1n,
                processing_count: 1n,
                refunded_count: 0n,
                variance_positive_count: 1n,
                variance_found_count: 1n,
                gtv: new Prisma.Decimal('12000.00'),
                net_revenue: new Prisma.Decimal('11500.00'),
                today_collection: new Prisma.Decimal('2000.00'),
                weekly_collection: new Prisma.Decimal('6000.00'),
                monthly_collection: new Prisma.Decimal('12000.00'),
              },
            ];
          }
          if (text.includes('gateway_fee')) {
            return [
              {
                total_fee: new Prisma.Decimal('236.00'),
                total_tax: new Prisma.Decimal('36.00'),
                fee_txn_count: 5n,
              },
            ];
          }
          if (text.includes('AS total_commission')) {
            return [
              {
                total_commission: new Prisma.Decimal('1850.50'),
                entry_count: 14n,
              },
            ];
          }
          if (text.includes('AS ledger_gst')) {
            return [
              {
                ledger_gst: new Prisma.Decimal('320.25'),
                ledger_count: 9n,
              },
            ];
          }
          if (text.includes('AS unposted_gst')) {
            return [
              {
                unposted_gst: new Prisma.Decimal('79.75'),
                unposted_count: 3n,
              },
            ];
          }
          if (text.includes('FROM "driver_wallets"')) {
            return [
              {
                total_available: new Prisma.Decimal('48500.00'),
                total_balance: new Prisma.Decimal('50000.00'),
                total_locked: new Prisma.Decimal('1500.00'),
                wallet_count: 22n,
                positive_count: 19n,
              },
            ];
          }
          return [];
        },
        refund: {
          count: async () => 2,
          aggregate: async () => ({ _sum: { amount: new Prisma.Decimal('450.00') } }),
        },
        paymentDispute: {
          count: async () => 3,
          aggregate: async () => ({ _sum: { amount: new Prisma.Decimal('900.00') } }),
        },
        driverSettlement: {
          aggregate: async () => ({ _sum: { netPayable: new Prisma.Decimal('5400.00') } }),
          count: async () => 4,
        },
        paymentReviewCase: { count: async () => 1 },
        driverPayout: {
          aggregate: async () => ({
            _count: { _all: 1 },
            _sum: { amount: new Prisma.Decimal('1200.00') },
          }),
          count: async () => 0,
        },
        gatewayEvent: { count: async () => 0 },
        outboxEvent: { count: async () => 0 },
        paymentLedgerEntry: {
          groupBy: async () => [
            { direction: 'CREDIT', _sum: { amount: new Prisma.Decimal('100.00') } },
          ],
        },
        driverBankAccount: { count: async () => 2 },
        driverCommissionWallet: {
          aggregate: async () => ({
            _sum: { balance: new Prisma.Decimal('6400.00') },
            _count: { _all: 11 },
          }),
        },
        commissionCollectionFailure: {
          aggregate: async () => ({
            _sum: { amount: new Prisma.Decimal('275.00') },
            _count: { _all: 4 },
          }),
        },
        driverSubscription: {
          count: async () => 18,
        },
      };

      const { service } = createFinanceService({ client });
      const dashboard = await service.getDashboard({ from, to });

      assert.equal(dashboard.revenue.totalCommissionEarned, 1850.5);
      assert.equal(dashboard.revenue.ledgerGst, 320.25);
      assert.equal(dashboard.revenue.unpostedRideGst, 79.75);
      assert.equal(dashboard.revenue.totalGst, 400);
      assert.equal(dashboard.revenue.totalRazorpayFee, 236);
      assert.equal(dashboard.revenue.totalRazorpayTax, 36);
      assert.equal(dashboard.revenue.razorpayFeeTxnCount, 5);
      assert.equal(dashboard.revenue.totalDriverWalletBalance, 48500);
      assert.equal(dashboard.revenue.totalDriverWalletLocked, 1500);
      assert.equal(dashboard.revenue.driverWalletCount, 22);
      assert.equal(dashboard.revenue.totalCommissionWalletBalance, 6400);
      assert.equal(dashboard.revenue.commissionWalletCount, 11);
      assert.equal(dashboard.revenue.pendingFeeRecoveriesAmount, 275);
      assert.equal(dashboard.revenue.activeSubscriptionsCount, 18);
      assert.equal(dashboard.actions.pendingFeeRecoveries, 4);
      assert.equal(dashboard.actions.pendingBankVerifications, 2);
      assert.equal(queryCalls.length, 6);
    });

    it('lists commissions, GST union records and individual driver wallets cleanly', async () => {
      const now = new Date('2026-12-03T10:00:00.000Z');
      const rideId = '00000000-0000-4000-8000-000000000111';
      const client: UnknownRecord = {
        $queryRaw: async (sql: unknown, ...args: unknown[]) => {
          const text = flattenSql(sql, args);
          if (text.includes('AS total_commission')) {
            return [{ total_commission: new Prisma.Decimal('120.00'), entry_count: 1n }];
          }
          if (text.includes('AS ledger_gst')) {
            return [{ ledger_gst: new Prisma.Decimal('40.00'), ledger_count: 1n }];
          }
          if (text.includes('AS unposted_gst')) {
            return [{ unposted_gst: new Prisma.Decimal('15.00'), unposted_count: 1n }];
          }
          if (text.includes('SELECT COUNT(*) AS total FROM (')) {
            return [{ total: 2n }];
          }
          if (text.includes('SELECT * FROM (')) {
            return [
              {
                id: 'gst-1',
                source: 'ledger',
                gst_amount: new Prisma.Decimal('40.00'),
                gross_fare: new Prisma.Decimal('800.00'),
                reference_type: 'RIDE',
                reference_id: rideId,
                ride_code: 'ZRD-101',
                description: 'GST on fare',
                event_at: now,
              },
            ];
          }
          if (text.includes('AS total_available')) {
            return [
              {
                total_available: new Prisma.Decimal('900.00'),
                total_balance: new Prisma.Decimal('1000.00'),
                total_locked: new Prisma.Decimal('100.00'),
                wallet_count: 1n,
                positive_count: 1n,
              },
            ];
          }
          if (text.includes('AS total')) {
            return [{ total: 1n }];
          }
          return [
            {
              wallet_id: 'w-1',
              driver_id: 'd-1',
              driver_code: 'DRV-101',
              driver_name: 'Ramesh Kumar',
              first_name: null,
              last_name: null,
              phone_number: '+919876543210',
              driver_status: 'APPROVED',
              balance: new Prisma.Decimal('1000.00'),
              locked_balance: new Prisma.Decimal('100.00'),
              available_balance: new Prisma.Decimal('900.00'),
              currency: 'INR',
              last_transaction_at: now,
              pending_withdrawals: 1n,
              initiated_payouts: 0n,
            },
          ];
        },
        paymentLedgerEntry: {
          findMany: async () => [
            {
              id: 'ple-1',
              entryGroup: 'grp-1',
              direction: 'CREDIT',
              amount: new Prisma.Decimal('120.00'),
              referenceType: 'RIDE',
              referenceId: rideId,
              description: 'Platform commission',
              createdAt: now,
            },
          ],
          count: async () => 1,
        },
        ride: {
          findMany: async () => [
            {
              id: rideId,
              rideCode: 'ZRD-101',
              status: 'COMPLETED',
              completedAt: now,
              fare: {
                totalFare: new Prisma.Decimal('600.00'),
                platformCommission: new Prisma.Decimal('120.00'),
              },
              driver: {
                id: 'd-1',
                driverCode: 'DRV-101',
                profile: { fullLegalName: 'Ramesh Kumar' },
                user: { phoneNumber: '+919876543210', profile: null },
              },
            },
          ],
        },
      };

      const { service } = createFinanceService({ client });
      const commissions = await service.listCommissions({ page: 1, limit: 20 });
      assert.equal(commissions.summary.totalCommissionEarned, 120);
      assert.equal(commissions.data[0]?.rideCode, 'ZRD-101');
      assert.equal(commissions.data[0]?.commissionAmount, 120);

      const gst = await service.listGstRecords({ page: 1, limit: 20, source: 'all' });
      assert.equal(gst.summary.totalGst, 55);
      assert.equal(gst.data[0]?.gstAmount, 40);
      assert.equal(gst.meta.totalCount, 2);

      const wallets = await service.listDriverWallets({ page: 1, limit: 20, status: 'all' });
      assert.equal(wallets.summary.totalAvailableBalance, 900);
      assert.equal(wallets.data[0]?.driverCode, 'DRV-101');
      assert.equal(wallets.data[0]?.availableBalance, 900);
      assert.equal(wallets.data[0]?.pendingWithdrawals, 1);
    });

    it('subtracts ACTIVE reservation holds from driver commission wallet availableBalance', async () => {
      const db = {
        client: {
          driverCommissionWallet: {
            count: async () => 1,
            findMany: async () => [
              {
                driverId: 'drv-1',
                balance: new Prisma.Decimal('500.00'),
                currency: 'INR',
                lastTransactionAt: new Date('2026-12-03T10:00:00.000Z'),
                driver: {
                  driverCode: 'DRV-500',
                  paymentModel: 'COMMISSION',
                  pendingPaymentModel: null,
                  user: {
                    phoneNumber: '+919800000001',
                    profile: { firstName: 'Suresh', lastName: 'Yadav' },
                  },
                },
              },
            ],
          },
          driverCommissionWalletTransaction: {
            groupBy: async () => [
              {
                driverId: 'drv-1',
                txnType: 'MANUAL_RECHARGE',
                _sum: { amount: new Prisma.Decimal('500.00') },
              },
            ],
          },
          driverWalletReservation: {
            groupBy: async () => [
              {
                driverId: 'drv-1',
                _sum: { totalReservedAmount: new Prisma.Decimal('500.00') },
              },
            ],
          },
        },
      };

      const svc = new AdminDriverMonetizationService(
        db as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      const res = await svc.listCommissionWallets({ page: 1, limit: 20 });

      assert.equal(res.data[0]?.balance, 500);
      assert.equal(res.data[0]?.reservedBalance, 500);
      assert.equal(res.data[0]?.availableBalance, 0);
      assert.equal(res.data[0]?.canCoverCommission, false);
    });

    it('maps prepaid recharge & subscription purposes accurately, fixes debit signs in getDriverLedger, and computes getDriverFinancialSummary', async () => {
      const driverId = '00000000-0000-4000-8000-000000000777';
      const now = new Date('2026-12-03T12:00:00.000Z');
      let capturedWhere: UnknownRecord | undefined;

      const client: UnknownRecord = {
        paymentTransaction: {
          findMany: async (args: { where: UnknownRecord }) => {
            capturedWhere = args.where;
            return [
              {
                id: 'txn-rech-1',
                rideId: null,
                userId: 'usr-drv-1',
                txnType: 'CHARGE',
                amount: new Prisma.Decimal('500.00'),
                gateway: 'RAZORPAY',
                gatewayTxnId: 'pay_rech_1',
                status: 'CAPTURED',
                gatewayFee: new Prisma.Decimal('11.80'),
                gatewayTax: new Prisma.Decimal('1.80'),
                errorCode: null,
                errorMessage: null,
                varianceStatus: null,
                reconciledBy: null,
                lastReconciledAt: null,
                createdAt: now,
                intent: { purpose: 'DRIVER_COMMISSION_RECHARGE', methodType: 'UPI' },
                ride: null,
                user: { profile: { firstName: 'Imran', lastName: 'Ali' } },
                refunds: [],
              },
            ];
          },
          count: async () => 1,
        },
        driver: {
          findUnique: async () => ({
            id: driverId,
            driverCode: 'DRV-777',
            verificationStatus: 'VERIFIED',
            isSuspended: false,
            paymentModel: 'COMMISSION',
            pendingPaymentModel: null,
            profile: { fullLegalName: 'Imran Ali' },
            user: { phoneNumber: '+919800000777', profile: null },
            wallet: {
              balance: new Prisma.Decimal('0.00'),
              lockedBalance: new Prisma.Decimal('0.00'),
            },
            commissionWallet: {
              id: 'cw-777',
              balance: new Prisma.Decimal('450.00'),
              currency: 'INR',
              lastTransactionAt: now,
            },
          }),
        },
        driverWalletTransaction: { findMany: async () => [] },
        driverCommissionWalletTransaction: {
          findMany: async () => [
            {
              id: 'cwt-1',
              txnType: 'RIDE_GST_RECOVERY',
              amount: new Prisma.Decimal('-15.00'),
              balanceAfter: new Prisma.Decimal('450.00'),
              description: 'GST recovery',
              rideId: 'ride-1',
              createdAt: now,
            },
            {
              id: 'cwt-2',
              txnType: 'ADMIN_DEBIT',
              amount: new Prisma.Decimal('-35.00'),
              balanceAfter: new Prisma.Decimal('465.00'),
              description: 'Manual correction',
              rideId: null,
              createdAt: now,
            },
          ],
          groupBy: async () => [
            { txnType: 'MANUAL_RECHARGE', _sum: { amount: new Prisma.Decimal('500.00') } },
            { txnType: 'RIDE_GST_RECOVERY', _sum: { amount: new Prisma.Decimal('-15.00') } },
            { txnType: 'ADMIN_DEBIT', _sum: { amount: new Prisma.Decimal('-35.00') } },
          ],
        },
        driverWalletReservation: {
          findMany: async () => [
            {
              id: 'res-1',
              rideId: 'ride-active-1',
              commissionAmount: new Prisma.Decimal('40.00'),
              gstRecoveryAmount: new Prisma.Decimal('10.00'),
              totalReservedAmount: new Prisma.Decimal('50.00'),
              revision: 1,
              createdAt: now,
              ride: { id: 'ride-active-1', rideCode: 'ZRD-777', status: 'IN_PROGRESS' },
            },
          ],
        },
        commissionCollectionFailure: {
          findMany: async () => [
            {
              id: 'fail-1',
              rideId: 'ride-old-1',
              kind: 'COMMISSION',
              amount: new Prisma.Decimal('25.00'),
              createdAt: now,
              ride: { id: 'ride-old-1', rideCode: 'ZRD-700', completedAt: now },
            },
          ],
        },
        driverSubscription: { findFirst: async () => null },
      };

      const { service } = createFinanceService({ client });
      const txns = await service.listTransactions({
        page: 1,
        limit: 20,
        purpose: 'DRIVER_COMMISSION_RECHARGE',
      });
      assert.ok(capturedWhere);
      assert.equal(txns.data[0]?.type, 'commission_recharge');
      assert.equal(txns.data[0]?.entityType, 'commission_wallet');
      assert.equal(txns.data[0]?.accountHolderName, 'Imran Ali');

      const ledger = await service.getDriverLedger(driverId);
      assert.equal(ledger[0]?.amount, -15);
      assert.equal(ledger[1]?.amount, -35);

      const summary = await service.getDriverFinancialSummary(driverId);
      assert.equal(summary.commissionWallet.balance, 450);
      assert.equal(summary.commissionWallet.reservedBalance, 50);
      assert.equal(summary.commissionWallet.availableBalance, 400);
      assert.equal(summary.openFailuresCount, 1);
      assert.equal(summary.openFailuresAmount, 25);
    });

    it('enforces reservation protection on ADMIN_DEBIT, validates recharge option bounds, and guards active subscription period changes', async () => {
      const driverId = '00000000-0000-4000-8000-000000000888';
      const ledgerPosts: UnknownRecord[][] = [];
      const auditWrites: UnknownRecord[] = [];
      let walletBalance = new Prisma.Decimal('300.00');
      let reservationStatus = 'ACTIVE';

      const txClient: UnknownRecord = {
        $queryRaw: async () => [{ id: driverId }],
        $queryRawUnsafe: async () => [{ id: driverId }],
        driver: { findFirst: async () => ({ id: driverId }) },
        driverSubscription: { count: async () => 2 },
        ride: {
          findUnique: async () => ({
            id: 'ride-cancel-1',
            status: 'CANCELLED_BY_CUSTOMER',
            rideCode: 'ZRD-9',
          }),
        },
        adminActivityLog: {
          create: async (args: { data: UnknownRecord }) => {
            auditWrites.push(args.data);
            return args.data;
          },
        },
      };

      const db = {
        client: txClient,
        transactionManager: {
          execute: async <T>(fn: (tx: UnknownRecord) => Promise<T>) => fn(txClient),
        },
      };

      const commissionWalletRepository = {
        getOrCreateWallet: async () => ({ id: 'cw-888', driverId, balance: walletBalance }),
        lockForUpdate: async () => ({ id: 'cw-888', driverId, balance: walletBalance }),
        sumActiveReservations: async () =>
          reservationStatus === 'ACTIVE' ? new Decimal('250.00') : new Decimal('0.00'),
        recordTransaction: async (data: UnknownRecord) => {
          walletBalance = new Prisma.Decimal(String(data.balanceAfter));
          return { id: 'txn-adj-1', ...data, createdAt: new Date() };
        },
        updateBalance: async () => {},
        lockReservationForUpdate: async () => ({
          id: 'res-888',
          driverId,
          rideId: 'ride-cancel-1',
          totalReservedAmount: new Decimal('250.00'),
          status: reservationStatus,
        }),
        resolveReservation: async () => {
          reservationStatus = 'RELEASED';
          return 1;
        },
      };

      const ledgerService = {
        postTransactionGroup: async (items: UnknownRecord[]) => {
          ledgerPosts.push(items);
          return [];
        },
      };

      const subscriptionPlanRepository = {
        findById: async () => ({
          id: 'plan-1',
          name: 'Weekly Pass',
          billingPeriod: 'WEEKLY',
          price: new Decimal('499'),
          currency: 'INR',
          status: 'ACTIVE',
        }),
      };

      const svc = new AdminDriverMonetizationService(
        db as never,
        {} as never,
        commissionWalletRepository as never,
        ledgerService as never,
        {} as never,
        subscriptionPlanRepository as never,
      );

      // Available balance is 300 - 250 = 50 -> debiting 100 must fail with 409 reservation guard
      await assert.rejects(
        () =>
          svc.adjustCommissionWallet(
            driverId,
            { direction: 'DEBIT', amount: 100, reason: 'Excess debit test' },
            { actorId: 'admin-1' },
          ),
        InsufficientAvailableBalanceDueToReservationsError,
      );

      // Releasing stale reservation on cancelled ride succeeds and frees funds
      const released = await svc.releaseStaleDriverReservation(
        driverId,
        'ride-cancel-1',
        'Cancelled ride hold stuck',
        { actorId: 'admin-1' },
      );
      assert.equal(released.status, 'RELEASED');

      // Now debiting 100 succeeds and posts balanced ledger entries + audit
      const debited = await svc.adjustCommissionWallet(
        driverId,
        { direction: 'DEBIT', amount: 100, reason: 'Chargeback clawback' },
        { actorId: 'admin-1' },
      );
      assert.equal(debited.balance, 200);
      assert.equal(ledgerPosts.length, 1);
      assert.equal(ledgerPosts[0]?.[0]?.account, 'DRIVER_COMMISSION_WALLET');
      assert.equal(ledgerPosts[0]?.[1]?.account, 'ADMIN_ADJUSTMENT_CLEARING');

      // Recharge option bounds check
      await assert.rejects(
        () => svc.createRechargeOption({ amount: 1 }, { actorId: 'admin-1' }),
        FinanceAdminError,
      );

      // Guard billingPeriod mutation when active subscribers > 0
      await assert.rejects(
        () =>
          svc.updateSubscriptionPlan(
            'plan-1',
            { billingPeriod: 'MONTHLY' },
            { actorId: 'admin-1' },
          ),
        FinanceConflictError,
      );
      assert.ok(auditWrites.length >= 2);
    });
  });

  describe('FIN-03 Shared Disputes Concerned Department assignment', () => {
    it('saves concernedDepartment, appends timeline and records AdminActivityLog', async () => {
      const disputeId = '00000000-0000-4000-8000-000000000222';
      const now = new Date('2026-12-03T11:00:00.000Z');
      const existingRow = {
        id: disputeId,
        displayCode: 'DSP-001',
        rideId: 'ride-1',
        complaintId: null,
        type: 'OVERCHARGE',
        status: 'open',
        riderUserId: 'rider-1',
        riderName: 'Asha',
        driverId: 'drv-1',
        driverName: 'Ravi',
        amount: new Prisma.Decimal('150.00'),
        requestedAmount: new Prisma.Decimal('150.00'),
        reason: 'Fare overcharge on route',
        assignedTo: null,
        assignedAt: null,
        concernedDepartment: null,
        resolvedBy: null,
        resolvedAt: null,
        resolutionType: null,
        resolutionNotes: null,
        adjustmentAmount: null,
        version: 1,
        timeline: [],
        createdAt: now,
        updatedAt: now,
      };

      const updatedStore: UnknownRecord[] = [];
      const txClient: UnknownRecord = {
        paymentDispute: {
          update: async (args: { data: UnknownRecord }) => {
            const next = { ...existingRow, ...args.data };
            updatedStore.push(next);
            return next;
          },
        },
      };
      const client: UnknownRecord = {
        paymentDispute: {
          findUnique: async () => existingRow,
        },
      };

      const { service, auditWrites } = createFinanceService({ client, txClient });
      const dto = await service.assignDisputeDepartment(
        disputeId,
        'Risk & Safety',
        'admin-1',
        'Escalating to safety ops',
      );

      assert.equal(dto.concernedDepartment, 'Risk & Safety');
      assert.equal(dto.timeline.length, 1);
      assert.equal(dto.timeline[0]?.action, 'Department Assigned');
      assert.match(dto.timeline[0]?.notes ?? '', /Risk & Safety/);
      assert.equal(auditWrites.length, 1);
      assert.equal(auditWrites[0]?.entityType, 'dispute');
      assert.deepEqual((auditWrites[0]?.metadata as UnknownRecord)?.after, {
        concernedDepartment: 'Risk & Safety',
      });
    });
  });

  describe('FIN-04 Refund Approval, Processing State Guards & Safe Retry', () => {
    const refundId = '00000000-0000-4000-8000-000000000333';
    const baseRefundRow = (over: UnknownRecord = {}) => ({
      id: refundId,
      displayCode: 'REF-001',
      rideId: null,
      disputeId: null,
      userId: 'user-1',
      riderName: 'Neha',
      refundType: 'SERVICE_ISSUE',
      amount: new Prisma.Decimal('800.00'),
      reason: 'Double payment charge',
      workflowStatus: 'requested',
      status: 'PENDING',
      createdAt: new Date('2026-12-03T09:00:00.000Z'),
      reviewedBy: null,
      reviewedAt: null,
      processedBy: null,
      completedAt: null,
      failedAt: null,
      gatewayRefundId: null,
      failureReason: null,
      lastDispatchError: null,
      dispatchAttempts: 0,
      adminNotes: null,
      approvalLevel: 'finance',
      refundSource: 'manual',
      purpose: 'DRIVER_WALLET_RECHARGE',
      timeline: [],
      transactionId: null,
      transaction: null,
      user: { profile: { firstName: 'Neha', lastName: 'Sharma' } },
      ride: null,
      ...over,
    });

    it('blocks duplicate approvals and records approver + timestamp in Finance Audit Logs', async () => {
      let currentRow = baseRefundRow();
      const auditLogs: UnknownRecord[] = [];
      const txClient: UnknownRecord = {
        $queryRaw: async () => [{ id: refundId }],
        adminActivityLog: {
          findFirst: async () => ({ actorId: 'creator-1' }),
          create: async (args: { data: UnknownRecord }) => {
            auditLogs.push(args.data);
            return args.data;
          },
        },
        refund: {
          findUniqueOrThrow: async () => currentRow,
          update: async (args: { data: UnknownRecord }) => {
            currentRow = { ...currentRow, ...args.data };
            return currentRow;
          },
        },
      };

      // Maker-checker check: same creator cannot approve > ₹500
      const { service } = createFinanceService({ txClient });
      await assert.rejects(
        () => service.approveRefund(refundId, 'creator-1', 800, 'self approve'),
        FinanceConflictError,
      );

      // Different finance admin approves
      const approved = await service.approveRefund(refundId, 'approver-2', 800, 'verified');
      assert.equal(approved.status, 'approved');
      assert.equal(approved.approvedBy, 'Finance Admin');
      assert.ok(approved.approvedAt);
      assert.equal(auditLogs.length, 1);
      const afterMeta = ((auditLogs[0]?.metadata as UnknownRecord)?.after ?? {}) as UnknownRecord;
      assert.equal(afterMeta.approvedBy, 'Finance Admin');
      assert.ok(afterMeta.approvedAt);

      // Duplicate approval from 'approved' status must fail
      await assert.rejects(
        () => service.approveRefund(refundId, 'approver-3', 800),
        FinanceConflictError,
      );
    });

    it('prevents processing rejected or unapproved refunds, maps provider failure to failed, and safely retries', async () => {
      let currentRow: UnknownRecord = baseRefundRow({
        workflowStatus: 'rejected',
        status: 'PENDING',
      });
      let processCalls = 0;

      const client: UnknownRecord = {
        refund: {
          findUnique: async () => currentRow,
        },
      };
      const txClient: UnknownRecord = {
        $queryRaw: async () => [{ id: refundId }],
        refund: {
          findUniqueOrThrow: async () => currentRow,
          update: async (args: { data: UnknownRecord }) => {
            currentRow = { ...currentRow, ...args.data };
            return currentRow;
          },
        },
      };

      const { service } = createFinanceService({
        client,
        txClient,
        refundService: {
          processPendingRefund: async () => {
            processCalls += 1;
            // First attempt simulates provider rejection; retry simulates gateway success
            if (processCalls === 1) {
              currentRow = {
                ...currentRow,
                status: 'FAILED',
                failureReason: 'Razorpay gateway timeout',
              };
            } else {
              currentRow = {
                ...currentRow,
                status: 'SUCCEEDED',
                gatewayRefundId: 'rfnd_rzp_ok_1',
              };
            }
          },
        },
      });

      // Rejected refund cannot be processed or completed
      await assert.rejects(
        () => service.markRefundProcessing(refundId, 'approver-2'),
        FinanceConflictError,
      );
      await assert.rejects(
        () => service.markRefundCompleted(refundId, 'approver-2'),
        FinanceConflictError,
      );

      // Unapproved refund cannot be processed
      currentRow = baseRefundRow({ workflowStatus: 'requested', status: 'PENDING' });
      await assert.rejects(
        () => service.markRefundProcessing(refundId, 'approver-2'),
        FinanceConflictError,
      );

      // Approved refund dispatched -> provider rejects -> transitions to workflowStatus = 'failed'
      currentRow = baseRefundRow({ workflowStatus: 'approved', status: 'PENDING' });
      const afterFail = await service.markRefundProcessing(refundId, 'approver-2');
      assert.equal(afterFail.status, 'failed');
      assert.equal(afterFail.failureReason, 'Razorpay gateway timeout');

      // Retry failed refund -> provider succeeds -> transitions to completed
      const afterRetry = await service.retryRefund(refundId, 'approver-2', 'Retrying dispatch');
      assert.equal(processCalls, 2);
      assert.equal(afterRetry.status, 'completed');
      assert.equal(afterRetry.gatewayRefundId, 'rfnd_rzp_ok_1');
    });
  });

  describe('Production Hardening Regressions (Webhook, Dispute, Transaction Truth)', () => {
    it('rejects MOCK_WEBHOOK_SECRET in Razorpay & Stripe verifiers and strips it in PaymentGatewayResolverService', async () => {
      const body = JSON.stringify({ event: 'payment.captured' });
      const ts = Math.floor(Date.now() / 1000);
      const rzpSigWithMock = createHmac('sha256', MOCK_WEBHOOK_SECRET).update(body).digest('hex');
      const stripeV1WithMock = createHmac('sha256', MOCK_WEBHOOK_SECRET)
        .update(`${ts}.${body}`)
        .digest('hex');

      assert.equal(
        verifyRazorpayWebhookSignature(body, rzpSigWithMock, MOCK_WEBHOOK_SECRET),
        false,
      );
      assert.equal(
        verifyStripeWebhookSignature(body, `t=${ts},v1=${stripeV1WithMock}`, MOCK_WEBHOOK_SECRET),
        false,
      );

      const mockSecretSettings = new Map([
        [
          PAYMENT_SETTING_KEYS.RAZORPAY_WEBHOOK_SECRET,
          { value: MOCK_WEBHOOK_SECRET, isSecret: true, version: 1 },
        ],
        [
          PAYMENT_SETTING_KEYS.STRIPE_WEBHOOK_SECRET,
          { value: MOCK_WEBHOOK_SECRET, isSecret: true, version: 1 },
        ],
      ]);
      const resolver = new PaymentGatewayResolverService({
        getCategorySettings: async () => mockSecretSettings,
      } as never);
      assert.equal(await resolver.webhookSecretFor('razorpay'), '');
      assert.deepEqual(await resolver.webhookSecretsFor('razorpay'), []);
      assert.equal(await resolver.webhookSecretFor('stripe'), '');
      assert.deepEqual(await resolver.webhookSecretsFor('stripe'), []);
    });

    it('blocks reopening closed/resolved disputes, rejects negative non-Adjust amounts, and posts Write Off / Mark Paid', async () => {
      const disputeId = '00000000-0000-4000-8000-000000000444';
      const rideId = '00000000-0000-4000-8000-000000000445';
      const baseDispute = (over: UnknownRecord = {}) => ({
        id: disputeId,
        rideId,
        riderUserId: 'rider-1',
        riderName: 'Asha',
        driverId: 'driver-1',
        driverName: 'Ramesh',
        type: 'fare_dispute',
        requestedAmount: new Prisma.Decimal('180.00'),
        amount: new Prisma.Decimal('180.00'),
        reason: 'Customer refused payment',
        evidence: null,
        concernedDepartment: 'Finance & Billing',
        status: 'investigating',
        version: 1,
        assignedTo: 'admin-1',
        resolutionType: null,
        resolutionNotes: null,
        resolvedBy: null,
        resolvedAt: null,
        timeline: [],
        createdAt: new Date('2026-12-03T08:00:00.000Z'),
        updatedAt: new Date('2026-12-03T08:00:00.000Z'),
        ride: {
          fare: { totalFare: new Prisma.Decimal('180.00') },
          driver: { profile: { firstName: 'Ramesh', lastName: '' } },
          customer: { profile: { firstName: 'Asha', lastName: '' } },
        },
        ...over,
      });

      let currentDispute = baseDispute();
      const ridePaymentCreates: UnknownRecord[] = [];
      const rideUpdates: UnknownRecord[] = [];
      const ledgerGroups: UnknownRecord[][] = [];

      const txClient: UnknownRecord = {
        $queryRaw: async () => [{ id: disputeId }],
        paymentDispute: {
          findUniqueOrThrow: async () => currentDispute,
          update: async (args: { data: UnknownRecord }) => {
            currentDispute = { ...currentDispute, ...args.data };
            return currentDispute;
          },
        },
        ride: {
          findUnique: async () => ({ paymentStatus: 'FAILED', customerId: 'rider-1' }),
          update: async (args: UnknownRecord) => {
            rideUpdates.push(args);
            return args;
          },
        },
        ridePayment: {
          findFirst: async () => null,
          create: async (args: { data: UnknownRecord }) => {
            ridePaymentCreates.push(args.data);
            return args.data;
          },
        },
      };

      const { service } = createFinanceService({
        txClient,
        ledgerService: {
          postTransactionGroup: async (entries: UnknownRecord[]) => {
            ledgerGroups.push(entries);
          },
        },
      });

      // Negative amount rejected for non-Adjust Fare resolutions
      await assert.rejects(
        () =>
          service.resolveDispute(
            disputeId,
            { resolutionType: 'Write Off', adjustmentAmount: -25 },
            'admin-1',
          ),
        FinanceAdminError,
      );

      // Direct 'resolved' via updateDisputeStatus is blocked
      await assert.rejects(
        () => service.updateDisputeStatus(disputeId, 'resolved', 'admin-1'),
        FinanceConflictError,
      );

      // Write Off creates WRITTEN_OFF RidePayment and credits CUSTOMER_RECEIVABLE
      const writtenOff = await service.resolveDispute(
        disputeId,
        {
          resolutionType: 'Write Off',
          adjustmentAmount: 180,
          resolutionNotes: 'Approved write-off',
        },
        'admin-1',
      );
      assert.equal(writtenOff.status, 'resolved');
      assert.equal(ridePaymentCreates.length, 1);
      assert.equal(ridePaymentCreates[0]?.status, 'WRITTEN_OFF');
      assert.equal(ledgerGroups.length, 1);
      assert.equal(ledgerGroups[0]?.[1]?.account, 'CUSTOMER_RECEIVABLE');

      // Closed/resolved dispute cannot be reopened
      await assert.rejects(
        () => service.updateDisputeStatus(disputeId, 'investigating', 'admin-1'),
        FinanceConflictError,
      );

      // Reset to investigating and verify Mark Paid marks Ride PAID cleanly
      currentDispute = baseDispute({ status: 'investigating', version: 2 });
      const markedPaid = await service.resolveDispute(
        disputeId,
        { resolutionType: 'Mark Paid', adjustmentAmount: 180 },
        'admin-1',
      );
      assert.equal(markedPaid.status, 'resolved');
      assert.equal(rideUpdates.length, 1);
      assert.equal((rideUpdates[0]?.data as UnknownRecord)?.paymentStatus, 'PAID');
    });

    it('does not invent rideFare, settlementImpact, or synthetic links on non-ride payments', async () => {
      const txnId = '00000000-0000-4000-8000-000000000555';
      const { service } = createFinanceService({
        client: {
          paymentTransaction: {
            findUnique: async () => ({
              id: txnId,
              rideId: null,
              userId: 'user-drv-1',
              txnType: 'SUBSCRIPTION_PURCHASE',
              amount: new Prisma.Decimal('499.00'),
              gateway: 'RAZORPAY',
              gatewayTxnId: 'pay_sub_1',
              status: 'CAPTURED',
              gatewayFee: new Prisma.Decimal('11.80'),
              gatewayTax: new Prisma.Decimal('1.80'),
              errorCode: null,
              errorMessage: null,
              varianceStatus: null,
              reconciledBy: null,
              lastReconciledAt: null,
              createdAt: new Date('2026-12-03T11:00:00.000Z'),
              intent: { purpose: 'DRIVER_SUBSCRIPTION', methodType: 'UPI' },
              ride: null,
              user: {
                profile: { firstName: 'Suresh', lastName: 'K' },
                driver: { id: 'drv-100', driverCode: 'DRV-100' },
              },
              refunds: [],
            }),
          },
        },
      });

      const dto = await service.getTransaction(txnId);
      assert.equal(dto.rideFare, 0);
      assert.equal(dto.settlementImpact, 0);
      assert.equal(dto.fareBreakdown, undefined);
      assert.equal(dto.riderId, undefined);
      assert.equal(dto.payerUserId, 'user-drv-1');
      assert.equal(dto.driverId, 'drv-100');
      assert.equal(dto.driverCode, 'DRV-100');
      assert.deepEqual(dto.linkedDisputes, []);
      assert.equal(dto.linkedSettlement, undefined);
      assert.equal(dto.linkedRefundId, undefined);
    });

    it('resolves COLLECTION_FAILURE commissions to ride/driver, excludes SKIPPED_DRIVER_LIABLE in GST SQL, and credits DRIVER_COMMISSION_WALLET on commission-driver disputes', async () => {
      const now = new Date('2026-12-03T12:00:00.000Z');
      const rideId = '00000000-0000-4000-8000-000000000801';
      const failureId = '00000000-0000-4000-8000-000000000802';
      const disputeId = '00000000-0000-4000-8000-000000000803';
      const gstSqlSeen: string[] = [];

      const client: UnknownRecord = {
        $queryRaw: async (strings: TemplateStringsArray) => {
          const text = strings.join('?');
          gstSqlSeen.push(text);
          if (text.includes('total_commission')) {
            return [{ total_commission: new Prisma.Decimal('80.00'), entry_count: 1n }];
          }
          if (text.includes('AS ledger_gst')) {
            return [{ ledger_gst: new Prisma.Decimal('20.00'), ledger_count: 1n }];
          }
          if (text.includes('AS unposted_gst')) {
            return [{ unposted_gst: new Prisma.Decimal('0.00'), unposted_count: 0n }];
          }
          if (text.includes('SELECT COUNT(*) AS total FROM (')) {
            return [{ total: 1n }];
          }
          return [];
        },
        paymentLedgerEntry: {
          findMany: async () => [
            {
              id: 'ple-fail-rec-1',
              entryGroup: 'grp-rec-1',
              direction: 'CREDIT',
              amount: new Prisma.Decimal('80.00'),
              referenceType: 'COLLECTION_FAILURE',
              referenceId: failureId,
              description: 'Recovered commission',
              createdAt: now,
            },
          ],
          count: async () => 1,
        },
        commissionCollectionFailure: {
          findMany: async () => [{ id: failureId, rideId }],
        },
        ride: {
          findMany: async () => [
            {
              id: rideId,
              rideCode: 'ZRD-REC-801',
              status: 'COMPLETED',
              completedAt: now,
              fare: {
                totalFare: new Prisma.Decimal('400.00'),
                platformCommission: new Prisma.Decimal('80.00'),
              },
              driver: {
                id: 'drv-comm-1',
                driverCode: 'DRV-801',
                profile: { fullLegalName: 'Arjun Patel' },
                user: { phoneNumber: '+919876500801', profile: null },
              },
            },
          ],
        },
      };

      const { service } = createFinanceService({ client });
      const commissions = await service.listCommissions({ page: 1, limit: 20 });
      assert.equal(commissions.data[0]?.rideCode, 'ZRD-REC-801');
      assert.equal(commissions.data[0]?.driverName, 'Arjun Patel');
      assert.equal(commissions.data[0]?.grossFare, 400);

      await service.listGstRecords({ page: 1, limit: 20, source: 'all' });
      assert.ok(
        gstSqlSeen.some(
          (sql) => sql.includes('ride_settlement_steps') && sql.includes('SKIPPED_DRIVER_LIABLE'),
        ),
        'Expected unposted GST query to exclude SKIPPED_DRIVER_LIABLE steps',
      );

      const commissionCredits: UnknownRecord[] = [];
      const disputeLedgerGroups: UnknownRecord[][] = [];
      const txClient: UnknownRecord = {
        $queryRaw: async () => [{ id: disputeId }],
        paymentDispute: {
          findUniqueOrThrow: async () => ({
            id: disputeId,
            rideId,
            riderUserId: 'r-1',
            riderName: 'Kiran Rao',
            driverId: 'drv-comm-1',
            driverName: 'Arjun Patel',
            type: 'FARE_DIFFERENCE',
            status: 'investigating',
            amount: new Prisma.Decimal('95.00'),
            requestedAmount: new Prisma.Decimal('95.00'),
            reason: 'Fare dispute',
            version: 1,
            timeline: [],
            createdAt: now,
            updatedAt: now,
          }),
          update: async (args: { data: UnknownRecord }) => ({
            id: disputeId,
            rideId,
            riderUserId: 'r-1',
            riderName: 'Kiran Rao',
            driverId: 'drv-comm-1',
            driverName: 'Arjun Patel',
            type: 'FARE_DIFFERENCE',
            status: args.data.status,
            amount: new Prisma.Decimal('95.00'),
            requestedAmount: new Prisma.Decimal('95.00'),
            reason: 'Fare dispute',
            resolvedAt: now,
            version: 2,
            timeline: args.data.timeline ?? [],
            createdAt: now,
            updatedAt: now,
          }),
        },
        driver: {
          findUnique: async () => ({ id: 'drv-comm-1', paymentModel: 'COMMISSION' }),
        },
      };

      const { service: disputeSvc } = createFinanceService({
        txClient,
        ledgerService: {
          postTransactionGroup: async (entries: UnknownRecord[]) => {
            disputeLedgerGroups.push(entries);
          },
        },
        commissionWalletService: {
          adminCreditInTx: async (
            driverId: string,
            amount: Decimal,
            _tx: unknown,
            ref: { referenceId?: string | null; description: string },
          ) => {
            commissionCredits.push({ driverId, amount: amount.toNumber(), ref });
          },
        },
      });

      const resolved = await disputeSvc.resolveDispute(
        disputeId,
        { resolutionType: 'Reverse Driver Due', adjustmentAmount: 95, resolutionNotes: 'Goodwill' },
        'admin-1',
      );
      assert.equal(resolved.status, 'resolved');
      assert.equal(commissionCredits.length, 1);
      assert.equal(commissionCredits[0]?.driverId, 'drv-comm-1');
      assert.equal(commissionCredits[0]?.amount, 95);
      assert.equal(disputeLedgerGroups[0]?.[1]?.account, 'DRIVER_COMMISSION_WALLET');
    });

    it('E2E: supports driver gateway refund lookup by gatewayTxnId, full-plan guard, synchronous completion, and Razorpay chargeback webhooks', async () => {
      // 1. Razorpay chargeback webhook parsing (payment.dispute.created & payment.dispute.won)
      const createdCb = parseRazorpayWebhook(
        {
          event: 'payment.dispute.created',
          created_at: Math.floor(Date.now() / 1000),
          payload: {
            dispute: {
              entity: {
                id: 'disp_rzp_100',
                payment_id: 'pay_U8fegpKhmm1VVL',
                amount: 12300,
                currency: 'INR',
                reason_code: 'fraud',
                respond_by: Math.floor(Date.now() / 1000) + 86400,
                status: 'open',
              },
            },
          },
        },
        'evt_cb_100',
      );
      assert.equal(createdCb.chargeback?.id, 'disp_rzp_100');
      assert.equal(createdCb.chargeback?.paymentId, 'pay_U8fegpKhmm1VVL');
      assert.equal(createdCb.chargeback?.amountPaise, 12300);
      assert.equal(createdCb.chargeback?.reasonCode, 'fraud');

      const chargebacksStored: UnknownRecord[] = [];
      const webhookSecret = 'whsec_live_zaroorat_super_secret';
      const rawBody = JSON.stringify({
        event: 'payment.dispute.created',
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          dispute: {
            entity: {
              id: 'disp_rzp_100',
              payment_id: 'pay_U8fegpKhmm1VVL',
              amount: 12300,
              currency: 'INR',
              reason_code: 'fraud',
              status: 'open',
            },
          },
        },
      });
      const sig = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

      const webhookTx: UnknownRecord = {
        chargeback: {
          findFirst: async () => null,
          create: async (args: { data: UnknownRecord }) => {
            chargebacksStored.push(args.data);
            return args.data;
          },
          update: async () => {},
        },
      };
      const webhookSvc = new WebhookService(
        {
          findOrPersist: async () => ({ event: { id: 'wevt-1' }, isDuplicate: false }),
          markProcessed: async () => {},
        } as never,
        {} as never,
        { webhookSecretsFor: async () => [webhookSecret] } as never,
        { execute: async <T>(fn: (tx: UnknownRecord) => Promise<T>) => fn(webhookTx) } as never,
        {
          webhookReceived: () => {},
          webhookDuplicate: () => {},
          webhookFailure: () => {},
        } as never,
        undefined,
        undefined,
        undefined,
        {
          findLatestTransactionByGatewayTxnId: async () => ({
            id: '00000000-0000-4000-8000-000000000801',
            intentId: 'intent-1',
            rideId: null,
          }),
        } as never,
      );

      const cbResult = await webhookSvc.handleGatewayWebhook({
        gateway: 'razorpay',
        rawBody,
        signature: sig,
        payload: JSON.parse(rawBody),
        eventIdHeader: 'evt_cb_live_1',
      });
      assert.equal(cbResult.outcome, 'CHARGEBACK_RECORDED');
      assert.equal(chargebacksStored.length, 1);
      assert.equal(chargebacksStored[0]?.gatewayCaseId, 'disp_rzp_100');
      assert.equal(chargebacksStored[0]?.status, 'OPEN');

      // 2. Admin createRefund by gatewayTxnId -> DTO exposes driverId/driverCode/gatewayTxnId & rejects partial subscription refund
      const txnId = '00000000-0000-4000-8000-000000000801';
      let currentPurpose = 'DRIVER_COMMISSION_RECHARGE';
      const createdRefunds: UnknownRecord[] = [];
      const mockTxnRow = () => ({
        id: txnId,
        userId: 'u-drv-1',
        rideId: null,
        amount: new Prisma.Decimal('123.00'),
        status: 'SUCCEEDED',
        gateway: 'razorpay',
        gatewayTxnId: 'pay_U8fegpKhmm1VVL',
        user: {
          profile: { firstName: 'saaa', lastName: '' },
          driver: { id: 'drv-101', driverCode: 'DRV-101' },
        },
        ride: null,
        intent: { purpose: currentPurpose },
        refunds: [],
      });
      const { service: refundAdminSvc } = createFinanceService({
        client: {
          paymentTransaction: {
            findFirst: async () => ({ id: txnId }),
          },
          refund: {
            findUnique: async () => createdRefunds[0] ?? null,
          },
        },
        txClient: {
          $queryRaw: async () => [{ id: txnId }],
          $executeRawUnsafe: async () => 1,
          paymentTransaction: {
            findUnique: async () => mockTxnRow(),
          },
          adminActivityLog: {
            findFirst: async () => null,
            create: async () => ({}),
          },
          refund: {
            count: async () => 5,
            create: async (args: { data: UnknownRecord }) => {
              const row = {
                ...args.data,
                id: '00000000-0000-4000-8000-000000000802',
                createdAt: new Date('2026-12-06T11:00:00.000Z'),
                reviewedAt: null,
                completedAt: null,
                failedAt: null,
                gatewayRefundId: null,
                failureReason: null,
                lastDispatchError: null,
                dispatchAttempts: 0,
                user: mockTxnRow().user,
                ride: null,
                transaction: mockTxnRow(),
              };
              createdRefunds[0] = row;
              return row;
            },
          },
        },
      });

      const created = await refundAdminSvc.createRefund(
        {
          gatewayTxnId: 'pay_U8fegpKhmm1VVL',
          refundType: 'WALLET_RECHARGE_REFUND',
          requestedAmount: 123,
          reason: 'Duplicate UPI top-up',
          refundSource: 'manual',
        },
        'admin-1',
      );
      assert.equal(created.driverId, 'drv-101');
      assert.equal(created.driverCode, 'DRV-101');
      assert.equal(created.gatewayTxnId, 'pay_U8fegpKhmm1VVL');
      assert.equal(created.riderId, '');
      assert.equal(created.isGatewayRefundable, true);

      // Subscription payment requires full refund upfront at creation
      currentPurpose = 'DRIVER_SUBSCRIPTION_PAYMENT';
      await assert.rejects(
        () =>
          refundAdminSvc.createRefund(
            {
              gatewayTxnId: 'pay_U8fegpKhmm1VVL',
              refundType: 'SUBSCRIPTION_PLAN_REFUND',
              requestedAmount: 50,
              reason: 'Partial plan attempt',
              refundSource: 'manual',
            },
            'admin-1',
          ),
        FinanceConflictError,
      );
    });
  });
});
