import { randomBytes } from 'node:crypto';
import { TransactionManager } from '@core/database';
import { EventPublisher } from '@core/events';
import { incrementCounter } from '@core/metrics';
import { GeoService } from '@modules/location';
import { rideConfig, rideSosRateLimit } from '@config';
import { RideRepository } from '../../repositories/ride.repository.js';
import {
  RideNotFoundError,
  RideCustomerMismatchError,
  RideNotShareableError,
  ShareLinkNotFoundError,
  SosNotAllowedError,
  SosProcessingUnavailableError,
  SosRateLimitedError,
} from '../../errors/ride.errors.js';
import { rideEvent, RIDE_EVENT_CATALOG } from '../../events/catalog.js';
import { LIVE_RIDE_STATUSES } from '../../constants/ride.constants.js';
import { rideParty, ridePartyIds } from '../../types/ride-party.js';
import { toClientRideView } from '../../presenters/ride-client.presenter.js';
import type { Ride } from '../../types';

const OPEN_INCIDENT_STATUSES = ['OPEN', 'ACKNOWLEDGED', 'INVESTIGATING'] as const;
const SOS_IDEMPOTENCY_SCOPE = 'ride-sos';
// Older app builds omit the key. Cover their short timeout and immediate re-hold
// without treating a still-open incident as a permanent bar to a new report.
const LEGACY_RETRY_WINDOW_MS = 15_000;

function sosReceipt(
  incident: { id: string; incidentNumber: string; status: string; createdAt: Date },
  rideId: string,
  replayed: boolean,
) {
  return {
    incidentId: incident.id,
    incidentNumber: incident.incidentNumber,
    status: incident.status,
    rideId,
    createdAt: incident.createdAt.toISOString(),
    alreadyOpen: replayed && OPEN_INCIDENT_STATUSES.some((status) => status === incident.status),
    replayed,
    notificationDeliveryConfirmed: false,
  };
}

export interface SosInput {
  latitude?: number;
  longitude?: number;
  locationAddress?: string;
  description?: string;
}

function isLive(status: string): boolean {
  return (LIVE_RIDE_STATUSES as readonly string[]).includes(status);
}

export class RideSafetyService {
  constructor(
    private readonly rideRepo: RideRepository,
    private readonly txManager: TransactionManager,
    private readonly eventPublisher: EventPublisher,
    private readonly geoService: GeoService,
  ) {}

  async triggerSos(rideId: string, userId: string, input: SosInput, idempotencyKey?: string) {
    try {
      const receipt = await this.txManager.execute(
        async (tx) => {
          // Serialize this reporter's quota, replay lookup and writes across API replicas.
          // PostgreSQL releases the lock with the transaction, including on rollback.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ride-sos:${userId}`}, 0))`;
          const ride = await this.rideRepo.findById(rideId, tx);
          if (!ride) throw new RideNotFoundError(rideId);
          const party = rideParty(userId, ride);
          if (!party) throw new RideCustomerMismatchError(rideId);

          const key = idempotencyKey ? `${userId}:${rideId}:${idempotencyKey}` : undefined;
          if (key) {
            const replay = await tx.idempotencyKey.findUnique({
              where: { scope_key: { scope: SOS_IDEMPOTENCY_SCOPE, key } },
              select: { response: true },
            });
            if (replay) {
              const stored = replay.response as { incidentId: string };
              const incident = await tx.safetyIncident.findUniqueOrThrow({
                where: { id: stored.incidentId },
              });
              return sosReceipt(incident, rideId, true);
            }
          }

          // A known receipt can be recovered after the ride ends. Creating a new
          // incident still requires an eligible live ride.
          if (!isLive(ride.status)) throw new SosNotAllowedError(ride.status);
          const now = new Date();
          if (!key) {
            const recent = await tx.safetyIncident.findFirst({
              where: {
                rideId,
                reporterUserId: userId,
                type: 'SOS',
                status: { in: [...OPEN_INCIDENT_STATUSES] },
                createdAt: { gte: new Date(now.getTime() - LEGACY_RETRY_WINDOW_MS) },
              },
              orderBy: { createdAt: 'desc' },
            });
            if (recent) return sosReceipt(recent, rideId, true);
          }

          const windowMs = rideSosRateLimit.windowSeconds * 1000;
          const prior = await tx.safetyIncident.findMany({
            where: {
              reporterUserId: userId,
              rideId: { not: null },
              type: 'SOS',
              createdAt: { gt: new Date(now.getTime() - windowMs) },
              events: { some: { eventType: 'TRIGGERED', actorId: userId } },
            },
            orderBy: { createdAt: 'desc' },
            take: rideSosRateLimit.limit,
            select: { createdAt: true },
          });
          const oldest = prior[rideSosRateLimit.limit - 1];
          if (oldest) {
            throw new SosRateLimitedError(
              Math.max(
                1,
                Math.ceil((oldest.createdAt.getTime() + windowMs - now.getTime()) / 1000),
              ),
            );
          }

          const { customerId, driverUserId } = ridePartyIds(ride);
          const subjectUserId = party === 'CUSTOMER' ? driverUserId : customerId;
          const incident = await tx.safetyIncident.create({
            data: {
              incidentNumber: `SOS-${Date.now().toString(36).toUpperCase()}-${randomBytes(2).toString('hex').toUpperCase()}`,
              type: 'SOS',
              severity: 'CRITICAL',
              status: 'OPEN',
              createdAt: now,
              rideId,
              reporterUserId: userId,
              subjectUserId,
              latitude: input.latitude ?? null,
              longitude: input.longitude ?? null,
              locationAddress: input.locationAddress ?? null,
              description: input.description ?? null,
            },
          });
          await tx.safetyIncidentEvent.create({
            data: {
              incidentId: incident.id,
              eventType: 'TRIGGERED',
              actorId: userId,
              notes: `SOS raised by ${party.toLowerCase()} during ride`,
              metadata: {
                rideStatus: ride.status,
                reporterRole: party,
                latitude: incident.latitude,
                longitude: incident.longitude,
              },
            },
          });
          try {
            await this.eventPublisher.publish(
              rideEvent(RIDE_EVENT_CATALOG.SOS_TRIGGERED, rideId, {
                rideId,
                incidentId: incident.id,
                incidentNumber: incident.incidentNumber,
                reporterUserId: userId,
                reporterRole: party,
                subjectUserId,
                latitude: incident.latitude,
                longitude: incident.longitude,
              }),
              tx,
            );
          } catch (error) {
            incrementCounter('ride_sos_processing_total', { result: 'outbox_enqueue_failed' });
            throw error;
          }
          if (key) {
            await tx.idempotencyKey.create({
              data: {
                scope: SOS_IDEMPOTENCY_SCOPE,
                key,
                status: 'COMPLETED',
                response: { incidentId: incident.id },
              },
            });
          }
          return sosReceipt(incident, rideId, false);
        },
        { isolationLevel: 'ReadCommitted' },
      );
      incrementCounter('ride_sos_processing_total', {
        result: receipt.replayed ? 'replayed' : 'recorded',
      });
      return receipt;
    } catch (error) {
      if (error instanceof SosRateLimitedError) {
        incrementCounter('ride_sos_processing_total', { result: 'rate_limited' });
        throw error;
      }
      if (
        error instanceof RideNotFoundError ||
        error instanceof RideCustomerMismatchError ||
        error instanceof SosNotAllowedError
      ) {
        throw error;
      }
      incrementCounter('ride_sos_processing_total', { result: 'processing_failed' });
      throw new SosProcessingUnavailableError();
    }
  }

