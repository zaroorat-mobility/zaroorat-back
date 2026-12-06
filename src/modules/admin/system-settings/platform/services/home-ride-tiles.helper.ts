export const HOME_RIDE_TILE_KEYS = [
  'auto',
  'bike',
  'car',
  'outstation',
  'rentals',
  'scheduled',
] as const;

export type CanonicalHomeRideTileKey = (typeof HOME_RIDE_TILE_KEYS)[number];
export type HomeRideTileKey = CanonicalHomeRideTileKey | (string & {});

const CUSTOM_TILE_KEY_REGEX = /^[a-z0-9_]{2,40}$/;

export function isValidHomeRideTileKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if ((HOME_RIDE_TILE_KEYS as readonly string[]).includes(normalized)) {
    return true;
  }
  return CUSTOM_TILE_KEY_REGEX.test(normalized);
}

export interface HomeRideTileConfig {
  key: HomeRideTileKey;
  label: string;
  iconUrl: string;
  enabled: boolean;
  displayOrder: number;
}

export interface HomeRideTileInput {
  key?: HomeRideTileKey | undefined;
  label?: string | undefined;
  iconUrl?: string | null | undefined;
  enabled?: boolean | undefined;
  displayOrder?: number | undefined;
}

export const DEFAULT_HOME_RIDE_TILES: readonly HomeRideTileConfig[] = Object.freeze(
  HOME_RIDE_TILE_KEYS.map((key, index) => ({
    key,
    label: '',
    iconUrl: '',
    enabled: true,
    displayOrder: index + 1,
  })),
);

export function isValidHomeRideTileIconUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/api/v1/')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeHomeRideTiles(
  raw?: readonly HomeRideTileInput[] | null,
): HomeRideTileConfig[] {
  const byKey = new Map<string, HomeRideTileInput>();
  const customKeys: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rawKey = typeof item.key === 'string' ? item.key.trim().toLowerCase() : '';
      if (!rawKey || !isValidHomeRideTileKey(rawKey) || byKey.has(rawKey)) continue;
      byKey.set(rawKey, { ...item, key: rawKey });
      if (!(HOME_RIDE_TILE_KEYS as readonly string[]).includes(rawKey)) {
        customKeys.push(rawKey);
      }
    }
  }

  const allKeys = [...HOME_RIDE_TILE_KEYS, ...customKeys];

  const normalized = allKeys.map((key, idx) => {
    const entry = byKey.get(key);
    const label = typeof entry?.label === 'string' ? entry.label.trim().slice(0, 40) : '';
    const rawIcon = typeof entry?.iconUrl === 'string' ? entry.iconUrl.trim() : '';
    const iconUrl = isValidHomeRideTileIconUrl(rawIcon) ? rawIcon.slice(0, 1000) : '';
    const enabled = typeof entry?.enabled === 'boolean' ? entry.enabled : true;
    const rawOrder = entry?.displayOrder;
    const explicitOrder =
      typeof rawOrder === 'number' && Number.isFinite(rawOrder) && rawOrder >= 1
        ? Math.min(20, Math.round(rawOrder))
        : null;
    return {
      key,
      label,
      iconUrl,
      enabled,
      displayOrder: explicitOrder ?? 100 + idx,
      canonicalIdx: idx,
    };
  });

  normalized.sort((a, b) => {
    if (a.displayOrder !== b.displayOrder) return a.displayOrder - b.displayOrder;
    return a.canonicalIdx - b.canonicalIdx;
  });

  return normalized.map((tile, index) => ({
    key: tile.key,
    label: tile.label,
    iconUrl: tile.iconUrl,
    enabled: tile.enabled,
    displayOrder: index + 1,
  }));
}

export function parseHomeRideTilesSetting(rawJson?: string | null): HomeRideTileConfig[] {
  if (!rawJson || !rawJson.trim()) {
    return DEFAULT_HOME_RIDE_TILES.map((t) => ({ ...t }));
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) {
      return DEFAULT_HOME_RIDE_TILES.map((t) => ({ ...t }));
    }
    return normalizeHomeRideTiles(parsed as Partial<HomeRideTileConfig>[]);
  } catch {
    return DEFAULT_HOME_RIDE_TILES.map((t) => ({ ...t }));
  }
}
