import { auditActor } from '../../../audit/index.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AdminPlatformSettingsService } from '../services/admin-platform-settings.service.js';
import {
  updateGeneralSettingsSchema,
  updateRideSettingsSchema,
  updateOtpSettingsSchema,
  updateOnboardingSettingsSchema,
  updateFeatureFlagsSchema,
  updateMaintenanceSettingsSchema,
} from '../schemas/platform-settings.schema.js';
import { errorEnvelope, rethrowServerFault } from '@core/errors/envelope.js';
import { callerHasRole } from '@core/auth';
import { logger } from '@shared/logger/index.js';

export class AdminPlatformSettingsController {
  constructor(private readonly adminPlatformSettingsService: AdminPlatformSettingsService) {}

  async getGeneral(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      reply.send({ data: await this.adminPlatformSettingsService.getGeneralSettings() });
    } catch (error) {
      logger.error({ error }, '[AdminPlatformSettingsController] getGeneral');
      reply
        .status(500)
        .send(errorEnvelope('INTERNAL_ERROR', 'Failed to fetch general settings', req.id));
    }
  }

  async updateGeneral(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = updateGeneralSettingsSchema.parse(req.body);
      const data = await this.adminPlatformSettingsService.updateGeneralSettings(
        body,
        auditActor(req),
      );
      reply.send({ data });
    } catch (error) {
      rethrowServerFault(error);
      reply
        .status(400)
        .send(
          errorEnvelope(
            'SETTINGS_UPDATE_FAILED',
            error instanceof Error ? error.message : 'Update failed',
            req.id,
          ),
        );
    }
  }

  async getRide(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      reply.send({ data: await this.adminPlatformSettingsService.getRideSettings() });
    } catch (_error) {
      reply
        .status(500)
        .send(errorEnvelope('INTERNAL_ERROR', 'Failed to fetch ride settings', req.id));
    }
  }

  async updateRide(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = updateRideSettingsSchema.parse(req.body);
      const data = await this.adminPlatformSettingsService.updateRideSettings(
        body,
        auditActor(req),
      );
      reply.send({ data });
    } catch (error) {
      rethrowServerFault(error);
      reply
        .status(400)
        .send(
          errorEnvelope(
            'SETTINGS_UPDATE_FAILED',
            error instanceof Error ? error.message : 'Update failed',
            req.id,
          ),
        );
    }
  }

  async getOtp(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      reply.send({ data: await this.adminPlatformSettingsService.getOtpSettings() });
    } catch (_error) {
      reply
        .status(500)
        .send(errorEnvelope('INTERNAL_ERROR', 'Failed to fetch OTP settings', req.id));
    }
  }

  async updateOtp(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = updateOtpSettingsSchema.parse(req.body);
      const data = await this.adminPlatformSettingsService.updateOtpSettings(body, auditActor(req));
      reply.send({ data });
    } catch (error) {
      rethrowServerFault(error);
      reply
        .status(400)
        .send(
          errorEnvelope(
            'SETTINGS_UPDATE_FAILED',
            error instanceof Error ? error.message : 'Update failed',
            req.id,
          ),
        );
    }
  }

  async getOnboarding(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      reply.send({ data: await this.adminPlatformSettingsService.getOnboardingSettings() });
    } catch (_error) {
      reply
        .status(500)
        .send(errorEnvelope('INTERNAL_ERROR', 'Failed to fetch onboarding settings', req.id));
    }
  }

  async updateOnboarding(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = updateOnboardingSettingsSchema.parse(req.body);
      const touchesProtectedIdFormat =
        body.applicationIdPrefix !== undefined ||
        body.applicationIdFormat !== undefined ||
        body.applicationIdSeparator !== undefined ||
        body.applicationIdSequenceDigits !== undefined ||
        body.customerIdPrefix !== undefined ||
        body.customerIdFormat !== undefined ||
        body.customerIdSeparator !== undefined ||
        body.customerIdSequenceDigits !== undefined;
      if (touchesProtectedIdFormat && !callerHasRole(req, 'system_admin')) {
        reply
          .status(403)
          .send(
            errorEnvelope(
              'FORBIDDEN',
              'Only SuperAdmin can configure Application or Customer ID format',
              req.id,
            ),
          );
        return;
      }
      const data = await this.adminPlatformSettingsService.updateOnboardingSettings(
        body,
        auditActor(req),
      );
      reply.send({ data });
    } catch (error) {
      rethrowServerFault(error);
      reply
        .status(400)
        .send(
          errorEnvelope(
            'SETTINGS_UPDATE_FAILED',
            error instanceof Error ? error.message : 'Update failed',
            req.id,
          ),
        );
    }
  }

  async getFeatureFlags(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      reply.send({ data: await this.adminPlatformSettingsService.getFeatureFlags() });
    } catch (_error) {
      reply
        .status(500)
        .send(errorEnvelope('INTERNAL_ERROR', 'Failed to fetch feature flags', req.id));
    }
  }

  async updateFeatureFlags(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = updateFeatureFlagsSchema.parse(req.body);
      const data = await this.adminPlatformSettingsService.updateFeatureFlags(
        body,
        auditActor(req),
      );
      reply.send({ data });
    } catch (error) {
      rethrowServerFault(error);
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        'statusCode' in error &&
        typeof (error as { statusCode: unknown }).statusCode === 'number'
      ) {
        const coded = error as { code: string; statusCode: number; message: string };
        reply.status(coded.statusCode).send(errorEnvelope(coded.code, coded.message, req.id));
        return;
      }
      reply
        .status(400)
        .send(
          errorEnvelope(
            'SETTINGS_UPDATE_FAILED',
            error instanceof Error ? error.message : 'Update failed',
            req.id,
          ),
        );
    }
  }

  async patchFeatureFlag(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const { key } = req.params as { key: string };
      const raw = (req.body ?? {}) as {
        status?: 'ON' | 'OFF' | 'PARTIAL';
        rolloutPercentage?: number;
        isActive?: boolean;
      };
      const data = await this.adminPlatformSettingsService.patchSingleFeatureFlag(
        key,
        raw,
        auditActor(req),
      );
      reply.send({ data });
    } catch (error) {
      rethrowServerFault(error);
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        'statusCode' in error &&
        typeof (error as { statusCode: unknown }).statusCode === 'number'
      ) {
        const coded = error as { code: string; statusCode: number; message: string };
        reply.status(coded.statusCode).send(errorEnvelope(coded.code, coded.message, req.id));
        return;
      }
      reply
        .status(400)
        .send(
          errorEnvelope(
            'SETTINGS_UPDATE_FAILED',
            error instanceof Error ? error.message : 'Update failed',
            req.id,
          ),
        );
    }
  }

  async getMaintenance(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      reply.send({ data: await this.adminPlatformSettingsService.getMaintenanceSettings() });
    } catch (_error) {
      reply
        .status(500)
        .send(errorEnvelope('INTERNAL_ERROR', 'Failed to fetch maintenance settings', req.id));
    }
  }

  async updateMaintenance(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = updateMaintenanceSettingsSchema.parse(req.body);
      const data = await this.adminPlatformSettingsService.updateMaintenanceSettings(
        body,
        auditActor(req),
      );
      reply.send({ data });
    } catch (error) {
      rethrowServerFault(error);
      reply
        .status(400)
        .send(
          errorEnvelope(
            'SETTINGS_UPDATE_FAILED',
            error instanceof Error ? error.message : 'Update failed',
            req.id,
          ),
        );
    }
  }
}
