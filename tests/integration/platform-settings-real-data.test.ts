import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import './helpers/load-test-env.js';
import { bootApp, db, loginAs, resetState } from './helpers/harness.js';
import { auditRows } from './helpers/audit.js';
import { grantRole } from './helpers/fixtures.js';
import { hashPassword } from '../../src/modules/auth/utils/password.js';
import { appendErrorEvent } from '../../src/modules/admin/monitoring-management/monitoring.store.js';

const ADMIN_PHONE = '+919876548101';
const ADMIN_EMAIL = 'platform-real-data-admin@zaroorat.test';
const ADMIN_PASSWORD = 'Admin@12345';

describe('platform settings real-data integration & runtime wiring', () => {
  let app: FastifyInstance;

  before(async () => {
    app = await bootApp();
    await db().client.systemSetting.deleteMany({
      where: { category: { in: ['otp', 'security', 'general', 'integrations.push'] } },
    });
  });
  after(async () => {
    await db().client.systemSetting.deleteMany({
      where: { category: { in: ['otp', 'security', 'general', 'integrations.push'] } },
    });
    await app.close();
  });
  beforeEach(async () => {
    await resetState();
    await db().client.systemSetting.deleteMany({
      where: { category: { in: ['otp', 'security', 'general', 'integrations.push'] } },
    });
  });
  afterEach(async () => {
    await db().client.systemSetting.deleteMany({
      where: { category: { in: ['otp', 'security', 'general', 'integrations.push'] } },
    });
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
    const body = loggedIn.json();
    return {
      userId: body.user.id as string,
      authHeader: { authorization: `Bearer ${body.accessToken}` },
    };
  }

  it('push settings support fcm & mock honestly and ignore placeholder mock_ keys', async () => {
    const admin = await loginAdmin();

    // Saving a mock_ key keeps fcm.configured === false and test fails when provider = fcm
    const putMockKey = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/integrations/push',
      headers: admin.authHeader,
      payload: { provider: 'fcm', fcmServerKey: 'mock_placeholder_key' },
    });
    assert.equal(putMockKey.statusCode, 200, putMockKey.payload);
    const pushView = putMockKey.json().data;
    assert.equal(pushView.provider, 'fcm');
    assert.equal(pushView.fcm.configured, false);
    assert.equal(pushView.configured, false);

    const probeMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settings/integrations/push/test',
      headers: admin.authHeader,
      payload: {},
    });
    assert.equal(probeMissing.statusCode, 200, probeMissing.payload);
    assert.equal(probeMissing.json().data.ok, false);
    assert.match(probeMissing.json().data.message, /missing/i);

    // Switching back to mock succeeds cleanly without blocking
    const putMock = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/integrations/push',
      headers: admin.authHeader,
      payload: { provider: 'mock' },
    });
    assert.equal(putMock.statusCode, 200, putMock.payload);
    assert.equal(putMock.json().data.provider, 'mock');
  });

  it('map settings expose live capabilities & clientSdkConfigured truth without exposing secrets', async () => {
    const admin = await loginAdmin();

    const initial = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/settings/maps',
      headers: admin.authHeader,
    });
    assert.equal(initial.statusCode, 200, initial.payload);
    const google = initial.json().data.providers.google;
    assert.equal(typeof google.clientSdkConfigured, 'boolean');
    assert.ok(Array.isArray(google.capabilities));
    assert.ok(google.capabilities.includes('geocode'));
    assert.equal('apiKey' in google, false);
    assert.equal('clientSdkKey' in google, false);
  });

  it('monitoring health evaluates DB payment config and errors stream reads captured error events', async () => {
    const admin = await loginAdmin();

    // Configure payment gateway to mock explicitly in DB and ensure health marks it degraded (not healthy)
    const putPay = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/integrations/payment',
      headers: admin.authHeader,
      payload: { activeProvider: 'mock' },
    });
    assert.equal(putPay.statusCode, 200, putPay.payload);

    await appendErrorEvent({
      id: 'err-mon-test-1',
      message: 'Simulated 500 error for monitoring verification',
      source: 'GET /api/v1/admin/monitoring/test-error',
      severity: 'error',
      metadata: { statusCode: 500, requestId: 'req-mon-test-1' },
    });

    const healthRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/monitoring/health',
      headers: admin.authHeader,
    });
    assert.equal(healthRes.statusCode, 200, healthRes.payload);
    const components = healthRes.json().components as Array<{
      name: string;
      status: string;
      message?: string;
    }>;
    const paymentComp = components.find((c) => c.name === 'payment');
    assert.ok(paymentComp, 'payment component present');
    assert.equal(paymentComp.status, 'degraded');

    const errorsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/monitoring/errors?limit=20',
      headers: admin.authHeader,
    });
    assert.equal(errorsRes.statusCode, 200, errorsRes.payload);
    const errList = errorsRes.json().data as Array<{ id: string; message: string }>;
    assert.ok(
      errList.some((e) => e.id === 'err-mon-test-1'),
      'expected appended 5xx error event in /monitoring/errors',
    );
  });

  it('general platform settings update writes structured before/after audit log', async () => {
    const admin = await loginAdmin();

    const update = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/general',
      headers: admin.authHeader,
      payload: { platformName: 'Zaroorat QA', currency: 'USD' },
    });
    assert.equal(update.statusCode, 200, update.payload);
    assert.equal(update.json().data.platformName.value, 'Zaroorat QA');
    assert.equal(update.json().data.currency.value, 'USD');

    const logs = await auditRows('general_settings');
    assert.ok(logs.length >= 1, 'expected audit log entry for general_settings');
    const latest = logs[logs.length - 1]!;
    const meta = (latest.metadata ?? {}) as {
      before?: Record<string, unknown>;
      after?: Record<string, unknown>;
      result?: string;
    };
    assert.ok(meta.before, 'audit metadata has before state');
    assert.ok(meta.after, 'audit metadata has after state');
    assert.equal(meta.result, 'SUCCESS');
    assert.ok(Object.values(meta.after ?? {}).includes('Zaroorat QA'));
  });

  it('OTP settings enabled=false blocks /auth/otp/send dynamically with 403 OTP_DISABLED', async () => {
    const admin = await loginAdmin();

    const disableOtp = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings/otp',
      headers: admin.authHeader,
      payload: { enabled: false },
    });
    assert.equal(disableOtp.statusCode, 200, disableOtp.payload);

    try {
      const blocked = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/otp/send',
        payload: { phoneNumber: '+919876548199' },
      });
      assert.equal(blocked.statusCode, 403, blocked.payload);
      assert.equal(blocked.json().error.code, 'OTP_DISABLED');
    } finally {
      await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/otp',
        headers: admin.authHeader,
        payload: { enabled: true },
      });
    }
  });

  it('security policy passwordMinLength enforces staff password validation on create', async () => {
    const admin = await loginAdmin();

    const setPolicy = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/security/policy',
      headers: admin.authHeader,
      payload: { passwordMinLength: 14 },
    });
    assert.equal(setPolicy.statusCode, 200, setPolicy.payload);
    assert.equal(setPolicy.json().passwordMinLength, 14);

    const shortAttempt = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/users',
      headers: admin.authHeader,
      payload: {
        firstName: 'Short',
        lastName: 'Pass',
        email: 'shortpass@zaroorat.test',
        phoneNumber: '+919876548155',
        password: 'TooShort1!',
        role: 'support',
      },
    });
    assert.equal(shortAttempt.statusCode, 400, shortAttempt.payload);

    const validAttempt = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/users',
      headers: admin.authHeader,
      payload: {
        firstName: 'Strong',
        lastName: 'Pass',
        email: 'strongpass@zaroorat.test',
        phoneNumber: '+919876548156',
        password: 'VeryStrongPass14!',
        role: 'support',
      },
    });
    assert.equal(validAttempt.statusCode, 201, validAttempt.payload);
  });
});
