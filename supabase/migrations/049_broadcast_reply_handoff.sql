-- Complete broadcast template, reply-routing, and handoff state.
-- Apply after 048_native_whatsapp_orders.sql.

ALTER TABLE message_templates
  ADD COLUMN IF NOT EXISTS raw_components JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS parameter_schema JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE flow_runs
  ADD COLUMN IF NOT EXISTS execution_source TEXT NOT NULL DEFAULT 'inbound'
    CHECK (execution_source IN ('inbound', 'broadcast_reply', 'automation', 'manual'));

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS marketing_opt_out BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS unsubscribed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS invalid_number BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS service_recovery BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS last_broadcast_id UUID REFERENCES broadcasts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS last_broadcast_template TEXT,
  ADD COLUMN IF NOT EXISTS last_broadcast_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_broadcast_recipient_id UUID REFERENCES broadcast_recipients(id) ON DELETE SET NULL;

ALTER TABLE broadcasts
  ADD COLUMN IF NOT EXISTS template_id UUID REFERENCES message_templates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS header_media_url TEXT,
  ADD COLUMN IF NOT EXISTS header_media_id TEXT,
  ADD COLUMN IF NOT EXISTS body_parameter_values JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS button_parameter_values JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS default_reply_route JSONB,
  ADD COLUMN IF NOT EXISTS allow_service_recovery BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reply_attribution_window_hours INTEGER NOT NULL DEFAULT 72
    CHECK (reply_attribution_window_hours > 0),
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_broadcasts_account_idempotency
  ON broadcasts(account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE broadcast_recipients
  ADD COLUMN IF NOT EXISTS failure_code TEXT,
  ADD COLUMN IF NOT EXISTS selected_reply_route JSONB,
  ADD COLUMN IF NOT EXISTS response_flow_id UUID REFERENCES flows(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS response_automation_id UUID REFERENCES automations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reply_type TEXT,
  ADD COLUMN IF NOT EXISTS reply_payload TEXT,
  ADD COLUMN IF NOT EXISTS reply_text TEXT,
  ADD COLUMN IF NOT EXISTS routing_decision TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_wamid
  ON broadcast_recipients(whatsapp_message_id)
  WHERE whatsapp_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_contact_reply
  ON broadcast_recipients(contact_id, created_at DESC)
  WHERE status IN ('sent', 'delivered', 'read');

-- A unique receipt is claimed before any inbound side effects. Meta retries
-- therefore acknowledge successfully without executing another route.
CREATE TABLE IF NOT EXISTS whatsapp_inbound_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  meta_message_id TEXT NOT NULL,
  routing_decision TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT whatsapp_inbound_receipts_account_message_unique
    UNIQUE (account_id, meta_message_id)
);

ALTER TABLE whatsapp_inbound_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_inbound_receipts FROM anon, authenticated;
GRANT ALL ON whatsapp_inbound_receipts TO service_role;

-- Server-only audit trail. Internal events contain no Meta credentials.
CREATE TABLE IF NOT EXISTS internal_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_internal_events_account_created
  ON internal_events(account_id, created_at DESC);

ALTER TABLE internal_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON internal_events FROM anon, authenticated;
GRANT ALL ON internal_events TO service_role;
