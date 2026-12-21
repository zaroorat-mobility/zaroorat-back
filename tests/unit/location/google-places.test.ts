import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, describe, it, mock } from 'node:test';

import { GoogleMapsProvider } from '../../../src/modules/location/providers/google-maps.provider.js';
import { MapProviderService } from '../../../src/modules/location/business-services/map-provider.service.js';
import {
  MapProviderAuthError,
  RoutingProviderUnavailableError,
} from '../../../src/modules/location/errors/location.errors.js';
import { AdminMapSettingsService } from '../../../src/modules/admin/system-settings/map/services/admin-map-settings.service.js';
import {
  isPlaceholderMapCredential,
  MAP_SETTING_KEYS,
  resolveMapCredential,
} from '../../../src/modules/admin/system-settings/map/constants/map-settings.constants.js';
import { autocompleteQuerySchema } from '../../../src/modules/location/schemas/maps-api.schemas.js';

const SERVER_KEY = 'unit-test-server-key';
const PUNE = { latitude: 18.5308, longitude: 73.8475 };

interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

/// Replace `fetch` with one that answers every call with `status`/`body`.
function stubFetch(status: number, body: unknown): Call[] {
  const calls: Call[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    calls.push({
      url: new URL(String(input)),
      method: init.method ?? 'GET',
      headers: { ...(init.headers as Record<string, string>) },
      body:
        typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  });
  return calls;
}

const ENV_KEYS = ['MAP_PROVIDER', 'GOOGLE_MAPS_API_KEY', 'GOOGLE_MAPS_CLIENT_SDK_KEY'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

before(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});
after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});
afterEach(() => mock.restoreAll());

describe('Google Places (New) autocomplete', () => {
  it('sends the key in a header, biases toward the rider and maps suggestions', async () => {
    const calls = stubFetch(200, {
      suggestions: [
        {
          placePrediction: {
            placeId: 'ChIJphoenix',
            text: { text: 'Phoenix Marketcity, Viman Nagar, Pune, Maharashtra, India' },
            structuredFormat: {
              mainText: { text: 'Phoenix Marketcity' },
              secondaryText: { text: 'Viman Nagar, Pune, Maharashtra, India' },
            },
          },
        },
      ],
    });
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.autocomplete('phoenix', PUNE, { sessionToken: 'session-1' });

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.url.href, 'https://places.googleapis.com/v1/places:autocomplete');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['X-Goog-Api-Key'], SERVER_KEY);
    assert.ok(call.headers['X-Goog-FieldMask']?.includes('suggestions.placePrediction.placeId'));
    assert.equal(call.url.searchParams.has('key'), false, 'key must not be in the URL');
    assert.deepEqual(call.body?.['includedRegionCodes'], ['in']);
    assert.equal(call.body?.['sessionToken'], 'session-1');
    assert.deepEqual(call.body?.['locationBias'], {
      circle: { center: PUNE, radius: 50_000 },
    });

    assert.deepEqual(result, {
      status: 'ok',
      providerName: 'google',
      predictions: [
        {
          placeId: 'ChIJphoenix',
          placeName: 'Phoenix Marketcity',
          placeAddress: 'Viman Nagar, Pune, Maharashtra, India',
          provider: 'google',
        },
      ],
    });
  });

  it('reports no_results for an empty response', async () => {
    stubFetch(200, {});
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.autocomplete('zzzzqqq', PUNE);

    assert.deepEqual(result, { status: 'no_results', predictions: [], providerName: 'google' });
  });

  it('reports unavailable on a rejected key without retrying it', async () => {
    const calls = stubFetch(403, { error: { status: 'PERMISSION_DENIED' } });
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.autocomplete('pune station', PUNE);

    assert.equal(result.status, 'unavailable');
    assert.equal(calls.length, 1, 'a 403 is a credential problem; replaying it changes nothing');
  });

  it('reports unavailable after retrying a provider outage', async () => {
    const calls = stubFetch(503, 'backend error');
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.autocomplete('pune station', PUNE);

    assert.equal(result.status, 'unavailable');
    assert.equal(calls.length, 3);
  });

  it('sends the rider position as origin and returns each distance', async () => {
    const calls = stubFetch(200, {
      suggestions: [
        {
          placePrediction: {
            placeId: 'ChIJstation',
            text: { text: 'Pune Station, Pune, Maharashtra, India' },
            structuredFormat: {
              mainText: { text: 'Pune Station' },
              secondaryText: { text: 'Pune, Maharashtra, India' },
            },
            distanceMeters: 2400,
          },
        },
      ],
    });
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.autocomplete('pune stat', PUNE);

    assert.deepEqual(calls[0]?.body?.['origin'], PUNE);
    assert.ok(calls[0]?.headers['X-Goog-FieldMask']?.includes('placePrediction.distanceMeters'));
    assert.equal(result.predictions[0]?.distanceMeters, 2400);
  });

  it('returns places outside Pune: the rider position biases, it does not fence', async () => {
    const calls = stubFetch(200, {
      suggestions: [
        {
          placePrediction: {
            placeId: 'ChIJcsmt',
            text: { text: 'Chhatrapati Shivaji Maharaj Terminus, Mumbai, Maharashtra, India' },
            structuredFormat: {
              mainText: { text: 'Chhatrapati Shivaji Maharaj Terminus' },
              secondaryText: { text: 'Mumbai, Maharashtra, India' },
            },
          },
        },
      ],
    });
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.autocomplete('cst mumbai', PUNE);

    assert.equal(calls[0]?.body?.['locationRestriction'], undefined);
    assert.equal(result.status, 'ok');
    assert.equal(result.predictions[0]?.placeAddress, 'Mumbai, Maharashtra, India');
  });
});

