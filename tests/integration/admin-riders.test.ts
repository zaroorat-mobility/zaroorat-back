import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { bootApp, db, loginAs, resetState } from './helpers/harness.js';
import {
  grantRole,
  makeDriver,
  makeRide,
  makeRideRequest,
  makeVehicle,
  vehicleTypeIdByCode,
} from './helpers/fixtures.js';
import { hashPassword } from '../../src/modules/auth/utils/password.js';

const ADMIN_PHONE = '+919876542001';
const RIDER_PHONE = '+919876542002';
const SUPPORT_PHONE = '+919876542003';
const ADMIN_EMAIL = 'rider-admin@zaroorat.test';
const ADMIN_PASSWORD = 'Admin@12345';

describe('admin riders (integration)', () => {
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

  async function loginStaff(phone: string, role: string, email = ADMIN_EMAIL) {
    const seed = await loginAs(app, phone);
    await grantRole(seed.userId, role);
    await db().client.user.update({
      where: { id: seed.userId },
      data: {
        email,
        passwordHash: hashPassword(ADMIN_PASSWORD),
        isEmailVerified: true,
      },
    });
    const loggedIn = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/login',
      payload: { email, password: ADMIN_PASSWORD },
    });
    if (loggedIn.statusCode !== 200) {
      throw new Error(`staff login failed: ${loggedIn.payload}`);
    }
    const body = loggedIn.json();
    return {
      userId: body.user.id as string,
      authHeader: { authorization: `Bearer ${body.accessToken}` },
    };
  }

  async function seedRider() {
    const rider = await loginAs(app, RIDER_PHONE);
    await db().client.userProfile.upsert({
      where: { userId: rider.userId },
      create: { userId: rider.userId, firstName: 'Aamina', lastName: 'Jan' },
      update: { firstName: 'Aamina', lastName: 'Jan' },
    });
    await db().client.emergencyContact.create({
      data: {
        userId: rider.userId,
        contactName: 'Father',
        phoneNumber: '+919876542099',
        relationship: 'parent',
        priority: 1,
      },
    });
    await db().client.customerWallet.create({
      data: { userId: rider.userId, balance: 250, lockedBalance: 0 },
    });
    return rider;
  }

  it('lists riders and returns detail for staff with riders:read', async () => {
    const admin = await loginStaff(ADMIN_PHONE, 'system_admin');
    const rider = await seedRider();

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders',
      headers: admin.authHeader,
    });
    assert.equal(listed.statusCode, 200, listed.payload);
    const listBody = listed.json();
    assert.ok(listBody.data.some((row: { id: string }) => row.id === rider.userId));
    const match = listBody.data.find((row: { id: string }) => row.id === rider.userId);
    assert.equal(match.fullName, 'Aamina Jan');
    assert.equal(match.riderStatus, 'active');
    assert.equal(match.walletBalance, 250);
    assert.equal(match.emergencyContacts.length, 1);

    assert.ok(listBody.counts && typeof listBody.counts.all === 'number');
    assert.ok(listBody.cohortLtv && typeof listBody.cohortLtv.totalGmv === 'number');
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/riders/${rider.userId}`,
      headers: admin.authHeader,
    });
    assert.equal(detail.statusCode, 200, detail.payload);
    const riderDetail = detail.json().data;
    assert.equal(riderDetail.id, rider.userId);
    assert.equal(riderDetail.fullName, 'Aamina Jan');
    assert.equal(riderDetail.languageCode, 'en');
    assert.ok(Array.isArray(riderDetail.rideHistory));
    assert.ok(Array.isArray(riderDetail.ledger));
    assert.ok(Array.isArray(riderDetail.timeline));
    assert.ok(
      riderDetail.timeline.some((evt: { action: string }) => evt.action.includes('Created')),
    );
  });

  it('suspends, blocks, and activates a rider with riders:write', async () => {
    const admin = await loginStaff(ADMIN_PHONE, 'system_admin');
    const rider = await seedRider();

    const suspended = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/riders/${rider.userId}/suspend`,
      headers: admin.authHeader,
      payload: { notes: 'Too many cancellations' },
    });
    assert.equal(suspended.statusCode, 200, suspended.payload);
    assert.equal(suspended.json().data.riderStatus, 'suspended');

    const userAfterSuspend = await db().client.user.findUniqueOrThrow({
      where: { id: rider.userId },
    });
    assert.equal(userAfterSuspend.status, 'SUSPENDED');

    const blocked = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/riders/${rider.userId}/block`,
      headers: admin.authHeader,
      payload: { notes: 'Fraud review' },
    });
    assert.equal(blocked.statusCode, 200, blocked.payload);
    assert.equal(blocked.json().data.riderStatus, 'blocked');

    const activated = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/riders/${rider.userId}/activate`,
      headers: admin.authHeader,
      payload: { notes: 'Cleared after review' },
    });
    assert.equal(activated.statusCode, 200, activated.payload);
    assert.equal(activated.json().data.riderStatus, 'active');
    assert.ok(
      activated
        .json()
        .data.timeline.some(
          (evt: { action: string; notes?: string }) =>
            evt.action.includes('Activated') || evt.notes?.includes('Cleared'),
        ),
    );
  });

  it('lets support read riders but not change status', async () => {
    const support = await loginStaff(SUPPORT_PHONE, 'support', 'support-rider@zaroorat.test');
    const rider = await seedRider();

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders',
      headers: support.authHeader,
    });
    assert.equal(listed.statusCode, 200, listed.payload);

    const denied = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/riders/${rider.userId}/suspend`,
      headers: support.authHeader,
      payload: { notes: 'nope' },
    });
    assert.equal(denied.statusCode, 403);
  });

  it('refuses rider management for a customer token', async () => {
    const customer = await loginAs(app, RIDER_PHONE);
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders',
      headers: customer.authHeader,
    });
    assert.equal(listed.statusCode, 403);
  });

  it('returns 404 for unknown rider ids', async () => {
    const admin = await loginStaff(ADMIN_PHONE, 'system_admin');
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders/00000000-0000-7000-8000-000000000099',
      headers: admin.authHeader,
    });
    assert.equal(missing.statusCode, 404);
  });

  it('CUST-01: calculates customer totalGmv, commission, and separated gst with IST date filters', async () => {
    const admin = await loginStaff(ADMIN_PHONE, 'system_admin');
    const rider = await seedRider();
    const driverUser = await loginAs(app, '+919876542088');
    const driverId = await makeDriver(driverUser.userId);
    const vTypeId = await vehicleTypeIdByCode('AUTO');
    const vId = await makeVehicle(vTypeId);

    const day1 = new Date('2026-10-10T10:00:00.000Z');
    const day2 = new Date('2026-10-20T10:00:00.000Z');

    const req1 = await makeRideRequest(rider.userId, vTypeId);
    const ride1 = await makeRide({
      requestId: req1,
      customerId: rider.userId,
      driverId,
      vehicleId: vId,
      vehicleTypeId: vTypeId,
      status: 'COMPLETED',
    });
    await db().client.$executeRaw`
      UPDATE "rides" SET "completed_at" = ${day1} WHERE "id" = ${ride1}::uuid
    `;
    await db().client.rideFare.create({
      data: {
        rideId: ride1,
        currency: 'INR',
        baseFare: 100,
        distanceFare: 300,
        timeFare: 100,
        subtotal: 500,
        taxAmount: 25,
        totalFare: 500,
        driverEarning: 425,
        platformCommission: 50,
      },
    });
    await db().client.paymentLedgerEntry.createMany({
      data: [
        {
          entryGroup: randomUUID(),
          account: 'PLATFORM_COMMISSION',
          direction: 'CREDIT',
          amount: 50,
          referenceType: 'RIDE',
          referenceId: ride1,
          createdAt: day1,
        },
        {
          entryGroup: randomUUID(),
          account: 'TAX_PAYABLE',
          direction: 'CREDIT',
          amount: 25,
          referenceType: 'RIDE',
          referenceId: ride1,
          createdAt: day1,
        },
      ],
    });

    await db().client.$executeRaw`
      UPDATE "ride_requests" SET "status" = 'MATCHED' WHERE "id" = ${req1}::uuid
    `;
    const req2 = await makeRideRequest(rider.userId, vTypeId);
    const ride2 = await makeRide({
      requestId: req2,
      customerId: rider.userId,
      driverId,
      vehicleId: vId,
      vehicleTypeId: vTypeId,
      status: 'COMPLETED',
    });
    await db().client.$executeRaw`
      UPDATE "rides" SET "completed_at" = ${day2} WHERE "id" = ${ride2}::uuid
    `;
    await db().client.rideFare.create({
      data: {
        rideId: ride2,
        currency: 'INR',
        baseFare: 100,
        distanceFare: 150,
        timeFare: 50,
        subtotal: 300,
        taxAmount: 15,
        totalFare: 300,
        driverEarning: 255,
        platformCommission: 30,
      },
    });
    await db().client.paymentLedgerEntry.create({
      data: {
        entryGroup: randomUUID(),
        account: 'PLATFORM_COMMISSION',
        direction: 'CREDIT',
        amount: 30,
        referenceType: 'RIDE',
        referenceId: ride2,
        createdAt: day2,
      },
    });

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders',
      headers: admin.authHeader,
    });
    assert.equal(listed.statusCode, 200, listed.payload);
    const listedMatch = listed.json().data.find((r: { id: string }) => r.id === rider.userId);
    assert.deepEqual(listedMatch.ltv, {
      totalGmv: 800,
      commission: 80,
      gst: 40,
      completedRides: 2,
      currency: 'INR',
      reportingTimeZone: 'Asia/Kolkata',
    });

    const filtered = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/riders/${rider.userId}?startDate=2026-10-15&endDate=2026-10-25`,
      headers: admin.authHeader,
    });
    assert.equal(filtered.statusCode, 200, filtered.payload);
    assert.deepEqual(filtered.json().data.ltv, {
      totalGmv: 300,
      commission: 30,
      gst: 15,
      completedRides: 1,
      currency: 'INR',
      reportingTimeZone: 'Asia/Kolkata',
      startDate: '2026-10-15',
      endDate: '2026-10-25',
    });

    const badRange = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/riders/${rider.userId}?startDate=2026-10-25&endDate=2026-10-15`,
      headers: admin.authHeader,
    });
    assert.equal(badRange.statusCode, 400);
  });

  it('serves overview aggregates and deletion requests including ERASED rows with RBAC', async () => {
    const admin = await loginStaff(ADMIN_PHONE, 'system_admin');
    const riderPending = await seedRider();
    const riderErased = await loginAs(app, '+919876542077');

    await db().client.userProfile.upsert({
      where: { userId: riderErased.userId },
      create: { userId: riderErased.userId, firstName: 'Erased', lastName: 'User' },
      update: { firstName: 'Erased', lastName: 'User' },
    });

    const now = new Date();
    const future = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    await db().client.accountDeletionRequest.create({
      data: {
        userId: riderPending.userId,
        status: 'PENDING',
        requestedAt: now,
        scheduledFor: future,
      },
    });
    await db().client.accountDeletionRequest.create({
      data: {
        userId: riderErased.userId,
        status: 'ERASED',
        requestedAt: new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000),
        scheduledFor: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
        erasedAt: now,
      },
    });
    await db().client.user.update({
      where: { id: riderErased.userId },
      data: { deletedAt: now },
    });

    const overview = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders/overview',
      headers: admin.authHeader,
    });
    assert.equal(overview.statusCode, 200, overview.payload);
    const overviewBody = overview.json().data;
    assert.equal(overviewBody.counts.pendingDeletionRequests, 1);
    assert.ok(overviewBody.counts.totalCustomers >= 1);
    assert.ok(Array.isArray(overviewBody.recentCustomers));
    assert.ok(
      overviewBody.upcomingDeletions.some(
        (d: { userId: string; status: string }) =>
          d.userId === riderPending.userId && d.status === 'PENDING',
      ),
    );

    const allDeletions = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders/deletion-requests',
      headers: admin.authHeader,
    });
    assert.equal(allDeletions.statusCode, 200, allDeletions.payload);
    const delBody = allDeletions.json();
    assert.equal(delBody.counts.pending, 1);
    assert.equal(delBody.counts.erased, 1);
    assert.ok(
      delBody.data.some(
        (d: { userId: string; status: string }) =>
          d.userId === riderErased.userId && d.status === 'ERASED',
      ),
      'Expected ERASED deletion request to remain visible when users.deletedAt is set',
    );

    const pendingOnly = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders/deletion-requests?status=PENDING',
      headers: admin.authHeader,
    });
    assert.equal(pendingOnly.statusCode, 200, pendingOnly.payload);
    assert.equal(pendingOnly.json().data.length, 1);
    assert.equal(pendingOnly.json().data[0].userId, riderPending.userId);

    const customer = await loginAs(app, '+919876542066');
    const forbiddenOverview = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders/overview',
      headers: customer.authHeader,
    });
    assert.equal(forbiddenOverview.statusCode, 403);
    const forbiddenDeletions = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/riders/deletion-requests',
      headers: customer.authHeader,
    });
    assert.equal(forbiddenDeletions.statusCode, 403);
  });
});
