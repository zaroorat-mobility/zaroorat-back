import type { FastifyReply, FastifyRequest } from 'fastify';
import { assertRideParty, callerId } from '@core/auth';
import { GeoService } from '@modules/location';
import type {
  RideEtaService,
  RideEtaSnapshot,
} from '@modules/location/services/ride-eta.service.js';
import type { FileRepository } from '@modules/files/repositories/file.repository.js';
import type { FileStorageService } from '@modules/files/services/file-storage.service.js';
import type { DriverLocationRepository } from '@modules/drivers/repositories/driver-location.repository.js';
import type { PlatformConfigResolver } from '@modules/admin/system-settings/platform/services/platform-config-resolver.service.js';
import type { RedisService } from '@core/cache/RedisService.js';
import { RedisKeys } from '@core/cache/keys.js';
import { haversineMeters } from '@modules/location/utils/coordinate.util.js';
import { logger } from '@shared/logger/index.js';
import {
  evaluateNearbyProximityState,
  resolveActiveNavigationLegForRideStatus,
  resolveActiveNavigationTarget,
  resolveArrivalAndNearbyPolicy,
  resolveRideTravelMode,
  resolveTrackingLegForRideStatus,
} from '@modules/drivers/services/location/location-pipeline.util.js';
import {
  RideRepository,
  type CustomerHistoryStatusFilter,
} from '../repositories/ride.repository.js';
import { ReceiptService } from '../services/receipt/receipt.service.js';
import { RideNotFoundError } from '../errors/ride.errors.js';
import { RIDE_CANCEL_REASONS } from '../constants/ride.constants.js';
import { ridePartyIds } from '../types/ride-party.js';
import {
  readPickupVerificationMeta,
  toClientRideViewWithMedia,
  toCustomerRideView,
  type PickupVerificationRuntimeMeta,
  type RideViewAudience,
} from '../presenters/ride-client.presenter.js';

const LIVE_TRACKING_STATUSES = new Set([
  'ACCEPTED',
  'DRIVER_ARRIVING',
  'DRIVER_ARRIVED',
  'IN_PROGRESS',
  'DRIVER_AT_DROPOFF',
]);

export class RideQueryController {
  constructor(
    private readonly rideRepo: RideRepository,
    private readonly receiptService: ReceiptService,
    private readonly geoService: GeoService,
    private readonly rideEtaService?: RideEtaService,
    private readonly fileRepository?: FileRepository,
    private readonly fileStorageService?: FileStorageService,
    private readonly driverLocationRepository?: DriverLocationRepository,
    private readonly platformConfigResolver?: PlatformConfigResolver,
    private readonly redisService?: RedisService,
  ) {}

  async getConfig(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const policy = await resolveArrivalAndNearbyPolicy(this.platformConfigResolver);
    reply.send({ data: policy });
  }

  private async evaluateSnapshotNearby(
    ride: {
      id: string;
      status: string;
      request?: { pickupLat?: unknown; pickupLng?: unknown } | null;
    },
    resolvedPosition: { latitude: number; longitude: number } | null,
  ): Promise<{
    isDriverNearby: boolean;
    driverNearbyMeters: number;
  }> {
    const policy = await resolveArrivalAndNearbyPolicy(this.platformConfigResolver);
    if (
      !resolvedPosition ||
      (ride.status !== 'ACCEPTED' && ride.status !== 'DRIVER_ARRIVING') ||
      ride.request?.pickupLat == null ||
      ride.request?.pickupLng == null
    ) {
      return { isDriverNearby: false, driverNearbyMeters: policy.driverNearbyMeters };
    }
    const pLat = Number(ride.request.pickupLat);
    const pLng = Number(ride.request.pickupLng);
    const d =
      Number.isFinite(pLat) && Number.isFinite(pLng)
        ? haversineMeters(resolvedPosition.latitude, resolvedPosition.longitude, pLat, pLng)
        : null;
    const client = this.redisService?.provider?.client;
    const activeKey = RedisKeys.driverNearbyActive(ride.id);
    const wasNearby = client ? (await client.get(activeKey).catch(() => null)) === '1' : false;
    const { isNearby } = evaluateNearbyProximityState({
      wasNearby,
      distanceMeters: d,
      entryRadiusMeters: policy.driverNearbyMeters,
      rideStatus: ride.status,
    });
    if (client) {
      if (isNearby && !wasNearby) {
        await client.set(activeKey, '1', 'EX', 60 * 60 * 6).catch(() => undefined);
      } else if (!isNearby && wasNearby) {
        await client.del(activeKey).catch(() => undefined);
      }
    }
    return { isDriverNearby: isNearby, driverNearbyMeters: policy.driverNearbyMeters };
  }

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
    eta?: RideEtaSnapshot | null,
    audience: RideViewAudience = 'driver',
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

