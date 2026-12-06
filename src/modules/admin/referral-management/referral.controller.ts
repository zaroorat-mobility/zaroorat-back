import type { FastifyReply, FastifyRequest } from 'fastify';
import { auditActor } from '../audit/index.js';
import { AdminReferralProgramService } from './program/program.service.js';
import { AdminReferralCodeService } from './code/code.service.js';
import { AdminReferralHistoryService } from './history/history.service.js';
import {
  createCodeBodySchema,
  createMilestoneBodySchema,
  createProgramBodySchema,
  idParamSchema,
  listCodeOwnersQuerySchema,
  listCodesQuerySchema,
  listProgramsQuerySchema,
  listReferralsQuerySchema,
  updateCodeBodySchema,
  updateMilestoneBodySchema,
  updateProgramBodySchema,
} from './schemas.js';

export class AdminReferralController {
  constructor(
    private readonly adminReferralProgramService: AdminReferralProgramService,
    private readonly adminReferralCodeService: AdminReferralCodeService,
    private readonly adminReferralHistoryService: AdminReferralHistoryService,
  ) {}

  async listPrograms(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listProgramsQuerySchema.parse(req.query);
    reply.send(await this.adminReferralProgramService.list(query));
  }

  async getProgram(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminReferralProgramService.getById(id) });
  }

  async createProgram(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createProgramBodySchema.parse(req.body);
    reply
      .status(201)
      .send({ data: await this.adminReferralProgramService.create(body, auditActor(req)) });
  }

  async updateProgram(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = updateProgramBodySchema.parse(req.body ?? {});
    const isSuperAdmin = req.auth?.roles.includes('system_admin') ?? false;
    reply.send({
      data: await this.adminReferralProgramService.update(id, body, auditActor(req), {
        isSuperAdmin,
      }),
    });
  }

  async activateProgram(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminReferralProgramService.activate(id, auditActor(req)) });
  }

  async deactivateProgram(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminReferralProgramService.deactivate(id, auditActor(req)) });
  }

  async addMilestone(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = createMilestoneBodySchema.parse(req.body);
    reply.status(201).send({
      data: await this.adminReferralProgramService.addMilestone(id, body, auditActor(req)),
    });
  }

  async updateMilestone(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = updateMilestoneBodySchema.parse(req.body ?? {});
    reply.send({
      data: await this.adminReferralProgramService.updateMilestone(id, body, auditActor(req)),
    });
  }

  async deactivateMilestone(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({
      data: await this.adminReferralProgramService.deactivateMilestone(id, auditActor(req)),
    });
  }

  async activateMilestone(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({
      data: await this.adminReferralProgramService.activateMilestone(id, auditActor(req)),
    });
  }

  async listCodes(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listCodesQuerySchema.parse(req.query);
    reply.send(await this.adminReferralCodeService.list(query));
  }

  async listCodeOwners(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listCodeOwnersQuerySchema.parse(req.query);
    reply.send({ data: await this.adminReferralCodeService.listOwners(query) });
  }

  async getCode(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminReferralCodeService.getById(id) });
  }

  async createCode(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createCodeBodySchema.parse(req.body ?? {});
    reply.status(201).send({
      data: await this.adminReferralCodeService.create(body, auditActor(req)),
    });
  }

  async updateCode(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = updateCodeBodySchema.parse(req.body ?? {});
    reply.send({
      data: await this.adminReferralCodeService.update(id, body, auditActor(req)),
    });
  }

  async activateCode(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminReferralCodeService.activate(id, auditActor(req)) });
  }

  async deactivateCode(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminReferralCodeService.deactivate(id, auditActor(req)) });
  }

  async listReferrals(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listReferralsQuerySchema.parse(req.query);
    reply.send(await this.adminReferralHistoryService.list(query));
  }

  async getReferral(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminReferralHistoryService.getById(id) });
  }
}
