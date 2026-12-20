import { randomUUID } from 'node:crypto';
import { DatabaseService } from '@core/database';
import { Prisma, type OutstationTripMode, type RideServiceType } from '../../../generated/prisma';
import type { TransactionClient } from '@core/database/TransactionManager';
import { Decimal, type Ride, type RideStatus } from '../types';
import type { NewRidePaymentMethod } from '../constants/ride.constants.js';
import {
  CLIENT_RIDE_INCLUDE,
  CUSTOMER_HISTORY_RIDE_INCLUDE,
} from '../presenters/ride-client.presenter.js';
const TERMINAL_CANCELLED_STATUSES: RideStatus[] = [
  'CANCELLED_BY_CUSTOMER',
  'CANCELLED_BY_DRIVER',
  'CANCELLED_BY_SYSTEM',
  'NO_DRIVERS_FOUND',
];

const ACTIVE_RIDE_STATUSES: RideStatus[] = [
  'REQUESTED',
  'SEARCHING',
  'ACCEPTED',
  'DRIVER_ARRIVING',
  'DRIVER_ARRIVED',
  'IN_PROGRESS',
  'DRIVER_AT_DROPOFF',
];

export type CustomerHistoryStatusFilter = 'all' | 'upcoming' | 'completed' | 'cancelled';

export interface ListCustomerRidesOptions {
  limit?: number;
  offset?: number;
  status?: CustomerHistoryStatusFilter;
}

