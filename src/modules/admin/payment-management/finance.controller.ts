import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerId } from '@core/auth';
import { auditActor } from '../audit/index.js';
import { FinanceAdminError } from './finance.errors.js';
import { AdminFinanceService } from './finance.service.js';
import {
  approveRefundBodySchema,
  assignDisputeBodySchema,
  assignDisputeDepartmentBodySchema,
  closeDisputeBodySchema,
  createDisputeBodySchema,
  createFinanceRefundBodySchema,
  dashboardQuerySchema,
  driverBreakdownQuerySchema,
  driverIdParamSchema,
  financeIdParamSchema,
  generateSettlementBodySchema,
  listChargebacksQuerySchema,
  listDisputesQuerySchema,
  listDriverWalletsQuerySchema,
  listFinanceAuditQuerySchema,
  listFinanceCommissionsQuerySchema,
  listFinanceGstQuerySchema,
  listFinanceRefundsQuerySchema,
  listFinanceTransactionsQuerySchema,
  listSettlementsQuerySchema,
  markRefundCompletedBodySchema,
  reconcileTransactionBodySchema,
  rejectRefundBodySchema,
  resolveDisputeBodySchema,
  retryRefundBodySchema,
  searchDriversQuerySchema,
  settlementStatusBodySchema,
  updateDisputeStatusBodySchema,
} from './finance.schemas.js';

export class AdminFinanceController {
  constructor(private readonly adminFinanceService: AdminFinanceService) {}

  async dashboard(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = dashboardQuerySchema.parse(req.query ?? {});
    reply.send({ data: await this.adminFinanceService.getDashboard(query) });
  }

