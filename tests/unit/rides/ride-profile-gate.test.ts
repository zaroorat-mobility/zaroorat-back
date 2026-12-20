import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PricingRateCard } from '../../../src/config/index.js';
import { IncompleteProfileError } from '../../../src/modules/rides/errors/ride.errors.js';
import {
  customerDisplayProfile,
  toClientOfferView,
} from '../../../src/modules/rides/presenters/ride-client.presenter.js';
import { RideRequestService } from '../../../src/modules/rides/services/request/ride-request.service.js';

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

function makeService(profile: { firstName: string | null; lastName: string | null } | null) {
  const createdRequests: Array<Record<string, unknown>> = [];

  const service = new RideRequestService(
    {
      create: async (input: Record<string, unknown>) => {
        const req = { id: `req-${createdRequests.length + 1}`, status: 'CREATED', ...input };
        createdRequests.push(req);
        return req;
      },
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
        subtotal: 106,
        discountAmount: 0,
        taxAmount: 5.3,
        platformFee: 0,
        totalFare: 111.3,
        driverEarning: 89,
        platformCommission: 22.3,
      }),
    } as never,
    {
      resolveSurgeDetail: async () => ({ multiplier: 1, windowId: null, reason: null }),
    } as never,
    { validateAndResolve: async () => ({ discountAmount: 0 }) } as never,
    {
      requireActive: async () => ({ id: 'vt-auto-1', code: 'AUTO', name: 'Auto', isActive: true }),
    } as never,
    { findByUserId: async () => profile } as never,
    { findRidePin: async () => ({ ridePinVerifier: 'scrypt-hash' }) } as never,
    {
      execute: async <T>(fn: (tx: Record<string, unknown>) => Promise<T>) => fn({}),
    } as never,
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

  return { service, createdRequests };
}

const VALID_REQUEST_INPUT = {
  customerId: 'cust-1',
  vehicleTypeId: 'vt-auto-1',
  pickupLat: 12.9716,
  pickupLng: 77.5946,
  dropLat: 12.9352,
  dropLng: 77.6245,
};

describe('RideRequestService booking profile gate', () => {
  it('allows booking with firstName only (lastName is null or empty)', async () => {
    for (const profile of [
      { firstName: 'Rahul', lastName: null },
      { firstName: 'Aarav', lastName: '' },
    ]) {
      const { service, createdRequests } = makeService(profile);
      const req = await service.createRequest(VALID_REQUEST_INPUT);
      assert.equal(req.id, 'req-1');
      assert.equal(createdRequests.length, 1);
    }
  });

  it('allows booking when both firstName and lastName are set', async () => {
    const { service, createdRequests } = makeService({ firstName: 'Rahul', lastName: 'Sharma' });
    const req = await service.createRequest(VALID_REQUEST_INPUT);
    assert.equal(req.id, 'req-1');
    assert.equal(createdRequests.length, 1);
  });

  it('rejects booking with 422 INCOMPLETE_PROFILE when firstName is missing or whitespace', async () => {
    for (const profile of [
      null,
      { firstName: null, lastName: null },
      { firstName: '', lastName: null },
      { firstName: '   ', lastName: 'Sharma' },
    ]) {
      const { service, createdRequests } = makeService(profile);
      await assert.rejects(
        () => service.createRequest(VALID_REQUEST_INPUT),
        (err: unknown) =>
          err instanceof IncompleteProfileError &&
          err.code === 'INCOMPLETE_PROFILE' &&
          err.statusCode === 422,
      );
      assert.equal(createdRequests.length, 0);
    }
  });

  it('presents single-name customer profiles cleanly without null string artifacts', () => {
    const display = customerDisplayProfile({
      id: 'cust-1',
      profile: { firstName: 'Rahul', lastName: null },
      customerRatingAggregate: { avgRating: 4.8, totalRatings: 10 },
    });
    assert.deepEqual(display?.profile, { firstName: 'Rahul', lastName: null, gender: null });

    const displayWithGender = customerDisplayProfile({
      id: 'cust-2',
      profile: { firstName: 'Ananya', lastName: null, gender: 'FEMALE' },
      customerRatingAggregate: { avgRating: 4.9, totalRatings: 14 },
    });
    assert.deepEqual(displayWithGender?.profile, {
      firstName: 'Ananya',
      lastName: null,
      gender: 'FEMALE',
    });

    const offer = toClientOfferView(
      {
        id: 'off-1',
        requestId: 'req-1',
        driverId: 'drv-1',
        response: 'PENDING',
        request: { id: 'req-1', customerId: 'cust-1', quotedFare: 120, boostAmount: 0 },
      },
      new Map([
        ['cust-1', { firstName: 'Rahul', lastName: null, avgRating: 4.8, totalRatings: 10 }],
      ]),
    );
    const offerRequest = offer.request as {
      customer: {
        profile: { firstName: string | null; lastName: string | null; gender: string | null };
      };
    };
    assert.deepEqual(offerRequest.customer.profile, {
      firstName: 'Rahul',
      lastName: null,
      gender: null,
    });

    const femaleOffer = toClientOfferView(
      {
        id: 'off-2',
        requestId: 'req-2',
        driverId: 'drv-1',
        response: 'PENDING',
        request: { id: 'req-2', customerId: 'cust-2', quotedFare: 150, boostAmount: 0 },
      },
      new Map([
        [
          'cust-2',
          {
            firstName: 'Ananya',
            lastName: null,
            gender: 'FEMALE',
            avgRating: 4.9,
            totalRatings: 14,
          },
        ],
      ]),
    );
    const femaleOfferRequest = femaleOffer.request as {
      customer: {
        profile: { firstName: string | null; lastName: string | null; gender: string | null };
      };
    };
    assert.deepEqual(femaleOfferRequest.customer.profile, {
      firstName: 'Ananya',
      lastName: null,
      gender: 'FEMALE',
    });
  });
});
