import { asClass, asFunction, AwilixContainer } from 'awilix';
import { GeoMetrics, GeographicMetrics } from './metrics/location.metrics.js';
import {
  H3Provider,
  PostgisProvider,
  RedisGeoProvider,
  GoogleMapsProvider,
} from './providers/index.js';
import {
  CoordinateService,
  DistanceService,
  NearbyDriverService,
  GeoService,
} from './core-services/index.js';
import { GeographicCoverageService, MapProviderService } from './business-services/index.js';
import { MapsController } from './controllers/maps.controller.js';
import { RideLocationHistoryService } from './services/ride-location-history.service.js';
import { RideEtaService } from './services/ride-eta.service.js';
import type { MapProvider } from './types/map-provider.types.js';

// Public API — all consumers import from '@modules/location'
export * from './providers/index.js';
export * from './core-services/index.js';
export * from './business-services/index.js';
export * from './schemas/index.js';
export * from './metrics/index.js';
export * from './errors/index.js';
export * from './constants/index.js';
export * from './types/index.js';
export * from './utils/index.js';

export function registerLocationModule(container: AwilixContainer): void {
  container.register({
    // Metrics
    geoMetrics: asClass(GeoMetrics).singleton(),
    geographicMetrics: asClass(GeographicMetrics).singleton(),

    // Infrastructure & Datastore Providers
    h3Provider: asClass(H3Provider).singleton(),
    postgisProvider: asClass(PostgisProvider).singleton(),
    redisGeoProvider: asClass(RedisGeoProvider).singleton(),

    // External Map Provider (Google Maps Only)
    googleMapsProvider: asFunction(() => {
      const apiKey = process.env.GOOGLE_MAPS_API_KEY ?? '';
      const baseUrl = process.env.GOOGLE_MAPS_BASE_URL;
      return new GoogleMapsProvider({ apiKey, ...(baseUrl ? { baseUrl } : {}) });
    }).singleton(),

    // Unified map provider service — Google Maps active exclusively
    //
    // The parameters must stay positional and named exactly as registered:
    // the container runs in `InjectionMode.CLASSIC`, which injects by reading the
    // factory's parameter names.
    mapProviderService: asFunction(
      function mapProviderServiceFactory(googleMapsProvider, systemSettingService, redisService) {
        const providerMap: Record<string, MapProvider> = {
          google: googleMapsProvider,
        };

        return new MapProviderService({
          primaryProvider: googleMapsProvider,
          providersRegistry: providerMap,
          systemSettingService,
          redisService,
        });
      },
    ).singleton(),

    // Core services
    coordinateService: asClass(CoordinateService).singleton(),
    distanceService: asClass(DistanceService).singleton(),
    nearbyDriverService: asClass(NearbyDriverService).singleton(),
    geoService: asClass(GeoService)
      .singleton()
      .inject((c) => ({
        coordinates: c.resolve('coordinateService'),
        distance: c.resolve('distanceService'),
        nearby: c.resolve('nearbyDriverService'),
      })),

    // Business services
    geographicCoverageService: asClass(GeographicCoverageService).singleton(),
    rideLocationHistoryService: asClass(RideLocationHistoryService).singleton(),
    rideEtaService: asClass(RideEtaService)
      .singleton()
      .inject((c) => ({
        mapProviderService: c.resolve('mapProviderService'),
        redisService: c.resolve('redisService'),
      })),
    mapsController: asClass(MapsController).singleton(),
  });
}
