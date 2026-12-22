import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Atomically claim a Meta inbound message. The database unique key is the
 * concurrency guard: exactly one webhook delivery can perform side effects.
 */
export async function claimInboundMessage(
  db: SupabaseClient,
  accountId: string,
  metaMessageId: string,
): Promise<boolean> {
  const { error } = await db.from('whatsapp_inbound_receipts').insert({
    account_id: accountId,
    meta_message_id: metaMessageId,
  })

  if (!error) return true
  if (error.code === '23505') return false
  throw new Error(error.message)
}
