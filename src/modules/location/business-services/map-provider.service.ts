import { logger } from '@shared/logger/index.js';
import type { Coordinate } from '../types/geo.types.js';
import type {
  AutocompleteResult,
  ForwardGeocodeResult,
  MapProvider,
  MapProviderOptions,
  MatrixResult,
  PlaceDetailsResult,
  ReverseGeocodeResult,
  RoutingResult,
} from '../types/map-provider.types.js';
import {
  MapProviderAuthError,
  MapProviderQuotaError,
  MapProviderTimeoutError,
  RoutingProviderUnavailableError,
} from '../errors/location.errors.js';
import type { SystemSettingService } from '@modules/admin/system-settings/services/system-setting.service.js';
import type { RedisService } from '@core/cache';
import { GoogleMapsProvider } from '../providers/google-maps.provider.js';
import { isTimeoutError, ProviderHttpError } from '../../../integrations/provider-http-error.js';
import { isOfflineRoutingEnabled } from '../utils/offline-route.js';
import type { MapCapability, MapResultMeta } from '../types/map-capabilities.types.js';
import { resolveMapCredential } from '@modules/admin/system-settings/map/constants/map-settings.constants.js';
import type { MapProviderName } from '@modules/admin/system-settings/map/types/map-settings.types.js';
import {
  buildMapSettingsFromEnv,
  resolveMapPolicyFromSettings,
  type CachedMapSettings,
} from './map-policy-resolver.js';

export interface MapProviderServiceOptions {
  primaryProvider?: MapProvider;
  providersRegistry?: Record<string, MapProvider>;
  systemSettingService?: SystemSettingService;
  redisService?: RedisService;
}

const CACHE_KEY = 'geo:settings:maps';

function attachMeta<T extends { providerName: string; meta?: MapResultMeta }>(
  result: T,
  meta: MapResultMeta,
): T {
  return { ...result, meta };
}

export class MapProviderService {
  private readonly staticProviders: MapProvider[];
  private readonly registry: Record<string, MapProvider>;
  private readonly providerCredentials: Record<string, string> = {};
  private readonly systemSettingService?: SystemSettingService | undefined;
  private readonly redisService?: RedisService | undefined;
  private offlineRoutingWarned = false;

  constructor(options: MapProviderServiceOptions) {
    const staticList = options.primaryProvider ? [options.primaryProvider] : [];
    this.staticProviders = staticList.filter((p) => p && p.isConfigured());
    this.registry = options.providersRegistry ?? {};
    if (options.primaryProvider) {
      this.registry[options.primaryProvider.providerName] = options.primaryProvider;
    }
    this.systemSettingService = options.systemSettingService;
    this.redisService = options.redisService;
  }

  get activeProviderNames(): string[] {
    return this.staticProviders.map((p) => p.providerName);
  }

  async resolvePolicy(): Promise<CachedMapSettings> {
    const settingService = this.systemSettingService;
    const redis = this.redisService;

    if (!settingService) {
      return buildMapSettingsFromEnv();
    }

    if (redis) {
      try {
        const cachedJson = await redis.provider.client.get(CACHE_KEY);
        if (cachedJson) {
          const cached = JSON.parse(cachedJson) as CachedMapSettings;
          if (cached.primaryProvider === 'google') return cached;
          await redis.provider.client.del(CACHE_KEY);
        }
      } catch (err) {
        logger.warn({ err }, '[MapProviderService] Redis map settings cache read failed');
      }
    }

    try {
      const policy = await resolveMapPolicyFromSettings(settingService);
      if (redis) {
        try {
          await redis.provider.client.set(CACHE_KEY, JSON.stringify(policy), 'EX', 3600);
        } catch (err) {
          logger.warn({ err }, '[MapProviderService] Redis map settings cache write failed');
        }
      }
      return policy;
    } catch (err) {
      logger.warn({ err }, '[MapProviderService] Dynamic provider resolution failed');
      return buildMapSettingsFromEnv();
    }
  }

  /// Resolves the active Google Maps provider.
  async resolveProviderChain(): Promise<MapProvider[]> {
    const policy = await this.resolvePolicy();
    const provider = this.buildProvider(policy.primaryProvider, policy);
    return provider ? [provider] : [];
  }

