-- ============================================================
-- 056_ai_enrichment_restrictions.sql — Configurable AI Contact
-- Auto-Enrichment Restrictions
--
-- Stores per-account extraction restrictions on ai_configs:
--   extractName, extractEmail, extractCompany, extractIntentTags,
--   allowedIntentTags, blockSensitiveAttributes, customInstructions.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS auto_enrich_rules jsonb NOT NULL DEFAULT '{}'::jsonb;
