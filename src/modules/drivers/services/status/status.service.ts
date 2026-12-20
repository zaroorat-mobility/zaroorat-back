import { TransactionManager } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { EventPublisher } from '@core/events';
import { DriverRepository } from '../../repositories/driver.repository.js';
import { DriverStatusRepository } from '../../repositories/driver-status.repository.js';
import { DriverShiftRepository } from '../../repositories/driver-shift.repository.js';
import { DriverEligibilityService } from '../eligibility/eligibility.service.js';
import { VehicleEligibilityService } from '@modules/vehicles/services/vehicle-eligibility.service.js';
import {
  DriverError,
  DriverNotFoundError,
  DriverNotVerifiedError,
  DriverSuspendedError,
  DriverOnTripError,
  InsufficientCommissionBalanceOnlineError,
} from '../../errors/driver.errors.js';
import { driverEvent, DRIVER_EVENT_CATALOG } from '../../events/catalog.js';
import { DriverMetrics } from '../../metrics/driver.metrics.js';
import { GeoService } from '@modules/location';
import { REV5_PRICING_FLAGS, type FeatureFlagReader } from '@modules/pricing/constants.js';
import { paymentConfig } from '@config/payment/payment.config.js';
import type { CommissionWalletService } from '@modules/payments/services/commission-wallet/commission-wallet.service.js';
import { DriverSubscriptionRepository } from '@modules/subscriptions/repositories/driver-subscription.repository.js';
import type { RideDispatchRepository } from '@modules/rides/repositories/ride-dispatch.repository.js';
import type { DispatchService } from '@modules/rides/services/dispatch/dispatch.service.js';
import { rideEvent, RIDE_EVENT_CATALOG } from '@modules/rides/events/catalog.js';
import type { DriverOnlineStatus } from '../../types';
export class StatusService {
  constructor(
    private readonly driverRepo: DriverRepository,
    private readonly statusRepo: DriverStatusRepository,
    private readonly shiftRepo: DriverShiftRepository,
    private readonly eligibilityService: DriverEligibilityService,
    private readonly vehicleEligibilityService: VehicleEligibilityService,
    private readonly txManager: TransactionManager,
    private readonly eventPublisher: EventPublisher,
    private readonly driverMetrics: DriverMetrics,
    private readonly geoService: GeoService,
    private readonly driverSubscriptionRepository: DriverSubscriptionRepository,
    private readonly featureFlagService?: FeatureFlagReader,
    private readonly commissionWalletService?: Pick<
      CommissionWalletService,
      'getAvailableBalanceInTx'
    >,
    private readonly platformConfigResolver?: {
      getRideConfig: () => Promise<{ commissionMinOnlineBalance: number }>;
    },
    private readonly commissionService?: {
      isWalletDeductionEnabled: () => Promise<boolean>;
      hasAnyActiveRule?: (tx?: TransactionClient) => Promise<boolean>;
      resolve: (
        ctx: { cityCode?: string | null; vehicleTypeId?: string | null },
        tx?: TransactionClient,
      ) => Promise<{ isEnabled: boolean; commissionRatePct: number }>;
    },
    private readonly rideDispatchRepository?: RideDispatchRepository,
    private readonly dispatchService?: DispatchService,
  ) {}
  async setOnline(
    driverId: string,
    metadata?: {
      batteryLevel?: number;
      networkType?: string;
    },
  ): Promise<DriverOnlineStatus> {
    return this.txManager.execute(async (tx) => {
      const driver = await this.driverRepo.lockForUpdate(driverId, tx);
      if (!driver) throw new DriverNotFoundError(driverId);
      if (driver.verificationStatus !== 'VERIFIED') {
        throw new DriverNotVerifiedError(
          `Driver verification status is '${driver.verificationStatus}', required: 'VERIFIED'`,
        );
      }
      if (driver.isSuspended) {
        throw new DriverSuspendedError('Driver is suspended and cannot go ONLINE');
      }
      const eligibility = await this.eligibilityService.checkRequiredDocuments(driverId, tx);
      if (!eligibility.eligible) {
        throw new DriverNotVerifiedError(
          'Driver does not meet required-document eligibility to go ONLINE',
          eligibility,
        );
      }
      // The vehicle half of the gate. Throws its own distinct codes —
      // VEHICLE_MISSING, VEHICLE_INACTIVE, VEHICLE_NOT_VERIFIED,
      // VEHICLE_DOCUMENTS_INCOMPLETE — rather than folding into the driver
      // document error above, so the app can tell the four apart.
      const vehicle = await this.vehicleEligibilityService.assertOperable(driverId, tx);
      // Last: accepting refuses a driver with no payment model (rides'
      // PAYMENT_MODEL_NOT_SELECTED, spec FR-000), so going online without one only
      // collects offers that must fail.
      if (!driver.paymentModel) {
        const subEnabled = this.featureFlagService
          ? await this.featureFlagService.isEnabledReadOnly(
              REV5_PRICING_FLAGS.SUBSCRIPTION_MODEL_ENABLED,
            )
          : true;
        throw new DriverError(
          subEnabled
            ? 'Choose a payment plan (Commission or Subscription) before going online'
            : 'Confirm your Pay as you go (Commission) plan before going online',
          'PAYMENT_MODEL_NOT_SELECTED',
          409,
        );
      }
      // Same rule as acceptance for SUBSCRIPTION: an expired or unpaid pass
      // can never accept, so it must not go online to collect offers.
      if (driver.paymentModel === 'SUBSCRIPTION') {
        const subscription = await this.driverSubscriptionRepository.findActive(driverId, tx);
        if (!subscription?.expiryDate || subscription.expiryDate <= new Date()) {
          throw new DriverError(
            'Your subscription is not active. Renew it, or switch to Commission, to go online',
            'DRIVER_SUBSCRIPTION_REQUIRED',
            409,
          );
        }
      } else if (driver.paymentModel === 'COMMISSION' && this.commissionWalletService) {
        await this.assertSufficientCommissionBalance(driverId, vehicle.vehicleTypeId ?? null, tx);
      }
      const shift = await this.shiftRepo.startShift(driverId, tx);
      await this.driverRepo.updateAvailability(driverId, true, tx);
      const onlineStatus = await this.statusRepo.updateStatus(
        driverId,
        'ONLINE',
        {
          currentShiftId: shift.id,
          batteryLevel: metadata?.batteryLevel ?? null,
          networkType: metadata?.networkType ?? null,
        },
        tx,
      );
      this.driverMetrics.driverOnline({ driverId });
      await this.eventPublisher.publish(
        driverEvent(DRIVER_EVENT_CATALOG.STATUS_CHANGED, driverId, {
          driverId,
          status: 'ONLINE',
          shiftId: shift.id,
        }),
        tx,
      );
      return onlineStatus;
    });
  }

