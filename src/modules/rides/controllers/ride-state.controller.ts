import { createHash } from 'node:crypto';
import {
  DuplicateRideIdempotencyKeyError,
  InvalidRideStateTransitionError,
  RideNotFoundError,
  RideCustomerMismatchError,
} from '../errors/ride.errors.js';
import { RIDE_REQUEST_IDEMPOTENCY_TTL_SECONDS } from '../constants/ride.constants.js';
import { RedisService, IDEMPOTENCY_OPERATIONS } from '@core/cache';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerId } from '@core/auth';
import { DatabaseService } from '@core/database';
import { DriverRepository } from '@modules/drivers/repositories/driver.repository.js';
import { RideService } from '../services/ride.service.js';
import { RideDispatchRepository } from '../repositories/ride-dispatch.repository.js';
import { RideRepository } from '../repositories/ride.repository.js';
import { rideParty } from '../types/ride-party.js';
import { DispatchService } from '../services/dispatch/dispatch.service.js';
import {
  acceptRideRequestSchema,
  arrivePickupExceptionSchema,
  rejectOfferSchema,
  startRideSchema,
  completeRideSchema,
  cancelRideSchema,
} from '../schemas/ride.schemas.js';
import { DriverNotFoundError } from '@modules/drivers/errors/driver.errors.js';
import type { FileRepository } from '@modules/files/repositories/file.repository.js';
import type { FileStorageService } from '@modules/files/services/file-storage.service.js';
import type {
  RideEtaService,
  RideEtaSnapshot,
} from '@modules/location/services/ride-eta.service.js';
import {
  resolveActiveNavigationLegForRideStatus,
  resolveActiveNavigationTarget,
} from '@modules/drivers/services/location/location-pipeline.util.js';
import type { RideRequest } from '../types';
import {
  estimatedDriverEarning,
  readPickupVerificationMeta,
  toClientOfferView,
  toClientRideViewWithMedia,
  type PickupVerificationRuntimeMeta,
  type RideViewAudience,
} from '../presenters/ride-client.presenter.js';
export class RideStateController {
  constructor(
    private readonly rideService: RideService,
    private readonly driverRepository: DriverRepository,
    private readonly dispatchRepo: RideDispatchRepository,
    private readonly dispatchService: DispatchService,
    private readonly rideRepo: RideRepository,
    private readonly db: DatabaseService,
    private readonly redisService?: RedisService,
    private readonly fileRepository?: FileRepository,
    private readonly fileStorageService?: FileStorageService,
    private readonly rideEtaService?: RideEtaService,
  ) {}

  private async resolveDestinationVersionForRide(
    rideId: string | null | undefined,
  ): Promise<number | null> {
    if (!rideId || !this.rideEtaService) return null;
    if (typeof this.rideEtaService.resolveDestinationVersion !== 'function') return null;
    try {
      const resolved = await this.rideEtaService.resolveDestinationVersion(rideId);
      return typeof resolved === 'number' && Number.isInteger(resolved) && resolved >= 1
        ? resolved
        : null;
    } catch {
      return null;
    }
  }

  private presentRide(
    ride: Parameters<typeof toClientRideViewWithMedia>[0],
    audience: RideViewAudience = 'driver',
    eta?: RideEtaSnapshot | null,
    pickupVerificationMeta?: PickupVerificationRuntimeMeta | null,
    destinationVersion?: number | null,
  ) {
    return toClientRideViewWithMedia(
      ride,
      eta,
      {
        fileRepository: this.fileRepository,
        fileStorageService: this.fileStorageService,
        pickupVerificationMeta,
        destinationVersion,
      },
      audience,
    );
  }

