import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Decimal } from '../../../src/modules/payments/types/index.js';
import { IntentService } from '../../../src/modules/payments/services/intent/intent.service.js';
import {
  DuplicateIdempotencyKeyError,
  PaymentGatewayUnavailableError,
  PaymentsUnavailableError,
} from '../../../src/modules/payments/errors/payment.errors.js';
import { PAYMENT_FEATURE_FLAG_KEYS } from '../../../src/modules/admin/system-settings/platform/constants/payment-feature-flags.constants.js';
import { PAYMENT_SETTING_KEYS } from '../../../src/modules/admin/system-settings/integrations/constants/integration-settings.constants.js';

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

function buildIntentServiceHarness(options?: {
  pilotMode?: boolean;
  pilotDriverIds?: string | null;
  driverId?: string | null;
  gatewayFailsTransiently?: boolean;
  existingCreatedAmount?: number;
  orderPaymentsResult?: {
    kind: 'captured' | 'pending' | 'failed' | 'none';
    status?: 'created' | 'authorized' | 'captured' | 'failed';
  };
  fetchOrderPaymentsThrows?: boolean;
}) {
  const intents = new Map<string, Record<string, unknown>>();
  const walEvents: Array<Record<string, unknown>> = [];
  let createCalls = 0;
  let gatewayCreateCalls = 0;

  if (options?.existingCreatedAmount !== undefined) {
    intents.set('intent-existing', {
      id: 'intent-existing',
      userId: 'user-1',
      rideId: null,
      amount: new Decimal(options.existingCreatedAmount),
      currency: 'INR',
      methodType: 'UPI',
      paymentMethodId: null,
      idempotencyKey: 'idem-1',
      status: 'CREATED',
      gateway: 'razorpay',
      gatewayIntentId: null,
      purpose: 'DRIVER_COMMISSION_RECHARGE',
    });
  }

  const intentRepo = {
    async findByIdempotencyKey(key: string) {
      for (const row of intents.values()) {
        if (row.idempotencyKey === key) return row;
      }
      return null;
    },
    async create(data: Record<string, unknown>) {
      createCalls++;
      const row = {
        id: `intent-${createCalls}`,
        status: data.status ?? 'CREATED',
        gatewayIntentId: data.gatewayIntentId ?? null,
        ...data,
      };
      intents.set(row.id as string, row);
      return row;
    },
    async appendWalEvent(event: Record<string, unknown>) {
      walEvents.push(event);
      return event;
    },
    async lockForUpdate(id: string) {
      return intents.get(id) ?? null;
    },
    async updateStatus(id: string, status: string, gatewayIntentId?: string | null) {
      const row = intents.get(id)!;
      const updated = {
        ...row,
        status,
        gatewayIntentId: gatewayIntentId === undefined ? row.gatewayIntentId : gatewayIntentId,
      };
      intents.set(id, updated);
      return updated;
    },
    async findSucceededPayment() {
      return null;
    },
  };

  let failGateway = options?.gatewayFailsTransiently ?? false;
  const gatewayProvider = {
    gatewayName: 'razorpay',
    async createIntent() {
      gatewayCreateCalls++;
      if (failGateway) {
        const err = new Error('gateway 503') as Error & { statusCode: number };
        err.statusCode = 503;
        throw err;
      }
      return { gatewayIntentId: `order_${gatewayCreateCalls}`, status: 'created' };
    },
    async fetchOrderPayments(orderId: string) {
      if (options?.fetchOrderPaymentsThrows) {
        throw new Error('timeout');
      }
      const cfg = options?.orderPaymentsResult;
      if (!cfg || cfg.kind === 'none') {
        return { kind: 'none', additionalCaptures: [] };
      }
      return {
        kind: cfg.kind,
        payment: {
          id: 'pay_1',
          orderId,
          amountPaise: 50000,
          currency: 'INR',
          status: cfg.status ?? 'created',
          method: 'upi',
          createdAt: new Date(),
        },
        additionalCaptures: [],
      };
    },
  };

  const featureFlagService = {
    async isEnabled(key: string) {
      if (key === PAYMENT_FEATURE_FLAG_KEYS.PILOT_MODE) {
        return options?.pilotMode ?? false;
      }
      return true;
    },
  };

  const systemSettingService = {
    async getSettingValue(key: string) {
      if (key === PAYMENT_SETTING_KEYS.PILOT_DRIVER_IDS) {
        return options?.pilotDriverIds ?? null;
      }
      return null;
    },
  };

  const service = new IntentService(
    intentRepo as never,
    {
      getActiveGateway: async () => gatewayProvider,
      forProviderName: async () => gatewayProvider,
    } as never,
    {} as never,
    { execute: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}) } as never,
    { publish: async () => {} } as never,
    noopMetrics(),
    {} as never,
    {} as never,
    {
      findByUserId: async () =>
        options?.driverId === null ? null : { id: options?.driverId ?? 'drv-1' },
    } as never,
    featureFlagService as never,
    {} as never,
    systemSettingService as never,
  );

  return {
    service,
    walEvents,
    getCreateCalls: () => createCalls,
    getGatewayCreateCalls: () => gatewayCreateCalls,
    setGatewayTransientFailure: (flag: boolean) => {
      failGateway = flag;
    },
  };
}

