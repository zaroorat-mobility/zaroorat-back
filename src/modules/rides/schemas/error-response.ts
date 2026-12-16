import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { ConnectionError } from '@core/database';
import { errorEnvelope, isCodedError } from '@core/errors/envelope.js';
import { IdempotencyInFlightError } from '@core/cache';
import { RideError } from '../errors/index.js';
export function handleRideError(err: unknown, request: FastifyRequest, reply: FastifyReply): void {
  // Ride controllers validate with Zod, and this handler did not recognise a
  // ZodError — so every malformed body on a /rides route (bad coordinates, a
  // non-integer rating, a short OTP) returned 500 INTERNAL instead of 400.
  // Matches `handleDriverError` and `handleVehicleError`, which already do this.
  if (err instanceof ZodError) {
    reply.status(400).send(
      errorEnvelope('VALIDATION', 'Request validation failed', request.id, {
        details: err.issues,
      }),
    );
    return;
  }
  if (err instanceof IdempotencyInFlightError) {
    reply.status(409).send(errorEnvelope(err.code, err.message, request.id));
    return;
  }
  if (isCodedError(err) && err.statusCode <= 503) {
    reply.status(err.statusCode).send(
      errorEnvelope(err.code, err.message, request.id, {
        ...(err.details !== undefined ? { details: err.details } : {}),
      }),
    );
    return;
  }
  if (err instanceof ConnectionError) {
    request.log.error({ err }, '[rides] datastore unavailable');
    reply
      .status(503)
      .send(errorEnvelope('SERVICE_UNAVAILABLE', 'Service temporarily unavailable', request.id));
    return;
  }
  console.error('[rides] UNHANDLED ERROR:', err);
  request.log.error({ err }, '[rides] unhandled error');
  // Never leak raw Prisma / SQL / stack details to mobile clients on 500.
  reply
    .status(500)
    .send(errorEnvelope('INTERNAL', 'An unexpected rides error occurred', request.id));
}
export { RideError };
