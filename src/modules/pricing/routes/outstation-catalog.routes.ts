import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { errorEnvelope, isCodedError } from '@core/errors/envelope.js';
import type { GeographicCoverageService } from '@modules/location';
import type { OutstationPlanRepository } from '../repositories/outstation-plan.repository.js';
import type { PricingService } from '../services/pricing.service.js';

const catalogQuerySchema = z.object({
  cityCode: z.string().trim().min(1).max(40).optional(),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  tripMode: z.enum(['ONE_WAY', 'ROUND_TRIP', 'one_way', 'round_trip']).optional(),
});

function toDecNum(value: { toString(): string } | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === 'number' ? value : Number(value.toString());
}

function resolveVehicleImage(vt: {
  imageFileId: string | null;
  imageUrl: string | null;
}): string | null {
  if (vt.imageFileId) {
    return `/api/v1/vehicle-types/images/${vt.imageFileId}`;
  }
  const direct = vt.imageUrl?.trim();
  if (direct && !direct.includes('X-Amz-Signature=')) {
    return direct;
  }
  return null;
}

function handleOutstationCatalogError(
  err: unknown,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  if (err instanceof ZodError) {
    reply.status(400).send(
      errorEnvelope('VALIDATION', 'Invalid outstation catalog query', req.id, {
        details: err.issues,
      }),
    );
    return;
  }
  if (isCodedError(err) && (err.statusCode < 500 || err.statusCode === 503)) {
    reply.status(err.statusCode).send(errorEnvelope(err.code, err.message, req.id));
    return;
  }
  req.log.error({ err }, '[outstation-catalog] unhandled error');
  reply.status(500).send(errorEnvelope('INTERNAL', 'Failed to load outstation plans', req.id));
}

export async function outstationCatalogRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.setErrorHandler(handleOutstationCatalogError);
  const { container } = await import('@core/di.js');
  const outstationRepo = container.resolve<OutstationPlanRepository>('outstationPlanRepository');
  const pricingService = container.resolve<PricingService>('pricingService');
  const geographicCoverageService = container.resolve<GeographicCoverageService>(
    'geographicCoverageService',
  );

  const listPlansHandler = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const query = catalogQuerySchema.parse(req.query ?? {});
    let resolvedCityCode = query.cityCode?.trim().toUpperCase();
    const tripMode = query.tripMode
      ? (query.tripMode.toUpperCase() as 'ONE_WAY' | 'ROUND_TRIP')
      : undefined;

    if (query.lat != null && query.lng != null) {
      const city = await geographicCoverageService.resolveCityAtPoint(query.lat, query.lng);
      if (city?.code) {
        resolvedCityCode = city.code;
      }
    }

    const rawPlans = await outstationRepo.findActivePlansWithVehicle({
      cityCode: resolvedCityCode,
      tripMode,
    });

    const vehicleByType = new Map(rawPlans.map((p) => [p.vehicleType.id, p.vehicleType] as const));
    const vehicleTypeIds = Array.from(vehicleByType.keys());
    const resolvedPlans =
      vehicleTypeIds.length > 0
        ? await outstationRepo.findBestActivePlansForPoint({
            vehicleTypeIds,
            cityCode: resolvedCityCode,
            pickupLat: query.lat,
            pickupLng: query.lng,
            tripMode,
          })
        : new Map();

    const vehicles = Array.from(resolvedPlans.entries())
      .map(([vtId, plan]) => {
        const vt = vehicleByType.get(vtId);
        if (!vt) return null;
        const card = pricingService.outstationCardFor(plan);
        return {
          planId: plan.id,
          planCode: plan.code,
          planName: plan.name,
          description: plan.description,
          originCityCode: plan.originCityCode,
          destinationCityName: plan.destinationCityName ?? null,
          vehicleTypeId: vt.id,
          vehicleTypeCode: vt.code,
          vehicleTypeName: vt.name,
          category: vt.category,
          hasAc: vt.hasAc,
          badge: vt.badge,
          icon: vt.icon,
          imageUrl: resolveVehicleImage(vt),
          displayOrder: vt.displayOrder,
          passengerCapacity: vt.passengerCapacity,
          luggageCapacity: vt.luggageCapacity,
          oneWayEnabled: card.oneWayEnabled,
          roundTripEnabled: card.roundTripEnabled,
          minTripDistanceKm: toDecNum(plan.minTripDistanceKm),
          minOneWayKm: card.minOneWayKm,
          oneWayBaseFare: card.oneWayBaseFare,
          oneWayPerKmRate: card.oneWayPerKmRate,
          oneWayReturnFactor: card.oneWayReturnFactor,
          oneWayDriverAllowance: card.oneWayDriverAllowance,
          minDailyKm: card.minDailyKm,
          roundTripPerKmRate: card.roundTripPerKmRate,
          driverAllowancePerDay: card.driverAllowancePerDay,
          nightHaltAllowance: card.nightHaltAllowance,
          tollIncluded: card.tollIncluded,
          statePermitNote: card.statePermitNote,
          currency: plan.currency,
        };
      })
      .filter((v): v is NonNullable<typeof v> => v !== null)
      .sort(
        (a, b) => a.roundTripPerKmRate - b.roundTripPerKmRate || a.displayOrder - b.displayOrder,
      );

    const corridors = Array.from(
      new Set(
        rawPlans
          .map((p) => p.destinationCityName?.trim())
          .filter((name): name is string => Boolean(name)),
      ),
    );

    reply.header('Cache-Control', 'no-store');
    reply.send({
      data: {
        cityCode: resolvedCityCode ?? 'GLOBAL',
        corridors,
        vehicles,
      },
    });
  };

  fastify.get('/plans', { config: { public: true } }, listPlansHandler);
  fastify.get('/plans/', { config: { public: true } }, listPlansHandler);
}