export interface CustomerHistoryPage {
  rides: Ride[];
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export interface CustomerHistorySummary {
  totalTrips: number;
  completedCount: number;
  cancelledCount: number;
  activeCount: number;
  totalSpent: number;
  totalDistanceKm: number;
}

export interface CreateRideInput {
  requestId: string;
  customerId: string;
  driverId: string;
  vehicleId: string;
  vehicleTypeId: string;
  /// D1. Narrower than the `PaymentMethod` database enum on purpose: a ride
  /// ROW may still be WALLET (historical rides are read and processed
  /// normally), but a NEW one can only be created with a permitted method, so
  /// the compiler refuses a wallet ride here as well as the runtime guard in
  /// `LifecycleService.acceptRideRequest`.
  paymentMethod: NewRidePaymentMethod;
  pickupLat: Decimal;
  pickupLng: Decimal;
  pickupAddress?: string | null;
  dropLat?: Decimal | null;
  dropLng?: Decimal | null;
  dropAddress?: string | null;
  isScheduled?: boolean;
  serviceType?: RideServiceType;
  rentalPackageId?: string | null;
  outstationRatePlanId?: string | null;
  tripMode?: OutstationTripMode | null;
  returnAt?: Date | null;
  mapProvider?: string | null;
  mapConfigVersion?: number | null;
  /// 004-driver-subscription-wallet. Pinned at acceptance — spec.md FR-031.
  driverPaymentModel?: 'SUBSCRIPTION' | 'COMMISSION' | null;
  /// Phase 4 (M-02): Grandfathered active subscription locked at accept time (Path A).
  driverSubscriptionId?: string | null;
  /// COMMISSION-model rides only, determined once at acceptance (spec.md
  /// FR-013b). Null for SUBSCRIPTION-model rides.
  commissionAmount?: Decimal | null;
  /// Phase 4 (M-02): Write-once immutable financial snapshots captured at accept time.
  commissionSnapshot?: unknown | null;
  passengerGstSnapshot?: unknown | null;
  gstRecoverySnapshot?: unknown | null;
  passengerName?: string | null;
  passengerPhone?: string | null;
  pickupNotes?: string | null;
}
export interface LatestRideLocationPoint {
  rideId: string;
  driverId: string;
  latitude: number;
  longitude: number;
  heading: number | null;
  speedKmh: number | null;
  accuracyMeters: number | null;
  fixId: string;
  sequence: number | null;
  recordedAt: Date;
}

export class RideRepository {
  constructor(private readonly db: DatabaseService) {}
  async lockForUpdate(id: string, tx: TransactionClient): Promise<Ride | null> {
    const locked = await tx.$queryRaw<
      {
        id: string;
      }[]
    >`
      SELECT "id" FROM "rides" WHERE "id" = ${id}::uuid FOR UPDATE
    `;
    if (locked.length === 0) return null;
    return tx.ride.findUnique({ where: { id } });
  }
  async create(input: CreateRideInput, tx?: TransactionClient): Promise<Ride> {
    const client = tx ?? this.db.client;
    const rideCode = `RIDE_${Date.now().toString(36).toUpperCase()}_${randomUUID().substring(0, 4).toUpperCase()}`;
    const id = randomUUID();
    const hasDrop = input.dropLat != null && input.dropLng != null;
    await client.$executeRaw`
      INSERT INTO "rides" (
        "id", "ride_code", "request_id", "customer_id", "driver_id",
        "vehicle_id", "vehicle_type_id", "status", "payment_method",
        "payment_status", "pickup_location", "pickup_address",
        "drop_location", "drop_address", "accepted_at",
        "wait_time_min", "is_scheduled", "service_type", "rental_package_id",
        "outstation_rate_plan_id", "trip_mode", "return_at",
        "map_provider", "map_config_version",
        "driver_payment_model", "driver_subscription_id", "commission_amount",
        "commission_snapshot", "passenger_gst_snapshot", "gst_recovery_snapshot",
        "passenger_name", "passenger_phone", "pickup_notes",
        "created_at", "updated_at"
      ) VALUES (
        ${id}::uuid, ${rideCode}, ${input.requestId}::uuid, ${input.customerId}::uuid,
        ${input.driverId}::uuid, ${input.vehicleId}::uuid, ${input.vehicleTypeId}::uuid,
        'ACCEPTED'::"RideStatus", ${input.paymentMethod}::"PaymentMethod",
        'PENDING'::"PaymentStatus",
        ST_SetSRID(ST_MakePoint(${input.pickupLng.toNumber()}, ${input.pickupLat.toNumber()}), 4326)::geography,
        ${input.pickupAddress ?? null},
        ${
          hasDrop
            ? Prisma.sql`ST_SetSRID(ST_MakePoint(${input.dropLng!.toNumber()}, ${input.dropLat!.toNumber()}), 4326)::geography`
            : Prisma.sql`NULL`
        },
        ${input.dropAddress ?? null}, now(),
        0, ${input.isScheduled ?? false},
        ${input.serviceType ?? 'INSTANT'}::"RideServiceType",
        ${input.rentalPackageId ? Prisma.sql`${input.rentalPackageId}::uuid` : Prisma.sql`NULL`},
        ${input.outstationRatePlanId ? Prisma.sql`${input.outstationRatePlanId}::uuid` : Prisma.sql`NULL`},
        ${input.tripMode ? Prisma.sql`${input.tripMode}::"OutstationTripMode"` : Prisma.sql`NULL`},
        ${input.returnAt ?? null},
        ${input.mapProvider ?? null}, ${input.mapConfigVersion ?? null},
        ${input.driverPaymentModel ?? null},
        ${input.driverSubscriptionId ? Prisma.sql`${input.driverSubscriptionId}::uuid` : Prisma.sql`NULL`},
        ${input.commissionAmount ?? null},
        ${input.commissionSnapshot != null ? Prisma.sql`${JSON.stringify(input.commissionSnapshot)}::jsonb` : Prisma.sql`NULL`},
        ${input.passengerGstSnapshot != null ? Prisma.sql`${JSON.stringify(input.passengerGstSnapshot)}::jsonb` : Prisma.sql`NULL`},
        ${input.gstRecoverySnapshot != null ? Prisma.sql`${JSON.stringify(input.gstRecoverySnapshot)}::jsonb` : Prisma.sql`NULL`},
        ${input.passengerName ?? null}, ${input.passengerPhone ?? null}, ${input.pickupNotes ?? null},
        now(), now()
      )
    `;
    return client.ride.findUniqueOrThrow({ where: { id } });
  }

  /// Copies intermediate stops from the request onto the ride. PostGIS
  /// `location` is written via raw SQL the same way request stops are.
  async markStopVisited(
    rideId: string,
    sequence: number,
    visitedAt = new Date(),
    tx?: TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.db.client;
    const res = await client.rideStop.updateMany({
      where: {
        rideId,
        sequence,
      },
      data: {
        arrivedAt: visitedAt,
        departedAt: visitedAt,
      },
    });
    return res.count > 0;
  }