  private buildProvider(name: MapProviderName, policy: CachedMapSettings): MapProvider | null {
    const existing = this.registry[name];

    // Unit tests without DB settings pass prebuilt providers via providersRegistry
    // with `policy.keys` undefined — keep those static providers untouched.
    if (!policy.keys) {
      return existing?.isConfigured() ? existing : null;
    }

    if (name === 'google') {
      const apiKey = resolveMapCredential(policy.keys.googleKey, process.env.GOOGLE_MAPS_API_KEY);
      if (!apiKey) {
        delete this.registry['google'];
        delete this.providerCredentials['google'];
        return null;
      }
      const baseUrl = policy.baseUrls?.googleUrl || process.env.GOOGLE_MAPS_BASE_URL || '';
      const signature = `${apiKey}|${baseUrl}`;
      if (existing?.isConfigured() && this.providerCredentials['google'] === signature) {
        return existing;
      }
      const provider = new GoogleMapsProvider({ apiKey, ...(baseUrl ? { baseUrl } : {}) });
      this.registry['google'] = provider;
      this.providerCredentials['google'] = signature;
      return provider;
    }

    return existing?.isConfigured() ? existing : null;
  }

  private async providerForCapability(
    pinnedProvider?: MapProviderName,
  ): Promise<{ provider: MapProvider; policy: CachedMapSettings }> {
    const policy = await this.resolvePolicy();
    const provider = pinnedProvider
      ? this.buildProvider(pinnedProvider, policy)
      : ((await this.resolveProviderChain())[0] ?? null);
    if (!provider) {
      throw new RoutingProviderUnavailableError();
    }
    return { provider, policy };
  }

  private buildMeta(
    provider: MapProvider,
    policy: CachedMapSettings,
    capability: MapCapability,
  ): MapResultMeta {
    const attr = provider.attribution();
    const generatedAt = new Date();
    const expiresAt = new Date(generatedAt.getTime() + 5 * 60_000);
    return {
      provider: provider.providerName,
      configVersion: policy.configVersion,
      capability,
      generatedAt: generatedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      attribution: attr,
      provenance: `${provider.providerName}_${capability}`,
    };
  }

  private classifyProviderError(err: unknown): never {
    if (err instanceof MapProviderAuthError || err instanceof MapProviderQuotaError) throw err;
    if (err instanceof MapProviderTimeoutError) throw err;
    if (err instanceof RoutingProviderUnavailableError) throw err;

    if (isTimeoutError(err)) {
      throw new MapProviderTimeoutError();
    }

    if (err instanceof ProviderHttpError) {
      if (err.isAuthFailure) {
        throw new MapProviderAuthError(
          `${err.provider} rejected the configured credential (${err.status}). ` +
            'Check the key in Admin → Maps.',
        );
      }
      if (err.isQuotaFailure) {
        throw new MapProviderQuotaError(`${err.provider} quota or rate limit exceeded (429).`);
      }
    }

    if (err instanceof Error && /billing|REQUEST_DENIED/i.test(err.message)) {
      logger.error(
        { err: err.message },
        '[MapProviderService] Google Maps API request denied (billing or key restriction). Enable billing in Google Cloud Console or set ALLOW_OFFLINE_ROUTING=true for local development.',
      );
    }

    throw new RoutingProviderUnavailableError();
  }

  private async withProvider<T extends { providerName: string }>(
    capability: MapCapability,
    pinnedProvider: MapProviderName | undefined,
    invoke: (provider: MapProvider, policy: CachedMapSettings) => Promise<T>,
  ): Promise<T> {
    const { provider, policy } = await this.providerForCapability(pinnedProvider);

    try {
      const result = await invoke(provider, policy);
      return attachMeta(result, this.buildMeta(provider, policy, capability));
    } catch (err) {
      logger.warn(
        { provider: provider.providerName, capability, err },
        '[MapProviderService] provider call failed',
      );
      this.classifyProviderError(err);
    }
  }

  private routeCacheKey(
    providerName: string,
    configVersion: number,
    origin: Coordinate,
    destination: Coordinate,
    intermediates: Coordinate[],
    travelMode: 'DRIVE' | 'TWO_WHEELER' = 'DRIVE',
  ): string {
    const segs = intermediates
      .map((c) => `${c.latitude.toFixed(5)},${c.longitude.toFixed(5)}`)
      .join(';');
    return `geo:route:v2:${providerName}:cfg${configVersion}:${travelMode}:${origin.latitude.toFixed(5)},${origin.longitude.toFixed(5)}|${segs}|${destination.latitude.toFixed(5)},${destination.longitude.toFixed(5)}`;
  }