  private async assertSufficientCommissionBalance(
    driverId: string,
    vehicleTypeId: string | null,
    tx: TransactionClient,
  ): Promise<void> {
    if (!this.commissionWalletService) return;
    const minOnlineBalance = this.platformConfigResolver
      ? (await this.platformConfigResolver.getRideConfig()).commissionMinOnlineBalance
      : paymentConfig.commissionWalletMinOnlineBalance;
    if (!(minOnlineBalance > 0)) return;

    let requiresBalance = true;
    if (this.commissionService) {
      const walletDeductionOn = await this.commissionService.isWalletDeductionEnabled();
      try {
        const cfg = await this.commissionService.resolve({ vehicleTypeId }, tx);
        requiresBalance = cfg.isEnabled && cfg.commissionRatePct > 0;
      } catch {
        // When no GLOBAL/GLOBAL_VEHICLE rule matched (e.g. city-only scopes or
        // unconfigured test harness), still enforce if wallet deduction is ON
        // or at least one enforced commission rule > 0% is active.
        requiresBalance =
          walletDeductionOn ||
          (this.commissionService.hasAnyActiveRule
            ? await this.commissionService.hasAnyActiveRule(tx)
            : false);
      }
    }
    if (!requiresBalance) return;

    const { availableBalance } = await this.commissionWalletService.getAvailableBalanceInTx(
      driverId,
      tx,
    );
    const available = Number(availableBalance.toString());
    if (available < minOnlineBalance) {
      throw new InsufficientCommissionBalanceOnlineError(minOnlineBalance, available);
    }
  }
  async setOffline(driverId: string, reason = 'DRIVER_REQUESTED'): Promise<DriverOnlineStatus> {
    const { status, requeuedRequestIds } = await this.txManager.execute(async (tx) => {
      const nextStatus = await this.setOfflineInTx(driverId, reason, tx);
      const reqIds = await this.cancelPendingOffersForOfflineDriver(driverId, tx);
      return { status: nextStatus, requeuedRequestIds: reqIds };
    });
    await this.geoService.forgetDriverPosition(driverId);
    if (this.dispatchService && requeuedRequestIds.length > 0) {
      await Promise.allSettled(
        requeuedRequestIds.map((requestId) => this.dispatchService!.dispatchNextBatch(requestId)),
      );
    }
    return status;
  }

