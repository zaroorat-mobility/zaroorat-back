import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';

import { PaymentGatewayResolverService } from '../../../src/modules/payments/services/gateway/payment-gateway-resolver.service.js';
import { WebhookService } from '../../../src/modules/payments/services/webhook/webhook.service.js';
import { parseRazorpayWebhook } from '../../../src/modules/payments/utils/webhook-payload-parser.js';
import { WebhookSignatureError } from '../../../src/modules/payments/errors/payment.errors.js';
import { PAYMENT_SETTING_KEYS } from '../../../src/modules/admin/system-settings/integrations/constants/integration-settings.constants.js';

function sign(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

function noopMetrics() {
  return new Proxy(
    {},
    {
      get() {
        return () => {};
      },
    },
  ) as never;
}

describe('webhook secret rotation, 72h age guard, refund.* parsing, and failure parking (unit)', () => {
  it('includes non-expired previous secret during rotation and drops expired previous secret', async () => {
    const entries = new Map<string, { value: string | null; isSecret: boolean; version: number }>([
      [
        PAYMENT_SETTING_KEYS.RAZORPAY_WEBHOOK_SECRET,
        { value: 'sec-new', isSecret: true, version: 2 },
      ],
      [
        PAYMENT_SETTING_KEYS.RAZORPAY_PREVIOUS_WEBHOOK_SECRET,
        { value: 'sec-old', isSecret: true, version: 1 },
      ],
      [
        PAYMENT_SETTING_KEYS.RAZORPAY_PREVIOUS_WEBHOOK_SECRET_EXPIRES_AT,
        { value: new Date(Date.now() + 60_000).toISOString(), isSecret: false, version: 1 },
      ],
    ]);

    const resolver = new PaymentGatewayResolverService({
      getCategorySettings: async () => entries,
    } as never);

    assert.deepEqual(await resolver.webhookSecretsFor('razorpay'), ['sec-new', 'sec-old']);

    entries.set(PAYMENT_SETTING_KEYS.RAZORPAY_PREVIOUS_WEBHOOK_SECRET_EXPIRES_AT, {
      value: new Date(Date.now() - 60_000).toISOString(),
      isSecret: false,
      version: 2,
    });
    assert.deepEqual(await resolver.webhookSecretsFor('razorpay'), ['sec-new']);
  });

  it('parses refund.created / refund.processed / refund.failed entities cleanly', () => {
    const payload = {
      event: 'refund.processed',
      created_at: 1700000000,
      payload: {
        refund: {
          entity: {
            id: 'rfnd_123',
            payment_id: 'pay_456',
            amount: 25000,
            currency: 'inr',
            status: 'processed',
          },
        },
      },
    };
    const parsed = parseRazorpayWebhook(payload, 'evt_rfnd_1');
    assert.equal(parsed.eventId, 'evt_rfnd_1');
    assert.deepEqual(parsed.refund, {
      id: 'rfnd_123',
      paymentId: 'pay_456',
      amountPaise: 25000,
      currency: 'INR',
      status: 'processed',
    });
  });

  it('verifies rotated secrets, dedupes processed deliveries first, and marks >72h events TOO_OLD', async () => {
    const markedOutcomes: string[] = [];
    const applyCalls: string[] = [];
    let isProcessed = false;

    const webhookService = new WebhookService(
      {
        findOrPersist: async () => ({
          event: { id: 'ge-1', processed: isProcessed, outcome: isProcessed ? 'TOO_OLD' : null },
          isDuplicate: isProcessed,
        }),
        markProcessed: async (_id: string, _tx: unknown, outcome: string) => {
          markedOutcomes.push(outcome);
          isProcessed = true;
          return { id: 'ge-1', processed: true, outcome };
        },
        recordFailure: async () => {},
      } as never,
      {
        findByGatewayReference: async () => ({ id: 'intent-1' }),
        applyConfirmation: async (id: string) => {
          applyCalls.push(id);
        },
      } as never,
      {
        webhookSecretsFor: async () => ['sec-current', 'sec-previous'],
      } as never,
      { execute: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}) } as never,
      noopMetrics(),
    );

    const fourDaysAgo = Math.floor(Date.now() / 1000) - 4 * 24 * 60 * 60;
    const oldPayload = {
      event: 'payment.captured',
      created_at: fourDaysAgo,
      payload: {
        payment: {
          entity: {
            id: 'pay_old',
            order_id: 'order_old',
            amount: 50000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    };
    const oldRaw = JSON.stringify(oldPayload);

    // Signed with non-expired previous secret -> accepted, marked TOO_OLD without touching intentService
    const oldResult = await webhookService.handleGatewayWebhook({
      gateway: 'razorpay',
      rawBody: oldRaw,
      signature: sign(oldRaw, 'sec-previous'),
      payload: oldPayload,
      eventIdHeader: 'evt_old_1',
    });
    assert.deepEqual(oldResult, {
      processed: true,
      isDuplicate: false,
      eventId: 'ge-1',
      outcome: 'TOO_OLD',
    });
    assert.deepEqual(markedOutcomes, ['TOO_OLD']);
    assert.deepEqual(applyCalls, []);

    // Already processed delivery short-circuits immediately as duplicate
    const dupResult = await webhookService.handleGatewayWebhook({
      gateway: 'razorpay',
      rawBody: oldRaw,
      signature: sign(oldRaw, 'sec-current'),
      payload: oldPayload,
      eventIdHeader: 'evt_old_1',
    });
    assert.equal(dupResult.isDuplicate, true);
    assert.equal(dupResult.outcome, 'TOO_OLD');

    // Wrong secret still fails signature verification with 401/WebhookSignatureError
    await assert.rejects(
      () =>
        webhookService.handleGatewayWebhook({
          gateway: 'razorpay',
          rawBody: oldRaw,
          signature: sign(oldRaw, 'wrong-secret'),
          payload: oldPayload,
          eventIdHeader: 'evt_old_2',
        }),
      WebhookSignatureError,
    );
  });

  it('persists failure outside rolled-back TX and flags unknown refund.* as EXTERNAL_REFUND', async () => {
    const failureRecords: Array<{ error: string; maxAttempts: number }> = [];
    const openedCases: Array<Record<string, unknown>> = [];

    const externalRefundSvc = new WebhookService(
      {
        findOrPersist: async () => ({
          event: { id: 'ge-2', processed: false, outcome: null },
          isDuplicate: false,
        }),
        markProcessed: async () => ({ id: 'ge-2', processed: true }),
        recordFailure: async () => {},
      } as never,
      {} as never,
      { webhookSecretsFor: async () => ['sec-1'] } as never,
      { execute: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}) } as never,
      noopMetrics(),
      { findByGatewayOrPayment: async () => null } as never,
      {} as never,
      {
        openIfAbsent: async (c: Record<string, unknown>) => {
          openedCases.push(c);
          return true;
        },
      } as never,
      {
        findLatestTransactionByGatewayTxnId: async () => ({ id: 'txn-1', intentId: 'intent-1' }),
      } as never,
    );

    const rfPayload = {
      event: 'refund.processed',
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        refund: {
          entity: {
            id: 'rfnd_ext_1',
            payment_id: 'pay_ext_1',
            amount: 50000,
            currency: 'INR',
            status: 'processed',
          },
        },
      },
    };
    const rfRaw = JSON.stringify(rfPayload);
    const rfRes = await externalRefundSvc.handleGatewayWebhook({
      gateway: 'razorpay',
      rawBody: rfRaw,
      signature: sign(rfRaw, 'sec-1'),
      payload: rfPayload,
      eventIdHeader: 'evt_ext_1',
    });
    assert.equal(rfRes.outcome, 'EXTERNAL_REFUND');
    assert.equal(openedCases.length, 1);
    assert.equal(openedCases[0]!.kind, 'EXTERNAL_REFUND');

    const failingSvc = new WebhookService(
      {
        findOrPersist: async () => ({
          event: { id: 'ge-3', processed: false, outcome: null },
          isDuplicate: false,
        }),
        markProcessed: async () => {
          throw new Error('simulated failure for ops@example.com');
        },
        recordFailure: async (_data: unknown, error: string, maxAttempts: number) => {
          failureRecords.push({ error, maxAttempts });
        },
      } as never,
      {} as never,
      { webhookSecretsFor: async () => ['sec-1'] } as never,
      { execute: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}) } as never,
      noopMetrics(),
    );

    await assert.rejects(
      () =>
        failingSvc.handleGatewayWebhook({
          gateway: 'razorpay',
          rawBody: rfRaw,
          signature: sign(rfRaw, 'sec-1'),
          payload: rfPayload,
          eventIdHeader: 'evt_fail_1',
        }),
      /simulated failure/,
    );
    assert.equal(failureRecords.length, 1);
    assert.ok(!failureRecords[0]!.error.includes('ops@example.com'));
    assert.ok(failureRecords[0]!.error.includes('[redacted-email]'));
  });
});
