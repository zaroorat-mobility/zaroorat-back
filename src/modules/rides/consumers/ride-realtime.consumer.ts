import { EventBus, type EventEnvelope, type Unsubscribe } from '@core/events';
import { logger } from '@shared/logger/index.js';
import { RealtimeGateway } from '@modules/realtime/realtime.gateway.js';
import {
  SOCKET_EVENT,
  room,
  socketEnvelope,
  type SocketEventName,
} from '@modules/realtime/events.js';
import { RideRepository } from '../repositories/ride.repository.js';
import { RideRequestRepository } from '../repositories/ride-request.repository.js';
import { RideDispatchRepository } from '../repositories/ride-dispatch.repository.js';
import { RIDE_EVENT_CATALOG } from '../events/catalog.js';
import { PAYMENT_EVENT_CATALOG } from '@modules/payments/events/catalog.js';
import type { GeoService } from '@modules/location';
import type { RideEtaService } from '@modules/location/services/ride-eta.service.js';
import type { DriverLocationRepository } from '@modules/drivers/repositories/driver-location.repository.js';
import {
  buildEtaUpdatedPayload,
  resolveActiveNavigationTarget,
} from '@modules/drivers/services/location/location-pipeline.util.js';
import {
  resolveAuthoritativeWaitingSummary,
  resolveRideWaitingPolicy,
  type RideInput,
  type RideRequestInput,
} from '../presenters/ride-client.presenter.js';

/// Ride-scoped domain events, and the client event each becomes. Every one of
/// these carries a `rideId`, so the bridge can resolve the participants from the
/// ride row rather than trusting anything in the payload.
///
/// `terminal` closes the ride room after the emit: once a ride is over, nobody
/// should still be admitted to its room streaming a position into it.
const RIDE_EVENTS: Record<string, { socketEvent: SocketEventName; terminal?: boolean }> = {
  [RIDE_EVENT_CATALOG.ACCEPTED]: { socketEvent: SOCKET_EVENT.DRIVER_ASSIGNED },
  [RIDE_EVENT_CATALOG.DRIVER_NEARBY]: { socketEvent: SOCKET_EVENT.DRIVER_NEARBY },
  [RIDE_EVENT_CATALOG.DRIVER_ARRIVING]: { socketEvent: SOCKET_EVENT.DRIVER_ARRIVING },
  [RIDE_EVENT_CATALOG.DRIVER_ARRIVED]: { socketEvent: SOCKET_EVENT.DRIVER_ARRIVED },
  [RIDE_EVENT_CATALOG.WAITING_PAID_STARTED]: { socketEvent: SOCKET_EVENT.WAITING_PAID_STARTED },
  [RIDE_EVENT_CATALOG.STARTED]: { socketEvent: SOCKET_EVENT.RIDE_STARTED },
  [RIDE_EVENT_CATALOG.DRIVER_AT_DROPOFF]: { socketEvent: SOCKET_EVENT.DRIVER_AT_DROPOFF },
  [RIDE_EVENT_CATALOG.DESTINATION_CHANGED]: { socketEvent: SOCKET_EVENT.DESTINATION_CHANGED },
  [RIDE_EVENT_CATALOG.COMPLETED]: { socketEvent: SOCKET_EVENT.RIDE_COMPLETED, terminal: true },
  [RIDE_EVENT_CATALOG.CANCELLED]: { socketEvent: SOCKET_EVENT.RIDE_CANCELLED, terminal: true },
  // Collection outcomes land here rather than being emitted from the payment
  // service, so a client message is impossible to send for a charge that
  // rolled back. Not terminal: the ride room stays open because a failed
  // collection can still be retried and settled.
  [PAYMENT_EVENT_CATALOG.RIDE_COLLECTED]: { socketEvent: SOCKET_EVENT.PAYMENT_SETTLED },
  [PAYMENT_EVENT_CATALOG.RIDE_COLLECTION_FAILED]: { socketEvent: SOCKET_EVENT.PAYMENT_FAILED },
};

