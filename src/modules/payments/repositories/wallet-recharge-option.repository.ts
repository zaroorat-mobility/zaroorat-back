import { Decimal } from '../types/index.js';
import { DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import type { WalletRechargeOption } from '../types';

/// spec.md FR-008b — company-configurable predefined recharge amounts.
export class WalletRechargeOptionRepository {
  constructor(private readonly db: DatabaseService) {}

  async listActive(tx?: TransactionClient): Promise<WalletRechargeOption[]> {
    const client = tx ?? this.db.client;
    return client.walletRechargeOption.findMany({
      where: { status: 'ACTIVE' },
      orderBy: { sortOrder: 'asc' },
    });
  }

  async listAll(tx?: TransactionClient): Promise<WalletRechargeOption[]> {
    const client = tx ?? this.db.client;
    return client.walletRechargeOption.findMany({
      orderBy: [{ sortOrder: 'asc' }, { amount: 'asc' }],
    });
  }

  async findById(id: string, tx?: TransactionClient): Promise<WalletRechargeOption | null> {
    const client = tx ?? this.db.client;
    return client.walletRechargeOption.findUnique({ where: { id } });
  }

  async create(
    data: { amount: Decimal; label?: string | null; sortOrder?: number },
    tx?: TransactionClient,
  ): Promise<WalletRechargeOption> {
    const client = tx ?? this.db.client;
    return client.walletRechargeOption.create({
      data: {
        amount: data.amount,
        label: data.label ?? null,
        sortOrder: data.sortOrder ?? 0,
        status: 'ACTIVE',
      },
    });
  }

  async update(
    id: string,
    data: {
      amount?: Decimal;
      label?: string | null;
      sortOrder?: number;
      status?: 'ACTIVE' | 'INACTIVE';
    },
    tx?: TransactionClient,
  ): Promise<WalletRechargeOption> {
    const client = tx ?? this.db.client;
    return client.walletRechargeOption.update({
      where: { id },
      data: {
        ...(data.amount !== undefined ? { amount: data.amount } : {}),
        ...(data.label !== undefined ? { label: data.label } : {}),
        ...(data.sortOrder !== undefined ? { sortOrder: data.sortOrder } : {}),
        ...(data.status !== undefined ? { status: data.status } : {}),
      },
    });
  }

  async setStatus(
    id: string,
    status: 'ACTIVE' | 'INACTIVE',
    tx?: TransactionClient,
  ): Promise<WalletRechargeOption> {
    const client = tx ?? this.db.client;
    return client.walletRechargeOption.update({ where: { id }, data: { status } });
  }
}