  private audienceFor(
    req: FastifyRequest,
    ride: { customerId?: string | null } | null,
  ): RideViewAudience {
    if (ride?.customerId && callerId(req) === ride.customerId) {
      return 'customer';
    }
    return 'driver';
  }

  private async resolveLegEtaForRide(
    ride: {
      id: string;
      driverId?: string | null;
      status: string;
      stops?: ReadonlyArray<{
        sequence?: number | null;
        arrivedAt?: Date | string | null;
        departedAt?: Date | string | null;
      }> | null;
      request?: {
        pickupLat?: unknown;
        pickupLng?: unknown;
        dropLat?: unknown;
        dropLng?: unknown;
        stops?: ReadonlyArray<{ sequence?: number | null; lat?: unknown; lng?: unknown }> | null;
      } | null;
    } | null,
    destinationVersionOverride?: number,
  ): Promise<RideEtaSnapshot | null> {
    if (!ride || !this.rideEtaService) return null;
    const activeNavLeg = resolveActiveNavigationLegForRideStatus(ride.status);
    if (!activeNavLeg) return null;
    const navTarget = resolveActiveNavigationTarget(ride);
    const destinationVersion =
      destinationVersionOverride ??
      (typeof this.rideEtaService.resolveDestinationVersion === 'function'
        ? await this.rideEtaService.resolveDestinationVersion(ride.id).catch(() => 1)
        : 1);

    if (typeof this.rideEtaService.getEtaForLeg === 'function') {
      return this.rideEtaService
        .getEtaForLeg({
          rideId: ride.id,
          legType: activeNavLeg,
          driverId: ride.driverId ?? null,
          destinationVersion,
          activeTarget: navTarget?.destination ?? null,
          ...(navTarget ? { waypoints: navTarget.waypoints } : {}),
        })
        .catch(() => null);
    }

    if (!navTarget) return null;
    const legacyEta = this.rideEtaService.getEta(ride.id);
    if (!legacyEta) return null;
    if (legacyEta.rideId && legacyEta.rideId !== ride.id) return null;
    if ((legacyEta.legType ?? legacyEta.destinationType) !== activeNavLeg) return null;
    if (ride.driverId && legacyEta.driverId && legacyEta.driverId !== ride.driverId) return null;
    if ((legacyEta.destinationVersion ?? 1) !== destinationVersion) return null;
    if (legacyEta.activeTarget) {
      const targetDist = haversineMeters(
        legacyEta.activeTarget.latitude,
        legacyEta.activeTarget.longitude,
        navTarget.destination.latitude,
        navTarget.destination.longitude,
      );
      if (targetDist > 80) return null;
    }
    return legacyEta;
  }

