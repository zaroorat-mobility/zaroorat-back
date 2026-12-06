-- FIN-03 & FIN-07: Add concerned_department to payment_disputes and gateway_tax to payment_transactions

ALTER TABLE "payment_transactions"
  ADD COLUMN IF NOT EXISTS "gateway_tax" DECIMAL(10, 2) NOT NULL DEFAULT 0;

ALTER TABLE "payment_disputes"
  ADD COLUMN IF NOT EXISTS "concerned_department" VARCHAR(64);
