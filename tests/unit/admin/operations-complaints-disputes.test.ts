import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import { container } from '@core/di';
import type { DatabaseService } from '@core/database';
import { AdminTicketService } from '../../../src/modules/admin/operations-management/support/ticket.service.js';
import { AdminTicketController } from '../../../src/modules/admin/operations-management/support/ticket.controller.js';
import { operationsManagementRoutes } from '../../../src/modules/admin/operations-management/operations-management.routes.js';
import {
  OperationsConflictError,
  OperationsValidationError,
  RideNotFoundError,
} from '../../../src/modules/admin/operations-management/operations.errors.js';
import { AdminFinanceController } from '../../../src/modules/admin/payment-management/finance.controller.js';
import { adminPaymentRoutes } from '../../../src/modules/admin/payment-management/payment-management.routes.js';

const UUID_ADMIN = '11111111-1111-4111-8111-111111111111';
const UUID_CUSTOMER = '22222222-2222-4222-8222-222222222222';
const UUID_DRIVER_USER = '33333333-3333-4333-8333-333333333333';
const UUID_DRIVER = '44444444-4444-4444-8444-444444444444';
const UUID_RIDE = '55555555-5555-4555-8555-555555555555';
const UUID_DISPUTE = '66666666-6666-4666-8666-666666666666';

interface MockCategory {
  id: string;
  code: string;
  name: string;
  defaultPriority: string;
  slaPolicy: { resolutionMins: number } | null;
}

interface MockTicketRow {
  id: string;
  ticketNumber: string;
  userId: string;
  categoryId: string | null;
  rideId: string | null;
  subject: string;
  description: string | null;
  status: string;
  priority: string;
  channel: string;
  slaDueAt: Date | null;
  reopenedCount: number;
  firstResponseAt: Date | null;
  resolvedAt: Date | null;
  closedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  user: { id: string; phoneNumber: string; profile: { firstName: string; lastName: string } };
  category: MockCategory | null;
  assignedAgent: null;
  ride: {
    id: string;
    rideCode: string;
    status: string;
    driver: {
      id: string;
      userId: string;
      profile: { fullLegalName: string };
      user: { phoneNumber: string; profile: { firstName: string; lastName: string } };
    } | null;
  } | null;
  messages: Array<{
    id: string;
    ticketId: string;
    authorType: string;
    authorId: string | null;
    body: string;
    isInternal: boolean;
    createdAt: Date;
    author: {
      id: string;
      phoneNumber: string;
      profile: { firstName: string; lastName: string };
    } | null;
  }>;
  assignments: never[];
  _count: { messages: number };
}