describe('Google Places (New) place details', () => {
  it('asks for Essentials fields only and returns the coordinates', async () => {
    const calls = stubFetch(200, {
      id: 'ChIJphoenix',
      formattedAddress: 'Viman Nagar, Pune, Maharashtra 411014, India',
      location: { latitude: 18.5622, longitude: 73.9167 },
    });
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.getPlaceDetails('ChIJphoenix', { sessionToken: 'session-1' });

    const call = calls[0]!;
    assert.equal(
      call.url.origin + call.url.pathname,
      'https://places.googleapis.com/v1/places/ChIJphoenix',
    );
    assert.equal(call.method, 'GET');
    assert.equal(call.url.searchParams.get('sessionToken'), 'session-1');
    assert.equal(call.url.searchParams.has('key'), false);
    assert.equal(call.headers['X-Goog-Api-Key'], SERVER_KEY);
    assert.equal(call.headers['X-Goog-FieldMask'], 'id,formattedAddress,location');
    assert.deepEqual(result, {
      placeId: 'ChIJphoenix',
      placeName: 'Viman Nagar',
      placeAddress: 'Viman Nagar, Pune, Maharashtra 411014, India',
      latitude: 18.5622,
      longitude: 73.9167,
      providerName: 'google',
    });
  });

  it('rejects a place with no coordinates rather than inventing them', async () => {
    stubFetch(200, { id: 'ChIJnowhere', formattedAddress: 'Somewhere' });
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    await assert.rejects(() => provider.getPlaceDetails('ChIJnowhere'), /missing coordinates/);
  });
});

describe('GET /maps/places/autocomplete query', () => {
  it('accepts the rider position as query-string text and range-checks it', () => {
    const query = { input: 'Lalchok', sessionToken: 'session-1' };

    assert.deepEqual(
      autocompleteQuerySchema.parse({ ...query, latitude: '34.06', longitude: '74.73' }),
      { ...query, latitude: 34.06, longitude: 74.73 },
    );
    assert.deepEqual(autocompleteQuerySchema.parse(query), query);
    assert.equal(
      autocompleteQuerySchema.safeParse({ ...query, latitude: '91', longitude: '74.73' }).success,
      false,
    );
    assert.equal(
      autocompleteQuerySchema.safeParse({ ...query, latitude: 'abc', longitude: '74.73' }).success,
      false,
    );
  });
});

