import { z } from 'zod';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const dateFieldSchema = z
  .string()
  .regex(ISO_DATE_RE, 'Date must be YYYY-MM-DD')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00+05:30`)), 'Invalid calendar date');

export const riderStatusSchema = z.enum(['active', 'suspended', 'blocked']);
export const riderActivitySchema = z.enum(['all', 'with_trips', 'no_trips', 'rated']);
export const deletionRequestStatusSchema = z.enum(['PENDING', 'ERASED', 'CANCELLED']);

export const listRidersQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    search: z.string().trim().max(120).optional(),
    status: z
      .union([riderStatusSchema, z.literal('all')])
      .optional()
      .default('all'),
    activity: riderActivitySchema.optional().default('all'),
    startDate: dateFieldSchema.optional(),
    endDate: dateFieldSchema.optional(),
    joinedFrom: dateFieldSchema.optional(),
    joinedTo: dateFieldSchema.optional(),
  })
  .refine(
    (q) => !q.startDate || !q.endDate || q.startDate <= q.endDate,
    'startDate must not be after endDate',
  )
  .refine(
    (q) => !q.joinedFrom || !q.joinedTo || q.joinedFrom <= q.joinedTo,
    'joinedFrom must not be after joinedTo',
  );

export const riderDetailQuerySchema = z
  .object({
    startDate: dateFieldSchema.optional(),
    endDate: dateFieldSchema.optional(),
  })
  .refine(
    (q) => !q.startDate || !q.endDate || q.startDate <= q.endDate,
    'startDate must not be after endDate',
  );

export const riderOverviewQuerySchema = riderDetailQuerySchema;

export const listDeletionRequestsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(120).optional(),
  status: z
    .union([deletionRequestStatusSchema, z.literal('all')])
    .optional()
    .default('all'),
});

export const riderIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const riderStatusNotesBodySchema = z.object({
  notes: z.string().trim().max(500).optional(),
});

export type ListRidersQuery = z.infer<typeof listRidersQuerySchema>;
export type RiderDetailQuery = z.infer<typeof riderDetailQuerySchema>;
export type RiderOverviewQuery = z.infer<typeof riderOverviewQuerySchema>;
export type ListDeletionRequestsQuery = z.infer<typeof listDeletionRequestsQuerySchema>;
export type DeletionRequestStatusDto = z.infer<typeof deletionRequestStatusSchema>;
export type RiderStatusNotesBody = z.infer<typeof riderStatusNotesBodySchema>;
export type RiderStatusDto = z.infer<typeof riderStatusSchema>;