/// Offer-scoped domain events. These carry a `driverId` and no ride yet, so they
/// go to that driver's own room and nowhere else — an offer is not public, not
/// even to the customer who caused it.
const OFFER_EVENTS: Record<string, SocketEventName> = {
  [RIDE_EVENT_CATALOG.DISPATCH_OFFERED]: SOCKET_EVENT.OFFER_RECEIVED,
  [RIDE_EVENT_CATALOG.DISPATCH_REJECTED]: SOCKET_EVENT.OFFER_REJECTED,
  [RIDE_EVENT_CATALOG.DISPATCH_EXPIRED]: SOCKET_EVENT.OFFER_EXPIRED,
  [RIDE_EVENT_CATALOG.DISPATCH_CANCELLED]: SOCKET_EVENT.OFFER_CANCELLED,
};

/// The outbox → socket bridge, and the only thing in the platform that turns a
/// domain fact into a client message.
///
/// Domain services never touch the gateway: they publish inside their
/// transaction, the relay delivers the committed row to the bus, and this
/// consumer decides who is allowed to hear about it. That ordering is what makes
/// a client message impossible to send for work that rolled back.
export class RideRealtimeConsumer {
  constructor(
    private readonly eventBus: EventBus,
    private readonly rideRepository: RideRepository,
    private readonly realtimeGateway: RealtimeGateway,
    private readonly rideRequestRepository?: RideRequestRepository,
    private readonly rideDispatchRepository?: RideDispatchRepository,
    private readonly geoService?: GeoService,
    private readonly driverLocationRepository?: DriverLocationRepository,
    private readonly rideEtaService?: RideEtaService,
  ) {}

  register(): Unsubscribe {
    const unsubscribes = [
      this.eventBus.on(RIDE_EVENT_CATALOG.REQUESTED, (e) => this.onRideRequested(e)),
      this.eventBus.on(RIDE_EVENT_CATALOG.REQUEST_BOOSTED, (e) => this.onRequestBoosted(e)),
      this.eventBus.on(RIDE_EVENT_CATALOG.REQUEST_EXPIRED, (e) => this.onRequestExpired(e)),
      ...Object.keys(OFFER_EVENTS).map((type) =>
        this.eventBus.on(type, (e) => this.onOfferEvent(type, e)),
      ),
      ...Object.keys(RIDE_EVENTS).map((type) =>
        this.eventBus.on(type, (e) => this.onRideEvent(type, e)),
      ),
    ];
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  }

  /// The customer's own confirmation that the search started. Goes to their user
  /// room: there is no ride yet, so there is no ride room to use.
  private onRideRequested(envelope: EventEnvelope): void {
    const customerId = envelope.data.customerId;
    if (typeof customerId !== 'string') return;
    this.realtimeGateway.emitToRoom(
      room.user(customerId),
      this.envelopeFor(envelope, SOCKET_EVENT.RIDE_REQUESTED, {
        requestId: envelope.data.requestId ?? null,
        vehicleTypeId: envelope.data.vehicleTypeId ?? null,
        quotedFare: envelope.data.quotedFare ?? null,
      }),
    );
  }

  private onRequestBoosted(envelope: EventEnvelope): void {
    const customerId = envelope.data.customerId;
    if (typeof customerId !== 'string') return;
    this.realtimeGateway.emitToRoom(
      room.user(customerId),
      this.envelopeFor(envelope, SOCKET_EVENT.REQUEST_BOOSTED, {
        requestId: envelope.data.requestId ?? null,
        boostAmount: envelope.data.boostAmount ?? 0,
        totalOffered: envelope.data.totalOffered ?? null,
        expiresAt: envelope.data.expiresAt ?? null,
      }),
    );
  }

  /// The end of that same search, and the counterpart to `onRideRequested`:
  /// same user room, same reason for it — a request that never matched has no
  /// ride room, because it has no ride.
  private onRequestExpired(envelope: EventEnvelope): void {
    const customerId = envelope.data.customerId;
    if (typeof customerId !== 'string') return;
    this.realtimeGateway.emitToRoom(
      room.user(customerId),
      this.envelopeFor(envelope, SOCKET_EVENT.REQUEST_EXPIRED, {
        requestId: envelope.data.requestId ?? null,
      }),
    );
  }

