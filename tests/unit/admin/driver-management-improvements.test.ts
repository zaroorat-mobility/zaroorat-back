import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateUniqueDriverCode,
  DEFAULT_APPLICATION_ID_CONFIG,
  formatSampleApplicationId,
  generateDriverCode,
  normalizeApplicationIdConfig,
} from '../../../src/modules/drivers/utils/driver-code.util.js';
import { updateOnboardingSettingsSchema } from '../../../src/modules/admin/system-settings/platform/schemas/platform-settings.schema.js';
import {
  applicationStatsQuerySchema,
  createManualApplicationBodySchema,
  listApplicationsQuerySchema,
} from '../../../src/modules/admin/driver-management/applications/application.schemas.js';
import {
  validateManualDocumentFiles,
  type UploadedFileMeta,
} from '../../../src/modules/admin/driver-management/applications/application.service.js';
import { listDriversQuerySchema } from '../../../src/modules/admin/driver-management/drivers/driver.schemas.js';
import { buildFleetDriverWhere } from '../../../src/modules/admin/driver-management/drivers/driver-query.util.js';
import { resolveIstDateBounds } from '../../../src/modules/admin/driver-management/utils/date-range.util.js';

describe('DRV-03 / DRV-04: Driver Application ID Generation & Customization', () => {
  it('preserves default DRV_<BASE36_TS>_<4HEX> format when called without config', () => {
    const fixedDate = new Date('2026-12-01T10:00:00.000Z');
    const code = generateDriverCode(undefined, 1, fixedDate);
    assert.match(code, /^DRV_[A-Z0-9]+_[A-F0-9]{4}$/);
  });

  it('supports custom prefixes, separators, DATE_SEQUENCE, and PADDED_SEQUENCE formats', () => {
    const fixedDate = new Date('2026-12-02T04:00:00.000Z'); // 09:30 IST on 2026-12-02
    assert.equal(
      generateDriverCode(
        { prefix: 'zrt', format: 'DATE_SEQUENCE', separator: '-', sequenceDigits: 5 },
        7,
        fixedDate,
      ),
      'ZRT-20261202-00007',
    );
    assert.equal(
      generateDriverCode(
        { prefix: 'jkd', format: 'PADDED_SEQUENCE', separator: '', sequenceDigits: 6 },
        42,
        fixedDate,
      ),
      'JKD000042',
    );
    assert.match(
      formatSampleApplicationId({ ...DEFAULT_APPLICATION_ID_CONFIG, prefix: 'KMR' }),
      /^KMR_[A-Z0-9]+_A1B2$/,
    );
  });

  it('normalizes invalid config values safely back to defaults', () => {
    const normalized = normalizeApplicationIdConfig({
      prefix: 'bad!',
      sequenceDigits: 99,
    });
    assert.equal(normalized.prefix, 'DRV');
    assert.equal(normalized.format, 'TIMESTAMP_RANDOM');
    assert.equal(normalized.separator, '_');
    assert.equal(normalized.sequenceDigits, 5);
  });

  it('validates SuperAdmin onboarding Application ID configuration via Zod schema', () => {
    const parsed = updateOnboardingSettingsSchema.parse({
      applicationIdPrefix: ' zrt ',
      applicationIdFormat: 'DATE_SEQUENCE',
      applicationIdSeparator: '-',
      applicationIdSequenceDigits: 6,
    });
    assert.equal(parsed.applicationIdPrefix, 'ZRT');
    assert.equal(parsed.applicationIdFormat, 'DATE_SEQUENCE');
    assert.equal(parsed.applicationIdSeparator, '-');
    assert.equal(parsed.applicationIdSequenceDigits, 6);

    assert.throws(() => updateOnboardingSettingsSchema.parse({ applicationIdPrefix: 'X' }));
    assert.throws(() => updateOnboardingSettingsSchema.parse({ applicationIdPrefix: 'BAD-!' }));
    assert.throws(() => updateOnboardingSettingsSchema.parse({ applicationIdSequenceDigits: 3 }));
  });

  it('allocates unique sequential codes atomically, skips collisions, and advances counter without changing existing rows', async () => {
    const existingCodes = new Set(['ZRT_00001', 'ZRT_00002']);
    let persistedNextSeq: string | null = null;
    let lockCalled = false;

    const fakeTx = {
      $executeRawUnsafe: async () => {
        lockCalled = true;
        return 0;
      },
      systemSetting: {
        findMany: async () => [
          { key: 'onboarding.application_id_prefix', value: 'ZRT' },
          { key: 'onboarding.application_id_format', value: 'PADDED_SEQUENCE' },
          { key: 'onboarding.application_id_separator', value: '_' },
          { key: 'onboarding.application_id_sequence_digits', value: '5' },
          { key: 'onboarding.application_id_next_sequence', value: '1' },
        ],
        upsert: async (args: { create: { value: string }; update: { value: string } }) => {
          persistedNextSeq = args.update.value;
          return args;
        },
      },
      driver: {
        findUnique: async (args: { where: { driverCode: string } }) =>
          existingCodes.has(args.where.driverCode) ? { id: 'existing-driver' } : null,
      },
    };

    const allocated = await allocateUniqueDriverCode(fakeTx as never);
    assert.equal(lockCalled, true);
    assert.equal(allocated, 'ZRT_00003');
    assert.equal(persistedNextSeq, '4');
  });
});

