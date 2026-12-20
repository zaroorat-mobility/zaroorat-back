import { decodeEncodedPolyline } from '@shared/geo/polyline.util.js';
import type { RideEtaSnapshot } from '@modules/location/services/ride-eta.service.js';
import {
  resolveActiveNavigationLegForRideStatus,
  resolveNavigationPhase,
} from '@modules/drivers/services/location/location-pipeline.util.js';
import type { FileRepository } from '@modules/files/repositories/file.repository.js';
import type { FileStorageService } from '@modules/files/services/file-storage.service.js';
import { RedisKeys } from '@core/cache/keys.js';
import { cashConfirmationRequired } from '@config';
import { projectCollectionState } from '@modules/payments/services/collection/collection-state.js';
import { evaluateWaitingChargeBreakdown } from '@modules/pricing/services/pricing.service.js';
import { Decimal } from '../types/index.js';
import { logger } from '@shared/logger/index.js';
/**
 * Shapes Prisma ride / offer rows for customer + driver mobile clients.
 * Backend never returns the Ride PIN plaintext — only party/vehicle details.
 */

const FILE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DRIVER_PHOTO_TTL_SECONDS = 3600;
const PICKUP_VERIFICATION_META_TTL_SECONDS = 86_400;

export type PickupVerificationStatus = 'VERIFIED' | 'EXCEPTION' | 'OUTSIDE_ZONE' | 'UNKNOWN';

export type PickupVerificationMethod = 'STANDARD_ARRIVAL' | 'EXCEPTION' | 'UNKNOWN';

export interface PickupVerificationRuntimeMeta {
  arrivalMethod?: 'STANDARD_ARRIVAL' | 'EXCEPTION';
  arrivalLocationChecked?: boolean;
  arrivalDistanceMeters?: number | null;
  arrivalCheckedAt?: string | null;
  exceptionReasonCode?: string | null;
  startInsidePickupZone?: boolean | null;
  startDistanceMeters?: number | null;
  startCheckedAt?: string | null;
}

export interface RidePickupVerificationView {
  verified: boolean;
  startedInPickupZone: boolean | null;
  status: PickupVerificationStatus;
  method: PickupVerificationMethod;
  verifiedAt: Date | string | null;
  distanceMeters: number | null;
  exceptionReasonCode: string | null;
}

type RedisKvClientLike = {
  get?: (key: string) => Promise<string | null>;
  set?: (...args: unknown[]) => Promise<unknown>;
};

function resolveRedisKvClient(redis: unknown): RedisKvClientLike | null {
  if (!redis || typeof redis !== 'object') return null;
  const candidate =
    (redis as { provider?: { client?: RedisKvClientLike } }).provider?.client ??
    (redis as RedisKvClientLike);
  return candidate && typeof candidate.get === 'function' ? candidate : null;
}

