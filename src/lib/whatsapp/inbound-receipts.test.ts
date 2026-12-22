import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { claimInboundMessage } from './inbound-receipts'

function receiptDb(error: { code?: string; message: string } | null) {
  const calls: { table: string; receipt: Record<string, unknown> }[] = []
  const db = {
    from(table: string) {
      return {
        insert(receipt: Record<string, unknown>) {
          calls.push({ table, receipt })
          return Promise.resolve({ error })
        },
      }
    },
  } as unknown as SupabaseClient
  return { db, calls }
}

describe('claimInboundMessage', () => {
  it('claims a new account-scoped Meta message ID', async () => {
    const { db, calls } = receiptDb(null)
    await expect(claimInboundMessage(db, 'account-1', 'wamid.inbound.1')).resolves.toBe(true)
    expect(calls).toEqual([{
      table: 'whatsapp_inbound_receipts',
      receipt: { account_id: 'account-1', meta_message_id: 'wamid.inbound.1' },
    }])
  })

  it('returns false for a duplicate Meta retry', async () => {
    const { db } = receiptDb({ code: '23505', message: 'duplicate key' })
    await expect(claimInboundMessage(db, 'account-1', 'wamid.inbound.1')).resolves.toBe(false)
  })

  it('throws unexpected database failures instead of dropping the message', async () => {
    const { db } = receiptDb({ code: '42501', message: 'permission denied' })
    await expect(claimInboundMessage(db, 'account-1', 'wamid.inbound.1')).rejects.toThrow('permission denied')
  })
})
