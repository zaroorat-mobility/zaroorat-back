import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { container } from '../../src/core/di.js';
import { hashPassword } from '../../src/modules/auth/utils/password.js';
import type { WaitingPaidNotificationJob } from '../../src/modules/rides/jobs/waiting-paid-notification.job.js';
import {
  completeProfile,
  grantRole,
  makeActiveSubscription,
  makeAssignedVehicle,
  makeDispatchOffer,
  makeDriver,
  markDriverOnline,
  RIDE_PIN,
  setRidePin,
  vehicleTypeIdByCode,
} from './helpers/fixtures.js';
import { bootApp, db, drainOutbox, loginAs, resetState } from './helpers/harness.js';
import { placeDriverAt } from './helpers/ride-flow.js';

describe('pickup waiting policy, realtime notifications, freeze & settlement (integration)', () => {
  let app: FastifyInstance;

  before(async () => {
    app = await bootApp();
  });

  after(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetState();
    await db().client.pricingRule.updateMany({
      where: { cityCode: 'GLOBAL' },
      data: { isActive: false },
    });
  });

  afterEach(async () => {
    await resetState();
  });

  async function loginAdmin() {
    const seed = await loginAs(app, '+919876549001');
    await grantRole(seed.userId, 'system_admin');
    await db().client.user.update({
      where: { id: seed.userId },
      data: {
        email: 'wait-admin@zaroorat.test',
        passwordHash: hashPassword('Admin@12345'),
        isEmailVerified: true,
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/login',
      payload: { email: 'wait-admin@zaroorat.test', password: 'Admin@12345' },
    });
    assert.equal(res.statusCode, 200, res.payload);
    return { authorization: `Bearer ${res.json().accessToken}` };
  }

  async function setupWorld(vehicleCode: string) {
    const cInit = await loginAs(app, '+919876549002');
    await completeProfile(cInit.userId);
    await setRidePin(cInit.userId);

    const dInit = await loginAs(app, '+919876549003');
    await grantRole(dInit.userId, 'driver');
    const driverId = await makeDriver(dInit.userId, {
      verified: true,
      paymentModel: 'SUBSCRIPTION',
    });
    await makeActiveSubscription(driverId);

    const vehicleTypeId = await vehicleTypeIdByCode(vehicleCode);
    const { vehicleId } = await makeAssignedVehicle(driverId, { vehicleTypeId, verified: true });
    await markDriverOnline(driverId);
    await drainOutbox();

    const customer = await loginAs(app, '+919876549002');
    const driver = await loginAs(app, '+919876549003');
    return { customer, driver, driverId, vehicleId, vehicleTypeId };
  }

  it('persists waitingEnabled & maxWaitingCharge in Admin API, charges floored capped waiting across arrive -> start -> complete, and shields active rides on policy changes', async () => {
    const adminHeader = await loginAdmin();
    const effectiveFrom = new Date(Date.now() - 60_000).toISOString();

    const createRule = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/fare-rules',
      headers: adminHeader,
      payload: {
        vehicleType: 'AUTO',
        cityCode: 'GLOBAL',
        baseFare: 30,
        minimumFare: 30,
        perKmRate: 12,
        perMinuteRate: 1,
        freeWaitingMinutes: 3,
        waitingChargePerMinute: 2,
        waitingEnabled: true,
        maxWaitingCharge: 6,
        status: 'active',
        effectiveFrom,
      },
    });
    assert.equal(createRule.statusCode, 201, createRule.payload);
    const rule = createRule.json().data;
    assert.equal(rule.waitingEnabled, true);
    assert.equal(rule.freeWaitingMinutes, 3);
    assert.equal(rule.waitingChargePerMinute, 2);
    assert.equal(rule.maxWaitingCharge, 6);

    const world = await setupWorld('AUTO');

    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/rides/quote',
      headers: world.customer.authHeader,
      payload: {
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropLat: 13.0076,
        dropLng: 77.5946,
        vehicleTypeId: world.vehicleTypeId,
      },
    });
    assert.equal(quoteRes.statusCode, 200, quoteRes.payload);
    const quoteOptions = quoteRes.json().data.options as Array<{
      vehicleTypeId: string;
      waitingPolicy?: {
        enabled?: boolean;
        freeMinutes: number;
        perMinute: number;
        maxCharge?: number | null;
      };
    }>;
    const autoQuote = quoteOptions.find((o) => o.vehicleTypeId === world.vehicleTypeId);
    assert.ok(autoQuote?.waitingPolicy, 'quote option should expose waitingPolicy');
    assert.equal(autoQuote.waitingPolicy.enabled, true);
    assert.equal(autoQuote.waitingPolicy.freeMinutes, 3);
    assert.equal(autoQuote.waitingPolicy.perMinute, 2);
    assert.equal(autoQuote.waitingPolicy.maxCharge, 6);

    const reqRes = await app.inject({
      method: 'POST',
      url: '/api/v1/rides/requests',
      headers: world.customer.authHeader,
      payload: {
        vehicleTypeId: world.vehicleTypeId,
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropLat: 13.0076,
        dropLng: 77.5946,
        paymentMethod: 'CARD',
      },
    });
    assert.equal(reqRes.statusCode, 200, reqRes.payload);
    const requestId = reqRes.json().data.id as string;

    await makeDispatchOffer(requestId, world.driverId);
    const acceptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/rides/accept',
      headers: world.driver.authHeader,
      payload: { requestId, vehicleId: world.vehicleId },
    });
    assert.equal(acceptRes.statusCode, 200, acceptRes.payload);
    const rideId = acceptRes.json().data.ride.id as string;

    await placeDriverAt(world.driverId, 12.9716, 77.5946);
    const arriveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/rides/${rideId}/arrive`,
      headers: world.driver.authHeader,
      payload: {},
    });
    assert.equal(arriveRes.statusCode, 200, arriveRes.payload);
    const arriveBody = arriveRes.json().data;
    assert.ok(arriveBody.arrivedAt, 'arrive should return authoritative arrivedAt');
    assert.equal(arriveBody.waiting?.status, 'FREE_WAITING');
    assert.equal(arriveBody.waiting?.waitingCharge, 0);
    assert.equal(arriveBody.waiting?.policy?.enabled, true);
    assert.equal(arriveBody.waiting?.policy?.maxCharge, 6);

    // Customer cancellation quote & reasons contracts
    const reasonsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/rides/cancel-reasons?actor=CUSTOMER',
      headers: world.customer.authHeader,
    });
    assert.equal(reasonsRes.statusCode, 200, reasonsRes.payload);
    assert.ok(Array.isArray(reasonsRes.json().data));

    const cancelQuoteRes = await app.inject({
      method: 'GET',
      url: `/api/v1/rides/${rideId}/cancellation-quote`,
      headers: world.customer.authHeader,
    });
    assert.equal(cancelQuoteRes.statusCode, 200, cancelQuoteRes.payload);
    assert.equal(cancelQuoteRes.json().data.rideId, rideId);

    // Move arrivedAt 5m10s into the past: 2 billable whole minutes -> ₹4 waiting charge
    await db().client.$executeRaw`
      UPDATE rides
         SET arrived_at = now() - interval '5 minutes 10 seconds'
       WHERE id = ${rideId}::uuid
    `;

    const [driverPaidRes, customerPaidRes] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/v1/rides/active', headers: world.driver.authHeader }),
      app.inject({
        method: 'GET',
        url: '/api/v1/rides/active',
        headers: world.customer.authHeader,
      }),
    ]);
    assert.equal(driverPaidRes.statusCode, 200, driverPaidRes.payload);
    assert.equal(customerPaidRes.statusCode, 200, customerPaidRes.payload);
    const driverPaid = driverPaidRes.json().data;
    const customerPaid = customerPaidRes.json().data;
    assert.equal(driverPaid.waiting?.status, 'PAID_WAITING');
    assert.equal(driverPaid.waiting?.waitingMinutes, 5);
    assert.equal(driverPaid.waiting?.billableWaitingMin, 2);
    assert.equal(driverPaid.waiting?.waitingCharge, 4);
    assert.equal(driverPaid.waiting?.maxChargeReached, false);
    assert.equal(customerPaid.waiting?.waitingCharge, 4);

    // Paid waiting transition notification job notifies once and is idempotent on repeat sweep
    const waitingJob = container.resolve<WaitingPaidNotificationJob>('waitingPaidNotificationJob');
    const firstSweep = await waitingJob.run(new Date(), { rideId });
    const secondSweep = await waitingJob.run(new Date(), { rideId });
    assert.equal(firstSweep, 1);
    assert.equal(secondSweep, 0);

    await drainOutbox();
    const paidNotifications = await db().client.notification.findMany({
      where: { userId: world.customer.userId, eventKey: 'ride.waiting.paid_started' },
    });
    assert.equal(paidNotifications.length, 1);

    // Move arrivedAt 10m10s into the past: raw = 7 * 2 = ₹14, capped at maxWaitingCharge = ₹6
    await db().client.$executeRaw`
      UPDATE rides
         SET arrived_at = now() - interval '10 minutes 10 seconds'
       WHERE id = ${rideId}::uuid
    `;

    // Admin disables waiting on a new superseding rule — snapshot must protect this active ride
    const disableRule = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/fare-rules/${rule.id}`,
      headers: adminHeader,
      payload: { waitingEnabled: false },
    });
    assert.equal(disableRule.statusCode, 200, disableRule.payload);
    assert.equal(disableRule.json().data.waitingEnabled, false);
    // Preserves configured free minutes and per-minute rate when toggled off
    assert.equal(disableRule.json().data.freeWaitingMinutes, 3);
    assert.equal(disableRule.json().data.waitingChargePerMinute, 2);

    const driverCappedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/rides/active',
      headers: world.driver.authHeader,
    });
    assert.equal(driverCappedRes.statusCode, 200, driverCappedRes.payload);
    assert.equal(driverCappedRes.json().data.waiting?.waitingCharge, 6);
    assert.equal(driverCappedRes.json().data.waiting?.maxChargeReached, true);

    // Start trip with customer Ride PIN — freezes waitTimeMin and stops waiting timer
    const startRes = await app.inject({
      method: 'POST',
      url: `/api/v1/rides/${rideId}/start`,
      headers: world.driver.authHeader,
      payload: { pin: RIDE_PIN },
    });
    assert.equal(startRes.statusCode, 200, startRes.payload);
    const started = startRes.json().data;
    assert.equal(started.waitTimeMin, 10);
    assert.equal(started.waiting?.status, 'STOPPED');
    assert.equal(started.waiting?.waitingCharge, 6);

    // Complete trip — RideFare settles exact ₹6 waitingCharge once and exposes it on receipt
    await placeDriverAt(world.driverId, 13.0076, 77.5946);
    const completeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/rides/${rideId}/complete`,
      headers: world.driver.authHeader,
      payload: { actualDistanceKm: 4, actualDurationMin: 12 },
    });
    assert.equal(completeRes.statusCode, 200, completeRes.payload);

    const fareRow = await db().client.rideFare.findUniqueOrThrow({ where: { rideId } });
    assert.equal(Number(fareRow.waitingCharge), 6);

    const receiptRes = await app.inject({
      method: 'GET',
      url: `/api/v1/rides/${rideId}/receipt`,
      headers: world.customer.authHeader,
    });
    assert.equal(receiptRes.statusCode, 200, receiptRes.payload);
    const receipt = receiptRes.json().data;
    const receiptSnapshot = receipt.snapshotJson ?? receipt;
    assert.equal(Number(receiptSnapshot.fare?.waitingCharge), 6);
    assert.equal(receiptSnapshot.waitTimeMin, 10);

    // New booking on the now-disabled rule quotes enabled=false, perMinute=0 and settles ₹0 waiting
    const disabledQuoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/rides/quote',
      headers: world.customer.authHeader,
      payload: {
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropLat: 13.0076,
        dropLng: 77.5946,
        vehicleTypeId: world.vehicleTypeId,
      },
    });
    assert.equal(disabledQuoteRes.statusCode, 200, disabledQuoteRes.payload);
    const disabledAutoQuote = (
      disabledQuoteRes.json().data.options as Array<{
        vehicleTypeId: string;
        waitingPolicy?: { enabled?: boolean; freeMinutes: number; perMinute: number };
      }>
    ).find((o) => o.vehicleTypeId === world.vehicleTypeId);
    assert.equal(disabledAutoQuote?.waitingPolicy?.enabled, false);
    assert.equal(disabledAutoQuote?.waitingPolicy?.perMinute, 0);
  });
});