export async function readPickupVerificationMeta(
  redis: unknown,
  rideId: string | null | undefined,
): Promise<PickupVerificationRuntimeMeta | null> {
  if (!rideId) return null;
  const client = resolveRedisKvClient(redis);
  if (!client?.get) return null;
  try {
    const raw = await client.get(RedisKeys.ridePickupVerification(rideId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as PickupVerificationRuntimeMeta) : null;
  } catch {
    return null;
  }
}

export async function writePickupVerificationMeta(
  redis: unknown,
  rideId: string,
  meta: PickupVerificationRuntimeMeta,
): Promise<void> {
  const client = resolveRedisKvClient(redis);
  if (!client?.set) return;
  try {
    await client.set(
      RedisKeys.ridePickupVerification(rideId),
      JSON.stringify(meta),
      'EX',
      PICKUP_VERIFICATION_META_TTL_SECONDS,
    );
  } catch {
    // Non-fatal: durable Postgres RideStatusEvent + Ride.arrivedAt still govern baseline state.
  }
}

export interface ClientRideMedia {
  driverProfileImageUrl?: string | null;
  vehicleTypeImageUrl?: string | null;
  vehicleTypeIconUrl?: string | null;
  pickupVerificationMeta?: PickupVerificationRuntimeMeta | null;
  destinationVersion?: number | null;
}

export interface RideMediaDependencies {
  fileRepository?: FileRepository | undefined;
  fileStorageService?: FileStorageService | undefined;
  pickupVerificationMeta?: PickupVerificationRuntimeMeta | null | undefined;
  destinationVersion?: number | null | undefined;
}

type NameProfile = { firstName?: string | null; lastName?: string | null };

type DriverInput = {
  id: string;
  userId?: string;
  rating?: unknown;
  totalRides?: unknown;
  approvedAt?: Date | string | null;
  createdAt?: Date | string | null;
  profile?: { fullLegalName?: string | null; profilePhoto?: string | null } | null;
  user?: { profile?: (NameProfile & { profileImageFileId?: string | null }) | null } | null;
};

type CustomerProfileInput = NameProfile & { gender?: string | null };

type CustomerInput = {
  id?: string;
  profile?: CustomerProfileInput | null;
  customerRatingAggregate?: {
    avgRating?: unknown;
    totalRatings?: number | null | undefined;
  } | null;
};

type VehicleTypeInput = {
  id: string;
  name: string;
  code: string;
  category?: string | null;
  icon?: string | null;
  imageUrl?: string | null;
  imageFileId?: string | null;
};

type VehicleInput = {
  id: string;
  registrationNumber?: string | null;
  color?: string | null;
  make?: string | null;
  model?: string | null;
  vehicleType?: VehicleTypeInput | null;
};

type RideStopInput = {
  id?: string;
  sequence?: number;
  stopType?: string;
  address?: string | null;
  arrivedAt?: Date | string | null;
  departedAt?: Date | string | null;
  lat?: unknown;
  lng?: unknown;
};

type RideRequestStopInput = {
  sequence?: number;
  address?: string | null;
  lat?: unknown;
  lng?: unknown;
};

type RentalPackageInput = {
  id: string;
  code: string;
  name: string;
  durationMinutes: number;
  includedKm: unknown;
};

type OutstationPlanInput = {
  id: string;
  code: string;
  name: string;
  minDailyKm?: unknown;
  minOneWayKm?: unknown;
  driverAllowancePerDay?: unknown;
  oneWayDriverAllowance?: unknown;
  nightHaltAllowance?: unknown;
  freeWaitingMin?: number | null;
  waitingPerMin?: unknown;
  waitingEnabled?: boolean | null;
  maxWaitingCharge?: unknown;
  tollIncluded?: boolean | null;
  statePermitNote?: string | null;
};

export type RideRequestInput = {
  id?: string;
  customerId?: string;
  status?: string | null;
  serviceType?: string | null;
  tripMode?: string | null;
  returnAt?: Date | string | null;
  rentalPackageId?: string | null;
  rentalPackage?: RentalPackageInput | null;
  outstationRatePlanId?: string | null;
  outstationRatePlan?: OutstationPlanInput | null;
  pickupLat?: unknown;
  pickupLng?: unknown;
  dropLat?: unknown;
  dropLng?: unknown;
  pickupAddress?: string | null;
  dropAddress?: string | null;
  quotedFare?: unknown;
  boostAmount?: unknown;
  paymentMethod?: string | null;
  promoCode?: string | null;
  estimatedDistanceKm?: unknown;
  estimatedDurationMin?: number | null;
  vehicleTypeId?: string | null;
  passengerName?: string | null;
  passengerPhone?: string | null;
  pickupNotes?: string | null;
  scheduledFor?: Date | string | null;
  createdAt?: Date | string | null;
  expiresAt?: Date | string | null;
  vehicleType?: VehicleTypeInput | null;
  stops?: RideRequestStopInput[] | null;
  pricingRule?: {
    freeWaitingMin?: number | null;
    waitingPerMin?: unknown;
    waitingEnabled?: boolean | null;
    maxWaitingCharge?: unknown;
  } | null;
  pricingSnapshot?: unknown;
};

type FareInput = {
  id?: string;
  rideId?: string;
  baseFare?: unknown;
  distanceFare?: unknown;
  timeFare?: unknown;
  waitingFare?: unknown;
  waitingCharge?: unknown;
  surgeAmount?: unknown;
  discountAmount?: unknown;
  platformFee?: unknown;
  platformCommission?: unknown;
  cgst?: unknown;
  sgst?: unknown;
  igst?: unknown;
  taxAmount?: unknown;
  tipAmount?: unknown;
  tollAmount?: unknown;
  totalFare?: unknown;
  driverEarning?: unknown;
  driverEarnings?: unknown;
  currency?: string | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
};

type CancellationInput = {
  id?: string;
  cancelledBy?: string | null;
  reasonCode?: string | null;
  reasonText?: string | null;
  cancelledAtStatus?: string | null;
  cancellationFee?: unknown;
  driverCompensation?: unknown;
  feeCharged?: boolean | null;
  feeStatus?: string | null;
  policyId?: string | null;
  policyVersion?: number | null;
  createdAt?: Date | string | null;
};

export type RideInput = {
  id: string;
  rideCode?: string | null;
  requestId?: string | null;
  customerId?: string | null;
  driverId?: string | null;
  vehicleId?: string | null;
  vehicleTypeId?: string | null;
  status?: string | null;
  paymentMethod?: string | null;
  paymentStatus?: string | null;
  pickupAddress?: string | null;
  dropAddress?: string | null;
  passengerName?: string | null;
  passengerPhone?: string | null;
  pickupNotes?: string | null;
  createdAt?: Date | string | null;
  acceptedAt?: Date | string | null;
  arrivedAt?: Date | string | null;
  dropoffArrivedAt?: Date | string | null;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
  cancelledAt?: Date | string | null;
  actualDistanceKm?: unknown;
  actualDurationMin?: number | null;
  waitTimeMin?: number | null;
  driverPaymentModel?: string | null;
  commissionAmount?: unknown;
  serviceType?: string | null;
  tripMode?: string | null;
  returnAt?: Date | string | null;
  rentalPackageId?: string | null;
  rentalPackage?: RentalPackageInput | null;
  outstationRatePlanId?: string | null;
  outstationRatePlan?: OutstationPlanInput | null;
  fare?: unknown;
  cancellation?: CancellationInput | null;
  driver?: DriverInput | null;
  customer?: CustomerInput | null;
  vehicle?: VehicleInput | null;
  vehicleType?: VehicleTypeInput | null;
  request?: RideRequestInput | null;
  stops?: RideStopInput[] | null;
  payments?: Array<{
    id?: string;
    status?: string | null;
    settledAt?: Date | string | null;
  }> | null;
  ratings?: Array<{
    id?: string;
    ratedBy?: string | null;
    rating?: number | null;
    tags?: string[] | null;
    comment?: string | null;
    createdAt?: Date | string | null;
  }> | null;
  statusEvents?: Array<{
    id?: string;
    fromStatus?: string | null;
    toStatus?: string;
    actorType?: string | null;
    actorId?: string | null;
    reason?: string | null;
    createdAt?: Date | string;
  }> | null;
};

type OfferInput = {
  id: string;
  requestId?: string | null;
  driverId?: string | null;
  response?: string | null;
  expiresAt?: Date | string | null;
  driverDistanceM?: number | null;
  driverEtaSeconds?: number | null;
  offeredAt?: Date | string | null;
  request?: RideRequestInput | null;
};

export function dec(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function splitLegalName(full: string | null | undefined): {
  firstName: string | null;
  lastName: string | null;
} {
  const parts = (full ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: null, lastName: null };
  if (parts.length === 1) return { firstName: parts[0]!, lastName: null };
  return { firstName: parts[0]!, lastName: parts.slice(1).join(' ') };
}

function nameFromUserProfile(profile?: NameProfile | null): {
  firstName: string | null;
  lastName: string | null;
} {
  return {
    firstName: profile?.firstName ?? null,
    lastName: profile?.lastName ?? null,
  };
}

export const RENTAL_PACKAGE_CLIENT_SELECT = {
  id: true,
  code: true,
  name: true,
  durationMinutes: true,
  includedKm: true,
} as const;

export const OUTSTATION_PLAN_CLIENT_SELECT = {
  id: true,
  code: true,
  name: true,
  minDailyKm: true,
  minOneWayKm: true,
  driverAllowancePerDay: true,
  oneWayDriverAllowance: true,
  nightHaltAllowance: true,
  freeWaitingMin: true,
  waitingPerMin: true,
  waitingEnabled: true,
  maxWaitingCharge: true,
  tollIncluded: true,
  statePermitNote: true,
} as const;

function presentOutstationPlan(plan: OutstationPlanInput | null | undefined) {
  if (!plan) return null;
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    minDailyKm: dec(plan.minDailyKm),
    minOneWayKm: dec(plan.minOneWayKm),
    driverAllowancePerDay: dec(plan.driverAllowancePerDay),
    oneWayDriverAllowance: dec(plan.oneWayDriverAllowance),
    nightHaltAllowance: dec(plan.nightHaltAllowance),
    tollIncluded: Boolean(plan.tollIncluded),
    statePermitNote: plan.statePermitNote ?? null,
  };
}

function presentRentalPackage(pkg: RentalPackageInput | null | undefined) {
  if (!pkg) return null;
  return {
    id: pkg.id,
    code: pkg.code,
    name: pkg.name,
    durationMinutes: pkg.durationMinutes,
    includedKm: dec(pkg.includedKm),
  };
}

export const VEHICLE_TYPE_CLIENT_SELECT = {
  id: true,
  name: true,
  code: true,
  category: true,
  icon: true,
  imageUrl: true,
  imageFileId: true,
} as const;

function isPresignedS3Url(url: string): boolean {
  return url.includes('X-Amz-Signature=') || url.includes('X-Amz-Date=');
}

/** Filters out stale S3 presigned URLs or broken non-UUID image paths. */
export function resolveSafeClientImageUrl(raw: string | null | undefined): string | null {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return null;
  if (value.startsWith('/api/v1/vehicle-types/images/')) {
    const fileId = value.slice('/api/v1/vehicle-types/images/'.length).split('?')[0] ?? '';
    return FILE_UUID_RE.test(fileId) ? value : null;
  }
  if (value.startsWith('/api/')) return value;
  if (/^https?:\/\//i.test(value) && !isPresignedS3Url(value)) {
    return value;
  }
  return null;
}

export function extractDriverPhotoRef(driver: DriverInput | null | undefined): string | null {
  const fromDriverProfile =
    typeof driver?.profile?.profilePhoto === 'string' ? driver.profile.profilePhoto.trim() : '';
  if (fromDriverProfile) return fromDriverProfile;
  const fromUserProfile =
    typeof driver?.user?.profile?.profileImageFileId === 'string'
      ? driver.user.profile.profileImageFileId.trim()
      : '';
  return fromUserProfile || null;
}

export function resolveVehicleTypeImageUrl(vt: VehicleTypeInput | null | undefined): string | null {
  const fileId = typeof vt?.imageFileId === 'string' ? vt.imageFileId.trim() : '';
  if (fileId && FILE_UUID_RE.test(fileId)) {
    return `/api/v1/vehicle-types/images/${fileId}`;
  }
  return resolveSafeClientImageUrl(vt?.imageUrl);
}

export function presentVehicleType(
  vt: VehicleTypeInput | null | undefined,
  media?: ClientRideMedia | null,
): Record<string, unknown> | null {
  if (!vt) return null;
  return {
    id: vt.id,
    name: vt.name,
    code: vt.code,
    imageFileId: vt.imageFileId ?? null,
    imageUrl: media?.vehicleTypeImageUrl ?? resolveVehicleTypeImageUrl(vt),
    icon: media?.vehicleTypeIconUrl ?? resolveSafeClientImageUrl(vt.icon),
  };
}

export function driverDisplayProfile(
  driver: DriverInput | null | undefined,
  resolvedProfileImageUrl?: string | null,
): {
  id: string;
  userId?: string;
  rating: number | null;
  totalTrips: number | null;
  monthsActive?: number;
  profileImageUrl: string | null;
  profile: {
    firstName: string | null;
    lastName: string | null;
    profileImageUrl?: string | null;
  };
} | null {
  if (!driver) return null;
  const fromLegal = splitLegalName(driver.profile?.fullLegalName);
  const fromUser = nameFromUserProfile(driver.user?.profile);
  const firstName = fromLegal.firstName || fromUser.firstName;
  const lastName = fromLegal.lastName || fromUser.lastName;
  const profileImageUrl =
    resolvedProfileImageUrl ?? resolveSafeClientImageUrl(extractDriverPhotoRef(driver));
  const sinceRaw = driver.approvedAt ?? driver.createdAt;
  let monthsActive: number | undefined;
  if (sinceRaw != null) {
    const sinceMs = new Date(sinceRaw).getTime();
    if (Number.isFinite(sinceMs)) {
      monthsActive = Math.max(
        1,
        Math.floor((Date.now() - sinceMs) / (1000 * 60 * 60 * 24 * 30.44)),
      );
    }
  }
  return {
    id: driver.id,
    ...(driver.userId !== undefined ? { userId: driver.userId } : {}),
    rating: dec(driver.rating),
    totalTrips: driver.totalRides != null ? Number(driver.totalRides) : null,
    ...(monthsActive !== undefined ? { monthsActive } : {}),
    profileImageUrl,
    profile: {
      firstName,
      lastName,
      ...(profileImageUrl ? { profileImageUrl } : {}),
    },
  };
}

function profileGender(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function customerDisplayProfile(customer: CustomerInput | null | undefined): {
  id?: string;
  profile: { firstName: string | null; lastName: string | null; gender: string | null };
  rating: number | null;
  totalRatings: number;
} | null {
  if (!customer) return null;
  return {
    ...(customer.id !== undefined ? { id: customer.id } : {}),
    profile: {
      ...nameFromUserProfile(customer.profile),
      gender: profileGender(customer.profile?.gender),
    },
    ...riderRating(customer.customerRatingAggregate),
  };
}

/// The aggregate row's average is 0 until a first rating exists: that is "new
/// rider", not a rider rated zero.
function riderRating(aggregate: CustomerInput['customerRatingAggregate']): {
  rating: number | null;
  totalRatings: number;
} {
  const totalRatings = aggregate?.totalRatings ?? 0;
  return { rating: totalRatings > 0 ? dec(aggregate?.avgRating) : null, totalRatings };
}

/// What this offer should leave the driver with, on the same split the ledger
/// applies at completion: a SUBSCRIPTION driver pays no per-ride commission, so
/// that part of the fare stays theirs; a COMMISSION driver pays it from the wallet.
export function estimatedDriverEarning(
  quote: { driverEarning: number; platformCommission: number },
  boostAmount: number,
  paymentModel: string | null | undefined,
): number {
  const earning =
    quote.driverEarning +
    boostAmount +
    (paymentModel === 'SUBSCRIPTION' ? quote.platformCommission : 0);
  return Math.round(earning * 100) / 100;
}

/** Shared Prisma include for client-facing ride detail / active ride. */
export const CLIENT_RIDE_INCLUDE = {
  fare: true,
  cancellation: true,
  statusEvents: true,
  routePlan: {
    select: {
      encodedPolyline: true,
      plannedDistanceKm: true,
      plannedDurationMin: true,
    },
  },
  driver: {
    select: {
      id: true,
      userId: true,
      rating: true,
      totalRides: true,
      approvedAt: true,
      createdAt: true,
      profile: { select: { fullLegalName: true, profilePhoto: true } },
      user: {
        select: {
          profile: { select: { firstName: true, lastName: true, profileImageFileId: true } },
        },
      },
    },
  },
  vehicle: {
    select: {
      id: true,
      registrationNumber: true,
      color: true,
      make: true,
      model: true,
      vehicleType: { select: VEHICLE_TYPE_CLIENT_SELECT },
    },
  },
  vehicleType: { select: VEHICLE_TYPE_CLIENT_SELECT },
  rentalPackage: { select: RENTAL_PACKAGE_CLIENT_SELECT },
  outstationRatePlan: { select: OUTSTATION_PLAN_CLIENT_SELECT },
  customer: {
    select: {
      id: true,
      profile: { select: { firstName: true, lastName: true, gender: true } },
      customerRatingAggregate: { select: { avgRating: true, totalRatings: true } },
    },
  },
  request: {
    select: {
      id: true,
      customerId: true,
      serviceType: true,
      tripMode: true,
      returnAt: true,
      rentalPackageId: true,
      rentalPackage: { select: RENTAL_PACKAGE_CLIENT_SELECT },
      outstationRatePlanId: true,
      outstationRatePlan: { select: OUTSTATION_PLAN_CLIENT_SELECT },
      pickupLat: true,
      pickupLng: true,
      dropLat: true,
      dropLng: true,
      pickupAddress: true,
      dropAddress: true,
      quotedFare: true,
      boostAmount: true,
      paymentMethod: true,
      estimatedDistanceKm: true,
      estimatedDurationMin: true,
      vehicleTypeId: true,
      passengerName: true,
      passengerPhone: true,
      pickupNotes: true,
      stops: {
        select: { sequence: true, lat: true, lng: true, address: true },
        orderBy: { sequence: 'asc' as const },
      },
      pricingRule: {
        select: {
          freeWaitingMin: true,
          waitingPerMin: true,
          waitingEnabled: true,
          maxWaitingCharge: true,
        },
      },
      pricingSnapshot: true,
    },
  },
  stops: {
    select: {
      id: true,
      sequence: true,
      stopType: true,
      address: true,
      arrivedAt: true,
      departedAt: true,
    },
    orderBy: { sequence: 'asc' as const },
  },
  payments: {
    select: {
      id: true,
      status: true,
      settledAt: true,
    },
    orderBy: { createdAt: 'desc' as const },
    take: 10,
  },
  ratings: {
    select: {
      id: true,
      ratedBy: true,
      rating: true,
      tags: true,
      comment: true,
      createdAt: true,
    },
  },
} as const;

const {
  statusEvents: _historyOmitStatusEvents,
  routePlan: _historyOmitRoutePlan,
  ...CUSTOMER_HISTORY_RIDE_INCLUDE_BASE
} = CLIENT_RIDE_INCLUDE;

/** Lightweight client include for `/rides/history` (omits bulky polylines & status audit trails). */
export const CUSTOMER_HISTORY_RIDE_INCLUDE = {
  ...CUSTOMER_HISTORY_RIDE_INCLUDE_BASE,
  ratings: {
    where: { ratedBy: 'CUSTOMER' },
    select: { id: true, ratedBy: true, rating: true },
  },
} as const;

type ClientStopView = {
  sequence: number | null;
  latitude: number | null;
  longitude: number | null;
  address: string | null;
  stopType?: string | null;
  arrivedAt?: Date | string | null;
  departedAt?: Date | string | null;
  visited?: boolean;
};

function mapStops(
  stops: RideRequestStopInput[] | RideStopInput[] | null | undefined,
  rideStops?: RideStopInput[] | null | undefined,
): ClientStopView[] {
  if (!stops?.length) return [];
  const stateBySeq = new Map<number, RideStopInput>();
  for (const rs of rideStops ?? []) {
    if (rs.sequence != null && Number.isFinite(Number(rs.sequence))) {
      stateBySeq.set(Number(rs.sequence), rs);
    }
  }
  return [...stops]
    .sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0))
    .map((stop) => {
      const seq = stop.sequence ?? null;
      const rs = seq != null ? stateBySeq.get(seq) : undefined;
      const arrivedAt = rs?.arrivedAt ?? (stop as RideStopInput).arrivedAt ?? null;
      const departedAt = rs?.departedAt ?? (stop as RideStopInput).departedAt ?? null;
      const visited = arrivedAt != null || departedAt != null;
      const stopType = rs?.stopType ?? ('stopType' in stop ? stop.stopType : undefined);
      return {
        sequence: seq,
        latitude: dec((stop as RideRequestStopInput).lat),
        longitude: dec((stop as RideRequestStopInput).lng),
        address: stop.address ?? null,
        ...(stopType !== undefined ? { stopType: stopType ?? null } : {}),
        ...(rideStops !== undefined || 'arrivedAt' in stop || 'departedAt' in stop
          ? { arrivedAt, departedAt, visited }
          : {}),
      };
    });
}