describe('OPS-01 & OPS-03 Backend Verification (Complaints Creation & Shared Disputes RBAC)', () => {
  let ticketStore: Map<string, MockTicketRow>;
  let categoryStore: Map<string, MockCategory>;
  let auditLogs: Array<Record<string, unknown>>;
  let ticketService: AdminTicketService;

  beforeEach(() => {
    ticketStore = new Map();
    categoryStore = new Map([
      [
        'DRIVER_COMPLAINT',
        {
          id: 'cat-1',
          code: 'DRIVER_COMPLAINT',
          name: 'Driver Behavior / Conduct',
          defaultPriority: 'HIGH',
          slaPolicy: { resolutionMins: 60 },
        },
      ],
    ]);
    auditLogs = [];

    const usersById = new Map([
      [
        UUID_ADMIN,
        {
          id: UUID_ADMIN,
          phoneNumber: '+919800000001',
          profile: { firstName: 'Ops', lastName: 'Admin' },
        },
      ],
      [
        UUID_CUSTOMER,
        {
          id: UUID_CUSTOMER,
          phoneNumber: '+919876543210',
          profile: { firstName: 'Aditya', lastName: 'Sharma' },
        },
      ],
      [
        UUID_DRIVER_USER,
        {
          id: UUID_DRIVER_USER,
          phoneNumber: '+919123456789',
          profile: { firstName: 'Rajesh', lastName: 'Kumar' },
        },
      ],
    ]);

    const rides = [
      {
        id: UUID_RIDE,
        rideCode: 'ZR-2026-101',
        customerId: UUID_CUSTOMER,
        driverId: UUID_DRIVER,
        status: 'COMPLETED',
        driver: {
          id: UUID_DRIVER,
          userId: UUID_DRIVER_USER,
          profile: { fullLegalName: 'Rajesh Kumar' },
          user: {
            phoneNumber: '+919123456789',
            profile: { firstName: 'Rajesh', lastName: 'Kumar' },
          },
        },
      },
    ];

    const tx = {
      $executeRaw: async () => 1,
      adminActivityLog: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          auditLogs.push(data);
          return data;
        },
      },
      user: {
        findUnique: async ({ where }: { where: { id: string } }) => usersById.get(where.id) ?? null,
        findFirst: async ({ where }: { where: { phoneNumber?: string } }) => {
          for (const u of usersById.values()) {
            if (where.phoneNumber && u.phoneNumber === where.phoneNumber) return u;
          }
          return null;
        },
        findMany: async () => [],
      },
      driver: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === UUID_DRIVER ? { id: UUID_DRIVER, userId: UUID_DRIVER_USER } : null,
        findMany: async () => [],
      },
      ride: {
        findFirst: async ({
          where,
        }: {
          where: { rideCode?: string; OR?: Array<{ id?: string; rideCode?: string }> };
        }) => {
          const code = where.rideCode ?? where.OR?.[1]?.rideCode;
          const id = where.OR?.[0]?.id;
          return rides.find((r) => (id && r.id === id) || (code && r.rideCode === code)) ?? null;
        },
      },
      supportCategory: {
        findUnique: async ({ where }: { where: { id: string } }) => {
          for (const cat of categoryStore.values()) {
            if (cat.id === where.id) return cat;
          }
          return null;
        },
        findFirst: async ({ where }: { where: { OR?: Array<{ code?: string }> } }) => {
          const code = where.OR?.[0]?.code;
          return (code && categoryStore.get(code)) ?? null;
        },
        create: async ({
          data,
        }: {
          data: { code: string; name: string; defaultPriority: string };
        }) => {
          const created: MockCategory = {
            id: `cat-${categoryStore.size + 1}`,
            ...data,
            slaPolicy: null,
          };
          categoryStore.set(created.code, created);
          return created;
        },
      },
      supportTicket: {
        findUnique: async ({ where }: { where: { id?: string; ticketNumber?: string } }) => {
          if (where.id) return ticketStore.get(where.id) ?? null;
          for (const t of ticketStore.values()) {
            if (where.ticketNumber && t.ticketNumber === where.ticketNumber) return t;
          }
          return null;
        },
        findFirst: async ({
          where,
        }: {
          where: {
            id?: string;
            userId?: string;
            rideId?: string | null;
            subject?: { equals?: string };
            status?: { in?: string[] };
          };
        }) => {
          for (const t of ticketStore.values()) {
            if (where.id && t.id === where.id) return t;
            if (
              where.userId &&
              t.userId === where.userId &&
              t.rideId === (where.rideId ?? null) &&
              where.subject?.equals &&
              t.subject.toLowerCase() === where.subject.equals.toLowerCase() &&
              where.status?.in?.includes(t.status)
            ) {
              return t;
            }
          }
          return null;
        },
        create: async ({
          data,
        }: {
          data: {
            ticketNumber: string;
            userId: string;
            categoryId: string | null;
            rideId: string | null;
            subject: string;
            description: string | null;
            priority: string;
            channel: string;
            status: string;
            slaDueAt: Date | null;
          };
        }) => {
          const id = `77777777-7777-4777-8777-${String(ticketStore.size + 1).padStart(12, '0')}`;
          const now = new Date();
          const cat =
            Array.from(categoryStore.values()).find((c) => c.id === data.categoryId) ?? null;
          const user = usersById.get(data.userId)!;
          const ride = rides.find((r) => r.id === data.rideId) ?? null;
          const row: MockTicketRow = {
            ...data,
            id,
            reopenedCount: 0,
            firstResponseAt: null,
            resolvedAt: null,
            closedAt: null,
            createdAt: now,
            updatedAt: now,
            user,
            category: cat,
            assignedAgent: null,
            ride: ride
              ? {
                  id: ride.id,
                  rideCode: ride.rideCode,
                  status: ride.status,
                  driver: ride.driver,
                }
              : null,
            messages: [],
            assignments: [],
            _count: { messages: 0 },
          };
          ticketStore.set(id, row);
          return row;
        },
        update: async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<MockTicketRow>;
        }) => {
          const t = ticketStore.get(where.id);
          if (!t) throw new Error(`Ticket ${where.id} not found`);
          Object.assign(t, data, { updatedAt: new Date() });
          return t;
        },
      },
      supportTicketMessage: {
        create: async ({
          data,
        }: {
          data: {
            ticketId: string;
            authorType: string;
            authorId: string | null;
            body: string;
            isInternal: boolean;
          };
        }) => {
          const t = ticketStore.get(data.ticketId);
          if (t) {
            t.messages.push({
              id: `msg-${t.messages.length + 1}`,
              ...data,
              createdAt: new Date(),
              author: data.authorId ? (usersById.get(data.authorId) ?? null) : null,
            });
            t._count.messages = t.messages.length;
          }
          return data;
        },
      },
    };

    const dbMock = {
      client: {
        ...tx,
        $transaction: async <T>(fn: (t: typeof tx) => Promise<T>): Promise<T> => fn(tx),
      },
    } as unknown as DatabaseService;

    ticketService = new AdminTicketService(dbMock);
  });

  it('OPS-01: creates ticket from Ride Code & categoryCode, links rider user, sets SLA due date, and logs AdminActivityLog', async () => {
    const created = await ticketService.create(
      {
        subject: '[Driver Behaviour] Driver took longer route',
        description: 'Driver ignored GPS route and demanded extra toll.',
        categoryCode: 'Driver Behaviour',
        priority: 'HIGH',
        channel: 'APP',
        rideId: 'ZR-2026-101',
        raisedBy: 'rider',
        raisedByName: 'Aditya Sharma',
      },
      { actorId: UUID_ADMIN, ipAddress: '127.0.0.1', userAgent: 'test-agent' },
    );

    assert.equal(created.status, 'OPEN');
    assert.equal(created.user.id, UUID_CUSTOMER);
    assert.equal(created.category?.code, 'DRIVER_COMPLAINT');
    assert.equal(created.ride?.id, UUID_RIDE);
    assert.ok(created.slaDueAt);
    assert.equal(created.messages.length, 1);
    assert.ok(auditLogs.some((l) => l.action === 'CREATE' && l.entityType === 'support_ticket'));
  });

  it('OPS-01: rejects non-existent ride reference (404), invalid customer reference (400), and rapid duplicate submissions (409)', async () => {
    await assert.rejects(
      () =>
        ticketService.create(
          {
            subject: 'Missing ride test',
            description: 'Attempt to link unknown ride',
            priority: 'NORMAL',
            channel: 'APP',
            rideId: 'UNKNOWN-RIDE-999',
          },
          UUID_ADMIN,
        ),
      (err: unknown) => err instanceof RideNotFoundError && err.statusCode === 404,
    );

    await assert.rejects(
      () =>
        ticketService.create(
          {
            subject: 'Unknown user test',
            description: 'Attempt with unknown phone number',
            priority: 'NORMAL',
            channel: 'APP',
            userPhoneNumber: '+910000000000',
          },
          UUID_ADMIN,
        ),
      (err: unknown) => err instanceof OperationsValidationError && err.statusCode === 400,
    );

    const payload = {
      subject: '[Safety] Reckless driving complaint',
      description: 'Repeatedly crossed red signals.',
      categoryCode: 'SAFETY',
      priority: 'URGENT' as const,
      channel: 'APP' as const,
      rideId: UUID_RIDE,
      raisedBy: 'rider' as const,
      raisedByName: 'Aditya Sharma',
    };

    await ticketService.create(payload, UUID_ADMIN);

    await assert.rejects(
      () => ticketService.create(payload, UUID_ADMIN),
      (err: unknown) => err instanceof OperationsConflictError && err.statusCode === 409,
    );
  });

  it('OPS-01 & OPS-03: enforces Fastify routes & RBAC for Operations vs Finance on /tickets and shared /finance/disputes', async () => {
    const app = Fastify();
    let currentPerms: string[] = [];
    let currentRoles: string[] = ['support'];

    app.decorateRequest('auth', null);
    app.addHook('onRequest', async (req: FastifyRequest) => {
      req.auth = {
        userId: UUID_ADMIN,
        sid: 'sid-1',
        roles: currentRoles,
        permissions: currentPerms,
      };
    });
    app.decorate('rateLimit', (() => async () => undefined) as never);
    app.decorate('authorize', ((opts?: { permissions?: string[] }) => {
      return async (
        _req: unknown,
        reply: { status: (c: number) => { send: (b: unknown) => void } },
      ) => {
        const required = opts?.permissions ?? [];
        if (!required.some((p) => currentPerms.includes(p))) {
          reply.status(403).send({ error: { code: 'FORBIDDEN' } });
          return reply;
        }
      };
    }) as never);

    const sharedDispute = {
      id: UUID_DISPUTE,
      rideId: UUID_RIDE,
      type: 'FARE_DIFFERENCE',
      status: 'open',
      riderId: UUID_CUSTOMER,
      riderName: 'Aditya Sharma',
      driverId: UUID_DRIVER,
      driverName: 'Rajesh Kumar',
      amount: 75,
      requestedAmount: 75,
      reason: 'Charged extra fare',
      version: 1,
      timeline: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const financeServiceStub = {
      listDisputes: async () => ({
        data: [sharedDispute],
        meta: { page: 1, limit: 50, totalCount: 1, totalPages: 1 },
      }),
      getDispute: async () => sharedDispute,
      createDispute: async () => sharedDispute,
      assignDispute: async (_id: string, agentName: string) => ({
        ...sharedDispute,
        status: 'assigned',
        assignedTo: agentName,
      }),
      updateDisputeStatus: async (_id: string, status: string) => ({ ...sharedDispute, status }),
      resolveDispute: async () => ({ ...sharedDispute, status: 'resolved' }),
      closeDispute: async () => ({ ...sharedDispute, status: 'closed' }),
    };

    const financeController = new AdminFinanceController(financeServiceStub as never);
    const ticketController = new AdminTicketController(ticketService);
    const noopProxy = new Proxy(
      {},
      {
        get: () => async (_r: unknown, rep: { send: (b: unknown) => void }) =>
          rep.send({ data: [] }),
      },
    );

    const origResolve = container.resolve;
    (container as unknown as { resolve: (name: string) => unknown }).resolve = (name: string) => {
      if (name === 'adminFinanceController') return financeController;
      if (name === 'adminTicketController') return ticketController;
      return noopProxy;
    };

    try {
      await app.register(operationsManagementRoutes, { prefix: '/operations' });
      await app.register(adminPaymentRoutes);

      // Operations / Support user (operations:read/write + support:read/write, NO finance permissions)
      currentRoles = ['support'];
      currentPerms = ['operations:read', 'operations:write', 'support:read', 'support:write'];

      const opsTicketCreate = await app.inject({
        method: 'POST',
        url: '/operations/tickets',
        payload: {
          subject: '[Payment] Extra Toll Dispute',
          description: 'Customer reported invalid toll fee',
          categoryCode: 'Payment',
          priority: 'HIGH',
          rideId: 'ZR-2026-101',
          raisedBy: 'rider',
          raisedByName: 'Aditya Sharma',
        },
      });
      assert.equal(opsTicketCreate.statusCode, 201, opsTicketCreate.payload);

      const opsListDisputes = await app.inject({ method: 'GET', url: '/finance/disputes' });
      assert.equal(opsListDisputes.statusCode, 200, opsListDisputes.payload);
      assert.equal(opsListDisputes.json().data[0].id, UUID_DISPUTE);

      const opsAssignDispute = await app.inject({
        method: 'POST',
        url: `/finance/disputes/${UUID_DISPUTE}/assign`,
        payload: { agentName: 'Ops Specialist' },
      });
      assert.equal(opsAssignDispute.statusCode, 200);
      assert.equal(opsAssignDispute.json().data.status, 'assigned');

      const opsInvestigate = await app.inject({
        method: 'POST',
        url: `/finance/disputes/${UUID_DISPUTE}/status`,
        payload: { status: 'investigating', notes: 'Checking telemetry' },
      });
      assert.equal(opsInvestigate.statusCode, 200);
      assert.equal(opsInvestigate.json().data.status, 'investigating');

      // Separation of duties: support cannot resolve, close, or force resolved via /status
      for (const forbiddenReq of [
        {
          method: 'POST' as const,
          url: `/finance/disputes/${UUID_DISPUTE}/resolve`,
          payload: { resolutionType: 'Adjust Fare', adjustmentAmount: 75 },
        },
        {
          method: 'POST' as const,
          url: `/finance/disputes/${UUID_DISPUTE}/close`,
          payload: { notes: 'Done' },
        },
        {
          method: 'POST' as const,
          url: `/finance/disputes/${UUID_DISPUTE}/status`,
          payload: { status: 'resolved' },
        },
      ]) {
        const res = await app.inject(forbiddenReq);
        assert.equal(res.statusCode, 403, `${forbiddenReq.url} must block support role`);
      }

      // Finance user CAN resolve and close the same shared dispute
      currentRoles = ['finance'];
      currentPerms = ['finance:read', 'finance:execute'];

      const finResolve = await app.inject({
        method: 'POST',
        url: `/finance/disputes/${UUID_DISPUTE}/resolve`,
        payload: {
          resolutionType: 'Adjust Fare',
          adjustmentAmount: 75,
          resolutionNotes: 'Approved',
        },
      });
      assert.equal(finResolve.statusCode, 200);
      assert.equal(finResolve.json().data.status, 'resolved');

      // Unauthorized user gets 403 on shared disputes read
      currentRoles = [];
      currentPerms = ['drivers:read'];
      const unauthDisputes = await app.inject({ method: 'GET', url: '/finance/disputes' });
      assert.equal(unauthDisputes.statusCode, 403);
    } finally {
      (container as unknown as { resolve: typeof origResolve }).resolve = origResolve;
      await app.close();
    }
  });

  it('transitions OPEN -> WAITING_CUSTOMER on public agent reply, but preserves status on internal note', async () => {
    const created = await ticketService.create(
      {
        subject: '[Driver Behaviour] Overcharging check',
        description: 'Ggg',
        categoryCode: 'Driver Behaviour',
        priority: 'NORMAL',
        channel: 'APP',
        userId: UUID_CUSTOMER,
        rideId: 'ZR-2026-101',
        raisedBy: 'rider',
        raisedByName: 'Aditya Sharma',
      },
      { actorId: UUID_ADMIN, ipAddress: '127.0.0.1', userAgent: 'test-agent' },
    );
    assert.equal(created.status, 'OPEN');

    // Internal note keeps OPEN status
    const afterInternal = await ticketService.addMessage(
      created.id,
      { body: 'Checking trip logs internally', isInternal: true, authorType: 'AGENT' },
      UUID_ADMIN,
    );
    assert.equal(afterInternal.status, 'OPEN');

    // Public reply transitions OPEN -> WAITING_CUSTOMER
    const afterPublic = await ticketService.addMessage(
      created.id,
      { body: 'We are reviewing your trip.', isInternal: false, authorType: 'AGENT' },
      UUID_ADMIN,
    );
    assert.equal(afterPublic.status, 'WAITING_CUSTOMER');
  });
});
