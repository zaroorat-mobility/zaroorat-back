import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StatusService } from '../../../src/modules/drivers/services/status/status.service.js';
import { DriverEligibilityService } from '../../../src/modules/drivers/services/eligibility/eligibility.service.js';
import { VehicleEligibilityService } from '../../../src/modules/vehicles/services/vehicle-eligibility.service.js';
import {
  DriverNotVerifiedError,
  DriverSuspendedError,
  InsufficientCommissionBalanceOnlineError,
} from '../../../src/modules/drivers/errors/driver.errors.js';
import {
  NoActiveVehicleError,
  VehicleDocumentsIncompleteError,
  VehicleInactiveError,
  VehicleNotVerifiedError,
} from '../../../src/modules/vehicles/errors/vehicle.errors.js';
import { driverConfig } from '../../../src/config/driver/driver.config.js';
import { vehicleConfig } from '../../../src/config/vehicle/vehicle.config.js';

function makeDocRepo(
  docs: { documentType: string; verificationStatus: string; expiresAt: Date | null }[],
) {
  return {
    findByDriverId: async () => docs,
  };
}

interface VehicleWorld {
  vehicle?: {
    id?: string;
    isActive?: boolean;
    verificationStatus?: string;
  } | null;
  assigned?: boolean;
  documents?: { documentType: string; verificationStatus: string; expiresAt: Date | null }[];
}

/// A vehicle gate that passes by default, so a test only spells out the one
/// condition it is actually about.
function makeVehicleEligibility(world: VehicleWorld = {}): VehicleEligibilityService {
  const vehicle =
    world.vehicle === null
      ? null
      : {
          id: 'vehicle-1',
          isActive: true,
          verificationStatus: 'VERIFIED',
          ...world.vehicle,
        };
  const documents =
    world.documents ??
    vehicleConfig.requiredDocumentTypes.map((documentType) => ({
      documentType,
      verificationStatus: 'VERIFIED',
      expiresAt: null,
    }));

  return new VehicleEligibilityService(
    { findById: async () => vehicle } as never,
    {
      findActiveForDriver: async () =>
        world.assigned === false || vehicle === null
          ? null
          : { driverId: 'd', vehicleId: vehicle.id, status: 'ACTIVE' },
    } as never,
    { findByVehicleId: async () => documents } as never,
  );
}

function makeStatusService(options: {
  driverRepo: unknown;
  eligibilityService: DriverEligibilityService;
  vehicleEligibilityService?: VehicleEligibilityService;
  statusRepo?: unknown;
  shiftRepo?: unknown;
  eventPublisher?: unknown;
  featureFlagService?: { isEnabledReadOnly: (key: string) => Promise<boolean> };
  commissionWalletService?: {
    getAvailableBalanceInTx: (
      driverId: string,
      tx: unknown,
    ) => Promise<{
      balance: { toString(): string };
      reservedAmount: { toString(): string };
      availableBalance: { toString(): string };
    }>;
  };
  platformConfigResolver?: {
    getRideConfig: () => Promise<{ commissionMinOnlineBalance: number }>;
  };
  commissionService?: {
    isWalletDeductionEnabled: () => Promise<boolean>;
    resolve: (
      ctx: { cityCode?: string | null; vehicleTypeId?: string | null },
      tx?: unknown,
    ) => Promise<{ isEnabled: boolean; commissionRatePct: number }>;
  };
}): StatusService {
  return new StatusService(
    options.driverRepo as never,
    (options.statusRepo ?? {}) as never,
    (options.shiftRepo ?? {}) as never,
    options.eligibilityService,
    options.vehicleEligibilityService ?? makeVehicleEligibility(),
    { execute: async (cb: (tx: unknown) => unknown) => cb({}) } as never,
    (options.eventPublisher ?? {}) as never,
    { driverOnline: () => {} } as never,
    {} as never,
    {} as never,
    options.featureFlagService as never,
    options.commissionWalletService as never,
    options.platformConfigResolver as never,
    options.commissionService as never,
  );
}

function verifiedDriverRepo(id: string, paymentModel: string | null = 'COMMISSION') {
  return {
    lockForUpdate: async () => ({
      id,
      verificationStatus: 'VERIFIED',
      isSuspended: false,
      paymentModel,
    }),
    updateAvailability: async () => ({}),
  };
}

