import { randomUUID } from 'node:crypto';
import { Decimal } from '../types/index.js';
import { DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { LedgerImbalanceError } from '../errors/payment.errors.js';
import type { PaymentLedgerEntry } from '../types';
export interface LedgerItemInput {
  account: string;
  accountRefId?: string | null;
  direction: 'DEBIT' | 'CREDIT';
  amount: Decimal;
  currency?: string;
  referenceType?: string | null;
  referenceId?: string | null;
  description?: string | null;
}
export class LedgerRepository {
  constructor(private readonly db: DatabaseService) {}
  async postGroup(
    items: LedgerItemInput[],
    tx: TransactionClient,
    customGroupUuid?: string,
  ): Promise<PaymentLedgerEntry[]> {
    const totalsByCurrency = new Map<string, { debit: Decimal; credit: Decimal }>();
    for (const item of items) {
      const ccy = item.currency ?? 'INR';
      const entry = totalsByCurrency.get(ccy) ?? { debit: new Decimal(0), credit: new Decimal(0) };
      if (item.direction === 'DEBIT') {
        entry.debit = entry.debit.add(item.amount);
      } else {
        entry.credit = entry.credit.add(item.amount);
      }
      totalsByCurrency.set(ccy, entry);
    }
    for (const { debit, credit } of totalsByCurrency.values()) {
      if (!debit.equals(credit)) {
        throw new LedgerImbalanceError(debit.toNumber(), credit.toNumber());
      }
    }
    const groupUuid = customGroupUuid ?? randomUUID();
    const created: PaymentLedgerEntry[] = [];
    for (const item of items) {
      const entry = await tx.paymentLedgerEntry.create({
        data: {
          entryGroup: groupUuid,
          account: item.account,
          accountRefId: item.accountRefId ?? null,
          direction: item.direction,
          amount: item.amount,
          currency: item.currency ?? 'INR',
          referenceType: item.referenceType ?? null,
          referenceId: item.referenceId ?? null,
          description: item.description ?? null,
        },
      });
      created.push(entry);
    }
    return created;
  }
  async findByGroup(entryGroup: string, tx?: TransactionClient): Promise<PaymentLedgerEntry[]> {
    const client = tx ?? this.db.client;
    return client.paymentLedgerEntry.findMany({
      where: { entryGroup },
      orderBy: { createdAt: 'asc' },
    });
  }
}