  /// Reuses the rider's still-valid link for this ride rather than minting a
  /// new one on every tap of "share".
  async createShareLink(rideId: string, customerId: string) {
    const ride = await this.rideRepo.findById(rideId);
    if (!ride) throw new RideNotFoundError(rideId);
    if (ride.customerId !== customerId) throw new RideCustomerMismatchError(rideId);
    if (!isLive(ride.status)) throw new RideNotShareableError(ride.status);

    return this.txManager.execute(async (tx) => {
      const now = new Date();
      const existing = await tx.rideShareToken.findFirst({
        where: { rideId, createdBy: customerId, revokedAt: null, expiresAt: { gt: now } },
        orderBy: { expiresAt: 'desc' },
      });
      const row =
        existing ??
        (await tx.rideShareToken.create({
          data: {
            token: randomBytes(24).toString('base64url'),
            rideId,
            createdBy: customerId,
            expiresAt: new Date(now.getTime() + rideConfig.shareTokenTtlHours * 60 * 60 * 1000),
          },
        }));
      return {
        token: row.token,
        url: `${rideConfig.shareBaseUrl}/${row.token}`,
        expiresAt: row.expiresAt.toISOString(),
      };
    });
  }

  /// Unauthenticated. Deliberately narrow: no phone numbers, no rider identity,
  /// no fare — only what someone tracking the trip needs to see.
  async getSharedRide(token: string) {
    const row = await this.txManager.execute((tx) =>
      tx.rideShareToken.findUnique({ where: { token } }),
    );
    if (!row || row.revokedAt || row.expiresAt <= new Date()) {
      throw new ShareLinkNotFoundError();
    }
    const ride = await this.rideRepo.findById(row.rideId);
    if (!ride) throw new ShareLinkNotFoundError();
    return this.toSharedView(ride, row.expiresAt);
  }

  private async toSharedView(ride: Ride, expiresAt: Date) {
    const view = toClientRideView(ride) as {
      status: string;
      pickupAddress: string | null;
      dropAddress: string | null;
      pickupLat: number | null;
      pickupLng: number | null;
      dropLat: number | null;
      dropLng: number | null;
      startedAt: Date | null;
      completedAt: Date | null;
      driver: { rating: number | null; profile: { firstName: string | null } } | null;
      vehicle: {
        registrationNumber: string | null;
        color: string | null;
        make: string | null;
        model: string | null;
      } | null;
      vehicleType: { name: string } | null;
    };
    const live = isLive(ride.status);
    const position = live ? await this.geoService.liveDriverPosition(ride.driverId) : null;
    // Once the trip is over there is nothing left to track, and where the rider was
    // picked up and dropped (often home) stops being shown — even though the link
    // itself stays valid until it expires.
    const place = (address: string | null, latitude: number | null, longitude: number | null) =>
      live ? { address, latitude, longitude } : null;
    return {
      status: view.status,
      isLive: live,
      pickup: place(view.pickupAddress, view.pickupLat, view.pickupLng),
      drop: place(view.dropAddress, view.dropLat, view.dropLng),
      startedAt: view.startedAt,
      completedAt: view.completedAt,
      driver: view.driver
        ? { firstName: view.driver.profile.firstName, rating: view.driver.rating }
        : null,
      vehicle: view.vehicle
        ? {
            registrationNumber: view.vehicle.registrationNumber,
            color: view.vehicle.color,
            make: view.vehicle.make,
            model: view.vehicle.model,
            type: view.vehicleType?.name ?? null,
          }
        : null,
      driverLocation: position
        ? {
            latitude: position.latitude,
            longitude: position.longitude,
            recordedAt: position.updatedAt ?? null,
          }
        : null,
      linkExpiresAt: expiresAt.toISOString(),
    };
  }
}
