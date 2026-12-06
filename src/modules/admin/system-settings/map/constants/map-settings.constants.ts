import { decryptSecret } from '@shared/crypto/encryption.util.js';

export const MAP_SETTINGS_CATEGORY = 'maps';
export const MAP_SETTINGS_CACHE_KEY = 'geo:settings:maps';
export const MASKED_SECRET_VALUE = '********';

export const MAP_SETTING_KEYS = {
  PRIMARY_PROVIDER: 'map.primary_provider',
  CONFIG_VERSION: 'map.config_version',
  GOOGLE_ENABLED: 'map.google.enabled',
  GOOGLE_API_KEY: 'map.google.api_key',
  GOOGLE_BASE_URL: 'map.google.base_url',
  GOOGLE_CLIENT_SDK_KEY: 'map.google.client_sdk_key',
} as const;

export const DEFAULT_MAP_PROVIDERS = {
  PRIMARY: 'google',
} as const;

export const DEFAULT_BASE_URLS = {
  GOOGLE: 'https://maps.googleapis.com/maps/api',
} as const;

/** Prefer the first non-empty credential, decrypting `enc:` values when present. */
export function resolveMapCredential(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    const resolved = candidate.startsWith('enc:') ? decryptSecret(candidate) : candidate.trim();
    if (resolved.trim()) return resolved.trim();
  }
  return '';
}

export function buildGoogleTileUrl(clientSdkKey?: string): string {
  const keyParam = clientSdkKey?.trim() ? `&key=${encodeURIComponent(clientSdkKey.trim())}` : '';
  return `https://mt{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}${keyParam}`;
}
