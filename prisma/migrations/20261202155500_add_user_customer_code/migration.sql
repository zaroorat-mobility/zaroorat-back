-- Persist unique Customer IDs on users (preserving existing CUST-<8HEX> prefixes where unique)

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "customer_code" TEXT;

WITH ranked AS (
  SELECT
    "id",
    UPPER(LEFT(REPLACE("id"::text, '-', ''), 8)) AS short_hex,
    UPPER(LEFT(REPLACE("id"::text, '-', ''), 12)) AS long_hex,
    ROW_NUMBER() OVER (
      PARTITION BY UPPER(LEFT(REPLACE("id"::text, '-', ''), 8))
      ORDER BY "created_at" ASC, "id" ASC
    ) AS rn
  FROM "users"
  WHERE "customer_code" IS NULL
)
UPDATE "users" u
SET "customer_code" = CASE
  WHEN r.rn = 1 THEN 'CUST-' || r.short_hex
  ELSE 'CUST-' || r.long_hex || '-' || r.rn::text
END
FROM ranked r
WHERE u."id" = r."id"
  AND u."customer_code" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "users_customer_code_key" ON "users"("customer_code");
