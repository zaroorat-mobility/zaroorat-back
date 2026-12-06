import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerId } from '@core/auth';
import { AdminRentalService } from './rentals.service.js';
import {
  createRentalFareBodySchema,
  createRentalPackageBodySchema,
  listRentalFaresQuerySchema,
  listRentalPackagesQuerySchema,
  rentalIdParamSchema,
  updateRentalFareBodySchema,
  updateRentalPackageBodySchema,
} from './rentals.schemas.js';

export class AdminRentalController {
  constructor(private readonly adminRentalService: AdminRentalService) {}

  async listPackages(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listRentalPackagesQuerySchema.parse(req.query ?? {});
    const data = await this.adminRentalService.listPackages(query);
    reply.send({ data });
  }

  async createPackage(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createRentalPackageBodySchema.parse(req.body ?? {});
    const data = await this.adminRentalService.createPackage(body, callerId(req));
    reply.status(201).send({ data });
  }

  async updatePackage(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = rentalIdParamSchema.parse(req.params);
    const body = updateRentalPackageBodySchema.parse(req.body ?? {});
    const data = await this.adminRentalService.updatePackage(id, body, callerId(req));
    reply.send({ data });
  }

  async deletePackage(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = rentalIdParamSchema.parse(req.params);
    await this.adminRentalService.deletePackage(id, callerId(req));
    reply.send({ success: true });
  }

  async listFares(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listRentalFaresQuerySchema.parse(req.query ?? {});
    const data = await this.adminRentalService.listFares(query);
    reply.send({ data });
  }

  async createFare(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createRentalFareBodySchema.parse(req.body ?? {});
    const data = await this.adminRentalService.createFare(body, callerId(req));
    reply.status(201).send({ data });
  }

  async updateFare(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = rentalIdParamSchema.parse(req.params);
    const body = updateRentalFareBodySchema.parse(req.body ?? {});
    const data = await this.adminRentalService.updateFare(id, body, callerId(req));
    reply.send({ data });
  }

  async deleteFare(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = rentalIdParamSchema.parse(req.params);
    await this.adminRentalService.deleteFare(id, callerId(req));
    reply.send({ success: true });
  }
}
