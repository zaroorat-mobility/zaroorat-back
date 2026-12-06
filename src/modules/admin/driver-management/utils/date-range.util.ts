import { z } from 'zod';

const YYYY_MM_DD_RE = /^\d{4}-\d{2}-\d{2}$/;

export const istDateRangeFields = {
  startDate: z.string().trim().regex(YYYY_MM_DD_RE, 'startDate must be YYYY-MM-DD').optional(),
  endDate: z.string().trim().regex(YYYY_MM_DD_RE, 'endDate must be YYYY-MM-DD').optional(),
};

export interface IstDateBounds {
  gte?: Date;
  lt?: Date;
}

/**
 * Resolves inclusive YYYY-MM-DD bounds in Asia/Kolkata (+05:30) to UTC timestamps
 * suitable for Prisma DateTime filters (`gte` inclusive start, `lt` exclusive next day).
 */
export function resolveIstDateBounds(
  startDate?: string,
  endDate?: string,
): IstDateBounds | undefined {
  const bounds: IstDateBounds = {};
  if (startDate && YYYY_MM_DD_RE.test(startDate)) {
    const startMs = Date.parse(`${startDate}T00:00:00+05:30`);
    if (!Number.isNaN(startMs)) {
      bounds.gte = new Date(startMs);
    }
  }
  if (endDate && YYYY_MM_DD_RE.test(endDate)) {
    const endStartMs = Date.parse(`${endDate}T00:00:00+05:30`);
    if (!Number.isNaN(endStartMs)) {
      bounds.lt = new Date(endStartMs + 24 * 60 * 60 * 1000);
    }
  }
  if (bounds.gte && bounds.lt && bounds.gte >= bounds.lt) {
    // Normalize inverted bounds so queries never silently misbehave
    const nextDay = new Date(bounds.gte.getTime() + 24 * 60 * 60 * 1000);
    bounds.lt = nextDay;
  }
  return bounds.gte || bounds.lt ? bounds : undefined;
}