  private async resolveDriverLocationPayload(ride: {
    id: string;
    driverId: string;
    status: string;
    stops?: ReadonlyArray<{
      sequence?: number | null;
      arrivedAt?: Date | string | null;
      departedAt?: Date | string | null;
    }> | null;
    request?: {
      pickupLat?: unknown;
      pickupLng?: unknown;
      dropLat?: unknown;
      dropLng?: unknown;
      stops?: ReadonlyArray<{ sequence?: number | null; lat?: unknown; lng?: unknown }> | null;
    } | null;
  }): Promise<Record<string, unknown> | null> {
    if (!LIVE_TRACKING_STATUSES.has(ride.status) || !ride.driverId) {
      return null;
    }

    const livePosition = await this.geoService.liveDriverPosition(ride.driverId);
    const historyPosition =
      !livePosition && typeof this.rideRepo.findLatestLocationPoint === 'function'
        ? await this.rideRepo.findLatestLocationPoint(ride.id, ride.driverId)
        : null;
    const driverLastRow =
      !livePosition && !historyPosition && this.driverLocationRepository
        ? await this.driverLocationRepository.getLocation(ride.driverId).catch(() => null)
        : null;
    const driverLastPosition =
      driverLastRow &&
      Number.isFinite(Number(driverLastRow.latitude)) &&
      Number.isFinite(Number(driverLastRow.longitude)) &&
      !(Number(driverLastRow.latitude) === 0 && Number(driverLastRow.longitude) === 0)
        ? {
            latitude: Number(driverLastRow.latitude),
            longitude: Number(driverLastRow.longitude),
            heading: driverLastRow.heading != null ? Number(driverLastRow.heading) : null,
            speedKmh: driverLastRow.speedKmh != null ? Number(driverLastRow.speedKmh) : null,
            accuracyMeters:
              driverLastRow.accuracyMeters != null ? Number(driverLastRow.accuracyMeters) : null,
            fixId: null,
            sequence: null,
            recordedAt: driverLastRow.recordedAt,
          }
        : null;

    const resolvedPosition = livePosition ?? historyPosition ?? driverLastPosition;
    if (!resolvedPosition) {
      return null;
    }

    const isFallback = !livePosition;
    const source: 'live' | 'history' | 'driver_last' = livePosition
      ? 'live'
      : historyPosition
        ? 'history'
        : 'driver_last';
    const heading = livePosition
      ? (livePosition.heading ?? livePosition.bearing ?? null)
      : (historyPosition?.heading ?? driverLastPosition?.heading ?? null);
    const bearing = livePosition
      ? (livePosition.bearing ?? livePosition.heading ?? null)
      : (historyPosition?.heading ?? driverLastPosition?.heading ?? null);
    const recordedAt = livePosition
      ? (livePosition.updatedAt ?? null)
      : ((historyPosition?.recordedAt ?? driverLastPosition?.recordedAt)?.toISOString() ?? null);

    const legType: 'PICKUP' | 'DROP' =
      resolveTrackingLegForRideStatus(ride.status) ??
      (ride.status === 'IN_PROGRESS' || ride.status === 'DRIVER_AT_DROPOFF' ? 'DROP' : 'PICKUP');
    const destinationVersion =
      this.rideEtaService && typeof this.rideEtaService.resolveDestinationVersion === 'function'
        ? await this.rideEtaService.resolveDestinationVersion(ride.id)
        : 1;
    const activeNavTarget = resolveActiveNavigationTarget(ride);
    let eta: RideEtaSnapshot | null = await this.resolveLegEtaForRide(ride, destinationVersion);
    if (
      !eta &&
      activeNavTarget &&
      this.rideEtaService &&
      typeof this.rideEtaService.refreshEta === 'function'
    ) {
      const travelMode = resolveRideTravelMode(ride);
      eta = await this.rideEtaService
        .refreshEta({
          rideId: ride.id,
          driverId: ride.driverId,
          driverPosition: {
            latitude: resolvedPosition.latitude,
            longitude: resolvedPosition.longitude,
          },
          destination: activeNavTarget.destination,
          ...(activeNavTarget.waypoints.length > 0 ? { waypoints: activeNavTarget.waypoints } : {}),
          destinationType: activeNavTarget.legType,
          destinationVersion,
          travelMode,
        })
        .catch(() => eta);
    }

    const nearby = await this.evaluateSnapshotNearby(ride, resolvedPosition);
    return {
      rideId: ride.id,
      driverId: ride.driverId,
      lat: resolvedPosition.latitude,
      lng: resolvedPosition.longitude,
      latitude: resolvedPosition.latitude,
      longitude: resolvedPosition.longitude,
      heading,
      bearing,
      speedKmh: resolvedPosition.speedKmh ?? null,
      accuracyMeters: resolvedPosition.accuracyMeters ?? null,
      fixId: resolvedPosition.fixId ?? null,
      trackingSessionId: livePosition?.trackingSessionId ?? null,
      sequence: resolvedPosition.sequence ?? null,
      legType,
      destinationVersion,
      recordedAt,
      stale: isFallback,
      source,
      isDriverNearby: nearby.isDriverNearby,
      driverNearbyMeters: nearby.driverNearbyMeters,
      ...(eta &&
      (!eta.rideId || eta.rideId === ride.id) &&
      (!legType || (eta.legType ?? eta.destinationType) === legType)
        ? {
            eta: {
              rideId: ride.id,
              destinationType: eta.destinationType,
              legType: eta.legType ?? eta.destinationType,
              navigationPhase:
                (eta.legType ?? eta.destinationType) === 'PICKUP' ? 'TO_PICKUP' : 'TO_DROP',
              routeVersion: eta.routeVersion ?? 1,
              destinationVersion: eta.destinationVersion ?? destinationVersion,
              ...(eta.origin ? { origin: eta.origin } : {}),
              ...(eta.activeTarget ? { activeTarget: eta.activeTarget } : {}),
              remainingDistanceMeters: eta.remainingDistanceMeters,
              remainingDurationSeconds: eta.remainingDurationSeconds,
              ...(eta.encodedPolyline ? { encodedPolyline: eta.encodedPolyline } : {}),
              ...(eta.routePath && eta.routePath.length >= 2 ? { routePath: eta.routePath } : {}),
              ...(eta.source ? { source: eta.source } : {}),
              providerName: eta.providerName,
              stale: eta.stale,
              computedAt: eta.computedAt,
            },
          }
        : {}),
    };
  }

