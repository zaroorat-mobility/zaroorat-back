import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  mapVehicleImages,
  pickPrimaryVehiclePhotoUrl,
  vehicleImageDtoFields,
} from '../../../src/modules/vehicles/services/vehicle-image.helper.js';
import {
  resolveDedicatedVehicleMapIconUrl,
  resolveVehicleTypeMapIconUrl,
  toVehicleTypeView,
} from '../../../src/modules/vehicles/controllers/vehicle-type.controller.js';
import { VehicleAssignmentService } from '../../../src/modules/vehicles/services/vehicle-assignment.service.js';
import { toClientOfferView } from '../../../src/modules/rides/presenters/ride-client.presenter.js';

describe('vehicle-image.helper', () => {
  it('prioritizes FRONT over EXTERIOR and BACK regardless of upload order', () => {
    // Regression: vehicle-document.service inserts FRONT, EXTERIOR, BACK in one tx;
    // ordering by uploadedAt desc + take: 1 returned BACK as the primary photo.
    const images = [
      { id: 'img-back', imageType: 'BACK', imageUrl: 'file-back-id' },
      { id: 'img-ext', imageType: 'EXTERIOR', imageUrl: 'file-front-id' },
      { id: 'img-front', imageType: 'FRONT', imageUrl: 'file-front-id' },
    ];

    assert.equal(pickPrimaryVehiclePhotoUrl(images), 'file-front-id');
    assert.deepEqual(
      mapVehicleImages(images).map((i) => i.imageType),
      ['FRONT', 'EXTERIOR', 'BACK'],
    );
  });

  it('falls back to VEHICLE_PHOTOS document when vehicle_images table is empty', () => {
    const result = vehicleImageDtoFields(
      [],
      [
        { documentType: 'RC', fileId: 'rc-file-id' },
        { documentType: 'VEHICLE_PHOTOS', fileId: 'veh-doc-file-id' },
      ],
    );

    assert.equal(result.photoUrl, 'veh-doc-file-id');
    assert.equal(result.images, undefined);
  });

  it('ignores blank image URLs and omits fields when nothing was uploaded', () => {
    const result = vehicleImageDtoFields([{ id: '1', imageType: 'FRONT', imageUrl: '   ' }], []);
    assert.deepEqual(result, {});
  });

  it('resolves Fleet Service top-view icon preferring custom icon, then imageFileId, then imageUrl', () => {
    const customId = '01a24702-1a4f-7014-bde6-1b57b593bdf9';
    const imageId = '01a24702-8000-713d-b135-abc2a2cef55e';
    assert.equal(
      resolveVehicleTypeMapIconUrl({
        icon: `/api/v1/vehicle-types/images/${customId}`,
        imageFileId: imageId,
      }),
      `/api/v1/vehicle-types/images/${customId}`,
    );
    assert.equal(
      resolveVehicleTypeMapIconUrl({
        icon: 'auto',
        imageFileId: imageId,
        imageUrl: 'http://127.0.0.1:3000/api/v1/files/_local/object?x=1',
      }),
      `/api/v1/vehicle-types/images/${imageId}`,
    );
    assert.equal(
      resolveVehicleTypeMapIconUrl({
        icon: 'https://cdn.example.com/top-view.png',
        imageFileId: null,
      }),
      'https://cdn.example.com/top-view.png',
    );
    assert.equal(
      resolveVehicleTypeMapIconUrl({ icon: 'cab-mini', imageFileId: null, imageUrl: null }),
      null,
    );
    assert.equal(
      resolveDedicatedVehicleMapIconUrl(customId),
      `/api/v1/vehicle-types/images/${customId}`,
    );
    assert.equal(resolveDedicatedVehicleMapIconUrl('cab-mini'), null);
  });

  it('preserves direct S3 URLs with 36-char non-UUID hex object names without rewriting into invalid proxy UUIDs', () => {
    const s3IconUrl =
      'https://zaroorat-bucket.s3.ap-south-1.amazonaws.com/vi/2026/12/eaa3adb3e6609cdb7d7c1d677274a6d957ab.png?X-Amz-Algorithm=AWS4-HMAC-SHA256';
    const view = toVehicleTypeView({
      id: '01a1ff57-e4a2-71cf-bc1e-2ea34d3974b1',
      code: 'AUTO',
      name: 'Auto',
      category: 'auto',
      hasAc: false,
      badge: null,
      description: null,
      displayOrder: 1,
      isActive: true,
      passengerCapacity: 3,
      luggageCapacity: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      icon: s3IconUrl,
      imageFileId: '01a24702-8000-713d-b135-abc2a2cef55e',
      imageUrl: s3IconUrl,
    });
    assert.equal(view.icon, s3IconUrl);
    assert.equal(view.imageUrl, s3IconUrl);

    const uuidContained =
      'https://cdn.example.com/files/01a2659d-5ba8-738c-91bd-c2a885824d1f/icon.png';
    const uuidView = toVehicleTypeView({
      id: '01a1ff57-e4a2-71cf-bc1e-2ea34d3974b1',
      code: 'AUTO',
      name: 'Auto',
      category: 'auto',
      hasAc: false,
      badge: null,
      description: null,
      displayOrder: 1,
      isActive: true,
      passengerCapacity: 3,
      luggageCapacity: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      icon: uuidContained,
      imageFileId: null,
      imageUrl: null,
    });
    assert.equal(
      uuidView.icon,
      '/api/v1/vehicle-types/images/01a2659d-5ba8-738c-91bd-c2a885824d1f',
    );
  });

  it('findMyVehicle enriches assigned vehicleType URLs and toClientOfferView includes vehicleType metadata', async () => {
    const fileId = '01a24702-8000-713d-b135-abc2a2cef55e';
    const rawVehicleType = {
      id: 'vt-auto',
      code: 'AUTO',
      name: 'Auto',
      category: 'auto',
      imageUrl: 'http://127.0.0.1:3000/api/v1/files/_local/stale.png',
      imageFileId: fileId,
      icon: 'auto',
    };
    const service = new VehicleAssignmentService(
      {
        findByCurrentDriver: async () => ({
          id: 'veh-1',
          registrationNumber: 'KA01AB1234',
          vehicleTypeId: 'vt-auto',
          vehicleType: rawVehicleType,
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        enrichVehicleType: async (vt: typeof rawVehicleType) => ({
          ...vt,
          imageUrl: `/api/v1/vehicle-types/images/${vt.imageFileId}`,
        }),
      } as never,
      {} as never,
    );

    const mine = await service.findMyVehicle('drv-1');
    assert.equal(mine?.vehicleType?.imageUrl, `/api/v1/vehicle-types/images/${fileId}`);

    const offerView = toClientOfferView(
      {
        id: 'off-1',
        requestId: 'req-1',
        driverId: 'drv-1',
        response: 'PENDING',
        request: {
          id: 'req-1',
          customerId: 'cust-1',
          vehicleTypeId: 'vt-auto',
          vehicleType: {
            id: 'vt-auto',
            name: 'Auto',
            code: 'AUTO',
            icon: 'auto',
            imageUrl: 'https://cdn.example.com/stale?X-Amz-Signature=expired',
            imageFileId: fileId,
          },
        },
      },
      new Map(),
    );

    assert.deepEqual((offerView.request as { vehicleType: Record<string, unknown> }).vehicleType, {
      id: 'vt-auto',
      name: 'Auto',
      code: 'AUTO',
      imageFileId: fileId,
      imageUrl: `/api/v1/vehicle-types/images/${fileId}`,
      icon: null,
    });
  });
});
