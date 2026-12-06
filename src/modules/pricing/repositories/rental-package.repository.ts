import type { ProviderClient } from '@core/database/index.js';
import { GeographicCoverageService } from '@modules/location';
import type { RentalPackage, RentalPackageFare } from '../../../generated/prisma/index.js';

export type RentalPackageWithFares = RentalPackage & {
  fares: Array<
    RentalPackageFare & {
      vehicleType: {
        id: string;
        code: string;
        name: string;
        category: string;
        hasAc: boolean;
        badge: string | null;
        icon: string | null;
        imageUrl: string | null;
        imageFileId: string | null;
        displayOrder: number;
        passengerCapacity: number | null;
        luggageCapacity: number | null;
        isActive: boolean;
      };
    }
  >;
};

export interface FindBestRentalFaresParams {
  packageId: string;
  vehicleTypeIds: readonly string[];
  cityCode?: string | undefined;
  pickupLat?: number | undefined;
  pickupLng?: number | undefined;
}

export class RentalPackageRepository {
  constructor(
    private readonly db: { client: ProviderClient },
    private readonly geographicCoverageService: GeographicCoverageService,
  ) {}

  async findPackageById(id: string): Promise<RentalPackage | null> {
    return this.db.client.rentalPackage.findUnique({ where: { id } });
  }

  async findActivePackages(params?: {
    cityCode?: string | undefined;
  }): Promise<RentalPackageWithFares[]> {
    const rawCity = params?.cityCode?.trim().toUpperCase();
    const cityFilter = rawCity && rawCity !== 'GLOBAL' ? { in: [rawCity, 'GLOBAL'] } : undefined;

    return this.db.client.rentalPackage.findMany({
      where: {
        isActive: true,
        ...(cityFilter ? { cityCode: cityFilter } : {}),
      },
      orderBy: [{ displayOrder: 'asc' }, { durationMinutes: 'asc' }, { includedKm: 'asc' }],
      include: {
        fares: {
          where: {
            isActive: true,
            ...(cityFilter ? { cityCode: cityFilter } : {}),
            vehicleType: { isActive: true },
          },
          include: {
            vehicleType: {
              select: {
                id: true,
                code: true,
                name: true,
                category: true,
                hasAc: true,
                badge: true,
                icon: true,
                imageUrl: true,
                imageFileId: true,
                displayOrder: true,
                passengerCapacity: true,
                luggageCapacity: true,
                isActive: true,
              },
            },
          },
          orderBy: [{ cityCode: 'desc' }, { createdAt: 'desc' }],
        },
      },
    });
  }

  /**
   * Resolves the winning active `RentalPackageFare` per vehicle type using the
   * same city + smallest-service-zone precedence ladder as `PricingRuleRepository`.
   */
  async findBestActiveFaresForPoint(
    params: FindBestRentalFaresParams,
  ): Promise<Map<string, RentalPackageFare>> {
    if (params.vehicleTypeIds.length === 0) return new Map();

    let resolvedZoneIds: string[] = [];
    if (
      params.cityCode &&
      params.cityCode !== 'GLOBAL' &&
      params.pickupLat != null &&
      params.pickupLng != null
    ) {
      resolvedZoneIds = await this.geographicCoverageService.resolveServiceZoneIdsAtPoint(
        params.cityCode,
        params.pickupLat,
        params.pickupLng,
      );
    }

    const cityCodes =
      params.cityCode && params.cityCode !== 'GLOBAL' ? [params.cityCode, 'GLOBAL'] : ['GLOBAL'];

    const candidates = await this.db.client.rentalPackageFare.findMany({
      where: {
        packageId: params.packageId,
        vehicleTypeId: { in: [...params.vehicleTypeIds] },
        cityCode: { in: cityCodes },
        isActive: true,
      },
      orderBy: { updatedAt: 'desc' },
    });

    const resolved = new Map<string, RentalPackageFare>();
    for (const vehicleTypeId of params.vehicleTypeIds) {
      const mine = candidates.filter((row) => row.vehicleTypeId === vehicleTypeId);
      const match = this.pickByPrecedence(mine, cityCodes, resolvedZoneIds);
      if (match) resolved.set(vehicleTypeId, match);
    }
    return resolved;
  }

  async findBestActiveFare(params: {
    packageId: string;
    vehicleTypeId: string;
    cityCode?: string | undefined;
    pickupLat?: number | undefined;
    pickupLng?: number | undefined;
  }): Promise<RentalPackageFare | null> {
    const map = await this.findBestActiveFaresForPoint({
      packageId: params.packageId,
      vehicleTypeIds: [params.vehicleTypeId],
      cityCode: params.cityCode,
      pickupLat: params.pickupLat,
      pickupLng: params.pickupLng,
    });
    return map.get(params.vehicleTypeId) ?? null;
  }

  private pickByPrecedence(
    fares: readonly RentalPackageFare[],
    cityCodes: readonly string[],
    resolvedZoneIds: readonly string[],
  ): RentalPackageFare | null {
    for (const cityCode of cityCodes) {
      const inCity = fares.filter((row) => row.cityCode === cityCode);
      for (const zoneId of resolvedZoneIds) {
        const zoned = inCity.find((row) => row.serviceZoneId === zoneId);
        if (zoned) return zoned;
      }
      const cityWide = inCity.find((row) => row.serviceZoneId == null);
      if (cityWide) return cityWide;
    }
    return null;
  }
}
