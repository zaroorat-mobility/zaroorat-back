import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import './helpers/load-test-env.js';
import { bootApp, db, loginAs, resetState } from './helpers/harness.js';
import {
  grantRole,
  makeAssignedVehicle,
  makeDriver,
  makePaidTransaction,
  makeRide,
  makeRideRequest,
} from './helpers/fixtures.js';
import { hashPassword } from '../../src/modules/auth/utils/password.js';

const ADMIN_PHONE = '+919876545070';
const ADMIN_EMAIL = 'finance-ops-admin@zaroorat.test';
const ADMIN_PASSWORD = 'Admin@12345';
const CUSTOMER_PHONE = '+919876545071';
const DRIVER_PHONE = '+919876545072';

describe('admin financial operations (integration)', () => {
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
    return {
      authorization: `Bearer ${loggedIn.json().accessToken}`,
      userId: seed.userId,
    };
  }

  async function loginFinanceRole() {
    const seed = await loginAs(app, '+919876545073');
    await grantRole(seed.userId, 'finance');
    const again = await loginAs(app, '+919876545073');
    return { authorization: `Bearer ${again.accessToken}`, userId: again.userId };
  }

  async function seedRideWorld() {
    const customer = await loginAs(app, CUSTOMER_PHONE);
    const driverUser = await loginAs(app, DRIVER_PHONE);
    await grantRole(driverUser.userId, 'driver');
    const driverId = await makeDriver(driverUser.userId, { verified: true });
    const { vehicleId, vehicleTypeId } = await makeAssignedVehicle(driverId);
    const requestId = await makeRideRequest(customer.userId, vehicleTypeId);
    const rideId = await makeRide({
      requestId,
      customerId: customer.userId,
      driverId,
      vehicleId,
      vehicleTypeId,
      status: 'COMPLETED',
    });
    await db().client.rideFare.create({
      data: {
        rideId,
        baseFare: 50,
        distanceFare: 80,
        timeFare: 20,
        subtotal: 150,
        taxAmount: 10,
        totalFare: 160,
        driverEarning: 140,
        platformCommission: 20,
      },
    });
    const paid = await makePaidTransaction(customer.userId, 160, {
      rideId,
      gateway: 'razorpay',
    });
    return { customer, driverId, rideId, ...paid };
  }

  it('rejects unauthenticated and unauthorized access to finance routes', async () => {
    const unauth = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/dashboard',
    });
    assert.equal(unauth.statusCode, 401);

    const customer = await loginAs(app, '+919876545074');
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/dashboard',
      headers: { authorization: `Bearer ${customer.accessToken}` },
    });
    assert.equal(forbidden.statusCode, 403);
  });

  it('allows finance role to read dashboard and transactions', async () => {
    await seedRideWorld();
    const finance = await loginFinanceRole();

    const dashboard = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/dashboard',
      headers: finance,
    });
    assert.equal(dashboard.statusCode, 200, dashboard.payload);
    const dash = dashboard.json().data;
    assert.ok(dash.revenue);
    assert.ok(dash.actions);
    assert.ok(dash.health);
    assert.equal(dash.gateways, undefined, 'no fabricated per-gateway performance data');

    const txns = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/transactions',
      headers: finance,
    });
    assert.equal(txns.statusCode, 200, txns.payload);
    assert.ok(txns.json().data.length >= 1);
    assert.ok(txns.json().meta.totalCount >= 1);
  });

  it('returns transaction detail and reconciles variance status', async () => {
    const world = await seedRideWorld();
    const admin = await loginAdmin();

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/finance/transactions/${world.transactionId}`,
      headers: admin,
    });
    assert.equal(detail.statusCode, 200, detail.payload);
    assert.equal(detail.json().data.id, world.transactionId);
    assert.equal(detail.json().data.status, 'captured');

    const reconcile = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/transactions/${world.transactionId}/reconcile`,
      headers: admin,
      payload: { varianceStatus: 'resolved', notes: 'Matched to gateway settlement' },
    });
    assert.equal(reconcile.statusCode, 200, reconcile.payload);
    assert.equal(reconcile.json().data.varianceStatus, 'resolved');
  });

  it('creates a refund from rideId and advances the review workflow', async () => {
    const world = await seedRideWorld();
    const admin = await loginAdmin();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/finance/refunds',
      headers: admin,
      payload: {
        rideId: world.rideId,
        riderId: world.customer.userId,
        riderName: 'Demo Rider',
        refundType: 'FARE_OVERCHARGED',
        requestedAmount: 40,
        reason: 'Rider overcharged due to route mismatch',
        refundSource: 'manual',
      },
    });
    assert.equal(created.statusCode, 201, created.payload);
    const refundId = created.json().data.id as string;
    assert.equal(created.json().data.status, 'requested');
    assert.ok(created.json().data.refundId.startsWith('REF-'));

    const review = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/refunds/${refundId}/start-review`,
      headers: admin,
      payload: { reviewerName: 'Finance Analyst' },
    });
    assert.equal(review.statusCode, 200, review.payload);
    assert.equal(review.json().data.status, 'under_review');

    const approve = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/refunds/${refundId}/approve`,
      headers: admin,
      payload: {
        approvedAmount: 40,
        notes: 'Approved after ledger check',
        reviewerName: 'Finance Manager',
      },
    });
    assert.equal(approve.statusCode, 200, approve.payload);
    assert.equal(approve.json().data.status, 'approved');
    assert.equal(approve.json().data.approvedAmount, 40);

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/refunds',
      headers: admin,
    });
    assert.equal(list.statusCode, 200, list.payload);
    assert.ok(list.json().data.some((r: { id: string }) => r.id === refundId));
  });

  it('rejects a refund and records timeline', async () => {
    const world = await seedRideWorld();
    const admin = await loginAdmin();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/finance/refunds',
      headers: admin,
      payload: {
        transactionId: world.transactionId,
        requestedAmount: 20,
        reason: 'Goodwill request',
        refundType: 'GOODWILL_COMPENSATION',
        refundSource: 'manual',
      },
    });
    assert.equal(created.statusCode, 201, created.payload);
    const refundId = created.json().data.id as string;

    const rejected = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/refunds/${refundId}/reject`,
      headers: admin,
      payload: { reason: 'Outside policy window', reviewerName: 'Finance Manager' },
    });
    assert.equal(rejected.statusCode, 200, rejected.payload);
    assert.equal(rejected.json().data.status, 'rejected');
    assert.ok(
      rejected.json().data.timeline.some((e: { action: string }) => e.action.includes('Reject')),
    );
    // The reviewer is the signed-in admin; a name in the request body never reaches the record.
    assert.ok(rejected.json().data.reviewedBy);
    assert.notEqual(rejected.json().data.reviewedBy, 'Finance Manager');
    assert.ok(
      rejected.json().data.timeline.every((e: { actor: string }) => e.actor !== 'Finance Manager'),
    );
  });

  it('creates, assigns, resolves, and closes a payment dispute', async () => {
    const world = await seedRideWorld();
    const admin = await loginAdmin();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/finance/disputes',
      headers: admin,
      payload: {
        rideId: world.rideId,
        type: 'FARE_DIFFERENCE',
        amount: 40,
        requestedAmount: 40,
        reason: 'Final fare exceeded estimate by ₹40',
      },
    });
    assert.equal(created.statusCode, 201, created.payload);
    const disputeId = created.json().data.id as string;
    assert.equal(created.json().data.status, 'open');

    const assigned = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/disputes/${disputeId}/assign`,
      headers: admin,
      payload: { agentName: 'Support Agent A' },
    });
    assert.equal(assigned.statusCode, 200, assigned.payload);
    assert.equal(assigned.json().data.status, 'assigned');
    assert.equal(assigned.json().data.assignedTo, 'Support Agent A');

    const resolved = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/disputes/${disputeId}/resolve`,
      headers: admin,
      payload: {
        resolutionType: 'Adjust Fare',
        resolutionNotes: 'Partial refund approved',
        adjustmentAmount: 40,
      },
    });
    assert.equal(resolved.statusCode, 200, resolved.payload);
    assert.equal(resolved.json().data.status, 'resolved');

    const closed = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/disputes/${disputeId}/close`,
      headers: admin,
      payload: { notes: 'Closed after rider confirmation' },
    });
    assert.equal(closed.statusCode, 200, closed.payload);
    assert.equal(closed.json().data.status, 'closed');
  });

  it('lists settlement batches and updates status', async () => {
    const world = await seedRideWorld();
    const admin = await loginAdmin();

    const periodEnd = new Date();
    periodEnd.setHours(0, 0, 0, 0);
    const periodStart = new Date(periodEnd.getTime() - 7 * 86400000);

    const batch = await db().client.settlementBatch.create({
      data: {
        batchNumber: `SET-TEST-${randomUUID().slice(0, 6).toUpperCase()}`,
        periodStart,
        periodEnd,
        status: 'pending',
        generatedBy: 'Finance Manager',
        totalDrivers: 1,
        totalGrossAmount: 160,
        totalCommission: 20,
        totalNetPayable: 140,
        timeline: [
          {
            action: 'Batch Generated',
            actor: 'Finance Manager',
            timestamp: new Date().toISOString(),
          },
        ],
      },
    });

    await db().client.driverSettlement.create({
      data: {
        driverId: world.driverId,
        periodStart,
        periodEnd,
        grossEarnings: 160,
        commission: 20,
        adjustments: 0,
        netPayable: 140,
        status: 'PENDING',
        settlementBatchId: batch.id,
      },
    });

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/settlements',
      headers: admin,
    });
    assert.equal(list.statusCode, 200, list.payload);
    assert.ok(list.json().data.some((b: { id: string }) => b.id === batch.id));

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/finance/settlements/${batch.id}`,
      headers: admin,
    });
    assert.equal(detail.statusCode, 200, detail.payload);
    assert.equal(detail.json().data.drivers.length, 1);

    const status = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/settlements/${batch.id}/status`,
      headers: admin,
      payload: { status: 'processing' },
    });
    assert.equal(status.statusCode, 200, status.payload);
    assert.equal(status.json().data.status, 'processing');
  });

  it('searches drivers and returns ledger entries', async () => {
    const world = await seedRideWorld();
    const admin = await loginAdmin();

    const wallet = await db().client.driverWallet.upsert({
      where: { driverId: world.driverId },
      update: { balance: 250 },
      create: { driverId: world.driverId, balance: 250, lockedBalance: 0 },
    });
    await db().client.driverWalletTransaction.create({
      data: {
        walletId: wallet.id,
        driverId: world.driverId,
        txnType: 'RIDE_EARNING',
        amount: 140,
        balanceAfter: 140,
        description: 'Completed ride earning',
      },
    });

    const search = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/drivers/search?q=DRV',
      headers: admin,
    });
    assert.equal(search.statusCode, 200, search.payload);
    assert.ok(search.json().data.some((d: { driverId: string }) => d.driverId === world.driverId));

    const ledger = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/finance/drivers/${world.driverId}/ledger`,
      headers: admin,
    });
    assert.equal(ledger.statusCode, 200, ledger.payload);
    assert.ok(ledger.json().data.length >= 1);
    assert.equal(ledger.json().data[0].type, 'RIDE_EARNING');
  });

  it('returns finance audit logs after a mutating action', async () => {
    const world = await seedRideWorld();
    const admin = await loginAdmin();

    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/transactions/${world.transactionId}/reconcile`,
      headers: admin,
      payload: { varianceStatus: 'under_review' },
    });

    const logs = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/audit-logs?module=transactions',
      headers: admin,
    });
    assert.equal(logs.statusCode, 200, logs.payload);
    assert.ok(logs.json().data.length >= 1);
  });

  it('filters transactions in DB with exact totals and computes honest settlementImpact', async () => {
    const world = await seedRideWorld();
    await makePaidTransaction(world.customer.userId, 99, { status: 'FAILED', gateway: 'razorpay' });
    const admin = await loginAdmin();

    const failedOnly = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/transactions?status=failed',
      headers: admin,
    });
    assert.equal(failedOnly.statusCode, 200, failedOnly.payload);
    assert.equal(failedOnly.json().data.length, 1);
    assert.equal(failedOnly.json().meta.totalCount, 1);

    const rideTxn = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/finance/transactions/${world.transactionId}`,
      headers: admin,
    });
    assert.equal(rideTxn.statusCode, 200, rideTxn.payload);
    assert.equal(rideTxn.json().data.settlementImpact, 140);
  });

  it('enforces remaining balance and Maker-Checker for high-value refunds', async () => {
    const customer = await loginAs(app, '+919876545090');
    const paid = await makePaidTransaction(customer.userId, 1000, { gateway: 'razorpay' });
    const admin = await loginAdmin();
    const finance2 = await loginFinanceRole();

    const tooMuch = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/finance/refunds',
      headers: admin,
      payload: {
        transactionId: paid.transactionId,
        requestedAmount: 1200,
        reason: 'Over limit',
      },
    });
    assert.equal(tooMuch.statusCode, 409, tooMuch.payload);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/finance/refunds',
      headers: admin,
      payload: {
        transactionId: paid.transactionId,
        requestedAmount: 600,
        reason: 'High value refund',
      },
    });
    assert.equal(created.statusCode, 201, created.payload);
    const refundId = created.json().data.id as string;

    const selfApprove = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/refunds/${refundId}/approve`,
      headers: admin,
      payload: { approvedAmount: 600 },
    });
    assert.equal(selfApprove.statusCode, 409, selfApprove.payload);

    const peerApprove = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/refunds/${refundId}/approve`,
      headers: finance2,
      payload: { approvedAmount: 600, notes: 'Verified by second reviewer' },
    });
    assert.equal(peerApprove.statusCode, 200, peerApprove.payload);
  });

  it('executes wallet/ledger adjustments when resolving a dispute and guards concurrency', async () => {
    const world = await seedRideWorld();
    const admin = await loginAdmin();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/finance/disputes',
      headers: admin,
      payload: {
        rideId: world.rideId,
        type: 'FARE_DIFFERENCE',
        amount: 35,
        requestedAmount: 35,
        reason: 'Overcharged fare',
      },
    });
    const disputeId = created.json().data.id as string;

    const resolved = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/disputes/${disputeId}/resolve`,
      headers: admin,
      payload: {
        resolutionType: 'Adjust Fare',
        resolutionNotes: 'Credited back to rider',
        adjustmentAmount: 35,
        expectedVersion: 1,
      },
    });
    assert.equal(resolved.statusCode, 200, resolved.payload);
    assert.equal(resolved.json().data.version, 2);

    const wallet = await db().client.customerWallet.findUniqueOrThrow({
      where: { userId: world.customer.userId },
    });
    assert.equal(Number(wallet.balance), 35);

    const duplicateResolve = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/finance/disputes/${disputeId}/resolve`,
      headers: admin,
      payload: {
        resolutionType: 'Adjust Fare',
        adjustmentAmount: 35,
      },
    });
    assert.equal(duplicateResolve.statusCode, 409);
  });

  it('supports E2E driver commission recharge refund by gatewayTxnId and lists recorded chargebacks', async () => {
    const driverUser = await loginAs(app, '+919876545099');
    await grantRole(driverUser.userId, 'driver');
    const driverId = await makeDriver(driverUser.userId, { verified: true });
    await db().client.driverCommissionWallet.upsert({
      where: { driverId },
      update: { balance: 500 },
      create: { driverId, balance: 500 },
    });

    const intent = await db().client.paymentIntent.create({
      data: {
        userId: driverUser.userId,
        amount: 250,
        currency: 'INR',
        methodType: 'UPI',
        purpose: 'DRIVER_COMMISSION_RECHARGE',
        idempotencyKey: `e2e_comm_${randomUUID()}`,
        status: 'SUCCEEDED',
        gateway: 'razorpay',
        gatewayIntentId: `order_e2e_${randomUUID().slice(0, 8)}`,
      },
    });
    const payId = `pay_e2e_${randomUUID().slice(0, 8)}`;
    const txn = await db().client.paymentTransaction.create({
      data: {
        intentId: intent.id,
        userId: driverUser.userId,
        txnType: 'CHARGE',
        amount: 250,
        currency: 'INR',
        status: 'SUCCEEDED',
        gateway: 'razorpay',
        gatewayTxnId: payId,
      },
    });

    await db().client.chargeback.create({
      data: {
        transactionId: txn.id,
        amount: 250,
        reasonCode: 'fraud',
        status: 'OPEN',
        gatewayCaseId: `disp_e2e_${randomUUID().slice(0, 8)}`,
      },
    });

    const admin = await loginAdmin();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/finance/refunds',
      headers: admin,
      payload: {
        gatewayTxnId: payId,
        refundType: 'WALLET_RECHARGE_REFUND',
        requestedAmount: 250,
        reason: 'Driver requested reversal of duplicate top-up',
        refundSource: 'manual',
      },
    });
    assert.equal(created.statusCode, 201, created.payload);
    const dto = created.json().data;
    assert.equal(dto.transactionId, txn.id);
    assert.equal(dto.gatewayTxnId, payId);
    assert.equal(dto.driverId, driverId);
    assert.equal(dto.purpose, 'DRIVER_COMMISSION_RECHARGE');
    assert.equal(dto.isGatewayRefundable, true);
    assert.equal(dto.riderId, '');

    const cbRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/chargebacks',
      headers: admin,
    });
    assert.equal(cbRes.statusCode, 200, cbRes.payload);
    assert.ok(
      cbRes
        .json()
        .data.some(
          (c: { gatewayTxnId?: string; purpose?: string }) =>
            c.gatewayTxnId === payId && c.purpose === 'DRIVER_COMMISSION_RECHARGE',
        ),
    );
  });

  it('lists and searches GST ledger + unposted ride fare GST against PostgreSQL without SQL type errors', async () => {
    const world = await seedRideWorld();
    const customer2 = await loginAs(app, '+919876545098');
    const driver2User = await loginAs(app, '+919876545097');
    await grantRole(driver2User.userId, 'driver');
    const driver2Id = await makeDriver(driver2User.userId, { verified: true });
    const { vehicleId, vehicleTypeId } = await makeAssignedVehicle(driver2Id);
    const req2 = await makeRideRequest(customer2.userId, vehicleTypeId);
    const ride2Id = await makeRide({
      requestId: req2,
      customerId: customer2.userId,
      driverId: driver2Id,
      vehicleId,
      vehicleTypeId,
      status: 'COMPLETED',
    });
    await db().client.rideFare.create({
      data: {
        rideId: ride2Id,
        baseFare: 200,
        distanceFare: 150,
        timeFare: 50,
        subtotal: 400,
        taxAmount: 25,
        totalFare: 425,
        driverEarning: 360,
        platformCommission: 40,
      },
    });
    await db().client.paymentLedgerEntry.create({
      data: {
        entryGroup: randomUUID(),
        account: 'TAX_PAYABLE',
        direction: 'CREDIT',
        amount: 25,
        currency: 'INR',
        referenceType: 'RIDE',
        referenceId: ride2Id,
        description: 'Posted GST recovery for ride2',
      },
    });

    const admin = await loginAdmin();

    const allRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/finance/gst',
      headers: admin,
    });
    assert.equal(allRes.statusCode, 200, allRes.payload);
    const allBody = allRes.json();
    assert.equal(allBody.summary.ledgerGst, 25);
    assert.equal(allBody.summary.unpostedRideGst, 10);
    assert.equal(allBody.summary.totalGst, 35);
    assert.equal(allBody.summary.ledgerCount, 1);
    assert.equal(allBody.summary.unpostedCount, 1);
    assert.equal(allBody.data.length, 2);

    const searchByRefRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/finance/gst?search=${encodeURIComponent(ride2Id.slice(0, 8))}`,
      headers: admin,
    });
    assert.equal(searchByRefRes.statusCode, 200, searchByRefRes.payload);
    assert.equal(searchByRefRes.json().data.length, 1);
    assert.equal(searchByRefRes.json().data[0].source, 'ledger');
    assert.equal(searchByRefRes.json().data[0].referenceId, ride2Id);

    const unpostedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/finance/gst?source=unposted&search=${encodeURIComponent(world.rideId.slice(0, 8))}`,
      headers: admin,
    });
    assert.equal(unpostedRes.statusCode, 200, unpostedRes.payload);
    assert.equal(unpostedRes.json().data.length, 1);
    assert.equal(unpostedRes.json().data[0].source, 'unposted_ride_fare');
    assert.equal(unpostedRes.json().data[0].referenceId, world.rideId);
  });
});
