import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IdempotencyStore } from '../../../src/core/cache/stores/IdempotencyStore.js';
import {
  DuplicateRideIdempotencyKeyError,
  InvalidRideStateTransitionError,
} from '../../../src/modules/rides/errors/ride.errors.js';
import { RideStateController } from '../../../src/modules/rides/controllers/ride-state.controller.js';

function createInMemoryRedisIdempotency() {
  const store = new Map<string, string>();
  const client = {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string, _exFlag?: string, _ttl?: number, nxFlag?: string) => {
      if (nxFlag === 'NX' && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return 'OK';
    },
    del: async (key: string) => (store.delete(key) ? 1 : 0),
  };
  return new IdempotencyStore({ client } as never);
}

function createControllerHarness() {
  let rideStatus = 'IN_PROGRESS';
  let completeCalls = 0;
  let shouldFailOnce = false;
  const completedRecord = {
    id: 'ride-idem-1',
    rideCode: 'ZRT-777',
    requestId: 'req-idem-1',
    customerId: 'cust-1',
    driverId: 'drv-1',
    status: 'COMPLETED',
    actualDistanceKm: 4.5,
    actualDurationMin: 14,
    completedAt: new Date('2026-12-15T12:00:00Z'),
    request: {
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      dropLat: 12.9916,
      dropLng: 77.6246,
      pickupAddress: 'Pickup St',
      dropAddress: 'Drop Ave',
    },
  };

  const controller = new RideStateController(
    {
      lifecycle: {
        completeRide: async (
          _id: string,
          _driverId: string,
          actualDistanceKm: number,
          actualDurationMin: number,
          endReason?: { endReasonCode?: string; endReasonText?: string },
        ) => {
          completeCalls += 1;
          if (shouldFailOnce) {
            shouldFailOnce = false;
            throw new Error('Transient geofence check failure');
          }
          if (rideStatus === 'COMPLETED') {
            throw new InvalidRideStateTransitionError('COMPLETED', 'COMPLETED');
          }
          rideStatus = 'COMPLETED';
          completedRecord.actualDistanceKm = actualDistanceKm;
          completedRecord.actualDurationMin = actualDurationMin;
          if (endReason?.endReasonCode) {
            (completedRecord as Record<string, unknown>).endReasonCode = endReason.endReasonCode;
          }
        },
      },
    } as never,
    {
      findByUserId: async (userId: string) =>
        userId === 'user-drv-1' ? { id: 'drv-1', userId } : null,
    } as never,
    {} as never,
    {} as never,
    {
      findById: async (id: string) =>
        id === 'ride-idem-1' ? { ...completedRecord, status: rideStatus } : null,
    } as never,
    {} as never,
    {
      idempotency: createInMemoryRedisIdempotency(),
    } as never,
    undefined,
    undefined,
    {
      resolveDestinationVersion: async () => 3,
    } as never,
  );

  const invokeComplete = async (opts: { key?: string; body?: Record<string, unknown> }) => {
    let sentPayload: unknown = null;
    await controller.complete(
      {
        auth: { userId: 'user-drv-1', sid: 'sid-1', roles: ['driver'] },
        params: { id: 'ride-idem-1' },
        headers: opts.key ? { 'idempotency-key': opts.key } : {},
        body: opts.body ?? { actualDistanceKm: 4.5, actualDurationMin: 14 },
      } as never,
      {
        send: (payload: unknown) => {
          sentPayload = payload;
          return payload;
        },
      } as never,
    );
    return sentPayload as { data: { id: string; status: string; destinationVersion?: number } };
  };

  return {
    invokeComplete,
    getCompleteCalls: () => completeCalls,
    setFailNext: () => {
      shouldFailOnce = true;
    },
  };
}

describe('RideStateController.complete HTTP Idempotency-Key contract', () => {
  it('replays a completed response cleanly for the same Idempotency-Key and payload without invoking completeRide twice', async () => {
    const harness = createControllerHarness();
    const first = await harness.invokeComplete({ key: 'complete-ride-1-k1' });
    assert.equal(first.data.status, 'COMPLETED');
    assert.equal(first.data.destinationVersion, 3);
    assert.equal(harness.getCompleteCalls(), 1);

    const replay = await harness.invokeComplete({ key: 'complete-ride-1-k1' });
    assert.equal(replay.data.status, 'COMPLETED');
    assert.equal(replay.data.destinationVersion, 3);
    assert.equal(harness.getCompleteCalls(), 1);
  });

  it('rejects reusing the same Idempotency-Key with different payload parameters', async () => {
    const harness = createControllerHarness();
    await harness.invokeComplete({
      key: 'complete-ride-1-k2',
      body: { actualDistanceKm: 4.5, actualDurationMin: 14 },
    });

    await assert.rejects(
      () =>
        harness.invokeComplete({
          key: 'complete-ride-1-k2',
          body: {
            actualDistanceKm: 4.5,
            actualDurationMin: 14,
            endReasonCode: 'RIDER_REQUESTED_END',
          },
        }),
      DuplicateRideIdempotencyKeyError,
    );
    assert.equal(harness.getCompleteCalls(), 1);
  });

  it('clears the idempotency slot on failure so a subsequent retry with the same key can succeed', async () => {
    const harness = createControllerHarness();
    harness.setFailNext();

    await assert.rejects(() => harness.invokeComplete({ key: 'complete-ride-1-k3' }));
    assert.equal(harness.getCompleteCalls(), 1);

    const retry = await harness.invokeComplete({ key: 'complete-ride-1-k3' });
    assert.equal(retry.data.status, 'COMPLETED');
    assert.equal(harness.getCompleteCalls(), 2);
  });

  it('preserves strict transition rejection when a distinct Idempotency-Key targets an already completed ride', async () => {
    const harness = createControllerHarness();
    await harness.invokeComplete({ key: 'complete-ride-1-k4a' });

    await assert.rejects(
      () => harness.invokeComplete({ key: 'complete-ride-1-k4b' }),
      InvalidRideStateTransitionError,
    );
    assert.equal(harness.getCompleteCalls(), 2);
  });
});