const allDriverDocs = () =>
  driverConfig.requiredDocumentTypes.map((documentType) => ({
    documentType,
    verificationStatus: 'VERIFIED',
    expiresAt: null,
  }));

describe('Driver Operational Verification Gate Tests', () => {
  it('prevents an unverified driver from going ONLINE', async () => {
    const service = makeStatusService({
      driverRepo: {
        lockForUpdate: async () => ({
          id: 'driver-1',
          verificationStatus: 'PENDING',
          isSuspended: false,
        }),
      },
      eligibilityService: new DriverEligibilityService(makeDocRepo([]) as never),
    });

    await assert.rejects(async () => service.setOnline('driver-1'), DriverNotVerifiedError);
  });

  it('prevents a suspended driver from going ONLINE', async () => {
    const service = makeStatusService({
      driverRepo: {
        lockForUpdate: async () => ({
          id: 'driver-2',
          verificationStatus: 'VERIFIED',
          isSuspended: true,
        }),
      },
      eligibilityService: new DriverEligibilityService(makeDocRepo([]) as never),
    });

    await assert.rejects(async () => service.setOnline('driver-2'), DriverSuspendedError);
  });

  it('prevents a verified driver with a missing required document from going ONLINE', async () => {
    const service = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-3'),
      // Driver documents are DL-only (driverConfig.requiredDocumentTypes); RC and
      // insurance are vehicle documents. So the missing one has to be the DL.
      eligibilityService: new DriverEligibilityService(makeDocRepo([]) as never),
    });

    await assert.rejects(async () => service.setOnline('driver-3'), DriverNotVerifiedError);
  });

  it('prevents a verified, documented driver with no payment model from going ONLINE', async () => {
    const service = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-5', null),
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
    });

    await assert.rejects(
      async () => service.setOnline('driver-5'),
      (err: { code?: string; statusCode?: number }) =>
        err.code === 'PAYMENT_MODEL_NOT_SELECTED' && err.statusCode === 409,
    );
  });

  it('tailors PAYMENT_MODEL_NOT_SELECTED copy to Commission-only when subscriptions are disabled by admin', async () => {
    const service = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-5b', null),
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
      featureFlagService: { isEnabledReadOnly: async () => false },
    });

    await assert.rejects(
      async () => service.setOnline('driver-5b'),
      (err: { code?: string; statusCode?: number; message?: string }) =>
        err.code === 'PAYMENT_MODEL_NOT_SELECTED' &&
        err.statusCode === 409 &&
        !String(err.message).includes('Subscription'),
    );
  });

  it('allows a verified driver with every required document VERIFIED and unexpired to go ONLINE', async () => {
    const service = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-4'),
      statusRepo: { updateStatus: async () => ({ driverId: 'driver-4', status: 'ONLINE' }) },
      shiftRepo: { startShift: async () => ({ id: 'shift-1' }) },
      eventPublisher: { publish: async () => {} },
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
    });

    const result = await service.setOnline('driver-4');
    assert.equal(result.status, 'ONLINE');
  });

  it('rejects a COMMISSION driver with zero available wallet balance when commission rate > 0', async () => {
    const service = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-c0', 'COMMISSION'),
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
      commissionWalletService: {
        getAvailableBalanceInTx: async () => ({
          balance: { toString: () => '0' },
          reservedAmount: { toString: () => '0' },
          availableBalance: { toString: () => '0' },
        }),
      },
      platformConfigResolver: {
        getRideConfig: async () => ({ commissionMinOnlineBalance: 50 }),
      },
      commissionService: {
        isWalletDeductionEnabled: async () => true,
        resolve: async () => ({ isEnabled: true, commissionRatePct: 7 }),
      },
    });

    await assert.rejects(
      async () => service.setOnline('driver-c0'),
      (err: unknown) =>
        err instanceof InsufficientCommissionBalanceOnlineError &&
        err.code === 'INSUFFICIENT_COMMISSION_BALANCE' &&
        err.statusCode === 409 &&
        (err.details as { requiredBalance?: number; availableBalance?: number })
          ?.requiredBalance === 50 &&
        (err.details as { requiredBalance?: number; availableBalance?: number })
          ?.availableBalance === 0,
    );
  });

  it('rejects a COMMISSION driver when reserved funds leave available balance below minimum', async () => {
    const service = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-cr', 'COMMISSION'),
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
      commissionWalletService: {
        getAvailableBalanceInTx: async () => ({
          balance: { toString: () => '100' },
          reservedAmount: { toString: () => '80' },
          availableBalance: { toString: () => '20' },
        }),
      },
      platformConfigResolver: {
        getRideConfig: async () => ({ commissionMinOnlineBalance: 50 }),
      },
      commissionService: {
        isWalletDeductionEnabled: async () => true,
        resolve: async () => ({ isEnabled: true, commissionRatePct: 7 }),
      },
    });

    await assert.rejects(
      async () => service.setOnline('driver-cr'),
      (err: { code?: string; statusCode?: number }) =>
        err.code === 'INSUFFICIENT_COMMISSION_BALANCE' && err.statusCode === 409,
    );
  });

  it('allows a COMMISSION driver with sufficient available balance, 0% commission, or 0 minimum threshold', async () => {
    const funded = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-c1', 'COMMISSION'),
      statusRepo: { updateStatus: async () => ({ driverId: 'driver-c1', status: 'ONLINE' }) },
      shiftRepo: { startShift: async () => ({ id: 'shift-1' }) },
      eventPublisher: { publish: async () => {} },
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
      commissionWalletService: {
        getAvailableBalanceInTx: async () => ({
          balance: { toString: () => '50' },
          reservedAmount: { toString: () => '0' },
          availableBalance: { toString: () => '50' },
        }),
      },
      platformConfigResolver: {
        getRideConfig: async () => ({ commissionMinOnlineBalance: 50 }),
      },
      commissionService: {
        isWalletDeductionEnabled: async () => true,
        resolve: async () => ({ isEnabled: true, commissionRatePct: 7 }),
      },
    });
    assert.equal((await funded.setOnline('driver-c1')).status, 'ONLINE');

    const zeroCommission = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-c2', 'COMMISSION'),
      statusRepo: { updateStatus: async () => ({ driverId: 'driver-c2', status: 'ONLINE' }) },
      shiftRepo: { startShift: async () => ({ id: 'shift-1' }) },
      eventPublisher: { publish: async () => {} },
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
      commissionWalletService: {
        getAvailableBalanceInTx: async () => ({
          balance: { toString: () => '0' },
          reservedAmount: { toString: () => '0' },
          availableBalance: { toString: () => '0' },
        }),
      },
      platformConfigResolver: {
        getRideConfig: async () => ({ commissionMinOnlineBalance: 50 }),
      },
      commissionService: {
        isWalletDeductionEnabled: async () => true,
        resolve: async () => ({ isEnabled: true, commissionRatePct: 0 }),
      },
    });
    assert.equal((await zeroCommission.setOnline('driver-c2')).status, 'ONLINE');

    const disabledMin = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-c3', 'COMMISSION'),
      statusRepo: { updateStatus: async () => ({ driverId: 'driver-c3', status: 'ONLINE' }) },
      shiftRepo: { startShift: async () => ({ id: 'shift-1' }) },
      eventPublisher: { publish: async () => {} },
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
      commissionWalletService: {
        getAvailableBalanceInTx: async () => ({
          balance: { toString: () => '0' },
          reservedAmount: { toString: () => '0' },
          availableBalance: { toString: () => '0' },
        }),
      },
      platformConfigResolver: {
        getRideConfig: async () => ({ commissionMinOnlineBalance: 0 }),
      },
      commissionService: {
        isWalletDeductionEnabled: async () => true,
        resolve: async () => ({ isEnabled: true, commissionRatePct: 7 }),
      },
    });
    assert.equal((await disabledMin.setOnline('driver-c3')).status, 'ONLINE');
  });

  it('passes active vehicleTypeId when resolving vehicle-scoped commission rules', async () => {
    let seenVehicleTypeId: string | null | undefined;
    const baseVehicle = makeVehicleEligibility();
    const vehicleWithType = {
      ...baseVehicle,
      assertOperable: async () => ({ id: 'vehicle-1', vehicleTypeId: 'vt-sedan' }),
    };
    const service = makeStatusService({
      driverRepo: verifiedDriverRepo('driver-vt', 'COMMISSION'),
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
      vehicleEligibilityService: vehicleWithType as never,
      commissionWalletService: {
        getAvailableBalanceInTx: async () => ({
          balance: { toString: () => '0' },
          reservedAmount: { toString: () => '0' },
          availableBalance: { toString: () => '0' },
        }),
      },
      platformConfigResolver: {
        getRideConfig: async () => ({ commissionMinOnlineBalance: 90 }),
      },
      commissionService: {
        isWalletDeductionEnabled: async () => false,
        resolve: async (ctx) => {
          seenVehicleTypeId = ctx.vehicleTypeId;
          if (ctx.vehicleTypeId === 'vt-sedan') {
            return { isEnabled: true, commissionRatePct: 7 };
          }
          throw new Error('CommissionConfigMissingError');
        },
      },
    });

    await assert.rejects(
      async () => service.setOnline('driver-vt'),
      (err: unknown) =>
        err instanceof InsufficientCommissionBalanceOnlineError &&
        err.code === 'INSUFFICIENT_COMMISSION_BALANCE' &&
        (err.details as { requiredBalance?: number })?.requiredBalance === 90,
    );
    assert.equal(seenVehicleTypeId, 'vt-sedan');
  });
});