/** Shared Prisma include for customer-facing pending request reads. */
export const CLIENT_REQUEST_INCLUDE = {
  vehicleType: { select: VEHICLE_TYPE_CLIENT_SELECT },
  rentalPackage: { select: RENTAL_PACKAGE_CLIENT_SELECT },
  outstationRatePlan: { select: OUTSTATION_PLAN_CLIENT_SELECT },
  stops: {
    select: { sequence: true, lat: true, lng: true, address: true },
    orderBy: { sequence: 'asc' as const },
  },
} as const;

export function toClientRideRequestView(
  request: RideRequestInput | null | undefined,
  offerStats?: {
    offersSent?: number;
    offersRejected?: number;
    driversNotified?: number;
    driversRejected?: number;
  } | null,
): Record<string, unknown> | null {
  if (!request?.id) return null;

  const quotedFare = dec(request.quotedFare);
  const boostAmount = dec(request.boostAmount) ?? 0;
  const totalOffered = quotedFare != null ? quotedFare + boostAmount : null;
  const vehicleType = request.vehicleType ?? null;

  return {
    id: request.id,
    customerId: request.customerId ?? null,
    status: request.status ?? null,
    serviceType: request.serviceType ?? 'INSTANT',
    tripMode: request.tripMode ?? null,
    returnAt: request.returnAt ?? null,
    rentalPackageId: request.rentalPackageId ?? null,
    rentalPackage: presentRentalPackage(request.rentalPackage),
    outstationRatePlanId: request.outstationRatePlanId ?? null,
    outstationRatePlan: presentOutstationPlan(request.outstationRatePlan),
    vehicleTypeId: request.vehicleTypeId ?? null,
    vehicleType: presentVehicleType(vehicleType),
    pickupLat: dec(request.pickupLat),
    pickupLng: dec(request.pickupLng),
    dropLat: dec(request.dropLat),
    dropLng: dec(request.dropLng),
    pickupAddress: request.pickupAddress ?? null,
    dropAddress: request.dropAddress ?? null,
    quotedFare,
    boostAmount,
    totalOffered,
    paymentMethod: request.paymentMethod ?? null,
    promoCode: request.promoCode ?? null,
    estimatedDistanceKm: dec(request.estimatedDistanceKm),
    estimatedDurationMin: request.estimatedDurationMin ?? null,
    passengerName: request.passengerName ?? null,
    passengerPhone: request.passengerPhone ?? null,
    pickupNotes: request.pickupNotes ?? null,
    stops: mapStops(request.stops),
    createdAt: request.createdAt ?? null,
    expiresAt: request.expiresAt ?? null,
    scheduledFor: request.scheduledFor ?? null,
    ...((offerStats?.driversNotified ?? offerStats?.offersSent) != null
      ? {
          driversNotified: offerStats?.driversNotified ?? offerStats?.offersSent,
          offersSent: offerStats?.offersSent ?? offerStats?.driversNotified,
        }
      : {}),
    ...((offerStats?.driversRejected ?? offerStats?.offersRejected) != null
      ? {
          driversRejected: offerStats?.driversRejected ?? offerStats?.offersRejected,
          offersRejected: offerStats?.offersRejected ?? offerStats?.driversRejected,
        }
      : {}),
  };
}

export type RideViewAudience = 'customer' | 'driver';

/**
 * Customer-safe fare DTO allow-list (Phase 1.6 / PRICING-009).
 * Never exposes `driverEarning`, `driverEarnings`, `platformCommission`, or `ratesSnapshot`,
 * and reports the true `platformFee` (never aliasing `platformCommission`).
 */
