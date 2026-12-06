import { randomBytes } from 'node:crypto';

export const PROMO_CODE_PATTERN = /^[A-Z0-9_-]{3,50}$/;

/** Normalize a promo or coupon code to trimmed uppercase. */
export function normalizePromoCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/** Build a unique uppercase code from an optional name + short random suffix. */
export function generateUniqueCode(seed?: string | null, prefix = 'PROMO'): string {
  const slug = (seed ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 10);
  const base = slug.length >= 2 ? slug : prefix.toUpperCase().slice(0, 8);
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `${base}${suffix}`.slice(0, 50);
}