  async listTransactions(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listFinanceTransactionsQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listTransactions(query));
  }

  async getTransaction(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    reply.send({ data: await this.adminFinanceService.getTransaction(id) });
  }

  async reconcileTransaction(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = reconcileTransactionBodySchema.parse(req.body);
    reply.send({
      data: await this.adminFinanceService.reconcileTransaction(id, body, callerId(req)),
    });
  }

  async listRefunds(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listFinanceRefundsQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listRefunds(query));
  }

  async getRefund(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    reply.send({ data: await this.adminFinanceService.getRefund(id) });
  }

  async createRefund(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createFinanceRefundBodySchema.parse(req.body);
    reply.status(201).send({
      data: await this.adminFinanceService.createRefund(body, callerId(req)),
    });
  }

  async startRefundReview(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    reply.send({
      data: await this.adminFinanceService.startRefundReview(id, callerId(req)),
    });
  }

  async approveRefund(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = approveRefundBodySchema.parse(req.body);
    reply.send({
      data: await this.adminFinanceService.approveRefund(
        id,
        callerId(req),
        body.approvedAmount,
        body.notes,
      ),
    });
  }

  async rejectRefund(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = rejectRefundBodySchema.parse(req.body);
    reply.send({
      data: await this.adminFinanceService.rejectRefund(id, callerId(req), body.reason),
    });
  }

  async markRefundProcessing(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    reply.send({
      data: await this.adminFinanceService.markRefundProcessing(id, callerId(req)),
    });
  }

  async markRefundCompleted(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = markRefundCompletedBodySchema.parse(req.body ?? {});
    reply.send({
      data: await this.adminFinanceService.markRefundCompleted(id, callerId(req), body.notes),
    });
  }

  async retryRefund(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = retryRefundBodySchema.parse(req.body ?? {});
    reply.send({
      data: await this.adminFinanceService.retryRefund(id, callerId(req), body.notes),
    });
  }

  async listSettlements(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listSettlementsQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listSettlements(query));
  }

  async getSettlement(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    reply.send({ data: await this.adminFinanceService.getSettlement(id) });
  }

  async getSettlementDrivers(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    reply.send({ data: await this.adminFinanceService.getSettlementDrivers(id) });
  }

  async generateSettlement(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = generateSettlementBodySchema.parse(req.body);
    reply.status(201).send({
      data: await this.adminFinanceService.generateSettlement(body, auditActor(req)),
    });
  }

  async updateSettlementStatus(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = settlementStatusBodySchema.parse(req.body);
    reply.send({
      data: await this.adminFinanceService.updateSettlementStatus(id, body, callerId(req)),
    });
  }

  async searchDrivers(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = searchDriversQuerySchema.parse(req.query);
    reply.send({ data: await this.adminFinanceService.searchDrivers(query.q) });
  }

  async getDriverLedger(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { driverId } = driverIdParamSchema.parse(req.params);
    reply.send({ data: await this.adminFinanceService.getDriverLedger(driverId) });
  }

  async getDriverSummary(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { driverId } = driverIdParamSchema.parse(req.params);
    reply.send({ data: await this.adminFinanceService.getDriverFinancialSummary(driverId) });
  }

  async listChargebacks(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listChargebacksQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listChargebacks(query));
  }

  async getDriverBreakdown(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { driverId } = driverIdParamSchema.parse(req.params);
    const query = driverBreakdownQuerySchema.parse(req.query);
    reply.send({
      data: await this.adminFinanceService.getDriverBreakdown(
        driverId,
        query.periodStart,
        query.periodEnd,
      ),
    });
  }

  async listDisputes(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listDisputesQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listDisputes(query));
  }

  async getDispute(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    reply.send({ data: await this.adminFinanceService.getDispute(id) });
  }

  async createDispute(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createDisputeBodySchema.parse(req.body);
    reply.status(201).send({
      data: await this.adminFinanceService.createDispute(body, callerId(req)),
    });
  }

  async assignDispute(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = assignDisputeBodySchema.parse(req.body);
    reply.send({
      data: await this.adminFinanceService.assignDispute(
        id,
        body.agentName,
        callerId(req),
        body.concernedDepartment,
      ),
    });
  }

  async assignDisputeDepartment(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = assignDisputeDepartmentBodySchema.parse(req.body);
    reply.send({
      data: await this.adminFinanceService.assignDisputeDepartment(
        id,
        body.concernedDepartment,
        callerId(req),
        body.notes,
      ),
    });
  }

  async updateDisputeStatus(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = updateDisputeStatusBodySchema.parse(req.body);
    if (body.status === 'resolved' || body.status === 'closed') {
      const roles = req.auth?.roles ?? [];
      const permissions = req.auth?.permissions ?? [];
      const canFinalize = roles.includes('system_admin') || permissions.includes('finance:execute');
      if (!canFinalize) {
        throw new FinanceAdminError(
          'Insufficient permission: resolving or closing a dispute requires finance:execute',
          'FORBIDDEN',
          403,
        );
      }
    }
    reply.send({
      data: await this.adminFinanceService.updateDisputeStatus(
        id,
        body.status,
        callerId(req),
        body.notes,
      ),
    });
  }

  async resolveDispute(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = resolveDisputeBodySchema.parse(req.body);
    reply.send({
      data: await this.adminFinanceService.resolveDispute(
        id,
        {
          resolutionType: body.resolutionType,
          ...(body.resolutionNotes !== undefined ? { resolutionNotes: body.resolutionNotes } : {}),
          ...(body.adjustmentAmount !== undefined
            ? { adjustmentAmount: body.adjustmentAmount }
            : {}),
          ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
        },
        callerId(req),
      ),
    });
  }

  async closeDispute(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = financeIdParamSchema.parse(req.params);
    const body = closeDisputeBodySchema.parse(req.body ?? {});
    reply.send({
      data: await this.adminFinanceService.closeDispute(id, callerId(req), body.notes),
    });
  }

  async listAuditLogs(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listFinanceAuditQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listAuditLogs(query));
  }

  async listCommissions(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listFinanceCommissionsQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listCommissions(query));
  }

  async listGstRecords(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listFinanceGstQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listGstRecords(query));
  }

  async listDriverWallets(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listDriverWalletsQuerySchema.parse(req.query);
    reply.send(await this.adminFinanceService.listDriverWallets(query));
  }
}