  async createIntermediateStops(
    rideId: string,
    stops: readonly { lat: number; lng: number; address?: string | null; sequence?: number }[],
    tx?: TransactionClient,
  ): Promise<void> {
    if (stops.length === 0) return;
    const client = tx ?? this.db.client;
    for (const [index, stop] of stops.entries()) {
      const sequence = stop.sequence ?? index + 1;
      await client.$executeRaw`
        INSERT INTO "ride_stops" (
          "id", "ride_id", "sequence", "stop_type", "location", "address"
        ) VALUES (
          ${randomUUID()}::uuid, ${rideId}::uuid, ${sequence},
          'INTERMEDIATE',
          ST_SetSRID(ST_MakePoint(${stop.lng}, ${stop.lat}), 4326)::geography,
          ${stop.address ?? null}
        )
        ON CONFLICT ("ride_id", "sequence") DO NOTHING
      `;
    }
  }

  async findById(id: string, tx?: TransactionClient): Promise<Ride | null> {
    const client = tx ?? this.db.client;
    return client.ride.findUnique({
      where: { id },
      include: CLIENT_RIDE_INCLUDE,
    }) as Promise<Ride | null>;
  }

  async findDriverArrivedWaitingRides(limit = 200, tx?: TransactionClient): Promise<Ride[]> {
    const client = tx ?? this.db.client;
    return client.ride.findMany({
      where: {
        status: 'DRIVER_ARRIVED',
        arrivedAt: { not: null },
      },
      orderBy: { arrivedAt: 'asc' },
      take: limit,
      include: CLIENT_RIDE_INCLUDE,
    }) as unknown as Promise<Ride[]>;
  }

