import { z } from 'zod';

const nullableRate = (min: number, max: number) =>
  z.union([z.null(), z.number().finite().min(min).max(max)]).optional();

export const rentalIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const listRentalPackagesQuerySchema = z.object({
  cityCode: z.string().trim().max(20).optional(),
  status: z.enum(['all', 'active', 'inactive']).optional().default('all'),
  search: z.string().trim().max(100).optional(),
});

export const createRentalPackageBodySchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(2)
      .max(40)
      .regex(/^[A-Za-z0-9_-]+$/, 'code may contain letters, digits, underscores, and hyphens'),
    name: z.string().trim().min(2).max(80),
    description: z.string().trim().max(240).nullable().optional(),
    cityCode: z.string().trim().min(1).max(20).default('GLOBAL'),
    durationMinutes: z.coerce.number().int().min(15).max(1440),
    includedKm: z.coerce.number().finite().positive().max(2000),
    displayOrder: z.coerce.number().int().min(0).max(999).default(0),
    isActive: z.boolean().default(true),
  })
  .strict();

export const updateRentalPackageBodySchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(2)
      .max(40)
      .regex(/^[A-Za-z0-9_-]+$/, 'code may contain letters, digits, underscores, and hyphens')
      .optional(),
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(240).nullable().optional(),
    cityCode: z.string().trim().min(1).max(20).optional(),
    durationMinutes: z.coerce.number().int().min(15).max(1440).optional(),
    includedKm: z.coerce.number().finite().positive().max(2000).optional(),
    displayOrder: z.coerce.number().int().min(0).max(999).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const listRentalFaresQuerySchema = z.object({
  packageId: z.string().uuid().optional(),
  vehicleTypeId: z.string().uuid().optional(),
  cityCode: z.string().trim().max(20).optional(),
  status: z.enum(['all', 'active', 'inactive']).optional().default('all'),
});

export const createRentalFareBodySchema = z
  .object({
    packageId: z.string().uuid(),
    vehicleTypeId: z.string().uuid(),
    cityCode: z.string().trim().min(1).max(20).default('GLOBAL'),
    serviceZoneId: z.string().uuid().nullable().optional(),
    packageBaseFare: z.number().finite().min(0).max(100_000),
    extraKmRate: z.number().finite().min(0).max(5_000),
    extraMinuteRate: z.number().finite().min(0).max(1_000),
    freeWaitingMinutes: z.number().int().min(0).max(120).default(5),
    waitingChargePerMinute: z.number().finite().min(0).max(1_000).default(0),
    waitingEnabled: z.boolean().default(true),
    maxWaitingCharge: nullableRate(0, 50_000),
    bookingFee: z.number().finite().min(0).max(5_000).default(0),
    platformFeePct: z.number().finite().min(0).max(100).default(0),
    platformFeeFlat: nullableRate(0, 5_000),
    taxRatePct: nullableRate(0, 100),
    commissionRatePct: nullableRate(0, 100),
    isActive: z.boolean().default(true),
  })
  .strict();

export const updateRentalFareBodySchema = z
  .object({
    cityCode: z.string().trim().min(1).max(20).optional(),
    serviceZoneId: z.string().uuid().nullable().optional(),
    packageBaseFare: z.number().finite().min(0).max(100_000).optional(),
    extraKmRate: z.number().finite().min(0).max(5_000).optional(),
    extraMinuteRate: z.number().finite().min(0).max(1_000).optional(),
    freeWaitingMinutes: z.number().int().min(0).max(120).optional(),
    waitingChargePerMinute: z.number().finite().min(0).max(1_000).optional(),
    waitingEnabled: z.boolean().optional(),
    maxWaitingCharge: nullableRate(0, 50_000),
    bookingFee: z.number().finite().min(0).max(5_000).optional(),
    platformFeePct: z.number().finite().min(0).max(100).optional(),
    platformFeeFlat: nullableRate(0, 5_000),
    taxRatePct: nullableRate(0, 100),
    commissionRatePct: nullableRate(0, 100),
    isActive: z.boolean().optional(),
  })
  .strict();

export type ListRentalPackagesQuery = z.infer<typeof listRentalPackagesQuerySchema>;
export type CreateRentalPackageBody = z.infer<typeof createRentalPackageBodySchema>;
export type UpdateRentalPackageBody = z.infer<typeof updateRentalPackageBodySchema>;
export type ListRentalFaresQuery = z.infer<typeof listRentalFaresQuerySchema>;
export type CreateRentalFareBody = z.infer<typeof createRentalFareBodySchema>;
export type UpdateRentalFareBody = z.infer<typeof updateRentalFareBodySchema>;
