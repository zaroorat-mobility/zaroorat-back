import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import './helpers/load-test-env.js';
import { bootApp, db, loginAs, resetState } from './helpers/harness.js';
import { ensureCity, ensureCountry, grantRole } from './helpers/fixtures.js';
import { hashPassword } from '../../src/modules/auth/utils/password.js';

const ADMIN_PHONE = '+919876545031';
const ADMIN_EMAIL = 'geo-admin@zaroorat.test';
const ADMIN_PASSWORD = 'Admin@12345';

const SGR_BOUNDARY: number[][][] = [
  [
    [74.7, 34.0],
    [75.0, 34.0],
    [75.0, 34.2],
    [74.7, 34.2],
    [74.7, 34.0],
  ],
];

describe('admin geographic management (integration)', () => {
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

  it('lists countries and creates a service zone with typed zoneType', async () => {
    const authHeader = await loginAdmin();
    await ensureCity('SGR', 'Srinagar');
    const boundaryJson = JSON.stringify({ type: 'Polygon', coordinates: SGR_BOUNDARY });
    await db().client.$executeRaw`
      UPDATE cities SET boundary = ST_GeomFromGeoJSON(${boundaryJson})
      WHERE code = 'SGR'
    `;

    const countries = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/geographic/countries',
      headers: authHeader,
    });
    assert.equal(countries.statusCode, 200, countries.payload);

    const zoneCode = `TEST_ZONE_${Date.now()}`;

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/geographic/service-zones',
      headers: authHeader,
      payload: {
        cityCode: 'SGR',
        code: zoneCode,
        name: 'Test Zone',
        zoneType: 'SERVICE',
        coordinates: SGR_BOUNDARY,
      },
    });
    assert.equal(created.statusCode, 201, created.payload);
    assert.equal(created.json().data.zoneType, 'SERVICE');

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/geographic/service-zones?cityCode=SGR',
      headers: authHeader,
    });
    assert.equal(listed.statusCode, 200, listed.payload);
    assert.ok(listed.json().data.some((z: { code: string }) => z.code === zoneCode));
  });

  it('creates a new state', async () => {
    const authHeader = await loginAdmin();
    await ensureCountry();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/geographic/states',
      headers: authHeader,
      payload: {
        countryCode: 'IN',
        code: 'MH',
        name: 'Maharashtra',
      },
    });
    assert.equal(created.statusCode, 201, created.payload);
    assert.equal(created.json().data.code, 'MH');

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/geographic/states?countryCode=IN',
      headers: authHeader,
    });
    assert.equal(listed.statusCode, 200, listed.payload);
    assert.ok(listed.json().data.some((s: { code: string }) => s.code === 'MH'));
  });

  describe('zone and city write rules', () => {
    const box = (w: number, s: number, e: number, n: number): number[][][] => [
      [
        [w, s],
        [e, s],
        [e, n],
        [w, n],
        [w, s],
      ],
    ];
    const ZONES = '/api/v1/admin/geographic/service-zones';
    const CITIES = '/api/v1/admin/geographic/cities';

    async function makeCity(code: string, boundary: number[][][]): Promise<string> {
      const id = await ensureCity(code, code);
      const geoJson = JSON.stringify({ type: 'Polygon', coordinates: boundary });
      await db().client.$executeRaw`
        UPDATE cities SET boundary = ST_GeomFromGeoJSON(${geoJson}) WHERE id = ${id}::uuid
      `;
      return id;
    }

    async function makeZone(
      headers: { authorization: string },
      code: string,
      coordinates: number[][][],
      extra: Record<string, unknown> = {},
    ) {
      return app.inject({
        method: 'POST',
        url: ZONES,
        headers,
        payload: { cityCode: 'SGR', code, name: code, coordinates, ...extra },
      });
    }

    it('refuses a restricted zone that blocks nothing, on create', async () => {
      const headers = await loginAdmin();
      await makeCity('SGR', SGR_BOUNDARY);
      const res = await makeZone(headers, 'SGR_RZ', box(74.8, 34.1, 74.82, 34.12), {
        zoneType: 'RESTRICTED',
        allowsPickup: true,
        allowsDropoff: true,
      });
      assert.equal(res.statusCode, 400, res.payload);
      assert.match(res.payload, /block/i);
    });

    it('refuses an update that leaves a restricted zone blocking nothing', async () => {
      const headers = await loginAdmin();
      await makeCity('SGR', SGR_BOUNDARY);
      const made = await makeZone(headers, 'SGR_RZ', box(74.8, 34.1, 74.82, 34.12), {
        zoneType: 'RESTRICTED',
        allowsPickup: false,
        allowsDropoff: true,
      });
      assert.equal(made.statusCode, 201, made.payload);
      const res = await app.inject({
        method: 'PATCH',
        url: `${ZONES}/${made.json().data.id}`,
        headers,
        payload: { allowsPickup: true },
      });
      assert.equal(res.statusCode, 400, res.payload);
    });

    it('refuses turning an open zone into a restricted zone that blocks nothing', async () => {
      const headers = await loginAdmin();
      await makeCity('SGR', SGR_BOUNDARY);
      const made = await makeZone(headers, 'SGR_SZ', box(74.8, 34.1, 74.82, 34.12));
      const res = await app.inject({
        method: 'PATCH',
        url: `${ZONES}/${made.json().data.id}`,
        headers,
        payload: { zoneType: 'RESTRICTED' },
      });
      assert.equal(res.statusCode, 400, res.payload);
    });

    it('still lets an older restricted zone that blocks nothing be deactivated', async () => {
      const headers = await loginAdmin();
      const cityId = await makeCity('SGR', SGR_BOUNDARY);
      const geoJson = JSON.stringify({
        type: 'Polygon',
        coordinates: box(74.8, 34.1, 74.82, 34.12),
      });
      const rows = await db().client.$queryRaw<Array<{ id: string }>>`
        INSERT INTO service_zones (id, city_id, code, name, zone_type, boundary, allows_pickup, allows_dropoff, is_active, created_at, updated_at)
        VALUES (gen_random_uuid(), ${cityId}::uuid, 'OLD_RZ', 'Old', 'RESTRICTED'::"ServiceZoneType", ST_GeomFromGeoJSON(${geoJson}), true, true, true, NOW(), NOW())
        RETURNING id
      `;
      const res = await app.inject({
        method: 'POST',
        url: `${ZONES}/${rows[0]!.id}/deactivate`,
        headers,
      });
      assert.equal(res.statusCode, 200, res.payload);
    });

    it('stores a rider message and refuses one over 200 characters', async () => {
      const headers = await loginAdmin();
      await makeCity('SGR', SGR_BOUNDARY);
      const made = await makeZone(headers, 'SGR_RZ', box(74.8, 34.1, 74.82, 34.12), {
        zoneType: 'RESTRICTED',
        allowsPickup: false,
        riderMessage: 'No pickups near the cantonment.',
      });
      assert.equal(made.statusCode, 201, made.payload);
      assert.equal(made.json().data.riderMessage, 'No pickups near the cantonment.');

      const tooLong = await makeZone(headers, 'SGR_RZ2', box(74.8, 34.1, 74.82, 34.12), {
        zoneType: 'RESTRICTED',
        allowsPickup: false,
        riderMessage: 'x'.repeat(201),
      });
      assert.equal(tooLong.statusCode, 400, tooLong.payload);
    });

    it('refuses shrinking a city past a zone, and names the zone', async () => {
      const headers = await loginAdmin();
      const cityId = await makeCity('SGR', SGR_BOUNDARY);
      await makeZone(headers, 'SGR_NORTH', box(74.8, 34.15, 74.82, 34.17));
      const res = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${cityId}`,
        headers,
        payload: { boundary: box(74.7, 34.0, 75.0, 34.1) },
      });
      assert.equal(res.statusCode, 409, res.payload);
      assert.match(res.payload, /SGR_NORTH/);
    });

    it('allows shrinking a city past a zone that is inactive', async () => {
      const headers = await loginAdmin();
      const cityId = await makeCity('SGR', SGR_BOUNDARY);
      const zone = await makeZone(headers, 'SGR_NORTH', box(74.8, 34.15, 74.82, 34.17));
      await app.inject({
        method: 'POST',
        url: `${ZONES}/${zone.json().data.id}/deactivate`,
        headers,
      });
      const res = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${cityId}`,
        headers,
        payload: { boundary: box(74.7, 34.0, 75.0, 34.1) },
      });
      assert.equal(res.statusCode, 200, res.payload);
    });

    it('refuses a boundary overlapping another active city, on update and create', async () => {
      const headers = await loginAdmin();
      const cityId = await makeCity('SGR', SGR_BOUNDARY);
      await makeCity('BDG', box(74.5, 33.8, 74.75, 34.05));

      const updated = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${cityId}`,
        headers,
        payload: { boundary: box(74.6, 33.9, 75.0, 34.2) },
      });
      assert.equal(updated.statusCode, 409, updated.payload);
      assert.match(updated.payload, /BDG/);

      const created = await app.inject({
        method: 'POST',
        url: CITIES,
        headers,
        payload: { code: 'NEW', name: 'New', boundary: box(74.6, 33.9, 74.72, 34.02) },
      });
      assert.equal(created.statusCode, 409, created.payload);
      assert.match(created.payload, /BDG/);
    });

    it('allows two cities that only share an edge', async () => {
      const headers = await loginAdmin();
      await makeCity('SGR', SGR_BOUNDARY);
      const res = await app.inject({
        method: 'POST',
        url: CITIES,
        headers,
        payload: { code: 'NXT', name: 'Next door', boundary: box(75.0, 34.0, 75.2, 34.2) },
      });
      assert.equal(res.statusCode, 201, res.payload);
    });

    it('does not count an inactive city as an overlap', async () => {
      const headers = await loginAdmin();
      const oldId = await makeCity('OLD', box(74.6, 33.9, 74.72, 34.02));
      await db().client.city.update({ where: { id: oldId }, data: { isActive: false } });
      const res = await app.inject({
        method: 'POST',
        url: CITIES,
        headers,
        payload: { code: 'NEW', name: 'New', boundary: box(74.6, 33.9, 74.72, 34.02) },
      });
      assert.equal(res.statusCode, 201, res.payload);
    });

    it('checks for overlap when an inactive city is turned on', async () => {
      const headers = await loginAdmin();
      await makeCity('SGR', SGR_BOUNDARY);
      const oldId = await makeCity('OLD', box(74.8, 34.1, 74.9, 34.15));
      await db().client.city.update({ where: { id: oldId }, data: { isActive: false } });
      const res = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${oldId}`,
        headers,
        payload: { isActive: true },
      });
      assert.equal(res.statusCode, 409, res.payload);
      assert.match(res.payload, /SGR/);
    });

    it('keeps the old shape in the audit log after a boundary edit, for city and zone', async () => {
      const headers = await loginAdmin();
      const cityId = await makeCity('SGR', SGR_BOUNDARY);
      const city = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${cityId}`,
        headers,
        payload: { boundary: box(74.65, 34.0, 75.0, 34.2) },
      });
      assert.equal(city.statusCode, 200, city.payload);
      const cityLog = await db().client.adminActivityLog.findFirst({
        where: { entityType: 'city', entityId: cityId },
        orderBy: { createdAt: 'desc' },
      });
      const cityBefore = (cityLog?.metadata as { before?: { boundary?: number[][][] } }).before;
      assert.deepEqual(cityBefore?.boundary, SGR_BOUNDARY);

      const oldZone = box(74.8, 34.1, 74.82, 34.12);
      const made = await makeZone(headers, 'SGR_SZ', oldZone);
      const zoneId = made.json().data.id as string;
      const zone = await app.inject({
        method: 'PATCH',
        url: `${ZONES}/${zoneId}`,
        headers,
        payload: { coordinates: box(74.8, 34.1, 74.83, 34.12) },
      });
      assert.equal(zone.statusCode, 200, zone.payload);
      const zoneLog = await db().client.adminActivityLog.findFirst({
        where: { entityType: 'service_zone', entityId: zoneId, action: 'UPDATE' },
        orderBy: { createdAt: 'desc' },
      });
      const zoneBefore = (zoneLog?.metadata as { before?: { boundary?: number[][][] } }).before;
      assert.deepEqual(zoneBefore?.boundary, oldZone);
    });

    it('leaves surge areas out of the zone list', async () => {
      const headers = await loginAdmin();
      const cityId = await makeCity('SGR', SGR_BOUNDARY);
      const geoJson = JSON.stringify({
        type: 'Polygon',
        coordinates: box(74.8, 34.1, 74.82, 34.12),
      });
      await db().client.$executeRaw`
        INSERT INTO service_zones (id, city_id, code, name, zone_type, boundary, allows_pickup, allows_dropoff, is_active, created_at, updated_at)
        VALUES (gen_random_uuid(), ${cityId}::uuid, 'SGR_SURGE', 'Surge', 'SURGE'::"ServiceZoneType", ST_GeomFromGeoJSON(${geoJson}), true, true, true, NOW(), NOW())
      `;
      await makeZone(headers, 'SGR_SZ', box(74.8, 34.1, 74.82, 34.12));

      const listed = await app.inject({ method: 'GET', url: `${ZONES}?cityCode=SGR`, headers });
      const codes = (listed.json().data as Array<{ code: string }>).map((z) => z.code);
      assert.deepEqual(codes, ['SGR_SZ']);
    });

    it('stores and returns where rides can start, and the surge cap', async () => {
      const headers = await loginAdmin();
      const cityId = await makeCity('SGR', SGR_BOUNDARY);

      const before = await app.inject({ method: 'GET', url: `${CITIES}/${cityId}`, headers });
      assert.equal(before.json().data.coverageMode, 'WHOLE_CITY');
      assert.equal(before.json().data.maxSurgeMultiplier, 2);

      const res = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${cityId}`,
        headers,
        payload: { coverageMode: 'ZONES_ONLY' },
      });
      assert.equal(res.statusCode, 200, res.payload);
      assert.equal(res.json().data.coverageMode, 'ZONES_ONLY');

      const list = await app.inject({ method: 'GET', url: CITIES, headers });
      const row = (list.json().data as Array<{ code: string; coverageMode: string }>).find(
        (c) => c.code === 'SGR',
      );
      assert.equal(row?.coverageMode, 'ZONES_ONLY');
    });

    it('parses activeOnly strictly for cities, states, and service zones', async () => {
      const headers = await loginAdmin();
      await ensureCountry();
      const sgrId = await makeCity('SGR', SGR_BOUNDARY);
      const jmuId = await makeCity('JMU', box(74.8, 32.6, 75.0, 32.8));
      await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${jmuId}`,
        headers,
        payload: { isActive: false },
      });

      const defaultCities = await app.inject({ method: 'GET', url: CITIES, headers });
      assert.equal(defaultCities.statusCode, 200, defaultCities.payload);
      const defaultCodes = (defaultCities.json().data as Array<{ code: string }>).map(
        (c) => c.code,
      );
      assert.ok(defaultCodes.includes('SGR'));
      assert.ok(defaultCodes.includes('JMU'));

      const allCities = await app.inject({
        method: 'GET',
        url: `${CITIES}?activeOnly=false`,
        headers,
      });
      assert.equal(allCities.statusCode, 200, allCities.payload);
      const allRows = allCities.json().data as Array<{ code: string; isActive: boolean }>;
      assert.equal(allRows.find((c) => c.code === 'SGR')?.isActive, true);
      assert.equal(allRows.find((c) => c.code === 'JMU')?.isActive, false);

      const zeroCities = await app.inject({
        method: 'GET',
        url: `${CITIES}?activeOnly=0`,
        headers,
      });
      assert.equal(zeroCities.statusCode, 200, zeroCities.payload);
      assert.ok((zeroCities.json().data as Array<{ code: string }>).some((c) => c.code === 'JMU'));

      const activeCities = await app.inject({
        method: 'GET',
        url: `${CITIES}?activeOnly=true`,
        headers,
      });
      assert.equal(activeCities.statusCode, 200, activeCities.payload);
      const activeCodes = (activeCities.json().data as Array<{ code: string }>).map((c) => c.code);
      assert.ok(activeCodes.includes('SGR'));
      assert.ok(!activeCodes.includes('JMU'));

      const badCities = await app.inject({
        method: 'GET',
        url: `${CITIES}?activeOnly=invalid`,
        headers,
      });
      assert.equal(badCities.statusCode, 400, badCities.payload);

      // Same strict query parsing for states
      const activeState = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/geographic/states',
        headers,
        payload: { countryCode: 'IN', code: 'KA', name: 'Karnataka', isActive: true },
      });
      assert.equal(activeState.statusCode, 201, activeState.payload);
      const inactiveState = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/geographic/states',
        headers,
        payload: { countryCode: 'IN', code: 'TN', name: 'Tamil Nadu', isActive: false },
      });
      assert.equal(inactiveState.statusCode, 201, inactiveState.payload);

      const allStates = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/geographic/states?countryCode=IN&activeOnly=false',
        headers,
      });
      assert.equal(allStates.statusCode, 200, allStates.payload);
      const stateCodes = (allStates.json().data as Array<{ code: string }>).map((s) => s.code);
      assert.ok(stateCodes.includes('KA'));
      assert.ok(stateCodes.includes('TN'));

      const onlyActiveStates = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/geographic/states?countryCode=IN&activeOnly=true',
        headers,
      });
      assert.equal(onlyActiveStates.statusCode, 200, onlyActiveStates.payload);
      const activeStateCodes = (onlyActiveStates.json().data as Array<{ code: string }>).map(
        (s) => s.code,
      );
      assert.ok(activeStateCodes.includes('KA'));
      assert.ok(!activeStateCodes.includes('TN'));

      // Same strict query parsing for service zones
      const activeZone = await makeZone(headers, 'SGR_ON', box(74.8, 34.1, 74.82, 34.12), {
        isActive: true,
      });
      assert.equal(activeZone.statusCode, 201, activeZone.payload);
      const inactiveZone = await makeZone(headers, 'SGR_OFF', box(74.83, 34.1, 74.85, 34.12), {
        isActive: false,
      });
      assert.equal(inactiveZone.statusCode, 201, inactiveZone.payload);

      const allZonesRes = await app.inject({
        method: 'GET',
        url: `${ZONES}?cityCode=SGR&activeOnly=false`,
        headers,
      });
      assert.equal(allZonesRes.statusCode, 200, allZonesRes.payload);
      const allZoneCodes = (allZonesRes.json().data as Array<{ code: string }>).map((z) => z.code);
      assert.ok(allZoneCodes.includes('SGR_ON'));
      assert.ok(allZoneCodes.includes('SGR_OFF'));

      const activeZonesRes = await app.inject({
        method: 'GET',
        url: `${ZONES}?cityCode=SGR&activeOnly=true`,
        headers,
      });
      assert.equal(activeZonesRes.statusCode, 200, activeZonesRes.payload);
      const activeZoneCodes = (activeZonesRes.json().data as Array<{ code: string }>).map(
        (z) => z.code,
      );
      assert.ok(activeZoneCodes.includes('SGR_ON'));
      assert.ok(!activeZoneCodes.includes('SGR_OFF'));

      // Audit log captures deactivation transition on SGR
      const deactivated = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${sgrId}`,
        headers,
        payload: { isActive: false },
      });
      assert.equal(deactivated.statusCode, 200, deactivated.payload);
      const audit = await db().client.adminActivityLog.findFirst({
        where: { entityType: 'city', entityId: sgrId },
        orderBy: { createdAt: 'desc' },
      });
      assert.match(audit?.summary ?? '', /Deactivated city SGR/);
    });

    it('keeps an inactive city inactive on partial PATCH omitting isActive, and clears state text when stateId is null', async () => {
      const headers = await loginAdmin();
      await ensureCountry();
      const stateRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/geographic/states',
        headers,
        payload: { countryCode: 'IN', code: 'JK', name: 'Jammu and Kashmir' },
      });
      const stateId = stateRes.json().data.id as string;
      const cityId = await makeCity('JMU', box(74.8, 32.6, 75.0, 32.8));

      const setup = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${cityId}`,
        headers,
        payload: { stateId, isActive: false },
      });
      assert.equal(setup.statusCode, 200, setup.payload);
      assert.equal(setup.json().data.state, 'Jammu and Kashmir');
      assert.equal(setup.json().data.isActive, false);

      const renamed = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${cityId}`,
        headers,
        payload: { name: 'Jammu City' },
      });
      assert.equal(renamed.statusCode, 200, renamed.payload);
      assert.equal(renamed.json().data.name, 'Jammu City');
      assert.equal(renamed.json().data.isActive, false);

      const cleared = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${cityId}`,
        headers,
        payload: { stateId: null },
      });
      assert.equal(cleared.statusCode, 200, cleared.payload);
      assert.equal(cleared.json().data.stateId, null);
      assert.equal(cleared.json().data.state, null);
      assert.equal(cleared.json().data.isActive, false);
    });

    it('protects GLOBAL placeholder city from deactivation and boundary attachment', async () => {
      const headers = await loginAdmin();
      const globalId = await ensureCity('GLOBAL', 'All cities (global)');

      const deactivate = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${globalId}`,
        headers,
        payload: { isActive: false },
      });
      assert.equal(deactivate.statusCode, 409, deactivate.payload);

      const attachBoundary = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${globalId}`,
        headers,
        payload: { boundary: box(77.5, 12.9, 77.7, 13.1) },
      });
      assert.equal(attachBoundary.statusCode, 409, attachBoundary.payload);
    });

    it('returns 409 with structured details for duplicate city code/name (inactive and active) instead of 500', async () => {
      const headers = await loginAdmin();
      await ensureCountry();
      const jkRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/geographic/states',
        headers,
        payload: { countryCode: 'IN', code: 'JK', name: 'Jammu and Kashmir' },
      });
      const jkId = jkRes.json().data.id as string;
      const mhRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/geographic/states',
        headers,
        payload: { countryCode: 'IN', code: 'MH', name: 'Maharashtra' },
      });
      const mhId = mhRes.json().data.id as string;

      const jmuId = await makeCity('JMU', box(74.8, 32.6, 75.0, 32.8));
      const setInactive = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${jmuId}`,
        headers,
        payload: { name: 'Jammu', stateId: jkId, isActive: false },
      });
      assert.equal(setInactive.statusCode, 200, setInactive.payload);

      // Same code (case-insensitive) against inactive city
      const dupCode = await app.inject({
        method: 'POST',
        url: CITIES,
        headers,
        payload: {
          code: 'jmu',
          name: 'Jammu New',
          stateId: jkId,
          boundary: box(74.8, 32.6, 75.0, 32.8),
        },
      });
      assert.equal(dupCode.statusCode, 409, dupCode.payload);
      assert.equal(dupCode.json().error.code, 'CITY_EXISTS_INACTIVE');
      assert.deepEqual(dupCode.json().error.details, {
        existingCityId: jmuId,
        existingCityCode: 'JMU',
        existingCityName: 'Jammu',
        isActive: false,
        matchBy: 'code',
      });

      // Same name (case-insensitive) in same state with different code against inactive city
      const dupName = await app.inject({
        method: 'POST',
        url: CITIES,
        headers,
        payload: {
          code: 'JM2',
          name: 'jammu',
          stateId: jkId,
          boundary: box(74.8, 32.6, 75.0, 32.8),
        },
      });
      assert.equal(dupName.statusCode, 409, dupName.payload);
      assert.equal(dupName.json().error.code, 'CITY_EXISTS_INACTIVE');
      assert.deepEqual(dupName.json().error.details, {
        existingCityId: jmuId,
        existingCityCode: 'JMU',
        existingCityName: 'Jammu',
        isActive: false,
        matchBy: 'name',
      });

      // Same name in a DIFFERENT state with a different code is allowed
      const diffState = await app.inject({
        method: 'POST',
        url: CITIES,
        headers,
        payload: {
          code: 'JMM',
          name: 'Jammu',
          stateId: mhId,
          boundary: box(72.8, 19.0, 73.0, 19.2),
        },
      });
      assert.equal(diffState.statusCode, 201, diffState.payload);

      // Renaming another city in the same state to an existing inactive city's name is rejected
      const otherId = await makeCity('OTH', box(75.1, 32.6, 75.3, 32.8));
      await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${otherId}`,
        headers,
        payload: { stateId: jkId },
      });
      const dupRename = await app.inject({
        method: 'PATCH',
        url: `${CITIES}/${otherId}`,
        headers,
        payload: { name: 'JAMMU' },
      });
      assert.equal(dupRename.statusCode, 409, dupRename.payload);
      assert.equal(dupRename.json().error.code, 'CITY_EXISTS_INACTIVE');

      // Duplicate against an active city returns CITY_ALREADY_EXISTS
      const dupActive = await app.inject({
        method: 'POST',
        url: CITIES,
        headers,
        payload: {
          code: 'OTH',
          name: 'Other Duplicate',
          stateId: jkId,
          boundary: box(75.1, 32.6, 75.3, 32.8),
        },
      });
      assert.equal(dupActive.statusCode, 409, dupActive.payload);
      assert.equal(dupActive.json().error.code, 'CITY_ALREADY_EXISTS');
      assert.equal(dupActive.json().error.details.isActive, true);
    });
  });

  it('rejects invalid polygon geometry', async () => {
    const authHeader = await loginAdmin();
    await ensureCity('SGR', 'Srinagar');

    const rejected = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/geographic/service-zones',
      headers: authHeader,
      payload: {
        cityCode: 'SGR',
        code: 'BAD',
        name: 'Bad Zone',
        zoneType: 'SERVICE',
        coordinates: [
          [
            [0, 0],
            [1, 1],
          ],
        ],
      },
    });
    assert.equal(rejected.statusCode, 400, rejected.payload);
  });
});
