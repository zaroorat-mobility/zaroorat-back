import { z } from 'zod';

const nullableRate = (min: number, max: number) =>
  z.union([z.null(), z.number().finite().min(min).max(max)]).optional();

export const outstationPlanIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const listOutstationPlansQuerySchema = z.object({
  originCityCode: z.string().trim().max(20).optional(),
  vehicleTypeId: z.string().uuid().optional(),
  status: z.enum(['all', 'active', 'inactive']).optional().default('all'),
  search: z.string().trim().max(100).optional(),
});

const outstationPlanFields = {
  code: z
    .string()
    .trim()
    .min(2)
    .max(50)
    .regex(/^[A-Za-z0-9_-]+$/, 'code may contain letters, digits, underscores, and hyphens'),
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(260).nullable().optional(),
  originCityCode: z.string().trim().min(1).max(20).default('GLOBAL'),
  serviceZoneId: z.string().uuid().nullable().optional(),
  destinationCityName: z.string().trim().max(80).nullable().optional(),
  vehicleTypeId: z.string().uuid(),
  displayOrder: z.coerce.number().int().min(0).max(999).default(0),
  oneWayEnabled: z.boolean().default(true),
  roundTripEnabled: z.boolean().default(true),
  minTripDistanceKm: z.number().finite().positive().max(2000).default(30),
  minOneWayKm: z.number().finite().min(0).max(2000).default(100),
  oneWayBaseFare: z.number().finite().min(0).max(100_000).default(0),
  oneWayPerKmRate: z.number().finite().min(0).max(5_000),
  oneWayReturnFactor: z.number().finite().min(1).max(3).default(1),
  oneWayDriverAllowance: z.number().finite().min(0).max(50_000).default(0),
  minDailyKm: z.number().finite().positive().max(2000).default(250),
  roundTripPerKmRate: z.number().finite().min(0).max(5_000),
  driverAllowancePerDay: z.number().finite().min(0).max(50_000).default(300),
  nightHaltAllowance: z.number().finite().min(0).max(50_000).default(250),
  freeWaitingMinutes: z.number().int().min(0).max(180).default(15),
  waitingChargePerMinute: z.number().finite().min(0).max(1_000).default(2),
  waitingEnabled: z.boolean().default(true),
  maxWaitingCharge: nullableRate(0, 50_000),
  bookingFee: z.number().finite().min(0).max(5_000).default(0),
  platformFeePct: z.number().finite().min(0).max(100).default(0),
  platformFeeFlat: nullableRate(0, 5_000),
  taxRatePct: nullableRate(0, 100),
  commissionRatePct: nullableRate(0, 100),
  tollIncluded: z.boolean().default(false),
  statePermitNote: z.string().trim().max(240).nullable().optional(),
  isActive: z.boolean().default(true),
};

export const createOutstationPlanBodySchema = z
  .object(outstationPlanFields)
  .strict()
  .refine((body) => body.oneWayEnabled || body.roundTripEnabled, {
    message: 'Enable at least One-Way or Round-Trip on the outstation plan',
    path: ['oneWayEnabled'],
  });

export const updateOutstationPlanBodySchema = z
  .object({
    code: outstationPlanFields.code.optional(),
    name: outstationPlanFields.name.optional(),
    description: outstationPlanFields.description,
    originCityCode: z.string().trim().min(1).max(20).optional(),
    serviceZoneId: outstationPlanFields.serviceZoneId,
    destinationCityName: outstationPlanFields.destinationCityName,
    vehicleTypeId: z.string().uuid().optional(),
    displayOrder: z.coerce.number().int().min(0).max(999).optional(),
    oneWayEnabled: z.boolean().optional(),
    roundTripEnabled: z.boolean().optional(),
    minTripDistanceKm: z.number().finite().positive().max(2000).optional(),
    minOneWayKm: z.number().finite().min(0).max(2000).optional(),
    oneWayBaseFare: z.number().finite().min(0).max(100_000).optional(),
    oneWayPerKmRate: z.number().finite().min(0).max(5_000).optional(),
    oneWayReturnFactor: z.number().finite().min(1).max(3).optional(),
    oneWayDriverAllowance: z.number().finite().min(0).max(50_000).optional(),
    minDailyKm: z.number().finite().positive().max(2000).optional(),
    roundTripPerKmRate: z.number().finite().min(0).max(5_000).optional(),
    driverAllowancePerDay: z.number().finite().min(0).max(50_000).optional(),
    nightHaltAllowance: z.number().finite().min(0).max(50_000).optional(),
    freeWaitingMinutes: z.number().int().min(0).max(180).optional(),
    waitingChargePerMinute: z.number().finite().min(0).max(1_000).optional(),
    waitingEnabled: z.boolean().optional(),
    maxWaitingCharge: nullableRate(0, 50_000),
    bookingFee: z.number().finite().min(0).max(5_000).optional(),
    platformFeePct: z.number().finite().min(0).max(100).optional(),
    platformFeeFlat: nullableRate(0, 5_000),
    taxRatePct: nullableRate(0, 100),
    commissionRatePct: nullableRate(0, 100),
    tollIncluded: z.boolean().optional(),
    statePermitNote: outstationPlanFields.statePermitNote,
    isActive: z.boolean().optional(),
  })
  .strict();

export type ListOutstationPlansQuery = z.infer<typeof listOutstationPlansQuerySchema>;
export type CreateOutstationPlanBody = z.infer<typeof createOutstationPlanBodySchema>;
export type UpdateOutstationPlanBody = z.infer<typeof updateOutstationPlanBodySchema>;