export function toCustomerFareDto(f: FareInput | null | undefined): Record<string, unknown> | null {
  if (!f) return null;
  const waitingCharge = dec(f.waitingCharge ?? f.waitingFare);
  const taxAmount = dec(
    f.taxAmount ?? ((dec(f.cgst) ?? 0) + (dec(f.sgst) ?? 0) + (dec(f.igst) ?? 0) || null),
  );
  return {
    ...(f.id !== undefined ? { id: f.id } : {}),
    ...(f.rideId !== undefined ? { rideId: f.rideId } : {}),
    currency: f.currency ?? 'INR',
    baseFare: dec(f.baseFare),
    distanceFare: dec(f.distanceFare),
    timeFare: dec(f.timeFare),
    waitingFare: waitingCharge,
    waitingCharge,
    surgeAmount: dec(f.surgeAmount),
    discountAmount: dec(f.discountAmount),
    platformFee: dec(f.platformFee) ?? 0,
    taxAmount,
    cgst: dec(f.cgst),
    sgst: dec(f.sgst),
    igst: dec(f.igst),
    tipAmount: dec(f.tipAmount),
    tollAmount: dec(f.tollAmount),
    totalFare: dec(f.totalFare),
    ...(f.createdAt !== undefined ? { createdAt: f.createdAt } : {}),
  };
}

/**
 * Driver fare DTO (Phase 1.6). Extends customer fare fields with driver economics
 * (`driverEarning`, `platformCommission`), keeping `platformFee` distinct from `platformCommission`.
 */
export function toDriverFareDto(f: FareInput | null | undefined): Record<string, unknown> | null {
  if (!f) return null;
  const base = toCustomerFareDto(f)!;
  const driverEarning = dec(f.driverEarning ?? f.driverEarnings);
  const platformCommission = dec(f.platformCommission);
  return {
    ...base,
    platformCommission,
    driverEarning,
    driverEarnings: driverEarning,
  };
}

type WaitingCardShape = {
  freeWaitingMin?: unknown;
  perWaitingMinute?: unknown;
  waitingPerMin?: unknown;
  waitingEnabled?: unknown;
  maxWaitingCharge?: unknown;
};

export type NormalizedWaitingPolicy = {
  enabled: boolean;
  freeMinutes: number;
  perMinute: number;
  maxCharge: number | null;
};

export type RideWaitingStatus =
  'NOT_STARTED' | 'FREE_WAITING' | 'PAID_WAITING' | 'NO_CHARGE' | 'STOPPED' | 'POLICY_UNAVAILABLE';

export type RideWaitingSummaryView = {
  status: RideWaitingStatus;
  arrivedAt: Date | string | null;
  elapsedSec: number;
  waitingMinutes: number;
  billableWaitingMin: number;
  freeRemainingSec: number;
  isPaidWaiting: boolean;
  waitingCharge: number | null;
  maxChargeReached: boolean;
  baseFare: number | null;
  estimatedTotalFare: number | null;
  policy: NormalizedWaitingPolicy | null;
};

function readWaitingPolicyFromCard(rawCard: unknown): NormalizedWaitingPolicy | null {
  if (!rawCard || typeof rawCard !== 'object') return null;
  const card = rawCard as WaitingCardShape;
  const freeRaw = dec(card.freeWaitingMin);
  const perMinRaw = dec(card.perWaitingMinute ?? card.waitingPerMin);
  const maxRaw = dec(card.maxWaitingCharge);
  const hasExplicitEnabled = typeof card.waitingEnabled === 'boolean';
  if (freeRaw == null && perMinRaw == null && !hasExplicitEnabled && maxRaw == null) {
    return null;
  }
  const enabled = card.waitingEnabled !== false;
  return {
    enabled,
    freeMinutes: freeRaw != null ? Math.max(0, Math.floor(freeRaw)) : 0,
    perMinute: enabled && perMinRaw != null ? Math.max(0, perMinRaw) : 0,
    maxCharge: maxRaw != null && Number.isFinite(maxRaw) && maxRaw >= 0 ? maxRaw : null,
  };
}

/**
 * Resolves immutable ride waiting terms in precedence order:
 * 1. Booked `pricingSnapshot` (immune to later admin tariff edits),
 * 2. Linked `pricingRule`,
 * 3. `outstationRatePlan`.
 */
export function resolveNormalizedWaitingPolicy(
  req: RideRequestInput | null | undefined,
  ride: RideInput,
): NormalizedWaitingPolicy | null {
  const snap =
    req?.pricingSnapshot && typeof req.pricingSnapshot === 'object'
      ? (req.pricingSnapshot as {
          serviceType?: unknown;
          rateCard?: unknown;
          rentalCard?: unknown;
          outstationCard?: unknown;
        })
      : null;
  if (snap) {
    const svc = String(
      req?.serviceType ?? ride.serviceType ?? snap.serviceType ?? 'INSTANT',
    ).toUpperCase();
    const cardPolicy =
      svc === 'OUTSTATION'
        ? (readWaitingPolicyFromCard(snap.outstationCard) ??
          readWaitingPolicyFromCard(snap.rateCard))
        : svc === 'RENTAL'
          ? (readWaitingPolicyFromCard(snap.rentalCard) ?? readWaitingPolicyFromCard(snap.rateCard))
          : readWaitingPolicyFromCard(snap.rateCard);
    if (cardPolicy) return cardPolicy;
  }

  if (req?.pricingRule) {
    const enabled = req.pricingRule.waitingEnabled !== false;
    const rawRate = Math.max(0, dec(req.pricingRule.waitingPerMin) ?? 0);
    const rawMax = dec(req.pricingRule.maxWaitingCharge);
    return {
      enabled,
      freeMinutes: Math.max(0, Math.floor(req.pricingRule.freeWaitingMin ?? 0)),
      perMinute: enabled ? rawRate : 0,
      maxCharge: rawMax != null && Number.isFinite(rawMax) && rawMax >= 0 ? rawMax : null,
    };
  }

  const outstationPlan = req?.outstationRatePlan ?? ride.outstationRatePlan ?? null;
  if (
    outstationPlan &&
    (outstationPlan.freeWaitingMin != null ||
      outstationPlan.waitingPerMin != null ||
      outstationPlan.waitingEnabled === false ||
      outstationPlan.maxWaitingCharge != null)
  ) {
    const enabled = outstationPlan.waitingEnabled !== false;
    const rawRate = Math.max(0, dec(outstationPlan.waitingPerMin) ?? 0);
    const rawMax = dec(outstationPlan.maxWaitingCharge);
    return {
      enabled,
      freeMinutes: Math.max(0, Math.floor(outstationPlan.freeWaitingMin ?? 0)),
      perMinute: enabled ? rawRate : 0,
      maxCharge: rawMax != null && Number.isFinite(rawMax) && rawMax >= 0 ? rawMax : null,
    };
  }

  return null;
}

export function resolveRideWaitingPolicy(
  req: RideRequestInput | null | undefined,
  ride: RideInput,
): { freeMinutes: number; perMinute: number } | null {
  const normalized = resolveNormalizedWaitingPolicy(req, ride);
  if (!normalized) return null;
  return {
    freeMinutes: normalized.freeMinutes,
    perMinute: normalized.perMinute,
  };
}

