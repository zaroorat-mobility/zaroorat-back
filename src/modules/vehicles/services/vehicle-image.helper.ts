const IMAGE_TYPE_PRIORITY: Record<string, number> = {
  FRONT: 0,
  EXTERIOR: 1,
  SIDE: 2,
  INTERIOR: 3,
  BACK: 4,
};

export interface RawVehicleImageRecord {
  id: string;
  imageType: string;
  imageUrl: string | null | undefined;
}

export interface VehicleImageDto {
  id: string;
  imageType: string;
  imageUrl: string;
}

function imagePriority(imageType: string): number {
  const key = imageType.trim().toUpperCase();
  return IMAGE_TYPE_PRIORITY[key] ?? 99;
}

/**
 * Normalizes and sorts vehicle images so primary exterior shots (`FRONT`,
 * `EXTERIOR`) always precede rear (`BACK`) views regardless of insert order.
 */
export function mapVehicleImages(
  images: ReadonlyArray<RawVehicleImageRecord> | null | undefined,
): VehicleImageDto[] {
  if (!images || images.length === 0) return [];
  const valid = images.filter(
    (img): img is VehicleImageDto & { imageUrl: string } =>
      typeof img.imageUrl === 'string' && img.imageUrl.trim().length > 0,
  );
  // Preserve query order (uploadedAt desc) when image types have equal priority.
  return valid
    .map((img, index) => ({
      index,
      priority: imagePriority(img.imageType),
      dto: {
        id: img.id,
        imageType: img.imageType,
        imageUrl: img.imageUrl.trim(),
      },
    }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((entry) => entry.dto);
}

/**
 * Picks the canonical primary photo reference for a vehicle (`FRONT` first,
 * then `EXTERIOR`, then remaining images, then a fallback `VEHICLE_PHOTOS` doc).
 */
export function pickPrimaryVehiclePhotoUrl(
  images: ReadonlyArray<RawVehicleImageRecord> | null | undefined,
  documents?: ReadonlyArray<{
    documentType: string;
    fileId?: string | null;
    fileUrl?: string | null;
  }>,
): string | undefined {
  const ordered = mapVehicleImages(images);
  const first = ordered[0];
  if (first) return first.imageUrl;
  const doc = documents?.find((d) => d.documentType.toUpperCase() === 'VEHICLE_PHOTOS');
  const ref = doc?.fileUrl?.trim() || doc?.fileId?.trim();
  return ref || undefined;
}

/**
 * Produces normalized `photoUrl` and `images` fields for admin vehicle/driver DTOs.
 */
export function vehicleImageDtoFields(
  images: ReadonlyArray<RawVehicleImageRecord> | null | undefined,
  documents?: ReadonlyArray<{
    documentType: string;
    fileId?: string | null;
    fileUrl?: string | null;
  }>,
): { photoUrl?: string; images?: VehicleImageDto[] } {
  const ordered = mapVehicleImages(images);
  const photoUrl = pickPrimaryVehiclePhotoUrl(ordered, documents);
  return {
    ...(photoUrl ? { photoUrl } : {}),
    ...(ordered.length > 0 ? { images: ordered } : {}),
  };
}
