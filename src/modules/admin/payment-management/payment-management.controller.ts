import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerId } from '@core/auth';
import { Decimal } from '@modules/payments/types/index.js';
import { PaymentService } from '@modules/payments/services/payment.service.js';
import {
  batchConfirmPayoutsSchema,
  confirmPayoutSchema,
  executePayoutSchema,
  failPayoutSchema,
  listPayoutsQuerySchema,
  payoutIdParamSchema,
} from '@modules/payments/schemas/payment.schemas.js';
import { auditActor } from '../audit/index.js';
import type { DriverPayout } from '@modules/payments/types';
import type { DetailedDriverPayout } from '@modules/payments/repositories/payout.repository.js';

function payoutDto(payout: DriverPayout) {
  return {
    id: payout.id,
    driverId: payout.driverId,
    settlementId: payout.settlementId,
    bankAccountId: payout.bankAccountId,
    amount: payout.amount.toNumber(),
    status: payout.status,
    gateway: payout.gateway,
    externalReference: payout.externalReference,
    failureReason: payout.failureReason,
    initiatedAt: payout.initiatedAt.toISOString(),
    completedAt: payout.completedAt?.toISOString() ?? null,
  };
}

function detailedPayoutDto(payout: DetailedDriverPayout) {
  const driverProfile = payout.driver.user.profile;
  const fallbackName = [driverProfile?.firstName, driverProfile?.lastName]
    .filter(Boolean)
    .join(' ');
  const driverName =
    payout.driver.profile?.fullLegalName ?? (fallbackName || payout.driver.driverCode);
  return {
    ...payoutDto(payout),
    driverCode: payout.driver.driverCode,
    driverName,
    driverPhone: payout.driver.user.phoneNumber,
    settlement: payout.settlement
      ? {
          id: payout.settlement.id,
          periodStart: payout.settlement.periodStart.toISOString().slice(0, 10),
          periodEnd: payout.settlement.periodEnd.toISOString().slice(0, 10),
          netPayable: payout.settlement.netPayable.toNumber(),
          status: payout.settlement.status,
          settlementBatchId: payout.settlement.settlementBatchId,
        }
      : null,
    bankAccount: payout.bankAccount
      ? {
          id: payout.bankAccount.id,
          accountHolderName: payout.bankAccount.accountHolderName,
          bankName: payout.bankAccount.bankName,
          ifscCode: payout.bankAccount.ifscCode,
          last4: payout.bankAccount.accountNumberLast4,
          verificationStatus: payout.bankAccount.verificationStatus,
          status: payout.bankAccount.status,
          payoutEnabled: payout.bankAccount.payoutEnabled,
        }
      : null,
    items: payout.items.map((item) => ({
      id: item.id,
      rideId: item.rideId,
      itemType: item.itemType,
      amount: item.amount.toNumber(),
      createdAt: item.createdAt.toISOString(),
    })),
  };
}

export class AdminPaymentManagementController {
  constructor(private readonly paymentService: PaymentService) {}

  async listPayouts(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listPayoutsQuerySchema.parse(req.query);
    const { rows, totalCount } = await this.paymentService.payout.listPayouts(query);
    reply.send({
      data: rows.map(detailedPayoutDto),
      meta: {
        currentPage: query.page,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
        pageSize: query.limit,
        totalCount,
      },
    });
  }

  async getPayout(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = payoutIdParamSchema.parse(req.params);
    const payout = await this.paymentService.payout.getPayoutById(id);
    reply.send({ data: detailedPayoutDto(payout) });
  }

  async batchConfirmPayouts(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const userId = callerId(req);
    const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
    const body = batchConfirmPayoutsSchema.parse(req.body);
    const result = await this.paymentService.withIdempotency(
      userId,
      '/admin/payments/payouts/batch-confirm',
      idempotencyKey,
      body,
      async () => {
        const res = await this.paymentService.payout.batchConfirmPayouts(
          body.items,
          auditActor(req),
        );
        return {
          confirmed: res.confirmed.map(payoutDto),
          failed: res.failed,
        };
      },
    );
    reply.send({ data: result });
  }

  /// Records the INTENT to pay a driver. No money moves here and no provider
  /// is called — the payout lands in INITIATED and reserves its amount against
  /// the settlement until finance confirms or fails it.
  async executePayout(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const userId = callerId(req);
    const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
    const body = executePayoutSchema.parse(req.body);

    const result = await this.paymentService.withIdempotency(
      userId,
      '/admin/payments/payouts',
      idempotencyKey,
      body,
      async () => {
        const payout = await this.paymentService.payout.executePayout(
          {
            driverId: body.driverId,
            bankAccountId: body.bankAccountId,
            amount: new Decimal(body.amount),
            idempotencyKey: idempotencyKey as string,
            ...(body.settlementId !== undefined ? { settlementId: body.settlementId } : {}),
          },
          auditActor(req),
        );
        return payoutDto(payout);
      },
    );
    reply.send({ data: result });
  }

  /// Finance confirms an externally executed bank transfer. This is the call
  /// that debits the driver wallet, posts the ledger entries, and can move the
  /// settlement to PAID.
  async confirmPayout(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = payoutIdParamSchema.parse(req.params);
    const body = confirmPayoutSchema.parse(req.body);

    const payout = await this.paymentService.payout.confirmPayout(
      { payoutId: id, externalReference: body.externalReference },
      auditActor(req),
    );
    reply.send({ data: payoutDto(payout) });
  }

  /// Finance records that the transfer did not happen. The row is kept with a
  /// reason and the reservation is released.
  async failPayout(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = payoutIdParamSchema.parse(req.params);
    const body = failPayoutSchema.parse(req.body);

    const payout = await this.paymentService.payout.failPayout(
      { payoutId: id, reason: body.reason },
      auditActor(req),
    );
    reply.send({ data: payoutDto(payout) });
  }
}
