-- ============================================================
-- Migration 051: Full unique constraint for store product sync
--
-- Migration 041 created a PARTIAL unique index on
-- (store_connection_id, external_product_id) WHERE both columns
-- are NOT NULL. PostgREST ON CONFLICT cannot infer partial unique
-- indexes (Postgres raises 42P10).
--
-- In PostgreSQL, a standard UNIQUE constraint treats NULL values
-- as distinct (NULL != NULL), so manual and Meta-only rows with
-- NULL store_connection_id / external_product_id remain valid
-- while store sync can use fast native bulk ON CONFLICT upserts.
-- ============================================================

-- Ensure columns exist even if 051 is run before 041.
ALTER TABLE catalog_products
  ADD COLUMN IF NOT EXISTS store_connection_id uuid REFERENCES store_connections(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS external_product_id text;

DROP INDEX IF EXISTS catalog_products_store_external_id_idx;

ALTER TABLE catalog_products
  DROP CONSTRAINT IF EXISTS catalog_products_store_external_id_unique;

ALTER TABLE catalog_products
  ADD CONSTRAINT catalog_products_store_external_id_unique
  UNIQUE (store_connection_id, external_product_id);
