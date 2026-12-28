-- 055: Multilingual product catalog & workspace default display language
-- Fully idempotent and order-independent after base accounts / catalog_products tables exist.

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS default_language TEXT NOT NULL DEFAULT 'en';

ALTER TABLE catalog_products
  ADD COLUMN IF NOT EXISTS translations JSONB NOT NULL DEFAULT '{}'::jsonb;