function toValidDate(raw: Date | string | null | undefined): Date | null {
  if (raw == null) return null;
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/**
 * Authoritative live & settled pickup waiting summary derived from `arrivedAt`,
 * `startedAt`, `waitTimeMin`, `fare`, and the booked waiting policy.
 */
export function resolveAuthoritativeWaitingSummary(
  req: RideRequestInput | null | undefined,
  ride: RideInput,
  nowMs = Date.now(),
): RideWaitingSummaryView {
  const policy = resolveNormalizedWaitingPolicy(req, ride);
  const arrivedAtDate = toValidDate(ride.arrivedAt);
  const startedAtDate = toValidDate(ride.startedAt);
  const completedAtDate = toValidDate(ride.completedAt);
  const cancelledAtDate = toValidDate(ride.cancelledAt);
  const statusUpper = String(ride.status ?? '').toUpperCase();
  const fareObj = ride.fare && typeof ride.fare === 'object' ? (ride.fare as FareInput) : null;

  const quotedFare = dec(req?.quotedFare);
  const boostAmount = dec(req?.boostAmount) ?? 0;
  const totalOffered =
    quotedFare != null ? Math.round((quotedFare + boostAmount) * 100) / 100 : null;
  const fareTotal = fareObj ? dec(fareObj.totalFare) : null;
  const persistedWaitCharge = fareObj ? dec(fareObj.waitingCharge ?? fareObj.waitingFare) : null;
  const baseFare =
    fareTotal != null
      ? Math.max(0, Math.round((fareTotal - (persistedWaitCharge ?? 0)) * 100) / 100)
      : totalOffered;

  const hasStartedOrCompleted =
    startedAtDate != null ||
    completedAtDate != null ||
    statusUpper === 'IN_PROGRESS' ||
    statusUpper === 'DRIVER_AT_DROPOFF' ||
    statusUpper === 'COMPLETED';

  if (hasStartedOrCompleted) {
    const endDate = startedAtDate ?? completedAtDate;
    const frozenMinutes =
      typeof ride.waitTimeMin === 'number' && Number.isFinite(ride.waitTimeMin)
        ? Math.max(0, Math.floor(ride.waitTimeMin))
        : arrivedAtDate && endDate && endDate.getTime() >= arrivedAtDate.getTime()
          ? Math.max(0, Math.floor((endDate.getTime() - arrivedAtDate.getTime()) / 60_000))
          : 0;
    const elapsedSec =
      arrivedAtDate && endDate && endDate.getTime() >= arrivedAtDate.getTime()
        ? Math.floor((endDate.getTime() - arrivedAtDate.getTime()) / 1000)
        : frozenMinutes * 60;
    const breakdown = policy
      ? evaluateWaitingChargeBreakdown({
          waitingMinutes: frozenMinutes,
          freeWaitingMin: policy.freeMinutes,
          perWaitingMinute: policy.perMinute,
          waitingEnabled: policy.enabled,
          maxWaitingCharge: policy.maxCharge,
        })
      : null;
    const waitingCharge =
      persistedWaitCharge != null
        ? persistedWaitCharge
        : breakdown
          ? breakdown.waitingCharge
          : null;
    const maxChargeReached = breakdown
      ? breakdown.maxChargeReached
      : Boolean(
          policy?.maxCharge != null &&
          policy.maxCharge > 0 &&
          waitingCharge != null &&
          waitingCharge >= policy.maxCharge,
        );
    const estimatedTotalFare =
      fareTotal != null
        ? fareTotal
        : baseFare != null && waitingCharge != null
          ? Math.round((baseFare + waitingCharge) * 100) / 100
          : baseFare;
    return {
      status: 'STOPPED',
      arrivedAt: ride.arrivedAt ?? null,
      elapsedSec,
      waitingMinutes: frozenMinutes,
      billableWaitingMin:
        breakdown?.billableWaitingMin ??
        (policy ? Math.max(0, frozenMinutes - policy.freeMinutes) : 0),
      freeRemainingSec: 0,
      isPaidWaiting: false,
      waitingCharge,
      maxChargeReached,
      baseFare,
      estimatedTotalFare,
      policy,
    };
  }

  const isCancelled =
    statusUpper.startsWith('CANCELLED') ||
    statusUpper === 'NO_DRIVERS_FOUND' ||
    cancelledAtDate != null;

  if (isCancelled) {
    const endMs = cancelledAtDate ? cancelledAtDate.getTime() : nowMs;
    const elapsedSec =
      arrivedAtDate && endMs >= arrivedAtDate.getTime()
        ? Math.floor((endMs - arrivedAtDate.getTime()) / 1000)
        : 0;
    const waitingMinutes = Math.floor(elapsedSec / 60);
    const breakdown =
      policy && arrivedAtDate
        ? evaluateWaitingChargeBreakdown({
            waitingMinutes,
            freeWaitingMin: policy.freeMinutes,
            perWaitingMinute: policy.perMinute,
            waitingEnabled: policy.enabled,
            maxWaitingCharge: policy.maxCharge,
          })
        : null;
    const waitingCharge =
      persistedWaitCharge != null
        ? persistedWaitCharge
        : breakdown
          ? breakdown.waitingCharge
          : policy
            ? 0
            : null;
    return {
      status: arrivedAtDate ? 'STOPPED' : 'NOT_STARTED',
      arrivedAt: ride.arrivedAt ?? null,
      elapsedSec,
      waitingMinutes,
      billableWaitingMin: breakdown?.billableWaitingMin ?? 0,
      freeRemainingSec: 0,
      isPaidWaiting: false,
      waitingCharge,
      maxChargeReached: breakdown?.maxChargeReached ?? false,
      baseFare,
      estimatedTotalFare:
        fareTotal ??
        (baseFare != null && waitingCharge != null
          ? Math.round((baseFare + waitingCharge) * 100) / 100
          : baseFare),
      policy,
    };
  }

  const isWaitingAtPickup = statusUpper === 'DRIVER_ARRIVED' || arrivedAtDate != null;
  if (isWaitingAtPickup) {
    const elapsedSec = arrivedAtDate
      ? Math.max(0, Math.floor((nowMs - arrivedAtDate.getTime()) / 1000))
      : 0;
    const waitingMinutes = Math.floor(elapsedSec / 60);
    if (!policy) {
      return {
        status: 'POLICY_UNAVAILABLE',
        arrivedAt: ride.arrivedAt ?? null,
        elapsedSec,
        waitingMinutes,
        billableWaitingMin: 0,
        freeRemainingSec: 0,
        isPaidWaiting: false,
        waitingCharge: null,
        maxChargeReached: false,
        baseFare,
        estimatedTotalFare: baseFare,
        policy: null,
      };
    }
    if (!policy.enabled || policy.perMinute <= 0) {
      return {
        status: 'NO_CHARGE',
        arrivedAt: ride.arrivedAt ?? null,
        elapsedSec,
        waitingMinutes,
        billableWaitingMin: 0,
        freeRemainingSec: 0,
        isPaidWaiting: false,
        waitingCharge: 0,
        maxChargeReached: false,
        baseFare,
        estimatedTotalFare: baseFare,
        policy,
      };
    }
    const breakdown = evaluateWaitingChargeBreakdown({
      waitingMinutes,
      freeWaitingMin: policy.freeMinutes,
      perWaitingMinute: policy.perMinute,
      waitingEnabled: true,
      maxWaitingCharge: policy.maxCharge,
    });
    const freeTotalSec = policy.freeMinutes * 60;
    const freeRemainingSec = arrivedAtDate ? Math.max(0, freeTotalSec - elapsedSec) : freeTotalSec;
    const isPaidWaiting = arrivedAtDate != null && elapsedSec >= freeTotalSec;
    return {
      status: isPaidWaiting ? 'PAID_WAITING' : 'FREE_WAITING',
      arrivedAt: ride.arrivedAt ?? null,
      elapsedSec,
      waitingMinutes,
      billableWaitingMin: breakdown.billableWaitingMin,
      freeRemainingSec,
      isPaidWaiting,
      waitingCharge: breakdown.waitingCharge,
      maxChargeReached: breakdown.maxChargeReached,
      baseFare,
      estimatedTotalFare:
        baseFare != null ? Math.round((baseFare + breakdown.waitingCharge) * 100) / 100 : null,
      policy,
    };
  }

  return {
    status: 'NOT_STARTED',
    arrivedAt: ride.arrivedAt ?? null,
    elapsedSec: 0,
    waitingMinutes: 0,
    billableWaitingMin: 0,
    freeRemainingSec:
      policy && policy.enabled && policy.perMinute > 0 ? policy.freeMinutes * 60 : 0,
    isPaidWaiting: false,
    waitingCharge: policy ? 0 : null,
    maxChargeReached: false,
    baseFare,
    estimatedTotalFare: baseFare,
    policy,
  };
}

export function resolveRidePickupVerification(
  ride: Pick<RideInput, 'arrivedAt' | 'statusEvents'>,
  meta?: PickupVerificationRuntimeMeta | null,
): RidePickupVerificationView {
  const events = Array.isArray(ride.statusEvents) ? ride.statusEvents : [];
  let arrivalEvent: NonNullable<RideInput['statusEvents']>[number] | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i];
    if (evt?.toStatus === 'DRIVER_ARRIVED') {
      arrivalEvent = evt;
      break;
    }
  }

  // Without a durable DRIVER_ARRIVED status event we cannot distinguish standard geofenced arrival
  // from arrive-exception or admin override; never rely solely on PIN start or volatile metadata.
  if (!arrivalEvent) {
    return {
      verified: false,
      startedInPickupZone: null,
      status: 'UNKNOWN',
      method: 'UNKNOWN',
      verifiedAt: null,
      distanceMeters: null,
      exceptionReasonCode: null,
    };
  }

  const rawReason = typeof arrivalEvent.reason === 'string' ? arrivalEvent.reason.trim() : '';
  if (rawReason.startsWith('EXCEPTION:')) {
    const reasonParts = rawReason.slice('EXCEPTION:'.length).split(':');
    const reasonCode = reasonParts[0]?.trim() || meta?.exceptionReasonCode?.trim() || null;
    return {
      verified: false,
      startedInPickupZone: false,
      status: 'EXCEPTION',
      method: 'EXCEPTION',
      verifiedAt: ride.arrivedAt ?? arrivalEvent.createdAt ?? meta?.arrivalCheckedAt ?? null,
      distanceMeters: null,
      exceptionReasonCode: reasonCode,
    };
  }

  if (meta?.arrivalLocationChecked === false) {
    return {
      verified: false,
      startedInPickupZone: null,
      status: 'UNKNOWN',
      method: 'UNKNOWN',
      verifiedAt: ride.arrivedAt ?? arrivalEvent.createdAt ?? null,
      distanceMeters: null,
      exceptionReasonCode: null,
    };
  }

  const verifiedAt = ride.arrivedAt ?? arrivalEvent.createdAt ?? meta?.arrivalCheckedAt ?? null;
  const arrivalDist =
    typeof meta?.arrivalDistanceMeters === 'number' && Number.isFinite(meta.arrivalDistanceMeters)
      ? Math.max(0, Math.round(meta.arrivalDistanceMeters))
      : null;

  if (meta?.startInsidePickupZone === false) {
    const startDist =
      typeof meta.startDistanceMeters === 'number' && Number.isFinite(meta.startDistanceMeters)
        ? Math.max(0, Math.round(meta.startDistanceMeters))
        : null;
    return {
      verified: false,
      startedInPickupZone: false,
      status: 'OUTSIDE_ZONE',
      method: 'STANDARD_ARRIVAL',
      verifiedAt,
      distanceMeters: startDist ?? arrivalDist,
      exceptionReasonCode: null,
    };
  }

  return {
    verified: true,
    startedInPickupZone:
      typeof meta?.startInsidePickupZone === 'boolean' ? meta.startInsidePickupZone : null,
    status: 'VERIFIED',
    method: 'STANDARD_ARRIVAL',
    verifiedAt,
    distanceMeters: arrivalDist,
    exceptionReasonCode: null,
  };
}

