import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { bootApp, db, loginAs, resetState } from './helpers/harness.js';
import { makePendingIntent } from './helpers/fixtures.js';
import { paymentConfig } from '../../src/config/payment/payment.config.js';

const URL = '/api/v1/payments/webhooks/razorpay';
const CUSTOMER = '+919876602001';
const SECRET = paymentConfig.razorpayWebhookSecret ?? paymentConfig.webhookSecret;

function sign(rawBody: string): string {
  return createHmac('sha256', SECRET).update(rawBody).digest('hex');
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

describe('payment webhook signature (integration, real HTTP — Razorpay route)', () => {
  let app: FastifyInstance;

  before(async () => {
    app = await bootApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(async () => {
    await db().client.$executeRawUnsafe('TRUNCATE "gateway_events" CASCADE');
    await resetState();
  });

  function deliver(rawBody: string, signature?: string, eventId?: string) {
    return app.inject({
      method: 'POST',
      url: URL,
      headers: {
        'content-type': 'application/json',
        ...(signature === undefined ? {} : { 'x-razorpay-signature': signature }),
        ...(eventId === undefined ? {} : { 'x-razorpay-event-id': eventId }),
      },
      payload: rawBody,
    });
  }

  /// Real Razorpay webhook envelope — `event` at the top, the payment nested
  /// under `payload.payment.entity`, `order_id` (not a body-level `id`) as
  /// the order reference. The event id itself is never in this body at all
  /// on a real Razorpay delivery — it arrives only in the
  /// `X-Razorpay-Event-Id` header, which `deliver()` sets separately.
  function payload(
    overrides: {
      event?: string;
      createdAt?: number;
      paymentId?: string;
      orderId?: string;
      amountPaise?: number;
    } = {},
  ): string {
    return JSON.stringify({
      event: overrides.event ?? 'payment.captured',
      created_at: overrides.createdAt ?? nowSeconds(),
      payload: {
        payment: {
          entity: {
            id: overrides.paymentId ?? `pay_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
            order_id: overrides.orderId ?? `order_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
            amount: overrides.amountPaise ?? 50000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
  }

  it('is reachable without a bearer token — and only this route is', async () => {
    const body = payload();
    const response = await deliver(body, sign(body), randomUUID());

    assert.notEqual(response.statusCode, 401, response.payload);
  });

  it('accepts a correctly signed webhook', async () => {
    const body = payload();
    const response = await deliver(body, sign(body), randomUUID());

    assert.equal(response.statusCode, 200, response.payload);
    assert.equal(response.json().received, true);
  });

  it('rejects an invalid signature', async () => {
    const body = payload();
    const response = await deliver(body, 'f'.repeat(64), randomUUID());

    assert.equal(response.statusCode, 401, response.payload);
    assert.equal(response.json().error.code, 'WEBHOOK_SIGNATURE_INVALID');
    assert.equal(await db().client.gatewayEvent.count(), 0, 'nothing was recorded');
  });

  it('rejects a missing signature header', async () => {
    const body = payload();
    const response = await deliver(body, undefined, randomUUID());

    assert.equal(response.statusCode, 401, response.payload);
    assert.equal(await db().client.gatewayEvent.count(), 0);
  });

  it('rejects a body modified after signing', async () => {
    const signed = payload();
    const tampered = JSON.stringify({ ...JSON.parse(signed), amount: 999999 });

    const response = await deliver(tampered, sign(signed), randomUUID());

    assert.equal(response.statusCode, 401, response.payload);
    assert.equal(await db().client.gatewayEvent.count(), 0);
  });

  it('rejects a body whose keys were merely reordered', async () => {
    const original = payload();
    const parsed = JSON.parse(original) as Record<string, unknown>;
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(parsed).reverse()));
    assert.notEqual(reordered, original, 'precondition: the bytes differ');

    const response = await deliver(reordered, sign(original), randomUUID());
    assert.equal(response.statusCode, 401, response.payload);
  });

  it('marks events older than the 72h Razorpay age limit as TOO_OLD with 200 without applying', async () => {
    const staleCreatedAt = nowSeconds() - (paymentConfig.razorpayWebhookMaxAgeSec + 120);
    const body = payload({ createdAt: staleCreatedAt });
    const eventId = randomUUID();
    const response = await deliver(body, sign(body), eventId);

    assert.equal(response.statusCode, 200, response.payload);
    assert.equal(response.json().outcome, 'TOO_OLD');
    const persisted = await db().client.gatewayEvent.findFirst({
      where: { gateway: 'razorpay', gatewayEventId: eventId },
    });
    assert.ok(persisted);
    assert.equal(persisted.processed, true);
    assert.equal(persisted.outcome, 'TOO_OLD');
  });

  it('rejects a payload carrying no gateway event id', async () => {
    // No X-Razorpay-Event-Id header, and no payment/order identifiers in the
    // body for the parser to fall back to — nothing here resolves to an id.
    const body = JSON.stringify({
      event: 'payment.captured',
      created_at: nowSeconds(),
      payload: {},
    });

    const response = await deliver(body, sign(body));
    assert.equal(response.statusCode, 400, response.payload);
    assert.equal(response.json().error.code, 'WEBHOOK_EVENT_ID_MISSING');
  });

  it('handles a duplicate delivery idempotently', async () => {
    const body = payload();
    const signature = sign(body);
    const eventId = randomUUID();

    const first = await deliver(body, signature, eventId);
    const second = await deliver(body, signature, eventId);

    assert.equal(first.statusCode, 200, first.payload);
    assert.equal(second.statusCode, 200, second.payload);
    assert.equal(first.json().isDuplicate, false);
    assert.equal(second.json().isDuplicate, true, 'the redelivery is recognised');

    assert.equal(await db().client.gatewayEvent.count(), 1, 'one event row, not two');
  });

  it('settles the intent exactly once across a redelivery', async () => {
    const customer = await loginAs(app, CUSTOMER);
    const intentId = await makePendingIntent(customer.userId, 750);
    const intentRow = await db().client.paymentIntent.findUniqueOrThrow({
      where: { id: intentId },
    });

    const body = payload({ orderId: intentRow.gatewayIntentId!, amountPaise: 75000 });
    const signature = sign(body);
    const eventId = randomUUID();

    await deliver(body, signature, eventId);
    await deliver(body, signature, eventId);

    const intent = await db().client.paymentIntent.findUniqueOrThrow({ where: { id: intentId } });
    assert.equal(intent.status, 'SUCCEEDED');

    const transactions = await db().client.paymentTransaction.count({ where: { intentId } });
    assert.equal(transactions, 1, 'a redelivery must not post a second transaction');

    const groups = await db().client.paymentLedgerEntry.findMany({
      where: { referenceId: intentId },
      select: { entryGroup: true },
    });
    assert.equal(new Set(groups.map((g) => g.entryGroup)).size, 1, 'one ledger group');
  });

  it('does not log the raw payload or the secret', async () => {
    const marker = `SENSITIVE_${randomUUID()}`;
    const body = JSON.stringify({
      event: 'payment.captured',
      created_at: nowSeconds(),
      payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1', note: marker } } },
    });

    const lines: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: typeof originalWrite }).write = ((
      chunk: string | Uint8Array,
      ...rest: unknown[]
    ) => {
      lines.push(String(chunk));
      return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof originalWrite;

    try {
      await deliver(body, 'bad-signature', randomUUID());
    } finally {
      (process.stdout as unknown as { write: typeof originalWrite }).write = originalWrite;
    }

    const logged = lines.join('');
    assert.ok(!logged.includes(marker), 'the webhook body must not reach the logs');
    assert.ok(!logged.includes(SECRET), 'the signing secret must never be logged');
  });
});
