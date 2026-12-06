import '../../integration/helpers/load-test-env.js';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { asValue } from 'awilix';

import { container } from '../../../src/core/di.js';
import {
  SOCKET_EVENT,
  emitPublicInvalidation,
  type SocketEnvelope,
} from '../../../src/modules/realtime/index.js';
import { AdminVehicleManagementController } from '../../../src/modules/admin/vehicle-management/vehicle-management.controller.js';
import { AdminPromotionsController } from '../../../src/modules/admin/promotions-management/promotions.controller.js';
import { VehicleTypeController } from '../../../src/modules/vehicles/controllers/vehicle-type.controller.js';
import { PromotionController } from '../../../src/modules/promotions/controllers/promotion.controller.js';
import { AppConfigController } from '../../../src/modules/app-config/controllers/app-config.controller.js';

function createMockReply() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown = null;
  const reply = {
    header(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return reply;
    },
    status(code: number) {
      statusCode = code;
      return reply;
    },
    send(payload?: unknown) {
      body = payload;
      return reply;
    },
  };
  return {
    reply,
    getHeaders: () => headers,
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

describe('Realtime catalog sync broadcasts and HTTP cache discipline', () => {
  const originalResolver = container.registrations.realtimeGateway;

  afterEach(() => {
    if (originalResolver) {
      container.register({ realtimeGateway: originalResolver });
    }
  });

  it('declares catalog and promotion invalidation socket events and broadcasts via realtimeGateway', () => {
    assert.equal(SOCKET_EVENT.CATALOG_VEHICLE_TYPES_UPDATED, 'catalog.vehicle_types.updated');
    assert.equal(SOCKET_EVENT.PROMOTIONS_UPDATED, 'promotions.updated');

    const sent: SocketEnvelope[] = [];
    container.register({
      realtimeGateway: asValue({
        emitBroadcast(envelope: SocketEnvelope) {
          sent.push(envelope);
        },
      }),
    });

    emitPublicInvalidation(SOCKET_EVENT.CATALOG_VEHICLE_TYPES_UPDATED, {
      action: 'updated',
      vehicleTypeId: '11111111-1111-4111-8111-111111111111',
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.type, 'catalog.vehicle_types.updated');
    assert.equal(sent[0]?.data.action, 'updated');
    assert.ok(sent[0]?.eventId);
  });

  it('emits catalog.vehicle_types.updated on Fleet VehicleType create, update, toggle, reorder, and delete', async () => {
    const sent: SocketEnvelope[] = [];
    container.register({
      realtimeGateway: asValue({
        emitBroadcast(envelope: SocketEnvelope) {
          sent.push(envelope);
        },
      }),
    });

    const vehicleId = '11111111-1111-4111-8111-111111111111';
    const sampleVehicle = {
      id: vehicleId,
      code: 'AUTO',
      name: 'Auto Rickshaw',
      category: 'auto',
      hasAc: false,
      badge: null,
      description: 'Auto ride',
      imageUrl: '/api/v1/vehicle-types/images/22222222-2222-4222-8222-222222222222',
      imageFileId: '22222222-2222-4222-8222-222222222222',
      icon: null,
      displayOrder: 1,
      passengerCapacity: 3,
      luggageCapacity: 1,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const controller = new AdminVehicleManagementController(
      {} as never,
      {} as never,
      {
        async createVehicleType() {
          return sampleVehicle;
        },
        async updateVehicleType() {
          return sampleVehicle;
        },
        async toggleActive() {
          return { ...sampleVehicle, isActive: false };
        },
        async reorder() {
          return undefined;
        },
        async deleteVehicleType() {
          return undefined;
        },
        async getWithAdminDetails(vt: typeof sampleVehicle) {
          return { vehicleType: vt, metadata: undefined };
        },
      } as never,
    );

    const logStub = { info() {}, warn() {} };

    await controller.createVehicleType(
      {
        body: { code: 'AUTO', name: 'Auto Rickshaw', category: 'auto' },
        log: logStub,
      } as never,
      createMockReply().reply as never,
    );
    await controller.updateVehicleType(
      {
        params: { id: vehicleId },
        body: { name: 'TukTuk' },
        log: logStub,
      } as never,
      createMockReply().reply as never,
    );
    await controller.toggleVehicleType(
      {
        params: { id: vehicleId },
        log: logStub,
      } as never,
      createMockReply().reply as never,
    );
    await controller.reorderVehicleTypes(
      {
        body: { orderings: [{ id: vehicleId, displayOrder: 2 }] },
        log: logStub,
      } as never,
      createMockReply().reply as never,
    );
    await controller.deleteVehicleType(
      {
        params: { id: vehicleId },
        log: logStub,
      } as never,
      createMockReply().reply as never,
    );

    assert.equal(sent.length, 5);
    assert.deepEqual(
      sent.map((e) => [e.type, e.data.action]),
      [
        ['catalog.vehicle_types.updated', 'created'],
        ['catalog.vehicle_types.updated', 'updated'],
        ['catalog.vehicle_types.updated', 'toggled'],
        ['catalog.vehicle_types.updated', 'reordered'],
        ['catalog.vehicle_types.updated', 'deleted'],
      ],
    );
  });

  it('emits promotions.updated on promotion and banner admin mutations', async () => {
    const sent: SocketEnvelope[] = [];
    container.register({
      realtimeGateway: asValue({
        emitBroadcast(envelope: SocketEnvelope) {
          sent.push(envelope);
        },
      }),
    });

    const bannerId = '33333333-3333-4333-8333-333333333333';
    const controller = new AdminPromotionsController(
      {
        async activate(id: string) {
          return { id };
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        async update(id: string) {
          return { id };
        },
        async remove() {
          return undefined;
        },
      } as never,
      {} as never,
      {} as never,
    );

    await controller.activatePromotion(
      { params: { id: bannerId }, auth: { userId: 'admin-1' }, headers: {} } as never,
      createMockReply().reply as never,
    );
    await controller.updateBanner(
      {
        params: { id: bannerId },
        body: { title: 'Weekend' },
        auth: { userId: 'admin-1' },
        headers: {},
      } as never,
      createMockReply().reply as never,
    );
    await controller.removeBanner(
      { params: { id: bannerId }, auth: { userId: 'admin-1' }, headers: {} } as never,
      createMockReply().reply as never,
    );

    assert.deepEqual(
      sent.map((e) => [e.type, e.data.scope, e.data.action]),
      [
        ['promotions.updated', 'promotion', 'activated'],
        ['promotions.updated', 'banner', 'updated'],
        ['promotions.updated', 'banner', 'removed'],
      ],
    );
  });

  it('sets non-stale Cache-Control headers on public catalog, promotions, and app-config endpoints', async () => {
    const vehicleMock = createMockReply();
    const vehicleController = new VehicleTypeController(
      {
        async listActive() {
          return [];
        },
      } as never,
      {} as never,
      {} as never,
    );
    await vehicleController.list({ query: {} } as never, vehicleMock.reply as never);
    assert.equal(vehicleMock.getHeaders()['cache-control'], 'no-store, no-cache, must-revalidate');

    const promoMock = createMockReply();
    const promoController = new PromotionController({
      async listHomeBanners() {
        return [];
      },
    } as never);
    await promoController.getHomeBanners({ query: {} } as never, promoMock.reply as never);
    assert.equal(promoMock.getHeaders()['cache-control'], 'no-store, no-cache, must-revalidate');

    const appConfigMock = createMockReply();
    const appConfigController = new AppConfigController({
      async getVersion() {
        return 7;
      },
      async getPublicBundle() {
        return { version: 7 };
      },
    } as never);
    await appConfigController.getConfig(
      { query: { app: 'rider', locale: 'en' }, headers: {} } as never,
      appConfigMock.reply as never,
    );
    assert.equal(appConfigMock.getHeaders()['cache-control'], 'no-cache, must-revalidate');
    assert.equal(appConfigMock.getHeaders().etag, 'W/"app-config-v7"');
  });
});
