-- Default new contacts to marketing_opt_in = TRUE so multi-tenant workspaces
-- can import/create contacts and initiate WhatsApp template conversations
-- immediately, while continuing to enforce explicit opt-outs and unsubscribes.
--
-- Order-independent with migration 049 and safe to re-run:
--   * Ensures required columns exist before altering/updating.
--   * Runs the backfill UPDATE only if the column default is currently FALSE
--     (i.e. transitioning an older 049 schema), so re-running never overwrites
--     later manual opt-in = FALSE toggles.
ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS marketing_opt_in BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS marketing_opt_out BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS unsubscribed_at TIMESTAMPTZ;

DO $$
DECLARE
  v_default TEXT;
BEGIN
  SELECT pg_get_expr(d.adbin, d.adrelid)
    INTO v_default
  FROM pg_attribute a
  LEFT JOIN pg_attrdef d
    ON d.adrelid = a.attrelid
   AND d.adnum = a.attnum
  WHERE a.attrelid = 'public.contacts'::regclass
    AND a.attname = 'marketing_opt_in'
    AND NOT a.attisdropped;

  IF lower(coalesce(v_default, '')) = 'false' THEN
    UPDATE contacts
    SET marketing_opt_in = TRUE
    WHERE marketing_opt_in = FALSE
      AND marketing_opt_out = FALSE
      AND unsubscribed_at IS NULL;
  END IF;
END $$;

ALTER TABLE contacts
  ALTER COLUMN marketing_opt_in SET DEFAULT TRUE;