/// The vehicle half of the gate. Each case leaves the driver fully eligible so
/// the failure can only come from the vehicle, and each asserts a *distinct*
/// error type — the whole point of the separate codes is that a driver app can
/// tell "no vehicle" from "awaiting review" from "papers incomplete".
describe('Vehicle eligibility gate on going ONLINE', () => {
  function serviceWith(world: VehicleWorld): StatusService {
    return makeStatusService({
      driverRepo: verifiedDriverRepo('driver-v'),
      statusRepo: { updateStatus: async () => ({ driverId: 'driver-v', status: 'ONLINE' }) },
      shiftRepo: { startShift: async () => ({ id: 'shift-1' }) },
      eventPublisher: { publish: async () => {} },
      eligibilityService: new DriverEligibilityService(makeDocRepo(allDriverDocs()) as never),
      vehicleEligibilityService: makeVehicleEligibility(world),
    });
  }

  it('refuses a driver with no vehicle assigned', async () => {
    await assert.rejects(
      async () => serviceWith({ assigned: false }).setOnline('driver-v'),
      NoActiveVehicleError,
    );
  });

  it('refuses a driver whose vehicle is not active', async () => {
    await assert.rejects(
      async () => serviceWith({ vehicle: { isActive: false } }).setOnline('driver-v'),
      VehicleInactiveError,
    );
  });

  it('refuses a driver whose vehicle has not been verified', async () => {
    await assert.rejects(
      async () => serviceWith({ vehicle: { verificationStatus: 'PENDING' } }).setOnline('driver-v'),
      VehicleNotVerifiedError,
    );
  });

  it('refuses a driver whose vehicle was rejected', async () => {
    await assert.rejects(
      async () =>
        serviceWith({ vehicle: { verificationStatus: 'REJECTED' } }).setOnline('driver-v'),
      VehicleNotVerifiedError,
    );
  });

  it('refuses a driver whose vehicle is missing a required document', async () => {
    await assert.rejects(
      async () => serviceWith({ documents: [] }).setOnline('driver-v'),
      VehicleDocumentsIncompleteError,
    );
  });

  it('refuses a driver whose vehicle document has expired', async () => {
    const expired = vehicleConfig.requiredDocumentTypes.map((documentType) => ({
      documentType,
      verificationStatus: 'VERIFIED',
      expiresAt: new Date(Date.now() - 86_400_000),
    }));
    await assert.rejects(
      async () => serviceWith({ documents: expired }).setOnline('driver-v'),
      VehicleDocumentsIncompleteError,
    );
  });

  it('allows a driver whose vehicle is active, verified and fully documented', async () => {
    const result = await serviceWith({}).setOnline('driver-v');
    assert.equal(result.status, 'ONLINE');
  });
});
