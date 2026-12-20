import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { asValue } from 'awilix';
import { rateLimits, rideSosRateLimit } from '../../../src/config/rate-limit/rate-limit.config.js';
import { container } from '../../../src/core/di.js';
import { renderMetrics, resetMetrics } from '../../../src/core/metrics/index.js';
import authPlugin from '../../../src/modules/auth/plugins/auth.plugin.js';
import { JwtService } from '../../../src/modules/auth/services/token/jwt.service.js';
import { ridePaymentRoutes } from '../../../src/modules/payments/routes/ride-payment.routes.js';
import { ratingRoutes } from '../../../src/modules/rating/routes/rating.routes.js';
import { RideSafetyController } from '../../../src/modules/rides/controllers/ride-comms.controller.js';
import { rideRoutes } from '../../../src/modules/rides/routes/ride.routes.js';
import { RideSafetyService } from '../../../src/modules/rides/services/safety/ride-safety.service.js';
import rateLimitPlugin from '../../../src/plugins/rate-limit/rate-limit.plugin.js';

const rideId = '00000000-0000-4000-8000-000000000001';
const otherRideId = '00000000-0000-4000-8000-000000000002';
const jwtConfig = {
  primaryKid: 'local-test',
  accessSecret: 'unit-test-only',
  accessSecrets: { 'local-test': 'unit-test-only' },
  refreshSecret: 'unused-test-value',
  accessTtlSeconds: 900,
  refreshTtlSeconds: 900,
  issuer: 'unit-test',
  revokedRetentionDays: 1,
};
const jwt = new JwtService(jwtConfig);
function token(userId: string, signer = jwt) {
  return signer.sign({ userId, sessionId: 'test-session', roles: [], epoch: 0 });
}

type Incident = {
  id: string;
  incidentNumber: string;
  reporterUserId: string;
  rideId: string;
  status: string;
  createdAt: Date;
};

