-- ============================================================
-- 054_agent_whatsapp_relay.sql — Two-Way WhatsApp Agent Relay
--
-- Replaces the one-way alert workflow with a middleman relay between
-- a customer's WhatsApp, the store's WhatsApp Business number, and the
-- designated agent's personal WhatsApp.
--
-- Invariants enforced in Postgres:
--   - At most one occupied session ('awaiting_start' or 'active') per
--     (account_id, agent_user_id).
--   - At most one open session ('queued', 'awaiting_start', or 'active')
--     per conversation_id.
--   - Queue ordering is FIFO by queued_at ASC.
--
-- Leaves agent_handoff_notifications untouched (no destructive DDL).
-- Reuses existing messages.sender_id for the agent user ID.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- 1. Relay sessions
CREATE TABLE IF NOT EXISTS agent_relay_sessions (
  id                              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id                      uuid        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id                 uuid        NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  whatsapp_config_id              uuid        NOT NULL REFERENCES whatsapp_config(id) ON DELETE CASCADE,
  agent_user_id                   uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  agent_phone                     text        NOT NULL,
  status                          text        NOT NULL DEFAULT 'queued'
                                              CHECK (status IN ('queued', 'awaiting_start', 'active', 'ended')),
  summary_text                    text,
  summary_message_id              text,
  summary_error                   text,
  queued_at                       timestamptz NOT NULL DEFAULT now(),
  started_at                      timestamptz,
  ended_at                        timestamptz,
  end_reason                      text        CHECK (end_reason IN ('agent_end', 'taken_over', 'summary_failed', 'admin')),
  last_relayed_customer_message_at timestamptz,
  created_at                      timestamptz NOT NULL DEFAULT now(),
  updated_at                      timestamptz NOT NULL DEFAULT now()
);

-- At most one occupied session per agent per account
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_relay_one_occupied_per_agent
  ON agent_relay_sessions (account_id, agent_user_id)
  WHERE status IN ('awaiting_start', 'active');

-- At most one occupied session per normalized agent phone per account & WhatsApp number
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_relay_one_occupied_per_phone
  ON agent_relay_sessions (account_id, whatsapp_config_id, agent_phone)
  WHERE status IN ('awaiting_start', 'active');

-- Preflight: fail fast with actionable details if legacy duplicate agent phones exist
DO $$
DECLARE
  v_dupes text;
BEGIN
  SELECT string_agg(
    format(
      'account=%s phone=%s users=[%s]',
      account_id,
      normalized_phone,
      user_ids
    ),
    '; '
  )
  INTO v_dupes
  FROM (
    SELECT
      account_id,
      regexp_replace(notification_phone, '\D', '', 'g') AS normalized_phone,
      string_agg(user_id::text, ', ' ORDER BY user_id::text) AS user_ids
    FROM profiles
    WHERE notification_phone IS NOT NULL
      AND regexp_replace(notification_phone, '\D', '', 'g') <> ''
    GROUP BY account_id, regexp_replace(notification_phone, '\D', '', 'g')
    HAVING COUNT(*) > 1
  ) dup;

  IF v_dupes IS NOT NULL THEN
    RAISE EXCEPTION
      'Cannot apply migration 054_agent_whatsapp_relay.sql: duplicate normalized profiles.notification_phone values found (%). Assign a unique WhatsApp number (or clear duplicates) before re-running this migration.',
      v_dupes;
  END IF;
END $$;

-- Unique normalized notification_phone per account (prevents ambiguous inbound routing)
CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_account_notification_phone_unique
  ON profiles (account_id, regexp_replace(notification_phone, '\D', '', 'g'))
  WHERE notification_phone IS NOT NULL
    AND regexp_replace(notification_phone, '\D', '', 'g') <> '';

-- At most one open session per conversation
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_relay_one_open_per_conv
  ON agent_relay_sessions (conversation_id)
  WHERE status IN ('queued', 'awaiting_start', 'active');

-- Fast webhook lookup for inbound agent messages
CREATE INDEX IF NOT EXISTS idx_agent_relay_active_phone_lookup
  ON agent_relay_sessions (account_id, whatsapp_config_id, agent_phone)
  WHERE status IN ('awaiting_start', 'active');

-- FIFO queue promotion lookup (by agent user ID and by phone/config)
CREATE INDEX IF NOT EXISTS idx_agent_relay_fifo_queue
  ON agent_relay_sessions (account_id, agent_user_id, queued_at ASC)
  WHERE status = 'queued';

CREATE INDEX IF NOT EXISTS idx_agent_relay_fifo_queue_phone
  ON agent_relay_sessions (account_id, whatsapp_config_id, agent_phone, queued_at ASC)
  WHERE status = 'queued';

