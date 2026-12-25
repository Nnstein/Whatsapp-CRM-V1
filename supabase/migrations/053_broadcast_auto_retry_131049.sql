-- ============================================================
-- 053_broadcast_auto_retry_131049.sql — Host-agnostic auto-retry
-- queue for Meta Error 131049 (Per-User Marketing Template Limit).
--
-- Fully idempotent and safe to run before or after migration 049
-- (once migration 001 base tables exist).
-- ============================================================

ALTER TABLE broadcasts
  ADD COLUMN IF NOT EXISTS auto_retry_131049 BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS auto_retry_until TIMESTAMPTZ;

ALTER TABLE broadcast_recipients
  ADD COLUMN IF NOT EXISTS failure_code TEXT,
  ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS retry_claimed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_due_retry
  ON broadcast_recipients (next_retry_at)
  WHERE status = 'failed'
    AND failure_code = '131049'
    AND next_retry_at IS NOT NULL;
