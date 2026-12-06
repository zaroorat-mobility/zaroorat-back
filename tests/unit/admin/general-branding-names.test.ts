import '../../integration/helpers/load-test-env.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GENERAL_SETTING_KEYS } from '../../../src/modules/admin/system-settings/platform/constants/platform-settings.constants.js';
import { updateGeneralSettingsSchema } from '../../../src/modules/admin/system-settings/platform/schemas/platform-settings.schema.js';
import type { SystemSettingService } from '../../../src/modules/admin/system-settings/services/system-setting.service.js';

describe('General settings independent Customer & Driver app names', () => {
  it('validates customerAppName and driverAppName independently', () => {
    const parsed = updateGeneralSettingsSchema.parse({
      customerAppName: '  Zaroorat Mobility  ',
      driverAppName: '  Zaroorat Partner  ',
      customerLogoUrl: 'https://cdn.example.invalid/customer.png',
      driverLogoUrl: '',
    });

    assert.equal(parsed.customerAppName, 'Zaroorat Mobility');
    assert.equal(parsed.driverAppName, 'Zaroorat Partner');
    assert.equal(updateGeneralSettingsSchema.safeParse({ customerAppName: '   ' }).success, false);
    assert.equal(updateGeneralSettingsSchema.safeParse({ driverAppName: '' }).success, false);
  });

  it('resolves saved and default customerAppName / driverAppName cleanly', async () => {
    await import('../../../src/core/di.js');
    const { PlatformConfigResolver } =
      await import('../../../src/modules/admin/system-settings/platform/services/platform-config-resolver.service.js');

    const emptyResolver = new PlatformConfigResolver({
      getCategorySettings: async () => new Map(),
    } as unknown as SystemSettingService);

    const defaults = await emptyResolver.getGeneralConfig();
    assert.equal(defaults.customerAppName, 'Zaroorat Mobility');
    assert.equal(defaults.driverAppName, 'Zaroorat Partner');

    const customResolver = new PlatformConfigResolver({
      getCategorySettings: async () =>
        new Map([
          [GENERAL_SETTING_KEYS.CUSTOMER_APP_NAME, { value: 'Acme Ride' }],
          [GENERAL_SETTING_KEYS.DRIVER_APP_NAME, { value: 'Acme Partner' }],
        ]),
    } as unknown as SystemSettingService);

    const custom = await customResolver.getGeneralConfig();
    assert.equal(custom.customerAppName, 'Acme Ride');
    assert.equal(custom.driverAppName, 'Acme Partner');
  });
});
