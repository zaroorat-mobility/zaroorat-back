import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PermissionRepository } from '@modules/auth/repositories/permission.repository.js';
import { SYSTEM_ADMIN_ROLE_SLUG } from '@modules/auth/constants/auth.constants.js';
import type { AdminMapSettingsService } from '@modules/admin/system-settings/map/services/admin-map-settings.service.js';
import { AdminDashboardService } from './dashboard.service.js';
import {
  activityQuerySchema,
  dateRangeQuerySchema,
  financialAnalyticsQuerySchema,
  liveDriversQuerySchema,
  mapOverlaysQuerySchema,
} from './dashboard.schemas.js';

/** Query parsing throws ZodError on invalid input; dashboard.routes.ts answers it with 400. */
export class AdminDashboardController {
  constructor(
    private readonly adminDashboardService: AdminDashboardService,
    private readonly permissionRepository: PermissionRepository,
    private readonly adminMapSettingsService?: AdminMapSettingsService,
  ) {}

  async getOverview(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = dateRangeQuerySchema.parse(req.query ?? {});
    reply.send(await this.adminDashboardService.getOverview(query));
  }

  async getFinancials(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = dateRangeQuerySchema.parse(req.query ?? {});
    reply.send(await this.adminDashboardService.getFinancials(query));
  }

  async getStats(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.send(await this.adminDashboardService.getStats());
  }

  async getAnalytics(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = dateRangeQuerySchema.parse(req.query ?? {});
    reply.send(await this.adminDashboardService.getAnalytics(query));
  }

  async getFinancialAnalytics(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = financialAnalyticsQuerySchema.parse(req.query ?? {});
    reply.send(await this.adminDashboardService.getFinancialAnalytics(query));
  }

  async getLiveDrivers(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.send(
      await this.adminDashboardService.getLiveDrivers(liveDriversQuerySchema.parse(req.query)),
    );
  }

  async getMapOverlays(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = mapOverlaysQuerySchema.parse(req.query ?? {});
    reply.send(await this.adminDashboardService.getMapOverlays(query));
  }

  async getMapConfig(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!this.adminMapSettingsService) {
      reply.send({ data: null });
      return;
    }
    reply.send({ data: await this.adminMapSettingsService.getMapClientConfig() });
  }

  async getActivity(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = activityQuerySchema.parse(req.query);
    const includeAdminActions = await this.canReadAudit(req);
    reply.send(await this.adminDashboardService.getActivity(query, { includeAdminActions }));
  }

  async getHealth(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.send(await this.adminDashboardService.getHealth());
  }

  /** Admin actions are audit data: shown only to callers who may read the audit log. */
  private async canReadAudit(req: FastifyRequest): Promise<boolean> {
    const auth = req.auth;
    if (!auth) return false;
    if (auth.roles.includes(SYSTEM_ADMIN_ROLE_SLUG)) return true;
    const held =
      auth.permissions ?? (await this.permissionRepository.findAllowedCodesForUser(auth.userId));
    return held.includes('audit:read');
  }
}
