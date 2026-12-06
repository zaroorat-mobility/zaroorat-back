import { uuidV7 } from '@shared/crypto';
import type { DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import type { Prisma } from '../../../generated/prisma';
import type { GatewayEvent } from '../types';

export interface WebhookEventPersistInput {
  gateway: string;
  eventType: string;
  gatewayEventId: string;
  payload: Prisma.InputJsonValue;
  signature?: string | null;
}

export class WebhookRepository {
  constructor(private readonly db: DatabaseService) {}

  /// Atomic idempotency claim (D-1): INSERT ... ON CONFLICT DO NOTHING then
  /// SELECT ... FOR UPDATE so concurrent deliveries serialize cleanly.
  /// Only already-processed events (`processed = true`) count as duplicates;
  /// previously failed unprocessed attempts remain retryable.
  async findOrPersist(
    data: WebhookEventPersistInput,
    tx?: TransactionClient,
  ): Promise<{ event: GatewayEvent; isDuplicate: boolean }> {
    const client = tx ?? this.db.client;
    const id = uuidV7();
    const payloadJson = JSON.stringify(data.payload ?? {});

    await client.$executeRaw`
      INSERT INTO "gateway_events" (
        "id", "gateway", "event_type", "gateway_event_id", "payload", "signature", "processed"
      )
      VALUES (
        ${id}::uuid,
        ${data.gateway},
        ${data.eventType},
        ${data.gatewayEventId},
        ${payloadJson}::jsonb,
        ${data.signature ?? null},
        false
      )
      ON CONFLICT ("gateway", "gateway_event_id") DO NOTHING
    `;

    await client.$queryRaw`
      SELECT "id"
      FROM "gateway_events"
      WHERE "gateway" = ${data.gateway}
        AND "gateway_event_id" = ${data.gatewayEventId}
      FOR UPDATE
    `;

    const event = await client.gatewayEvent.findUniqueOrThrow({
      where: {
        gateway_gatewayEventId: {
          gateway: data.gateway,
          gatewayEventId: data.gatewayEventId,
        },
      },
    });

    return { event, isDuplicate: event.processed === true };
  }

  async markProcessed(
    id: string,
    tx?: TransactionClient,
    outcome = 'PROCESSED',
  ): Promise<GatewayEvent> {
    const client = tx ?? this.db.client;
    return client.gatewayEvent.update({
      where: { id },
      data: {
        processed: true,
        processedAt: new Date(),
        outcome,
      },
    });
  }

  /// Separate short-TX failure recorder: increments `processing_attempts`
  /// even when the main processing TX rolled back, and parks deliveries once
  /// they reach `maxAttempts` so retry storms terminate.
  async recordFailure(
    data: WebhookEventPersistInput,
    errorSummary: string,
    maxAttempts: number,
  ): Promise<void> {
    const id = uuidV7();
    const payloadJson = JSON.stringify(data.payload ?? {});
    const now = new Date();
    const directParked = maxAttempts <= 1;
    const directOutcome = directParked ? 'PARKED' : 'PROCESSING_FAILED';
    const directProcessedAt = directParked ? now : null;

    await this.db.client.$executeRaw`
      INSERT INTO "gateway_events" (
        "id", "gateway", "event_type", "gateway_event_id", "payload", "signature",
        "processed", "processed_at", "processing_attempts", "last_error", "last_attempt_at", "outcome"
      )
      VALUES (
        ${id}::uuid,
        ${data.gateway},
        ${data.eventType},
        ${data.gatewayEventId},
        ${payloadJson}::jsonb,
        ${data.signature ?? null},
        ${directParked},
        ${directProcessedAt},
        1,
        ${errorSummary},
        ${now},
        ${directOutcome}
      )
      ON CONFLICT ("gateway", "gateway_event_id") DO UPDATE SET
        "processing_attempts" = "gateway_events"."processing_attempts" + 1,
        "last_error" = EXCLUDED."last_error",
        "last_attempt_at" = EXCLUDED."last_attempt_at",
        "outcome" = CASE
          WHEN "gateway_events"."processed" THEN "gateway_events"."outcome"
          WHEN "gateway_events"."processing_attempts" + 1 >= ${maxAttempts} THEN 'PARKED'
          ELSE 'PROCESSING_FAILED'
        END,
        "processed" = CASE
          WHEN "gateway_events"."processed" THEN true
          WHEN "gateway_events"."processing_attempts" + 1 >= ${maxAttempts} THEN true
          ELSE false
        END,
        "processed_at" = CASE
          WHEN "gateway_events"."processed" THEN "gateway_events"."processed_at"
          WHEN "gateway_events"."processing_attempts" + 1 >= ${maxAttempts} THEN ${now}
          ELSE "gateway_events"."processed_at"
        END
    `;
  }
}