  /// Durable fallback when live Redis driver location has expired (e.g. driver stationary at pickup).
  async findLatestLocationPoint(
    rideId: string,
    driverId?: string | null,
    tx?: TransactionClient,
  ): Promise<LatestRideLocationPoint | null> {
    const client = tx ?? this.db.client;
    const row = await client.rideLocationPoint.findFirst({
      where: {
        rideId,
        ...(driverId ? { driverId } : {}),
      },
      orderBy: { recordedAt: 'desc' },
      select: {
        rideId: true,
        driverId: true,
        latitude: true,
        longitude: true,
        heading: true,
        speedKmh: true,
        accuracyMeters: true,
        fixId: true,
        sequence: true,
        recordedAt: true,
      },
    });
    if (!row) return null;
    const latitude = Number(row.latitude);
    const longitude = Number(row.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    return {
      rideId: row.rideId,
      driverId: row.driverId,
      latitude,
      longitude,
      heading: row.heading != null ? Number(row.heading) : null,
      speedKmh: row.speedKmh != null ? Number(row.speedKmh) : null,
      accuracyMeters: row.accuracyMeters != null ? Number(row.accuracyMeters) : null,
      fixId: row.fixId,
      sequence: row.sequence ?? null,
      recordedAt: row.recordedAt,
    };
  }
  async findActiveByCustomer(customerId: string, tx?: TransactionClient): Promise<Ride | null> {
    const client = tx ?? this.db.client;
    return client.ride.findFirst({
      where: {
        customerId,
        status: {
          in: ['ACCEPTED', 'DRIVER_ARRIVING', 'DRIVER_ARRIVED', 'IN_PROGRESS', 'DRIVER_AT_DROPOFF'],
        },
      },
    });
  }
  async findActiveByDriver(driverId: string, tx?: TransactionClient) {
    const client = tx ?? this.db.client;
    return client.ride.findFirst({
      where: {
        driverId,
        status: {
          in: ['ACCEPTED', 'DRIVER_ARRIVING', 'DRIVER_ARRIVED', 'IN_PROGRESS', 'DRIVER_AT_DROPOFF'],
        },
      },
      include: {
        vehicleType: {
          select: {
            code: true,
            category: true,
          },
        },
        stops: {
          select: {
            sequence: true,
            stopType: true,
            arrivedAt: true,
            departedAt: true,
          },
          orderBy: { sequence: 'asc' },
        },
        request: {
          select: {
            pickupLat: true,
            pickupLng: true,
            dropLat: true,
            dropLng: true,
            stops: {
              select: {
                sequence: true,
                lat: true,
                lng: true,
                address: true,
              },
              orderBy: { sequence: 'asc' },
            },
          },
        },
      },
    });
  }
  /// The one live ride a user is party to, on either side.
  ///
  /// Replaces `findActiveByDriverUserId`, which only ever had one caller and
  /// only ever asked half the question: `GET /rides/active` picked which of the
  /// two lookups to run from the caller's roles, and every verified driver
  /// keeps the `driver` role while riding as a passenger. Asking the ride
  /// instead removes the guess, and costs one query rather than two.
  async findActiveForUser(userId: string, tx?: TransactionClient): Promise<Ride | null> {
    const client = tx ?? this.db.client;
    return client.ride.findFirst({
      where: {
        OR: [{ customerId: userId }, { driver: { userId } }],
        status: {
          in: ['ACCEPTED', 'DRIVER_ARRIVING', 'DRIVER_ARRIVED', 'IN_PROGRESS', 'DRIVER_AT_DROPOFF'],
        },
      },
      // A user should never have two, but if they somehow do, the one they most
      // recently became part of is the one they are asking about.
      orderBy: { createdAt: 'desc' },
      include: CLIENT_RIDE_INCLUDE,
    }) as Promise<Ride | null>;
  }
  async updateStatus(
    id: string,
    status: RideStatus,
    extraData?: {
      arrivedAt?: Date;
      dropoffArrivedAt?: Date;
      startedAt?: Date;
      completedAt?: Date;
      cancelledAt?: Date;
      actualDistanceKm?: Decimal;
      actualDurationMin?: number;
      paymentStatus?: 'PENDING' | 'AUTHORIZED' | 'PAID' | 'FAILED' | 'REFUNDED';
      earlyEndReasonCode?:
        | 'RIDER_REQUESTED_END'
        | 'DESTINATION_CHANGED'
        | 'RIDER_STOP_HERE'
        | 'SAFETY_CONCERN'
        | 'VEHICLE_BREAKDOWN'
        | 'ACCIDENT'
        | 'MEDICAL_EMERGENCY'
        | 'ROAD_BLOCKED'
        | 'RIDER_BEHAVIOUR'
        | 'UNABLE_TO_CONTINUE'
        | 'OTHER'
        | null;
      earlyEndReasonText?: string | null;
    },
    tx?: TransactionClient,
  ): Promise<Ride> {
    const client = tx ?? this.db.client;
    const data = { status, ...extraData };
    return client.ride.update({
      where: { id },
      data,
    });
  }
  async updateStatusIf(
    id: string,
    expectedStatus: RideStatus,
    status: RideStatus,
    extraData: {
      arrivedAt?: Date;
      dropoffArrivedAt?: Date;
      startedAt?: Date;
      waitTimeMin?: number;
      completedAt?: Date;
      cancelledAt?: Date;
      actualDistanceKm?: Decimal;
      actualDurationMin?: number;
      paymentStatus?: 'PENDING' | 'AUTHORIZED' | 'PAID' | 'FAILED' | 'REFUNDED';
      earlyEndReasonCode?:
        | 'RIDER_REQUESTED_END'
        | 'DESTINATION_CHANGED'
        | 'RIDER_STOP_HERE'
        | 'SAFETY_CONCERN'
        | 'VEHICLE_BREAKDOWN'
        | 'ACCIDENT'
        | 'MEDICAL_EMERGENCY'
        | 'ROAD_BLOCKED'
        | 'RIDER_BEHAVIOUR'
        | 'UNABLE_TO_CONTINUE'
        | 'OTHER'
        | null;
      earlyEndReasonText?: string | null;
    } = {},
    tx?: TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.db.client;
    const { count } = await client.ride.updateMany({
      where: { id, status: expectedStatus },
      data: { status, ...extraData },
    });
    return count === 1;
  }
  /// Conditional claim on the *payment* status, as `updateStatusIf` is for the
  /// ride status.
  ///
  /// The two are not interchangeable and that distinction is the whole reason
  /// this exists: `updateStatusIf` claims on `status` and can only *set*
  /// `paymentStatus` as a side effect, so nothing could claim on the payment
  /// status itself. Every collection transition needs exactly that — one
  /// winner decided by the database, whether the contenders are two retries,
  /// a retry racing the sweep, or a driver's cash confirmation racing the
  /// automatic resolution.
  ///
  /// Returns false when someone else already moved the row. The caller turns
  /// that into the right outcome — usually a harmless no-op — rather than
  /// overwriting a decision that has already been made.
  async claimPaymentStatusIf(
    id: string,
    expectedPaymentStatus: 'PENDING' | 'AUTHORIZED' | 'PAID' | 'FAILED' | 'REFUNDED',
    paymentStatus: 'PENDING' | 'AUTHORIZED' | 'PAID' | 'FAILED' | 'REFUNDED',
    tx?: TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.db.client;
    const { count } = await client.ride.updateMany({
      where: { id, paymentStatus: expectedPaymentStatus },
      data: { paymentStatus },
    });
    return count === 1;
  }
  /// Raw because `drop_location` is a PostGIS column Prisma cannot write.
  async updateDrop(
    id: string,
    input: { dropLat: number; dropLng: number; dropAddress: string | null },
    tx?: TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.db.client;
    await client.$executeRaw`
      UPDATE "rides" SET
        "drop_location" = ST_SetSRID(ST_MakePoint(${input.dropLng}, ${input.dropLat}), 4326)::geography,
        "drop_address" = ${input.dropAddress},
        "updated_at" = now()
      WHERE "id" = ${id}::uuid
    `;
  }
  async listCustomerRides(customerId: string, limit = 20, tx?: TransactionClient): Promise<Ride[]> {
    const client = tx ?? this.db.client;
    return (await client.ride.findMany({
      where: { customerId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: CUSTOMER_HISTORY_RIDE_INCLUDE,
    })) as unknown as Ride[];
  }

  async listCustomerRidesPaginated(
    customerId: string,
    options: ListCustomerRidesOptions = {},
    tx?: TransactionClient,
  ): Promise<CustomerHistoryPage> {
    const client = tx ?? this.db.client;
    const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const status = options.status ?? 'all';

    const where: Prisma.RideWhereInput =
      status === 'completed'
        ? { customerId, status: 'COMPLETED' }
        : status === 'cancelled'
          ? { customerId, status: { in: TERMINAL_CANCELLED_STATUSES } }
          : status === 'upcoming'
            ? { customerId, status: { in: ACTIVE_RIDE_STATUSES } }
            : { customerId };

    const rows = (await client.ride.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: limit + 1,
      include: CUSTOMER_HISTORY_RIDE_INCLUDE,
    })) as unknown as Ride[];

    const hasMore = rows.length > limit;
    const rides = hasMore ? rows.slice(0, limit) : rows;
    return {
      rides,
      limit,
      offset,
      hasMore,
      nextOffset: hasMore ? offset + limit : null,
    };
  }

