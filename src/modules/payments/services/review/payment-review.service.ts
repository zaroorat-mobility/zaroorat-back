import { DatabaseService, TransactionManager } from '@core/database';
import { recordAdminAction, type AuditActor } from '@modules/admin/audit/index.js';
import { IntentRepository } from '../../repositories/intent.repository.js';
import { IntentService } from '../intent/intent.service.js';
import { RefundService } from '../refund/refund.service.js';
import {
  ReviewActionInvalidError,
  ReviewCaseAlreadyResolvedError,
  ReviewCaseNotFoundError,
  ReviewCreditNotAllowedError,
} from '../../errors/payment.errors.js';
import { Decimal, type Refund } from '../../types/index.js';

export type ReviewResolutionAction = 'CREDIT' | 'REFUND' | 'NO_ACTION';

const SUSPENSE_HELD_KINDS = new Set([
  'AMOUNT_MISMATCH',
  'CURRENCY_MISMATCH',
  'MULTIPLE_CAPTURES',
  'UNMATCHED_CAPTURE',
  'UNKNOWN_ORDER',
]);

export class PaymentReviewService {
  constructor(
    private readonly db: DatabaseService,
    private readonly txManager: TransactionManager,
    private readonly intentRepo: IntentRepository,
    private readonly intentService: IntentService,
    private readonly refundService: RefundService,
  ) {}

