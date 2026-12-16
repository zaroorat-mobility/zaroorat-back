import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it, mock } from 'node:test';

import { GoogleMapsProvider } from '../../../src/modules/location/providers/google-maps.provider.js';
import { MapProviderService } from '../../../src/modules/location/business-services/map-provider.service.js';
import {
  MapProviderAuthError,
  MapProviderQuotaError,
  MapProviderTimeoutError,
  RoutingProviderUnavailableError,
} from '../../../src/modules/location/errors/location.errors.js';
import {
  autocompleteQuerySchema,
  placeDetailsParamsSchema,
  placeDetailsQuerySchema,
} from '../../../src/modules/location/schemas/maps-api.schemas.js';
import { MapProviderHealthService } from '../../../src/modules/admin/system-settings/map/services/map-provider-health.service.js';

const KEY = 'unit-test-server-key';
const CITIES = {
  bengaluru: { latitude: 12.9716, longitude: 77.5946 },
  srinagar: { latitude: 34.0837, longitude: 74.7973 },
  delhi: { latitude: 28.6139, longitude: 77.209 },
} as const;

interface Call {
  url: URL;
  body: Record<string, unknown> | null;
}

function stubFetch(respond: () => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    calls.push({
      url: new URL(String(input)),
      body:
        typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
    return respond();
  });
  return calls;
}

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), { status });

const ENV_KEYS = [
  'MAP_PROVIDER',
  'GOOGLE_MAPS_API_KEY',
  'GOOGLE_MAPS_BASE_URL',
  'ALLOW_OFFLINE_ROUTING',
  'ENABLE_OFFLINE_ROUTING',
] as const;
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

/// The Google provider serves an offline route under APP_ENV/NODE_ENV=test;
/// these tests exercise the real response parsing, so they step outside it.
async function outsideTestEnv<T>(run: () => Promise<T>): Promise<T> {
  const appEnv = process.env.APP_ENV;
  const nodeEnv = process.env.NODE_ENV;
  process.env.APP_ENV = 'development';
  process.env.NODE_ENV = 'development';
  try {
    return await run();
  } finally {
    process.env.APP_ENV = appEnv;
    process.env.NODE_ENV = nodeEnv;
  }
}

describe('maps API schemas', () => {
  const uuid = '1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b';

  it('autocomplete: accepts a UUID session token, rejects unsafe or oversized ones', () => {
    assert.equal(
      autocompleteQuerySchema.safeParse({ input: 'pune', sessionToken: uuid }).success,
      true,
    );
    assert.equal(autocompleteQuerySchema.safeParse({ input: 'pune' }).success, true);
    for (const bad of ['a/b', 'x'.repeat(37), '', 'tok en']) {
      assert.equal(
        autocompleteQuerySchema.safeParse({ input: 'pune', sessionToken: bad }).success,
        false,
        `sessionToken ${JSON.stringify(bad)} must be rejected`,
      );
    }
  });

  it('autocomplete: rejects empty and oversized input and out-of-range coordinates', () => {
    assert.equal(autocompleteQuerySchema.safeParse({ input: '' }).success, false);
    assert.equal(autocompleteQuerySchema.safeParse({ input: 'x'.repeat(201) }).success, false);
    assert.equal(
      autocompleteQuerySchema.safeParse({ input: 'pune', latitude: 91, longitude: 73 }).success,
      false,
    );
  });

  it('place details: accepts provider ids, rejects anything that could change the upstream path', () => {
    assert.equal(
      placeDetailsParamsSchema.safeParse({ provider: 'google', placeId: 'ChIJ-abc_123' }).success,
      true,
    );
    for (const bad of ['../places', 'a/b', 'a%2Fb', 'a?b=c', '', 'x'.repeat(257)]) {
      assert.equal(
        placeDetailsParamsSchema.safeParse({ provider: 'google', placeId: bad }).success,
        false,
        `placeId ${JSON.stringify(bad)} must be rejected`,
      );
    }
    assert.equal(
      placeDetailsParamsSchema.safeParse({ provider: 'nominatim', placeId: 'abc' }).success,
      false,
    );
    assert.equal(placeDetailsQuerySchema.safeParse({ sessionToken: uuid }).success, true);
    assert.equal(placeDetailsQuerySchema.safeParse({ sessionToken: 'a/b' }).success, false);
  });
});

