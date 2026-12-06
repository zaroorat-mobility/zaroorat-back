-- P0 payment WAL, webhook reliability, review-case suspense refunds, and intent reconciliation

-- 1. PaymentIntent reconciliation cursor
ALTER TABLE "payment_intents"
  ADD COLUMN "last_reconciled_at" TIMESTAMP(3);

CREATE INDEX "payment_intents_status_last_reconciled_at_created_at_idx"
  ON "payment_intents"("status", "last_reconciled_at", "created_at");

-- 2. Append-only PaymentIntent WAL table (pre-gateway CREATED + every transition)
CREATE TABLE "payment_intent_events" (
  "id" UUID NOT NULL,
  "intent_id" UUID NOT NULL,
  "event_type" TEXT NOT NULL,
  "from_status" TEXT,
  "to_status" TEXT NOT NULL,
  "path" TEXT,
  "provider_order_id" TEXT,
  "provider_payment_id" TEXT,
  "reason" TEXT,
  "metadata" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "payment_intent_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "payment_intent_events_intent_id_created_at_idx"
  ON "payment_intent_events"("intent_id", "created_at");

ALTER TABLE "payment_intent_events"
  ADD CONSTRAINT "payment_intent_events_intent_id_fkey"
  FOREIGN KEY ("intent_id") REFERENCES "payment_intents"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "payment_intent_events_append_only"
  BEFORE UPDATE OR DELETE ON "payment_intent_events"
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();
ALTER TABLE "payment_intent_events" ENABLE ALWAYS TRIGGER "payment_intent_events_append_only";

CREATE TRIGGER "payment_intent_events_no_truncate"
  BEFORE TRUNCATE ON "payment_intent_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_financial_truncate();
ALTER TABLE "payment_intent_events" ENABLE ALWAYS TRIGGER "payment_intent_events_no_truncate";

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zaroorat_app_runtime') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "payment_intent_events" FROM "zaroorat_app_runtime";
  END IF;
END $$;

-- 3. Gateway webhook reliability columns (dedupe-first, failure persistence, parking)
ALTER TABLE "gateway_events"
  ADD COLUMN "outcome" TEXT,
  ADD COLUMN "processing_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_error" TEXT,
  ADD COLUMN "last_attempt_at" TIMESTAMP(3);

ALTER TABLE "gateway_events"
  ADD CONSTRAINT "gateway_events_processing_attempts_check"
  CHECK ("processing_attempts" >= 0);

CREATE INDEX "gateway_events_processed_processing_attempts_received_at_idx"
  ON "gateway_events"("processed", "processing_attempts", "received_at");

-- 4. Support review-case refunds from PAYMENT_SUSPENSE (including UNKNOWN_ORDER without transaction/user)
ALTER TABLE "refunds"
  ALTER COLUMN "transaction_id" DROP NOT NULL,
  ALTER COLUMN "user_id" DROP NOT NULL,
  ADD COLUMN "gateway" TEXT,
  ADD COLUMN "source_account" TEXT;
