import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import '../../../src/core/di.js';
import { VehicleTypeRepository } from '../../../src/modules/vehicles/repositories/vehicle-type.repository.js';
import { VehicleTypeService } from '../../../src/modules/vehicles/services/vehicle-type.service.js';
import { VehicleTypeAlreadyExistsError } from '../../../src/modules/vehicles/errors/vehicle.errors.js';
import { toVehicleTypeView } from '../../../src/modules/vehicles/controllers/vehicle-type.controller.js';
import { AdminVehicleManagementController } from '../../../src/modules/admin/vehicle-management/vehicle-management.controller.js';
import {
  createVehicleTypeBodySchema,
  updateVehicleTypeBodySchema,
} from '../../../src/modules/admin/vehicle-management/vehicle.schemas.js';
import { adminVehicleRoutes } from '../../../src/modules/admin/vehicle-management/vehicle-management.routes.js';

const UUID_1 = '00000000-0000-4000-8000-000000000101';
const UUID_2 = '00000000-0000-4000-8000-000000000102';
const UUID_3 = '00000000-0000-4000-8000-000000000103';

interface FakeVehicleTypeRow {
  id: string;
  code: string;
  name: string;
  category: string;
  hasAc: boolean;
  badge: string | null;
  description: string | null;
  imageUrl: string | null;
  imageFileId: string | null;
  icon: string | null;
  passengerCapacity: number | null;
  luggageCapacity: number | null;
  displayOrder: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function makeFakeReply() {
  let statusCode = 200;
  let payload: unknown = undefined;
  const reply = {
    status(code: number) {
      statusCode = code;
      return reply;
    },
    send(body: unknown) {
      payload = body;
      return reply;
    },
  };
  return {
    reply: reply as never,
    get statusCode() {
      return statusCode;
    },
    get payload() {
      return payload as Record<string, unknown>;
    },
  };
}

function makeFakeReq(parts: { body?: unknown; params?: unknown; query?: unknown } = {}) {
  return {
    body: parts.body ?? {},
    params: parts.params ?? {},
    query: parts.query ?? {},
    log: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  } as never;
}

function createFakeStore(initialRows: FakeVehicleTypeRow[] = []) {
  const rows = initialRows.map((r) => ({ ...r }));
  const pricingRules: Array<Record<string, unknown>> = [];
  const cancellationPolicies: Array<Record<string, unknown>> = [];
  const zoneLinks: Array<Record<string, unknown>> = [];
  const vehicleGroups: Array<Record<string, unknown>> = [];
  const counts = {
    vehicle: new Map<string, number>(),
    ride: new Map<string, number>(),
    rideRequest: new Map<string, number>(),
  };
  const mutations = {
    deletedZoneLinksFor: [] as string[],
    deletedPricingRulesFor: [] as string[],
    deactivatedPricingRulesFor: [] as string[],
    hardDeletedTypes: [] as string[],
    softRetiredTypes: [] as string[],
  };

  const client = {
    vehicleType: {
      findMany: async ({ where }: { where?: { isActive?: boolean } } = {}) => {
        const filtered =
          where?.isActive === undefined
            ? rows.filter((r) => r.displayOrder >= 0)
            : rows.filter((r) => r.isActive === where.isActive && r.displayOrder >= 0);
        return [...filtered].sort((a, b) => a.displayOrder - b.displayOrder);
      },
      findUnique: async ({ where }: { where: { id?: string; code?: string } }) => {
        if (where.id) return rows.find((r) => r.id === where.id) ?? null;
        if (where.code) return rows.find((r) => r.code === where.code) ?? null;
        return null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date('2026-12-02T10:00:00.000Z');
        const created: FakeVehicleTypeRow = {
          id: UUID_3,
          code: String(data.code),
          name: String(data.name),
          category: String(data.category ?? 'car'),
          hasAc: Boolean(data.hasAc ?? false),
          badge: (data.badge as string | null | undefined) ?? null,
          description: (data.description as string | null | undefined) ?? null,
          imageUrl: (data.imageUrl as string | null | undefined) ?? null,
          imageFileId: (data.imageFileId as string | null | undefined) ?? null,
          icon: (data.icon as string | null | undefined) ?? null,
          passengerCapacity: (data.passengerCapacity as number | null | undefined) ?? null,
          luggageCapacity: (data.luggageCapacity as number | null | undefined) ?? null,
          displayOrder: Number(data.displayOrder ?? 10),
          isActive: data.isActive !== undefined ? Boolean(data.isActive) : true,
          createdAt: now,
          updatedAt: now,
        };
        rows.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = rows.find((r) => r.id === where.id);
        if (!row) throw new Error(`Missing vehicleType ${where.id}`);
        Object.assign(row, data, { updatedAt: new Date('2026-12-02T12:00:00.000Z') });
        if (data.displayOrder === -1 && data.isActive === false) {
          mutations.softRetiredTypes.push(where.id);
        }
        return { ...row };
      },
      delete: async ({ where }: { where: { id: string } }) => {
        const idx = rows.findIndex((r) => r.id === where.id);
        if (idx >= 0) rows.splice(idx, 1);
        mutations.hardDeletedTypes.push(where.id);
        return { id: where.id };
      },
      count: async () => 0,
    },
    pricingRule: {
      findMany: async ({ where }: { where?: { vehicleTypeId?: { in?: string[] } } } = {}) => {
        const ids = where?.vehicleTypeId?.in ?? [];
        return pricingRules.filter((r) => ids.includes(String(r.vehicleTypeId)));
      },
      deleteMany: async ({ where }: { where: { vehicleTypeId: string } }) => {
        mutations.deletedPricingRulesFor.push(where.vehicleTypeId);
        return { count: 1 };
      },
      updateMany: async ({ where }: { where: { vehicleTypeId: string } }) => {
        mutations.deactivatedPricingRulesFor.push(where.vehicleTypeId);
        return { count: 1 };
      },
    },
    cancellationPolicy: {
      findMany: async ({ where }: { where?: { vehicleTypeId?: { in?: string[] } } } = {}) => {
        const ids = where?.vehicleTypeId?.in ?? [];
        return cancellationPolicies.filter((r) => ids.includes(String(r.vehicleTypeId)));
      },
      updateMany: async () => ({ count: 0 }),
    },
    serviceZoneVehicleType: {
      findMany: async ({ where }: { where?: { vehicleTypeId?: { in?: string[] } } } = {}) => {
        const ids = where?.vehicleTypeId?.in ?? [];
        return zoneLinks.filter((r) => ids.includes(String(r.vehicleTypeId)));
      },
      deleteMany: async ({ where }: { where: { vehicleTypeId: string } }) => {
        mutations.deletedZoneLinksFor.push(where.vehicleTypeId);
        return { count: 1 };
      },
    },
    surgeWindow: { updateMany: async () => ({ count: 0 }) },
    promotion: { updateMany: async () => ({ count: 0 }) },
    vehicle: {
      count: async ({ where }: { where: { vehicleTypeId: string } }) =>
        counts.vehicle.get(where.vehicleTypeId) ?? 0,
      groupBy: async ({ where }: { where?: { vehicleTypeId?: { in?: string[] } } } = {}) => {
        const ids = where?.vehicleTypeId?.in ?? [];
        return vehicleGroups.filter((g) => ids.includes(String(g.vehicleTypeId)));
      },
    },
    ride: {
      count: async ({ where }: { where: { vehicleTypeId: string } }) =>
        counts.ride.get(where.vehicleTypeId) ?? 0,
    },
    rideRequest: {
      count: async ({ where }: { where: { vehicleTypeId: string } }) =>
        counts.rideRequest.get(where.vehicleTypeId) ?? 0,
    },
  };

  return {
    db: { client },
    rows,
    pricingRules,
    cancellationPolicies,
    zoneLinks,
    vehicleGroups,
    counts,
    mutations,
  };
}

describe('VEH-01 Backend: Fleet Services Admin Controller, Service, Schemas & RBAC', () => {
  it('returns active & inactive vehicle types with luggageCapacity, description, pricingSummary, cancellationPolicies, serviceZones, and vehicleStats (including null pricing)', async () => {
    const store = createFakeStore([
      {
        id: UUID_1,
        code: 'CAB_MINI_AC',
        name: 'Cab Mini AC',
        category: 'car',
        hasAc: true,
        badge: 'AC',
        description: 'Compact AC hatchback for daily city rides.',
        imageUrl: null,
        imageFileId: null,
        icon: 'car',
        passengerCapacity: 4,
        luggageCapacity: 2,
        displayOrder: 1,
        isActive: true,
        createdAt: new Date('2026-10-01T08:00:00.000Z'),
        updatedAt: new Date('2026-12-01T09:00:00.000Z'),
      },
      {
        id: UUID_2,
        code: 'EV_SHUTTLE',
        name: 'Electric Shuttle',
        category: 'ev_van',
        hasAc: true,
        badge: 'EV',
        description: 'Zero-emission custom van category.',
        imageUrl: null,
        imageFileId: null,
        icon: 'van',
        passengerCapacity: 8,
        luggageCapacity: 6,
        displayOrder: 2,
        isActive: false,
        createdAt: new Date('2026-10-02T08:00:00.000Z'),
        updatedAt: new Date('2026-12-01T10:00:00.000Z'),
      },
    ]);

    store.pricingRules.push({
      vehicleTypeId: UUID_1,
      cityCode: 'GLOBAL',
      serviceZoneId: null,
      currency: 'INR',
      baseFare: 50,
      minimumFare: 70,
      perKmRate: 14,
      perMinuteRate: 1.5,
      freeWaitingMin: 3,
      waitingPerMin: 2,
      bookingFee: 5,
      platformFeePct: 2,
      platformFeeFlat: 3,
      commissionRatePct: 18,
      taxRatePct: 5,
    });

    store.cancellationPolicies.push({
      id: 'cp-1',
      vehicleTypeId: UUID_1,
      ruleName: 'City Standard Cancel',
      cityCode: 'SXR',
      cancelledBy: 'RIDER',
      freeCancelWindowSec: 180,
      feeType: 'FLAT',
      feeAmount: 30,
      maxFee: 50,
      driverCompensationType: 'FLAT',
      driverCompensationAmount: 20,
      driverPenaltyAmount: null,
    });

    store.zoneLinks.push({
      vehicleTypeId: UUID_1,
      serviceZone: {
        id: 'zone-1',
        code: 'SXR_CORE',
        name: 'Srinagar Core',
        zoneType: 'CITY',
        isActive: true,
        city: { code: 'SXR', name: 'Srinagar' },
      },
    });

    store.vehicleGroups.push(
      {
        vehicleTypeId: UUID_1,
        verificationStatus: 'VERIFIED',
        isActive: true,
        _count: { _all: 12 },
      },
      {
        vehicleTypeId: UUID_1,
        verificationStatus: 'PENDING',
        isActive: false,
        _count: { _all: 3 },
      },
    );

    const repo = new VehicleTypeRepository(store.db as never);
    const service = new VehicleTypeService(repo, undefined);
    const controller = new AdminVehicleManagementController(null as never, null as never, service);

    const fakeReply = makeFakeReply();
    await controller.listVehicleTypes(makeFakeReq(), fakeReply.reply);

    const data = fakeReply.payload.data as Array<Record<string, unknown>>;
    assert.equal(data.length, 2);

    const mini = data[0]!;
    assert.equal(mini.code, 'CAB_MINI_AC');
    assert.equal(mini.description, 'Compact AC hatchback for daily city rides.');
    assert.equal(mini.luggageCapacity, 2);
    assert.equal(mini.baseFare, 50);
    assert.equal(mini.perKmRate, 14);
    assert.equal(mini.perMinuteRate, 1.5);
    assert.equal(mini.minimumFare, 70);
    assert.equal(mini.waitingPerMin, 2);
    assert.equal(mini.commissionRatePct, 18);
    assert.equal(mini.taxRatePct, 5);
    assert.deepEqual(mini.vehicleStats, { total: 15, active: 12, verified: 12, pending: 3 });
    assert.equal((mini.serviceZones as unknown[]).length, 1);
    assert.equal((mini.cancellationPolicies as unknown[]).length, 1);
    assert.ok(mini.createdAt);
    assert.ok(mini.updatedAt);

    const shuttle = data[1]!;
    assert.equal(shuttle.code, 'EV_SHUTTLE');
    assert.equal(shuttle.category, 'ev_van');
    assert.equal(shuttle.isActive, false);
    assert.equal(shuttle.luggageCapacity, 6);
    assert.equal(shuttle.pricingSummary, null);
    assert.equal(shuttle.baseFare, null);
  });

  it('validates custom categories and luggage capacity in schemas and preserves them during create, update, and toggle without auto-reactivating inactive services', async () => {
    const parsedCreate = createVehicleTypeBodySchema.parse({
      code: '  ev_van_ac  ',
      name: '  Electric Van  ',
      category: ' EV_VAN ',
      hasAc: true,
      badge: 'EV',
      description: 'Dedicated electric shuttle van.',
      passengerCapacity: 10,
      luggageCapacity: 8,
    });
    assert.equal(parsedCreate.code, 'ev_van_ac');
    assert.equal(parsedCreate.category, 'ev_van');
    assert.equal(parsedCreate.luggageCapacity, 8);

    assert.throws(() => updateVehicleTypeBodySchema.parse({ luggageCapacity: -1 }));
    assert.throws(() =>
      createVehicleTypeBodySchema.parse({ code: 'X', name: 'X', passengerCapacity: 0 }),
    );

    const store = createFakeStore([
      {
        id: UUID_1,
        code: 'INACTIVE_CAB',
        name: 'Inactive Cab',
        category: 'car',
        hasAc: false,
        badge: 'NON AC',
        description: null,
        imageUrl: null,
        imageFileId: null,
        icon: null,
        passengerCapacity: 4,
        luggageCapacity: 1,
        displayOrder: 5,
        isActive: false,
        createdAt: new Date('2026-10-01T00:00:00.000Z'),
        updatedAt: new Date('2026-10-01T00:00:00.000Z'),
      },
      {
        id: UUID_2,
        code: 'RETIRED_BIKE',
        name: 'Retired Bike',
        category: 'bike',
        hasAc: false,
        badge: null,
        description: 'Old retired bike',
        imageUrl: null,
        imageFileId: null,
        icon: null,
        passengerCapacity: 1,
        luggageCapacity: 0,
        displayOrder: -1,
        isActive: false,
        createdAt: new Date('2026-10-01T00:00:00.000Z'),
        updatedAt: new Date('2026-10-01T00:00:00.000Z'),
      },
    ]);

    const repo = new VehicleTypeRepository(store.db as never);
    const service = new VehicleTypeService(repo, undefined);
    const controller = new AdminVehicleManagementController(null as never, null as never, service);

    // Inactive service with displayOrder >= 0 must NOT be auto-reactivated on create with duplicate code
    await assert.rejects(
      () =>
        service.createVehicleType({
          code: 'INACTIVE_CAB',
          name: 'Duplicate',
          category: 'car',
          hasAc: true,
        }),
      (err: unknown) => err instanceof VehicleTypeAlreadyExistsError,
    );
    assert.equal(store.rows[0]!.isActive, false);

    // Soft-retired service (displayOrder < 0) IS restored cleanly
    const restoreReply = makeFakeReply();
    await controller.createVehicleType(
      makeFakeReq({
        body: {
          code: 'RETIRED_BIKE',
          name: 'Restored Scooter',
          category: 'scooter_custom',
          hasAc: false,
          description: 'Restored 2-wheeler service',
          passengerCapacity: 1,
          luggageCapacity: 1,
        },
      }),
      restoreReply.reply,
    );
    assert.equal(restoreReply.statusCode, 201);
    const restored = restoreReply.payload.data as Record<string, unknown>;
    assert.equal(restored.name, 'Restored Scooter');
    assert.equal(restored.category, 'scooter_custom');
    assert.equal(restored.luggageCapacity, 1);

    // Update preserves custom category and updates description & luggage
    const updateReply = makeFakeReply();
    await controller.updateVehicleType(
      makeFakeReq({
        params: { id: UUID_2 },
        body: {
          description: 'Updated luggage & description',
          luggageCapacity: 2,
          category: 'courier_ev',
        },
      }),
      updateReply.reply,
    );
    const updated = updateReply.payload.data as Record<string, unknown>;
    assert.equal(updated.category, 'courier_ev');
    assert.equal(updated.luggageCapacity, 2);
    assert.equal(updated.description, 'Updated luggage & description');

    // Toggle flips active status accurately
    const toggleReply = makeFakeReply();
    await controller.toggleVehicleType(makeFakeReq({ params: { id: UUID_1 } }), toggleReply.reply);
    const toggled = toggleReply.payload.data as Record<string, unknown>;
    assert.equal(toggled.isActive, true);
  });

  it('hard-deletes unused services and soft-retires services referenced by vehicles or rides', async () => {
    const store = createFakeStore([
      {
        id: UUID_1,
        code: 'UNUSED_VAN',
        name: 'Unused Van',
        category: 'van',
        hasAc: true,
        badge: null,
        description: null,
        imageUrl: null,
        imageFileId: null,
        icon: null,
        passengerCapacity: 6,
        luggageCapacity: 4,
        displayOrder: 3,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: UUID_2,
        code: 'CAB_MINI_AC',
        name: 'Cab Mini AC',
        category: 'car',
        hasAc: true,
        badge: 'AC',
        description: null,
        imageUrl: null,
        imageFileId: null,
        icon: null,
        passengerCapacity: 4,
        luggageCapacity: 2,
        displayOrder: 1,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    store.counts.vehicle.set(UUID_2, 4);

    const repo = new VehicleTypeRepository(store.db as never);
    const service = new VehicleTypeService(repo, undefined);
    const controller = new AdminVehicleManagementController(null as never, null as never, service);

    const delUnused = makeFakeReply();
    await controller.deleteVehicleType(makeFakeReq({ params: { id: UUID_1 } }), delUnused.reply);
    assert.equal(delUnused.statusCode, 200);
    assert.deepEqual(store.mutations.hardDeletedTypes, [UUID_1]);
    assert.deepEqual(store.mutations.deletedPricingRulesFor, [UUID_1]);

    const delInUse = makeFakeReply();
    await controller.deleteVehicleType(makeFakeReq({ params: { id: UUID_2 } }), delInUse.reply);
    assert.equal(delInUse.statusCode, 200);
    assert.deepEqual(store.mutations.softRetiredTypes, [UUID_2]);
    assert.deepEqual(store.mutations.deactivatedPricingRulesFor, [UUID_2]);
    assert.equal(store.rows.find((r) => r.id === UUID_2)?.isActive, false);
    assert.equal(store.rows.find((r) => r.id === UUID_2)?.displayOrder, -1);
  });

  it('wires RBAC permissions vehicles:read on GET and vehicles:write on mutations in adminVehicleRoutes', async () => {
    const recordedPermissions: Array<{ method: string; url: string; permissions: string[] }> = [];
    const app = Fastify();
    app.decorate('authenticate', async () => undefined);
    app.decorate('authorize', ((opts?: {
      roles?: string[];
      permissions?: string[];
      requireOperableDriver?: boolean;
      requireUntamperedDevice?: boolean;
    }) => {
      const handler = async () => undefined;
      (handler as unknown as { __permissions?: string[] }).__permissions = opts?.permissions ?? [];
      return handler;
    }) as never);

    app.addHook('onRoute', (routeOptions) => {
      const pre = Array.isArray(routeOptions.preHandler)
        ? routeOptions.preHandler
        : routeOptions.preHandler
          ? [routeOptions.preHandler]
          : [];
      const perms = pre.flatMap(
        (fn) => (fn as unknown as { __permissions?: string[] }).__permissions ?? [],
      );
      const methods = Array.isArray(routeOptions.method)
        ? routeOptions.method
        : [routeOptions.method];
      for (const method of methods) {
        recordedPermissions.push({
          method,
          url: routeOptions.url,
          permissions: perms,
        });
      }
    });

    await app.register(adminVehicleRoutes);
    await app.ready();

    const byKey = new Map(recordedPermissions.map((r) => [`${r.method} ${r.url}`, r.permissions]));
    assert.deepEqual(byKey.get('GET /vehicle-types'), ['vehicles:read']);
    assert.deepEqual(byKey.get('POST /vehicle-types'), ['vehicles:write']);
    assert.deepEqual(byKey.get('PUT /vehicle-types/:id'), ['vehicles:write']);
    assert.deepEqual(byKey.get('PATCH /vehicle-types/:id/toggle'), ['vehicles:write']);
    assert.deepEqual(byKey.get('PUT /vehicle-types/reorder'), ['vehicles:write']);
    assert.deepEqual(byKey.get('DELETE /vehicle-types/:id'), ['vehicles:write']);

    await app.close();
  });

  it('signs S3 vehicle images and skips orphaned local-storage file records when running on S3', async () => {
    const fileIdS3 = '33333333-3333-4333-8333-333333333333';
    const fileIdLocal = '44444444-4444-4444-8444-444444444444';
    const files = new Map<
      string,
      {
        id: string;
        purpose: string;
        storageKey: string;
        storageProvider: string;
        contentType: string;
      }
    >([
      [
        fileIdS3,
        {
          id: fileIdS3,
          purpose: 'VEHICLE_IMAGE',
          storageKey: 'vi/2026/12/05/bike.png',
          storageProvider: 's3',
          contentType: 'image/png',
        },
      ],
      [
        fileIdLocal,
        {
          id: fileIdLocal,
          purpose: 'VEHICLE_IMAGE',
          storageKey: 'vi/2026/12/05/auto.png',
          storageProvider: 'local',
          contentType: 'image/png',
        },
      ],
    ]);

    const store = createFakeStore([
      {
        id: UUID_1,
        code: 'BIKE',
        name: 'Bike',
        category: 'bike',
        hasAc: false,
        badge: null,
        description: null,
        imageUrl: `/api/v1/vehicle-types/images/${fileIdS3}`,
        imageFileId: fileIdS3,
        icon: 'bike',
        passengerCapacity: 1,
        luggageCapacity: 0,
        displayOrder: 1,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: UUID_2,
        code: 'AUTO',
        name: 'Auto',
        category: 'auto',
        hasAc: false,
        badge: null,
        description: null,
        imageUrl: `http://127.0.0.1:3000/api/v1/files/_local/object?key=vi/2026/12/05/auto.png`,
        imageFileId: fileIdLocal,
        icon: 'auto',
        passengerCapacity: 3,
        luggageCapacity: 1,
        displayOrder: 2,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    (store.db.client as unknown as Record<string, unknown>).file = {
      findFirst: async ({ where }: { where: { id: string; purpose?: string } }) => {
        const rec = files.get(where.id);
        if (!rec || (where.purpose && rec.purpose !== where.purpose)) return null;
        return { id: rec.id };
      },
      findUnique: async ({ where }: { where: { id: string } }) => files.get(where.id) ?? null,
    };
    const origCount = store.db.client.vehicleType.count;
    store.db.client.vehicleType.count = async (args?: {
      where?: { OR?: Array<Record<string, unknown>> };
    }) => {
      const orList = args?.where?.OR ?? [];
      for (const clause of orList) {
        if (typeof clause.imageFileId === 'string') {
          if (store.rows.some((r) => r.imageFileId === clause.imageFileId)) return 1;
        }
      }
      return origCount();
    };

    const s3Stub = {
      name: 's3',
      signDownload: async ({ key }: { key: string }) => ({
        url: `https://zaroorat-bucket-india-2026-918897410838-ap-south-1-an.s3.ap-south-1.amazonaws.com/${key}?X-Amz-Signature=fresh`,
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    };

    const repo = new VehicleTypeRepository(store.db as never);
    const service = new VehicleTypeService(repo, s3Stub as never);
    const list = await service.listAll(true);

    const bike = list.find((v) => v.code === 'BIKE');
    const auto = list.find((v) => v.code === 'AUTO');
    assert.ok(bike?.imageUrl?.includes('X-Amz-Signature=fresh'));
    assert.equal(
      auto?.imageUrl,
      null,
      'Orphaned local-storage file must not emit dead /files/_local or invalid S3 URLs',
    );
    assert.equal(
      auto?.imageFileId,
      null,
      'Orphaned imageFileId must be cleared from view so controller does not synthesize 404 proxy URL',
    );
    assert.equal(toVehicleTypeView(auto!).imageUrl, null);
  });
});
