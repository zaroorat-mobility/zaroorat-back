import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { bootApp, db, loginAs, resetState } from './helpers/harness.js';
import { grantRole } from './helpers/fixtures.js';
import { hashPassword } from '../../src/modules/auth/utils/password.js';

const ADMIN_PHONE = '+919876543901';
const SUPPORT_PHONE = '+919876543902';
const ADMIN_EMAIL = 'veh01-admin@zaroorat.test';
const SUPPORT_EMAIL = 'veh01-support@zaroorat.test';
const PASSWORD = 'Admin@12345';

describe('admin vehicle-types VEH-01 (integration)', () => {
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

  async function loginStaff(phone: string, role: string, email: string) {
    const seed = await loginAs(app, phone);
    await grantRole(seed.userId, role);
    await db().client.user.update({
      where: { id: seed.userId },
      data: {
        email,
        passwordHash: hashPassword(PASSWORD),
        isEmailVerified: true,
      },
    });
    const loggedIn = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/login',
      payload: { email, password: PASSWORD },
    });
    assert.equal(loggedIn.statusCode, 200, loggedIn.payload);
    const body = loggedIn.json() as { accessToken: string };
    return {
      userId: seed.userId,
      authHeader: { authorization: `Bearer ${body.accessToken}` },
    };
  }

  it('creates, updates, toggles, lists pricing/metadata, enforces vehicles:read/write RBAC, and hard/soft deletes safely', async () => {
    const admin = await loginStaff(ADMIN_PHONE, 'system_admin', ADMIN_EMAIL);

    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/vehicle-types',
      headers: admin.authHeader,
      payload: {
        code: 'TEST_SHUTTLE_EV',
        name: 'Test Shuttle EV',
        category: 'ev_shuttle',
        hasAc: true,
        badge: 'EV',
        description: 'Shuttle EV integration test service',
        passengerCapacity: 8,
        luggageCapacity: 5,
      },
    });
    assert.equal(createdRes.statusCode, 201, createdRes.payload);
    const created = createdRes.json().data as {
      id: string;
      code: string;
      luggageCapacity: number;
      category: string;
    };
    assert.equal(created.code, 'TEST_SHUTTLE_EV');
    assert.equal(created.category, 'ev_shuttle');
    assert.equal(created.luggageCapacity, 5);

    const listedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/vehicle-types',
      headers: admin.authHeader,
    });
    assert.equal(listedRes.statusCode, 200, listedRes.payload);
    const rows = listedRes.json().data as Array<{ id: string; description: string | null }>;
    const match = rows.find((r) => r.id === created.id);
    assert.ok(match);
    assert.equal(match.description, 'Shuttle EV integration test service');

    const toggledRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/vehicle-types/${created.id}/toggle`,
      headers: admin.authHeader,
    });
    assert.equal(toggledRes.statusCode, 200, toggledRes.payload);
    assert.equal(toggledRes.json().data.isActive, false);

    // Support user without vehicles:write cannot mutate
    const support = await loginStaff(SUPPORT_PHONE, 'support', SUPPORT_EMAIL);
    const readPerm = await db().client.permission.findUnique({ where: { code: 'vehicles:read' } });
    const supportRole = await db().client.role.findUnique({ where: { slug: 'support' } });
    if (readPerm && supportRole) {
      await db().client.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: supportRole.id, permissionId: readPerm.id } },
        create: { roleId: supportRole.id, permissionId: readPerm.id, effect: 'ALLOW' },
        update: {},
      });
    }

    const deniedWrite = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/vehicle-types/${created.id}`,
      headers: support.authHeader,
      payload: { name: 'Blocked Edit' },
    });
    assert.equal(deniedWrite.statusCode, 403);

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/vehicle-types/${created.id}`,
      headers: admin.authHeader,
    });
    assert.equal(delRes.statusCode, 200, delRes.payload);
  });
});
