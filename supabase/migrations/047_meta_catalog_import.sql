-- ============================================================
-- 047_meta_catalog_import.sql — Meta Commerce catalog identity
--
-- Stores catalog-scoped Meta product and retailer identifiers on
-- catalog_products so imports and uploads preserve identity without
-- affecting existing store_connection_id / external_product_id rows.
-- ============================================================

ALTER TABLE catalog_products
  ADD COLUMN IF NOT EXISTS meta_product_id text,
  ADD COLUMN IF NOT EXISTS meta_retailer_id text,
  ADD COLUMN IF NOT EXISTS meta_catalog_id text;

CREATE UNIQUE INDEX IF NOT EXISTS catalog_products_meta_product_id_idx
  ON catalog_products (account_id, meta_catalog_id, meta_product_id)
  WHERE account_id IS NOT NULL
    AND meta_catalog_id IS NOT NULL
    AND meta_product_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS catalog_products_meta_retailer_id_idx
  ON catalog_products (account_id, meta_catalog_id, meta_retailer_id)
  WHERE account_id IS NOT NULL
    AND meta_catalog_id IS NOT NULL
    AND meta_retailer_id IS NOT NULL;
