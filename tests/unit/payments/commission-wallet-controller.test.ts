import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { paymentConfig } from '../../../src/config/payment/payment.config.js';
import { CommissionWalletController } from '../../../src/modules/payments/controllers/commission-wallet.controller.js';

function createController() {
  const options = [
    {
      id: 'opt-1',
      amount: { toNumber: () => 500 },
      label: 'Popular',
      sortOrder: 1,
    },
  ];
  const checkout = {
    checkout: {
      provider: 'razorpay',
      keyId: 'rzp_test_AbCdEf123456',
      methods: { upi: true, netbanking: true, wallet: true, card: false },
    },
    checkoutError: null,
  };
  return new CommissionWalletController(
    { intent: { checkoutConfig: async () => checkout } } as never,
    { listActive: async () => options } as never,
    {} as never,
  );
}

describe('CommissionWalletController.listRechargeOptions', () => {
  it('returns the bare option list when include=checkout is omitted', async () => {
    const controller = createController();
    let payload: unknown;
    await controller.listRechargeOptions(
      { query: {} } as FastifyRequest,
      { send: (body: unknown) => (payload = body) } as unknown as FastifyReply,
    );

    assert.deepEqual(payload, {
      data: [{ id: 'opt-1', amount: 500, label: 'Popular', sortOrder: 1 }],
    });
  });

  it('includes minRecharge and maxRecharge from paymentConfig when include=checkout is requested', async () => {
    const controller = createController();
    let payload: unknown;
    await controller.listRechargeOptions(
      { query: { include: 'checkout' } } as FastifyRequest,
      { send: (body: unknown) => (payload = body) } as unknown as FastifyReply,
    );

    assert.deepEqual(payload, {
      data: {
        options: [{ id: 'opt-1', amount: 500, label: 'Popular', sortOrder: 1 }],
        minRecharge: paymentConfig.commissionWalletMinRecharge,
        maxRecharge: paymentConfig.commissionWalletMaxRecharge,
        checkout: {
          provider: 'razorpay',
          keyId: 'rzp_test_AbCdEf123456',
          methods: { upi: true, netbanking: true, wallet: true, card: false },
        },
        checkoutError: null,
      },
    });
  });
});
