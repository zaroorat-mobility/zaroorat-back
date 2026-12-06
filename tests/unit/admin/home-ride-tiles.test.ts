import '../../integration/helpers/load-test-env.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GENERAL_SETTING_KEYS } from '../../../src/modules/admin/system-settings/platform/constants/platform-settings.constants.js';
import { updateGeneralSettingsSchema } from '../../../src/modules/admin/system-settings/platform/schemas/platform-settings.schema.js';
import {
  DEFAULT_HOME_RIDE_TILES,
  normalizeHomeRideTiles,
  parseHomeRideTilesSetting,
} from '../../../src/modules/admin/system-settings/platform/services/home-ride-tiles.helper.js';
import type { SystemSettingService } from '../../../src/modules/admin/system-settings/services/system-setting.service.js';

describe('General settings dynamic Home ride tiles', () => {
  it('validates homeRideTiles payloads cleanly and rejects duplicate keys or unsafe URLs', () => {
    const parsed = updateGeneralSettingsSchema.parse({
      homeRideTiles: [
        {
          key: 'rentals',
          label: '  Hourly Cab  ',
          iconUrl: 'https://cdn.example.invalid/pb/tile-rentals.png',
          enabled: true,
          displayOrder: 1,
        },
        {
          key: 'auto',
          label: 'TukTuk',
          iconUrl: '/api/v1/vehicle-types/images/11111111-1111-4111-8111-111111111111',
          enabled: true,
          displayOrder: 2,
        },
      ],
    });

    assert.equal(parsed.homeRideTiles?.length, 2);
    assert.equal(parsed.homeRideTiles?.[0]?.label, 'Hourly Cab');

    assert.equal(
      updateGeneralSettingsSchema.safeParse({
        homeRideTiles: [{ key: 'car', label: 'Car', iconUrl: 'javascript:alert(1)' }],
      }).success,
      false,
    );

    assert.equal(
      updateGeneralSettingsSchema.safeParse({
        homeRideTiles: [
          { key: 'auto', label: 'A', iconUrl: '' },
          { key: 'auto', label: 'B', iconUrl: '' },
        ],
      }).success,
      false,
    );

    const withCustomCategory = updateGeneralSettingsSchema.parse({
      homeRideTiles: [
        { key: 'ev_van', label: 'EV Van', iconUrl: '', enabled: true, displayOrder: 4 },
      ],
    });
    assert.equal(withCustomCategory.homeRideTiles?.[0]?.key, 'ev_van');
    const normalizedCustom = normalizeHomeRideTiles(withCustomCategory.homeRideTiles);
    assert.equal(
      normalizedCustom.some((t) => t.key === 'ev_van'),
      true,
    );
  });

  it('normalizes missing tiles, preserves order, and parses corrupted JSON safely', () => {
    const normalized = normalizeHomeRideTiles([
      { key: 'scheduled', label: 'Later', iconUrl: '', enabled: true, displayOrder: 1 },
      { key: 'auto', label: 'E-Auto', iconUrl: '', enabled: false, displayOrder: 2 },
    ]);

    assert.equal(normalized.length, 6);
    assert.equal(normalized[0]?.key, 'scheduled');
    assert.equal(normalized[0]?.label, 'Later');
    assert.equal(normalized[1]?.key, 'auto');
    assert.equal(normalized[1]?.enabled, false);
    assert.deepEqual(
      normalized.map((t) => t.displayOrder),
      [1, 2, 3, 4, 5, 6],
    );

    assert.deepEqual(parseHomeRideTilesSetting('{broken'), [...DEFAULT_HOME_RIDE_TILES]);
  });

  it('resolves homeRideTiles in PlatformConfigResolver with defaults and DB overrides', async () => {
    await import('../../../src/core/di.js');
    const { PlatformConfigResolver } =
      await import('../../../src/modules/admin/system-settings/platform/services/platform-config-resolver.service.js');

    const emptyResolver = new PlatformConfigResolver({
      getCategorySettings: async () => new Map(),
    } as unknown as SystemSettingService);

    const defaults = await emptyResolver.getGeneralConfig('rider');
    assert.equal(defaults.homeRideTiles.length, 6);
    assert.deepEqual(
      defaults.homeRideTiles.map((t) => t.key),
      ['auto', 'bike', 'car', 'outstation', 'rentals', 'scheduled'],
    );

    const customResolver = new PlatformConfigResolver({
      getCategorySettings: async () =>
        new Map([
          [
            GENERAL_SETTING_KEYS.HOME_RIDE_TILES,
            {
              value: JSON.stringify([
                {
                  key: 'rentals',
                  label: 'Hourly Packages',
                  iconUrl: 'https://cdn.example.invalid/rentals.png',
                  enabled: true,
                  displayOrder: 1,
                },
              ]),
            },
          ],
        ]),
    } as unknown as SystemSettingService);

    const custom = await customResolver.getGeneralConfig('rider');
    assert.equal(custom.homeRideTiles[0]?.key, 'rentals');
    assert.equal(custom.homeRideTiles[0]?.label, 'Hourly Packages');
    assert.equal(custom.homeRideTiles[0]?.iconUrl, 'https://cdn.example.invalid/rentals.png');
  });

  it('strips orphaned /files/_local/ URLs from homeRideTiles and branding assets when STORAGE_PROVIDER is s3', async () => {
    const prevProvider = process.env.STORAGE_PROVIDER;
    const prevBucket = process.env.STORAGE_BUCKET;
    process.env.STORAGE_PROVIDER = 's3';
    process.env.STORAGE_BUCKET = 'zaroorat-bucket-india-2026-918897410838-ap-south-1-an';
    try {
      const { resolveHomeRideTilesWithFreshUrls } =
        await import('../../../src/modules/admin/system-settings/platform/services/platform-config-resolver.service.js');
      const tiles = await resolveHomeRideTilesWithFreshUrls(
        JSON.stringify([
          {
            key: 'car',
            label: '',
            iconUrl:
              'http://127.0.0.1:3000/api/v1/files/_local/object?key=pb%2F2026%2F12%2Ftest.png',
            enabled: true,
            displayOrder: 3,
          },
        ]),
      );
      const carTile = tiles.find((t) => t.key === 'car');
      assert.equal(carTile?.iconUrl, '');
    } finally {
      if (prevProvider === undefined) delete process.env.STORAGE_PROVIDER;
      else process.env.STORAGE_PROVIDER = prevProvider;
      if (prevBucket === undefined) delete process.env.STORAGE_BUCKET;
      else process.env.STORAGE_BUCKET = prevBucket;
    }
  });
});
