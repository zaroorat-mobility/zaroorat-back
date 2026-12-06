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

export type ApplicationIdFormat = EntityIdFormat;
export type ApplicationIdSeparator = EntityIdSeparator;
export type ApplicationIdConfig = EntityIdConfig;
export type PartialApplicationIdConfig = PartialEntityIdConfig;

export const DEFAULT_APPLICATION_ID_CONFIG: ApplicationIdConfig = Object.freeze({
  prefix: 'DRV',
  format: 'TIMESTAMP_RANDOM',
  separator: '_',
  sequenceDigits: 5,
});

const KEYS = {
  prefix: 'onboarding.application_id_prefix',
  format: 'onboarding.application_id_format',
  separator: 'onboarding.application_id_separator',
  digits: 'onboarding.application_id_sequence_digits',
  nextSeq: 'onboarding.application_id_next_sequence',
} as const;

export function normalizeApplicationIdConfig(
  raw?: PartialApplicationIdConfig | null,
): ApplicationIdConfig {
  return normalizeEntityIdConfig(raw, DEFAULT_APPLICATION_ID_CONFIG);
}

export function generateDriverCode(
  config?: PartialApplicationIdConfig | null,
  sequence = 1,
  now: Date = new Date(),
): string {
  return generateEntityCode(DEFAULT_APPLICATION_ID_CONFIG, config, sequence, now);
}

export function formatSampleApplicationId(
  config?: PartialApplicationIdConfig | null,
  now: Date = new Date('2026-12-01T10:00:00+05:30'),
): string {
  return formatSampleEntityId(DEFAULT_APPLICATION_ID_CONFIG, config, now);
}

export async function allocateUniqueDriverCode(tx: TransactionClient): Promise<string> {
  return allocateUniqueEntityCode(tx, {
    lockName: 'onboarding.application_id_allocator',
    category: 'onboarding',
    sequenceDescription: 'Monotonic counter for sequential driver application IDs',
    keys: KEYS,
    defaults: DEFAULT_APPLICATION_ID_CONFIG,
    exists: async (innerTx, candidate) => {
      const existing = await innerTx.driver.findUnique({
        where: { driverCode: candidate },
        select: { id: true },
      });
      return Boolean(existing);
    },
  });
}
