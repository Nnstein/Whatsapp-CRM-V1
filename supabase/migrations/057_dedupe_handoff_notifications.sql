-- ============================================================
-- 057_dedupe_handoff_notifications.sql
--
-- Prevents duplicate unread `conversation_handoff` notifications when
-- `conversations` UPDATE triggers `on_conversation_handoff` right before
-- `fallbackToCrm()` calls `create_handoff_notification` with a specific reason.
--
-- Idempotent and safe to run in any order after 035_handoff_notifications.sql.
-- ============================================================

CREATE OR REPLACE FUNCTION public.create_handoff_notification(
  p_account_id UUID,
  p_conversation_id UUID,
  p_reason TEXT DEFAULT 'Handoff to human agent'
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_assigned_agent_id UUID;
  v_contact_id UUID;
  v_contact_name TEXT;
  v_admin_record RECORD;
  v_title TEXT;
  v_body TEXT;
  v_existing_id UUID;
BEGIN
  SELECT assigned_agent_id, contact_id INTO v_assigned_agent_id, v_contact_id
  FROM conversations
  WHERE id = p_conversation_id AND account_id = p_account_id;

  IF v_contact_id IS NOT NULL THEN
    SELECT COALESCE(NULLIF(name, ''), phone) INTO v_contact_name
    FROM contacts WHERE id = v_contact_id;
  END IF;

  IF v_assigned_agent_id IS NOT NULL THEN
    v_title := 'Action Required: Customer Hand-off';
    v_body := 'Conversation with ' || COALESCE(v_contact_name, 'a contact') || ' requires assistance (' || p_reason || ').';

    SELECT id INTO v_existing_id
    FROM notifications
    WHERE account_id = p_account_id
      AND user_id = v_assigned_agent_id
      AND conversation_id = p_conversation_id
      AND type = 'conversation_handoff'
      AND read_at IS NULL
      AND created_at >= now() - interval '30 seconds'
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_existing_id IS NOT NULL THEN
      IF p_reason IS DISTINCT FROM 'Handoff to human agent' THEN
        UPDATE notifications SET title = v_title, body = v_body WHERE id = v_existing_id;
      END IF;
    ELSE
      INSERT INTO notifications (
        account_id, user_id, type, conversation_id, contact_id, title, body
      ) VALUES (
        p_account_id, v_assigned_agent_id, 'conversation_handoff', p_conversation_id, v_contact_id, v_title, v_body
      );
    END IF;
  ELSE
    v_title := 'Action Required: Unassigned Hand-off';
    v_body := 'Unassigned conversation with ' || COALESCE(v_contact_name, 'a contact') || ' needs an agent (' || p_reason || ').';

    FOR v_admin_record IN
      SELECT user_id FROM profiles
      WHERE account_id = p_account_id AND account_role IN ('owner', 'admin')
    LOOP
      SELECT id INTO v_existing_id
      FROM notifications
      WHERE account_id = p_account_id
        AND user_id = v_admin_record.user_id
        AND conversation_id = p_conversation_id
        AND type = 'conversation_handoff'
        AND read_at IS NULL
        AND created_at >= now() - interval '30 seconds'
      ORDER BY created_at DESC
      LIMIT 1;

      IF v_existing_id IS NOT NULL THEN
        IF p_reason IS DISTINCT FROM 'Handoff to human agent' THEN
          UPDATE notifications SET title = v_title, body = v_body WHERE id = v_existing_id;
        END IF;
      ELSE
        INSERT INTO notifications (
          account_id, user_id, type, conversation_id, contact_id, title, body
        ) VALUES (
          p_account_id, v_admin_record.user_id, 'conversation_handoff', p_conversation_id, v_contact_id, v_title, v_body
        );
      END IF;
    END LOOP;
  END IF;

EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Failed to create handoff notification for conversation %: %', p_conversation_id, SQLERRM;
END;
$$;

ALTER FUNCTION public.create_handoff_notification(UUID, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_handoff_notification(UUID, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_handoff_notification(UUID, UUID, TEXT) TO authenticated, service_role;
