import type { ProviderClient } from '@core/database/index.js';
import { GeographicCoverageService } from '@modules/location';
import type { OutstationRatePlan, OutstationTripMode } from '../../../generated/prisma/index.js';

export type OutstationPlanWithVehicle = OutstationRatePlan & {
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
};

export interface FindBestOutstationPlansParams {
  vehicleTypeIds: readonly string[];
  cityCode?: string | undefined;
  pickupLat?: number | undefined;
  pickupLng?: number | undefined;
  tripMode?: OutstationTripMode | undefined;
  destinationText?: string | undefined;
}

export class OutstationPlanRepository {
  constructor(
    private readonly db: { client: ProviderClient },
    private readonly geographicCoverageService: GeographicCoverageService,
  ) {}

  async findPlanById(id: string): Promise<OutstationRatePlan | null> {
    return this.db.client.outstationRatePlan.findUnique({ where: { id } });
  }

  async findActivePlansWithVehicle(params?: {
    cityCode?: string | undefined;
    tripMode?: OutstationTripMode | undefined;
  }): Promise<OutstationPlanWithVehicle[]> {
    const rawCity = params?.cityCode?.trim().toUpperCase();
    const cityFilter = rawCity && rawCity !== 'GLOBAL' ? { in: [rawCity, 'GLOBAL'] } : undefined;

    return this.db.client.outstationRatePlan.findMany({
      where: {
        isActive: true,
        ...(cityFilter ? { originCityCode: cityFilter } : {}),
        ...(params?.tripMode === 'ONE_WAY' ? { oneWayEnabled: true } : {}),
        ...(params?.tripMode === 'ROUND_TRIP' ? { roundTripEnabled: true } : {}),
        vehicleType: { isActive: true },
      },
      orderBy: [{ displayOrder: 'asc' }, { originCityCode: 'desc' }, { updatedAt: 'desc' }],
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
    });
  }

  /**
   * Resolves winning active `OutstationRatePlan` per vehicle type for a pickup point:
   * city (smallest zone -> city-wide) before GLOBAL, and named destination corridor
   * before generic catch-all within each scope.
   */
  async findBestActivePlansForPoint(
    params: FindBestOutstationPlansParams,
  ): Promise<Map<string, OutstationRatePlan>> {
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

    const candidates = await this.db.client.outstationRatePlan.findMany({
      where: {
        vehicleTypeId: { in: [...params.vehicleTypeIds] },
        originCityCode: { in: cityCodes },
        isActive: true,
        ...(params.tripMode === 'ONE_WAY' ? { oneWayEnabled: true } : {}),
        ...(params.tripMode === 'ROUND_TRIP' ? { roundTripEnabled: true } : {}),
      },
      orderBy: [{ displayOrder: 'asc' }, { updatedAt: 'desc' }],
    });

    const destNeedle = params.destinationText?.trim().toLowerCase() || '';
    const resolved = new Map<string, OutstationRatePlan>();

    for (const vehicleTypeId of params.vehicleTypeIds) {
      const mine = candidates.filter((row) => row.vehicleTypeId === vehicleTypeId);
      const match = this.pickByPrecedence(mine, cityCodes, resolvedZoneIds, destNeedle);
      if (match) resolved.set(vehicleTypeId, match);
    }
    return resolved;
  }

  async findBestActivePlan(params: {
    vehicleTypeId: string;
    cityCode?: string | undefined;
    pickupLat?: number | undefined;
    pickupLng?: number | undefined;
    tripMode?: OutstationTripMode | undefined;
    destinationText?: string | undefined;
  }): Promise<OutstationRatePlan | null> {
    const map = await this.findBestActivePlansForPoint({
      vehicleTypeIds: [params.vehicleTypeId],
      cityCode: params.cityCode,
      pickupLat: params.pickupLat,
      pickupLng: params.pickupLng,
      tripMode: params.tripMode,
      destinationText: params.destinationText,
    });
    return map.get(params.vehicleTypeId) ?? null;
  }

  private pickByPrecedence(
    plans: readonly OutstationRatePlan[],
    cityCodes: readonly string[],
    resolvedZoneIds: readonly string[],
    destNeedle: string,
  ): OutstationRatePlan | null {
    const matchesDest = (plan: OutstationRatePlan): boolean => {
      if (!plan.destinationCityName || !destNeedle) return false;
      const needle = plan.destinationCityName.trim().toLowerCase();
      return needle.length > 0 && destNeedle.includes(needle);
    };

    for (const cityCode of cityCodes) {
      const inCity = plans.filter((row) => row.originCityCode === cityCode);
      for (const zoneId of resolvedZoneIds) {
        if (destNeedle) {
          const corridorZone = inCity.find(
            (row) => (row.serviceZoneId ?? null) === zoneId && matchesDest(row),
          );
          if (corridorZone) return corridorZone;
        }
        const defaultZone = inCity.find(
          (row) => (row.serviceZoneId ?? null) === zoneId && !row.destinationCityName,
        );
        if (defaultZone) return defaultZone;
      }

      if (destNeedle) {
        const corridorCity = inCity.find(
          (row) => (row.serviceZoneId ?? null) === null && matchesDest(row),
        );
        if (corridorCity) return corridorCity;
      }

      const defaultCity = inCity.find(
        (row) => (row.serviceZoneId ?? null) === null && !row.destinationCityName,
      );
      if (defaultCity) return defaultCity;
    }

    return null;
  }
}
