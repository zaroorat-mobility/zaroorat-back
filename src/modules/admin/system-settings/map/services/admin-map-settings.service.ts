import { DatabaseService, TransactionManager } from '@core/database';
import { SystemSettingService } from '../../services/system-setting.service.js';
import { SystemSettingsCache } from '../../cache/system-settings.cache.js';
import { MapProviderHealthService } from './map-provider-health.service.js';
import type { IntegrationHealthService } from '../../integrations/services/integration-health.service.js';
import { MapSettingsValidator } from '../validators/map-settings.validator.js';
import {
  buildGoogleTileUrl,
  DEFAULT_BASE_URLS,
  MAP_SETTING_KEYS,
  MAP_SETTINGS_CATEGORY,
  resolveMapCredential,
} from '../constants/map-settings.constants.js';
import { maxSettingVersion } from '../../integrations/utils/integration-settings.util.js';
import { MissingAuditActorError } from '../../../audit/index.js';
import { providerCapabilities } from '@modules/location/business-services/map-policy-resolver.js';
import type {
  MapProviderName,
  MapSettingsView,
  PublicMapConfigView,
  TestProviderHealthInput,
  TestProviderHealthResult,
  UpdateMapSettingsBody,
} from '../types/map-settings.types.js';
import type { MapClientConfigView } from '../../integrations/types/integration-settings.types.js';
import { logger } from '@shared/logger/index.js';

/// The backend's Google credential, resolved exactly as MapProviderService does.
function googleServerKey(settingsMap: Map<string, { value: string | null }>): string {
  return resolveMapCredential(
    settingsMap.get(MAP_SETTING_KEYS.GOOGLE_API_KEY)?.value,
    process.env.GOOGLE_MAPS_API_KEY,
  );
}

export class AdminMapSettingsService {
  constructor(
    private readonly systemSettingService: SystemSettingService,
    private readonly systemSettingsCache: SystemSettingsCache,
    private readonly mapProviderHealthService: MapProviderHealthService,
    private readonly integrationHealthService: IntegrationHealthService,
    private readonly databaseService: DatabaseService,
    private readonly txManager: TransactionManager,
  ) {}

  async getMapSettings(): Promise<MapSettingsView> {
    const settings = await this.systemSettingService.getCategorySettings(MAP_SETTINGS_CATEGORY);

    // Normalize any retired provider ('ola' or 'mappls') still stored in the DB to Google Maps.
    const primaryProvider: MapProviderName = 'google';

    const maxVersion = maxSettingVersion(settings);
    const configVersion =
      Number(settings.get(MAP_SETTING_KEYS.CONFIG_VERSION)?.value ?? maxVersion) || maxVersion;

    const googleKey = resolveMapCredential(
      settings.get(MAP_SETTING_KEYS.GOOGLE_API_KEY)?.value,
      process.env.GOOGLE_MAPS_API_KEY,
    );
    const clientSdkKey = resolveMapCredential(
      settings.get(MAP_SETTING_KEYS.GOOGLE_CLIENT_SDK_KEY)?.value,
      process.env.GOOGLE_MAPS_CLIENT_SDK_KEY,
    );

    return {
      primaryProvider,
      version: configVersion,
      providers: {
        google: {
          enabled: true,
          configured: Boolean(googleKey),
          clientSdkConfigured: Boolean(clientSdkKey && clientSdkKey !== googleKey),
          baseUrl:
            settings.get(MAP_SETTING_KEYS.GOOGLE_BASE_URL)?.value ??
            process.env.GOOGLE_MAPS_BASE_URL ??
            DEFAULT_BASE_URLS.GOOGLE,
          capabilities: [...providerCapabilities('google')],
        },
      },
    };
  }

  /** Admin LiveMap tile config — tile license for Google Maps only. */
  async getMapClientConfig(): Promise<MapClientConfigView> {
    const settings = await this.getMapSettings();
    const settingsMap = await this.systemSettingService.getCategorySettings(MAP_SETTINGS_CATEGORY);
    const primary: MapProviderName = settings.primaryProvider;

    /// The browser-facing tile key: the HTTP-referrer-restricted client SDK key, and
    /// nothing else. A "client" key equal to the server key would hand the unrestricted
    /// backend credential to the browser, so it is refused.
    const resolveGoogleTileKey = (): string => {
      const key = resolveMapCredential(
        settingsMap.get(MAP_SETTING_KEYS.GOOGLE_CLIENT_SDK_KEY)?.value,
        process.env.GOOGLE_MAPS_CLIENT_SDK_KEY,
      );
      if (key && key === googleServerKey(settingsMap)) {
        logger.warn(
          '[AdminMapSettings] Google client SDK key equals the server key; not serving it. ' +
            'Configure a separate HTTP-referrer-restricted browser key.',
        );
        return '';
      }
      return key;
    };

    const providerBase = settings.providers.google?.baseUrl ?? DEFAULT_BASE_URLS.GOOGLE;
    const baseUrl = providerBase.replace(/\/+$/, '');
    const config: MapClientConfigView['providers']['google'] = {
      enabled: true,
      baseUrl,
    };

    const tileKey = resolveGoogleTileKey();
    if (tileKey) {
      config.clientSdkKey = tileKey;
      config.tileUrl = buildGoogleTileUrl(tileKey);
    }

    return {
      primaryProvider: primary,
      providers: {
        google: config,
      },
    };
  }

