import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { Prisma } from '../../../src/generated/prisma/index.js';
import { IdempotencyInFlightError } from '../../../src/core/cache/stores/IdempotencyStore.js';
import { UniqueConstraintError } from '../../../src/core/database/index.js';
import { cashConfirmationRequired, pricingConfig } from '../../../src/config/index.js';
import { RideStateController } from '../../../src/modules/rides/controllers/ride-state.controller.js';
import {
  AlreadyRatedError,
  DestinationVersionMismatchError,
  DriverLocationNotTrustedError,
  DriverNotAtLocationError,
  DuplicateRideIdempotencyKeyError,
} from '../../../src/modules/rides/errors/ride.errors.js';
import { handleRideError } from '../../../src/modules/rides/schemas/error-response.js';
import { LifecycleService } from '../../../src/modules/rides/services/lifecycle/lifecycle.service.js';
import {
  toCustomerRideView,
  toDriverRideView,
} from '../../../src/modules/rides/presenters/ride-client.presenter.js';
import { RideRealtimeConsumer } from '../../../src/modules/rides/consumers/ride-realtime.consumer.js';
import { RatingService } from '../../../src/modules/rating/services/rating.service.js';
import { RideCollectionService } from '../../../src/modules/payments/services/collection/collection.service.js';
import { RIDE_EVENT_CATALOG } from '../../../src/modules/rides/events/catalog.js';
import { PAYMENT_EVENT_CATALOG } from '../../../src/modules/payments/events/catalog.js';

const { Decimal } = Prisma;
type DecimalValue = Prisma.Decimal;

function makeFastifyReplyRecorder() {
  let statusCode = 200;
  let body: unknown = null;
  const reply = {
    code(code: number) {
      statusCode = code;
      return reply;
    },
    status(code: number) {
      statusCode = code;
      return reply;
    },
    send(payload: unknown) {
      body = payload;
      return reply;
    },
  };
  return {
    reply: reply as never,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  };
}