  private async onOfferEvent(type: string, envelope: EventEnvelope): Promise<void> {
    const socketEvent = OFFER_EVENTS[type];
    const driverId = envelope.data.driverId;
    if (socketEvent && typeof driverId === 'string') {
      this.realtimeGateway.emitToRoom(
        room.driver(driverId),
        this.envelopeFor(envelope, socketEvent, {
          dispatchId: envelope.data.dispatchId ?? null,
          requestId: envelope.data.requestId ?? null,
          expiresAt: envelope.data.expiresAt ?? null,
          ...(envelope.data.reason !== undefined ? { reason: envelope.data.reason } : {}),
        }),
      );
    }

    const requestId = envelope.data.requestId;
    if (
      typeof requestId === 'string' &&
      this.rideRequestRepository &&
      this.rideDispatchRepository
    ) {
      try {
        const req = await this.rideRequestRepository.findById(requestId);
        if (req?.customerId) {
          const stats = await this.rideDispatchRepository.countOfferStatsForRequest(requestId);
          this.realtimeGateway.emitToRoom(
            room.user(req.customerId),
            this.envelopeFor(envelope, SOCKET_EVENT.REQUEST_STATS, {
              requestId,
              driversNotified: stats.driversNotified,
              driversRejected: stats.driversRejected,
              offersSent: stats.offersSent,
              offersRejected: stats.offersRejected,
            }),
          );
        }
      } catch (err) {
        logger.warn({ err, requestId }, '[realtime] failed to emit request stats');
      }
    }
  }

  private async onRideEvent(type: string, envelope: EventEnvelope): Promise<void> {
    const mapping = RIDE_EVENTS[type];
    const rideId = envelope.data.rideId;
    if (!mapping || typeof rideId !== 'string') return;

    // The envelope carries neither an aggregate id nor a subject user (see
    // `EventPublisher.buildEnvelope`), so the participants are read from the
    // ride itself — which is the authoritative answer anyway, and cheap: a
    // handful of these exist per ride, unlike location frames.
    const ride = await this.rideRepository.findById(rideId);
    if (!ride) {
      logger.warn({ rideId, type }, '[realtime] ride event referenced a ride that is gone');
      return;
    }

    // One emit across three rooms: socket.io unions them, so a customer who is
    // in both their user room and the ride room receives the message once.
    // Addressing the user and driver rooms as well as the ride room is what
    // closes the join race — a customer learns their rideId *from*
    // `ride.driver.assigned`, so at that instant they are not in the ride room
    // yet, and every later event still reaches them if they never join.
    const rooms = [room.ride(rideId), room.user(ride.customerId), room.driver(ride.driverId)];
    let initialLocation: Record<string, unknown> | undefined;
    let initialEta: Record<string, unknown> | undefined;

    if (
      (type === RIDE_EVENT_CATALOG.ACCEPTED || type === RIDE_EVENT_CATALOG.DRIVER_ARRIVING) &&
      ride.driverId
    ) {
      try {
        const destVer =
          this.rideEtaService && typeof this.rideEtaService.resolveDestinationVersion === 'function'
            ? await this.rideEtaService.resolveDestinationVersion(rideId).catch(() => 1)
            : 1;
        const livePos = this.geoService
          ? await this.geoService.liveDriverPosition(ride.driverId).catch(() => null)
          : null;
        const dbLoc =
          !livePos && this.driverLocationRepository
            ? await this.driverLocationRepository.getLocation(ride.driverId).catch(() => null)
            : null;
        const lat = livePos ? livePos.latitude : dbLoc ? Number(dbLoc.latitude) : NaN;
        const lng = livePos ? livePos.longitude : dbLoc ? Number(dbLoc.longitude) : NaN;
        if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) {
          initialLocation = {
            rideId,
            driverId: ride.driverId,
            lat,
            lng,
            latitude: lat,
            longitude: lng,
            heading: livePos
              ? (livePos.heading ?? livePos.bearing ?? null)
              : dbLoc?.heading != null
                ? Number(dbLoc.heading)
                : null,
            legType: 'PICKUP',
            destinationVersion: destVer,
            recordedAt: (livePos?.updatedAt ?? dbLoc?.recordedAt ?? new Date()).toISOString(),
          };
        }
        const navTarget = resolveActiveNavigationTarget(ride as never);
        const eta = this.rideEtaService
          ? typeof this.rideEtaService.getEtaForLeg === 'function'
            ? await this.rideEtaService
                .getEtaForLeg({
                  rideId,
                  legType: 'PICKUP',
                  driverId: ride.driverId,
                  destinationVersion: destVer,
                  activeTarget: navTarget?.destination ?? null,
                })
                .catch(() => null)
            : this.rideEtaService.getEta(rideId)
          : null;
        if (
          eta &&
          (eta.legType ?? eta.destinationType) === 'PICKUP' &&
          (!eta.driverId || eta.driverId === ride.driverId)
        ) {
          initialEta = buildEtaUpdatedPayload(eta);
        }
      } catch {
        // Non-blocking enrichment on assignment events
      }
    }

