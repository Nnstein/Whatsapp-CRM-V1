-- Native WhatsApp catalog orders and their CRM cart mirror.
-- The RPC is service-role-only: webhook input must never be callable as a
-- generic cart-write primitive by browser/authenticated roles.

ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_content_type_check;

ALTER TABLE messages
  ADD CONSTRAINT messages_content_type_check
  CHECK (content_type IN (
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive', 'order'
  ));

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS order_data jsonb;

ALTER TABLE whatsapp_carts
  ADD COLUMN IF NOT EXISTS meta_message_id text,
  ADD COLUMN IF NOT EXISTS meta_catalog_id text;

ALTER TABLE whatsapp_cart_items
  ADD COLUMN IF NOT EXISTS product_retailer_id text,
  ADD COLUMN IF NOT EXISTS currency text;

CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_carts_meta_message_idx
  ON whatsapp_carts (account_id, meta_message_id)
  WHERE meta_message_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.sync_meta_order_cart(
  p_account_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_meta_message_id text,
  p_meta_catalog_id text,
  p_order jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cart_id uuid;
BEGIN
  IF p_order IS NULL
    OR p_account_id IS NULL OR p_contact_id IS NULL OR p_conversation_id IS NULL
    OR nullif(trim(p_meta_message_id), '') IS NULL
    OR nullif(trim(p_meta_catalog_id), '') IS NULL
    OR jsonb_typeof(p_order->'product_items') <> 'array'
    OR jsonb_array_length(p_order->'product_items') = 0 THEN
    RAISE EXCEPTION 'Invalid native WhatsApp order payload';
  END IF;

  -- Meta retries must not duplicate quantities or reopen a completed cart.
  SELECT id INTO v_cart_id
  FROM whatsapp_carts
  WHERE account_id = p_account_id AND meta_message_id = p_meta_message_id;
  IF FOUND THEN
    RETURN v_cart_id;
  END IF;

  -- Serialize cart replacement per contact within this transaction.
  PERFORM pg_advisory_xact_lock(hashtext(p_account_id::text || ':' || p_contact_id::text));

  SELECT id INTO v_cart_id
  FROM whatsapp_carts
  WHERE account_id = p_account_id AND meta_message_id = p_meta_message_id;
  IF FOUND THEN
    RETURN v_cart_id;
  END IF;

  INSERT INTO whatsapp_carts (
    account_id, contact_id, conversation_id, status,
    meta_message_id, meta_catalog_id
  ) VALUES (
    p_account_id, p_contact_id, p_conversation_id, 'open',
    p_meta_message_id, p_meta_catalog_id
  )
  ON CONFLICT (account_id, contact_id) WHERE status = 'open'
  DO UPDATE SET
    conversation_id = excluded.conversation_id,
    meta_message_id = excluded.meta_message_id,
    meta_catalog_id = excluded.meta_catalog_id,
    updated_at = now()
  RETURNING id INTO v_cart_id;

  -- A native order is a snapshot, not an "add items" command. Replace the
  -- previous open-cart lines so webhook retries and repeat submissions are exact.
  DELETE FROM whatsapp_cart_items WHERE cart_id = v_cart_id;

  INSERT INTO whatsapp_cart_items (
    cart_id, product_id, product_name, product_price,
    quantity, product_retailer_id, currency
  )
  SELECT
    v_cart_id,
    nullif(item->>'product_id', '')::uuid,
    coalesce(nullif(item->>'product_name', ''), item->>'product_retailer_id', 'Unknown product'),
    (item->>'item_price')::numeric,
    (item->>'quantity')::integer,
    item->>'product_retailer_id',
    item->>'currency'
  FROM jsonb_array_elements(p_order->'product_items') AS item;

  RETURN v_cart_id;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_meta_order_cart(uuid, uuid, uuid, text, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_meta_order_cart(uuid, uuid, uuid, text, text, jsonb)
  TO service_role;

-- Let the open contact sidebar refresh as soon as the RPC commits.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'whatsapp_carts'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE whatsapp_carts;
  END IF;
END $$;