describe('DRV-01: IST Date Range Resolution & Query Schemas', () => {
  it('returns undefined bounds when All time is active (no startDate/endDate)', () => {
    assert.equal(resolveIstDateBounds(undefined, undefined), undefined);
  });

  it('resolves inclusive IST calendar day bounds in UTC', () => {
    const bounds = resolveIstDateBounds('2026-12-01', '2026-12-01');
    assert.ok(bounds);
    assert.equal(bounds.gte?.toISOString(), '2026-11-30T18:30:00.000Z');
    assert.equal(bounds.lt?.toISOString(), '2026-12-01T18:30:00.000Z');
  });

  it('validates startDate and endDate on driver & application stats/list query schemas', () => {
    const stats = applicationStatsQuerySchema.parse({
      startDate: '2026-11-01',
      endDate: '2026-12-02',
    });
    assert.equal(stats.startDate, '2026-11-01');
    assert.equal(stats.endDate, '2026-12-02');

    const apps = listApplicationsQuerySchema.parse({ startDate: '2026-11-01' });
    assert.equal(apps.startDate, '2026-11-01');

    const drivers = listDriversQuerySchema.parse({ endDate: '2026-12-02' });
    assert.equal(drivers.endDate, '2026-12-02');

    assert.throws(() => applicationStatsQuerySchema.parse({ startDate: '12-01-2026' }));
  });
});

