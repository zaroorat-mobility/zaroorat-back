import { z } from 'zod';
import {
  isValidHomeRideTileIconUrl,
  isValidHomeRideTileKey,
} from '../services/home-ride-tiles.helper.js';

export const homeRideTileSchema = z.object({
  key: z.string().trim().toLowerCase().refine(isValidHomeRideTileKey, 'Invalid home ride tile key'),
  label: z.string().trim().max(40).default(''),
  iconUrl: z
    .string()
    .trim()
    .max(1000)
    .refine(isValidHomeRideTileIconUrl, 'Invalid tile icon URL')
    .default(''),
  enabled: z.boolean().default(true),
  displayOrder: z.number().int().min(1).max(20).optional(),
});

export const updateGeneralSettingsSchema = z.object({
  platformName: z.string().min(1).max(120).optional(),
  customerAppName: z.string().trim().min(1).max(120).optional(),
  driverAppName: z.string().trim().min(1).max(120).optional(),
  logoUrl: z.string().url().or(z.literal('')).optional(),
  customerLogoUrl: z.string().url().or(z.literal('')).optional(),
  driverLogoUrl: z.string().url().or(z.literal('')).optional(),
  homeRideTiles: z
    .array(homeRideTileSchema)
    .max(20)
    .refine((items) => new Set(items.map((t) => t.key)).size === items.length, {
      message: 'Each home ride tile key may appear only once',
    })
    .optional(),
  supportPhone: z.string().max(20).optional(),
  supportEmail: z.string().email().or(z.literal('')).optional(),
  defaultLanguage: z.string().min(2).max(10).optional(),
  timezone: z.string().min(1).max(64).optional(),
  currency: z.string().length(3).optional(),
});

export const updateRideSettingsSchema = z.object({
  requestExpiryMinutes: z.number().int().min(1).max(60).optional(),
  dispatchTimeoutSeconds: z.number().int().min(5).max(300).optional(),
  dispatchBatchSize: z.number().int().min(1).max(20).optional(),
  searchRadiusMeters: z.number().int().min(500).max(50000).optional(),
  maxSearchRadiusMeters: z.number().int().min(1000).max(100000).optional(),
  cancellationGraceMinutes: z.number().int().min(0).max(30).optional(),
  defaultCancellationFee: z.number().min(0).max(10000).optional(),
  pickupGeofenceMeters: z.number().int().min(10).max(500).optional(),
  dropGeofenceMeters: z.number().int().min(10).max(500).optional(),
  driverNearbyMeters: z.number().int().min(50).max(2000).optional(),
  arrivalMaxAccuracyMeters: z.number().int().min(5).max(200).optional(),
  arrivalRequiredFixes: z.number().int().min(1).max(10).optional(),
  dispatchMaxRounds: z.number().int().min(1).max(20).optional(),
  dispatchMaxAttemptedDrivers: z.number().int().min(1).max(100).optional(),
  commissionMinOnlineBalance: z.number().min(0).max(10000).optional(),
  scheduledMinLeadMinutes: z.number().int().min(5).max(1440).optional(),
  scheduledMaxAdvanceDays: z.number().int().min(1).max(30).optional(),
});

export const updateOtpSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  codeLength: z.number().int().min(4).max(8).optional(),
  ttlSeconds: z.number().int().min(60).max(3600).optional(),
  maxVerifyAttempts: z.number().int().min(1).max(10).optional(),
  lockoutSeconds: z.number().int().min(60).max(86400).optional(),
  resendIntervalSeconds: z.number().int().min(30).max(600).optional(),
});

export const APPLICATION_ID_PREFIX_RE = /^[A-Z0-9]{2,10}$/;

export const applicationIdFormatSchema = z.enum([
  'TIMESTAMP_RANDOM',
  'DATE_SEQUENCE',
  'PADDED_SEQUENCE',
]);

export const applicationIdSeparatorSchema = z.enum(['_', '-', '']);

export const updateOnboardingSettingsSchema = z.object({
  driverRequiredDocuments: z.array(z.string()).optional(),
  vehicleRequiredDocuments: z.array(z.string()).optional(),
  driverDocExpiryWarningDays: z.number().int().min(1).max(365).optional(),
  requireApprovedDocuments: z.boolean().optional(),
  applicationIdPrefix: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(
      (v) => APPLICATION_ID_PREFIX_RE.test(v),
      'Application ID prefix must be 2 to 10 uppercase letters or digits',
    )
    .optional(),
  applicationIdFormat: applicationIdFormatSchema.optional(),
  applicationIdSeparator: applicationIdSeparatorSchema.optional(),
  applicationIdSequenceDigits: z.number().int().min(4).max(8).optional(),
  customerIdPrefix: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(
      (v) => APPLICATION_ID_PREFIX_RE.test(v),
      'Customer ID prefix must be 2 to 10 uppercase letters or digits',
    )
    .optional(),
  customerIdFormat: applicationIdFormatSchema.optional(),
  customerIdSeparator: applicationIdSeparatorSchema.optional(),
  customerIdSequenceDigits: z.number().int().min(4).max(8).optional(),
});

export const updateFeatureFlagSchema = z.object({
  key: z.string().min(1),
  status: z.enum(['ON', 'OFF', 'PARTIAL']).optional(),
  rolloutPercentage: z.number().int().min(0).max(100).optional(),
  isActive: z.boolean().optional(),
});

export const updateFeatureFlagsSchema = z.object({
  flags: z
    .array(updateFeatureFlagSchema)
    .min(1)
    // A flag named twice has no single intended value.
    .refine((flags) => new Set(flags.map((f) => f.key)).size === flags.length, {
      message: 'Each feature flag may appear only once per request',
    }),
});

export const updateMaintenanceSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  message: z.string().max(500).optional(),
  allowAdminAccess: z.boolean().optional(),
  schedule: z
    .object({
      title: z.string().min(1).max(120),
      description: z.string().max(500).optional(),
      startsAt: z.string().datetime(),
      endsAt: z.string().datetime(),
      affectedServices: z.array(z.string()).optional(),
    })
    .optional(),
});

export type UpdateGeneralSettingsBody = z.infer<typeof updateGeneralSettingsSchema>;
export type UpdateRideSettingsBody = z.infer<typeof updateRideSettingsSchema>;
export type UpdateOtpSettingsBody = z.infer<typeof updateOtpSettingsSchema>;
export type UpdateOnboardingSettingsBody = z.infer<typeof updateOnboardingSettingsSchema>;
export type UpdateFeatureFlagsBody = z.infer<typeof updateFeatureFlagsSchema>;
export type UpdateMaintenanceSettingsBody = z.infer<typeof updateMaintenanceSettingsSchema>;
