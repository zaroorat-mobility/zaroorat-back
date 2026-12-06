import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerId } from '@core/auth';
import { AdminOutstationService } from './outstation.service.js';
import {
  createOutstationPlanBodySchema,
  listOutstationPlansQuerySchema,
  outstationPlanIdParamSchema,
  updateOutstationPlanBodySchema,
} from './outstation.schemas.js';

export class AdminOutstationController {
  constructor(private readonly adminOutstationService: AdminOutstationService) {}

  async listPlans(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listOutstationPlansQuerySchema.parse(req.query ?? {});
    const data = await this.adminOutstationService.listPlans(query);
    reply.send({ data });
  }

  async createPlan(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createOutstationPlanBodySchema.parse(req.body ?? {});
    const data = await this.adminOutstationService.createPlan(body, callerId(req));
    reply.status(201).send({ data });
  }

  async updatePlan(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = outstationPlanIdParamSchema.parse(req.params);
    const body = updateOutstationPlanBodySchema.parse(req.body ?? {});
    const data = await this.adminOutstationService.updatePlan(id, body, callerId(req));
    reply.send({ data });
  }

  async deletePlan(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = outstationPlanIdParamSchema.parse(req.params);
    await this.adminOutstationService.deletePlan(id, callerId(req));
    reply.send({ success: true });
  }
}
