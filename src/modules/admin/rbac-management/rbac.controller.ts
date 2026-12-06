import type { FastifyReply, FastifyRequest } from 'fastify';
import { auditActor } from '../audit/index.js';
import { AdminRbacService } from './rbac.service.js';
import {
  createRoleBodySchema,
  deleteRoleInputSchema,
  rbacRoleSlugParamSchema,
  replaceRolePermissionsBodySchema,
} from './rbac.schemas.js';

export class AdminRbacController {
  constructor(private readonly adminRbacService: AdminRbacService) {}

  async listPermissions(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const data = await this.adminRbacService.listPermissions();
    reply.send({ data });
  }

  async listRoles(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const data = await this.adminRbacService.listRoles();
    reply.send({ data });
  }

  async createRole(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createRoleBodySchema.parse(req.body);
    const data = await this.adminRbacService.createRole(body, auditActor(req));
    reply.code(201).send({ data });
  }

  async replaceRolePermissions(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { slug } = rbacRoleSlugParamSchema.parse(req.params);
    const body = replaceRolePermissionsBodySchema.parse(req.body);
    const data = await this.adminRbacService.replaceRolePermissions(
      slug,
      body.permissionCodes,
      auditActor(req),
    );
    reply.send({ data });
  }

  async deleteRole(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { slug } = rbacRoleSlugParamSchema.parse(req.params);
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    const rawQuery = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<
      string,
      unknown
    >;
    const parsed = deleteRoleInputSchema.parse({
      reassignToSlug: rawBody.reassignToSlug ?? rawQuery.reassignToSlug,
    });
    const data = await this.adminRbacService.deleteRole(
      slug,
      auditActor(req),
      parsed.reassignToSlug,
    );
    reply.send({ data });
  }
}
