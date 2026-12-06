import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  mapVehicleImages,
  pickPrimaryVehiclePhotoUrl,
  vehicleImageDtoFields,
} from '../../../src/modules/vehicles/services/vehicle-image.helper.js';
import { resolveVehicleTypeMapIconUrl } from '../../../src/modules/vehicles/controllers/vehicle-type.controller.js';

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
  });
});