describe('Phase 8 completion, financial safety, payment, and rating contracts', () => {
  it('maps IdempotencyInFlightError to HTTP 409 in handleRideError', () => {
    const rec = makeFastifyReplyRecorder();
    handleRideError(
      new IdempotencyInFlightError('ride:complete'),
      { id: 'req-http-1' } as never,
      rec.reply,
    );
    assert.equal(rec.statusCode, 409);
    const errBody = rec.body as { error: { code: string; requestId?: string; message: string } };
    assert.equal(errBody.error.code, 'IDEMPOTENCY_IN_PROGRESS');
    assert.equal(errBody.error.requestId, 'req-http-1');
    assert.ok(errBody.error.message.length > 0);
  });

  it('recovers 200 on RideStateController.complete via durable PostgreSQL idempotency backstop when Redis save fails post-commit', async () => {
    const rideId = 'ride-pg-1';
    const driverId = 'drv-pg-1';
    const userId = 'usr-drv-pg-1';
    const idempotencyKey = 'key-pg-backstop';
    const body = { actualDistanceKm: 4.5, actualDurationMin: 12, destinationVersion: 2 };
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          rideId,
          driverId,
          actualDistanceKm: body.actualDistanceKm,
          actualDurationMin: body.actualDurationMin,
          destinationVersion: body.destinationVersion,
          endReasonCode: null,
          endReasonText: null,
        }),
      )
      .digest('hex');

    let lifecycleCalls = 0;
    const completedRow = {
      id: rideId,
      rideCode: 'ZRT-801',
      requestId: 'req-801',
      customerId: 'cust-801',
      driverId,
      vehicleId: 'veh-801',
      vehicleTypeId: 'vt-auto',
      status: 'COMPLETED',
      paymentMethod: 'CASH',
      paymentStatus: cashConfirmationRequired() ? 'PENDING' : 'PAID',
      quotedFare: new Decimal(120),
      actualDistanceKm: new Decimal(4.5),
      actualDurationMin: 12,
      fare: {
        baseFare: new Decimal(30),
        distanceFare: new Decimal(60),
        timeFare: new Decimal(15),
        waitingCharge: new Decimal(5),
        surgeMultiplier: new Decimal(1),
        surgeAmount: new Decimal(0),
        subtotal: new Decimal(110),
        discountAmount: new Decimal(0),
        taxAmount: new Decimal(5),
        platformFee: new Decimal(5),
        tipAmount: new Decimal(20),
        totalFare: new Decimal(140),
        driverEarning: new Decimal(120),
        platformCommission: new Decimal(10),
      },
      payments: [],
      ratings: [],
      statusEvents: [],
    };

    const makeController = (storedDigest: string) =>
      new RideStateController(
        {
          lifecycle: {
            completeRide: async () => {
              lifecycleCalls += 1;
              return completedRow;
            },
          },
        } as never,
        { findByUserId: async () => ({ id: driverId }) } as never,
        {} as never,
        {} as never,
        { findById: async () => completedRow } as never,
        {
          client: {
            idempotencyKey: {
              findUnique: async () => ({ status: 'DONE', requestHash: storedDigest }),
            },
          },
        } as never,
        {
          idempotency: {
            runOnce: async () => {
              throw new Error('ECONNRESET redis lost right after PG commit');
            },
          },
        } as never,
        undefined,
        undefined,
        { resolveDestinationVersion: async () => 2 } as never,
      );

    const okRec = makeFastifyReplyRecorder();
    await makeController(digest).complete(
      {
        params: { id: rideId },
        body,
        headers: { 'idempotency-key': idempotencyKey },
        auth: { userId, sid: 'sid-1', roles: ['driver'] },
      } as never,
      okRec.reply,
    );
    assert.equal(okRec.statusCode, 200);
    assert.equal(lifecycleCalls, 0);
    const okData = (okRec.body as { data: { id: string; cashConfirmationRequired: boolean } }).data;
    assert.equal(okData.id, rideId);
    assert.equal(okData.cashConfirmationRequired, cashConfirmationRequired());

    const badRec = makeFastifyReplyRecorder();
    await assert.rejects(
      () =>
        makeController('different-digest').complete(
          {
            params: { id: rideId },
            body,
            headers: { 'idempotency-key': idempotencyKey },
            auth: { userId, sid: 'sid-1', roles: ['driver'] },
          } as never,
          badRec.reply,
        ),
      (err: unknown) => err instanceof DuplicateRideIdempotencyKeyError,
    );
  });

  it('converts UniqueConstraintError in RatingService.submitRating to AlreadyRatedError (409)', async () => {
    const ratingService = new RatingService(
      {
        findById: async () => ({
          id: 'r-rate-1',
          driverId: 'd-1',
          customerId: 'c-1',
          status: 'COMPLETED',
          driver: { userId: 'du-1' },
        }),
      } as never,
      {
        findByRideAndRater: async () => null,
        create: async () => {
          throw new UniqueConstraintError('ride_ratings_ride_id_rated_by_key');
        },
      } as never,
      {} as never,
      {
        execute: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
      } as never,
    );

    await assert.rejects(
      () => ratingService.submitRating('r-rate-1', 'DRIVER', 'du-1', 5, ['Polite'], 'Great'),
      (err: unknown) => err instanceof AlreadyRatedError,
    );
  });

  it('confirmCash excludes passenger GST from driver debt and ledger credit when Rev 5 PASSENGER_GST_LIABILITY already posted', async () => {
    const originalFlag = process.env.PAYMENT_CASH_CONFIRMATION_REQUIRED;
    process.env.PAYMENT_CASH_CONFIRMATION_REQUIRED = 'true';
    try {
      const debits: Array<{ amount: unknown }> = [];
      const ledgerGroups: Array<Array<{ account: string; direction: string; amount: number }>> = [];
      const makeService = (gstStatus: string | null) =>
        new RideCollectionService(
          {
            findById: async () => ({
              id: 'r-gst-1',
              driverId: 'drv-1',
              customerId: 'cust-1',
              paymentMethod: 'CASH',
              paymentStatus: 'PENDING',
              status: 'COMPLETED',
              driverPaymentModel: 'COMMISSION',
            }),
            claimPaymentStatusIf: async () => true,
          } as never,
          {
            findByRideId: async () => ({
              rideId: 'r-gst-1',
              totalFare: new Decimal(115),
              driverEarning: new Decimal(80),
              platformCommission: new Decimal(20),
              platformFee: new Decimal(5),
              taxAmount: new Decimal(10),
            }),
          } as never,
          {
            findSucceededForRide: async () => null,
            create: async () => ({}),
          } as never,
          {} as never,
          {
            debit: async (entry: { amount: unknown }) => {
              debits.push(entry);
            },
          } as never,
          { generateReceipt: async () => ({}) } as never,
          {
            postTransactionGroup: async (
              legs: Array<{
                account: string;
                direction: string;
                amount: { toNumber?: () => number };
              }>,
            ) => {
              ledgerGroups.push(
                legs.map((l) => ({
                  account: l.account,
                  direction: l.direction,
                  amount:
                    typeof l.amount?.toNumber === 'function'
                      ? l.amount.toNumber()
                      : Number(l.amount),
                })),
              );
            },
          } as never,
          {
            execute: async <T>(fn: (tx: unknown) => Promise<T>) =>
              fn({
                rideSettlementStep: {
                  findUnique: async () => (gstStatus ? { status: gstStatus } : null),
                },
              }),
          } as never,
          { publish: async () => ({}) } as never,
          {
            lock: {
              acquire: async () => 'tok-1',
              release: async () => true,
            },
          } as never,
          {
            collectionSucceeded: () => undefined,
            cashAutoResolved: () => undefined,
          } as never,
        );

      // When Rev 5 already posted PASSENGER_GST_LIABILITY, driver owes only platformFee (5), not GST (10)
      const outcomeRev5 = await makeService('POSTED').confirmCash('r-gst-1', {
        expectedDriverId: 'drv-1',
      });
      assert.equal(outcomeRev5, 'COLLECTED');
      assert.equal(Number(debits[0]?.amount), 5);
      assert.equal(
        ledgerGroups[0]?.some((l) => l.account === 'TAX_PAYABLE'),
        false,
      );
      assert.deepEqual(
        ledgerGroups[0]?.map((l) => ({ account: l.account, amount: l.amount })),
        [
          { account: 'DRIVER_PAYABLE', amount: 5 },
          { account: 'PLATFORM_FEE', amount: 5 },
        ],
      );

      // When Rev 5 GST step was SKIPPED_DISABLED, confirmCash still collects platformFee (5) + tax (10) = 15
      debits.length = 0;
      ledgerGroups.length = 0;
      const outcomeSkipped = await makeService('SKIPPED_DISABLED').confirmCash('r-gst-1', {
        expectedDriverId: 'drv-1',
      });
      assert.equal(outcomeSkipped, 'COLLECTED');
      assert.equal(Number(debits[0]?.amount), 15);
      assert.equal(ledgerGroups[0]?.find((l) => l.account === 'TAX_PAYABLE')?.amount, 10);
    } finally {
      if (originalFlag === undefined) {
        delete process.env.PAYMENT_CASH_CONFIRMATION_REQUIRED;
      } else {
        process.env.PAYMENT_CASH_CONFIRMATION_REQUIRED = originalFlag;
      }
    }
  });

  it('enforces drop geofence & mock rejection from DRIVER_AT_DROPOFF, validates destinationVersion, avoids boost double-count in ceiling, and writes PG idempotency_keys', async () => {
    const recordedFares: Array<{ totalFare: number; tipAmount: number; driverEarning: number }> =
      [];
    const recordedPayments: Array<{ totalFare: number; driverEarning: number }> = [];
    const publishedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const pgUpserts: Array<{ scope: string; key: string; requestHash: string }> = [];
    const capturedPricingInputs: Array<{ fareCeiling?: number }> = [];

    let driverLoc: {
      latitude: number;
      longitude: number;
      accuracyMeters: number;
      recordedAt: Date;
      isMockLocation?: boolean;
    } = {
      latitude: 12.9716,
      longitude: 77.5946,
      accuracyMeters: 5,
      recordedAt: new Date(),
    };
    const currentDestVersion = 2;

    const service = new LifecycleService(
      {
        lockForUpdate: async () => ({
          id: 'r-comp-1',
          requestId: 'req-comp-1',
          customerId: 'cust-1',
          driverId: 'drv-1',
          vehicleTypeId: 'vt-auto',
          status: 'DRIVER_AT_DROPOFF',
          paymentMethod: 'CASH',
          driverPaymentModel: 'SUBSCRIPTION',
          commissionAmount: null,
          startedAt: new Date(Date.now() - 10 * 60_000),
          waitTimeMin: 0,
        }),
        updateStatusIf: async () => true,
      } as never,
      {
        findById: async () => ({
          id: 'req-comp-1',
          dropLat: 12.9716,
          dropLng: 77.5946,
          estimatedDistanceKm: new Decimal(4),
          estimatedDurationMin: 10,
          quotedFare: new Decimal(100),
          boostAmount: new Decimal(20),
          surgeMultiplier: new Decimal(1),
          serviceType: 'INSTANT',
          pricingRuleId: 'rule-1',
          createdAt: new Date(Date.now() - 15 * 60_000),
        }),
      } as never,
      { record: async () => ({}) } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        calculateFinalFare: async (input: { fareCeiling?: number }) => {
          capturedPricingInputs.push(input);
          const meteredTotal = input.fareCeiling ?? 120;
          return {
            baseFare: 30,
            distanceFare: 80,
            timeFare: 15,
            waitingCharge: 0,
            surgeMultiplier: 1,
            surgeAmount: 0,
            subtotal: 125,
            discountAmount: 0,
            taxAmount: 5,
            platformFee: 5,
            totalFare: meteredTotal,
            driverEarning: meteredTotal - 10,
            platformCommission: 0,
          };
        },
      } as never,
      {} as never,
      {
        create: async (row: {
          totalFare: DecimalValue;
          tipAmount: DecimalValue;
          driverEarning: DecimalValue;
        }) => {
          recordedFares.push({
            totalFare: row.totalFare.toNumber(),
            tipAmount: row.tipAmount.toNumber(),
            driverEarning: row.driverEarning.toNumber(),
          });
          return row;
        },
      } as never,
      {} as never,
      {
        recordTripPayment: async (input: {
          totalFare: DecimalValue;
          driverEarning: DecimalValue;
        }) => {
          recordedPayments.push({
            totalFare: input.totalFare.toNumber(),
            driverEarning: input.driverEarning.toNumber(),
          });
        },
      } as never,
      { updateStatus: async () => ({}) } as never,
      { recordCompletedRide: async () => ({}) } as never,
      { getLocation: async () => driverLoc } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        execute: async <T>(fn: (tx: unknown) => Promise<T>) =>
          fn({
            idempotencyKey: {
              upsert: async (args: {
                create: { scope: string; key: string; requestHash: string };
              }) => {
                pgUpserts.push(args.create);
                return args.create;
              },
            },
          }),
      } as never,
      {
        publish: async (evt: { type: string; data: Record<string, unknown> }) => {
          publishedEvents.push(evt);
        },
      } as never,
      { rideCompleted: () => undefined } as never,
      {
        tripDistance: {
          read: async () => 5,
          reset: async () => undefined,
        },
        provider: { client: { del: async () => 1 } },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      { generateReceipt: async () => ({}) } as never,
      undefined,
      undefined,
      undefined,
      {
        resolveDestinationVersion: async () => currentDestVersion,
        forget: async () => undefined,
      } as never,
    );

    // 1. Stale destinationVersion throws 409 DestinationVersionMismatchError before mutation
    await assert.rejects(
      () => service.completeRide('r-comp-1', 'drv-1', 5, 10, {}, { destinationVersion: 1 }),
      (err: unknown) => err instanceof DestinationVersionMismatchError,
    );

    // 2. Mock GPS at DRIVER_AT_DROPOFF is rejected before completion
    driverLoc = {
      latitude: 12.9716,
      longitude: 77.5946,
      accuracyMeters: 5,
      recordedAt: new Date(),
      isMockLocation: true,
    };
    await assert.rejects(
      () => service.completeRide('r-comp-1', 'drv-1', 5, 10, {}, { destinationVersion: 2 }),
      (err: unknown) => err instanceof DriverLocationNotTrustedError,
    );

    // 3. Far location at DRIVER_AT_DROPOFF is rejected by drop geofence for normal completion
    driverLoc = {
      latitude: 12.985,
      longitude: 77.5946,
      accuracyMeters: 5,
      recordedAt: new Date(),
      isMockLocation: false,
    };
    await assert.rejects(
      () => service.completeRide('r-comp-1', 'drv-1', 5, 10, {}, { destinationVersion: 2 }),
      (err: unknown) => err instanceof DriverNotAtLocationError,
    );

    // 4. Valid completion caps metered ceiling at quotedFare*(1+pct) without double-adding boost,
    // adds boost once to totalWithBoost, emits totalWithBoost on COMPLETED, and persists PG key
    driverLoc = {
      latitude: 12.9716,
      longitude: 77.5946,
      accuracyMeters: 5,
      recordedAt: new Date(),
    };
    const originalFlag = process.env.PAYMENT_CASH_CONFIRMATION_REQUIRED;
    process.env.PAYMENT_CASH_CONFIRMATION_REQUIRED = 'false';
    try {
      const done = await service.completeRide(
        'r-comp-1',
        'drv-1',
        5,
        10,
        {},
        {
          destinationVersion: 2,
          idempotencyKey: 'idem-comp-1',
          payloadDigest: 'digest-comp-1',
        },
      );
      assert.equal(done.status, 'COMPLETED');
      const expectedCeiling = 100 * (1 + pricingConfig.maxFareIncreaseOverQuotePct / 100);
      assert.equal(capturedPricingInputs[0]?.fareCeiling, expectedCeiling);
      assert.equal(recordedFares[0]?.tipAmount, 20);
      assert.equal(recordedFares[0]?.totalFare, expectedCeiling + 20);
      assert.equal(recordedPayments[0]?.totalFare, expectedCeiling + 20);
      const completedEvt = publishedEvents.find((e) => e.type === RIDE_EVENT_CATALOG.COMPLETED);
      assert.equal(completedEvt?.data.totalFare, expectedCeiling + 20);
      assert.equal(pgUpserts.length, 1);
      assert.equal(pgUpserts[0]?.scope, 'ride:complete');
      assert.equal(pgUpserts[0]?.key, 'complete:drv-1:r-comp-1:idem-comp-1');
      assert.equal(pgUpserts[0]?.requestHash, 'digest-comp-1');
    } finally {
      if (originalFlag === undefined) {
        delete process.env.PAYMENT_CASH_CONFIRMATION_REQUIRED;
      } else {
        process.env.PAYMENT_CASH_CONFIRMATION_REQUIRED = originalFlag;
      }
    }
  });

  it('exposes settledDriverEarning, collectionState, amountOwed, and myRating per audience without leaking driver internals to customers', () => {
    const rideBase = {
      id: 'r-view-1',
      rideCode: 'ZRT-901',
      requestId: 'req-901',
      customerId: 'cust-901',
      driverId: 'drv-901',
      vehicleId: 'veh-901',
      vehicleTypeId: 'vt-auto',
      status: 'COMPLETED',
      paymentMethod: 'UPI',
      paymentStatus: 'PENDING',
      driverPaymentModel: 'SUBSCRIPTION',
      commissionAmount: new Decimal(0),
      quotedFare: new Decimal(150),
      fare: {
        baseFare: new Decimal(40),
        distanceFare: new Decimal(90),
        timeFare: new Decimal(20),
        waitingCharge: new Decimal(6),
        surgeMultiplier: new Decimal(1),
        surgeAmount: new Decimal(0),
        subtotal: new Decimal(156),
        discountAmount: new Decimal(0),
        taxAmount: new Decimal(5),
        platformFee: new Decimal(5),
        tipAmount: new Decimal(20),
        totalFare: new Decimal(186),
        driverEarning: new Decimal(140),
        platformCommission: new Decimal(16),
      },
      payments: [],
      ratings: [
        {
          ratedBy: 'DRIVER',
          rating: 5,
          tags: ['Polite'],
          comment: 'Smooth pickup',
          createdAt: new Date('2026-12-16T05:00:00Z'),
        },
      ],
    };

    const driverView = toDriverRideView(rideBase as never) as unknown as Record<string, unknown>;
    assert.equal(driverView.settledDriverEarning, 156); // 140 + 16 on SUBSCRIPTION
    assert.equal(driverView.collectionState, 'AWAITING_CASH_CONFIRMATION');
    assert.equal(driverView.amountOwed, 0); // amountOwed tracks unpaid WALLET receivables only
    assert.equal((driverView.myRating as { rating: number } | null)?.rating, 5);

    const customerView = toCustomerRideView(rideBase as never) as unknown as Record<
      string,
      unknown
    >;
    assert.equal(customerView.settledDriverEarning, undefined);
    assert.equal(customerView.myRating, null);
    assert.equal((customerView.customerRating as { rated: boolean } | undefined)?.rated, false);
  });

  it('forwards payment status fields on RideRealtimeConsumer without emitting platformShareOwed', async () => {
    const handlers = new Map<string, (env: unknown) => Promise<void>>();
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    const consumer = new RideRealtimeConsumer(
      {
        on(type: string, fn: (env: unknown) => Promise<void>) {
          handlers.set(type, fn);
          return () => undefined;
        },
      } as never,
      {
        findById: async () => ({
          id: 'r-rt-1',
          driverId: 'drv-1',
          customerId: 'cust-1',
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          paymentMethod: 'CASH',
          fare: { totalFare: new Decimal(180) },
        }),
      } as never,
      {
        emitToRoom(_rooms: string[], payload: { type?: string; data: Record<string, unknown> }) {
          emitted.push({ event: String(payload.type ?? ''), data: payload.data });
        },
        closeRideRoom: async () => undefined,
      } as never,
    );
    consumer.register();

    await handlers.get(PAYMENT_EVENT_CATALOG.RIDE_COLLECTED)?.({
      eventId: 'evt-paid-1',
      occurredAt: '2026-12-16T05:30:00Z',
      data: {
        rideId: 'r-rt-1',
        method: 'CASH',
        amount: 180,
        automatic: false,
        platformShareOwed: 25,
      },
    });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.event, 'ride.payment.settled');
    assert.equal(emitted[0]?.data.collectionState, 'PAID');
    assert.equal(emitted[0]?.data.paymentStatus, 'PAID');
    assert.equal(emitted[0]?.data.amount, 180);
    assert.equal(emitted[0]?.data.platformShareOwed, undefined);
  });
});