  async listCases(query: {
    status?: string | undefined;
    kind?: string | undefined;
    page: number;
    limit: number;
  }) {
    const where: Record<string, unknown> = {};
    if (query.status && query.status !== 'all') where.status = query.status;
    if (query.kind) where.kind = query.kind;

    const [rows, totalCount] = await Promise.all([
      this.db.client.paymentReviewCase.findMany({
        where,
        include: {
          intent: {
            select: {
              id: true,
              userId: true,
              amount: true,
              currency: true,
              status: true,
              purpose: true,
              gatewayIntentId: true,
            },
          },
          refund: {
            select: {
              id: true,
              status: true,
              amount: true,
              gatewayRefundId: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.db.client.paymentReviewCase.count({ where }),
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

  async getCase(id: string) {
    const row = await this.db.client.paymentReviewCase.findUnique({
      where: { id },
      include: {
        intent: {
          include: {
            transactions: { orderBy: { createdAt: 'asc' } },
            events: { orderBy: { createdAt: 'asc' } },
          },
        },
        paymentTransaction: true,
        refund: true,
      },
    });
    if (!row) throw new ReviewCaseNotFoundError(id);
    return row;
  }

  /// Finance resolution of a held/flagged payment review case (UD-1a & UD-2a).
  /// - CREDIT: only when observed >= expected, INR, hold row exists, and NOT MULTIPLE_CAPTURES.
  ///   Credits exact intent amount, releases PAYMENT_SUSPENSE, and auto-refunds any excess.
  /// - REFUND: reserves full held amount from PAYMENT_SUSPENSE and dispatches refund outside TX.
  /// - NO_ACTION: closes non-suspense informational cases (PAYMENT_ID_REUSED, ORDER_MISMATCH, EXTERNAL_REFUND).
  async resolveCase(
    id: string,
    input: { resolution: ReviewResolutionAction; note: string },
    actor: AuditActor,
  ) {
    let pendingDispatch: Refund | null = null;

    await this.txManager.execute(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "payment_review_cases" WHERE "id" = ${id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) throw new ReviewCaseNotFoundError(id);

      const c = await tx.paymentReviewCase.findUniqueOrThrow({ where: { id } });
      if (c.status !== 'OPEN') {
        throw new ReviewCaseAlreadyResolvedError(c.id, c.status);
      }

      const now = new Date();
      if (input.resolution === 'CREDIT') {
        if (c.kind === 'MULTIPLE_CAPTURES') {
          throw new ReviewCreditNotAllowedError(
            'Duplicate captures on an already-credited intent cannot be credited; issue a REFUND instead',
          );
        }
        if (!c.intentId || !c.paymentTransactionId) {
          throw new ReviewCreditNotAllowedError(
            `Review case kind '${c.kind}' has no held intent transaction to credit`,
          );
        }
        if (c.observedCurrency !== 'INR' || (c.expectedCurrency ?? 'INR') !== 'INR') {
          throw new ReviewCreditNotAllowedError(
            `Currency mismatch (${c.observedCurrency}) cannot be credited; issue a REFUND instead`,
          );
        }

        const intent = await this.intentRepo.lockForUpdate(c.intentId, tx);
        if (!intent)
          throw new ReviewCreditNotAllowedError('Linked payment intent no longer exists');

        const held = await tx.paymentTransaction.findUnique({
          where: { id: c.paymentTransactionId },
        });
        if (!held || held.status !== 'CAPTURED_REVIEW') {
          throw new ReviewCreditNotAllowedError('Held transaction is no longer awaiting review');
        }
        const existingSuccess = await this.intentRepo.findSucceededPayment(intent.id, tx);
        if (existingSuccess || intent.status === 'SUCCEEDED') {
          throw new ReviewCreditNotAllowedError(
            'Intent has already been credited by another payment',
          );
        }

        const expected = new Decimal(intent.amount);
        const observed = new Decimal(c.observedAmount);
        if (observed.lt(expected)) {
          throw new ReviewCreditNotAllowedError(
            `Underpayment (${observed.toFixed(2)} < ${expected.toFixed(2)}) cannot be credited under policy; issue a REFUND instead`,
          );
        }

        await this.intentService.settleIntentPurposeInTx(intent, 'PAYMENT_SUSPENSE', tx);

        await tx.paymentTransaction.update({
          where: { id: held.id },
          data: { status: 'SUCCEEDED' },
        });
        await this.intentRepo.updateStatus(intent.id, 'SUCCEEDED', intent.gatewayIntentId, tx);
        await this.intentRepo.appendWalEvent(
          {
            intentId: intent.id,
            eventType: 'STATUS_TRANSITION',
            fromStatus: intent.status,
            toStatus: 'SUCCEEDED',
            path: 'review_resolve',
            providerOrderId: intent.gatewayIntentId,
            providerPaymentId: c.providerPaymentId,
            reason: `RESOLVED_CREDIT:${c.id}`,
          },
          tx,
        );

        const excess = observed.sub(expected);
        let excessRefundId: string | undefined;
        if (excess.gt(0)) {
          const excessRefund = await this.refundService.reserveSuspenseRefundInTx(
            {
              transactionId: held.id,
              userId: intent.userId,
              rideId: intent.rideId,
              gateway: c.gateway,
              providerPaymentId: c.providerPaymentId,
              amount: excess,
              currency: 'INR',
              purpose: intent.purpose,
              reason: `Overpayment excess refund (${c.id}): ${input.note}`,
              idempotencyKey: `review-case-excess:${c.id}`,
              referenceId: c.id,
            },
            tx,
          );
          pendingDispatch = excessRefund;
          excessRefundId = excessRefund.id;
        }

        await tx.paymentReviewCase.update({
          where: { id: c.id },
          data: {
            status: 'RESOLVED_CREDIT',
            resolvedBy: actor.actorId,
            resolvedAt: now,
            resolutionNote: input.note,
            ...(excessRefundId ? { refundId: excessRefundId } : {}),
          },
        });
      } else if (input.resolution === 'REFUND') {
        if (!SUSPENSE_HELD_KINDS.has(c.kind)) {
          throw new ReviewActionInvalidError(
            `Review case kind '${c.kind}' does not hold funds in PAYMENT_SUSPENSE for refund`,
          );
        }
        const intent = c.intentId ? await this.intentRepo.lockForUpdate(c.intentId, tx) : null;
        const reserved = await this.refundService.reserveSuspenseRefundInTx(
          {
            transactionId: c.paymentTransactionId,
            userId: intent?.userId ?? null,
            rideId: intent?.rideId ?? null,
            gateway: c.gateway,
            providerPaymentId: c.providerPaymentId,
            amount: new Decimal(c.observedAmount),
            currency: c.observedCurrency,
            purpose: intent?.purpose ?? 'PAYMENT_SUSPENSE',
            reason: input.note,
            idempotencyKey: `review-case-refund:${c.id}`,
            referenceId: c.id,
          },
          tx,
        );
        pendingDispatch = reserved;

        if (c.paymentTransactionId) {
          await tx.paymentTransaction.update({
            where: { id: c.paymentTransactionId },
            data: { status: 'REFUNDED' },
          });
        }

        if (intent && intent.status === 'MANUAL_REVIEW') {
          const otherOpen = await tx.paymentReviewCase.count({
            where: { intentId: intent.id, status: 'OPEN', id: { not: c.id } },
          });
          const hasSucceeded = await this.intentRepo.findSucceededPayment(intent.id, tx);
          if (otherOpen === 0 && !hasSucceeded) {
            await this.intentRepo.updateStatus(intent.id, 'CANCELLED', intent.gatewayIntentId, tx);
            await this.intentRepo.appendWalEvent(
              {
                intentId: intent.id,
                eventType: 'STATUS_TRANSITION',
                fromStatus: intent.status,
                toStatus: 'CANCELLED',
                path: 'review_resolve',
                providerOrderId: intent.gatewayIntentId,
                providerPaymentId: c.providerPaymentId,
                reason: `RESOLVED_REFUND:${c.id}`,
              },
              tx,
            );
          }
        }

        await tx.paymentReviewCase.update({
          where: { id: c.id },
          data: {
            status: 'RESOLVED_REFUND',
            resolvedBy: actor.actorId,
            resolvedAt: now,
            resolutionNote: input.note,
            refundId: reserved.id,
          },
        });
      } else {
        if (SUSPENSE_HELD_KINDS.has(c.kind)) {
          throw new ReviewActionInvalidError(
            `Review case kind '${c.kind}' holds funds in PAYMENT_SUSPENSE and must be resolved via CREDIT or REFUND`,
          );
        }
        await tx.paymentReviewCase.update({
          where: { id: c.id },
          data: {
            status: 'RESOLVED_NO_ACTION',
            resolvedBy: actor.actorId,
            resolvedAt: now,
            resolutionNote: input.note,
          },
        });
      }

      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'payment_review_case',
        entityId: c.id,
        summary: `Resolved review case ${c.kind} as ${input.resolution}`,
        before: { status: 'OPEN', kind: c.kind },
        after: {
          resolution: input.resolution,
          note: input.note,
          refundId: pendingDispatch?.id ?? null,
        },
        result: 'SUCCESS',
      });
    });

    if (pendingDispatch) {
      await this.refundService.dispatchReservedRefund(pendingDispatch);
    }

    return this.getCase(id);
  }
}