  /// The caller's live ride, whichever side of it they are on.
  ///
  /// This used to branch on `callerHasRole(req, 'driver')` and look the caller
  /// up only as a driver if so. Every verified driver keeps that role while
  /// off duty, so a driver taking a ride as a passenger was searched for as a
  /// driver, found nothing, and was told they had no active ride while sitting
  /// in one. One query over both sides needs no such guess.
  async getActive(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const activeRide = await this.rideRepo.findActiveForUser(callerId(req));
    const lastKnownDriverLocation = activeRide
      ? await this.resolveDriverLocationPayload(activeRide)
      : null;
    const destinationVersion = activeRide
      ? await this.resolveDestinationVersionForRide(activeRide.id)
      : null;
    const [eta, pickupVerificationMeta] = await Promise.all([
      activeRide
        ? this.resolveLegEtaForRide(activeRide, destinationVersion ?? undefined)
        : Promise.resolve(null),
      activeRide
        ? readPickupVerificationMeta(this.redisService, activeRide.id)
        : Promise.resolve(null),
    ]);
    const [presented, fallbackPolicy] = await Promise.all([
      this.presentRide(
        activeRide,
        eta,
        this.audienceFor(req, activeRide),
        pickupVerificationMeta,
        destinationVersion,
      ),
      activeRide && !lastKnownDriverLocation
        ? this.evaluateSnapshotNearby(activeRide, null)
        : Promise.resolve(null),
    ]);
    if (process.env.RIDE_ROUTE_DIAGNOSTICS === '1' && presented) {
      const ar = (presented as { activeRoute?: Record<string, unknown> | null }).activeRoute;
      const routePath = Array.isArray(ar?.routePath) ? ar.routePath : [];
      logger.info(
        {
          endpoint: 'GET /rides/active',
          rideId: presented.id,
          status: presented.status,
          navigationPhase: presented.navigationPhase,
          legType: ar?.legType ?? null,
          routeVersion: ar?.routeVersion ?? null,
          destinationVersion: ar?.destinationVersion ?? null,
          polylinePointCount: routePath.length,
          polylineStart: routePath[0] ?? null,
          polylineEnd: routePath[routePath.length - 1] ?? null,
          activeTarget: ar?.activeTarget ?? null,
          etaSource: (presented.eta as { source?: string } | null)?.source ?? null,
        },
        '[route-diag] backend ride snapshot',
      );
    }
    return reply.send({
      data: presented
        ? {
            ...presented,
            ...(lastKnownDriverLocation
              ? {
                  lastKnownDriverLocation,
                  isDriverNearby: Boolean(lastKnownDriverLocation.isDriverNearby),
                  driverNearbyMeters: lastKnownDriverLocation.driverNearbyMeters,
                }
              : fallbackPolicy
                ? {
                    isDriverNearby: fallbackPolicy.isDriverNearby,
                    driverNearbyMeters: fallbackPolicy.driverNearbyMeters,
                  }
                : {}),
          }
        : presented,
    });
  }

  /// Static list of cancel reasons. Filtered by optional `?actor=DRIVER|CUSTOMER`.
  async listCancelReasons(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { actor } = (req.query ?? {}) as { actor?: string };
    const normalized = actor?.toUpperCase();
    const reasons = RIDE_CANCEL_REASONS.filter((r) => {
      if (!normalized) return true;
      return r.actor === 'BOTH' || r.actor === normalized;
    }).map(({ code, label }) => ({ code, label }));
    reply.send({ data: reasons });
  }

