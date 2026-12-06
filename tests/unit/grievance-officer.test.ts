import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import '../../src/core/di.js';
import { CustomerSupportService } from '../../src/modules/support/index.js';

type SupportCtor = ConstructorParameters<typeof CustomerSupportService>;
type DbArg = SupportCtor[0];
type ResolverArg = NonNullable<SupportCtor[1]>;

describe('CustomerSupportService.getGrievanceOfficer', () => {
  it('returns live email and phone from PlatformConfigResolver without hardcoded fallbacks', async () => {
    const mockDb = {} as DbArg;
    const configuredResolver = {
      getGeneralConfig: async () => ({
        supportEmail: '  help@zaroorat.com  ',
        supportPhone: '  +91 99060 12345  ',
      }),
    } as unknown as ResolverArg;

    const svcWithValues = new CustomerSupportService(mockDb, configuredResolver);
    const configured = await svcWithValues.getGrievanceOfficer();
    assert.equal(configured.name, 'Zaigam Muzaffar');
    assert.equal(configured.designation, 'Grievance Officer, Zaroorat Cabs Private Limited');
    assert.equal(configured.email, 'help@zaroorat.com');
    assert.equal(configured.phone, '+91 99060 12345');
    assert.equal(configured.address, 'Rajbagh, Srinagar, Jammu & Kashmir, 190008');
    assert.equal(configured.acknowledgementHours, 48);

    const emptyResolver = {
      getGeneralConfig: async () => ({
        supportEmail: '',
        supportPhone: '',
      }),
    } as unknown as ResolverArg;
    const svcWithoutValues = new CustomerSupportService(mockDb, emptyResolver);
    const unset = await svcWithoutValues.getGrievanceOfficer();
    assert.equal(unset.email, '');
    assert.equal(unset.phone, '');
  });
});
