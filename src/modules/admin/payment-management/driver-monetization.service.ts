import { DatabaseService } from '@core/database';
import { paymentConfig } from '@config';
import type { Prisma } from '../../../generated/prisma/index.js';
import { CommissionWalletService } from '@modules/payments/services/commission-wallet/commission-wallet.service.js';
import { CommissionWalletRepository } from '@modules/payments/repositories/commission-wallet.repository.js';
import { WalletRechargeOptionRepository } from '@modules/payments/repositories/wallet-recharge-option.repository.js';
import { LedgerService } from '@modules/payments/services/ledger/ledger.service.js';
import { Decimal } from '@modules/payments/types/index.js';
import { SubscriptionPlanRepository } from '@modules/subscriptions/repositories/subscription-plan.repository.js';
import { recordAdminAction, type AuditActor } from '../audit/index.js';
import {
  executeCommissionWalletAdminAdjustment,
  type WalletAdjustmentDirection,
} from './commission-wallet-adjustment.helper.js';
import { FinanceAdminError, FinanceConflictError, FinanceNotFoundError } from './finance.errors.js';

/// Admin views and financial controls for the two ways a driver pays the platform:
/// the prepaid commission wallet and subscriptions. Balances and totals come straight
/// from the wallet row and the append-only transaction table; mutations are strictly
/// transactional, audited, and double-entry posted.

const toNum = (v: { toString(): string } | null | undefined) =>
  v == null ? 0 : Number(v.toString());

function displayName(user: {
  phoneNumber: string;
  profile?: { firstName: string | null; lastName: string | null } | null;
}): string {
  const name = [user.profile?.firstName, user.profile?.lastName].filter(Boolean).join(' ');
  return name || user.phoneNumber;
}

export interface MonetizationPageQuery {
  page: number;
  limit: number;
}