-- Status webhook lookup by summary Meta message ID
CREATE INDEX IF NOT EXISTS idx_agent_relay_summary_message_id
  ON agent_relay_sessions (summary_message_id)
  WHERE summary_message_id IS NOT NULL;

ALTER TABLE agent_relay_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_relay_sessions_select ON agent_relay_sessions;
CREATE POLICY agent_relay_sessions_select ON agent_relay_sessions FOR SELECT
  USING (is_account_member(account_id));

REVOKE INSERT, UPDATE, DELETE ON agent_relay_sessions FROM anon, authenticated;
GRANT ALL ON agent_relay_sessions TO service_role;

-- Add agent_relay_sessions to supabase_realtime publication (idempotent)
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE agent_relay_sessions;
EXCEPTION
  WHEN duplicate_object THEN NULL;
  WHEN undefined_object THEN NULL;
END $$;

-- 2. Agent 24-hour customer-service windows per WhatsApp config & phone
CREATE TABLE IF NOT EXISTS agent_whatsapp_windows (
  account_id         uuid        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_config_id uuid        NOT NULL REFERENCES whatsapp_config(id) ON DELETE CASCADE,
  agent_phone        text        NOT NULL,
  window_expires_at  timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, whatsapp_config_id, agent_phone)
);

ALTER TABLE agent_whatsapp_windows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_whatsapp_windows_select ON agent_whatsapp_windows;
CREATE POLICY agent_whatsapp_windows_select ON agent_whatsapp_windows FOR SELECT
  USING (is_account_member(account_id));

REVOKE INSERT, UPDATE, DELETE ON agent_whatsapp_windows FROM anon, authenticated;
GRANT ALL ON agent_whatsapp_windows TO service_role;

-- 3. Relay linkage & error detail on messages (reuses existing messages.sender_id)
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS relay_session_id uuid REFERENCES agent_relay_sessions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS error_message    text;

CREATE INDEX IF NOT EXISTS idx_messages_relay_session_id
  ON messages (relay_session_id)
  WHERE relay_session_id IS NOT NULL;

-- 4. Suppress duplicate in-app handoff notifications when a relay session owns the conversation
CREATE OR REPLACE FUNCTION notify_conversation_handoff()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM agent_relay_sessions
    WHERE conversation_id = NEW.id
      AND status IN ('queued', 'awaiting_start', 'active')
  ) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'pending' OR NEW.ai_autoreply_disabled = true THEN
      PERFORM public.create_handoff_notification(NEW.account_id, NEW.id, 'Handoff to human agent');
    END IF;
  ELSE
    IF (NEW.status = 'pending' AND OLD.status IS DISTINCT FROM 'pending')
       OR (NEW.ai_autoreply_disabled = true AND OLD.ai_autoreply_disabled = false) THEN
      PERFORM public.create_handoff_notification(NEW.account_id, NEW.id, 'Handoff to human agent');
    END IF;
  END IF;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Failed to trigger handoff notification for conversation %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;

ALTER FUNCTION notify_conversation_handoff() OWNER TO postgres;