export function toClientRideView(
  ride: RideInput | null | undefined,
  eta?: RideEtaSnapshot | null,
  media?: ClientRideMedia | null,
  audience: RideViewAudience = 'driver',
): Record<string, unknown> | null {
  if (!ride) return null;

  const isCustomer = audience === 'customer';
  const req = ride.request ?? null;
  const pickupLat = dec(req?.pickupLat);
  const pickupLng = dec(req?.pickupLng);
  const dropLat = dec(req?.dropLat);
  const dropLng = dec(req?.dropLng);
  const quotedFare = dec(req?.quotedFare);
  const boostAmount = dec(req?.boostAmount) ?? 0;
  const totalOffered = quotedFare != null ? quotedFare + boostAmount : null;
  const driver = driverDisplayProfile(ride.driver, media?.driverProfileImageUrl);
  const customer = customerDisplayProfile(ride.customer);
  const vehicleType = ride.vehicleType ?? ride.vehicle?.vehicleType ?? null;
  const stops = mapStops(req?.stops?.length ? req.stops : undefined, ride.stops);
  const remainingStops = stops.filter((s) => !s.visited);

  const routePlan =
    (ride as { routePlan?: { encodedPolyline?: string | null } | null }).routePlan ?? null;
  const bookingEncodedPolyline = routePlan?.encodedPolyline ?? null;
  let bookingRoutePath: Array<{ latitude: number; longitude: number }> | null = null;
  if (bookingEncodedPolyline) {
    try {
      const decoded = decodeEncodedPolyline(bookingEncodedPolyline);
      bookingRoutePath = decoded.map((p) => ({ latitude: p.latitude, longitude: p.longitude }));
    } catch {
      bookingRoutePath = null;
    }
  }
  const bookingRoute = {
    encodedPolyline: bookingEncodedPolyline,
    routePath: bookingRoutePath,
    available: bookingRoutePath != null && bookingRoutePath.length > 0,
  };

  const activeNavLeg = resolveActiveNavigationLegForRideStatus(ride.status);
  const preCheckTargetLat =
    activeNavLeg === 'PICKUP' ? pickupLat : activeNavLeg === 'DROP' ? dropLat : null;
  const preCheckTargetLng =
    activeNavLeg === 'PICKUP' ? pickupLng : activeNavLeg === 'DROP' ? dropLng : null;
  const etaLeg = eta ? (eta.legType ?? eta.destinationType) : null;
  const etaTargetMatches = (() => {
    if (!eta || activeNavLeg === null || preCheckTargetLat == null || preCheckTargetLng == null) {
      return false;
    }
    if (!eta.activeTarget) return true;
    if (
      activeNavLeg === 'PICKUP' &&
      Array.isArray(eta.activeTarget.waypoints) &&
      eta.activeTarget.waypoints.length > 0
    ) {
      return false;
    }
    const dLat = (eta.activeTarget.latitude - preCheckTargetLat) * 111_320;
    const dLng =
      (eta.activeTarget.longitude - preCheckTargetLng) *
      111_320 *
      Math.cos((preCheckTargetLat * Math.PI) / 180);
    return Math.hypot(dLat, dLng) <= 80;
  })();
  const matchingEta =
    eta &&
    activeNavLeg !== null &&
    (!eta.rideId || eta.rideId === ride.id) &&
    etaLeg === activeNavLeg &&
    etaTargetMatches &&
    (!ride.driverId || !eta.driverId || eta.driverId === ride.driverId)
      ? eta
      : null;

  const explicitDestinationVersion =
    typeof media?.destinationVersion === 'number' &&
    Number.isInteger(media.destinationVersion) &&
    media.destinationVersion >= 1
      ? media.destinationVersion
      : null;
  const resolvedDestinationVersion = matchingEta?.destinationVersion ?? explicitDestinationVersion;
  const destinationVersion = resolvedDestinationVersion ?? 1;

  const activeTarget =
    activeNavLeg === 'PICKUP' && pickupLat != null && pickupLng != null
      ? {
          legType: 'PICKUP' as const,
          destinationVersion,
          latitude: pickupLat,
          longitude: pickupLng,
          waypoints: [] as Array<{
            latitude: number;
            longitude: number;
            address?: string | null;
            sequence?: number | null;
          }>,
        }
      : activeNavLeg === 'DROP' && dropLat != null && dropLng != null
        ? {
            legType: 'DROP' as const,
            destinationVersion,
            latitude: dropLat,
            longitude: dropLng,
            waypoints: remainingStops
              .filter(
                (s): s is ClientStopView & { latitude: number; longitude: number } =>
                  s.latitude != null &&
                  s.longitude != null &&
                  Number.isFinite(s.latitude) &&
                  Number.isFinite(s.longitude) &&
                  !(s.latitude === 0 && s.longitude === 0),
              )
              .map((s) => ({
                sequence: s.sequence,
                latitude: s.latitude,
                longitude: s.longitude,
                address: s.address,
              })),
          }
        : null;

  const candidateOrigin =
    (matchingEta as { origin?: { latitude: number; longitude: number } | null } | null)?.origin ??
    null;
  let activeLegPath: Array<{ latitude: number; longitude: number }> | null =
    matchingEta?.routePath && matchingEta.routePath.length >= 2 ? matchingEta.routePath : null;
  if (!activeLegPath && matchingEta?.encodedPolyline) {
    try {
      const decoded = decodeEncodedPolyline(matchingEta.encodedPolyline);
      if (decoded.length >= 2) {
        activeLegPath = decoded.map((p) => ({ latitude: p.latitude, longitude: p.longitude }));
      }
    } catch {
      activeLegPath = null;
    }
  }
  if (activeLegPath && activeLegPath.length === 2) {
    const a = activeLegPath[0]!;
    const b = activeLegPath[1]!;
    const dLat = (b.latitude - a.latitude) * 111_320;
    const dLng =
      (b.longitude - a.longitude) *
      111_320 *
      Math.cos(((a.latitude + b.latitude) / 2) * (Math.PI / 180));
    if (Math.hypot(dLat, dLng) > 45) {
      activeLegPath = null;
    }
  }
  // Reject any polyline whose last coordinate clearly terminates at the opposite endpoint
  // (e.g. legacy pickup->drop geometry masquerading as TO_PICKUP).
  if (
    activeLegPath &&
    activeLegPath.length >= 2 &&
    activeNavLeg &&
    pickupLat != null &&
    pickupLng != null &&
    dropLat != null &&
    dropLng != null
  ) {
    const pairDistLat = (dropLat - pickupLat) * 111_320;
    const pairDistLng = (dropLng - pickupLng) * 111_320 * Math.cos((pickupLat * Math.PI) / 180);
    if (Math.hypot(pairDistLat, pairDistLng) > 250) {
      const lastPt = activeLegPath[activeLegPath.length - 1]!;
      const authLat = activeNavLeg === 'PICKUP' ? pickupLat : dropLat;
      const authLng = activeNavLeg === 'PICKUP' ? pickupLng : dropLng;
      const oppLat = activeNavLeg === 'PICKUP' ? dropLat : pickupLat;
      const oppLng = activeNavLeg === 'PICKUP' ? dropLng : pickupLng;
      const dAuth = Math.hypot(
        (lastPt.latitude - authLat) * 111_320,
        (lastPt.longitude - authLng) * 111_320 * Math.cos((authLat * Math.PI) / 180),
      );
      const dOpp = Math.hypot(
        (lastPt.latitude - oppLat) * 111_320,
        (lastPt.longitude - oppLng) * 111_320 * Math.cos((oppLat * Math.PI) / 180),
      );
      if (dOpp < 250 && dAuth > dOpp * 2 + 150) {
        activeLegPath = null;
      }
    }
  }
  const activeLegPolyline =
    activeLegPath && matchingEta?.encodedPolyline ? matchingEta.encodedPolyline : null;
  const navigationPhase = resolveNavigationPhase(ride.status);
  const activeRoute =
    activeNavLeg !== null
      ? {
          rideId: ride.id,
          driverId: ride.driverId ?? null,
          legType: activeNavLeg,
          navigationPhase,
          routeVersion: matchingEta?.routeVersion ?? null,
          destinationVersion,
          origin: candidateOrigin ?? activeLegPath?.[0] ?? null,
          activeTarget,
          encodedPolyline: activeLegPolyline,
          routePolyline: activeLegPolyline,
          routePath: activeLegPath,
          remainingMeters: matchingEta?.remainingDistanceMeters ?? null,
          remainingSeconds: matchingEta?.remainingDurationSeconds ?? null,
          available:
            Boolean(activeLegPolyline) || (activeLegPath != null && activeLegPath.length >= 2),
        }
      : null;

  // Legacy top-level routePath / encodedPolyline compatibility:
  // NEVER expose booking `pickup -> drop` geometry during PICKUP or waiting (`DRIVER_ARRIVED`).
  const statusUpper = String(ride.status ?? '').toUpperCase();
  const isPickupOrWaiting =
    statusUpper === 'ACCEPTED' ||
    statusUpper === 'DRIVER_ARRIVING' ||
    statusUpper === 'DRIVER_ARRIVED';
  const isTerminalRide =
    statusUpper === 'COMPLETED' ||
    statusUpper === 'CANCELLED_BY_CUSTOMER' ||
    statusUpper === 'CANCELLED_BY_DRIVER' ||
    statusUpper === 'CANCELLED_BY_SYSTEM' ||
    statusUpper === 'NO_DRIVERS_FOUND';
  const encodedPolyline = isPickupOrWaiting
    ? activeNavLeg === 'PICKUP'
      ? activeLegPolyline
      : null
    : activeNavLeg === 'DROP'
      ? activeLegPolyline
      : isTerminalRide
        ? bookingEncodedPolyline
        : null;
  const routePath = isPickupOrWaiting
    ? activeNavLeg === 'PICKUP'
      ? activeLegPath
      : null
    : activeNavLeg === 'DROP'
      ? activeLegPath
      : isTerminalRide
        ? bookingRoutePath
        : null;

  return {
    id: ride.id,
    rideCode: ride.rideCode,
    requestId: ride.requestId,
    customerId: ride.customerId,
    driverId: ride.driverId,
    vehicleId: ride.vehicleId,
    vehicleTypeId: ride.vehicleTypeId,
    status: ride.status,
    navigationPhase,
    serviceType: ride.serviceType ?? req?.serviceType ?? 'INSTANT',
    tripMode: ride.tripMode ?? req?.tripMode ?? null,
    returnAt: ride.returnAt ?? req?.returnAt ?? null,
    rentalPackageId: ride.rentalPackageId ?? req?.rentalPackageId ?? null,
    rentalPackage: presentRentalPackage(ride.rentalPackage ?? req?.rentalPackage),
    outstationRatePlanId: ride.outstationRatePlanId ?? req?.outstationRatePlanId ?? null,
    outstationRatePlan: presentOutstationPlan(ride.outstationRatePlan ?? req?.outstationRatePlan),
    paymentMethod: ride.paymentMethod,
    paymentStatus: ride.paymentStatus,
    cashConfirmationRequired: cashConfirmationRequired(),
    ...(() => {
      const normalizedPaymentStatus = String(ride.paymentStatus ?? 'PENDING').toUpperCase();
      const paymentStatusUnion = (
        normalizedPaymentStatus === 'PAID' ||
        normalizedPaymentStatus === 'AUTHORIZED' ||
        normalizedPaymentStatus === 'FAILED' ||
        normalizedPaymentStatus === 'REFUNDED'
          ? normalizedPaymentStatus
          : 'PENDING'
      ) as 'PENDING' | 'AUTHORIZED' | 'PAID' | 'FAILED' | 'REFUNDED';
      const attempts = Array.isArray(ride.payments)
        ? ride.payments.map((p) => ({ status: String(p.status ?? '') }))
        : paymentStatusUnion === 'PAID'
          ? [{ status: 'SUCCEEDED' }]
          : [];
      const fareObj = (ride.fare ?? null) as FareInput | null;
      const totalFareNum = dec(fareObj?.totalFare) ?? 0;
      const collection = projectCollectionState({
        paymentStatus: paymentStatusUnion,
        method: String(ride.paymentMethod ?? 'CASH'),
        attempts,
        totalFare: new Decimal(Number.isFinite(totalFareNum) ? totalFareNum : 0),
      });
      return {
        collectionState: collection.collectionState,
        amountOwed: collection.amountOwed.toNumber(),
      };
    })(),
    pickupAddress: ride.pickupAddress ?? req?.pickupAddress ?? null,
    dropAddress: ride.dropAddress ?? req?.dropAddress ?? null,
    pickupLat,
    pickupLng,
    dropLat,
    dropLng,
    passengerName: ride.passengerName ?? req?.passengerName ?? null,
    passengerPhone: ride.passengerPhone ?? req?.passengerPhone ?? null,
    pickupNotes: ride.pickupNotes ?? req?.pickupNotes ?? null,
    quotedFare,
    boostAmount,
    totalOffered,
    bookingRoute,
    activeRoute,
    ...(activeTarget ? { activeTarget } : {}),
    encodedPolyline,
    routePath,
    routeAvailable: routePath != null && routePath.length > 0,
    eta: matchingEta
      ? {
          destinationType: matchingEta.destinationType,
          remainingDistanceMeters: matchingEta.remainingDistanceMeters,
          remainingDurationSeconds: matchingEta.remainingDurationSeconds,
          providerName: matchingEta.providerName,
          stale: matchingEta.stale,
          computedAt: matchingEta.computedAt,
          ...(matchingEta.driverId ? { driverId: matchingEta.driverId } : {}),
          ...(matchingEta.legType ? { legType: matchingEta.legType } : {}),
          ...(matchingEta.routeVersion !== undefined
            ? { routeVersion: matchingEta.routeVersion }
            : {}),
          ...(matchingEta.destinationVersion !== undefined
            ? { destinationVersion: matchingEta.destinationVersion }
            : {}),
          ...(matchingEta.activeTarget ? { activeTarget: matchingEta.activeTarget } : {}),
          ...(matchingEta.encodedPolyline ? { encodedPolyline: matchingEta.encodedPolyline } : {}),
          ...(matchingEta.routePath && matchingEta.routePath.length >= 2
            ? { routePath: matchingEta.routePath }
            : {}),
          ...(matchingEta.source ? { source: matchingEta.source } : {}),
        }
      : null,
    ...(resolvedDestinationVersion != null
      ? { destinationVersion: resolvedDestinationVersion }
      : {}),
    stops,
    remainingStops,
    // The booked rule's waiting terms (with Rental/Outstation/snapshot fallbacks), so the apps show what completion will bill.
    waitingPolicy: resolveRideWaitingPolicy(req, ride),
    ...(() => {
      const waitingSummary = resolveAuthoritativeWaitingSummary(req, ride);
      return {
        waitTimeMin:
          waitingSummary.status === 'STOPPED'
            ? (ride.waitTimeMin ?? waitingSummary.waitingMinutes)
            : null,
        waiting: waitingSummary,
      };
    })(),
    pickupVerification: resolveRidePickupVerification(ride, media?.pickupVerificationMeta),
    timeline: ride.statusEvents
      ? ride.statusEvents.map((e) => ({
          id: e.id,
          fromStatus: e.fromStatus,
          toStatus: e.toStatus,
          actorType: e.actorType,
          reason: e.reason,
          createdAt: e.createdAt,
        }))
      : undefined,
    createdAt: ride.createdAt ?? null,
    acceptedAt: ride.acceptedAt,
    arrivedAt: ride.arrivedAt,
    dropoffArrivedAt: ride.dropoffArrivedAt ?? null,
    startedAt: ride.startedAt,
    completedAt: ride.completedAt,
    cancelledAt: ride.cancelledAt,
    actualDistanceKm: dec(ride.actualDistanceKm),
    actualDurationMin: ride.actualDurationMin ?? null,
    distanceKm: dec(ride.actualDistanceKm) ?? dec(req?.estimatedDistanceKm) ?? null,
    durationMin: ride.actualDurationMin ?? req?.estimatedDurationMin ?? null,
    ...(!isCustomer
      ? {
          driverPaymentModel: ride.driverPaymentModel ?? null,
          commissionAmount: dec(ride.commissionAmount),
          settledDriverEarning: (() => {
            if (!ride.fare) return null;
            const fareObj = ride.fare as FareInput;
            const baseEarning = dec(fareObj.driverEarning ?? fareObj.driverEarnings);
            if (baseEarning == null) return null;
            const comm = dec(fareObj.platformCommission) ?? 0;
            return ride.driverPaymentModel === 'SUBSCRIPTION'
              ? Math.round((baseEarning + comm) * 100) / 100
              : Math.round(baseEarning * 100) / 100;
          })(),
        }
      : {}),
    fare: ride.fare
      ? isCustomer
        ? toCustomerFareDto(ride.fare as FareInput)
        : toDriverFareDto(ride.fare as FareInput)
      : null,
    cancellation: ride.cancellation
      ? {
          id: ride.cancellation.id,
          cancelledBy: ride.cancellation.cancelledBy,
          reasonCode: ride.cancellation.reasonCode,
          reasonText: ride.cancellation.reasonText ?? null,
          cancelledAtStatus: ride.cancellation.cancelledAtStatus ?? null,
          cancellationFee: dec(ride.cancellation.cancellationFee),
          feeCharged: Boolean(ride.cancellation.feeCharged),
          feeStatus: ride.cancellation.feeStatus ?? 'WAIVED',
          policyId: ride.cancellation.policyId ?? null,
          policyVersion: ride.cancellation.policyVersion ?? null,
          ...(!isCustomer
            ? {
                driverCompensation: dec(ride.cancellation.driverCompensation),
              }
            : {}),
          createdAt: ride.cancellation.createdAt,
        }
      : null,
    driver,
    customer,
    vehicle: ride.vehicle
      ? {
          id: ride.vehicle.id,
          registrationNumber: ride.vehicle.registrationNumber,
          color: ride.vehicle.color,
          make: ride.vehicle.make,
          model: ride.vehicle.model,
        }
      : null,
    vehicleType: presentVehicleType(vehicleType, media),
    ...(ride.ratings !== undefined
      ? (() => {
          const actorRole = isCustomer ? 'CUSTOMER' : 'DRIVER';
          const myRatingRow = Array.isArray(ride.ratings)
            ? (ride.ratings.find((rt) => rt.ratedBy === actorRole) ?? null)
            : null;
          const customerRatingRow =
            isCustomer && Array.isArray(ride.ratings)
              ? (ride.ratings.find((rt) => !rt.ratedBy || rt.ratedBy === 'CUSTOMER') ?? null)
              : null;
          return {
            myRating: myRatingRow
              ? {
                  rating: myRatingRow.rating ?? null,
                  tags: Array.isArray(myRatingRow.tags) ? myRatingRow.tags : [],
                  comment: myRatingRow.comment ?? null,
                  createdAt: myRatingRow.createdAt ?? null,
                }
              : null,
            ...(isCustomer
              ? {
                  customerRating: customerRatingRow
                    ? { rated: true, rating: customerRatingRow.rating ?? null }
                    : { rated: false, rating: null },
                }
              : {}),
          };
        })()
      : {}),
    request: req
      ? {
          ...req,
          // Exposed once, normalised, as `waitingPolicy`.
          pricingRule: undefined,
          pricingSnapshot: undefined,
          serviceType: req.serviceType ?? ride.serviceType ?? 'INSTANT',
          tripMode: req.tripMode ?? ride.tripMode ?? null,
          returnAt: req.returnAt ?? ride.returnAt ?? null,
          rentalPackageId: req.rentalPackageId ?? ride.rentalPackageId ?? null,
          rentalPackage: presentRentalPackage(req.rentalPackage ?? ride.rentalPackage),
          outstationRatePlanId: req.outstationRatePlanId ?? ride.outstationRatePlanId ?? null,
          outstationRatePlan: presentOutstationPlan(
            req.outstationRatePlan ?? ride.outstationRatePlan,
          ),
          pickupLat,
          pickupLng,
          dropLat,
          dropLng,
          quotedFare,
          boostAmount,
          totalOffered,
          estimatedDistanceKm: dec(req.estimatedDistanceKm),
          estimatedDurationMin: req.estimatedDurationMin ?? null,
          passengerName: req.passengerName ?? null,
          passengerPhone: req.passengerPhone ?? null,
          pickupNotes: req.pickupNotes ?? null,
          stops: mapStops(req.stops),
          customer,
        }
      : null,
  };
}