export class AdminDriverMonetizationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly commissionWalletService: CommissionWalletService,
    private readonly commissionWalletRepository: CommissionWalletRepository,
    private readonly ledgerService: LedgerService,
    private readonly rechargeOptionRepository: WalletRechargeOptionRepository,
    private readonly subscriptionPlanRepository: SubscriptionPlanRepository,
  ) {}

  async listCommissionWallets(
    query: MonetizationPageQuery & { search?: string | undefined; status?: string | undefined },
  ) {
    const client = this.databaseService.client;
    const andClauses: Prisma.DriverCommissionWalletWhereInput[] = [];
    if (query.search) {
      andClauses.push({
        driver: {
          OR: [
            { driverCode: { contains: query.search, mode: 'insensitive' } },
            { user: { phoneNumber: { contains: query.search } } },
            { user: { profile: { firstName: { contains: query.search, mode: 'insensitive' } } } },
            { user: { profile: { lastName: { contains: query.search, mode: 'insensitive' } } } },
          ],
        },
      });
    }
    if (query.status === 'blocked') {
      andClauses.push({ balance: { lte: 0 } });
    } else if (query.status === 'active') {
      andClauses.push({ balance: { gt: 0 } });
    } else if (query.status === 'holds') {
      andClauses.push({
        driver: {
          walletReservations: { some: { status: 'ACTIVE' } },
        },
      });
    }
    const where: Prisma.DriverCommissionWalletWhereInput =
      andClauses.length > 0 ? { AND: andClauses } : {};
    const [totalCount, wallets] = await Promise.all([
      client.driverCommissionWallet.count({ where }),
      client.driverCommissionWallet.findMany({
        where,
        orderBy: [{ lastTransactionAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: {
          driver: {
            select: {
              id: true,
              driverCode: true,
              paymentModel: true,
              pendingPaymentModel: true,
              user: {
                select: {
                  phoneNumber: true,
                  profile: { select: { firstName: true, lastName: true } },
                },
              },
            },
          },
        },
      }),
    ]);

    // One aggregate for transactions + active reservations for the page, not one per driver.
    const driverIds = wallets.map((w) => w.driverId);
    const [sums, activeReservations] = driverIds.length
      ? await Promise.all([
          client.driverCommissionWalletTransaction.groupBy({
            by: ['driverId', 'txnType'],
            where: { driverId: { in: driverIds } },
            _sum: { amount: true },
          }),
          client.driverWalletReservation.groupBy({
            by: ['driverId'],
            where: { driverId: { in: driverIds }, status: 'ACTIVE' },
            _sum: { totalReservedAmount: true },
          }),
        ])
      : [[], []];
    const sumOf = (driverId: string, types: string[]) =>
      sums
        .filter((row) => row.driverId === driverId && types.includes(row.txnType))
        .reduce((acc, row) => acc + toNum(row._sum.amount), 0);
    const reservedOf = (driverId: string) =>
      toNum(activeReservations.find((r) => r.driverId === driverId)?._sum.totalReservedAmount);

    return {
      data: wallets.map((w) => {
        const balance = toNum(w.balance);
        const reservedBalance = reservedOf(w.driverId);
        const availableBalance = Math.max(0, Math.round((balance - reservedBalance) * 100) / 100);
        return {
          driverId: w.driverId,
          driverCode: w.driver.driverCode,
          driverName: displayName(w.driver.user),
          paymentModel: w.driver.paymentModel,
          pendingPaymentModel: w.driver.pendingPaymentModel,
          balance,
          reservedBalance,
          availableBalance,
          currency: w.currency,
          lastTransactionAt: w.lastTransactionAt?.toISOString() ?? null,
          totals: {
            recharged: sumOf(w.driverId, ['MANUAL_RECHARGE']),
            // Stored as negative amounts on RIDE_COMMISSION rows; reported as a positive total.
            commissionDeducted: Math.abs(sumOf(w.driverId, ['RIDE_COMMISSION'])),
            gstRecovered: Math.abs(sumOf(w.driverId, ['RIDE_GST_RECOVERY', 'GST_RECOVERY'])),
            refunded: Math.abs(sumOf(w.driverId, ['REFUND', 'REFUND_REVERSAL'])),
            adminCredited: sumOf(w.driverId, ['ADMIN_CREDIT']),
            adminDebited: Math.abs(sumOf(w.driverId, ['ADMIN_DEBIT'])),
          },
          // The only approved eligibility rule is per ride (available balance ≥ that ride's commission).
          // A zero available balance covers no ride that carries a commission; no fixed threshold exists.
          canCoverCommission: availableBalance > 0,
        };
      }),
      meta: {
        currentPage: query.page,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
        pageSize: query.limit,
        totalCount,
      },
    };
  }

  async adjustCommissionWallet(
    driverId: string,
    input: { direction: WalletAdjustmentDirection; amount: number; reason: string },
    actor: AuditActor,
  ) {
    return executeCommissionWalletAdminAdjustment({
      databaseService: this.databaseService,
      commissionWalletRepository: this.commissionWalletRepository,
      ledgerService: this.ledgerService,
      driverId,
      direction: input.direction,
      amount: input.amount,
      reason: input.reason,
      actor,
    });
  }

  async listDriverReservations(driverId: string) {
    const rows = await this.databaseService.client.driverWalletReservation.findMany({
      where: { driverId },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 50,
      include: {
        ride: {
          select: {
            id: true,
            rideCode: true,
            status: true,
            completedAt: true,
            cancelledAt: true,
          },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      rideId: r.rideId,
      rideCode: r.ride.rideCode,
      rideStatus: r.ride.status,
      commissionAmount: toNum(r.commissionAmount),
      gstRecoveryAmount: toNum(r.gstRecoveryAmount),
      totalReservedAmount: toNum(r.totalReservedAmount),
      revision: r.revision,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
    }));
  }

  async releaseStaleDriverReservation(
    driverId: string,
    rideId: string,
    reason: string,
    actor: AuditActor,
  ) {
    const cleanReason = reason.trim();
    if (cleanReason.length < 3) {
      throw new FinanceAdminError(
        'A release reason of at least 3 characters is required',
        'FINANCE_VALIDATION',
        400,
      );
    }

    return this.databaseService.transactionManager.execute(async (tx) => {
      const locked = await this.commissionWalletRepository.lockReservationForUpdate(rideId, tx);
      if (!locked || locked.driverId !== driverId) {
        throw new FinanceNotFoundError(`Wallet reservation for ride '${rideId}' was not found`);
      }
      if (locked.status !== 'ACTIVE') {
        throw new FinanceConflictError(`Reservation is already ${locked.status}`);
      }

      const ride = await tx.ride.findUnique({
        where: { id: rideId },
        select: { id: true, status: true, rideCode: true },
      });
      if (!ride) {
        throw new FinanceNotFoundError(`Ride '${rideId}' was not found`);
      }

      const cancelledStatuses = [
        'CANCELLED_BY_CUSTOMER',
        'CANCELLED_BY_DRIVER',
        'CANCELLED_BY_SYSTEM',
      ];
      if (ride.status === 'COMPLETED') {
        const steps = await tx.rideSettlementStep.findMany({
          where: { rideId },
          select: { stepType: true, status: true },
        });
        const settledCommission = steps.some(
          (s) =>
            s.stepType === 'COMMISSION_DEBIT' &&
            [
              'POSTED',
              'FAILED_INSUFFICIENT_BALANCE',
              'WAIVED',
              'SKIPPED_DISABLED',
              'SKIPPED_GRANDFATHERED_SUBSCRIPTION',
              'SKIPPED_DRIVER_LIABLE',
            ].includes(s.status),
        );
        if (!settledCommission) {
          throw new FinanceConflictError(
            'Completed ride has no recorded settlement step; inspect reconciliation before releasing hold',
          );
        }
      } else if (!cancelledStatuses.includes(ride.status)) {
        throw new FinanceConflictError(
          `Cannot release hold while ride is still active (${ride.status})`,
        );
      }

      const resolvedCount = await this.commissionWalletRepository.resolveReservation(
        rideId,
        'RELEASED',
        tx,
      );
      if (resolvedCount === 0) {
        throw new FinanceConflictError('Reservation was already resolved by another operation');
      }

      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'driver_wallet_reservation',
        entityId: locked.id,
        summary: `Released stale commission wallet hold of ₹${toNum(locked.totalReservedAmount).toFixed(2)} for ride ${ride.rideCode}`,
        before: { status: locked.status, totalReservedAmount: toNum(locked.totalReservedAmount) },
        after: { status: 'RELEASED', rideStatus: ride.status, reason: cleanReason },
        notes: cleanReason,
        result: 'SUCCESS',
      });

      return {
        id: locked.id,
        rideId,
        driverId,
        status: 'RELEASED' as const,
        releasedAmount: toNum(locked.totalReservedAmount),
      };
    });
  }

  async listRechargeOptions() {
    const rows = await this.rechargeOptionRepository.listAll();
    return {
      data: rows.map((o) => ({
        id: o.id,
        amount: toNum(o.amount),
        label: o.label,
        sortOrder: o.sortOrder,
        status: o.status,
        createdAt: o.createdAt.toISOString(),
        updatedAt: o.updatedAt.toISOString(),
      })),
      bounds: {
        minRecharge: paymentConfig.commissionWalletMinRecharge,
        maxRecharge: paymentConfig.commissionWalletMaxRecharge,
      },
    };
  }

  async createRechargeOption(
    input: { amount: number; label?: string | null; sortOrder?: number },
    actor: AuditActor,
  ) {
    if (
      input.amount < paymentConfig.commissionWalletMinRecharge ||
      input.amount > paymentConfig.commissionWalletMaxRecharge
    ) {
      throw new FinanceAdminError(
        `Amount must be between ₹${paymentConfig.commissionWalletMinRecharge} and ₹${paymentConfig.commissionWalletMaxRecharge}`,
        'FINANCE_VALIDATION',
        422,
      );
    }

    return this.databaseService.transactionManager.execute(async (tx) => {
      const created = await this.rechargeOptionRepository.create(
        {
          amount: new Decimal(input.amount).toDecimalPlaces(2),
          label: input.label ?? null,
          sortOrder: input.sortOrder ?? 0,
        },
        tx,
      );
      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'wallet_recharge_option',
        entityId: created.id,
        summary: `Created ₹${toNum(created.amount)} commission wallet recharge pack`,
        after: {
          amount: toNum(created.amount),
          label: created.label,
          sortOrder: created.sortOrder,
          status: created.status,
        },
        result: 'SUCCESS',
      });
      return {
        id: created.id,
        amount: toNum(created.amount),
        label: created.label,
        sortOrder: created.sortOrder,
        status: created.status,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      };
    });
  }

  async updateRechargeOption(
    id: string,
    input: { amount?: number; label?: string | null; sortOrder?: number },
    actor: AuditActor,
  ) {
    if (
      input.amount !== undefined &&
      (input.amount < paymentConfig.commissionWalletMinRecharge ||
        input.amount > paymentConfig.commissionWalletMaxRecharge)
    ) {
      throw new FinanceAdminError(
        `Amount must be between ₹${paymentConfig.commissionWalletMinRecharge} and ₹${paymentConfig.commissionWalletMaxRecharge}`,
        'FINANCE_VALIDATION',
        422,
      );
    }

    return this.databaseService.transactionManager.execute(async (tx) => {
      const existing = await this.rechargeOptionRepository.findById(id, tx);
      if (!existing) throw new FinanceNotFoundError(`Recharge pack '${id}' was not found`);
      const updated = await this.rechargeOptionRepository.update(
        id,
        {
          ...(input.amount !== undefined
            ? { amount: new Decimal(input.amount).toDecimalPlaces(2) }
            : {}),
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        },
        tx,
      );
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'wallet_recharge_option',
        entityId: updated.id,
        summary: `Updated ₹${toNum(updated.amount)} commission wallet recharge pack`,
        before: {
          amount: toNum(existing.amount),
          label: existing.label,
          sortOrder: existing.sortOrder,
        },
        after: {
          amount: toNum(updated.amount),
          label: updated.label,
          sortOrder: updated.sortOrder,
        },
        result: 'SUCCESS',
      });
      return {
        id: updated.id,
        amount: toNum(updated.amount),
        label: updated.label,
        sortOrder: updated.sortOrder,
        status: updated.status,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  async setRechargeOptionStatus(id: string, status: 'ACTIVE' | 'INACTIVE', actor: AuditActor) {
    return this.databaseService.transactionManager.execute(async (tx) => {
      const existing = await this.rechargeOptionRepository.findById(id, tx);
      if (!existing) throw new FinanceNotFoundError(`Recharge pack '${id}' was not found`);
      const updated = await this.rechargeOptionRepository.setStatus(id, status, tx);
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'wallet_recharge_option',
        entityId: updated.id,
        summary: `Marked ₹${toNum(updated.amount)} recharge pack ${status}`,
        before: { status: existing.status },
        after: { status: updated.status },
        result: 'SUCCESS',
      });
      return {
        id: updated.id,
        amount: toNum(updated.amount),
        label: updated.label,
        sortOrder: updated.sortOrder,
        status: updated.status,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  async createSubscriptionPlan(
    input: { name: string; billingPeriod: 'DAILY' | 'WEEKLY' | 'MONTHLY'; price: number },
    actor: AuditActor,
  ) {
    return this.databaseService.transactionManager.execute(async (tx) => {
      const created = await this.subscriptionPlanRepository.create(
        {
          name: input.name.trim(),
          billingPeriod: input.billingPeriod,
          price: new Decimal(input.price).toDecimalPlaces(2),
          currency: 'INR',
        },
        tx,
      );
      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'subscription_plan',
        entityId: created.id,
        summary: `Created ${created.billingPeriod} subscription plan "${created.name}" at ₹${toNum(created.price)}`,
        after: {
          name: created.name,
          billingPeriod: created.billingPeriod,
          price: toNum(created.price),
          status: created.status,
        },
        result: 'SUCCESS',
      });
      return {
        id: created.id,
        name: created.name,
        billingPeriod: created.billingPeriod,
        price: toNum(created.price),
        currency: created.currency,
        status: created.status,
        activeSubscribers: 0,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      };
    });
  }

  async updateSubscriptionPlan(
    id: string,
    input: { name?: string; billingPeriod?: 'DAILY' | 'WEEKLY' | 'MONTHLY'; price?: number },
    actor: AuditActor,
  ) {
    return this.databaseService.transactionManager.execute(async (tx) => {
      const existing = await this.subscriptionPlanRepository.findById(id, tx);
      if (!existing) throw new FinanceNotFoundError(`Subscription plan '${id}' was not found`);
      const activeCount = await tx.driverSubscription.count({
        where: { planId: id, status: 'ACTIVE' },
      });
      if (
        input.billingPeriod !== undefined &&
        input.billingPeriod !== existing.billingPeriod &&
        activeCount > 0
      ) {
        throw new FinanceConflictError(
          `Cannot change billing period while ${activeCount} driver subscription(s) are active on this plan`,
        );
      }
      const updated = await this.subscriptionPlanRepository.update(
        id,
        {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.billingPeriod !== undefined ? { billingPeriod: input.billingPeriod } : {}),
          ...(input.price !== undefined
            ? { price: new Decimal(input.price).toDecimalPlaces(2) }
            : {}),
        },
        tx,
      );
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'subscription_plan',
        entityId: updated.id,
        summary: `Updated subscription plan "${updated.name}"`,
        before: {
          name: existing.name,
          billingPeriod: existing.billingPeriod,
          price: toNum(existing.price),
        },
        after: {
          name: updated.name,
          billingPeriod: updated.billingPeriod,
          price: toNum(updated.price),
        },
        result: 'SUCCESS',
      });
      return {
        id: updated.id,
        name: updated.name,
        billingPeriod: updated.billingPeriod,
        price: toNum(updated.price),
        currency: updated.currency,
        status: updated.status,
        activeSubscribers: activeCount,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  async setSubscriptionPlanStatus(id: string, status: 'ACTIVE' | 'INACTIVE', actor: AuditActor) {
    return this.databaseService.transactionManager.execute(async (tx) => {
      const existing = await this.subscriptionPlanRepository.findById(id, tx);
      if (!existing) throw new FinanceNotFoundError(`Subscription plan '${id}' was not found`);
      const [updated, activeCount] = await Promise.all([
        this.subscriptionPlanRepository.setStatus(id, status, tx),
        tx.driverSubscription.count({ where: { planId: id, status: 'ACTIVE' } }),
      ]);
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'subscription_plan',
        entityId: updated.id,
        summary: `Marked subscription plan "${updated.name}" ${status}`,
        before: { status: existing.status },
        after: { status: updated.status },
        result: 'SUCCESS',
      });
      return {
        id: updated.id,
        name: updated.name,
        billingPeriod: updated.billingPeriod,
        price: toNum(updated.price),
        currency: updated.currency,
        status: updated.status,
        activeSubscribers: activeCount,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  async listCommissionWalletTransactions(driverId: string, limit: number) {
    const rows = await this.commissionWalletService.listTransactions(driverId, limit);
    return rows.map((t) => ({
      id: t.id,
      txnType: t.txnType,
      amount: toNum(t.amount),
      balanceAfter: toNum(t.balanceAfter),
      referenceType: t.referenceType,
      referenceId: t.referenceId,
      description: t.description,
      rideId: t.rideId,
      ride: t.ride ?? null,
      createdAt: t.createdAt.toISOString(),
    }));
  }

  async listSubscriptionPlans() {
    const client = this.databaseService.client;
    const [plans, active] = await Promise.all([
      client.subscriptionPlan.findMany({ orderBy: [{ status: 'asc' }, { createdAt: 'desc' }] }),
      client.driverSubscription.groupBy({
        by: ['planId'],
        where: { status: 'ACTIVE' },
        _count: { _all: true },
      }),
    ]);
    return plans.map((p) => ({
      id: p.id,
      name: p.name,
      billingPeriod: p.billingPeriod,
      price: toNum(p.price),
      currency: p.currency,
      status: p.status,
      activeSubscribers: active.find((a) => a.planId === p.id)?._count._all ?? 0,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    }));
  }

  async listDriverSubscriptions(query: MonetizationPageQuery & { status?: string | undefined }) {
    const client = this.databaseService.client;
    const where: Prisma.DriverSubscriptionWhereInput = query.status ? { status: query.status } : {};
    const [totalCount, rows] = await Promise.all([
      client.driverSubscription.count({ where }),
      client.driverSubscription.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: {
          plan: true,
          driver: {
            select: {
              driverCode: true,
              user: {
                select: {
                  phoneNumber: true,
                  profile: { select: { firstName: true, lastName: true } },
                },
              },
            },
          },
        },
      }),
    ]);
    const intentIds = rows.map((r) => r.paymentIntentId).filter((id): id is string => Boolean(id));
    const pendingPlanIds = rows
      .map((r) => r.pendingPlanId)
      .filter((id): id is string => Boolean(id));
    const [intents, pendingPlans] = await Promise.all([
      intentIds.length
        ? client.paymentIntent.findMany({
            where: { id: { in: intentIds } },
            select: { id: true, amount: true },
          })
        : [],
      pendingPlanIds.length
        ? client.subscriptionPlan.findMany({
            where: { id: { in: pendingPlanIds } },
            select: { id: true, name: true },
          })
        : [],
    ]);
    return {
      data: rows.map((r) => {
        const intent = intents.find((i) => i.id === r.paymentIntentId);
        return {
          id: r.id,
          driverId: r.driverId,
          driverCode: r.driver.driverCode,
          driverName: displayName(r.driver.user),
          planId: r.planId,
          planName: r.plan.name,
          billingPeriod: r.plan.billingPeriod,
          paidAmount: intent ? toNum(intent.amount) : null,
          currentPlanPrice: toNum(r.plan.price),
          currency: r.plan.currency,
          status: r.status,
          paymentStatus: r.paymentStatus,
          startDate: r.startDate?.toISOString() ?? null,
          expiryDate: r.expiryDate?.toISOString() ?? null,
          autoRenew: r.autoRenew,
          cancelRequested: r.cancelRequested,
          pendingPlanName: pendingPlans.find((p) => p.id === r.pendingPlanId)?.name ?? null,
          paymentIntentId: r.paymentIntentId,
          createdAt: r.createdAt.toISOString(),
        };
      }),
      meta: {
        currentPage: query.page,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
        pageSize: query.limit,
        totalCount,
      },
    };
  }
}