-- 5. Transactional RPC: create relay handoff (or return already_open)
CREATE OR REPLACE FUNCTION public.relay_create_handoff(
  p_account_id         uuid,
  p_conversation_id    uuid,
  p_whatsapp_config_id uuid,
  p_agent_user_id      uuid,
  p_agent_phone        text,
  p_summary_text       text,
  p_window_open        boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing      agent_relay_sessions%ROWTYPE;
  v_occupied      boolean;
  v_status        text;
  v_action        text;
  v_inserted      agent_relay_sessions%ROWTYPE;
BEGIN
  -- Serialize all relay occupancy transitions within this account (agent ID + phone/config)
  PERFORM pg_advisory_xact_lock(hashtext('agent_relay:' || p_account_id::text));

  -- Check for an already-open session on this conversation (idempotent no-op)
  SELECT * INTO v_existing
  FROM agent_relay_sessions
  WHERE conversation_id = p_conversation_id
    AND account_id = p_account_id
    AND status IN ('queued', 'awaiting_start', 'active')
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'created', false,
      'action', 'already_open',
      'session', to_jsonb(v_existing)
    );
  END IF;

  -- Check whether the agent (or their phone on this WhatsApp number) already has an occupied customer session
  SELECT EXISTS (
    SELECT 1 FROM agent_relay_sessions
    WHERE account_id = p_account_id
      AND status IN ('awaiting_start', 'active')
      AND (
        agent_user_id = p_agent_user_id
        OR (whatsapp_config_id = p_whatsapp_config_id AND agent_phone = p_agent_phone)
      )
  ) INTO v_occupied;

  IF v_occupied THEN
    v_status := 'queued';
    v_action := 'queued';
  ELSIF p_window_open THEN
    v_status := 'active';
    v_action := 'send_freeform';
  ELSE
    v_status := 'awaiting_start';
    v_action := 'send_template';
  END IF;

  -- Insert session BEFORE updating conversations so notify_conversation_handoff()
  -- sees the open relay session and skips the fallback CRM notification.
  INSERT INTO agent_relay_sessions (
    account_id,
    conversation_id,
    whatsapp_config_id,
    agent_user_id,
    agent_phone,
    status,
    summary_text,
    queued_at,
    started_at
  ) VALUES (
    p_account_id,
    p_conversation_id,
    p_whatsapp_config_id,
    p_agent_user_id,
    p_agent_phone,
    v_status,
    p_summary_text,
    now(),
    CASE WHEN v_status = 'active' THEN now() ELSE NULL END
  )
  RETURNING * INTO v_inserted;

  -- Mark conversation human-owned & assigned to this agent
  UPDATE conversations
  SET handling_mode = 'human',
      ai_autoreply_disabled = true,
      assigned_agent_id = p_agent_user_id,
      status = 'pending',
      updated_at = now()
  WHERE id = p_conversation_id
    AND account_id = p_account_id;

  -- End any active flow runs so they do not resume later
  UPDATE flow_runs
  SET status = 'handed_off',
      ended_at = now(),
      end_reason = 'relay_handoff'
  WHERE conversation_id = p_conversation_id
    AND account_id = p_account_id
    AND status = 'active';

  RETURN jsonb_build_object(
    'created', true,
    'action', v_action,
    'session', to_jsonb(v_inserted)
  );
END;
$$;

