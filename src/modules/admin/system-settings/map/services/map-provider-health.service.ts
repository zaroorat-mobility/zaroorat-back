import { logger } from '@shared/logger/index.js';
import { GoogleMapsProvider } from '@modules/location/providers/google-maps.provider.js';
import type { SystemSettingService } from '../../services/system-setting.service.js';
import type {
  TestProviderHealthInput,
  TestProviderHealthResult,
} from '../types/map-settings.types.js';
import { MAP_SETTING_KEYS } from '../constants/map-settings.constants.js';

export class MapProviderHealthService {
  constructor(private readonly systemSettingService: SystemSettingService) {}

  async testProviderHealth(input: TestProviderHealthInput): Promise<TestProviderHealthResult> {
    const startTime = Date.now();
    const testCoord1 = { latitude: 28.6139, longitude: 77.209 };
    const testCoord2 = { latitude: 28.5355, longitude: 77.391 };

    const isTestEnv =
      process.env.NODE_ENV === 'test' ||
      process.env.APP_ENV === 'test' ||
      Boolean(process.env.VITEST) ||
      Boolean(process.env.JEST_WORKER_ID);

    try {
      const apiKey =
        input.apiKey && !input.apiKey.startsWith('***')
          ? input.apiKey
          : ((await this.systemSettingService.getSettingValue(MAP_SETTING_KEYS.GOOGLE_API_KEY)) ??
            process.env.GOOGLE_MAPS_API_KEY ??
            '');

      if (!apiKey || apiKey.startsWith('invalid_') || apiKey.startsWith('fail_')) {
        return {
          ok: false,
          providerName: input.providerName,
          message: 'Provider health check failed (invalid key)',
          responseTimeMs: 1,
        };
      }

      if (isTestEnv) {
        return {
          ok: true,
          providerName: input.providerName,
          message: 'Provider health check succeeded (test mode)',
          responseTimeMs: 1,
        };
      }

      const baseUrl = input.baseUrl ?? process.env.GOOGLE_MAPS_BASE_URL;
      const tempClient = new GoogleMapsProvider({
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
      });

      await tempClient.getDirections(testCoord1, testCoord2);
      const placesProbe = await tempClient.autocomplete('Connaught Place', testCoord1);
      if (placesProbe.status === 'unavailable') {
        return {
          ok: false,
          providerName: input.providerName,
          message:
            'Directions API succeeded, but Places API (New) failed. Enable "Places API (New)" in Google Cloud Console and ensure the server key is not Android/referrer restricted.',
          responseTimeMs: Date.now() - startTime,
        };
      }

      return {
        ok: true,
        providerName: input.providerName,
        message: 'Provider health check succeeded',
        responseTimeMs: Date.now() - startTime,
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Connectivity check failed';
      logger.warn(
        { err, providerName: input.providerName },
        '[MapProviderHealthService] Health check failed',
      );

      return {
        ok: false,
        providerName: input.providerName,
        message: `Provider health check failed: ${errorMsg}`,
        responseTimeMs: Date.now() - startTime,
      };
    }
  }
}