  private async cancelPendingOffersForOfflineDriver(
    driverId: string,
    tx: TransactionClient,
  ): Promise<string[]> {
    if (
      !this.rideDispatchRepository ||
      typeof this.rideDispatchRepository.cancelPendingOffersForDriver !== 'function'
    ) {
      return [];
    }
    const cancelled = await this.rideDispatchRepository.cancelPendingOffersForDriver(
      driverId,
      undefined,
      tx,
    );
    for (const offer of cancelled) {
      await this.eventPublisher.publish(
        rideEvent(RIDE_EVENT_CATALOG.DISPATCH_CANCELLED, driverId, {
          dispatchId: offer.id,
          requestId: offer.requestId,
          driverId,
          reason: 'DRIVER_OFFLINE',
        }),
        tx,
      );
    }
    return Array.from(new Set(cancelled.map((offer) => offer.requestId)));
  }

  private async setOfflineInTx(
    driverId: string,
    reason: string,
    tx: TransactionClient,
  ): Promise<DriverOnlineStatus> {
    const driver = await this.driverRepo.lockForUpdate(driverId, tx);
    if (!driver) throw new DriverNotFoundError(driverId);
    const currentStatus = await this.statusRepo.getStatus(driverId, tx);
    if (currentStatus?.status === 'ON_TRIP') {
      throw new DriverOnTripError();
    }
    const activeShift = await this.shiftRepo.findActiveShift(driverId, tx);
    if (activeShift) {
      await this.shiftRepo.endShift(activeShift.id, tx);
    }
    await this.driverRepo.updateAvailability(driverId, false, tx);
    const offlineStatus = await this.statusRepo.updateStatus(
      driverId,
      'OFFLINE',
      { currentShiftId: null },
      tx,
    );
    this.driverMetrics.driverOffline({ driverId, reason });
    await this.eventPublisher.publish(
      driverEvent(DRIVER_EVENT_CATALOG.STATUS_CHANGED, driverId, {
        driverId,
        status: 'OFFLINE',
        reason,
      }),
      tx,
    );
    return offlineStatus;
  }

  async recordHeartbeat(
    driverId: string,
    metadata?: {
      batteryLevel?: number;
      networkType?: string;
    },
  ): Promise<void> {
    const status = await this.statusRepo.getStatus(driverId);
    if (!status || status.status === 'OFFLINE') return;
    await this.statusRepo.updateHeartbeat(driverId, metadata?.batteryLevel, metadata?.networkType);
    this.driverMetrics.heartbeatReceived({ driverId });
  }
  async setSuspended(driverId: string, isSuspended: boolean): Promise<void> {
    await this.txManager.execute((tx) => this.setSuspendedInTransaction(driverId, isSuspended, tx));
    if (isSuspended) await this.forgetPosition(driverId);
  }

  /// `setSuspended` inside the caller's transaction, so the change commits or rolls back
  /// with whatever else the caller writes (its audit row). The caller calls
  /// `forgetPosition` after commit: a rolled-back suspension must not drop the driver.
  async setSuspendedInTransaction(
    driverId: string,
    isSuspended: boolean,
    tx: TransactionClient,
  ): Promise<void> {
    await this.driverRepo.lockForUpdate(driverId, tx);
    await this.driverRepo.setSuspended(driverId, isSuspended, tx);
    if (isSuspended) {
      const currentStatus = await this.statusRepo.getStatus(driverId, tx);
      if (currentStatus && currentStatus.status !== 'OFFLINE') {
        if (currentStatus.status === 'ON_TRIP') {
          // Force offline path is blocked on trip; still mark suspended and
          // leave trip status — eligibility gates will refuse new offers.
        } else {
          const activeShift = await this.shiftRepo.findActiveShift(driverId, tx);
          if (activeShift) {
            await this.shiftRepo.endShift(activeShift.id, tx);
          }
          await this.driverRepo.updateAvailability(driverId, false, tx);
          await this.statusRepo.updateStatus(driverId, 'OFFLINE', { currentShiftId: null }, tx);
          this.driverMetrics.driverOffline({ driverId, reason: 'ADMIN_SUSPENSION' });
          await this.eventPublisher.publish(
            driverEvent(DRIVER_EVENT_CATALOG.STATUS_CHANGED, driverId, {
              driverId,
              status: 'OFFLINE',
              reason: 'ADMIN_SUSPENSION',
            }),
            tx,
          );
        }
      }
      this.driverMetrics.driverSuspended({ driverId });
      await this.eventPublisher.publish(
        driverEvent(DRIVER_EVENT_CATALOG.SUSPENDED, driverId, { driverId }),
        tx,
      );
    } else {
      await this.eventPublisher.publish(
        driverEvent(DRIVER_EVENT_CATALOG.STATUS_CHANGED, driverId, {
          driverId,
          status: 'OFFLINE',
          reason: 'ADMIN_ACTIVATION',
        }),
        tx,
      );
    }
  }

  async forgetPosition(driverId: string): Promise<void> {
    await this.geoService.forgetDriverPosition(driverId);
  }
}
