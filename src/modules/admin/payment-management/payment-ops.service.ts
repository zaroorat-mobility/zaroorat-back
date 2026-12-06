import { Prisma } from '../../../generated/prisma/index.js';
import type { DatabaseService, TransactionManager } from '@core/database';
import { recordAdminAction, type AuditActor } from '../audit/index.js';
import { FinanceAdminError, FinanceNotFoundError } from './finance.errors.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AdminPaymentOpsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly txManager: TransactionManager,
  ) {}

  private get client() {
    return this.databaseService.client;
  }

  async lookupPayments(q: string) {
    const query = q.trim();
    const orClauses: Prisma.PaymentIntentWhereInput[] = [
      { gatewayIntentId: query },
      { idempotencyKey: query },
      { transactions: { some: { gatewayTxnId: query } } },
    ];
    if (UUID_PATTERN.test(query)) {
      const driver = await this.client.driver.findUnique({
        where: { id: query },
        select: { userId: true },
      });
      orClauses.push({ id: query }, { userId: driver?.userId ?? query });
    }

    return this.client.paymentIntent.findMany({
      where: { OR: orClauses },
      include: {
        transactions: { orderBy: { createdAt: 'asc' } },
        events: { orderBy: { createdAt: 'asc' } },
        reviewCases: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
  }

  async listReconciliationRuns(query: {
    job?: string | undefined;
    status?: string | undefined;
    page: number;
    limit: number;
  }) {
    const where: Prisma.PaymentReconciliationRunWhereInput = {};
    if (query.job) where.job = query.job;
    if (query.status) where.status = query.status;

    const [rows, totalCount] = await Promise.all([
      this.client.paymentReconciliationRun.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.client.paymentReconciliationRun.count({ where }),
    ]);

    return {
      data: rows,
      meta: {
        page: query.page,
        limit: query.limit,
        totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
      },
    };
  }

  async listDeadLetters(query: { page: number; limit: number }) {
    const where: Prisma.OutboxEventWhereInput = { status: 'FAILED' };
    const [rows, totalCount] = await Promise.all([
      this.client.outboxEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.client.outboxEvent.count({ where }),
    ]);

    return {
      data: rows,
      meta: {
        page: query.page,
        limit: query.limit,
        totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
      },
    };
  }

  async requeueDeadLetter(eventId: string, actor: AuditActor) {
    return this.txManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string; status: string }[]>`
        SELECT "id", "status" FROM "outbox_events" WHERE "id" = ${eventId}::uuid FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new FinanceNotFoundError(`Outbox event '${eventId}' was not found`);
      }
      if (locked[0]!.status === 'PUBLISHED') {
        throw new FinanceAdminError(
          'Outbox event has already been published',
          'OUTBOX_EVENT_ALREADY_PUBLISHED',
          409,
        );
      }

      const updated = await tx.outboxEvent.update({
        where: { id: eventId },
        data: {
          status: 'PENDING',
          retries: 0,
          nextAttemptAt: new Date(),
          lastError: null,
          claimedAt: null,
          claimToken: null,
        },
      });

      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'outbox_event',
        entityId: eventId,
        summary: `Requeued dead-letter outbox event ${updated.eventType}`,
        before: { status: locked[0]!.status },
        after: { status: 'PENDING' },
        result: 'SUCCESS',
      });

      return updated;
    });
  }
}