  async getById(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = req.params as {
      id: string;
    };
    const ride = await this.rideRepo.findById(id);
    if (!ride) throw new RideNotFoundError(id);
    assertRideParty(req, ridePartyIds(ride));
    const lastKnownDriverLocation = await this.resolveDriverLocationPayload(ride);
    const destinationVersion = await this.resolveDestinationVersionForRide(ride.id);
    const [eta, pickupVerificationMeta] = await Promise.all([
      this.resolveLegEtaForRide(ride, destinationVersion ?? undefined),
      readPickupVerificationMeta(this.redisService, ride.id),
    ]);
    const [presented, fallbackPolicy] = await Promise.all([
      this.presentRide(
        ride,
        eta,
        this.audienceFor(req, ride),
        pickupVerificationMeta,
        destinationVersion,
      ),
      !lastKnownDriverLocation ? this.evaluateSnapshotNearby(ride, null) : Promise.resolve(null),
    ]);
    reply.send({
      data: presented
        ? {
            ...presented,
            ...(lastKnownDriverLocation
              ? {
                  lastKnownDriverLocation,
                  isDriverNearby: Boolean(lastKnownDriverLocation.isDriverNearby),
                  driverNearbyMeters: lastKnownDriverLocation.driverNearbyMeters,
                }
              : fallbackPolicy
                ? {
                    isDriverNearby: fallbackPolicy.isDriverNearby,
                    driverNearbyMeters: fallbackPolicy.driverNearbyMeters,
                  }
                : {}),
          }
        : presented,
    });
  }

  async getReceipt(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = req.params as {
      id: string;
    };
    const ride = await this.rideRepo.findById(id);
    if (!ride) throw new RideNotFoundError(id);
    assertRideParty(req, ridePartyIds(ride));
    const receipt = await this.receiptService.generateReceipt(id);
    reply.send({ data: receipt });
  }

  /// The only sanctioned way for a customer to see a driver's live position:
  /// scoped to their own active ride with that exact driver, not the
  /// driver-owned `GET /drivers/:id/location` endpoint, which correctly
  /// refuses every non-driver, non-staff caller and has no ride-scoped
  /// exception of its own.
  async getDriverLocation(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = req.params as { id: string };
    const ride = await this.rideRepo.findById(id);
    if (!ride) throw new RideNotFoundError(id);
    assertRideParty(req, ridePartyIds(ride));
    const payload = await this.resolveDriverLocationPayload(ride);
    reply.send({ data: payload });
  }

  async listHistory(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const customerId = callerId(req);
    const query = (req.query ?? {}) as {
      limit?: string | number;
      offset?: string | number;
      status?: string;
      includeSummary?: string;
    };

    const parsedLimit = Number(query.limit);
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(50, Math.floor(parsedLimit)))
      : 20;
    const parsedOffset = Number(query.offset);
    const offset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0;
    const rawStatus = String(query.status ?? 'all').toLowerCase();
    const status: CustomerHistoryStatusFilter =
      rawStatus === 'upcoming' || rawStatus === 'completed' || rawStatus === 'cancelled'
        ? rawStatus
        : 'all';
    const wantsSummary = query.includeSummary !== 'false' && offset === 0;

    let rides: Awaited<ReturnType<RideRepository['listCustomerRides']>>;
    let pagination: {
      limit: number;
      offset: number;
      hasMore: boolean;
      nextOffset: number | null;
    };

    if (typeof this.rideRepo.listCustomerRidesPaginated === 'function') {
      const page = await this.rideRepo.listCustomerRidesPaginated(customerId, {
        limit,
        offset,
        status,
      });
      rides = page.rides;
      pagination = {
        limit: page.limit,
        offset: page.offset,
        hasMore: page.hasMore,
        nextOffset: page.nextOffset,
      };
    } else {
      rides = await this.rideRepo.listCustomerRides(customerId, limit);
      pagination = {
        limit,
        offset: 0,
        hasMore: false,
        nextOffset: null,
      };
    }

    const summary =
      wantsSummary && typeof this.rideRepo.getCustomerHistorySummary === 'function'
        ? await this.rideRepo.getCustomerHistorySummary(customerId)
        : undefined;

    const data = rides
      .map((r) => toCustomerRideView(r as Parameters<typeof toCustomerRideView>[0]))
      .filter((view): view is Record<string, unknown> => view !== null);

    reply.send({
      data,
      pagination,
      ...(summary ? { summary } : {}),
    });
  }
}