ALTER FUNCTION public.relay_create_handoff(uuid, uuid, uuid, uuid, text, text, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.relay_create_handoff(uuid, uuid, uuid, uuid, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.relay_create_handoff(uuid, uuid, uuid, uuid, text, text, boolean) TO service_role;

-- 6. Transactional RPC: activate awaiting_start -> active
CREATE OR REPLACE FUNCTION public.relay_activate_session(
  p_session_id                  uuid,
  p_expected_summary_message_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session agent_relay_sessions%ROWTYPE;
BEGIN
  SELECT * INTO v_session
  FROM agent_relay_sessions
  WHERE id = p_session_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('activated', false, 'reason', 'not_found', 'session', NULL);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('agent_relay:' || v_session.account_id::text));

  SELECT * INTO v_session
  FROM agent_relay_sessions
  WHERE id = p_session_id;

  IF v_session.status <> 'awaiting_start' THEN
    RETURN jsonb_build_object('activated', false, 'reason', 'invalid_status', 'session', to_jsonb(v_session));
  END IF;

  IF p_expected_summary_message_id IS NOT NULL
     AND v_session.summary_message_id IS DISTINCT FROM p_expected_summary_message_id THEN
    RETURN jsonb_build_object('activated', false, 'reason', 'message_id_mismatch', 'session', to_jsonb(v_session));
  END IF;

  UPDATE agent_relay_sessions
  SET status = 'active',
      started_at = COALESCE(started_at, now()),
      updated_at = now()
  WHERE id = p_session_id
  RETURNING * INTO v_session;

  RETURN jsonb_build_object('activated', true, 'reason', NULL, 'session', to_jsonb(v_session));
END;
$$;

ALTER FUNCTION public.relay_activate_session(uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.relay_activate_session(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.relay_activate_session(uuid, text) TO service_role;

-- 7. Transactional RPC: end session and promote oldest queued customer
CREATE OR REPLACE FUNCTION public.relay_end_and_next(
  p_session_id       uuid,
  p_end_reason       text,
  p_summary_error    text DEFAULT NULL,
  p_takeover_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session        agent_relay_sessions%ROWTYPE;
  v_prior_status   text;
  v_next           agent_relay_sessions%ROWTYPE;
  v_next_window_ok boolean := false;
  v_next_action    text := NULL;
  v_promoted       jsonb := '[]'::jsonb;
  v_first_session  jsonb := NULL;
  v_first_action   text := NULL;
  v_promo_count    integer := 0;
BEGIN
  IF p_end_reason NOT IN ('agent_end', 'taken_over', 'summary_failed', 'admin') THEN
    RAISE EXCEPTION 'Invalid end_reason: %', p_end_reason;
  END IF;

  SELECT * INTO v_session
  FROM agent_relay_sessions
  WHERE id = p_session_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ended', false,
      'prior_status', NULL,
      'ended_session', NULL,
      'promoted_session', NULL,
      'promoted_action', NULL,
      'promoted_sessions', '[]'::jsonb
    );
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('agent_relay:' || v_session.account_id::text));

  SELECT * INTO v_session
  FROM agent_relay_sessions
  WHERE id = p_session_id;

  IF v_session.status = 'ended' THEN
    RETURN jsonb_build_object(
      'ended', false,
      'prior_status', 'ended',
      'ended_session', to_jsonb(v_session),
      'promoted_session', NULL,
      'promoted_action', NULL,
      'promoted_sessions', '[]'::jsonb
    );
  END IF;

  v_prior_status := v_session.status;

  UPDATE agent_relay_sessions
  SET status = 'ended',
      ended_at = now(),
      end_reason = p_end_reason,
      summary_error = COALESCE(p_summary_error, summary_error),
      updated_at = now()
  WHERE id = p_session_id
  RETURNING * INTO v_session;

  -- Restore/update conversation ownership per end reason
  IF p_end_reason IN ('agent_end', 'admin') THEN
    UPDATE conversations
    SET handling_mode = 'ai',
        ai_autoreply_disabled = false,
        ai_reply_count = 0,
        assigned_agent_id = NULL,
        status = 'open',
        updated_at = now()
    WHERE id = v_session.conversation_id
      AND account_id = v_session.account_id;
  ELSIF p_end_reason = 'taken_over' THEN
    UPDATE conversations
    SET handling_mode = 'human',
        ai_autoreply_disabled = true,
        assigned_agent_id = p_takeover_user_id,
        status = 'open',
        updated_at = now()
    WHERE id = v_session.conversation_id
      AND account_id = v_session.account_id;
  ELSIF p_end_reason = 'summary_failed' THEN
    UPDATE conversations
    SET handling_mode = 'human',
        ai_autoreply_disabled = true,
        assigned_agent_id = NULL,
        status = 'pending',
        updated_at = now()
    WHERE id = v_session.conversation_id
      AND account_id = v_session.account_id;
  END IF;

  -- Promote oldest queued customer(s) freed by ending this occupied session.
  -- Up to two independent slots can open if the agent's phone was reassigned
  -- (one queued by agent_user_id, one queued by whatsapp_config_id + agent_phone).
  IF v_prior_status IN ('awaiting_start', 'active') THEN
    WHILE v_promo_count < 2 LOOP
      SELECT q.* INTO v_next
      FROM agent_relay_sessions q
      WHERE q.account_id = v_session.account_id
        AND q.status = 'queued'
        AND (
          q.agent_user_id = v_session.agent_user_id
          OR (
            q.whatsapp_config_id = v_session.whatsapp_config_id
            AND q.agent_phone = v_session.agent_phone
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM agent_relay_sessions occ
          WHERE occ.account_id = q.account_id
            AND occ.status IN ('awaiting_start', 'active')
            AND (
              occ.agent_user_id = q.agent_user_id
              OR (
                occ.whatsapp_config_id = q.whatsapp_config_id
                AND occ.agent_phone = q.agent_phone
              )
            )
        )
      ORDER BY q.queued_at ASC, q.created_at ASC
      LIMIT 1;

      EXIT WHEN NOT FOUND;

      SELECT EXISTS (
        SELECT 1 FROM agent_whatsapp_windows
        WHERE account_id = v_next.account_id
          AND whatsapp_config_id = v_next.whatsapp_config_id
          AND agent_phone = v_next.agent_phone
          AND window_expires_at > now()
      ) INTO v_next_window_ok;

      IF v_next_window_ok THEN
        v_next_action := 'send_freeform';
        UPDATE agent_relay_sessions
        SET status = 'active',
            started_at = now(),
            updated_at = now()
        WHERE id = v_next.id
        RETURNING * INTO v_next;
      ELSE
        v_next_action := 'send_template';
        UPDATE agent_relay_sessions
        SET status = 'awaiting_start',
            updated_at = now()
        WHERE id = v_next.id
        RETURNING * INTO v_next;
      END IF;

      v_promoted := v_promoted || jsonb_build_array(
        jsonb_build_object(
          'session', to_jsonb(v_next),
          'action', v_next_action
        )
      );
      IF v_first_session IS NULL THEN
        v_first_session := to_jsonb(v_next);
        v_first_action := v_next_action;
      END IF;
      v_promo_count := v_promo_count + 1;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'ended', true,
    'prior_status', v_prior_status,
    'ended_session', to_jsonb(v_session),
    'promoted_session', v_first_session,
    'promoted_action', v_first_action,
    'promoted_sessions', v_promoted
  );
END;
$$;

ALTER FUNCTION public.relay_end_and_next(uuid, text, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.relay_end_and_next(uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.relay_end_and_next(uuid, text, text, uuid) TO service_role;