describe('Google reverse geocode pin label', () => {
  const address = {
    formatted_address: 'Nagar Rd, Viman Nagar, Pune, Maharashtra 411014, India',
    types: ['route'],
    address_components: [{ long_name: 'Pune', short_name: 'Pune', types: ['locality'] }],
  };
  const plusCode = { formatted_address: '8FQ7+RX Pune, Maharashtra, India', types: ['plus_code'] };

  it('asks for landmarks, skips the plus code and names the pin by its landmark', async () => {
    const calls = stubFetch(200, {
      status: 'OK',
      results: [plusCode, address],
      address_descriptor: {
        landmarks: [
          {
            display_name: { text: 'Phoenix Marketcity' },
            spatial_relationship: 'ACROSS_THE_ROAD',
            straight_line_distance_meters: 40,
          },
        ],
        areas: [{ display_name: { text: 'Viman Nagar' } }],
      },
    });
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.reverseGeocode(PUNE);

    assert.equal(calls[0]?.url.searchParams.get('extra_computations'), 'ADDRESS_DESCRIPTORS');
    assert.equal(result.formattedAddress, address.formatted_address);
    assert.equal(result.placeName, 'Opposite Phoenix Marketcity');
    assert.equal(result.area, 'Viman Nagar');
    assert.equal(result.city, 'Pune');
  });

  it('ignores a landmark too far away to describe the pin', async () => {
    stubFetch(200, {
      status: 'OK',
      results: [address],
      address_descriptor: {
        landmarks: [
          {
            display_name: { text: 'Pune Airport' },
            spatial_relationship: 'NEAR',
            straight_line_distance_meters: 1200,
          },
        ],
      },
    });
    const provider = new GoogleMapsProvider({ apiKey: SERVER_KEY });

    const result = await provider.reverseGeocode(PUNE);

    assert.equal(result.placeName, undefined);
    assert.equal(result.formattedAddress, address.formatted_address);
  });
});

describe('MapProviderService place search', () => {
  it('missing configuration: autocomplete is unavailable and details are 503, with no upstream call', async () => {
    const calls = stubFetch(200, {});
    const service = new MapProviderService({
      providersRegistry: { google: new GoogleMapsProvider({ apiKey: '' }) },
    });

    const search = await service.autocomplete('pune station', PUNE);
    await assert.rejects(
      () => service.getPlaceDetails('ChIJphoenix', 'google'),
      RoutingProviderUnavailableError,
    );

    assert.equal(search.status, 'unavailable');
    assert.equal(calls.length, 0);
  });

  it('passes the session token through to the provider', async () => {
    const calls = stubFetch(200, {});
    const service = new MapProviderService({
      primaryProvider: new GoogleMapsProvider({ apiKey: SERVER_KEY }),
    });

    await service.autocomplete('pune', PUNE, undefined, { sessionToken: 'session-9' });

    assert.equal(calls[0]?.body?.['sessionToken'], 'session-9');
  });

  it('classifies a rejected key on place details as MapProviderAuthError', async () => {
    stubFetch(403, { error: { status: 'PERMISSION_DENIED' } });
    const service = new MapProviderService({
      primaryProvider: new GoogleMapsProvider({ apiKey: SERVER_KEY }),
    });

    await assert.rejects(
      () => service.getPlaceDetails('ChIJphoenix', 'google'),
      MapProviderAuthError,
    );
  });

  it('replaces a cached startup Google provider when Admin Panel settings change the API key', async () => {
    const calls = stubFetch(200, { suggestions: [] });
    let storedKey = 'new-admin-key-1';
    const systemSettingService = {
      getCategorySettings: async () =>
        new Map([
          [MAP_SETTING_KEYS.PRIMARY_PROVIDER, { value: 'google', isSecret: false, version: 1 }],
          [MAP_SETTING_KEYS.GOOGLE_API_KEY, { value: storedKey, isSecret: true, version: 1 }],
        ]),
    };

    const service = new MapProviderService({
      providersRegistry: { google: new GoogleMapsProvider({ apiKey: 'stale-startup-env-key' }) },
      systemSettingService: systemSettingService as never,
    });

    await service.autocomplete('pune', PUNE);
    assert.equal(calls[0]?.headers['X-Goog-Api-Key'], 'new-admin-key-1');

    storedKey = 'rotated-admin-key-2';
    await service.autocomplete('pune', PUNE);
    assert.equal(calls[1]?.headers['X-Goog-Api-Key'], 'rotated-admin-key-2');
  });
});

