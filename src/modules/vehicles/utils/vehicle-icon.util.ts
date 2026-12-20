export const UUID_REGEX =
  /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

/**
 * Resolves an explicit Admin-uploaded custom top-view Map Icon (`vehicleType.icon`),
 * normalizing file UUIDs onto `/api/v1/vehicle-types/images/:fileId`.
 * Returns `null` for preset strings (e.g. `'auto'`, `'cab-mini'`) and never falls back to side-view card images.
 */
export function resolveDedicatedVehicleMapIconUrl(rawIcon?: string | null): string | null {
  const trimmed = typeof rawIcon === 'string' ? rawIcon.trim() : '';
  if (!trimmed) return null;
  const iconUuid = trimmed.match(UUID_REGEX);
  if (iconUuid) {
    return `/api/v1/vehicle-types/images/${iconUuid[1]}`;
  }
  if (trimmed.startsWith('/api/v1/vehicle-types/images/')) {
    return null;
  }
  if (trimmed.includes('X-Amz-Signature=') || trimmed.includes('X-Amz-Date=')) {
    return null;
  }
  if (/^(https?:\/\/|data:image\/|\/)/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Resolves the map top-view icon URL for a vehicle type (`icon` if custom uploaded/URL,
 * otherwise falling back to `imageFileId` / `imageUrl`), normalizing stored file UUIDs
 * onto `/api/v1/vehicle-types/images/:fileId`.
 */
export function resolveVehicleTypeMapIconUrl(
  vehicleType?: {
    icon?: string | null;
    imageUrl?: string | null;
    imageFileId?: string | null;
  } | null,
): string | null {
  if (!vehicleType) return null;

  const customIcon = resolveDedicatedVehicleMapIconUrl(vehicleType.icon);
  if (customIcon) {
    return customIcon;
  }

  if (vehicleType.imageFileId) {
    return `/api/v1/vehicle-types/images/${vehicleType.imageFileId}`;
  }

  const rawImageUrl = vehicleType.imageUrl?.trim();
  if (rawImageUrl) {
    const urlUuid = rawImageUrl.match(UUID_REGEX);
    if (urlUuid) {
      return `/api/v1/vehicle-types/images/${urlUuid[1]}`;
    }
    if (/^(https?:\/\/|data:image\/|\/)/i.test(rawImageUrl)) {
      return rawImageUrl;
    }
  }

  return null;
}