    let destinationVersion: number | undefined;
    if (mapping.socketEvent === SOCKET_EVENT.DESTINATION_CHANGED) {
      if (
        typeof envelope.data.destinationVersion === 'number' &&
        Number.isInteger(envelope.data.destinationVersion) &&
        envelope.data.destinationVersion >= 1
      ) {
        destinationVersion = envelope.data.destinationVersion;
      } else if (
        this.rideEtaService &&
        typeof this.rideEtaService.resolveDestinationVersion === 'function'
      ) {
        destinationVersion = await this.rideEtaService
          .resolveDestinationVersion(rideId)
          .catch(() => undefined);
      }
    }

    const includeWaitingMeta =
      type === RIDE_EVENT_CATALOG.DRIVER_ARRIVED ||
      type === RIDE_EVENT_CATALOG.STARTED ||
      type === RIDE_EVENT_CATALOG.WAITING_PAID_STARTED;
    const waitingMeta = includeWaitingMeta
      ? (() => {
          const rideViewInput = ride as unknown as RideInput;
          const reqViewInput = (rideViewInput.request ?? null) as RideRequestInput | null;
          return {
            arrivedAt: rideViewInput.arrivedAt ?? envelope.data.arrivedAt ?? null,
            startedAt: rideViewInput.startedAt ?? null,
            waitTimeMin: rideViewInput.waitTimeMin ?? null,
            waitingPolicy: resolveRideWaitingPolicy(reqViewInput, rideViewInput),
            waiting: resolveAuthoritativeWaitingSummary(reqViewInput, rideViewInput),
          };
        })()
      : null;

    this.realtimeGateway.emitToRoom(
      rooms,
      this.envelopeFor(envelope, mapping.socketEvent, {
        rideId,
        status: ride.status,
        driverId: ride.driverId,
        customerId: ride.customerId,
        ...(waitingMeta ? waitingMeta : {}),
        ...(ride.paymentStatus !== undefined ? { paymentStatus: ride.paymentStatus } : {}),
        ...(envelope.data.method !== undefined
          ? { method: envelope.data.method }
          : ride.paymentMethod !== undefined
            ? { method: ride.paymentMethod }
            : {}),
        ...(destinationVersion !== undefined ? { destinationVersion } : {}),
        ...(initialLocation ? { driverLocation: initialLocation } : {}),
        ...(initialEta ? { eta: initialEta } : {}),
        ...(envelope.data.cancelledBy !== undefined
          ? { cancelledBy: envelope.data.cancelledBy }
          : {}),
        ...(envelope.data.totalFare !== undefined
          ? { totalFare: envelope.data.totalFare }
          : (ride as { fare?: { totalFare?: unknown } | null }).fare?.totalFare != null
            ? { totalFare: Number((ride as { fare?: { totalFare?: unknown } }).fare!.totalFare) }
            : {}),
        ...(envelope.data.amount !== undefined ? { amount: envelope.data.amount } : {}),
        ...(envelope.data.willRetry !== undefined ? { willRetry: envelope.data.willRetry } : {}),
        ...(envelope.data.attempt !== undefined ? { attempt: envelope.data.attempt } : {}),
        ...(envelope.data.reason !== undefined ? { reason: envelope.data.reason } : {}),
        ...(envelope.data.automatic !== undefined ? { automatic: envelope.data.automatic } : {}),
        ...(type === 'payment.ride.collected'
          ? { collectionState: 'PAID', settledAt: envelope.occurredAt }
          : {}),
      }),
    );

    if (mapping.terminal) {
      await this.realtimeGateway.closeRideRoom(rideId);
    }
  }

  /// Carries the outbox row's `eventId` straight through to the client. That is
  /// the de-duplication key: the same domain fact can reach a driver over the
  /// socket *and* as a push notification (`RideNotificationConsumer` listens to
  /// the same events), and this is how the app knows they are one thing.
  private envelopeFor(
    envelope: EventEnvelope,
    socketEvent: SocketEventName,
    data: Record<string, unknown>,
  ) {
    return socketEnvelope(envelope.eventId, socketEvent, data, new Date(envelope.occurredAt));
  }
}