describe('Places failures are classified, not swallowed into a 500', () => {
  const service = () =>
    new MapProviderService({ primaryProvider: new GoogleMapsProvider({ apiKey: KEY }) });

  it('quota (429): autocomplete reports unavailable without retrying; details is MapProviderQuotaError', async () => {
    const calls = stubFetch(json(429, { error: { status: 'RESOURCE_EXHAUSTED' } }));

    const search = await service().autocomplete('pune', CITIES.delhi);
    assert.equal(search.status, 'unavailable');
    assert.equal(calls.length, 1, '429 is not retried');

    await assert.rejects(() => service().getPlaceDetails('ChIJx', 'google'), MapProviderQuotaError);
  });

  it('timeout: autocomplete reports unavailable after retries; details is MapProviderTimeoutError', async () => {
    const calls = stubFetch(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });

    const search = await service().autocomplete('pune', CITIES.delhi);
    assert.equal(search.status, 'unavailable');
    assert.equal(calls.length, 3, 'a timeout is retried twice');

    await assert.rejects(
      () => service().getPlaceDetails('ChIJx', 'google'),
      MapProviderTimeoutError,
    );
  });

  it('rejected key (403) on details is MapProviderAuthError', async () => {
    stubFetch(json(403, { error: { status: 'PERMISSION_DENIED' } }));
    await assert.rejects(() => service().getPlaceDetails('ChIJx', 'google'), MapProviderAuthError);
  });
});

describe('search outside Pune: the rider position biases, nothing fences it', () => {
  for (const [city, center] of Object.entries(CITIES)) {
    it(`a rider in ${city} gets results biased to ${city}, returned unfiltered`, async () => {
      const calls = stubFetch(
        json(200, {
          suggestions: [
            {
              placePrediction: {
                placeId: `ChIJ${city}`,
                text: { text: `Central Station, ${city}, India` },
                structuredFormat: {
                  mainText: { text: 'Central Station' },
                  secondaryText: { text: `${city}, India` },
                },
              },
            },
          ],
        }),
      );

      const result = await new GoogleMapsProvider({ apiKey: KEY }).autocomplete(
        'central station',
        center,
      );

      assert.deepEqual(calls[0]?.body?.['locationBias'], { circle: { center, radius: 50_000 } });
      assert.equal(calls[0]?.body?.['locationRestriction'], undefined);
      assert.equal(result.status, 'ok');
      assert.equal(result.predictions[0]?.placeAddress, `${city}, India`);
    });
  }
});

