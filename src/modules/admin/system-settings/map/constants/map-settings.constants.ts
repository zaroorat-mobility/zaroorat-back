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

const PLACEHOLDER_MAP_CREDENTIAL_RE =
  /^(?:placeholder|replace[_-]?with[_-]|your[_-]|change[_-]?me|todo|dummy|<[^>]+>)/i;

/** Detect template/placeholder credentials so they are never treated as live Google keys. */
export function isPlaceholderMapCredential(value: string | null | undefined): boolean {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return false;
  return PLACEHOLDER_MAP_CREDENTIAL_RE.test(trimmed) || /_placeholder$/i.test(trimmed);
}

/** Prefer the first non-empty, non-placeholder credential, decrypting `enc:` values when present. */
export function resolveMapCredential(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    const resolved = candidate.startsWith('enc:') ? decryptSecret(candidate) : candidate.trim();
    const trimmed = resolved.trim();
    if (trimmed && !isPlaceholderMapCredential(trimmed)) return trimmed;
  }
  return '';
}

export function buildGoogleTileUrl(clientSdkKey?: string): string {
  const keyParam = clientSdkKey?.trim() ? `&key=${encodeURIComponent(clientSdkKey.trim())}` : '';
  return `https://mt{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}${keyParam}`;
}
