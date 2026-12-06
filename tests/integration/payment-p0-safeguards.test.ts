import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { container } from '../../src/core/di.js';
import { paymentConfig } from '../../src/config/payment/payment.config.js';
import { hashPassword } from '../../src/modules/auth/utils/password.js';
import {
  MockGatewayProvider,
  mockGatewayControl,
} from '../../src/modules/payments/services/gateway/mock.gateway.js';
import type {
  OrderPayments,
  ProviderPayment,
} from '../../src/modules/payments/services/gateway/gateway.provider.js';
import type { FeatureFlagService } from '../../src/modules/admin/system-settings/platform/services/feature-flag.service.js';
import { PAYMENT_FEATURE_FLAG_KEYS } from '../../src/modules/admin/system-settings/platform/constants/payment-feature-flags.constants.js';
import type { PaymentIntentReconciliationJob } from '../../src/modules/payments/jobs/payment-intent-reconciliation.job.js';
import type { ProviderSweepJob } from '../../src/modules/payments/jobs/payment-provider-sweep.job.js';
import type { ReconciliationJob } from '../../src/modules/payments/jobs/reconciliation.job.js';
import type { WebhookRepository } from '../../src/modules/payments/repositories/webhook.repository.js';
import { WebhookService } from '../../src/modules/payments/services/webhook/webhook.service.js';
import type { PaymentGatewayResolverService } from '../../src/modules/payments/services/gateway/payment-gateway-resolver.service.js';
import type { PaymentMetrics } from '../../src/modules/payments/metrics/payment.metrics.js';
import type { TransactionManager } from '../../src/core/database/TransactionManager.js';
import { LEDGER_ACCOUNTS } from '../../src/modules/payments/constants/payment.constants.js';
import { Decimal } from '../../src/modules/payments/types/index.js';

import {
  bootApp,
  bootEventConsumers,
  db,
  drainOutbox,
  loginAs,
  resetState,
  type LoggedInUser,
} from './helpers/harness.js';
import { grantRole, makeDriver, makeSubscriptionPlan } from './helpers/fixtures.js';