describe('payment pilot allowlist and pre-gateway DB WAL (unit)', () => {
  it('blocks non-allowlisted drivers before any DB WAL write when pilot mode is ON', async () => {
    const h = buildIntentServiceHarness({
      pilotMode: true,
      pilotDriverIds: 'drv-allowed-1, drv-allowed-2',
      driverId: 'drv-blocked',
    });

    await assert.rejects(
      () => h.service.assertCheckoutOpen('DRIVER_COMMISSION_RECHARGE', 'drv-blocked'),
      PaymentsUnavailableError,
    );

    await assert.rejects(
      () =>
        h.service.createIntent({
          userId: 'user-1',
          amount: new Decimal(500),
          methodType: 'UPI',
          idempotencyKey: 'idem-pilot-block',
          purpose: 'DRIVER_COMMISSION_RECHARGE',
        }),
      PaymentsUnavailableError,
    );
    assert.equal(h.getCreateCalls(), 0);
    assert.equal(h.walEvents.length, 0);
  });

  it('allows allowlisted drivers when pilot mode is ON and ignores allowlist when OFF', async () => {
    const allowed = buildIntentServiceHarness({
      pilotMode: true,
      pilotDriverIds: '["drv-1","drv-2"]',
      driverId: 'drv-2',
    });
    const created = await allowed.service.createIntent({
      userId: 'user-2',
      amount: new Decimal(500),
      methodType: 'UPI',
      idempotencyKey: 'idem-pilot-ok',
      purpose: 'DRIVER_COMMISSION_RECHARGE',
    });
    assert.equal(created.status, 'PENDING');
    assert.equal(allowed.getCreateCalls(), 1);

    const open = buildIntentServiceHarness({
      pilotMode: false,
      pilotDriverIds: 'drv-only-one',
      driverId: 'drv-other',
    });
    await open.service.assertCheckoutOpen('DRIVER_SUBSCRIPTION_PAYMENT', 'drv-other');
  });

  it('persists CREATED WAL before gateway failure and resumes the exact CREATED row on retry', async () => {
    const h = buildIntentServiceHarness({
      pilotMode: false,
      gatewayFailsTransiently: true,
    });

    await assert.rejects(
      () =>
        h.service.createIntent({
          userId: 'user-1',
          amount: new Decimal(500),
          methodType: 'UPI',
          idempotencyKey: 'idem-wal-retry',
          purpose: 'DRIVER_COMMISSION_RECHARGE',
        }),
      PaymentGatewayUnavailableError,
    );
    assert.equal(h.getCreateCalls(), 1);
    assert.deepEqual(
      h.walEvents.map((e) => e.eventType),
      ['WAL_CREATED', 'GATEWAY_CREATE_FAILED'],
    );

    h.setGatewayTransientFailure(false);
    const resumed = await h.service.createIntent({
      userId: 'user-1',
      amount: new Decimal(500),
      methodType: 'UPI',
      idempotencyKey: 'idem-wal-retry',
      purpose: 'DRIVER_COMMISSION_RECHARGE',
    });
    assert.equal(resumed.status, 'PENDING');
    assert.equal(
      h.getCreateCalls(),
      1,
      'must reuse existing CREATED row instead of creating a duplicate',
    );
    assert.deepEqual(
      h.walEvents.map((e) => e.eventType),
      ['WAL_CREATED', 'GATEWAY_CREATE_FAILED', 'GATEWAY_ORDER_CREATED'],
    );
  });

  it('rejects amount mismatch on CREATED resume with DuplicateIdempotencyKeyError (409)', async () => {
    const h = buildIntentServiceHarness({ existingCreatedAmount: 500 });
    await assert.rejects(
      () =>
        h.service.createIntent({
          userId: 'user-1',
          amount: new Decimal(900),
          methodType: 'UPI',
          idempotencyKey: 'idem-1',
          purpose: 'DRIVER_COMMISSION_RECHARGE',
        }),
      DuplicateIdempotencyKeyError,
    );
  });

  it('shouldExpireStaleIntent preserves captured and authorized payments and fails closed on gateway error', async () => {
    const captured = buildIntentServiceHarness({
      orderPaymentsResult: { kind: 'captured', status: 'captured' },
    });
    assert.equal(
      await captured.service.shouldExpireStaleIntent({
        id: 'i-1',
        gateway: 'razorpay',
        gatewayIntentId: 'order_1',
        status: 'PENDING',
      }),
      false,
    );

    const authorized = buildIntentServiceHarness({
      orderPaymentsResult: { kind: 'pending', status: 'authorized' },
    });
    assert.equal(
      await authorized.service.shouldExpireStaleIntent({
        id: 'i-2',
        gateway: 'razorpay',
        gatewayIntentId: 'order_2',
        status: 'PENDING',
      }),
      false,
    );

    const abandoned = buildIntentServiceHarness({
      orderPaymentsResult: { kind: 'none' },
    });
    assert.equal(
      await abandoned.service.shouldExpireStaleIntent({
        id: 'i-3',
        gateway: 'razorpay',
        gatewayIntentId: 'order_3',
        status: 'FAILED',
      }),
      true,
    );

    const errored = buildIntentServiceHarness({ fetchOrderPaymentsThrows: true });
    assert.equal(
      await errored.service.shouldExpireStaleIntent({
        id: 'i-4',
        gateway: 'razorpay',
        gatewayIntentId: 'order_4',
        status: 'PENDING',
      }),
      false,
    );
  });
});