  async getCustomerHistorySummary(
    customerId: string,
    tx?: TransactionClient,
  ): Promise<CustomerHistorySummary> {
    const client = tx ?? this.db.client;
    const cancelledSet = new Set<string>(TERMINAL_CANCELLED_STATUSES);
    const activeSet = new Set<string>(ACTIVE_RIDE_STATUSES);

    const [groupedCounts, distanceAgg, completedFareAgg, chargedCancelAgg] = await Promise.all([
      client.ride.groupBy({
        by: ['status'],
        where: { customerId },
        _count: { _all: true },
      }),
      client.ride.aggregate({
        where: { customerId, actualDistanceKm: { not: null } },
        _sum: { actualDistanceKm: true },
      }),
      client.rideFare.aggregate({
        where: { ride: { customerId, status: 'COMPLETED' } },
        _sum: { totalFare: true },
      }),
      client.rideCancellation.aggregate({
        where: { ride: { customerId }, feeCharged: true },
        _sum: { cancellationFee: true },
      }),
    ]);

    let completedCount = 0;
    let cancelledCount = 0;
    let activeCount = 0;
    for (const row of groupedCounts) {
      const count = row._count._all;
      if (row.status === 'COMPLETED') completedCount += count;
      else if (cancelledSet.has(row.status)) cancelledCount += count;
      else if (activeSet.has(row.status)) activeCount += count;
    }

    const totalDistanceKm = Math.round(Number(distanceAgg._sum.actualDistanceKm ?? 0) * 10) / 10;
    const totalSpent = Math.round(
      Number(completedFareAgg._sum.totalFare ?? 0) +
        Number(chargedCancelAgg._sum.cancellationFee ?? 0),
    );

    return {
      totalTrips: completedCount + cancelledCount + activeCount,
      completedCount,
      cancelledCount,
      activeCount,
      totalSpent,
      totalDistanceKm,
    };
  }
}