  async getDirections(
    origin: Coordinate,
    destination: Coordinate,
    pinnedProvider?: MapProviderName,
    options?: MapProviderOptions,
  ): Promise<RoutingResult> {
    if (
      isOfflineRoutingEnabled() &&
      process.env.APP_ENV !== 'test' &&
      process.env.NODE_ENV !== 'test' &&
      !this.offlineRoutingWarned
    ) {
      this.offlineRoutingWarned = true;
      logger.warn(
        '[MapProviderService] Offline routing flag is active; returning simulated straight-line routes instead of live Google Routes.',
      );
    }
    const intermediates = (options?.intermediates ?? []).filter(
      (c) => Number.isFinite(c.latitude) && Number.isFinite(c.longitude),
    );
    const travelMode = options?.travelMode === 'TWO_WHEELER' ? 'TWO_WHEELER' : 'DRIVE';
    return this.withProvider('route', pinnedProvider, async (provider, policy) => {
      const canCache =
        !isOfflineRoutingEnabled() &&
        (!pinnedProvider || pinnedProvider === 'google') &&
        Boolean(this.redisService) &&
        provider.providerName === 'google';
      const cacheKey = canCache
        ? this.routeCacheKey(
            provider.providerName,
            policy.configVersion,
            origin,
            destination,
            intermediates,
            travelMode,
          )
        : null;

      if (cacheKey && this.redisService) {
        try {
          const cached = await this.redisService.provider.client.get(cacheKey);
          if (cached) {
            return JSON.parse(cached) as RoutingResult;
          }
        } catch {
          /* cache read is fail-open */
        }
      }

      const route = await provider.getDirections(
        origin,
        destination,
        intermediates.length > 0 ? { ...options, intermediates } : options,
      );

      if (cacheKey && this.redisService && !route.isSyntheticPath && route.path?.length) {
        try {
          await this.redisService.provider.client.set(cacheKey, JSON.stringify(route), 'EX', 90);
        } catch {
          /* cache write is fail-open */
        }
      }

      return route;
    });
  }

  async getDistanceMatrix(
    origins: Coordinate[],
    destinations: Coordinate[],
    pinnedProvider?: MapProviderName,
    options?: MapProviderOptions,
  ): Promise<MatrixResult> {
    if (origins.length === 0 || destinations.length === 0) {
      return { status: 'no_drivers', cells: [], providerName: 'none' };
    }

    return this.withProvider('route_matrix', pinnedProvider, (provider) =>
      provider.getDistanceMatrix(origins, destinations, options),
    );
  }

  async autocomplete(
    input: string,
    location?: Coordinate,
    pinnedProvider?: MapProviderName,
    options?: MapProviderOptions,
  ): Promise<AutocompleteResult> {
    try {
      return await this.withProvider('autocomplete', pinnedProvider, (provider) =>
        provider.autocomplete(input, location, options),
      );
    } catch {
      return { status: 'unavailable', predictions: [], providerName: 'none' };
    }
  }

  async reverseGeocode(
    coordinate: Coordinate,
    pinnedProvider?: MapProviderName,
  ): Promise<ReverseGeocodeResult> {
    return this.withProvider('reverse_geocode', pinnedProvider, (provider) =>
      provider.reverseGeocode(coordinate),
    );
  }

  async forwardGeocode(
    address: string,
    pinnedProvider?: MapProviderName,
  ): Promise<ForwardGeocodeResult> {
    return this.withProvider('geocode', pinnedProvider, async (provider) => {
      if (!provider.forwardGeocode) {
        throw new RoutingProviderUnavailableError('Forward geocoding not supported by provider');
      }
      return provider.forwardGeocode(address);
    });
  }

  async getPlaceDetails(
    placeId: string,
    providerName: MapProviderName,
    options?: MapProviderOptions,
  ): Promise<PlaceDetailsResult> {
    return this.withProvider('place_details', providerName, async (provider) => {
      if (!provider.getPlaceDetails) {
        throw new RoutingProviderUnavailableError('Place details not supported');
      }
      return provider.getPlaceDetails(placeId, options);
    });
  }
}