export function toCustomerRideView(
  ride: RideInput | null | undefined,
  eta?: RideEtaSnapshot | null,
  media?: ClientRideMedia | null,
): Record<string, unknown> | null {
  return toClientRideView(ride, eta, media, 'customer');
}

export function toDriverRideView(
  ride: RideInput | null | undefined,
  eta?: RideEtaSnapshot | null,
  media?: ClientRideMedia | null,
): Record<string, unknown> | null {
  return toClientRideView(ride, eta, media, 'driver');
}

/**
 * Resolves ride-party-scoped media (signing stored driver profile photo file IDs
 * when file dependencies are injected) and returns the client ride view.
 */
export async function toClientRideViewWithMedia(
  ride: RideInput | null | undefined,
  eta?: RideEtaSnapshot | null,
  deps?: RideMediaDependencies,
  audience: RideViewAudience = 'driver',
): Promise<Record<string, unknown> | null> {
  if (!ride) return null;

  let driverProfileImageUrl: string | null = null;
  const photoRef = extractDriverPhotoRef(ride.driver);
  if (photoRef) {
    if (FILE_UUID_RE.test(photoRef) && deps?.fileRepository && deps?.fileStorageService) {
      try {
        const file = await deps.fileRepository.findReadable(photoRef);
        if (file?.storageKey) {
          const signed = await deps.fileStorageService.signDownload({
            key: file.storageKey,
            ttlSeconds: DRIVER_PHOTO_TTL_SECONDS,
            contentType: file.contentType || 'image/jpeg',
            disposition: 'inline',
            fileName: file.fileName || 'driver-profile.jpg',
          });
          driverProfileImageUrl = signed.url;
        }
      } catch (err) {
        logger.warn({ err, rideId: ride.id }, '[rides] failed to sign driver profile photo');
      }
    } else {
      driverProfileImageUrl = resolveSafeClientImageUrl(photoRef);
    }
  }

  return toClientRideView(
    ride,
    eta,
    {
      driverProfileImageUrl,
      pickupVerificationMeta: deps?.pickupVerificationMeta ?? null,
      destinationVersion: deps?.destinationVersion ?? null,
    },
    audience,
  );
}

