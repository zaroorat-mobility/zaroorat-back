import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Decimal } from '../../../src/modules/payments/types/index.js';
import { PaymentReviewService } from '../../../src/modules/payments/services/review/payment-review.service.js';
import {
  ReviewActionInvalidError,
  ReviewCaseAlreadyResolvedError,
  ReviewCaseNotFoundError,
  ReviewCreditNotAllowedError,
} from '../../../src/modules/payments/errors/payment.errors.js';

function buildReviewServiceHarness(reviewCase: Record<string, unknown> | null, intentAmount = 500) {
  const tx = {
    $queryRaw: async () => (reviewCase ? [{ id: reviewCase.id }] : []),
    paymentReviewCase: {
      findUniqueOrThrow: async () => reviewCase,
      findUnique: async () => reviewCase,
    },
    paymentTransaction: {
      findUnique: async () =>
        reviewCase?.paymentTransactionId
          ? { id: reviewCase.paymentTransactionId, status: 'CAPTURED_REVIEW' }
          : null,
    },
  };

  return new PaymentReviewService(
    { client: { paymentReviewCase: tx.paymentReviewCase } } as never,
    { execute: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) } as never,
    {
      lockForUpdate: async (id: string) => ({
        id,
        userId: 'user-1',
        rideId: null,
        amount: new Decimal(intentAmount),
        currency: 'INR',
        status: 'MANUAL_REVIEW',
        purpose: 'DRIVER_COMMISSION_RECHARGE',
        gatewayIntentId: 'order_1',
      }),
      findSucceededPayment: async () => null,
    } as never,
    {} as never,
    {} as never,
  );
}

const ACTOR = { actorId: 'admin-1' };

describe('payment review case resolution policy (unit)', () => {
  it('throws ReviewCaseNotFoundError (404) and ReviewCaseAlreadyResolvedError (409)', async () => {
    const missing = buildReviewServiceHarness(null);
    await assert.rejects(
      () =>
        missing.resolveCase(
          '00000000-0000-0000-0000-000000000001',
          { resolution: 'REFUND', note: 'x' },
          ACTOR,
        ),
      ReviewCaseNotFoundError,
    );

    const closed = buildReviewServiceHarness({
      id: 'case-1',
      status: 'RESOLVED_REFUND',
      kind: 'AMOUNT_MISMATCH',
    });
    await assert.rejects(
      () => closed.resolveCase('case-1', { resolution: 'REFUND', note: 'x' }, ACTOR),
      ReviewCaseAlreadyResolvedError,
    );
  });

  it('rejects CREDIT on MULTIPLE_CAPTURES, UNKNOWN_ORDER, non-INR currency, and underpayment (422)', async () => {
    const multi = buildReviewServiceHarness({
      id: 'case-multi',
      status: 'OPEN',
      kind: 'MULTIPLE_CAPTURES',
      intentId: 'intent-1',
      paymentTransactionId: 'txn-1',
      observedAmount: new Decimal(500),
      observedCurrency: 'INR',
      expectedCurrency: 'INR',
    });
    await assert.rejects(
      () => multi.resolveCase('case-multi', { resolution: 'CREDIT', note: 'try' }, ACTOR),
      ReviewCreditNotAllowedError,
    );

    const unknownOrder = buildReviewServiceHarness({
      id: 'case-unk',
      status: 'OPEN',
      kind: 'UNKNOWN_ORDER',
      intentId: null,
      paymentTransactionId: null,
      observedAmount: new Decimal(500),
      observedCurrency: 'INR',
    });
    await assert.rejects(
      () => unknownOrder.resolveCase('case-unk', { resolution: 'CREDIT', note: 'try' }, ACTOR),
      ReviewCreditNotAllowedError,
    );

    const fxMismatch = buildReviewServiceHarness({
      id: 'case-fx',
      status: 'OPEN',
      kind: 'CURRENCY_MISMATCH',
      intentId: 'intent-1',
      paymentTransactionId: 'txn-1',
      observedAmount: new Decimal(500),
      observedCurrency: 'USD',
      expectedCurrency: 'INR',
    });
    await assert.rejects(
      () => fxMismatch.resolveCase('case-fx', { resolution: 'CREDIT', note: 'try' }, ACTOR),
      ReviewCreditNotAllowedError,
    );

    const underpay = buildReviewServiceHarness(
      {
        id: 'case-under',
        status: 'OPEN',
        kind: 'AMOUNT_MISMATCH',
        intentId: 'intent-1',
        paymentTransactionId: 'txn-1',
        observedAmount: new Decimal(300),
        observedCurrency: 'INR',
        expectedCurrency: 'INR',
      },
      500,
    );
    await assert.rejects(
      () => underpay.resolveCase('case-under', { resolution: 'CREDIT', note: 'try' }, ACTOR),
      ReviewCreditNotAllowedError,
    );
  });

  it('rejects NO_ACTION on suspense-held cases and REFUND on non-suspense informational cases (422)', async () => {
    const held = buildReviewServiceHarness({
      id: 'case-held',
      status: 'OPEN',
      kind: 'AMOUNT_MISMATCH',
      intentId: 'intent-1',
      paymentTransactionId: 'txn-1',
      observedAmount: new Decimal(500),
      observedCurrency: 'INR',
    });
    await assert.rejects(
      () => held.resolveCase('case-held', { resolution: 'NO_ACTION', note: 'ignore' }, ACTOR),
      ReviewActionInvalidError,
    );

    const infoOnly = buildReviewServiceHarness({
      id: 'case-info',
      status: 'OPEN',
      kind: 'EXTERNAL_REFUND',
      intentId: 'intent-1',
      paymentTransactionId: 'txn-1',
      observedAmount: new Decimal(500),
      observedCurrency: 'INR',
    });
    await assert.rejects(
      () => infoOnly.resolveCase('case-info', { resolution: 'REFUND', note: 'bad' }, ACTOR),
      ReviewActionInvalidError,
    );
  });
});
