import type { FastifyError, FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { container } from '@core/di';
import { errorEnvelope } from '@core/errors/envelope.js';
import { errorHandler } from '@core/errors/error-handler.js';
import { AdminRiderController } from './rider.controller.js';

export async function adminRiderRoutes(fastify: FastifyInstance): Promise<void> {
  // Invalid query/body/param values are a 400; everything else keeps the global handling (incl. 503).
  fastify.setErrorHandler((err, request, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send(
        errorEnvelope('VALIDATION', 'Request validation failed', request.id, {
          details: err.issues,
        }),
      );
    }
    return errorHandler(err as FastifyError, request, reply);
  });

  const controller = container.resolve<AdminRiderController>('adminRiderController');
  const canRead = { preHandler: fastify.authorize({ permissions: ['riders:read'] }) };
  const canWrite = { preHandler: fastify.authorize({ permissions: ['riders:write'] }) };

  fastify.get('/riders/overview', canRead, (req, reply) => controller.overview(req, reply));
  fastify.get('/riders/deletion-requests', canRead, (req, reply) =>
    controller.listDeletionRequests(req, reply),
  );
  fastify.get('/riders', canRead, (req, reply) => controller.list(req, reply));
  fastify.get('/riders/:id', canRead, (req, reply) => controller.getById(req, reply));
  fastify.post('/riders/:id/suspend', canWrite, (req, reply) => controller.suspend(req, reply));
  fastify.post('/riders/:id/block', canWrite, (req, reply) => controller.block(req, reply));
  fastify.post('/riders/:id/activate', canWrite, (req, reply) => controller.activate(req, reply));
}
