import { z } from 'zod';

export const listReviewCasesQuerySchema = z.object({
  status: z
    .enum(['OPEN', 'RESOLVED_CREDIT', 'RESOLVED_REFUND', 'RESOLVED_NO_ACTION', 'all'])
    .optional(),
  kind: z.string().trim().max(64).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const resolveReviewCaseBodySchema = z.object({
  resolution: z.enum(['CREDIT', 'REFUND', 'NO_ACTION']),
  note: z.string().trim().min(1).max(2000),
});

export const lookupPaymentsQuerySchema = z.object({
  q: z.string().trim().min(1).max(160),
});

export const listReconciliationRunsQuerySchema = z.object({
  job: z.string().trim().max(80).optional(),
  status: z.string().trim().max(40).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const listDeadLettersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const eventIdParamSchema = z.object({
  eventId: z.string().uuid(),
});