  private async resolveActiveLegEta(
    ride: Parameters<typeof toClientRideViewWithMedia>[0] | null,
    destinationVersionOverride?: number,
  ): Promise<RideEtaSnapshot | null> {
    if (!ride || !this.rideEtaService) return null;
    const legType = resolveActiveNavigationLegForRideStatus((ride as { status?: string }).status);
    if (!legType) return null;
    const navTarget = resolveActiveNavigationTarget(ride as never);
    const rideId = (ride as { id: string }).id;
    const destinationVersion =
      destinationVersionOverride ??
      (typeof this.rideEtaService.resolveDestinationVersion === 'function'
        ? await this.rideEtaService.resolveDestinationVersion(rideId).catch(() => 1)
        : 1);
    if (typeof this.rideEtaService.getEtaForLeg === 'function') {
      return this.rideEtaService
        .getEtaForLeg({
          rideId,
          legType,
          driverId: (ride as { driverId?: string | null }).driverId ?? null,
          destinationVersion,
          activeTarget: navTarget?.destination ?? null,
          ...(navTarget?.waypoints?.length ? { waypoints: navTarget.waypoints } : {}),
        })
        .catch(() => null);
    }
    return null;
  }
  private async actingDriverId(req: FastifyRequest): Promise<string> {
    const userId = callerId(req);
    const driver = await this.driverRepository.findByUserId(userId);
    if (!driver) throw new DriverNotFoundError(userId);
    return driver.id;
  }
  /// Null when it cannot be priced: the driver still sees the fare, and an offer
  /// must never fail to show over an estimate.
  private async offerEarning(
    request: RideRequest,
    paymentModel: string | null,
  ): Promise<number | null> {
    try {
      const quote = await this.rideService.pricing.calculateFinalFare({
        actualDistanceKm: Number(request.estimatedDistanceKm ?? 0),
        actualDurationMin: request.estimatedDurationMin ?? 0,
        vehicleTypeId: request.vehicleTypeId,
        pricingRuleId: request.pricingRuleId ?? null,
        surgeMultiplier: Number(request.surgeMultiplier ?? 1),
      });
      return estimatedDriverEarning(quote, Number(request.boostAmount ?? 0), paymentModel);
    } catch {
      return null;
    }
  }
  async listOffers(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driver = await this.driverRepository.findByUserId(callerId(req));
    if (!driver) throw new DriverNotFoundError(callerId(req));
    const offers = await this.dispatchRepo.findPendingForDriver(driver.id);
    const customerIds = [
      ...new Set(
        offers
          .map((o) => o.request?.customerId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];
    const [profiles, ratings] =
      customerIds.length === 0
        ? [[], []]
        : await Promise.all([
            this.db.client.userProfile.findMany({
              where: { userId: { in: customerIds } },
              select: { userId: true, firstName: true, lastName: true, gender: true },
            }),
            this.db.client.customerRatingAggregate.findMany({
              where: { userId: { in: customerIds } },
              select: { userId: true, avgRating: true, totalRatings: true },
            }),
          ]);
    const ratingByUser = new Map(ratings.map((r) => [r.userId, r]));
    const customerById = new Map(
      profiles.map((p) => [
        p.userId,
        {
          firstName: p.firstName,
          lastName: p.lastName,
          gender: p.gender ?? null,
          avgRating: ratingByUser.get(p.userId)?.avgRating,
          totalRatings: ratingByUser.get(p.userId)?.totalRatings,
        },
      ]),
    );
    const earnings = await Promise.all(
      offers.map((offer) => this.offerEarning(offer.request, driver.paymentModel)),
    );
    reply.send({
      data: offers.map((offer, i) => toClientOfferView(offer, customerById, earnings[i] ?? null)),
    });
  }
  async accept(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const body = acceptRideRequestSchema.parse(req.body);
    const result = await this.rideService.lifecycle.acceptRideRequest({
      requestId: body.requestId,
      driverId,
      vehicleId: body.vehicleId,
    });
    // Re-fetch enriched ride so the driver app gets customer name and pickup activeRoute immediately.
    const enriched = result?.ride?.id ? await this.rideRepo.findById(result.ride.id) : null;
    const pickupEta = await this.resolveActiveLegEta(enriched);
    reply.send({
      data: enriched
        ? { ...result, ride: await this.presentRide(enriched, 'driver', pickupEta) }
        : result,
    });
  }
  /// Declining an offer, so the next drivers are asked immediately instead of
  /// a timeout window later. The dispatch id comes from the path; ownership is
  /// checked against the token's driver, never taken from the request.
  async rejectOffer(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const { id } = req.params as { id: string };
    const body = rejectOfferSchema.parse(req.body ?? {});
    const offer = await this.dispatchService.rejectOffer({
      dispatchId: id,
      driverId,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });
    reply.send({ data: offer });
  }
  /// Driver has started travelling to the pickup point.
  async arriving(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const { id } = req.params as {
      id: string;
    };
    await this.rideService.lifecycle.markDriverArriving(id, driverId);
    const enriched = await this.rideRepo.findById(id);
    const pickupEta = await this.resolveActiveLegEta(enriched);
    reply.send({ data: enriched ? await this.presentRide(enriched, 'driver', pickupEta) : null });
  }
  async arriveStop(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const { id, sequence } = req.params as { id: string; sequence: string };
    const seqNum = Number(sequence);
    if (!Number.isInteger(seqNum) || seqNum < 1) {
      throw new InvalidRideStateTransitionError('INVALID_STOP', 'IN_PROGRESS');
    }
    await this.rideService.lifecycle.markIntermediateStopVisited(id, driverId, seqNum);
    const enriched = await this.rideRepo.findById(id);
    const destinationVersion = enriched
      ? await this.resolveDestinationVersionForRide(enriched.id)
      : null;
    const dropEta = await this.resolveActiveLegEta(enriched, destinationVersion ?? undefined);
    reply.send({
      data: enriched
        ? await this.presentRide(enriched, 'driver', dropEta, undefined, destinationVersion)
        : null,
    });
  }
  async arrive(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const { id } = req.params as {
      id: string;
    };
    await this.rideService.lifecycle.markDriverArrived(id, driverId);
    const enriched = await this.rideRepo.findById(id);
    const pickupVerificationMeta = enriched
      ? await readPickupVerificationMeta(this.redisService, enriched.id)
      : null;
    reply.send({
      data: enriched
        ? await this.presentRide(enriched, 'driver', undefined, pickupVerificationMeta)
        : null,
    });
  }

  async arriveException(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const { id } = req.params as {
      id: string;
    };
    const body = arrivePickupExceptionSchema.parse(req.body);
    await this.rideService.lifecycle.markDriverArrivedException(id, driverId, {
      reasonCode: body.reasonCode,
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    const enriched = await this.rideRepo.findById(id);
    const pickupVerificationMeta = enriched
      ? await readPickupVerificationMeta(this.redisService, enriched.id)
      : null;
    reply.send({
      data: enriched
        ? await this.presentRide(enriched, 'driver', undefined, pickupVerificationMeta)
        : null,
    });
  }

  async arriveDropoff(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const { id } = req.params as {
      id: string;
    };
    await this.rideService.lifecycle.markDriverArrivedAtDropoff(id, driverId);
    const enriched = await this.rideRepo.findById(id);
    const [destinationVersion, pickupVerificationMeta] = enriched
      ? await Promise.all([
          this.resolveDestinationVersionForRide(enriched.id),
          readPickupVerificationMeta(this.redisService, enriched.id),
        ])
      : [null, null];
    reply.send({
      data: enriched
        ? await this.presentRide(
            enriched,
            'driver',
            undefined,
            pickupVerificationMeta,
            destinationVersion,
          )
        : null,
    });
  }
  async start(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const { id } = req.params as {
      id: string;
    };
    const body = startRideSchema.parse(req.body);
    await this.rideService.lifecycle.startRide(id, driverId, body.pin);
    const enriched = await this.rideRepo.findById(id);
    const destinationVersion = enriched
      ? await this.resolveDestinationVersionForRide(enriched.id)
      : null;
    const [dropEta, pickupVerificationMeta] = await Promise.all([
      this.resolveActiveLegEta(enriched, destinationVersion ?? undefined),
      enriched ? readPickupVerificationMeta(this.redisService, enriched.id) : Promise.resolve(null),
    ]);
    reply.send({
      data: enriched
        ? await this.presentRide(
            enriched,
            'driver',
            dropEta,
            pickupVerificationMeta,
            destinationVersion,
          )
        : null,
    });
  }
  async complete(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const driverId = await this.actingDriverId(req);
    const { id } = req.params as {
      id: string;
    };
    const body = completeRideSchema.parse(req.body);
    const endReasonPayload = {
      ...(body.endReasonCode !== undefined ? { endReasonCode: body.endReasonCode } : {}),
      ...(body.endReasonText !== undefined ? { endReasonText: body.endReasonText } : {}),
    };
    const rawKey = req.headers['idempotency-key'];
    const idempotencyKey =
      typeof rawKey === 'string' && rawKey.trim().length > 0 ? rawKey.trim() : undefined;

    const payloadDigest = createHash('sha256')
      .update(
        JSON.stringify({
          rideId: id,
          driverId,
          actualDistanceKm: body.actualDistanceKm,
          actualDurationMin: body.actualDurationMin,
          destinationVersion: body.destinationVersion ?? null,
          endReasonCode: body.endReasonCode ?? null,
          endReasonText: body.endReasonText ?? null,
        }),
      )
      .digest('hex');

    const completeFn = async () =>
      this.rideService.lifecycle.completeRide(
        id,
        driverId,
        body.actualDistanceKm,
        body.actualDurationMin,
        endReasonPayload,
        {
          ...(body.destinationVersion !== undefined
            ? { destinationVersion: body.destinationVersion }
            : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey, payloadDigest } : {}),
        },
      );

    if (this.redisService?.idempotency && idempotencyKey) {
      const pgKey = `complete:${driverId}:${id}:${idempotencyKey}`;
      try {
        const record = await this.redisService.idempotency.runOnce(
          IDEMPOTENCY_OPERATIONS.RIDE_COMPLETE,
          pgKey,
          RIDE_REQUEST_IDEMPOTENCY_TTL_SECONDS,
          async () => {
            await completeFn();
            return { payloadDigest };
          },
        );
        if (
          record &&
          typeof record === 'object' &&
          'payloadDigest' in record &&
          record.payloadDigest !== payloadDigest
        ) {
          throw new DuplicateRideIdempotencyKeyError();
        }
      } catch (err) {
        if (err instanceof DuplicateRideIdempotencyKeyError) {
          throw err;
        }
        // Durable PostgreSQL backstop: if DB already committed this completion with the same
        // Idempotency-Key (e.g. Redis failed right after PG commit or key evicted), replay 200
        // cleanly on matching digest instead of returning 409/500.
        const idempotencyRepo = (
          this.db as unknown as {
            client?: {
              idempotencyKey?: {
                findUnique?: (args: {
                  where: { scope_key: { scope: string; key: string } };
                }) => Promise<{ requestHash?: string | null; status?: string } | null>;
              };
            };
          }
        )?.client?.idempotencyKey;
        const durableRecord = await idempotencyRepo
          ?.findUnique?.({
            where: { scope_key: { scope: 'ride:complete', key: pgKey } },
          })
          .catch(() => null);
        if (durableRecord?.status === 'DONE') {
          if (durableRecord.requestHash !== payloadDigest) {
            throw new DuplicateRideIdempotencyKeyError();
          }
        } else {
          throw err;
        }
      }
    } else {
      await completeFn();
    }

    const enriched = await this.rideRepo.findById(id);
    const [destinationVersion, pickupVerificationMeta] = enriched
      ? await Promise.all([
          this.resolveDestinationVersionForRide(enriched.id),
          readPickupVerificationMeta(this.redisService, enriched.id),
        ])
      : [null, null];
    reply.send({
      data: enriched
        ? await this.presentRide(
            enriched,
            'driver',
            undefined,
            pickupVerificationMeta,
            destinationVersion,
          )
        : null,
    });
  }
  /// Which side of the ride is cancelling comes from the ride, not from the
  /// caller's roles.
  ///
  /// This branched on `callerHasRole(req, 'driver')`. A verified driver keeps
  /// that role off duty, so a driver riding as a passenger was routed down the
  /// driver path, `lockAndValidate` found the ride assigned to somebody else,
  /// and they were refused with 403 RIDE_DRIVER_MISMATCH — permanently unable
  /// to cancel their own ride.
  ///
  /// Everyone else is unaffected, including a caller who is party to nothing:
  /// `rideParty` returns null, the customer path runs exactly as before, and
  /// `cancelRide` refuses it with the same RIDE_CUSTOMER_MISMATCH. A missing
  /// ride likewise still reaches `cancelRide` and still 404s there, so this
  /// read adds no new failure mode of its own.
  async cancel(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = req.params as {
      id: string;
    };
    const body = cancelRideSchema.parse(req.body);
    const ride = await this.rideRepo.findById(id);
    if (!ride) throw new RideNotFoundError(id);

    const party = rideParty(callerId(req), ride);
    if (party !== 'DRIVER' && party !== 'CUSTOMER') {
      throw new RideCustomerMismatchError(id);
    }

    const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
    const cancelFn = async () => {
      if (party === 'DRIVER') {
        const driverId = await this.actingDriverId(req);
        return this.rideService.lifecycle.cancelRide(
          id,
          'DRIVER',
          driverId,
          body.reasonCode,
          body.reasonText,
        );
      }
      return this.rideService.lifecycle.cancelRide(
        id,
        'CUSTOMER',
        callerId(req),
        body.reasonCode,
        body.reasonText,
      );
    };

    if (this.redisService && idempotencyKey) {
      await this.redisService.idempotency.runOnce(
        IDEMPOTENCY_OPERATIONS.RIDE_CANCEL,
        `cancel:${callerId(req)}:${idempotencyKey}`,
        RIDE_REQUEST_IDEMPOTENCY_TTL_SECONDS,
        cancelFn,
      );
    } else {
      await cancelFn();
    }

    // The customer must get the customer view: the driver view carries the
    // driver's payment model, commission, and share of the cancellation fee.
    const enriched = await this.rideRepo.findById(id);
    return reply.send({
      data: enriched
        ? await this.presentRide(enriched, party === 'CUSTOMER' ? 'customer' : 'driver')
        : null,
    });
  }

  /// Phase 3: Previews the exact cancellation fee & grace window for an active ride
  /// before the caller confirms cancellation. Uses the exact same assessment engine
  /// as `POST /api/v1/rides/:id/cancel`.
  async cancellationQuote(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = req.params as { id: string };
    const query = (req.query ?? {}) as { reasonCode?: string };
    const ride = await this.rideRepo.findById(id);
    if (!ride) throw new RideNotFoundError(id);

    const party = rideParty(callerId(req), ride);
    if (party !== 'DRIVER' && party !== 'CUSTOMER') {
      throw new RideCustomerMismatchError(id);
    }

    const terminalStatuses = new Set([
      'COMPLETED',
      'CANCELLED_BY_CUSTOMER',
      'CANCELLED_BY_DRIVER',
      'CANCELLED_BY_SYSTEM',
    ]);
    if (terminalStatuses.has(ride.status)) {
      throw new InvalidRideStateTransitionError(
        ride.status,
        party === 'DRIVER' ? 'CANCELLED_BY_DRIVER' : 'CANCELLED_BY_CUSTOMER',
      );
    }

    const quote = await this.rideService.cancellation.quoteCancellation({
      ride,
      actor: party,
      ...(typeof query.reasonCode === 'string' && query.reasonCode.trim()
        ? { reasonCode: query.reasonCode.trim() }
        : {}),
    });

    const { snapshot: _internalSnapshot, driverCompensationPreview, ...publicQuote } = quote;
    return reply.send({
      data: {
        ...publicQuote,
        ...(party === 'DRIVER' ? { driverCompensationPreview } : {}),
      },
    });
  }
}
