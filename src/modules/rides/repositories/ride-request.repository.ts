import { randomUUID } from 'node:crypto';
import { DatabaseService, DatabaseError, PrismaErrorMapper } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { Prisma, type OutstationTripMode, type RideServiceType } from '../../../generated/prisma';
import { Decimal, type RideRequest, type RideRequestStatus } from '../types';
import { CLIENT_REQUEST_INCLUDE } from '../presenters/ride-client.presenter.js';

function nullableUuid(value?: string | null): Prisma.Sql {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? Prisma.sql`${trimmed}::uuid` : Prisma.sql`NULL`;
}

function nullableTrimmedText(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function assertFiniteCoordinate(value: Decimal, label: string): number {
  const numeric = value.toNumber();
  if (!Number.isFinite(numeric)) {
    throw new Error(`Invalid coordinate value for ${label}`);
  }
  return numeric;
}

export type RideRequestClientRow = RideRequest & {
  vehicleType?: { id: string; name: string; code: string } | null;
  stops?: Array<{
    sequence: number;
    lat: Decimal;
    lng: Decimal;
    address: string | null;
  }>;
};
export interface CreateRideRequestInput {
  customerId: string;
  vehicleTypeId: string;
  pickupLat: Decimal;
  pickupLng: Decimal;
  pickupAddress?: string | null;
  dropLat?: Decimal | null;
  dropLng?: Decimal | null;
  dropAddress?: string | null;
  estimatedDistanceKm?: Decimal | null;
  estimatedDurationMin?: number | null;
  quotedFare?: Decimal | null;
  boostAmount?: Decimal;
  serviceType?: RideServiceType;
  rentalPackageId?: string | null;
  outstationRatePlanId?: string | null;
  tripMode?: OutstationTripMode | null;
  returnAt?: Date | null;
  surgeMultiplier?: Decimal;
  /// Phase 2.3 (M-08). The winning surge window that applied to this request.
  surgeWindowId?: string | null;
  /// FR-002. The pricing rule the quote resolved, so completion can bill on it.
  pricingRuleId?: string | null;
  /// Phase 1 (M-01). Persisted quote lock ID when booked from a quote.
  quoteId?: string | null;
  /// Phase 1 (M-02). Write-once immutable snapshot of the resolved rate card & terms.
  pricingSnapshot?: Prisma.InputJsonValue | null;
  paymentMethod?: string | null;
  promoCode?: string | null;
  scheduledFor?: Date | null;
  expiresAt?: Date | null;
  mapProvider?: string | null;
  mapConfigVersion?: number | null;
  passengerName?: string | null;
  passengerPhone?: string | null;
  pickupNotes?: string | null;
}
export interface RideRequestStopInput {
  lat: number;
  lng: number;
  address?: string | null;
}
export interface RideRequestStopRow {
  id: string;
  requestId: string;
  sequence: number;
  lat: Decimal;
  lng: Decimal;
  address: string | null;
}
export class RideRequestRepository {
  constructor(private readonly db: DatabaseService) {}
  async create(input: CreateRideRequestInput, tx?: TransactionClient): Promise<RideRequest> {
    const client = tx ?? this.db.client;
    const id = randomUUID();
    const hasDrop = input.dropLat != null && input.dropLng != null;
    const boost = input.boostAmount ?? new Decimal(0);
    const pickupLatNum = assertFiniteCoordinate(input.pickupLat, 'pickupLat');
    const pickupLngNum = assertFiniteCoordinate(input.pickupLng, 'pickupLng');
    const dropLatNum = hasDrop ? assertFiniteCoordinate(input.dropLat!, 'dropLat') : null;
    const dropLngNum = hasDrop ? assertFiniteCoordinate(input.dropLng!, 'dropLng') : null;

    try {
      await client.$executeRaw`
      INSERT INTO "ride_requests" (
        "id", "customer_id", "vehicle_type_id",
        "pickup_lat", "pickup_lng", "pickup_location", "pickup_address",
        "drop_lat", "drop_lng", "drop_location", "drop_address",
        "estimated_distance_km", "estimated_duration_min", "quoted_fare",
        "boost_amount", "service_type", "rental_package_id", "outstation_rate_plan_id", "trip_mode", "return_at",
        "surge_multiplier", "surge_window_id", "pricing_rule_id", "quote_id", "pricing_snapshot",
        "payment_method", "promo_code",
        "scheduled_for", "status", "created_at", "expires_at",
        "map_provider", "map_config_version",
        "passenger_name", "passenger_phone", "pickup_notes"
      ) VALUES (
        ${id}::uuid, ${input.customerId}::uuid, ${input.vehicleTypeId}::uuid,
        ${input.pickupLat}, ${input.pickupLng},
        ST_SetSRID(ST_MakePoint(${pickupLngNum}, ${pickupLatNum}), 4326)::geography,
        ${nullableTrimmedText(input.pickupAddress)},
        ${input.dropLat ?? null}, ${input.dropLng ?? null},
        ${
          hasDrop
            ? Prisma.sql`ST_SetSRID(ST_MakePoint(${dropLngNum!}, ${dropLatNum!}), 4326)::geography`
            : Prisma.sql`NULL`
        },
        ${nullableTrimmedText(input.dropAddress)},
        ${input.estimatedDistanceKm ?? null}, ${input.estimatedDurationMin ?? null},
        ${input.quotedFare ?? null},
        ${boost},
        ${input.serviceType ?? 'INSTANT'}::"RideServiceType",
        ${nullableUuid(input.rentalPackageId)},
        ${nullableUuid(input.outstationRatePlanId)},
        ${input.tripMode ? Prisma.sql`${input.tripMode}::"OutstationTripMode"` : Prisma.sql`NULL`},
        ${input.returnAt ?? null},
        ${input.surgeMultiplier ?? new Decimal(1)},
        ${nullableUuid(input.surgeWindowId)},
        ${nullableUuid(input.pricingRuleId)},
        ${nullableUuid(input.quoteId)},
        ${
          input.pricingSnapshot != null
            ? Prisma.sql`${JSON.stringify(input.pricingSnapshot)}::jsonb`
            : Prisma.sql`NULL`
        },
        ${input.paymentMethod ?? null}, ${nullableTrimmedText(input.promoCode)},
        ${input.scheduledFor ?? null}, 'CREATED'::"RideRequestStatus",
        now(), ${input.expiresAt ?? null},
        ${input.mapProvider ?? null}, ${input.mapConfigVersion ?? null},
        ${nullableTrimmedText(input.passengerName)}, ${nullableTrimmedText(input.passengerPhone)},
        ${nullableTrimmedText(input.pickupNotes)}
      )
    `;
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw PrismaErrorMapper.mapError(error);
    }
    return client.rideRequest.findUniqueOrThrow({ where: { id } });
  }
  /// Raw insert because `location` is a PostGIS column Prisma cannot write.
  async createStops(
    requestId: string,
    stops: readonly RideRequestStopInput[],
    tx?: TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.db.client;
    for (const [index, stop] of stops.entries()) {
      await client.$executeRaw`
        INSERT INTO "ride_request_stops" (
          "id", "request_id", "sequence", "lat", "lng", "location", "address", "created_at"
        ) VALUES (
          ${randomUUID()}::uuid, ${requestId}::uuid, ${index + 1},
          ${new Decimal(stop.lat)}, ${new Decimal(stop.lng)},
          ST_SetSRID(ST_MakePoint(${stop.lng}, ${stop.lat}), 4326)::geography,
          ${stop.address ?? null}, now()
        )
      `;
    }
  }
  async findStops(requestId: string, tx?: TransactionClient): Promise<RideRequestStopRow[]> {
    const client = tx ?? this.db.client;
    return client.rideRequestStop.findMany({
      where: { requestId },
      select: { id: true, requestId: true, sequence: true, lat: true, lng: true, address: true },
      orderBy: { sequence: 'asc' },
    });
  }
  async updateBoost(
    id: string,
    boostAmount: Decimal,
    tx?: TransactionClient,
  ): Promise<RideRequest> {
    const client = tx ?? this.db.client;
    return client.rideRequest.update({ where: { id }, data: { boostAmount } });
  }
  /// Moves the drop and re-pins the quote the completion path floors and caps
  /// the bill against, so a longer destination is billed as a longer trip.
  async updateDestination(
    id: string,
    input: {
      dropLat: number;
      dropLng: number;
      dropAddress: string | null;
      estimatedDistanceKm: Decimal;
      estimatedDurationMin: number;
      quotedFare: Decimal;
    },
    tx?: TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.db.client;
    await client.$executeRaw`
      UPDATE "ride_requests" SET
        "drop_lat" = ${new Decimal(input.dropLat)},
        "drop_lng" = ${new Decimal(input.dropLng)},
        "drop_location" = ST_SetSRID(ST_MakePoint(${input.dropLng}, ${input.dropLat}), 4326)::geography,
        "drop_address" = ${input.dropAddress},
        "estimated_distance_km" = ${input.estimatedDistanceKm},
        "estimated_duration_min" = ${input.estimatedDurationMin},
        "quoted_fare" = ${input.quotedFare}
      WHERE "id" = ${id}::uuid
    `;
  }
  async findById(id: string, tx?: TransactionClient): Promise<RideRequest | null> {
    const client = tx ?? this.db.client;
    return client.rideRequest.findUnique({
      where: { id },
    });
  }
  async findActiveByCustomer(
    customerId: string,
    tx?: TransactionClient,
  ): Promise<RideRequest | null> {
    const client = tx ?? this.db.client;
    return client.rideRequest.findFirst({
      where: {
        customerId,
        status: { in: ['CREATED', 'SEARCHING'] },
        // A future scheduled booking is not a live search; it must not block
        // an instant one (mirrors `ride_requests_active_customer_key`).
        scheduledFor: null,
      },
    });
  }
  async findActiveDetailByCustomer(
    customerId: string,
    tx?: TransactionClient,
  ): Promise<RideRequestClientRow | null> {
    const client = tx ?? this.db.client;
    return client.rideRequest.findFirst({
      where: {
        customerId,
        status: { in: ['CREATED', 'SEARCHING'] },
        scheduledFor: null,
      },
      include: CLIENT_REQUEST_INCLUDE,
    });
  }
  async findByIdWithClientInclude(
    id: string,
    tx?: TransactionClient,
  ): Promise<RideRequestClientRow | null> {
    const client = tx ?? this.db.client;
    return client.rideRequest.findUnique({
      where: { id },
      include: CLIENT_REQUEST_INCLUDE,
    });
  }
  async updateStatus(
    id: string,
    status: RideRequestStatus,
    tx?: TransactionClient,
  ): Promise<RideRequest> {
    const client = tx ?? this.db.client;
    return client.rideRequest.update({
      where: { id },
      data: { status },
    });
  }
  async lockForUpdate(id: string, tx: TransactionClient): Promise<RideRequest | null> {
    const locked = await tx.$queryRaw<
      {
        id: string;
      }[]
    >`
      SELECT "id" FROM "ride_requests" WHERE "id" = ${id}::uuid FOR UPDATE
    `;
    if (locked.length === 0) return null;
    return tx.rideRequest.findUnique({ where: { id } });
  }
  async claimForMatch(id: string, tx: TransactionClient): Promise<boolean> {
    const { count } = await tx.rideRequest.updateMany({
      where: { id, status: { in: ['CREATED', 'SEARCHING'] } },
      data: { status: 'MATCHED' },
    });
    return count === 1;
  }

  async applyBoost(
    id: string,
    boostAmount: Decimal,
    expiresAt: Date,
    tx?: TransactionClient,
  ): Promise<RideRequest> {
    const client = tx ?? this.db.client;
    return client.rideRequest.update({
      where: { id },
      data: {
        boostAmount,
        expiresAt,
        status: 'SEARCHING',
      },
    });
  }
}