function signWebhook(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

describe('payment P0 production safeguards (integration)', () => {
  let app: FastifyInstance;
  let stopConsumers: () => void;

  before(async () => {
    app = await bootApp();
    stopConsumers = bootEventConsumers();
  });

  after(async () => {
    stopConsumers();
    await app.close();
  });

  afterEach(async () => {
    mockGatewayControl.reset();
    await resetState();
  });

  async function loginAdmin(
    phone: string,
    email: string,
    role: string = 'system_admin',
  ): Promise<{ authHeader: { authorization: string }; userId: string }> {
    const seed = await loginAs(app, phone);
    await grantRole(seed.userId, role);
    await db().client.user.update({
      where: { id: seed.userId },
      data: {
        email,
        passwordHash: hashPassword('Admin@12345'),
        isEmailVerified: true,
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/login',
      payload: { email, password: 'Admin@12345' },
    });
    assert.equal(res.statusCode, 200, res.payload);
    return {
      authHeader: { authorization: `Bearer ${res.json().accessToken}` },
      userId: seed.userId,
    };
  }

  async function setupCommissionDriver(
    phone: string,
  ): Promise<{ user: LoggedInUser; driverId: string }> {
    const seeded = await loginAs(app, phone);
    await grantRole(seeded.userId, 'driver');
    const driverId = await makeDriver(seeded.userId, {
      verified: true,
      paymentModel: 'COMMISSION',
      commissionWalletBalance: 0,
    });
    const user = await loginAs(app, phone);
    return { user, driverId };
  }

  async function postRazorpayWebhook(
    payload: Record<string, unknown>,
    secret = paymentConfig.razorpayWebhookSecret ?? paymentConfig.webhookSecret,
    eventId = `evt_${randomUUID()}`,
  ) {
    const body = JSON.stringify(payload);
    return app.inject({
      method: 'POST',
      url: '/api/v1/payments/webhooks/razorpay',
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': signWebhook(body, secret),
        'x-razorpay-event-id': eventId,
      },
      payload: body,
    });
  }

  async function netLedgerBalance(
    account: string,
    filter?: { referenceId?: string; accountRefId?: string },
  ): Promise<number> {
    const entries = await db().client.paymentLedgerEntry.findMany({
      where: {
        account,
        ...(filter?.referenceId ? { referenceId: filter.referenceId } : {}),
        ...(filter?.accountRefId ? { accountRefId: filter.accountRefId } : {}),
      },
    });
    return entries
      .reduce(
        (acc, e) => (e.direction === 'CREDIT' ? acc.add(e.amount) : acc.sub(e.amount)),
        new Decimal(0),
      )
      .toNumber();
  }

  it('enforces pilot_mode allowlist on recharge & subscriptions and writes append-only WAL transitions', async () => {
    const admin = await loginAdmin('+919876700001', 'p0-pilot@zaroorat.test');
    const allowed = await setupCommissionDriver('+919876700002');
    const blocked = await setupCommissionDriver('+919876700003');
    const planId = await makeSubscriptionPlan({ billingPeriod: 'WEEKLY', price: 399 });

    const setPilot = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/integrations/payment',
      headers: admin.authHeader,
      payload: { driverPayments: { pilotDriverIds: [allowed.driverId] } },
    });
    assert.equal(setPilot.statusCode, 200, setPilot.payload);

    await container.resolve<FeatureFlagService>('featureFlagService').ensureSeeded();
    await db().client.featureFlag.update({
      where: { key: PAYMENT_FEATURE_FLAG_KEYS.PILOT_MODE },
      data: { status: 'ON', isActive: true, rolloutPercentage: 100 },
    });

    // Non-allowlisted driver is blocked before any payment or subscription row is created.
    const blockedRecharge = await app.inject({
      method: 'POST',
      url: '/api/v1/payments/driver-wallet/recharge',
      headers: { ...blocked.user.authHeader, 'idempotency-key': randomUUID() },
      payload: { amount: 500 },
    });
    assert.equal(blockedRecharge.statusCode, 503, blockedRecharge.payload);
    assert.equal(blockedRecharge.json().error.code, 'PAYMENTS_UNAVAILABLE');
    assert.equal(
      await db().client.paymentIntent.count({ where: { userId: blocked.user.userId } }),
      0,
    );

    const blockedSub = await app.inject({
      method: 'POST',
      url: '/api/v1/subscriptions',
      headers: { ...blocked.user.authHeader, 'idempotency-key': randomUUID() },
      payload: { planId },
    });
    assert.equal(blockedSub.statusCode, 503, blockedSub.payload);
    assert.equal(blockedSub.json().error.code, 'PAYMENTS_UNAVAILABLE');
    assert.equal(
      await db().client.driverSubscription.count({ where: { driverId: blocked.driverId } }),
      0,
    );

    // Allowlisted driver completes recharge and accumulates append-only WAL events.
    const okRecharge = await app.inject({
      method: 'POST',
      url: '/api/v1/payments/driver-wallet/recharge',
      headers: { ...allowed.user.authHeader, 'idempotency-key': randomUUID() },
      payload: { amount: 500 },
    });
    assert.equal(okRecharge.statusCode, 200, okRecharge.payload);
    const { intentId, gatewayIntentId } = okRecharge.json().data as {
      intentId: string;
      gatewayIntentId: string;
    };

    const hook = await postRazorpayWebhook({
      event: 'payment.captured',
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: `pay_${randomUUID().slice(0, 12)}`,
            order_id: gatewayIntentId,
            amount: 50000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
    assert.equal(hook.statusCode, 200, hook.payload);
    await drainOutbox();

    const wal = await db().client.paymentIntentEvent.findMany({
      where: { intentId },
      orderBy: { createdAt: 'asc' },
    });
    assert.deepEqual(
      wal.map((e) => [e.eventType, e.toStatus]),
      [
        ['WAL_CREATED', 'CREATED'],
        ['GATEWAY_ORDER_CREATED', 'PENDING'],
        ['STATUS_TRANSITION', 'SUCCEEDED'],
      ],
    );

    // Append-only trigger rejects UPDATE and DELETE on payment_intent_events.
    await assert.rejects(
      () =>
        db().client.$executeRaw`
          UPDATE "payment_intent_events" SET "reason" = 'tampered' WHERE "id" = ${wal[0]!.id}::uuid
        `,
    );
    await assert.rejects(
      () =>
        db().client.$executeRaw`
          DELETE FROM "payment_intent_events" WHERE "id" = ${wal[0]!.id}::uuid
        `,
    );
  });

  it('supports webhook secret rotation, concurrent deduplication, retry parking, and external refund flagging', async () => {
    const admin = await loginAdmin('+919876700010', 'p0-webhook@zaroorat.test');
    const driver = await setupCommissionDriver('+919876700011');

    const init = await app.inject({
      method: 'POST',
      url: '/api/v1/payments/driver-wallet/recharge',
      headers: { ...driver.user.authHeader, 'idempotency-key': randomUUID() },
      payload: { amount: 400 },
    });
    assert.equal(init.statusCode, 200, init.payload);
    const { gatewayIntentId } = init.json().data as { intentId: string; gatewayIntentId: string };

    // Rotate Razorpay webhook secret while keeping previous secret valid for 10 minutes.
    const oldSecret = paymentConfig.razorpayWebhookSecret ?? paymentConfig.webhookSecret;
    const newSecret = 'rotated-secret-2026-prod-test-001';
    const rotateRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/integrations/payment',
      headers: admin.authHeader,
      payload: {
        providers: {
          razorpay: {
            webhookSecret: newSecret,
            previousWebhookSecret: oldSecret,
            previousWebhookSecretExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          },
        },
      },
    });
    assert.equal(rotateRes.statusCode, 200, rotateRes.payload);

    // Masked response never leaks raw previousWebhookSecret.
    const getSettings = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/settings/integrations/payment',
      headers: admin.authHeader,
    });
    assert.equal(getSettings.statusCode, 200);
    assert.ok(!JSON.stringify(getSettings.json()).includes(newSecret));
    assert.ok(!JSON.stringify(getSettings.json()).includes(oldSecret));

    // Concurrent deliveries signed with BOTH previous and current secrets for the same event id:
    // serialized by INSERT ON CONFLICT + SELECT FOR UPDATE, wallet credited only once.
    const sharedEventId = `evt_concurrent_${randomUUID()}`;
    const capturedPaymentId = `pay_${randomUUID().slice(0, 12)}`;
    const capturedPayload = {
      event: 'payment.captured',
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: capturedPaymentId,
            order_id: gatewayIntentId,
            amount: 40000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    };
    const [d1, d2] = await Promise.all([
      postRazorpayWebhook(capturedPayload, oldSecret, sharedEventId),
      postRazorpayWebhook(capturedPayload, newSecret, sharedEventId),
    ]);
    assert.equal(d1.statusCode, 200, d1.payload);
    assert.equal(d2.statusCode, 200, d2.payload);

    const dupFlags = [d1.json().isDuplicate, d2.json().isDuplicate].sort();
    assert.deepEqual(dupFlags, [false, true]);

    const wallet = await db().client.driverCommissionWallet.findUniqueOrThrow({
      where: { driverId: driver.driverId },
    });
    assert.equal(Number(wallet.balance), 400);

    // Expire previousWebhookSecret -> old secret rejected with 401.
    const expireRotate = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/integrations/payment',
      headers: admin.authHeader,
      payload: {
        providers: {
          razorpay: {
            previousWebhookSecretExpiresAt: new Date(Date.now() - 60_000).toISOString(),
          },
        },
      },
    });
    assert.equal(expireRotate.statusCode, 200);
    const rejectedOld = await postRazorpayWebhook(
      capturedPayload,
      oldSecret,
      `evt_expired_${randomUUID()}`,
    );
    assert.equal(rejectedOld.statusCode, 401);

    // Unknown refund.processed webhook against the captured payment opens EXTERNAL_REFUND case.
    const refundRes = await postRazorpayWebhook(
      {
        event: 'refund.processed',
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          refund: {
            entity: {
              id: `rfnd_${randomUUID().slice(0, 12)}`,
              payment_id: capturedPaymentId,
              amount: 40000,
              currency: 'INR',
              status: 'processed',
            },
          },
        },
      },
      newSecret,
    );
    assert.equal(refundRes.statusCode, 200, refundRes.payload);
    assert.equal(refundRes.json().outcome, 'EXTERNAL_REFUND');
    const extCase = await db().client.paymentReviewCase.findFirst({
      where: { kind: 'EXTERNAL_REFUND', providerPaymentId: capturedPaymentId },
    });
    assert.ok(extCase);

    // Simulated handler failure persists attempt counter & parks at max attempts (5).
    const webhookRepo = container.resolve<WebhookRepository>('webhookRepo');
    const gatewayResolver = container.resolve<PaymentGatewayResolverService>('gatewayResolver');
    const txManager = container.resolve<TransactionManager>('txManager');
    const paymentMetrics = container.resolve<PaymentMetrics>('paymentMetrics');

    const failingIntentSvc = {
      findByGatewayReference: async () => ({ id: randomUUID() }),
      applyConfirmation: async () => {
        throw new Error('transient downstream outage');
      },
    };
    const failingWebhookSvc = new WebhookService(
      webhookRepo,
      failingIntentSvc as never,
      gatewayResolver,
      txManager,
      paymentMetrics,
    );
    const stormPayload = {
      event: 'payment.captured',
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: `pay_storm_${randomUUID().slice(0, 8)}`,
            order_id: gatewayIntentId,
            amount: 40000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    };
    const stormRaw = JSON.stringify(stormPayload);
    const stormSig = signWebhook(stormRaw, newSecret);
    const stormEventId = `evt_storm_${randomUUID()}`;

    for (
      let attempt = 1;
      attempt <= paymentConfig.razorpayWebhookMaxProcessingAttempts;
      attempt++
    ) {
      await assert.rejects(() =>
        failingWebhookSvc.handleGatewayWebhook({
          gateway: 'razorpay',
          rawBody: stormRaw,
          signature: stormSig,
          payload: stormPayload,
          eventIdHeader: stormEventId,
        }),
      );
    }

    const parkedRow = await db().client.gatewayEvent.findUniqueOrThrow({
      where: { gateway_gatewayEventId: { gateway: 'razorpay', gatewayEventId: stormEventId } },
    });
    assert.equal(parkedRow.processingAttempts, paymentConfig.razorpayWebhookMaxProcessingAttempts);
    assert.equal(parkedRow.processed, true);
    assert.equal(parkedRow.outcome, 'PARKED');
    assert.ok(parkedRow.lastError?.includes('transient downstream outage'));

    // Next redelivery is deduped immediately instead of looping.
    const afterPark = await postRazorpayWebhook(stormPayload, newSecret, stormEventId);
    assert.equal(afterPark.statusCode, 200);
    assert.equal(afterPark.json().isDuplicate, true);
    assert.equal(afterPark.json().outcome, 'PARKED');
  });

  it('posts balanced ledger entries on admin commission wallet top-up and reconciles keyset-paginated commission wallets', async () => {
    const admin = await loginAdmin('+919876700020', 'p0-topup@zaroorat.test');
    const driver = await setupCommissionDriver('+919876700021');

    const topUpRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/drivers/${driver.driverId}/wallet/topup`,
      headers: admin.authHeader,
      payload: { amount: 250, notes: 'Goodwill adjustment for payout delay' },
    });
    assert.equal(topUpRes.statusCode, 200, topUpRes.payload);

    const ledgerGroup = await db().client.paymentLedgerEntry.findMany({
      where: { referenceType: 'COMMISSION_WALLET_ADMIN_CREDIT' },
    });
    assert.equal(ledgerGroup.length, 2);
    assert.equal(await netLedgerBalance(LEDGER_ACCOUNTS.ADMIN_ADJUSTMENT_CLEARING), -250);
    assert.equal(
      await netLedgerBalance(LEDGER_ACCOUNTS.DRIVER_COMMISSION_WALLET, {
        accountRefId: driver.driverId,
      }),
      250,
    );

    const reconciliationJob = container.resolve<ReconciliationJob>('reconciliationJob');
    const cleanReport = await reconciliationJob.run();
    assert.equal(cleanReport.scanned >= 1, true);
    assert.equal(cleanReport.mismatched, 0);

    // Tamper wallet balance to verify commission wallet drift detection.
    await db().client.driverCommissionWallet.update({
      where: { driverId: driver.driverId },
      data: { balance: 999 },
    });
    const driftReport = await reconciliationJob.run();
    assert.equal(driftReport.mismatched, 1);

    const runs = await db().client.paymentReconciliationRun.findMany({
      where: { job: 'wallet_reconciliation', status: 'SUCCEEDED' },
    });
    assert.equal(runs.length, 2);
  });

  it('runs PaymentIntentReconciliationJob (FAILED recovery, authorized retention, 5-day expiry) and ProviderSweepJob', async () => {
    const driver = await setupCommissionDriver('+919876700030');

    // Create 3 real intents via HTTP checkout so all invariants are real.
    const mkIntent = async () => {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/payments/driver-wallet/recharge',
        headers: { ...driver.user.authHeader, 'idempotency-key': randomUUID() },
        payload: { amount: 300 },
      });
      assert.equal(r.statusCode, 200, r.payload);
      return r.json().data as { intentId: string; gatewayIntentId: string };
    };

    const failedToRecover = await mkIntent();
    const oldAuthorized = await mkIntent();
    const oldAbandoned = await mkIntent();

    // Also create a stalled pre-gateway WAL CREATED intent (> 5 days).
    const staleWal = await db().client.paymentIntent.create({
      data: {
        userId: driver.user.userId,
        amount: 200,
        currency: 'INR',
        methodType: 'UPI',
        idempotencyKey: `stale-wal-${randomUUID()}`,
        status: 'CREATED',
        gateway: 'mock',
        gatewayIntentId: null,
        purpose: 'DRIVER_COMMISSION_RECHARGE',
      },
    });

    await db().client.paymentIntent.update({
      where: { id: failedToRecover.intentId },
      data: { status: 'FAILED' },
    });
    await db().client.$executeRaw`
      UPDATE "payment_intents"
      SET "created_at" = NOW() - INTERVAL '6 days', "updated_at" = NOW() - INTERVAL '6 days'
      WHERE "id" IN (${oldAuthorized.intentId}::uuid, ${oldAbandoned.intentId}::uuid, ${staleWal.id}::uuid)
    `;

    const origFetchOrderPayments = MockGatewayProvider.prototype.fetchOrderPayments;
    const origConfirmIntent = MockGatewayProvider.prototype.confirmIntent;
    const origListPayments = MockGatewayProvider.prototype.listPayments;

    try {
      MockGatewayProvider.prototype.fetchOrderPayments = async (
        orderId: string,
      ): Promise<OrderPayments> => {
        if (orderId === failedToRecover.gatewayIntentId) {
          return {
            kind: 'captured',
            payment: {
              id: `pay_rec_${orderId}`,
              orderId,
              amountPaise: 30000,
              currency: 'INR',
              status: 'captured',
              method: 'upi',
              createdAt: new Date(),
            },
            additionalCaptures: [],
          };
        }
        if (orderId === oldAuthorized.gatewayIntentId) {
          return {
            kind: 'pending',
            payment: {
              id: `pay_auth_${orderId}`,
              orderId,
              amountPaise: 30000,
              currency: 'INR',
              status: 'authorized',
              method: 'card',
              createdAt: new Date(),
            },
            additionalCaptures: [],
          };
        }
        return { kind: 'none', additionalCaptures: [] };
      };
      MockGatewayProvider.prototype.confirmIntent = async (id: string) => ({
        gatewayIntentId: id,
        status: 'SUCCEEDED',
      });

      const intentReconJob = container.resolve<PaymentIntentReconciliationJob>(
        'paymentIntentReconciliationJob',
      );
      const report = await intentReconJob.run();
      assert.equal(report.scanned, 4);
      assert.equal(report.transitioned, 3);
      assert.equal(report.expired, 2);
      assert.equal(report.stillPending, 1);

      const recovered = await db().client.paymentIntent.findUniqueOrThrow({
        where: { id: failedToRecover.intentId },
      });
      assert.equal(recovered.status, 'SUCCEEDED');

      const keptAuth = await db().client.paymentIntent.findUniqueOrThrow({
        where: { id: oldAuthorized.intentId },
      });
      assert.equal(keptAuth.status, 'PENDING');

      const expiredOrder = await db().client.paymentIntent.findUniqueOrThrow({
        where: { id: oldAbandoned.intentId },
      });
      assert.equal(expiredOrder.status, 'EXPIRED');

      const expiredWal = await db().client.paymentIntent.findUniqueOrThrow({
        where: { id: staleWal.id },
      });
      assert.equal(expiredWal.status, 'EXPIRED');

      // ProviderSweepJob picks up an un-webhooked capture and an unknown-order capture.
      const sweepIntent = await mkIntent();
      const unknownOrderId = `order_unknown_${randomUUID().slice(0, 8)}`;
      const unknownPaymentId = `pay_unknown_${randomUUID().slice(0, 8)}`;
      MockGatewayProvider.prototype.listPayments = async (): Promise<ProviderPayment[]> => [
        {
          id: `pay_sweep_${sweepIntent.intentId.slice(0, 8)}`,
          orderId: sweepIntent.gatewayIntentId,
          amountPaise: 30000,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
          createdAt: new Date(),
        },
        {
          id: unknownPaymentId,
          orderId: unknownOrderId,
          amountPaise: 45000,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
          createdAt: new Date(),
        },
      ];

      const sweepJob = container.resolve<ProviderSweepJob>('providerSweepJob');
      const sweepReport = await sweepJob.run();
      assert.equal(sweepReport.applied, 1);
      assert.equal(sweepReport.reviewed, 1);

      const swept = await db().client.paymentIntent.findUniqueOrThrow({
        where: { id: sweepIntent.intentId },
      });
      assert.equal(swept.status, 'SUCCEEDED');

      const unknownCase = await db().client.paymentReviewCase.findFirst({
        where: { kind: 'UNKNOWN_ORDER', providerPaymentId: unknownPaymentId },
      });
      assert.ok(unknownCase);
      assert.equal(
        await netLedgerBalance(LEDGER_ACCOUNTS.PAYMENT_SUSPENSE, { referenceId: unknownCase.id }),
        450,
      );

      const wallet = await db().client.driverCommissionWallet.findUniqueOrThrow({
        where: { driverId: driver.driverId },
      });
      // 300 recovered + 300 swept = 600
      assert.equal(Number(wallet.balance), 600);
    } finally {
      MockGatewayProvider.prototype.fetchOrderPayments = origFetchOrderPayments;
      MockGatewayProvider.prototype.confirmIntent = origConfirmIntent;
      MockGatewayProvider.prototype.listPayments = origListPayments;
    }
  });

  it('resolves PAYMENT_SUSPENSE review cases via CREDIT (with excess auto-refund) and REFUND, and serves admin lookup/runs/outbox-dead-letter endpoints with RBAC', async () => {
    const financeAdmin = await loginAdmin('+919876700040', 'p0-finance@zaroorat.test');
    const driver = await setupCommissionDriver('+919876700041');

    // RBAC: regular driver receives 403 on finance and ops admin endpoints.
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/payment-review-cases',
      headers: driver.user.authHeader,
    });
    assert.equal(forbidden.statusCode, 403);

    // Case 1: Overpayment (expected 500, observed 650) -> held in PAYMENT_SUSPENSE.
    const overInit = await app.inject({
      method: 'POST',
      url: '/api/v1/payments/driver-wallet/recharge',
      headers: { ...driver.user.authHeader, 'idempotency-key': randomUUID() },
      payload: { amount: 500 },
    });
    assert.equal(overInit.statusCode, 200, overInit.payload);
    const { intentId: overIntentId, gatewayIntentId: overOrderId } = overInit.json().data as {
      intentId: string;
      gatewayIntentId: string;
    };

    const overPayId = `pay_over_${randomUUID().slice(0, 10)}`;
    const overHook = await postRazorpayWebhook({
      event: 'payment.captured',
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: overPayId,
            order_id: overOrderId,
            amount: 65000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
    assert.equal(overHook.statusCode, 200, overHook.payload);

    // Case 2: Underpayment (expected 500, observed 300) -> held in PAYMENT_SUSPENSE.
    const underInit = await app.inject({
      method: 'POST',
      url: '/api/v1/payments/driver-wallet/recharge',
      headers: { ...driver.user.authHeader, 'idempotency-key': randomUUID() },
      payload: { amount: 500 },
    });
    assert.equal(underInit.statusCode, 200, underInit.payload);
    const { intentId: underIntentId, gatewayIntentId: underOrderId } = underInit.json().data as {
      intentId: string;
      gatewayIntentId: string;
    };

    const underHook = await postRazorpayWebhook({
      event: 'payment.captured',
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: `pay_under_${randomUUID().slice(0, 10)}`,
            order_id: underOrderId,
            amount: 30000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
    assert.equal(underHook.statusCode, 200, underHook.payload);

    // Admin lists open review cases.
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/payment-review-cases?status=OPEN',
      headers: financeAdmin.authHeader,
    });
    assert.equal(listRes.statusCode, 200, listRes.payload);
    const openCases = listRes.json().data as Array<{ id: string; intentId: string | null }>;
    const overCase = openCases.find((c) => c.intentId === overIntentId)!;
    const underCase = openCases.find((c) => c.intentId === underIntentId)!;
    assert.ok(overCase);
    assert.ok(underCase);
    assert.equal(
      await netLedgerBalance(LEDGER_ACCOUNTS.PAYMENT_SUSPENSE, { referenceId: overCase.id }),
      650,
    );
    assert.equal(
      await netLedgerBalance(LEDGER_ACCOUNTS.PAYMENT_SUSPENSE, { referenceId: underCase.id }),
      300,
    );
    assert.equal(await netLedgerBalance(LEDGER_ACCOUNTS.PAYMENT_SUSPENSE), 950);

    // Get detail includes intent events & held txn.
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/finance/payment-review-cases/${overCase.id}`,
      headers: financeAdmin.authHeader,
    });
    assert.equal(detailRes.statusCode, 200, detailRes.payload);
    assert.equal(detailRes.json().data.id, overCase.id);

    // CREDIT overpayment -> credits 500 to driver commission wallet and auto-refunds 150 excess.
    const creditRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/payment-review-cases/${overCase.id}/resolve`,
      headers: financeAdmin.authHeader,
      payload: { resolution: 'CREDIT', note: 'Credit recharge 500 and refund 150 overpayment' },
    });
    assert.equal(creditRes.statusCode, 200, creditRes.payload);
    assert.equal(creditRes.json().data.status, 'RESOLVED_CREDIT');
    assert.ok(creditRes.json().data.refundId);

    const excessRefund = await db().client.refund.findUniqueOrThrow({
      where: { id: creditRes.json().data.refundId as string },
    });
    assert.equal(Number(excessRefund.amount), 150);
    assert.equal(excessRefund.status, 'SUCCEEDED');
    assert.equal(await netLedgerBalance(LEDGER_ACCOUNTS.PAYMENT_SUSPENSE), 300);

    const wallet = await db().client.driverCommissionWallet.findUniqueOrThrow({
      where: { driverId: driver.driverId },
    });
    assert.equal(Number(wallet.balance), 500);

    // Policy check on underpayment: CREDIT -> 422, NO_ACTION -> 422, REFUND -> 200.
    const badCredit = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/payment-review-cases/${underCase.id}/resolve`,
      headers: financeAdmin.authHeader,
      payload: { resolution: 'CREDIT', note: 'Cannot credit underpay' },
    });
    assert.equal(badCredit.statusCode, 422);
    assert.equal(badCredit.json().error.code, 'REVIEW_CREDIT_NOT_ALLOWED');

    const badNoAction = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/payment-review-cases/${underCase.id}/resolve`,
      headers: financeAdmin.authHeader,
      payload: { resolution: 'NO_ACTION', note: 'Cannot close suspense-held row' },
    });
    assert.equal(badNoAction.statusCode, 422);
    assert.equal(badNoAction.json().error.code, 'REVIEW_ACTION_INVALID');

    const refundUnder = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/payment-review-cases/${underCase.id}/resolve`,
      headers: financeAdmin.authHeader,
      payload: { resolution: 'REFUND', note: 'Full refund for underpayment' },
    });
    assert.equal(refundUnder.statusCode, 200, refundUnder.payload);
    assert.equal(refundUnder.json().data.status, 'RESOLVED_REFUND');
    assert.equal(await netLedgerBalance(LEDGER_ACCOUNTS.PAYMENT_SUSPENSE), 0);
    const cancelledUnder = await db().client.paymentIntent.findUniqueOrThrow({
      where: { id: underIntentId },
    });
    assert.equal(cancelledUnder.status, 'CANCELLED');

    // Lookup and reconciliation runs endpoints.
    const lookupRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/finance/payments/lookup?q=${encodeURIComponent(overOrderId)}`,
      headers: financeAdmin.authHeader,
    });
    assert.equal(lookupRes.statusCode, 200, lookupRes.payload);
    assert.equal(lookupRes.json().data.length, 1);
    assert.equal(lookupRes.json().data[0].id, overIntentId);

    await container.resolve<ReconciliationJob>('reconciliationJob').run();
    const runsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/payments/reconciliation-runs?job=wallet_reconciliation',
      headers: financeAdmin.authHeader,
    });
    assert.equal(runsRes.statusCode, 200, runsRes.payload);
    assert.equal(runsRes.json().data.length, 1);

    // Dead-letter outbox listing + requeue endpoint.
    const deadRow = await db().client.outboxEvent.create({
      data: {
        eventId: randomUUID(),
        aggregateType: 'payment_intent',
        aggregateId: overIntentId,
        eventType: 'payment.succeeded',
        payload: { intentId: overIntentId },
        status: 'FAILED',
        retries: 5,
        lastError: 'Simulated consumer failure',
      },
    });
    const deadList = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/payments/outbox/dead-letters',
      headers: financeAdmin.authHeader,
    });
    assert.equal(deadList.statusCode, 200, deadList.payload);
    assert.equal(
      deadList.json().data.some((r: { id: string }) => r.id === deadRow.id),
      true,
    );

    const requeueRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/payments/outbox/${deadRow.id}/requeue`,
      headers: financeAdmin.authHeader,
    });
    assert.equal(requeueRes.statusCode, 200, requeueRes.payload);
    assert.equal(requeueRes.json().data.status, 'PENDING');
    assert.equal(requeueRes.json().data.retries, 0);
  });
});
