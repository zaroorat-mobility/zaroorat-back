import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import './helpers/load-test-env.js';
import { bootApp, db, loginAs, resetState } from './helpers/harness.js';
import { grantRole } from './helpers/fixtures.js';
import { hashPassword } from '../../src/modules/auth/utils/password.js';
import { container } from '../../src/core/di.js';
import type { MapProviderService } from '../../src/modules/location/business-services/map-provider.service.js';
import { RoutingProviderUnavailableError } from '../../src/modules/location/errors/location.errors.js';
import type { MapProviderName } from '../../src/modules/admin/system-settings/map/types/map-settings.types.js';

const ADMIN_PHONE = '+919876545066';
const ADMIN_EMAIL = 'single-provider-admin@zaroorat.test';
const ADMIN_PASSWORD = 'Admin@12345';

describe('PHASE MAP-03 — strict Google-only map provider verification (integration)', () => {
  let app: FastifyInstance;

  before(async () => {
    app = await bootApp();
  });

  after(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetState();
  });

  afterEach(async () => {
    await resetState();
  });

  async function loginAdmin() {
    const seed = await loginAs(app, ADMIN_PHONE);
    await grantRole(seed.userId, 'system_admin');
    await db().client.user.update({
      where: { id: seed.userId },
      data: {
        email: ADMIN_EMAIL,
        passwordHash: hashPassword(ADMIN_PASSWORD),
        isEmailVerified: true,
      },
    });
    const loggedIn = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/login',
      payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    assert.equal(loggedIn.statusCode, 200, loggedIn.payload);
    return { authorization: `Bearer ${loggedIn.json().accessToken}` };
  }

  // ─── 1. REJECT RETIRED PROVIDERS & ALLOW GOOGLE ONLY ──────────────────────

  it('1.1 rejects retired Ola and Mappls providers', async () => {
    const adminHeaders = await loginAdmin();
    for (const retired of ['ola', 'mappls']) {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/maps',
        headers: adminHeaders,
        payload: {
          primaryProvider: retired as unknown as MapProviderName,
        },
      });
      assert.equal(res.statusCode, 400, res.payload);
    }
  });

  it('1.2 allows Google only active', async () => {
    const adminHeaders = await loginAdmin();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/maps',
      headers: adminHeaders,
      payload: {
        primaryProvider: 'google',
        providers: { google: { apiKey: 'test_google_key_222' } },
      },
    });

    assert.equal(res.statusCode, 200, res.payload);
    const body = res.json().data;
    assert.equal(body.primaryProvider, 'google');
    assert.equal(body.providers.google.enabled, true);
    assert.equal(body.providers.mappls, undefined);
    assert.equal(body.providers.ola, undefined);
  });

  it('1.3 ignores legacy fallbackProviders field (Google-only mode)', async () => {
    const adminHeaders = await loginAdmin();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/maps',
      headers: adminHeaders,
      payload: {
        primaryProvider: 'google',
        fallbackProviders: ['mappls'], // ignored / stripped — not part of API
        providers: { google: { apiKey: 'test_google_key' } },
      },
    });

    assert.equal(res.statusCode, 200, res.payload);
    assert.equal(res.json().data.primaryProvider, 'google');
    assert.equal(res.json().data.fallbackProviders, undefined);
    assert.equal(res.json().data.providers.google.enabled, true);
  });

  // ─── 2. REJECT ZERO ACTIVE PROVIDERS / INVALID PROVIDERS ──────────────────

  it('2.1 rejects disabling the active Google provider', async () => {
    const adminHeaders = await loginAdmin();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/maps',
      headers: adminHeaders,
      payload: {
        primaryProvider: 'google',
        providers: {
          google: { enabled: false }, // REJECT!
        },
      },
    });

    assert.equal(res.statusCode, 400);
    assert.ok(res.json().error.message.includes('cannot be disabled'));
  });

  it('2.2 rejects invalid provider names', async () => {
    const adminHeaders = await loginAdmin();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/maps',
      headers: adminHeaders,
      payload: {
        primaryProvider: 'invalid_provider_name' as unknown as MapProviderName,
      },
    });

    assert.equal(res.statusCode, 400);
  });

  // ─── 3. FAILED HEALTH CHECK ROLLBACK ──────────────────────────────────────

  it('3.1 preserves existing valid Google configuration if an update health check fails', async () => {
    const adminHeaders = await loginAdmin();

    // 1. Save valid Google key
    const activated = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/maps',
      headers: adminHeaders,
      payload: {
        primaryProvider: 'google',
        providers: { google: { apiKey: 'valid_google_key_123' } },
      },
    });
    assert.equal(activated.statusCode, 200, activated.payload);
    const savedVersion = activated.json().data.version as number;

    // 2. Try updating with an explicitly failing key
    const failedUpdate = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/maps',
      headers: adminHeaders,
      payload: {
        primaryProvider: 'google',
        providers: { google: { apiKey: 'invalid_failing_key' } },
      },
    });

    assert.equal(failedUpdate.statusCode, 400);

    // 3. Verify version and Google active state remain intact
    const currentSettings = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/settings/maps',
      headers: adminHeaders,
    });
    assert.equal(currentSettings.json().data.primaryProvider, 'google');
    assert.equal(currentSettings.json().data.version, savedVersion);
  });

  // ─── 4. RUNTIME RESOLUTION & FAILURE CONTROLS ─────────────────────────────

  it('4.1 resolves Google provider in MapProviderService and raises 503 on failure', async () => {
    const adminHeaders = await loginAdmin();
    const mapProviderService = container.resolve<MapProviderService>('mapProviderService');

    await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/maps',
      headers: adminHeaders,
      payload: {
        primaryProvider: 'google',
        providers: { google: { apiKey: 'test_google_key' } },
      },
    });

    const chain = await mapProviderService.resolveProviderChain();
    assert.equal(chain.length, 1);
    assert.equal(chain[0]?.providerName, 'google');

    const origin = { latitude: 28.6139, longitude: 77.209 };
    const destination = { latitude: 28.5355, longitude: 77.391 };

    const origGetDirections = mapProviderService.getDirections;
    try {
      let caughtError: unknown;
      mapProviderService.resolveProviderChain = async () => [
        {
          providerName: 'google',
          isConfigured: () => true,
          supportedCapabilities: () => ['route'],
          attribution: () => ({ text: '© Google' }),
          getDirections: async () => {
            throw new Error('Google 500 Error');
          },
          autocomplete: async () => ({
            status: 'unavailable',
            predictions: [],
            providerName: 'google',
          }),
          reverseGeocode: async () => {
            throw new Error('Google reverse geocode error');
          },
          getDistanceMatrix: async () => ({
            status: 'unavailable',
            cells: [],
            providerName: 'google',
          }),
        },
      ];

      try {
        await mapProviderService.getDirections(origin, destination);
      } catch (err) {
        caughtError = err;
      }

      assert.ok(caughtError instanceof RoutingProviderUnavailableError);
      assert.equal((caughtError as RoutingProviderUnavailableError).statusCode, 503);
    } finally {
      mapProviderService.getDirections = origGetDirections;
    }
  });
});
