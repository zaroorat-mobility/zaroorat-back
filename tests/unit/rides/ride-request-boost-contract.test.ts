import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { PricingRateCard } from '../../../src/config/index.js';
import { Prisma } from '../../../src/generated/prisma/index.js';
import { RIDE_BOOST_AMOUNTS } from '../../../src/modules/rides/constants/ride.constants.js';
import { RideRequestRepository } from '../../../src/modules/rides/repositories/ride-request.repository.js';
import {
  boostRequestSchema,
  createRideRequestSchema,
} from '../../../src/modules/rides/schemas/ride.schemas.js';
import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';
import { Decimal } from '../../../src/modules/rides/types/index.js';

const RATE_CARD: PricingRateCard = Object.freeze({
  baseFare: 40,
  minimumFare: 50,
  perKm: 12,
  perMinute: 1,
  perWaitingMinute: 2,
  freeWaitingMin: 3,
  bookingFee: 0,
  platformFeePct: 0,
  platformFeeFlat: 0,
  taxRatePct: 5,
  commissionRatePct: 20,
});

function latestBoostCheckConstraintValues(): number[] {
  const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
  const dirs = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  let latestValues: number[] | null = null;
  const pattern =
    /ADD CONSTRAINT "ride_requests_boost_amount_check"\s+CHECK\s*\(\s*"boost_amount"\s+IN\s*\(([^)]+)\)/i;

  for (const dir of dirs) {
    const file = path.join(migrationsDir, dir, 'migration.sql');
    if (!fs.existsSync(file)) continue;
    const sql = fs.readFileSync(file, 'utf8');
    const match = pattern.exec(sql);
    if (!match?.[1]) continue;
    latestValues = match[1]
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((num) => Number.isFinite(num));
  }

  assert.ok(latestValues, 'Expected a migration defining ride_requests_boost_amount_check');
  return latestValues;
}

describe('Ride request fare boost contract and DB constraint parity', () => {
  it('aligns latest ride_requests_boost_amount_check migration with RIDE_BOOST_AMOUNTS (including +10)', () => {
    const dbAllowed = latestBoostCheckConstraintValues();
    assert.deepEqual(dbAllowed, [...RIDE_BOOST_AMOUNTS]);
    assert.ok(dbAllowed.includes(10), 'DB check constraint must permit +10 boost');
  });

  it('validates every RIDE_BOOST_AMOUNTS step including +10 and rejects -10 or off-step amounts', () => {
    for (const amount of RIDE_BOOST_AMOUNTS) {
      const created = createRideRequestSchema.parse({
        vehicleTypeId: '22222222-2222-4222-8222-222222222222',
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropLat: 12.9352,
        dropLng: 77.6245,
        boostAmount: amount,
      });
      assert.equal(created.boostAmount, amount);

      const boosted = boostRequestSchema.parse({ boostAmount: amount });
      assert.equal(boosted.boostAmount, amount);
    }

    for (const invalid of [-10, 5, 15, 70]) {
      assert.throws(() =>
        createRideRequestSchema.parse({
          vehicleTypeId: '22222222-2222-4222-8222-222222222222',
          pickupLat: 12.9716,
          pickupLng: 77.5946,
          dropLat: 12.9352,
          dropLng: 77.6245,
          boostAmount: invalid,
        }),
      );
      assert.throws(() => boostRequestSchema.parse({ boostAmount: invalid }));
    }
  });

  it('passes boostAmount 10 through RideRequestService.createRequest and RideRequestRepository.create', async () => {
    const capturedSqlValues: unknown[][] = [];
    const fakeDbClient = {
      $executeRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
        capturedSqlValues.push(
          values.flatMap((v) =>
            v && typeof v === 'object' && Array.isArray((v as Prisma.Sql).values)
              ? (v as Prisma.Sql).values
              : [v],
          ),
        );
        return 1;
      },
      rideRequest: {
        findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: 'CREATED',
          boostAmount: new Decimal(10),
        }),
      },
    };
    const repo = new RideRequestRepository({
      client: fakeDbClient,
    } as unknown as ConstructorParameters<typeof RideRequestRepository>[0]);

    const service = new RideRequestService(
      {
        create: (input: Parameters<RideRequestRepository['create']>[0]) => repo.create(input),
        createStops: async () => {},
        findActiveByCustomer: async () => null,
      } as never,
      { findActiveByCustomer: async () => null } as never,
      {} as never,
      {
        rateCardFor: () => RATE_CARD,
        estimateRoute: async () => ({
          distanceKm: 4.5,
          durationMin: 12,
          source: 'haversine',
          path: [],
        }),
        resolveRateCard: async () => ({ card: RATE_CARD, ruleId: 'rule-1', ruleVersion: 1 }),
        calculateFareQuote: async () => ({
          estimatedDistanceKm: 4.5,
          estimatedDurationMin: 12,
          baseFare: 40,
          distanceFare: 54,
          timeFare: 12,
          waitingCharge: 0,
          bookingFee: 0,
          surgeMultiplier: 1,
          surgeAmount: 0,
          subtotal: 132,
          discountAmount: 0,
          taxAmount: 7,
          platformFee: 0,
          totalFare: 139,
          driverEarning: 112,
          platformCommission: 27,
        }),
      } as never,
      {
        resolveSurgeDetail: async () => ({ multiplier: 1, windowId: null, reason: null }),
      } as never,
      { validateAndResolve: async () => ({ discountAmount: 0 }) } as never,
      {
        requireActive: async () => ({
          id: 'vt-auto-1',
          code: 'AUTO',
          name: 'Auto',
          isActive: true,
        }),
      } as never,
      { findByUserId: async () => ({ firstName: 'Test', lastName: 'Rider' }) } as never,
      { findRidePin: async () => ({ ridePinVerifier: 'scrypt-hash' }) } as never,
      { execute: async <T>(fn: (tx: Record<string, unknown>) => Promise<T>) => fn({}) } as never,
      { publish: async () => {} } as never,
      { requestCreated: () => {} } as never,
      { riderDebt: async () => ({ blocked: false }) } as never,
      {
        assertPickupServiceable: async () => ({
          code: 'BLR',
          timezone: 'Asia/Kolkata',
          maxSurgeMultiplier: 2,
        }),
        assertDropServiceable: async () => {},
      } as never,
      { find: async () => ({ drivers: [] }) } as never,
      {} as never,
    );

    const created = await service.createRequest({
      customerId: '11111111-1111-4111-8111-111111111111',
      vehicleTypeId: '22222222-2222-4222-8222-222222222222',
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      dropLat: 12.9352,
      dropLng: 77.6245,
      boostAmount: 10,
    });

    assert.equal(Number(created.boostAmount), 10);
    assert.equal(capturedSqlValues.length, 1);
    const hasDecimalTen = capturedSqlValues[0]!.some(
      (v) => v instanceof Decimal && v.toNumber() === 10,
    );
    assert.ok(hasDecimalTen, 'Expected Decimal(10) boost_amount in raw INSERT values');
  });
});
