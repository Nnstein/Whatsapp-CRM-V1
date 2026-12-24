-- Default new contacts to marketing_opt_in = TRUE so multi-tenant workspaces
-- can import/create contacts and initiate WhatsApp template conversations
-- immediately, while continuing to enforce explicit opt-outs and unsubscribes.
ALTER TABLE contacts
  ALTER COLUMN marketing_opt_in SET DEFAULT TRUE;

-- Backfill existing contacts that were defaulted to FALSE by migration 049
-- without an explicit opt-out or unsubscribe.
UPDATE contacts
SET marketing_opt_in = TRUE
WHERE marketing_opt_in = FALSE
  AND marketing_opt_out = FALSE
  AND unsubscribed_at IS NULL;