describe('Manual Registration Driver App Parity Schema', () => {
  it('accepts Driver App parity fields and makes licenseIssueDate optional', () => {
    const parsed = createManualApplicationBodySchema.parse({
      fullName: 'Aamir Yousuf',
      mobileNumber: '+919876543210',
      gender: 'MALE',
      dateOfBirth: '1992-04-15',
      preferredLanguage: 'en',
      country: 'India',
      state: 'Jammu and Kashmir',
      city: 'Srinagar',
      postcode: '190001',
      addressLine1: '12 Boulevard Road',
      emergencyContactName: 'Tariq Yousuf',
      emergencyContactNumber: '+919876501234',
      emergencyContactRelationship: 'Brother',
      alternatePhone: '+919811122233',
      bloodGroup: 'O+',
      drivingExperienceYears: 6,
      profilePhotoUrl: '11111111-1111-4111-8111-111111111111',
      aadhaarNumber: '123456789012',
      panNumber: 'ABCDE1234F',
      vehicleType: 'cab',
      vehicleTypeId: '22222222-2222-4222-8222-222222222222',
      brand: 'Maruti Suzuki',
      model: 'Dzire',
      color: 'White',
      fuelType: 'Diesel',
      registrationNumber: 'JK01AB1234',
      manufacturingYear: 1998,
      seatCapacity: 4,
      licenseNo: 'JK0120220001234',
      licenseExpiry: '2035-01-10',
      rcNumber: 'JK01AB1234',
      rcUrl: '33333333-3333-4333-8333-333333333333',
      rcBackUrl: '44444444-4444-4444-8444-444444444444',
      rcExpiry: '2035-01-10',
      insuranceNo: 'INS12345',
      insuranceExpiry: '2030-01-10',
      permitNo: 'PRM12345',
      permitExpiry: '2030-01-10',
      pollutionNo: 'PUC12345',
      pollutionExpiry: '2030-01-10',
      vehicleFrontPhotoUrl: '55555555-5555-4555-8555-555555555555',
      vehicleBackPhotoUrl: '66666666-6666-4666-8666-666666666666',
      policeVerificationNo: 'PV123456',
      policeVerificationUrl: '77777777-7777-4777-8777-777777777777',
      bankAccountName: 'Aamir Yousuf',
      bankAccountNumber: '123456789012',
      bankIfsc: 'SBIN0001234',
      bankName: 'State Bank of India',
    });

    assert.equal(parsed.emergencyContactRelationship, 'Brother');
    assert.equal(parsed.alternatePhone, '+919811122233');
    assert.equal(parsed.bloodGroup, 'O+');
    assert.equal(parsed.drivingExperienceYears, 6);
    assert.equal(parsed.fuelType, 'Diesel');
    assert.equal(parsed.licenseIssueDate, undefined);
    assert.equal(parsed.rcExpiry, '2035-01-10');
    assert.equal(parsed.policeVerificationNo, 'PV123456');
  });

  it('rejects PDF on image-only slots (vehicleFrontPhotoUrl, vehicleBackPhotoUrl, profilePhotoUrl) and supports single-PDF vs front+back images', () => {
    const basePayload = createManualApplicationBodySchema.parse({
      fullName: 'Aamir Yousuf',
      mobileNumber: '+919876543210',
      gender: 'MALE',
      dateOfBirth: '1992-04-15',
      country: 'India',
      state: 'Jammu and Kashmir',
      city: 'Srinagar',
      postcode: '190001',
      addressLine1: '12 Boulevard Road',
      aadhaarNumber: '123456789012',
      panNumber: 'ABCDE1234F',
      vehicleType: 'cab',
      brand: 'Maruti Suzuki',
      model: 'Dzire',
      color: 'White',
      registrationNumber: 'JK01AB1234',
      manufacturingYear: 2022,
      seatCapacity: 4,
      licenseNo: 'JK0120220001234',
      licenseExpiry: '2035-01-10',
      rcNumber: 'JK01AB1234',
      insuranceNo: 'INS12345',
      insuranceExpiry: '2030-01-10',
      permitNo: 'PRM12345',
      permitExpiry: '2030-01-10',
      pollutionNo: 'PUC12345',
      pollutionExpiry: '2030-01-10',
      bankAccountName: 'Aamir Yousuf',
      bankAccountNumber: '123456789012',
      bankIfsc: 'SBIN0001234',
      bankName: 'State Bank of India',
    });

    assert.throws(() =>
      createManualApplicationBodySchema.parse({
        ...basePayload,
        vehicleFrontPhotoUrl: 'https://example.invalid/vehicle.pdf',
      }),
    );

    const pdfFrontId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const imgFrontId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const imgBackId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const vehiclePdfId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

    const fileMap = new Map<string, UploadedFileMeta>([
      [pdfFrontId, { id: pdfFrontId, contentType: 'application/pdf', fileName: 'doc.pdf' }],
      [imgFrontId, { id: imgFrontId, contentType: 'image/jpeg', fileName: 'front.jpg' }],
      [imgBackId, { id: imgBackId, contentType: 'image/jpeg', fileName: 'back.jpg' }],
      [vehiclePdfId, { id: vehiclePdfId, contentType: 'application/pdf', fileName: 'car.pdf' }],
    ]);

    // Rejects PDF fileId on vehicle photos and profile photo
    assert.throws(
      () =>
        validateManualDocumentFiles(
          { ...basePayload, vehicleFrontPhotoUrl: vehiclePdfId },
          fileMap,
        ),
      /Vehicle front photo must be an image file/,
    );
    assert.throws(
      () =>
        validateManualDocumentFiles({ ...basePayload, vehicleBackPhotoUrl: vehiclePdfId }, fileMap),
      /Vehicle back photo must be an image file/,
    );
    assert.throws(
      () => validateManualDocumentFiles({ ...basePayload, profilePhotoUrl: vehiclePdfId }, fileMap),
      /Profile photo must be an image file/,
    );

    // Accepts single PDF for Aadhaar, Driving License, RC without back files
    const singlePdfResult = validateManualDocumentFiles(
      {
        ...basePayload,
        aadhaarFrontUrl: pdfFrontId,
        licenseFrontUrl: pdfFrontId,
        rcUrl: pdfFrontId,
        vehicleFrontPhotoUrl: imgFrontId,
        vehicleBackPhotoUrl: imgBackId,
      },
      fileMap,
    );
    assert.deepEqual(singlePdfResult, { aadhaarIsPdf: true, licenseIsPdf: true, rcIsPdf: true });

    // Rejects front image without paired back image
    assert.throws(
      () => validateManualDocumentFiles({ ...basePayload, aadhaarFrontUrl: imgFrontId }, fileMap),
      /Aadhaar requires both front and back images/,
    );

    // Accepts front + back images
    const imagePairResult = validateManualDocumentFiles(
      {
        ...basePayload,
        aadhaarFrontUrl: imgFrontId,
        aadhaarBackUrl: imgBackId,
      },
      fileMap,
    );
    assert.equal(imagePairResult.aadhaarIsPdf, false);
  });

  it('enforces verificationStatus VERIFIED on Drivers Directory queries unless narrowed by Applications Queue', () => {
    const fleetWhere = buildFleetDriverWhere({ deletedAt: null });
    assert.deepEqual(fleetWhere, {
      AND: [{ deletedAt: null }, { verificationStatus: 'VERIFIED' }],
    });

    const appQueueWhere = buildFleetDriverWhere(
      { deletedAt: null },
      { verificationStatus: 'DOCUMENT_REVIEW' },
    );
    assert.deepEqual(appQueueWhere, {
      AND: [{ deletedAt: null }, { verificationStatus: 'DOCUMENT_REVIEW' }],
    });
  });
});