describe('Map client configuration never exposes the server key', () => {
  function serviceWith(settings: Record<string, string>): AdminMapSettingsService {
    const settingsMap = new Map(
      Object.entries(settings).map(([key, value]) => [key, { value, isSecret: false, version: 1 }]),
    );
    const systemSettingService = { getCategorySettings: async () => settingsMap };
    return new AdminMapSettingsService(
      systemSettingService as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );
  }

  it('/maps/config gives mobile clients no Google key or tile URL', async () => {
    const service = serviceWith({
      [MAP_SETTING_KEYS.PRIMARY_PROVIDER]: 'google',
      [MAP_SETTING_KEYS.GOOGLE_API_KEY]: SERVER_KEY,
      [MAP_SETTING_KEYS.GOOGLE_CLIENT_SDK_KEY]: 'browser-key',
    });

    const config = await service.getPublicMapConfig();

    assert.equal(config.providers.google.enabled, true);
    assert.equal(config.providers.google.clientSdkKey, undefined);
    assert.equal(config.providers.google.tileUrl, undefined);
    const wire = JSON.stringify(config);
    assert.ok(!wire.includes(SERVER_KEY) && !wire.includes('browser-key'));
  });

  it('admin client-config refuses a "browser" key that is the server key', async () => {
    const reused = serviceWith({
      [MAP_SETTING_KEYS.PRIMARY_PROVIDER]: 'google',
      [MAP_SETTING_KEYS.GOOGLE_API_KEY]: SERVER_KEY,
      [MAP_SETTING_KEYS.GOOGLE_CLIENT_SDK_KEY]: SERVER_KEY,
    });
    const separate = serviceWith({
      [MAP_SETTING_KEYS.PRIMARY_PROVIDER]: 'google',
      [MAP_SETTING_KEYS.GOOGLE_API_KEY]: SERVER_KEY,
      [MAP_SETTING_KEYS.GOOGLE_CLIENT_SDK_KEY]: 'browser-key',
    });

    const refused = await reused.getMapClientConfig();
    const served = await separate.getMapClientConfig();

    assert.ok(!JSON.stringify(refused).includes(SERVER_KEY));
    assert.equal(refused.providers.google.clientSdkKey, undefined);
    assert.equal(served.providers.google.clientSdkKey, 'browser-key');
  });

  it('filters placeholder credentials and falls through to valid candidates', async () => {
    for (const placeholder of [
      'GOOGLE_MAPS_API_KEY_PLACEHOLDER',
      'REPLACE_WITH_GOOGLE_MAPS_API_KEY',
      'YOUR_API_KEY',
      'change_me_key',
      'dummy_key',
      '<api-key>',
      'placeholder',
    ]) {
      assert.equal(
        isPlaceholderMapCredential(placeholder),
        true,
        `expected ${placeholder} to be treated as placeholder`,
      );
    }

    assert.equal(isPlaceholderMapCredential(SERVER_KEY), false);
    assert.equal(
      resolveMapCredential('GOOGLE_MAPS_API_KEY_PLACEHOLDER', 'REPLACE_WITH_KEY', SERVER_KEY),
      SERVER_KEY,
    );
    assert.equal(resolveMapCredential('GOOGLE_MAPS_API_KEY_PLACEHOLDER', 'REPLACE_WITH_KEY'), '');

    const placeholderOnly = serviceWith({
      [MAP_SETTING_KEYS.PRIMARY_PROVIDER]: 'google',
      [MAP_SETTING_KEYS.GOOGLE_API_KEY]: 'GOOGLE_MAPS_API_KEY_PLACEHOLDER',
      [MAP_SETTING_KEYS.GOOGLE_CLIENT_SDK_KEY]: 'GOOGLE_MAPS_SDK_KEY_PLACEHOLDER',
    });
    const settings = await placeholderOnly.getMapSettings();
    assert.equal(settings.providers.google.configured, false);
    assert.equal(settings.providers.google.clientSdkConfigured, false);
  });

  it('deploy dev env template keeps offline routing disabled', () => {
    const devTemplate = fs.readFileSync(
      path.resolve(process.cwd(), 'deploy/env/.env.dev.example'),
      'utf8',
    );
    assert.match(devTemplate, /^ALLOW_OFFLINE_ROUTING=false$/m);
    assert.match(devTemplate, /^ENABLE_OFFLINE_ROUTING=false$/m);
  });
});