describe('ride SOS HTTP route with isolated stores', () => {
  let app: FastifyInstance;
  let incidents: Incident[];
  let outbox: unknown[];
  let events: { eventType: string }[];
  let keys: Map<string, { response: { incidentId: string } }>;
  let counters: Map<string, number>;
  let state: string;
  let authStoreDown: boolean;
  let rateStoreDown: boolean;
  let publishDown: boolean;
  let tail: Promise<unknown>;

  beforeEach(async () => {
    incidents = [];
    outbox = [];
    events = [];
    keys = new Map();
    counters = new Map();
    state = 'ACCEPTED';
    authStoreDown = rateStoreDown = publishDown = false;
    tail = Promise.resolve();
    resetMetrics();

    const tx = {
      $executeRaw: async () => 0,
      safetyIncident: {
        findFirst: async ({
          where,
        }: {
          where: { rideId: string; reporterUserId: string; createdAt: { gte: Date } };
        }) =>
          incidents.find(
            (row) =>
              row.rideId === where.rideId &&
              row.reporterUserId === where.reporterUserId &&
              row.createdAt >= where.createdAt.gte &&
              row.status === 'OPEN',
          ) ?? null,
        findUniqueOrThrow: async ({ where }: { where: { id: string } }) =>
          incidents.find((row) => row.id === where.id) ??
          assert.fail('unexpected missing incident'),
        findMany: async ({
          where,
          take,
        }: {
          where: { reporterUserId: string; createdAt: { gt: Date } };
          take: number;
        }) =>
          incidents
            .filter(
              (row) =>
                row.reporterUserId === where.reporterUserId && row.createdAt > where.createdAt.gt,
            )
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
            .slice(0, take),
        create: async ({ data }: { data: Omit<Incident, 'id'> }) => {
          const row = { ...data, id: `incident-${incidents.length + 1}` };
          incidents.push(row);
          return row;
        },
      },
      safetyIncidentEvent: {
        create: async ({ data }: { data: { eventType: string } }) => events.push(data),
      },
      idempotencyKey: {
        findUnique: async ({ where }: { where: { scope_key: { key: string } } }) =>
          keys.get(where.scope_key.key),
        create: async ({ data }: { data: { key: string; response: { incidentId: string } } }) => {
          assert.equal(keys.has(data.key), false);
          keys.set(data.key, data);
        },
      },
    };
    const transaction = {
      execute: <T>(work: (client: typeof tx) => Promise<T>) => {
        const run = tail.then(async () => {
          const before = {
            incidents: [...incidents],
            events: [...events],
            keys: new Map(keys),
            outbox: [...outbox],
          };
          try {
            return await work(tx);
          } catch (error) {
            ({ incidents, events, keys, outbox } = before);
            throw error;
          }
        });
        tail = run.catch(() => undefined);
        return run;
      },
    };
    const rides = {
      findById: async (id: string) =>
        id === rideId || id === otherRideId
          ? { id, status: state, customerId: 'customer', driver: { userId: 'driver' } }
          : null,
    };
    const publisher = {
      publish: async (event: unknown) => {
        if (publishDown) throw new Error('mock dispatch storage failure');
        outbox.push(event);
      },
    };
    const safety = new RideSafetyController(
      new RideSafetyService(rides as never, transaction as never, publisher as never, {} as never),
    );
    const ok = (_request: FastifyRequest, reply: FastifyReply) => reply.send({ ok: true });
    container.register({
      jwtService: asValue(jwt),
      epochService: asValue({
        current: async () => {
          if (authStoreDown) throw new Error('mock auth cache failure');
          return 0;
        },
      }),
      redisService: asValue({
        sidBlacklist: { isRevoked: async () => false },
        rateLimit: {
          hit: async (scope: string, id: string, limit: number) => {
            if (rateStoreDown) throw new Error('mock rate cache failure');
            const key = `${scope}:${id}`;
            const count = (counters.get(key) ?? 0) + 1;
            counters.set(key, count);
            return { allowed: count <= limit, retryAfterSeconds: 45 };
          },
        },
      }),
      sessionService: asValue({ touchLastSeenThrottled: async () => undefined }),
      driverAccessRepository: asValue({}),
      deviceRepository: asValue({}),
      permissionRepository: asValue({}),
      rideController: asValue({
        safety,
        request: { createRequest: ok, confirmDestination: ok },
        state: { cancel: ok },
      }),
      ratingController: asValue({ submitRating: ok }),
      ridePaymentController: asValue({ retry: ok }),
    });
    app = Fastify();
    await app.register(rateLimitPlugin);
    await app.register(authPlugin);
    await app.register(rideRoutes, { prefix: '/rides' });
    await app.register(ratingRoutes, { prefix: '/rides' });
    await app.register(ridePaymentRoutes, { prefix: '/rides' });
  });

  afterEach(async () => {
    await app?.close();
  });

  function post(path: string, bearer = token('customer'), key?: string) {
    return app.inject({
      method: 'POST',
      url: `/rides${path}`,
      payload: {},
      headers: { authorization: `Bearer ${bearer}`, ...(key ? { 'idempotency-key': key } : {}) },
    });
  }
  function sos(key?: string, bearer?: string) {
    return post(`/${rideId}/sos`, bearer, key);
  }

  it('admits SOS after the regular ride-write quota has run out', async () => {
    for (let i = 0; i < rateLimits.rideWrite.limit; i++) {
      assert.equal((await post('/requests')).statusCode, 200);
    }
    assert.equal((await post(`/${rideId}/cancel`)).statusCode, 429);
    assert.equal((await sos('hello')).statusCode, 201);
  });

  it('creates one incident, its audit event and an outbox event; leaves ride quota untouched', async () => {
    const res = await sos('first');
    assert.equal(res.statusCode, 201, res.payload);
    assert.equal(res.json().data.notificationDeliveryConfirmed, false);
    assert.equal(incidents.length, 1);
    assert.equal(events[0]?.eventType, 'TRIGGERED');
    assert.equal(outbox.length, 1);
    assert.equal(counters.size, 0);
  });

  it('replays the same operation on concurrent and later submissions, including after the ride ends', async () => {
    const [initial, retry] = await Promise.all([sos('same'), sos('same')]);
    assert.deepEqual([initial.statusCode, retry.statusCode].sort(), [200, 201]);
    assert.equal(initial.json().data.incidentId, retry.json().data.incidentId);
    assert.equal(incidents.length, 1);
    assert.equal(outbox.length, 1);
    state = 'COMPLETED';
    assert.equal((await sos('same')).statusCode, 200);
    assert.equal((await sos('new')).statusCode, 409);
    assert.match(renderMetrics(), /result="replayed"/);
  });

  it('preserves a brief legacy retry path and accepts a distinct keyed escalation on the same ride', async () => {
    assert.equal((await sos()).statusCode, 201);
    assert.equal((await sos()).statusCode, 200);
    assert.equal((await sos('explicit-followup')).statusCode, 201);
    assert.equal(incidents.length, 2);
    for (const row of incidents) row.createdAt = new Date(Date.now() - 20_000);
    assert.equal((await sos()).statusCode, 201);
  });

  it('lets the assigned driver and customer report independently even with the same operation key', async () => {
    assert.equal((await sos('same')).statusCode, 201);
    assert.equal((await sos('same', token('driver'))).statusCode, 201);
    assert.deepEqual(
      incidents.map((i) => i.reporterUserId),
      ['customer', 'driver'],
    );
  });

  it('rejects a nonparticipant and rejects missing, invalid and expired authentication', async () => {
    assert.equal((await sos('test', token('other-user'))).statusCode, 403);
    const expired = new JwtService({ ...jwtConfig, accessTtlSeconds: -1 });
    assert.equal(
      (await app.inject({ method: 'POST', url: `/rides/${rideId}/sos` })).statusCode,
      401,
    );
    assert.equal((await sos('test', 'invalid')).statusCode, 401);
    assert.equal((await sos('test', token('customer', expired))).statusCode, 401);
    assert.equal(incidents.length, 0);
    assert.match(renderMetrics(), /result="authorization_rejected"/);
  });

  it('does not need the Redis rate store, and preserves authentication fail-closed behavior', async () => {
    rateStoreDown = true;
    assert.equal((await post('/requests')).statusCode, 503);
    assert.equal((await sos('auth-still-available')).statusCode, 201);
    authStoreDown = true;
    const res = await sos('blocked-by-auth');
    assert.equal(res.statusCode, 503, res.payload);
    assert.equal(res.json().data, undefined);
    assert.equal(incidents.length, 1);
  });

  it('applies a separate per-reporter window across rides, replays while limited, and recovers after expiry', async () => {
    for (let i = 0; i < rideSosRateLimit.limit; i++) {
      assert.equal((await sos(`report-${i}`)).statusCode, 201);
    }
    const denied = await post(`/${otherRideId}/sos`, token('customer'), 'followup');
    assert.equal(denied.statusCode, 429, denied.payload);
    assert.equal(denied.json().error.code, 'SOS_RATE_LIMITED');
    assert.ok(Number(denied.headers['retry-after']) > 0);
    assert.equal((await sos('report-0')).statusCode, 200);
    assert.equal((await sos('driver-independent', token('driver'))).statusCode, 201);
    assert.equal((await post('/requests')).statusCode, 200);
    for (const row of incidents)
      row.createdAt = new Date(Date.now() - (rideSosRateLimit.windowSeconds + 1) * 1000);
    assert.equal(
      (await post(`/${otherRideId}/sos`, token('customer'), 'followup')).statusCode,
      201,
    );
  });

  it('rolls back when emergency outbox storage fails and returns no receipt or delivery claim', async () => {
    publishDown = true;
    const unavailable = await sos('retry-me');
    assert.equal(unavailable.statusCode, 503, unavailable.payload);
    assert.equal(unavailable.json().error.code, 'SOS_UNAVAILABLE');
    assert.equal(unavailable.json().data, undefined);
    assert.doesNotMatch(unavailable.payload, /mock dispatch storage failure/);
    assert.equal(incidents.length + events.length + keys.size, 0);
    assert.match(renderMetrics(), /result="outbox_enqueue_failed"/);
    publishDown = false;
    assert.equal((await sos('retry-me')).statusCode, 201);
  });

  it('keeps booking, cancellation, destination and rating on rideWrite and payment on its own scope', async () => {
    for (const path of [
      '/requests',
      `/${rideId}/cancel`,
      `/${rideId}/destination`,
      `/${rideId}/rating`,
      `/${rideId}/payment/retry`,
    ]) {
      assert.equal((await post(path)).statusCode, 200, path);
    }
    assert.equal(counters.get(`${rateLimits.rideWrite.scope}:user:customer`), 4);
    assert.equal(counters.get(`${rateLimits.payment.scope}:user:customer`), 1);
  });
});
