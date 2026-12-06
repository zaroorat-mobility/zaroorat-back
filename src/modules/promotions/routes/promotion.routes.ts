import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { errorEnvelope, isCodedError } from '@core/errors/envelope.js';
import { PromotionController } from '../controllers/promotion.controller.js';

function handleCustomerPromotionsError(
  err: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  if (err instanceof ZodError) {
    reply.status(400).send(
      errorEnvelope('VALIDATION', 'Invalid promotions request parameters', request.id, {
        details: err.issues,
      }),
    );
    return;
  }
  if (isCodedError(err) && err.statusCode < 500) {
    reply.status(err.statusCode).send(errorEnvelope(err.code, err.message, request.id));
    return;
  }
  request.log.error({ err }, '[promotions] unhandled error');
  reply
    .status(500)
    .send(errorEnvelope('INTERNAL', 'An unexpected promotions error occurred', request.id));
}

export async function promotionRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.setErrorHandler(handleCustomerPromotionsError);
  const { container } = await import('@core/di.js');
  const controller = container.resolve<PromotionController>('promotionController');

  fastify.get('/home', { config: { public: true } }, controller.getHomeBanners);
  fastify.get('/banners', { config: { public: true } }, controller.getHomeBanners);
  fastify.get('/banners/images/:fileId', { config: { public: true } }, controller.serveBannerImage);
  fastify.get('/available', controller.getAvailablePromotions);
}
