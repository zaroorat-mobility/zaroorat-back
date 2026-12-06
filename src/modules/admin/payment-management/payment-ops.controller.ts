import type { FastifyReply, FastifyRequest } from 'fastify';
import { auditActor } from '../audit/index.js';
import { PaymentReviewService } from '@modules/payments/services/review/payment-review.service.js';
import { AdminPaymentOpsService } from './payment-ops.service.js';
import { financeIdParamSchema } from './finance.schemas.js';
import {
  eventIdParamSchema,
  listDeadLettersQuerySchema,
  listReconciliationRunsQuerySchema,
  listReviewCasesQuerySchema,
  lookupPaymentsQuerySchema,
  resolveReviewCaseBodySchema,
} from './payment-ops.schemas.js';

export class AdminPaymentOpsController {
  constructor(
    private readonly paymentReviewService: PaymentReviewService,
    private readonly adminPaymentOpsService: AdminPaymentOpsService,
  ) {}

  async listReviewCases(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listReviewCasesQuerySchema.parse(req.query);
    reply.send(await this.paymentReviewService.listCases(query));
  }

  async getReviewCase(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    reply.send({ data: await this.paymentReviewService.getCase(id) });
  }

  async resolveReviewCase(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = resolveReviewCaseBodySchema.parse(req.body);
    reply.send({
      data: await this.paymentReviewService.resolveCase(id, body, auditActor(req)),
    });
  }

  async lookupPayments(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { q } = lookupPaymentsQuerySchema.parse(req.query);
    reply.send({ data: await this.adminPaymentOpsService.lookupPayments(q) });
  }

  async listReconciliationRuns(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listReconciliationRunsQuerySchema.parse(req.query);
    reply.send(await this.adminPaymentOpsService.listReconciliationRuns(query));
  }

  async listDeadLetters(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listDeadLettersQuerySchema.parse(req.query);
    reply.send(await this.adminPaymentOpsService.listDeadLetters(query));
  }

  async requeueDeadLetter(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { eventId } = eventIdParamSchema.parse(req.params);
    reply.send({
      data: await this.adminPaymentOpsService.requeueDeadLetter(eventId, auditActor(req)),
    });
  }
}