  /** Secret-free runtime config for authenticated mobile and admin clients. */
  async getPublicMapConfig(): Promise<PublicMapConfigView> {
    const settings = await this.getMapSettings();
    const baseUrl = settings.providers.google?.baseUrl;

    // No Google key goes to mobile clients: their Android/iOS Maps SDK key is built
    // into the binary, and nothing on the device reads one from here.
    return {
      primaryProvider: 'google',
      configVersion: settings.version,
      capabilities: [...providerCapabilities('google')],
      attribution: { text: '© Google' },
      minClientAdapterVersion: '1.0.0',
      providers: {
        google: {
          enabled: true,
          ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, '') } : {}),
        },
      },
    };
  }

  async testProviderHealth(input: TestProviderHealthInput): Promise<TestProviderHealthResult> {
    const result = await this.mapProviderHealthService.testProviderHealth(input);
    await this.integrationHealthService.recordProbe('maps', input.providerName, {
      ok: result.ok,
      responseTimeMs: result.responseTimeMs,
      message: result.message,
      configured: true,
    });
    return result;
  }

  async updateMapSettings(
    input: UpdateMapSettingsBody,
    actorId?: string,
  ): Promise<MapSettingsView> {
    // Same rule as `recordAdminAction`: this path writes its audit row directly, so it
    // checks for the actor itself rather than recording a change to nobody.
    if (!actorId) throw new MissingAuditActorError('SystemSetting');
    const current = await this.getMapSettings();
    MapSettingsValidator.validateUpdateInput(input, current);

    const { primaryProvider } = input;

    const healthInput: TestProviderHealthInput = { providerName: primaryProvider };
    if (input.providers?.google) {
      if (input.providers.google.apiKey) healthInput.apiKey = input.providers.google.apiKey;
      if (input.providers.google.baseUrl) healthInput.baseUrl = input.providers.google.baseUrl;
    }

    const healthResult = await this.testProviderHealth(healthInput);
    if (!healthResult.ok) {
      throw new Error(
        `Cannot activate '${primaryProvider}' as primary provider: ${healthResult.message}`,
      );
    }

    const nextVersion = current.version + 1;

    await this.txManager.execute(async (tx) => {
      if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
        throw new Error(
          `Map settings conflict: current version ${current.version}, expected ${input.expectedVersion}. Refresh and retry.`,
        );
      }

      const changes: Array<{
        fieldName: string;
        oldValue: string | null;
        newValue: string | null;
      }> = [];

      const saveSetting = async (key: string, value: string | null, isSecret = false) => {
        const oldSetting = await this.systemSettingService.getSettingRaw(key, tx);
        const oldValue = oldSetting?.value ?? null;
        await this.systemSettingService.setSetting(
          {
            key,
            value,
            category: MAP_SETTINGS_CATEGORY,
            isSecret,
            ...(actorId ? { updatedBy: actorId } : {}),
          },
          tx,
        );
        if (oldValue !== value) {
          changes.push({
            fieldName: key,
            oldValue: isSecret ? '[REDACTED]' : oldValue,
            newValue: isSecret ? '[REDACTED]' : value,
          });
        }
      };

      await saveSetting(MAP_SETTING_KEYS.PRIMARY_PROVIDER, primaryProvider);
      await saveSetting(MAP_SETTING_KEYS.CONFIG_VERSION, String(nextVersion));
      await saveSetting(MAP_SETTING_KEYS.GOOGLE_ENABLED, 'true');

      if (input.providers?.google) {
        const p = input.providers.google;
        if (p.apiKey && !p.apiKey.startsWith('***'))
          await saveSetting(MAP_SETTING_KEYS.GOOGLE_API_KEY, p.apiKey, true);
        if (p.clientSdkKey && !p.clientSdkKey.startsWith('***'))
          await saveSetting(MAP_SETTING_KEYS.GOOGLE_CLIENT_SDK_KEY, p.clientSdkKey, true);
        if (p.baseUrl) await saveSetting(MAP_SETTING_KEYS.GOOGLE_BASE_URL, p.baseUrl);
      }

      if (changes.length > 0) {
        const log = await tx.adminActivityLog.create({
          data: {
            actorId,
            action: 'UPDATE',
            entityType: 'SystemSetting',
            entityId: null,
            summary: `Updated map provider policy (primary='${primaryProvider}', v${nextVersion})`,
            metadata: { primaryProvider, configVersion: nextVersion },
          },
        });
        await tx.auditFieldChange.createMany({
          data: changes.map((c) => ({
            activityLogId: log.id,
            fieldName: c.fieldName,
            oldValue: c.oldValue,
            newValue: c.newValue,
          })),
        });
      }
    });

    await this.systemSettingsCache.clearMapSettingsCache();
    return this.getMapSettings();
  }
}
