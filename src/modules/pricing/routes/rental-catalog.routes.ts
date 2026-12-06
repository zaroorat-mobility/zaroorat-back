import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { errorEnvelope, isCodedError } from '@core/errors/envelope.js';
import type { GeographicCoverageService } from '@modules/location';
import type { RentalPackageRepository } from '../repositories/rental-package.repository.js';
import type { PricingService } from '../services/pricing.service.js';

const catalogQuerySchema = z.object({
  cityCode: z.string().trim().min(1).max(40).optional(),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
});

function toDecNum(value: { toString(): string } | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === 'number' ? value : Number(value.toString());
}

function resolveVehicleImage(vt: {
  imageFileId: string | null;
  imageUrl: string | null;
  icon: string | null;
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

function handleRentalCatalogError(err: unknown, req: FastifyRequest, reply: FastifyReply): void {
  if (err instanceof ZodError) {
    reply.status(400).send(
      errorEnvelope('VALIDATION', 'Invalid rental catalog query', req.id, {
        details: err.issues,
      }),
    );
    return;
  }
  if (isCodedError(err) && (err.statusCode < 500 || err.statusCode === 503)) {
    reply.status(err.statusCode).send(errorEnvelope(err.code, err.message, req.id));
    return;
  }
  req.log.error({ err }, '[rentals-catalog] unhandled error');
  reply.status(500).send(errorEnvelope('INTERNAL', 'Failed to load rental packages', req.id));
}

export async function rentalCatalogRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.setErrorHandler(handleRentalCatalogError);
  const { container } = await import('@core/di.js');
  const rentalRepo = container.resolve<RentalPackageRepository>('rentalPackageRepository');
  const pricingService = container.resolve<PricingService>('pricingService');
  const geographicCoverageService = container.resolve<GeographicCoverageService>(
    'geographicCoverageService',
  );

  const listPackagesHandler = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const query = catalogQuerySchema.parse(req.query ?? {});
    let resolvedCityCode = query.cityCode?.trim().toUpperCase();

    if (query.lat != null && query.lng != null) {
      const city = await geographicCoverageService.resolveCityAtPoint(query.lat, query.lng);
      if (city?.code) {
        resolvedCityCode = city.code;
      }
    }

    const rawPackages = await rentalRepo.findActivePackages({
      cityCode: resolvedCityCode,
    });

    const packages = [];
    for (const pkg of rawPackages) {
      const activeVehicleTypes = new Map(
        pkg.fares.map((f) => [f.vehicleType.id, f.vehicleType] as const),
      );
      const vehicleTypeIds = Array.from(activeVehicleTypes.keys());
      if (vehicleTypeIds.length === 0) continue;

      const resolvedFares = await rentalRepo.findBestActiveFaresForPoint({
        packageId: pkg.id,
        vehicleTypeIds,
        cityCode: resolvedCityCode,
        pickupLat: query.lat,
        pickupLng: query.lng,
      });

      const vehicles = Array.from(resolvedFares.entries())
        .map(([vtId, fare]) => {
          const vt = activeVehicleTypes.get(vtId);
          if (!vt) return null;
          const card = pricingService.rentalCardFor(pkg, fare);
          const quote = pricingService.calculateRentalFareQuote({ rentalCard: card });
          return {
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
            packageBaseFare: toDecNum(fare.packageBaseFare),
            extraKmRate: toDecNum(fare.extraKmRate),
            extraMinuteRate: toDecNum(fare.extraMinuteRate),
            estimatedTotalFare: quote.totalFare,
            taxAmount: quote.taxAmount,
            platformFee: quote.platformFee,
            currency: fare.currency,
          };
        })
        .filter((v): v is NonNullable<typeof v> => v !== null)
        .sort(
          (a, b) => a.estimatedTotalFare - b.estimatedTotalFare || a.displayOrder - b.displayOrder,
        );

      if (vehicles.length === 0) continue;

      packages.push({
        id: pkg.id,
        code: pkg.code,
        name: pkg.name,
        description: pkg.description,
        cityCode: pkg.cityCode,
        durationMinutes: pkg.durationMinutes,
        includedKm: toDecNum(pkg.includedKm),
        displayOrder: pkg.displayOrder,
        startingFare: vehicles[0]?.estimatedTotalFare ?? 0,
        startingBaseFare: vehicles[0]?.packageBaseFare ?? 0,
        currency: vehicles[0]?.currency ?? 'INR',
        vehicles,
      });
    }

    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    reply.send({
      data: {
        cityCode: resolvedCityCode ?? 'GLOBAL',
        packages,
      },
    });
  };

  fastify.get('/packages', { config: { public: true } }, listPackagesHandler);
  fastify.get('/packages/', { config: { public: true } }, listPackagesHandler);
}
