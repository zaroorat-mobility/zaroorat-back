import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { callerId } from '@core/auth';
import { PaymentService } from '@modules/payments/services/payment.service.js';
import { auditActor } from '../audit/index.js';
import { AdminDriverMonetizationService } from './driver-monetization.service.js';

const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
const walletsQuery = pageQuery.extend({
  search: z.string().trim().max(80).optional(),
  status: z.enum(['all', 'active', 'blocked', 'holds']).optional(),
});
const subscriptionsQuery = pageQuery.extend({
  status: z.enum(['PENDING_PAYMENT', 'ACTIVE', 'EXPIRED', 'CANCELLED']).optional(),
});
const driverParams = z.object({ driverId: z.string().uuid() });
const driverRideParams = z.object({
  driverId: z.string().uuid(),
  rideId: z.string().uuid(),
});
const idParams = z.object({ id: z.string().uuid() });
const transactionsQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

const adjustWalletBodySchema = z.object({
  direction: z.enum(['CREDIT', 'DEBIT']),
  amount: z.coerce.number().positive(),
  reason: z.string().trim().min(3, 'Reason must be at least 3 characters').max(500),
});

const releaseReservationBodySchema = z.object({
  reason: z.string().trim().min(3, 'Reason must be at least 3 characters').max(500),
});

const createRechargeOptionBodySchema = z.object({
  amount: z.coerce.number().positive(),
  label: z.string().trim().max(60).nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
});

const updateRechargeOptionBodySchema = z
  .object({
    amount: z.coerce.number().positive().optional(),
    label: z.string().trim().max(60).nullable().optional(),
    sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
  })
  .refine((v) => v.amount !== undefined || v.label !== undefined || v.sortOrder !== undefined, {
    message: 'Provide at least one field to update',
  });

const statusBodySchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

const createSubscriptionPlanBodySchema = z.object({
  name: z.string().trim().min(2).max(80),
  billingPeriod: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
  price: z.coerce.number().positive(),
});

const updateSubscriptionPlanBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    billingPeriod: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']).optional(),
    price: z.coerce.number().positive().optional(),
  })
  .refine((v) => v.name !== undefined || v.billingPeriod !== undefined || v.price !== undefined, {
    message: 'Provide at least one field to update',
  });

export class AdminDriverMonetizationController {
  constructor(
    private readonly adminDriverMonetizationService: AdminDriverMonetizationService,
    private readonly paymentService: PaymentService,
  ) {}

  async listCommissionWallets(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.send(
      await this.adminDriverMonetizationService.listCommissionWallets(
        walletsQuery.parse(req.query),
      ),
    );
  }

  async listCommissionWalletTransactions(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { driverId } = driverParams.parse(req.params);
    const { limit } = transactionsQuery.parse(req.query);
    reply.send({
      data: await this.adminDriverMonetizationService.listCommissionWalletTransactions(
        driverId,
        limit,
      ),
    });
  }

  async adjustCommissionWallet(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { driverId } = driverParams.parse(req.params);
    const body = adjustWalletBodySchema.parse(req.body);
    const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
    const actor = auditActor(req);
    const result = await this.paymentService.withIdempotency(
      callerId(req),
      `/admin/finance/commission-wallets/${driverId}/adjust`,
      idempotencyKey,
      body,
      () => this.adminDriverMonetizationService.adjustCommissionWallet(driverId, body, actor),
    );
    reply.send({ data: result });
  }

  async listDriverReservations(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { driverId } = driverParams.parse(req.params);
    reply.send({
      data: await this.adminDriverMonetizationService.listDriverReservations(driverId),
    });
  }

  async releaseDriverReservation(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { driverId, rideId } = driverRideParams.parse(req.params);
    const body = releaseReservationBodySchema.parse(req.body);
    reply.send({
      data: await this.adminDriverMonetizationService.releaseStaleDriverReservation(
        driverId,
        rideId,
        body.reason,
        auditActor(req),
      ),
    });
  }

  async listRechargeOptions(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.send(await this.adminDriverMonetizationService.listRechargeOptions());
  }

  async createRechargeOption(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createRechargeOptionBodySchema.parse(req.body);
    const data = await this.adminDriverMonetizationService.createRechargeOption(
      {
        amount: body.amount,
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      },
      auditActor(req),
    );
    reply.status(201).send({ data });
  }

  async updateRechargeOption(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParams.parse(req.params);
    const body = updateRechargeOptionBodySchema.parse(req.body);
    const data = await this.adminDriverMonetizationService.updateRechargeOption(
      id,
      {
        ...(body.amount !== undefined ? { amount: body.amount } : {}),
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      },
      auditActor(req),
    );
    reply.send({ data });
  }

  async setRechargeOptionStatus(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParams.parse(req.params);
    const { status } = statusBodySchema.parse(req.body);
    const data = await this.adminDriverMonetizationService.setRechargeOptionStatus(
      id,
      status,
      auditActor(req),
    );
    reply.send({ data });
  }

  async listSubscriptionPlans(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.send({ data: await this.adminDriverMonetizationService.listSubscriptionPlans() });
  }

  async createSubscriptionPlan(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createSubscriptionPlanBodySchema.parse(req.body);
    const data = await this.adminDriverMonetizationService.createSubscriptionPlan(
      body,
      auditActor(req),
    );
    reply.status(201).send({ data });
  }

  async updateSubscriptionPlan(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParams.parse(req.params);
    const body = updateSubscriptionPlanBodySchema.parse(req.body);
    const data = await this.adminDriverMonetizationService.updateSubscriptionPlan(
      id,
      {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.billingPeriod !== undefined ? { billingPeriod: body.billingPeriod } : {}),
        ...(body.price !== undefined ? { price: body.price } : {}),
      },
      auditActor(req),
    );
    reply.send({ data });
  }

  async setSubscriptionPlanStatus(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParams.parse(req.params);
    const { status } = statusBodySchema.parse(req.body);
    const data = await this.adminDriverMonetizationService.setSubscriptionPlanStatus(
      id,
      status,
      auditActor(req),
    );
    reply.send({ data });
  }

  async listDriverSubscriptions(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.send(
      await this.adminDriverMonetizationService.listDriverSubscriptions(
        subscriptionsQuery.parse(req.query),
      ),
    );
  }
}
