-- ============================================================
-- 050_handoff_settings.sql — Agent Handoff Settings & WhatsApp Notification Config
--
-- Apply after 049_broadcast_reply_handoff.sql. Fully idempotent so it
-- composes cleanly whether profiles.notification_phone or
-- agent_handoff_notifications were already created by 049.
-- ============================================================

-- 1. Agent WhatsApp notification phone on profiles
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS notification_phone text;

-- 2. Account-level handoff configuration
CREATE TABLE IF NOT EXISTS account_handoff_settings (
  account_id                     uuid        PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_notifications_enabled boolean     NOT NULL DEFAULT false,
  default_agent_id               uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  notification_template_name     text        NOT NULL DEFAULT 'bp_agent_handoff_en',
  notification_template_language text        NOT NULL DEFAULT 'en',
  language_assignments           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  topic_assignments              jsonb       NOT NULL DEFAULT '[]'::jsonb,
  updated_at                     timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE account_handoff_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS account_handoff_settings_select ON account_handoff_settings;
CREATE POLICY account_handoff_settings_select ON account_handoff_settings FOR SELECT
  USING (is_account_member(account_id));

DROP POLICY IF EXISTS account_handoff_settings_insert ON account_handoff_settings;
CREATE POLICY account_handoff_settings_insert ON account_handoff_settings FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS account_handoff_settings_update ON account_handoff_settings;
CREATE POLICY account_handoff_settings_update ON account_handoff_settings FOR UPDATE
  USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS account_handoff_settings_delete ON account_handoff_settings;
CREATE POLICY account_handoff_settings_delete ON account_handoff_settings FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- 3. Delivery log table (IF NOT EXISTS — compatible with migration 049)
CREATE TABLE IF NOT EXISTS agent_handoff_notifications (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id     uuid        REFERENCES conversations(id) ON DELETE SET NULL,
  agent_user_id       uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  agent_phone         text,
  template_name       text,
  summary_text        text,
  status              text        NOT NULL DEFAULT 'pending'
                                  CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'failed')),
  whatsapp_message_id text,
  error_message       text,
  idempotency_key     text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_handoff_notifications_idempotency
  ON agent_handoff_notifications(account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_handoff_notifications_account
  ON agent_handoff_notifications (account_id, created_at DESC);

ALTER TABLE agent_handoff_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_handoff_notifications_select ON agent_handoff_notifications;
CREATE POLICY agent_handoff_notifications_select ON agent_handoff_notifications FOR SELECT
  USING (is_account_member(account_id));