/** Shape a RideRequest row for the customer app (active search / resume). */
export function toClientRequestView(
  req:
    | (RideRequestInput & {
        id: string;
        status?: string | null;
        createdAt?: Date | string | null;
        expiresAt?: Date | string | null;
        scheduledFor?: Date | string | null;
      })
    | null
    | undefined,
  offerStats?: {
    offersSent?: number;
    offersRejected?: number;
    driversNotified?: number;
    driversRejected?: number;
  } | null,
): Record<string, unknown> | null {
  if (!req?.id) return null;
  const quoted = dec(req.quotedFare);
  const boost = dec(req.boostAmount) ?? 0;
  const notified = offerStats?.driversNotified ?? offerStats?.offersSent;
  const rejected = offerStats?.driversRejected ?? offerStats?.offersRejected;
  return {
    id: req.id,
    customerId: req.customerId ?? null,
    status: req.status ?? null,
    serviceType: req.serviceType ?? 'INSTANT',
    tripMode: req.tripMode ?? null,
    returnAt: req.returnAt ?? null,
    rentalPackageId: req.rentalPackageId ?? null,
    rentalPackage: presentRentalPackage(req.rentalPackage),
    outstationRatePlanId: req.outstationRatePlanId ?? null,
    outstationRatePlan: presentOutstationPlan(req.outstationRatePlan),
    vehicleTypeId: req.vehicleTypeId ?? null,
    pickupLat: dec(req.pickupLat),
    pickupLng: dec(req.pickupLng),
    dropLat: dec(req.dropLat),
    dropLng: dec(req.dropLng),
    pickupAddress: req.pickupAddress ?? null,
    dropAddress: req.dropAddress ?? null,
    quotedFare: quoted,
    boostAmount: boost,
    totalOffered: quoted != null ? quoted + boost : null,
    paymentMethod: req.paymentMethod ?? null,
    estimatedDistanceKm: dec(req.estimatedDistanceKm),
    estimatedDurationMin: req.estimatedDurationMin ?? null,
    createdAt: req.createdAt ?? null,
    expiresAt: req.expiresAt ?? null,
    scheduledFor: req.scheduledFor ?? null,
    ...(notified != null
      ? {
          driversNotified: notified,
          offersSent: notified,
        }
      : {}),
    ...(rejected != null
      ? {
          driversRejected: rejected,
          offersRejected: rejected,
        }
      : {}),
  };
}

export function toClientOfferView(
  offer: OfferInput,
  customerById: Map<
    string,
    {
      firstName: string | null;
      lastName: string | null;
      gender?: string | null;
      avgRating?: unknown;
      totalRatings?: number | null | undefined;
    }
  >,
  estimatedEarning: number | null = null,
): Record<string, unknown> {
  const req = offer.request ?? {};
  const customerId = req.customerId;
  const profile = customerId ? customerById.get(customerId) : undefined;
  const customer = customerId
    ? {
        id: customerId,
        profile: {
          firstName: profile?.firstName ?? null,
          lastName: profile?.lastName ?? null,
          gender: profileGender(profile?.gender),
        },
        ...riderRating(profile),
      }
    : null;
  const quotedFare = dec(req.quotedFare);
  const boostAmount = dec(req.boostAmount);
  const totalOffered = quotedFare != null ? quotedFare + (boostAmount ?? 0) : null;

  return {
    id: offer.id,
    requestId: offer.requestId,
    driverId: offer.driverId,
    response: offer.response,
    expiresAt: offer.expiresAt,
    driverDistanceM: offer.driverDistanceM,
    driverEtaSeconds: offer.driverEtaSeconds,
    offeredAt: offer.offeredAt,
    estimatedDriverEarning: estimatedEarning,
    request: {
      id: req.id,
      customerId,
      serviceType: req.serviceType ?? 'INSTANT',
      tripMode: req.tripMode ?? null,
      returnAt: req.returnAt ?? null,
      rentalPackageId: req.rentalPackageId ?? null,
      rentalPackage: presentRentalPackage(req.rentalPackage),
      outstationRatePlanId: req.outstationRatePlanId ?? null,
      outstationRatePlan: presentOutstationPlan(req.outstationRatePlan),
      pickupAddress: req.pickupAddress,
      dropAddress: req.dropAddress,
      pickupLat: dec(req.pickupLat),
      pickupLng: dec(req.pickupLng),
      dropLat: dec(req.dropLat),
      dropLng: dec(req.dropLng),
      quotedFare,
      boostAmount,
      totalOffered,
      paymentMethod: req.paymentMethod,
      estimatedDistanceKm: dec(req.estimatedDistanceKm),
      estimatedDurationMin: req.estimatedDurationMin,
      vehicleTypeId: req.vehicleTypeId,
      vehicleType: presentVehicleType(req.vehicleType),
      passengerName: req.passengerName ?? null,
      passengerPhone: req.passengerPhone ?? null,
      pickupNotes: req.pickupNotes ?? null,
      stops: mapStops(req.stops),
      customer,
    },
  };
}
