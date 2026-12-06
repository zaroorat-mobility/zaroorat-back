import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateUniqueCustomerCode,
  DEFAULT_CUSTOMER_ID_CONFIG,
  formatSampleCustomerId,
  generateCustomerCode,
  normalizeCustomerIdConfig,
} from '../../../src/modules/auth/utils/customer-code.util.js';
import { updateOnboardingSettingsSchema } from '../../../src/modules/admin/system-settings/platform/schemas/platform-settings.schema.js';

describe('Customer ID Generation, Validation & Atomic Allocation', () => {
  it('preserves default CUST-<BASE36_TS>-<4HEX> format when called without config', () => {
    const fixedDate = new Date('2026-12-01T10:00:00.000Z');
    const code = generateCustomerCode(undefined, 1, fixedDate);
    assert.match(code, /^CUST-[A-Z0-9]+-[A-F0-9]{4}$/);
    assert.match(formatSampleCustomerId(DEFAULT_CUSTOMER_ID_CONFIG), /^CUST-[A-Z0-9]+-A1B2$/);
  });

  it('supports custom prefixes, separators, DATE_SEQUENCE, and PADDED_SEQUENCE formats', () => {
    const fixedDate = new Date('2026-12-02T04:00:00.000Z'); // 20261202 IST
    assert.equal(
      generateCustomerCode(
        { prefix: 'usr', format: 'DATE_SEQUENCE', separator: '_', sequenceDigits: 5 },
        12,
        fixedDate,
      ),
      'USR_20261202_00012',
    );
    assert.equal(
      generateCustomerCode(
        { prefix: 'zrt', format: 'PADDED_SEQUENCE', separator: '-', sequenceDigits: 6 },
        99,
        fixedDate,
      ),
      'ZRT-000099',
    );
    assert.deepEqual(
      normalizeCustomerIdConfig({ prefix: 'bad!', sequenceDigits: 99 }),
      DEFAULT_CUSTOMER_ID_CONFIG,
    );
  });

  it('validates SuperAdmin Customer ID settings via Zod schema', () => {
    const parsed = updateOnboardingSettingsSchema.parse({
      customerIdPrefix: ' cust ',
      customerIdFormat: 'DATE_SEQUENCE',
      customerIdSeparator: '_',
      customerIdSequenceDigits: 6,
    });
    assert.equal(parsed.customerIdPrefix, 'CUST');
    assert.equal(parsed.customerIdFormat, 'DATE_SEQUENCE');
    assert.equal(parsed.customerIdSeparator, '_');
    assert.equal(parsed.customerIdSequenceDigits, 6);

    assert.throws(() => updateOnboardingSettingsSchema.parse({ customerIdPrefix: 'A' }));
    assert.throws(() => updateOnboardingSettingsSchema.parse({ customerIdPrefix: 'AB!' }));
  });

  it('allocates unique sequential customer codes atomically and skips existing collisions', async () => {
    const existingCodes = new Set(['ZRT-00001', 'ZRT-00002']);
    let persistedNextSeq: string | null = null;
    let lockNameUsed = '';

    const fakeTx = {
      $executeRawUnsafe: async (_sql: string, lockName: string) => {
        lockNameUsed = lockName;
        return 0;
      },
      systemSetting: {
        findMany: async () => [
          { key: 'onboarding.customer_id_prefix', value: 'ZRT' },
          { key: 'onboarding.customer_id_format', value: 'PADDED_SEQUENCE' },
          { key: 'onboarding.customer_id_separator', value: '-' },
          { key: 'onboarding.customer_id_sequence_digits', value: '5' },
          { key: 'onboarding.customer_id_next_sequence', value: '1' },
        ],
        upsert: async (args: { update: { value: string } }) => {
          persistedNextSeq = args.update.value;
          return args;
        },
      },
      user: {
        findUnique: async (args: { where: { customerCode: string } }) =>
          existingCodes.has(args.where.customerCode) ? { id: 'existing-user' } : null,
      },
    };

    const code = await allocateUniqueCustomerCode(fakeTx as never);
    assert.equal(lockNameUsed, 'onboarding.customer_id_allocator');
    assert.equal(code, 'ZRT-00003');
    assert.equal(persistedNextSeq, '4');
  });
});
