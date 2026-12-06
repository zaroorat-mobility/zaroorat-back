import type { TransactionClient } from '@core/database/TransactionManager';
import {
  allocateUniqueEntityCode,
  formatSampleEntityId,
  generateEntityCode,
  normalizeEntityIdConfig,
  type EntityIdConfig,
  type EntityIdFormat,
  type EntityIdSeparator,
  type PartialEntityIdConfig,
} from '@shared/utils/entity-code.util.js';

export type CustomerIdFormat = EntityIdFormat;
export type CustomerIdSeparator = EntityIdSeparator;
export type CustomerIdConfig = EntityIdConfig;
export type PartialCustomerIdConfig = PartialEntityIdConfig;

export const DEFAULT_CUSTOMER_ID_CONFIG: CustomerIdConfig = Object.freeze({
  prefix: 'CUST',
  format: 'TIMESTAMP_RANDOM',
  separator: '-',
  sequenceDigits: 5,
});

const KEYS = {
  prefix: 'onboarding.customer_id_prefix',
  format: 'onboarding.customer_id_format',
  separator: 'onboarding.customer_id_separator',
  digits: 'onboarding.customer_id_sequence_digits',
  nextSeq: 'onboarding.customer_id_next_sequence',
} as const;

export function normalizeCustomerIdConfig(raw?: PartialCustomerIdConfig | null): CustomerIdConfig {
  return normalizeEntityIdConfig(raw, DEFAULT_CUSTOMER_ID_CONFIG);
}

export function generateCustomerCode(
  config?: PartialCustomerIdConfig | null,
  sequence = 1,
  now: Date = new Date(),
): string {
  return generateEntityCode(DEFAULT_CUSTOMER_ID_CONFIG, config, sequence, now);
}

export function formatSampleCustomerId(
  config?: PartialCustomerIdConfig | null,
  now: Date = new Date('2026-12-01T10:00:00+05:30'),
): string {
  return formatSampleEntityId(DEFAULT_CUSTOMER_ID_CONFIG, config, now);
}

export async function allocateUniqueCustomerCode(tx: TransactionClient): Promise<string> {
  return allocateUniqueEntityCode(tx, {
    lockName: 'onboarding.customer_id_allocator',
    category: 'onboarding',
    sequenceDescription: 'Monotonic counter for sequential customer IDs',
    keys: KEYS,
    defaults: DEFAULT_CUSTOMER_ID_CONFIG,
    exists: async (innerTx, candidate) => {
      const existing = await innerTx.user.findUnique({
        where: { customerCode: candidate },
        select: { id: true },
      });
      return Boolean(existing);
    },
  });
}
