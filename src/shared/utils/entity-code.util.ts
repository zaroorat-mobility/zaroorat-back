import { randomUUID } from 'node:crypto';
import type { TransactionClient } from '@core/database/TransactionManager';

export type EntityIdFormat = 'TIMESTAMP_RANDOM' | 'DATE_SEQUENCE' | 'PADDED_SEQUENCE';
export type EntityIdSeparator = '_' | '-' | '';

export interface EntityIdConfig {
  prefix: string;
  format: EntityIdFormat;
  separator: EntityIdSeparator;
  sequenceDigits: number;
}

export interface PartialEntityIdConfig {
  prefix?: string | null | undefined;
  format?: EntityIdFormat | null | undefined;
  separator?: EntityIdSeparator | null | undefined;
  sequenceDigits?: number | null | undefined;
}

export interface EntityCodeKeys {
  prefix: string;
  format: string;
  separator: string;
  digits: string;
  nextSeq: string;
}

export interface EntityCodeAllocatorSpec {
  lockName: string;
  category: string;
  sequenceDescription: string;
  keys: EntityCodeKeys;
  defaults: EntityIdConfig;
  exists: (tx: TransactionClient, candidate: string) => Promise<boolean>;
}

const VALID_PREFIX_RE = /^[A-Z0-9]{2,10}$/;

function istDateStamp(now: Date): string {
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

export function normalizeEntityIdConfig(
  raw: PartialEntityIdConfig | null | undefined,
  defaults: EntityIdConfig,
): EntityIdConfig {
  const cleanPrefix = (raw?.prefix ?? '').trim().toUpperCase();
  const prefix = VALID_PREFIX_RE.test(cleanPrefix) ? cleanPrefix : defaults.prefix;
  const format: EntityIdFormat =
    raw?.format === 'DATE_SEQUENCE' ||
    raw?.format === 'PADDED_SEQUENCE' ||
    raw?.format === 'TIMESTAMP_RANDOM'
      ? raw.format
      : defaults.format;
  const separator: EntityIdSeparator =
    raw?.separator === '-' || raw?.separator === '' || raw?.separator === '_'
      ? raw.separator
      : defaults.separator;
  const digitsNum = Number(raw?.sequenceDigits);
  const sequenceDigits =
    Number.isInteger(digitsNum) && digitsNum >= 4 && digitsNum <= 8
      ? digitsNum
      : defaults.sequenceDigits;

  return { prefix, format, separator, sequenceDigits };
}

export function generateEntityCode(
  defaults: EntityIdConfig,
  config?: PartialEntityIdConfig | null,
  sequence = 1,
  now: Date = new Date(),
): string {
  const normalized = normalizeEntityIdConfig(config, defaults);
  const { prefix, format, separator, sequenceDigits } = normalized;

  if (format === 'DATE_SEQUENCE') {
    const seqStr = String(Math.max(1, sequence)).padStart(sequenceDigits, '0');
    return [prefix, istDateStamp(now), seqStr].join(separator);
  }

  if (format === 'PADDED_SEQUENCE') {
    const seqStr = String(Math.max(1, sequence)).padStart(sequenceDigits, '0');
    return [prefix, seqStr].join(separator);
  }

  const timestampPart = now.getTime().toString(36).toUpperCase();
  const randomPart = randomUUID().substring(0, 4).toUpperCase();
  return [prefix, timestampPart, randomPart].join(separator);
}

export function formatSampleEntityId(
  defaults: EntityIdConfig,
  config?: PartialEntityIdConfig | null,
  now: Date = new Date('2026-12-01T10:00:00+05:30'),
): string {
  const normalized = normalizeEntityIdConfig(config, defaults);
  if (normalized.format === 'TIMESTAMP_RANDOM') {
    const ts = now.getTime().toString(36).toUpperCase();
    return [normalized.prefix, ts, 'A1B2'].join(normalized.separator);
  }
  return generateEntityCode(defaults, normalized, 1, now);
}

export async function allocateUniqueEntityCode(
  tx: TransactionClient,
  spec: EntityCodeAllocatorSpec,
): Promise<string> {
  // Serialize ID generation across concurrent registrations so sequence counters and
  // uniqueness checks cannot race while leaving existing persisted rows untouched.
  await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', spec.lockName);

  const { keys, defaults } = spec;
  const settings = await tx.systemSetting.findMany({
    where: {
      key: { in: [keys.prefix, keys.format, keys.separator, keys.digits, keys.nextSeq] },
    },
    select: { key: true, value: true },
  });
  const map = new Map(settings.map((s) => [s.key, s.value]));

  const config = normalizeEntityIdConfig(
    {
      prefix: map.get(keys.prefix) ?? undefined,
      format: (map.get(keys.format) as EntityIdFormat | null) ?? undefined,
      separator: (map.get(keys.separator) as EntityIdSeparator | null) ?? undefined,
      sequenceDigits: map.get(keys.digits) ? Number.parseInt(map.get(keys.digits)!, 10) : undefined,
    },
    defaults,
  );

  const usesSequence = config.format === 'DATE_SEQUENCE' || config.format === 'PADDED_SEQUENCE';
  let seq = Math.max(1, Number.parseInt(map.get(keys.nextSeq) ?? '1', 10) || 1);

  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = generateEntityCode(defaults, config, seq, new Date());
    const collision = await spec.exists(tx, candidate);
    if (!collision) {
      if (usesSequence) {
        const nextValue = String(seq + 1);
        await tx.systemSetting.upsert({
          where: { key: keys.nextSeq },
          create: {
            category: spec.category,
            key: keys.nextSeq,
            value: nextValue,
            description: spec.sequenceDescription,
          },
          update: { value: nextValue },
        });
      }
      return candidate;
    }
    if (usesSequence) {
      seq += 1;
    }
  }

  return `${config.prefix}${config.separator}${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}
