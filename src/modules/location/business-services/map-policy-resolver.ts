import type { MapCapability } from '../types/map-capabilities.types.js';
import {
  DEFAULT_MAP_POLICY,
  DEFAULT_PROVIDER_CAPABILITIES,
  type MapPolicySettings,
} from '../types/map-capabilities.types.js';
import type { MapProviderName } from '@modules/admin/system-settings/map/types/map-settings.types.js';
import {
  MAP_SETTING_KEYS,
  MAP_SETTINGS_CATEGORY,
  resolveMapCredential,
} from '@modules/admin/system-settings/map/constants/map-settings.constants.js';
import type { SystemSettingService } from '@modules/admin/system-settings/services/system-setting.service.js';

export interface CachedMapSettings extends MapPolicySettings {
  keys?: Record<string, string>;
  baseUrls?: Record<string, string>;
  clientSdkKeys?: Record<string, string>;
}

export function buildMapSettingsFromEnv(): CachedMapSettings {
  const primaryProvider: MapProviderName = 'google';
  const enabled: MapProviderName[] = resolveMapCredential(process.env.GOOGLE_MAPS_API_KEY)
    ? ['google']
    : ['google'];
  return {
    ...DEFAULT_MAP_POLICY,
    primaryProvider,
    enabledProviders: enabled,
  };
}

export async function resolveMapPolicyFromSettings(
  settingService: SystemSettingService,
): Promise<CachedMapSettings> {
  const settingsMap = await settingService.getCategorySettings(MAP_SETTINGS_CATEGORY);
  if (settingsMap.size === 0) {
    return buildMapSettingsFromEnv();
  }

  const primaryProvider: MapProviderName = 'google';
  const enabledProviders: MapProviderName[] = [primaryProvider];

  const configVersion = Number(settingsMap.get(MAP_SETTING_KEYS.CONFIG_VERSION)?.value ?? '0') || 0;

  return {
    primaryProvider,
    enabledProviders,
    configVersion,
    keys: {
      googleKey: resolveMapCredential(
        settingsMap.get(MAP_SETTING_KEYS.GOOGLE_API_KEY)?.value,
        process.env.GOOGLE_MAPS_API_KEY,
      ),
    },
    baseUrls: {
      googleUrl:
        settingsMap.get(MAP_SETTING_KEYS.GOOGLE_BASE_URL)?.value?.trim() ||
        process.env.GOOGLE_MAPS_BASE_URL?.trim() ||
        '',
    },
    clientSdkKeys: {
      googleClientSdkKey: resolveMapCredential(
        settingsMap.get(MAP_SETTING_KEYS.GOOGLE_CLIENT_SDK_KEY)?.value,
        process.env.GOOGLE_MAPS_CLIENT_SDK_KEY,
      ),
    },
  };
}

export function providerCapabilities(name: MapProviderName): readonly MapCapability[] {
  return DEFAULT_PROVIDER_CAPABILITIES[name];
}