describe('Routes v2, legacy Directions fallback, Distance Matrix and Geocoding responses', () => {
  // Google's documented example polyline: (38.5,-120.2) → (40.7,-120.95) → (43.252,-126.453).
  const POLYLINE = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
  const ORIGIN = { latitude: 18.5308, longitude: 73.8475 };
  const DEST = { latitude: 18.5622, longitude: 73.9167 };

  it('a valid Routes v2 response returns distance, duration and the decoded polyline', async () => {
    const calls = stubFetch(
      json(200, {
        routes: [
          {
            distanceMeters: 9100,
            duration: '1260s',
            polyline: { encodedPolyline: POLYLINE },
          },
        ],
      }),
    );

    const route = await outsideTestEnv(() =>
      new GoogleMapsProvider({ apiKey: KEY }).getDirections(ORIGIN, DEST),
    );

    assert.equal(calls[0]?.url.hostname, 'routes.googleapis.com');
    assert.equal(calls[0]?.url.pathname, '/directions/v2:computeRoutes');
    assert.equal(calls[0]?.body?.travelMode, 'DRIVE');
    assert.equal(calls[0]?.body?.polylineQuality, 'HIGH_QUALITY');
    assert.equal(route.distanceMeters, 9100);
    assert.equal(route.durationSeconds, 1260);
    assert.equal(route.encodedPolyline, POLYLINE);
    assert.equal(route.path?.length, 3);
    assert.ok(Math.abs(route.path![0]!.latitude - 38.5) < 1e-5);
    assert.ok(Math.abs(route.path![2]!.longitude - -126.453) < 1e-5);
  });

  it('forwards multi-stop intermediates to Routes v2 computeRoutes in order', async () => {
    const STOP = { latitude: 18.545, longitude: 73.88 };
    const calls = stubFetch(
      json(200, {
        routes: [
          {
            distanceMeters: 10200,
            duration: '1400s',
            polyline: { encodedPolyline: POLYLINE },
          },
        ],
      }),
    );

    const route = await outsideTestEnv(() =>
      new GoogleMapsProvider({ apiKey: KEY }).getDirections(ORIGIN, DEST, {
        intermediates: [STOP],
      }),
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.body?.polylineQuality, 'HIGH_QUALITY');
    assert.deepEqual(calls[0]?.body?.intermediates, [
      { location: { latLng: { latitude: STOP.latitude, longitude: STOP.longitude } } },
    ]);
    assert.equal(route.distanceMeters, 10200);
  });

  it('falls back to legacy Google Directions API on Routes v2 403 without calling OSRM', async () => {
    const calls: URL[] = [];
    mock.method(globalThis, 'fetch', async (input: string | URL) => {
      const url = new URL(String(input));
      calls.push(url);
      if (url.hostname === 'routes.googleapis.com') {
        return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }), {
          status: 403,
        });
      }
      return new Response(
        JSON.stringify({
          status: 'OK',
          routes: [
            {
              overview_polyline: { points: POLYLINE },
              legs: [{ distance: { value: 9100 }, duration: { value: 1260 } }],
            },
          ],
        }),
        { status: 200 },
      );
    });

    const route = await outsideTestEnv(() =>
      new GoogleMapsProvider({ apiKey: KEY }).getDirections(ORIGIN, DEST),
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.hostname, 'routes.googleapis.com');
    assert.equal(calls[1]?.hostname, 'maps.googleapis.com');
    assert.equal(calls[1]?.pathname, '/maps/api/directions/json');
    assert.equal(calls[1]?.searchParams.get('mode'), 'driving');
    assert.equal(route.distanceMeters, 9100);
    assert.equal(route.durationSeconds, 1260);
  });

  it('computes distance matrix via Google Routes API v2 and handles omitted zero indices', async () => {
    const calls = stubFetch(
      json(200, [
        {
          distanceMeters: 4200,
          duration: '600s',
          condition: 'ROUTE_EXISTS',
        },
        {
          originIndex: 0,
          destinationIndex: 1,
          condition: 'ROUTE_NOT_FOUND',
        },
      ]),
    );

    const matrix = await outsideTestEnv(() =>
      new GoogleMapsProvider({ apiKey: KEY }).getDistanceMatrix(
        [ORIGIN],
        [DEST, { latitude: 18.6, longitude: 73.95 }],
      ),
    );

    assert.equal(calls[0]?.url.hostname, 'routes.googleapis.com');
    assert.equal(calls[0]?.url.pathname, '/distanceMatrix/v2:computeRouteMatrix');
    assert.equal(matrix.status, 'ok');
    assert.equal(matrix.cells[0]?.[0]?.status, 'OK');
    assert.equal(matrix.cells[0]?.[0]?.distanceMeters, 4200);
    assert.equal(matrix.cells[0]?.[0]?.durationSeconds, 600);
    assert.equal(matrix.cells[0]?.[1]?.status, 'ZERO_RESULTS');
  });

  it('legacy REQUEST_DENIED arrives as HTTP 200 and surfaces as 503 without calling OSRM', async () => {
    const calls: URL[] = [];
    mock.method(globalThis, 'fetch', async (input: string | URL) => {
      const url = new URL(String(input));
      calls.push(url);
      if (url.hostname === 'routes.googleapis.com') {
        return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }), {
          status: 403,
        });
      }
      return new Response(
        JSON.stringify({ status: 'REQUEST_DENIED', error_message: 'API key not authorized' }),
        { status: 200 },
      );
    });
    const service = new MapProviderService({
      primaryProvider: new GoogleMapsProvider({ apiKey: KEY }),
    });

    await assert.rejects(
      () => outsideTestEnv(() => service.getDirections(ORIGIN, DEST)),
      (err: unknown) =>
        err instanceof RoutingProviderUnavailableError && !(err instanceof MapProviderAuthError),
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.hostname, 'routes.googleapis.com');
    assert.equal(calls[1]?.hostname, 'maps.googleapis.com');
  });

  it('health probe fails if Directions passes but Places API (New) is disabled or denied', async () => {
    mock.method(globalThis, 'fetch', async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === 'places.googleapis.com') {
        return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }), {
          status: 403,
        });
      }
      return new Response(
        JSON.stringify({
          routes: [
            {
              distanceMeters: 9100,
              duration: '1260s',
              polyline: { encodedPolyline: POLYLINE },
            },
          ],
        }),
        { status: 200 },
      );
    });
    const health = new MapProviderHealthService({
      getSettingValue: async () => null,
    } as never);

    const res = await outsideTestEnv(() =>
      health.testProviderHealth({ providerName: 'google', apiKey: KEY }),
    );
    assert.equal(res.ok, false);
    assert.match(res.message, /Places API \(New\)/);
  });

  it('health probe succeeds only when both Directions and Places API (New) pass', async () => {
    mock.method(globalThis, 'fetch', async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === 'places.googleapis.com') {
        return new Response(JSON.stringify({ suggestions: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          routes: [
            {
              distanceMeters: 9100,
              duration: '1260s',
              polyline: { encodedPolyline: POLYLINE },
            },
          ],
        }),
        { status: 200 },
      );
    });
    const health = new MapProviderHealthService({
      getSettingValue: async () => null,
    } as never);

    const res = await outsideTestEnv(() =>
      health.testProviderHealth({ providerName: 'google', apiKey: KEY }),
    );
    assert.equal(res.ok, true);
  });

  it('a valid reverse geocode returns address, city, state and pincode', async () => {
    const calls = stubFetch(
      json(200, {
        status: 'OK',
        results: [
          {
            formatted_address: 'FC Road, Shivajinagar, Pune, Maharashtra 411005, India',
            address_components: [
              { long_name: 'Pune', short_name: 'Pune', types: ['locality'] },
              {
                long_name: 'Maharashtra',
                short_name: 'MH',
                types: ['administrative_area_level_1'],
              },
              { long_name: '411005', short_name: '411005', types: ['postal_code'] },
            ],
          },
        ],
      }),
    );

    const result = await new GoogleMapsProvider({ apiKey: KEY }).reverseGeocode(ORIGIN);

    assert.equal(calls[0]?.url.pathname, '/maps/api/geocode/json');
    assert.equal(
      calls[0]?.url.searchParams.get('latlng'),
      `${ORIGIN.latitude},${ORIGIN.longitude}`,
    );
    assert.deepEqual(result, {
      formattedAddress: 'FC Road, Shivajinagar, Pune, Maharashtra 411005, India',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411005',
      providerName: 'google',
    });
  });

  it('reverse geocode with no result throws without putting coordinates in the message', async () => {
    stubFetch(json(200, { status: 'ZERO_RESULTS', results: [] }));

    await assert.rejects(
      () => new GoogleMapsProvider({ apiKey: KEY }).reverseGeocode(ORIGIN),
      (err: Error) => /no result/.test(err.message) && !err.message.includes('18.5308'),
    );
  });

  it('missing configuration: routing is a 503 and makes no upstream call', async () => {
    const calls = stubFetch(json(200, {}));
    const service = new MapProviderService({
      providersRegistry: { google: new GoogleMapsProvider({ apiKey: '' }) },
    });

    await assert.rejects(
      () => service.getDirections(ORIGIN, DEST),
      RoutingProviderUnavailableError,
    );
    await assert.rejects(() => service.reverseGeocode(ORIGIN), RoutingProviderUnavailableError);
    assert.equal(calls.length, 0);
  });

  it('ALLOW_OFFLINE_ROUTING=true returns simulated route with polyline without making upstream calls', async () => {
    const calls = stubFetch(json(200, {}));
    const saved = process.env.ALLOW_OFFLINE_ROUTING;
    process.env.ALLOW_OFFLINE_ROUTING = 'true';
    try {
      const provider = new GoogleMapsProvider({ apiKey: KEY });
      const result = await outsideTestEnv(() => provider.getDirections(ORIGIN, DEST));

      assert.equal(calls.length, 0);
      assert.equal(result.providerName, 'google');
      assert.ok(result.distanceMeters > 0);
      assert.ok(result.durationSeconds > 0);
      assert.ok(result.path && result.path.length > 0);
      assert.ok(typeof result.encodedPolyline === 'string');
    } finally {
      if (saved === undefined) delete process.env.ALLOW_OFFLINE_ROUTING;
      else process.env.ALLOW_OFFLINE_ROUTING = saved;
    }
  });

  it('stitches step-level polylines when denser than simplified route overview polyline (Routes v2 + Legacy)', async () => {
    const { encodeCoordinatesToPolyline } =
      await import('../../../src/shared/geo/polyline.util.js');
    const coarseOverview = encodeCoordinatesToPolyline([ORIGIN, DEST]);
    const mid1 = { latitude: 18.54, longitude: 73.86 };
    const mid2 = { latitude: 18.55, longitude: 73.89 };
    const step1 = encodeCoordinatesToPolyline([ORIGIN, mid1]);
    const step2 = encodeCoordinatesToPolyline([mid1, mid2, DEST]);

    const calls = stubFetch(
      json(200, {
        routes: [
          {
            distanceMeters: 4500,
            duration: '620s',
            polyline: { encodedPolyline: coarseOverview },
            legs: [
              {
                steps: [
                  { polyline: { encodedPolyline: step1 } },
                  { polyline: { encodedPolyline: step2 } },
                ],
              },
            ],
          },
        ],
      }),
    );

    const route = await outsideTestEnv(() =>
      new GoogleMapsProvider({ apiKey: KEY }).getDirections(ORIGIN, DEST, {
        travelMode: 'TWO_WHEELER',
      }),
    );

    assert.equal(calls[0]?.body?.travelMode, 'TWO_WHEELER');
    assert.equal(route.isSyntheticPath, undefined);
    // Seam point `mid1` deduplicated: ORIGIN -> mid1 -> mid2 -> DEST = 4 vertices
    assert.equal(route.path?.length, 4);
    assert.ok(Math.abs((route.path?.[1]?.latitude ?? 0) - mid1.latitude) < 1e-4);

    // Also verify Legacy Directions fallback prefers step polylines over coarse overview_polyline
    mock.restoreAll();
    mock.method(globalThis, 'fetch', async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === 'routes.googleapis.com') {
        return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }), {
          status: 403,
        });
      }
      return new Response(
        JSON.stringify({
          status: 'OK',
          routes: [
            {
              overview_polyline: { points: coarseOverview },
              legs: [
                {
                  distance: { value: 4500 },
                  duration: { value: 620 },
                  steps: [{ polyline: { points: step1 } }, { polyline: { points: step2 } }],
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    });

    const legacyRoute = await outsideTestEnv(() =>
      new GoogleMapsProvider({ apiKey: KEY }).getDirections(ORIGIN, DEST),
    );
    assert.equal(legacyRoute.path?.length, 4);
    assert.equal(legacyRoute.isSyntheticPath, undefined);
  });
});
