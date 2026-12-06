import type { DatabaseService } from '@core/database';
import { Prisma } from '../../../generated/prisma/index.js';
import { LEDGER_ACCOUNTS } from '@modules/payments/constants/payment.constants.js';
import { InsufficientAvailableBalanceDueToReservationsError } from '@modules/payments/errors/payment.errors.js';
import { CommissionWalletRepository } from '@modules/payments/repositories/commission-wallet.repository.js';
import { LedgerService } from '@modules/payments/services/ledger/ledger.service.js';
import { Decimal } from '@modules/payments/types/index.js';
import { lockForAudit, recordAdminAction, type AuditActor } from '../audit/index.js';
import { FinanceAdminError, FinanceNotFoundError } from './finance.errors.js';

export type WalletAdjustmentDirection = 'CREDIT' | 'DEBIT';

export interface CommissionWalletAdjustmentResult {
  walletId: string;
  driverId: string;
  transactionId: string;
  direction: WalletAdjustmentDirection;
  amount: number;
  previousBalance: number;
  balance: number;
  createdAt: string;
}

export async function executeCommissionWalletAdminAdjustment(params: {
  databaseService: DatabaseService;
  commissionWalletRepository: CommissionWalletRepository;
  ledgerService?: LedgerService | undefined;
  driverId: string;
  direction: WalletAdjustmentDirection;
  amount: number;
  reason: string;
  actor: AuditActor;
}): Promise<CommissionWalletAdjustmentResult> {
  const {
    databaseService,
    commissionWalletRepository,
    ledgerService,
    driverId,
    direction,
    amount,
    reason,
    actor,
  } = params;

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new FinanceAdminError(
      'Adjustment amount must be greater than zero',
      'FINANCE_VALIDATION',
      400,
    );
  }
  const cleanReason = reason.trim();
  if (cleanReason.length < 3) {
    throw new FinanceAdminError(
      'Adjustment reason must be at least 3 characters',
      'FINANCE_VALIDATION',
      400,
    );
  }

  const amountDec = new Decimal(amount).toDecimalPlaces(2);
  if (amountDec.lte(0)) {
    throw new FinanceAdminError(
      'Adjustment amount must be at least 0.01',
      'FINANCE_VALIDATION',
      400,
    );
  }

  return databaseService.transactionManager.execute(async (tx) => {
    await lockForAudit(tx, 'drivers', driverId);
    const driver = await tx.driver.findFirst({
      where: { id: driverId, deletedAt: null },
      select: { id: true },
    });
    if (!driver) {
      throw new FinanceNotFoundError(`Driver '${driverId}' was not found`);
    }

    await commissionWalletRepository.getOrCreateWallet(driverId, tx);
    const wallet = await commissionWalletRepository.lockForUpdate(driverId, tx);
    if (!wallet) {
      throw new FinanceAdminError(
        'Commission wallet could not be locked',
        'WALLET_LOCK_FAILED',
        500,
      );
    }

    const previousBalance = new Prisma.Decimal(wallet.balance);
    let newBalance: Prisma.Decimal;
    let txnType: 'ADMIN_CREDIT' | 'ADMIN_DEBIT';
    let signedAmount: Decimal;
    let ledgerRefType: string;

    if (direction === 'DEBIT') {
      const reserved = await commissionWalletRepository.sumActiveReservations(driverId, tx);
      const available = new Decimal(previousBalance.toString()).sub(reserved);
      if (available.lt(amountDec)) {
        throw new InsufficientAvailableBalanceDueToReservationsError(
          amountDec.toFixed(2),
          Decimal.max(0, available).toFixed(2),
          reserved.toFixed(2),
        );
      }
      newBalance = previousBalance.sub(amountDec);
      txnType = 'ADMIN_DEBIT';
      signedAmount = amountDec.neg();
      ledgerRefType = 'COMMISSION_WALLET_ADMIN_DEBIT';
    } else {
      newBalance = previousBalance.add(amountDec);
      txnType = 'ADMIN_CREDIT';
      signedAmount = amountDec;
      ledgerRefType = 'COMMISSION_WALLET_ADMIN_CREDIT';
    }

    const walletTxn = await commissionWalletRepository.recordTransaction(
      {
        walletId: wallet.id,
        driverId,
        txnType,
        amount: signedAmount,
        balanceAfter: new Decimal(newBalance.toString()),
        referenceType: 'ADMIN_ADJUSTMENT',
        description: cleanReason,
      },
      tx,
    );
    await commissionWalletRepository.updateBalance(
      wallet.id,
      new Decimal(newBalance.toString()),
      tx,
    );

    if (ledgerService) {
      const ledgerItems =
        direction === 'CREDIT'
          ? [
              {
                account: LEDGER_ACCOUNTS.ADMIN_ADJUSTMENT_CLEARING,
                direction: 'DEBIT' as const,
                amount: amountDec,
                referenceType: ledgerRefType,
                referenceId: walletTxn.id,
                description: `Admin commission wallet credit for driver ${driverId}`,
              },
              {
                account: LEDGER_ACCOUNTS.DRIVER_COMMISSION_WALLET,
                accountRefId: driverId,
                direction: 'CREDIT' as const,
                amount: amountDec,
                referenceType: ledgerRefType,
                referenceId: walletTxn.id,
                description: cleanReason,
              },
            ]
          : [
              {
                account: LEDGER_ACCOUNTS.DRIVER_COMMISSION_WALLET,
                accountRefId: driverId,
                direction: 'DEBIT' as const,
                amount: amountDec,
                referenceType: ledgerRefType,
                referenceId: walletTxn.id,
                description: cleanReason,
              },
              {
                account: LEDGER_ACCOUNTS.ADMIN_ADJUSTMENT_CLEARING,
                direction: 'CREDIT' as const,
                amount: amountDec,
                referenceType: ledgerRefType,
                referenceId: walletTxn.id,
                description: `Admin commission wallet debit for driver ${driverId}`,
              },
            ];
      await ledgerService.postTransactionGroup(ledgerItems, tx);
    }

    await recordAdminAction(tx, {
      ...actor,
      action: 'UPDATE',
      entityType: 'driver_wallet',
      entityId: wallet.id,
      summary:
        direction === 'CREDIT'
          ? `Admin credited ₹${amountDec.toFixed(2)} to driver commission wallet`
          : `Admin debited ₹${amountDec.toFixed(2)} from driver commission wallet`,
      before: { balance: Number(previousBalance) },
      after: {
        direction,
        amount: amountDec.toNumber(),
        balance: Number(newBalance),
        reason: cleanReason,
      },
      notes: cleanReason,
      result: 'SUCCESS',
    });

    return {
      walletId: wallet.id,
      driverId,
      transactionId: walletTxn.id,
      direction,
      amount: amountDec.toNumber(),
      previousBalance: Number(previousBalance),
      balance: Number(newBalance),
      createdAt: walletTxn.createdAt.toISOString(),
    };
  });
}
