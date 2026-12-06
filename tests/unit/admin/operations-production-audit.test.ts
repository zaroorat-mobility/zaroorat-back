import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DatabaseService } from '@core/database';
import type { LifecycleService } from '../../../src/modules/rides/services/lifecycle/lifecycle.service.js';
import type { MapProviderService } from '../../../src/modules/location/business-services/map-provider.service.js';
import {
  buildInterpolatedPath,
  encodeCoordinatesToPolyline,
  isCollinearStraightLinePath,
} from '../../../src/shared/geo/polyline.util.js';
import { AdminRideService } from '../../../src/modules/admin/operations-management/rides/ride.service.js';
import { AdminDispatchService } from '../../../src/modules/admin/operations-management/dispatch/dispatch.service.js';
import { AdminSafetyService } from '../../../src/modules/admin/operations-management/safety/incident.service.js';
import { OperationsValidationError } from '../../../src/modules/admin/operations-management/operations.errors.js';

const UUID_RIDE = '55555555-5555-4555-8555-555555555555';
const UUID_CUSTOMER = '22222222-2222-4222-8222-222222222222';

describe('Operations Production Hardening (routes, dispatch search, actor & safety reporter checks)', () => {
  it('flags 2-point and buildInterpolatedPath routes as straight-line fallbacks while preserving curved road polylines', () => {
    const origin = { latitude: 18.5308, longitude: 73.8475 };
    const dest = { latitude: 18.5622, longitude: 73.9167 };

    assert.equal(isCollinearStraightLinePath([]), true);
    assert.equal(
      isCollinearStraightLinePath([
        { lat: origin.latitude, lng: origin.longitude },
        { lat: dest.latitude, lng: dest.longitude },
      ]),
      true,
    );
    assert.equal(isCollinearStraightLinePath(buildInterpolatedPath(origin, dest, 8)), true);

    assert.equal(
      isCollinearStraightLinePath([
        { lat: 18.5308, lng: 73.8475 },
        { lat: 18.545, lng: 73.89 },
        { lat: 18.5622, lng: 73.9167 },
      ]),
      false,
    );
  });

  it('AdminRideService.getRoute replaces collinear stored polylines with live road directions and reports straight-line fallback errors', async () => {
    const origin = { latitude: 18.5308, longitude: 73.8475 };
    const dest = { latitude: 18.5622, longitude: 73.9167 };
    const collinearEncoded = encodeCoordinatesToPolyline(buildInterpolatedPath(origin, dest, 8));

    const mockDb = {
      client: {
        ride: {
          findFirst: async () => ({
            id: UUID_RIDE,
            request: {
              pickupLat: origin.latitude,
              pickupLng: origin.longitude,
              dropLat: dest.latitude,
              dropLng: dest.longitude,
            },
            routePlan: { encodedPolyline: collinearEncoded },
          }),
        },
      },
    } as unknown as DatabaseService;

    const offlineRouteService = new AdminRideService(
      mockDb,
      {} as LifecycleService,
      {
        getDirections: async () => {
          throw new Error('Google Directions API disabled');
        },
      } as unknown as MapProviderService,
    );

    const fallbackRes = await offlineRouteService.getRoute(UUID_RIDE);
    assert.equal(fallbackRes.isStraightLineFallback, true);
    assert.match(
      'routingError' in fallbackRes ? (fallbackRes.routingError ?? '') : '',
      /Google Directions API disabled/,
    );

    const liveRoadService = new AdminRideService(
      mockDb,
      {} as LifecycleService,
      {
        getDirections: async () => ({
          distanceMeters: 8400,
          durationSeconds: 1200,
          providerName: 'google',
          encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
          path: [
            { latitude: 18.5308, longitude: 73.8475 },
            { latitude: 18.545, longitude: 73.89 },
            { latitude: 18.5622, longitude: 73.9167 },
          ],
        }),
      } as unknown as MapProviderService,
    );

    const roadRes = await liveRoadService.getRoute(UUID_RIDE);
    assert.equal(roadRes.isStraightLineFallback, false);
    assert.equal(roadRes.provider, 'google');
    assert.equal(roadRes.path.length, 3);
  });

  it('AdminRideService.addNote rejects missing actorId instead of falling back to ride.customerId', async () => {
    const mockDb = {
      client: {
        ride: {
          findFirst: async () => ({ id: UUID_RIDE, customerId: UUID_CUSTOMER, rideCode: 'ZR-100' }),
        },
      },
    } as unknown as DatabaseService;

    const service = new AdminRideService(mockDb, {} as LifecycleService);
    await assert.rejects(
      () => service.addNote(UUID_RIDE, { note: 'Test note' }, undefined),
      OperationsValidationError,
    );
  });

  it('AdminDispatchService.listRequests searches matched customer phone/name, vehicle type, and ride codes', async () => {
    let capturedWhere: Record<string, unknown> = {};

    const mockDb = {
      client: {
        user: {
          findMany: async () => [{ id: UUID_CUSTOMER }],
        },
        rideRequest: {
          count: async ({ where }: { where: Record<string, unknown> }) => {
            capturedWhere = where;
            return 0;
          },
          findMany: async () => [],
        },
      },
    } as unknown as DatabaseService;

    const dispatchService = new AdminDispatchService(mockDb);
    await dispatchService.listRequests({
      page: 1,
      limit: 50,
      status: 'all',
      search: '9876543210',
    });

    const orClauses = capturedWhere.OR as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(orClauses));
    assert.ok(orClauses.some((clause) => 'customerId' in clause));
    assert.ok(orClauses.some((clause) => 'vehicleType' in clause));
    assert.ok(orClauses.some((clause) => 'rides' in clause));
  });

  it('AdminSafetyService.create rejects unidentifiable reporter instead of falling back to first user in DB', async () => {
    let userFindFirstCalled = false;
    const mockDb = {
      client: {
        user: {
          findFirst: async () => {
            userFindFirstCalled = true;
            return { id: UUID_CUSTOMER };
          },
        },
      },
    } as unknown as DatabaseService;

    const safetyService = new AdminSafetyService(mockDb);
    await assert.rejects(
      () =>
        safetyService.create(
          {
            type: 'SOS',
            severity: 'HIGH',
            description: 'Missing reporter check',
            evidenceFileIds: [],
          },
          { actorId: UUID_CUSTOMER },
        ),
      OperationsValidationError,
    );
    assert.equal(userFindFirstCalled, false);
  });

  it('AdminRideService.getRoute recovers road geometry via Google Routes v2 and repairs rideRoutePlan', async () => {
    const origin = { latitude: 18.5308, longitude: 73.8475 };
    const dest = { latitude: 18.5622, longitude: 73.9167 };
    const curvedEncoded = encodeCoordinatesToPolyline([
      origin,
      { latitude: 18.545, longitude: 73.89 },
      dest,
    ]);
    let upsertedPolyline: string | null = null;

    const mockDb = {
      client: {
        ride: {
          findFirst: async () => ({
            id: UUID_RIDE,
            request: {
              pickupLat: origin.latitude,
              pickupLng: origin.longitude,
              dropLat: dest.latitude,
              dropLng: dest.longitude,
            },
            routePlan: null,
          }),
        },
        rideRoutePlan: {
          upsert: async (args: { create?: { encodedPolyline?: string } }) => {
            upsertedPolyline = args.create?.encodedPolyline ?? null;
            return { id: 'rp-1' };
          },
        },
      },
    } as unknown as DatabaseService;

    const originalFetch = globalThis.fetch;
    const savedAppEnv = process.env.APP_ENV;
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.APP_ENV = 'development';
    process.env.NODE_ENV = 'development';
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('routes.googleapis.com')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                distanceMeters: 8700,
                duration: '1150s',
                polyline: { encodedPolyline: curvedEncoded },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected non-Google request' }), {
        status: 500,
      });
    }) as typeof fetch;

    try {
      const service = new AdminRideService(
        mockDb,
        {} as LifecycleService,
        {
          resolvePolicy: async () => ({ keys: { googleKey: 'test-v2-key' } }),
          getDirections: async () => {
            throw new Error('Legacy Directions API denied');
          },
        } as unknown as MapProviderService,
      );

      const res = await service.getRoute(UUID_RIDE);
      assert.equal(res.isStraightLineFallback, false);
      assert.equal(res.provider, 'google-routes');
      assert.equal(res.encodedPolyline, curvedEncoded);
      assert.equal(res.path.length, 3);
      assert.equal(upsertedPolyline, curvedEncoded);
    } finally {
      globalThis.fetch = originalFetch;
      if (savedAppEnv === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = savedAppEnv;
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
    }
  });
});
