import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { UniqueConstraintError } from '../../../src/core/database/errors/DatabaseError.js';
import { Prisma } from '../../../src/generated/prisma/index.js';
import { RideRequestRepository } from '../../../src/modules/rides/repositories/ride-request.repository.js';
import { handleRideError } from '../../../src/modules/rides/schemas/error-response.js';
import { Decimal } from '../../../src/modules/rides/types/index.js';

describe('Phase 0 RideRequestRepository.create $executeRaw hardening & error masking', () => {
  it('replaces empty/whitespace optional UUIDs with SQL NULL instead of casting empty string to uuid', async () => {
    const capturedQueries: Array<{ sql: string; values: unknown[] }> = [];
    const fakeClient = {
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        capturedQueries.push({
          sql: strings.join('?'),
          values: values.flatMap((v) =>
            v && typeof v === 'object' && Array.isArray((v as Prisma.Sql).values)
              ? (v as Prisma.Sql).values
              : [v],
          ),
        });
        return 1;
      },
      rideRequest: {
        findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: 'CREATED',
        }),
      },
    };

    const repo = new RideRequestRepository({
      client: fakeClient,
    } as unknown as ConstructorParameters<typeof RideRequestRepository>[0]);
    const created = await repo.create({
      customerId: '11111111-1111-4111-8111-111111111111',
      vehicleTypeId: '22222222-2222-4222-8222-222222222222',
      pickupLat: new Decimal('12.9716'),
      pickupLng: new Decimal('77.5946'),
      pickupAddress: '   ',
      dropLat: new Decimal('12.9352'),
      dropLng: new Decimal('77.6245'),
      dropAddress: ' UB City ',
      surgeWindowId: '',
      pricingRuleId: '   ',
      quoteId: '',
      rentalPackageId: '',
      outstationRatePlanId: ' ',
      promoCode: '  ',
      pickupNotes: '   ',
    });

    assert.equal(created.status, 'CREATED');
    assert.equal(capturedQueries.length, 1);
    const query = capturedQueries[0]!;
    // Empty optional UUIDs must not remain in query values for ::uuid casts
    assert.ok(!query.values.includes(''));
    assert.ok(!query.values.includes('   '));
    assert.ok(query.values.includes('UB City'));
  });

  it('rejects non-finite coordinates before hitting PostgreSQL $executeRaw', async () => {
    let called = false;
    const fakeClient = {
      $executeRaw: async () => {
        called = true;
        return 1;
      },
    };
    const repo = new RideRequestRepository({
      client: fakeClient,
    } as unknown as ConstructorParameters<typeof RideRequestRepository>[0]);

    await assert.rejects(
      () =>
        repo.create({
          customerId: '11111111-1111-4111-8111-111111111111',
          vehicleTypeId: '22222222-2222-4222-8222-222222222222',
          pickupLat: new Decimal(NaN),
          pickupLng: new Decimal('77.5946'),
        }),
      /Invalid coordinate value for pickupLat/,
    );
    assert.equal(called, false);
  });

  it('maps P2010 raw unique constraint failure cleanly to UniqueConstraintError', async () => {
    const rawUniqueErr = new Prisma.PrismaClientKnownRequestError(
      'Invalid `prisma.$executeRaw()` invocation: Raw query failed',
      {
        code: 'P2010',
        clientVersion: 'test',
        meta: {
          driverAdapterError: {
            name: 'DriverAdapterError',
            cause: {
              kind: 'UniqueConstraintViolation',
              originalCode: '23505',
              originalMessage:
                'duplicate key value violates unique constraint "ride_requests_active_customer_key"',
            },
          },
        },
      },
    );
    const fakeClient = {
      $executeRaw: async () => {
        throw rawUniqueErr;
      },
    };
    const repo = new RideRequestRepository({
      client: fakeClient,
    } as unknown as ConstructorParameters<typeof RideRequestRepository>[0]);

    await assert.rejects(
      () =>
        repo.create({
          customerId: '11111111-1111-4111-8111-111111111111',
          vehicleTypeId: '22222222-2222-4222-8222-222222222222',
          pickupLat: new Decimal('12.9716'),
          pickupLng: new Decimal('77.5946'),
        }),
      (err) => err instanceof UniqueConstraintError,
    );
  });

  it('handleRideError masks raw prisma.$executeRaw() internal errors from HTTP 500 responses', () => {
    let sentStatus = 0;
    type ErrorBody = { error?: { code?: string; message?: string } };
    const sent: { body: ErrorBody | null } = { body: null };
    const rawPrismaErr = new Error(
      '\nInvalid `prisma.$executeRaw()` invocation in\n/app/src/modules/rides/repositories/ride-request.repository.ts:74',
    );
    const fakeReq = {
      id: 'req-test-500',
      log: { error: () => {} },
    } as unknown as Parameters<typeof handleRideError>[1];
    const fakeReply = {
      status(code: number) {
        sentStatus = code;
        return this;
      },
      send(body: ErrorBody) {
        sent.body = body;
        return this;
      },
    } as unknown as Parameters<typeof handleRideError>[2];

    handleRideError(rawPrismaErr, fakeReq, fakeReply);
    assert.equal(sentStatus, 500);
    assert.equal(sent.body?.error?.code, 'INTERNAL');
    assert.equal(sent.body?.error?.message, 'An unexpected rides error occurred');
    assert.ok(!String(sent.body?.error?.message ?? '').includes('$executeRaw'));
  });
});
