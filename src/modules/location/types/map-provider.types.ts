import type { Coordinate } from './geo.types.js';
import type {
  MapCapability,
  MapProviderAttribution,
  MapResultMeta,
} from './map-capabilities.types.js';
import type { MapProviderName } from '@modules/admin/system-settings/map/types/map-settings.types.js';

export interface RoutingResult {
  distanceMeters: number;
  durationSeconds: number;
  providerName: string;
  /** Encoded polyline from the provider, when available. */
  encodedPolyline?: string;
  /** Decoded route geometry from origin to destination. */
  path?: Coordinate[];
  /** True when geometry is a simulated straight/offline placeholder rather than live road geometry. */
  isSyntheticPath?: boolean;
  meta?: MapResultMeta;
}

export interface SuggestedPlace {
  placeId: string;
  placeName: string;
  placeAddress: string;
  provider?: MapProviderName;
  /// Straight-line distance from the rider's position, when the provider gives it.
  distanceMeters?: number;
}

export interface AutocompleteResult {
  /// 'ok' = predictions found.
  /// 'no_results' = provider queried successfully, zero matches found.
  /// 'unavailable' = provider error or network failure.
  status: 'ok' | 'no_results' | 'unavailable';
  predictions: SuggestedPlace[];
  providerName: string;
  meta?: MapResultMeta;
}

export interface ReverseGeocodeResult {
  formattedAddress: string;
  /// Short rider-facing name for the pin, e.g. "Opposite Phoenix Marketcity".
  /// Absent when the provider has nothing better than the address.
  placeName?: string;
  /// Neighbourhood / locality the pin is in, when known.
  area?: string;
  city: string;
  state: string;
  pincode: string;
  providerName: string;
  meta?: MapResultMeta;
}

export interface ForwardGeocodeResult {
  formattedAddress: string;
  latitude: number;
  longitude: number;
  city: string;
  state: string;
  pincode: string;
  providerName: string;
  meta?: MapResultMeta;
}

export interface PlaceDetailsResult {
  placeId: string;
  placeName: string;
  placeAddress: string;
  latitude: number;
  longitude: number;
  providerName: string;
  meta?: MapResultMeta;
}

export interface MatrixCell {
  distanceMeters: number;
  durationSeconds: number;
  status: 'OK' | 'ZERO_RESULTS' | 'UNAVAILABLE';
}

export interface MatrixResult {
  /// 'ok' = matrix computed successfully.
  /// 'no_drivers' = candidate list was empty (no drivers nearby).
  /// 'unavailable' = provider error or network failure.
  /// 'degraded' = coarse first-party estimate used instead of provider matrix.
  status: 'ok' | 'no_drivers' | 'unavailable' | 'degraded';
  cells: MatrixCell[][];
  providerName: string;
  meta?: MapResultMeta;
}

export interface MapProviderOptions {
  region?: string;
  language?: string;
  trafficMode?: 'default' | 'traffic_aware' | 'traffic_unaware';
  timeoutMs?: number;
  /// Routing travel mode for Routes v2 (`DRIVE` default; `TWO_WHEELER` supported in India).
  travelMode?: 'DRIVE' | 'TWO_WHEELER';
  /// Optional ordered stopover coordinates between origin and destination.
  intermediates?: Coordinate[];
  /// Client-generated autocomplete session token. The same token on the
  /// autocomplete keystrokes and the place-details call bills them as one session.
  sessionToken?: string;
}

/**
 * Unified interface for map routing, place search, and distance matrix via Google Maps.
 */
export interface MapProvider {
  readonly providerName: MapProviderName;
  isConfigured(): boolean;
  supportedCapabilities(): readonly MapCapability[];
  autocomplete(
    input: string,
    location?: Coordinate,
    options?: MapProviderOptions,
  ): Promise<AutocompleteResult>;
  forwardGeocode?(address: string, options?: MapProviderOptions): Promise<ForwardGeocodeResult>;
  reverseGeocode(
    coordinate: Coordinate,
    options?: MapProviderOptions,
  ): Promise<ReverseGeocodeResult>;
  getPlaceDetails?(placeId: string, options?: MapProviderOptions): Promise<PlaceDetailsResult>;
  getDirections(
    origin: Coordinate,
    destination: Coordinate,
    options?: MapProviderOptions,
  ): Promise<RoutingResult>;
  getDistanceMatrix(
    origins: Coordinate[],
    destinations: Coordinate[],
    options?: MapProviderOptions,
  ): Promise<MatrixResult>;
  attribution(): MapProviderAttribution;
}

export { MapCapability, MapProviderAttribution, MapResultMeta };
