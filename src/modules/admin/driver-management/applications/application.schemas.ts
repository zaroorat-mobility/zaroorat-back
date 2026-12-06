import { z } from 'zod';
import { istDateRangeFields } from '../utils/date-range.util.js';

function hasPdfExtension(value: string): boolean {
  const clean = value.trim().toLowerCase().split(/[?#]/)[0] ?? '';
  return clean.endsWith('.pdf');
}

const optionalUrl = z.union([z.string().url(), z.string().uuid(), z.literal('')]).optional();
const imageOnlyOptionalUrl = optionalUrl.refine(
  (val) => !val || !hasPdfExtension(val),
  'Only JPG, PNG, or WEBP images are allowed (PDF is not accepted)',
);
const e164Phone = z
  .string()
  .trim()
  .min(10)
  .max(16)
  .regex(/^\+?[1-9]\d{1,14}$/, 'phone must be E.164 or national digits');

export const applicationStatsQuerySchema = z.object({
  ...istDateRangeFields,
});

export type ApplicationStatsQuery = z.infer<typeof applicationStatsQuerySchema>;

export const listApplicationsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(120).optional(),
  status: z
    .enum(['all', 'pending_review', 'under_review', 'rejected', 'resubmission_required'])
    .optional()
    .default('all'),
  ...istDateRangeFields,
});

export const applicationIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const applicationNotesBodySchema = z.object({
  notes: z.string().trim().max(500).optional(),
});

export const applicationDocumentParamSchema = z.object({
  id: z.string().uuid(),
  documentId: z.string().uuid(),
});

export const createManualApplicationBodySchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  mobileNumber: e164Phone,
  email: z.union([z.string().email(), z.literal('')]).optional(),
  gender: z.enum(['MALE', 'FEMALE', 'OTHER']),
  dateOfBirth: z.string().min(1),
  preferredLanguage: z.string().trim().min(1).max(40).optional(),
  referralCode: z.string().trim().max(40).optional(),
  country: z.string().trim().min(1).max(80).default('India'),
  state: z.string().trim().min(1).max(80),
  city: z.string().trim().min(1).max(80),
  postcode: z.string().trim().min(3).max(20),
  addressLine1: z.string().trim().min(3).max(200),
  addressLine2: z.string().trim().max(200).optional(),
  landmark: z.string().trim().max(120).optional(),
  emergencyContactName: z.string().trim().min(2).max(120).optional(),
  emergencyContactNumber: e164Phone.optional(),
  emergencyContactRelationship: z.string().trim().min(2).max(32).optional(),
  alternatePhone: z.union([e164Phone, z.literal('')]).optional(),
  bloodGroup: z
    .union([z.enum(['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-']), z.literal('')])
    .optional(),
  drivingExperienceYears: z.coerce.number().int().min(0).max(60).optional(),
  profilePhotoUrl: imageOnlyOptionalUrl,
  aadhaarNumber: z.string().regex(/^\d{12}$/),
  aadhaarFrontUrl: optionalUrl,
  aadhaarBackUrl: optionalUrl,
  panNumber: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/),
  panUrl: optionalUrl,
  driverSelfieUrl: imageOnlyOptionalUrl,
  vehicleType: z.enum(['cab', 'auto', 'bike', 'carpool']),
  /// The exact catalog type. Required whenever `vehicleType`'s category holds
  /// more than one active type (every cab city does).
  vehicleTypeId: z.string().uuid().optional(),
  vehicleCategory: z.string().trim().min(1).max(80).optional(),
  brand: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(80),
  color: z.string().trim().min(1).max(40),
  fuelType: z
    .union([z.enum(['Petrol', 'Diesel', 'CNG', 'Electric', 'Hybrid']), z.literal('')])
    .optional(),
  registrationNumber: z.string().trim().min(4).max(20),
  manufacturingYear: z.coerce
    .number()
    .int()
    .min(1995)
    .max(new Date().getFullYear() + 1),
  seatCapacity: z.coerce.number().int().min(1).max(20),
  licenseNo: z.string().trim().min(5).max(40),
  licenseIssueDate: z.string().optional(),
  licenseExpiry: z.string().min(1),
  licenseFrontUrl: optionalUrl,
  licenseBackUrl: optionalUrl,
  rcNumber: z.string().trim().min(5).max(40),
  rcUrl: optionalUrl,
  rcBackUrl: optionalUrl,
  rcExpiry: z.string().optional(),
  insuranceNo: z.string().trim().min(5).max(40),
  insuranceExpiry: z.string().min(1),
  insuranceUrl: optionalUrl,
  permitNo: z.string().trim().min(5).max(40),
  permitExpiry: z.string().min(1),
  permitUrl: optionalUrl,
  pollutionNo: z.string().trim().min(5).max(40),
  pollutionExpiry: z.string().min(1),
  pollutionUrl: optionalUrl,
  fitnessNo: z.string().trim().max(40).optional(),
  fitnessExpiry: z.string().optional(),
  fitnessUrl: optionalUrl,
  vehicleFrontPhotoUrl: imageOnlyOptionalUrl,
  vehicleBackPhotoUrl: imageOnlyOptionalUrl,
  policeVerificationNo: z.string().trim().max(40).optional(),
  policeVerificationExpiry: z.string().optional(),
  policeVerificationUrl: optionalUrl,
  bankAccountName: z.string().trim().min(2).max(120),
  bankAccountNumber: z.string().trim().min(5).max(40),
  bankIfsc: z.string().trim().min(4).max(20),
  bankName: z.string().trim().min(2).max(120),
  upiId: z.string().trim().max(80).optional(),
  registrationAction: z
    .enum(['submit_for_review', 'approve_immediately'])
    .default('submit_for_review'),
});

export type ListApplicationsQuery = z.infer<typeof listApplicationsQuerySchema>;
export type CreateManualApplicationBody = z.infer<typeof createManualApplicationBodySchema>;
