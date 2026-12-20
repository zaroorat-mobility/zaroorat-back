import type { Coordinate } from '@modules/location/types/geo.types.js';
import {
  coordinatesToLatLngPath,
  decodeEncodedPolyline,
  isCollinearStraightLinePath,
} from './polyline.util.js';

export interface ResolvedRoadRoute {
  path: Array<{ lat: number; lng: number }>;
  encodedPolyline: string;
  provider: 'google-routes';
  distanceMeters: number | null;
  durationSeconds: number | null;
}

export function isTestRuntimeEnv(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.APP_ENV === 'test' ||
    Boolean(process.env.VITEST) ||
    Boolean(process.env.JEST_WORKER_ID)
  );
}

/**
 * Resolves the Google Routes API v2 `travelMode` (`TWO_WHEELER` for bikes/scooters,
 * `DRIVE` otherwise) consistently across quotes, ETA polling, and active legs.
 */
export function resolveVehicleTravelMode(
  vehicleTypeCode?: string | null,
  category?: string | null,
): 'DRIVE' | 'TWO_WHEELER' {
  const combined = `${String(vehicleTypeCode || '')
    .toUpperCase()
    .replace(/[\s_-]+/g, '')}|${String(category || '')
    .toUpperCase()
    .replace(/[\s_-]+/g, '')}`;
  if (
    combined.includes('BIKE') ||
    combined.includes('MOTO') ||
    combined.includes('SCOOTER') ||
    combined.includes('TWOWHEELER')
  ) {
    return 'TWO_WHEELER';
  }
  return 'DRIVE';
}

/**
 * Queries Google Routes API v2 (`routes.googleapis.com/directions/v2:computeRoutes`),
 * which works on newer Google Cloud projects where legacy `directions/json` is disabled.
 */
export async function fetchGoogleRoutesV2(
  origin: Coordinate,
  destination: Coordinate,
  apiKey: string,
): Promise<ResolvedRoadRoute | null> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) return null;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': trimmedKey,
        'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline',
      },
      body: JSON.stringify({
        origin: {
          location: { latLng: { latitude: origin.latitude, longitude: origin.longitude } },
        },
        destination: {
          location: {
            latLng: { latitude: destination.latitude, longitude: destination.longitude },
          },
        },
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        polylineQuality: 'HIGH_QUALITY',
        polylineEncoding: 'ENCODED_POLYLINE',
      }),
    });
    clearTimeout(timeoutId);

    if (!res.ok) return null;
    const json = (await res.json()) as {
      routes?: Array<{
        distanceMeters?: number;
        duration?: string;
        polyline?: { encodedPolyline?: string };
      }>;
    };
    const route = json?.routes?.[0];
    const encodedPolyline = route?.polyline?.encodedPolyline?.trim();
    if (!encodedPolyline) return null;

    const path = coordinatesToLatLngPath(decodeEncodedPolyline(encodedPolyline));
    if (path.length < 2 || isCollinearStraightLinePath(path)) return null;

    const durationMatch =
      typeof route?.duration === 'string' ? /^(\d+)/.exec(route.duration) : null;
    return {
      path,
      encodedPolyline,
      provider: 'google-routes',
      distanceMeters:
        typeof route?.distanceMeters === 'number' ? Math.round(route.distanceMeters) : null,
      durationSeconds: durationMatch ? Number(durationMatch[1]) : null,
    };
  } catch {
    return null;
  }
}

/**
 * Extracts a configured Google Maps server key via MapProviderService policy or process env.
 */
export async function resolveServerGoogleMapsKey(mapProviderService?: {
  resolvePolicy?: () => Promise<{ keys?: Record<string, string> }>;
}): Promise<string | undefined> {
  try {
    const policy = await mapProviderService?.resolvePolicy?.();
    const key = policy?.keys?.googleKey || process.env.GOOGLE_MAPS_API_KEY;
    return key?.trim() || undefined;
  } catch {
    return process.env.GOOGLE_MAPS_API_KEY?.trim() || undefined;
  }
}

/**
 * Resolves real road geometry for admin telemetry views outside automated test runs
 * using Google Routes API v2 (`routes.googleapis.com`).
 */
export async function resolveFallbackRoadRoute(params: {
  origin: Coordinate;
  destination: Coordinate;
  serverApiKey?: string;
}): Promise<ResolvedRoadRoute | null> {
  if (isTestRuntimeEnv() || !params.serverApiKey) {
    return null;
  }

  return fetchGoogleRoutesV2(params.origin, params.destination, params.serverApiKey);
}
