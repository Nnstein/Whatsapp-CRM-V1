import { describe, expect, it } from 'vitest'

import type { SupabaseClient } from '@supabase/supabase-js'

import {
  recordBroadcastReply,
  resolveBroadcastReply,
  selectBroadcastRecipient,
  type BroadcastReplyRecipient,
} from './broadcast-replies'

const recipient: BroadcastReplyRecipient = {
  id: 'recipient-1',
  broadcast_id: 'broadcast-1',
  contact_id: 'contact-1',
  whatsapp_message_id: 'wamid.outbound.1',
  status: 'delivered',
  created_at: '2026-12-20T12:00:00.000Z',
  sent_at: '2026-12-20T12:00:00.000Z',
  broadcasts: {
    template_name: 'bp_offer_image_buttons_en',
    default_reply_route: { type: 'flow', id: 'flow-1' },
    reply_attribution_window_hours: 72,
  },
}

describe('selectBroadcastRecipient', () => {
  it('prefers the recipient identified by explicit reply context', () => {
    const older = { ...recipient, id: 'recipient-old', whatsapp_message_id: 'wamid.old' }
    const result = selectBroadcastRecipient([recipient, older], {
      contactId: 'contact-1',
      contextMessageId: 'wamid.old',
      now: new Date('2026-12-21T12:00:00.000Z'),
    })
    expect(result?.id).toBe('recipient-old')
  })

  it('falls back to the latest eligible broadcast inside the attribution window', () => {
    const older = {
      ...recipient,
      id: 'recipient-old',
      whatsapp_message_id: 'wamid.old',
      sent_at: '2026-12-19T12:00:00.000Z',
    }
    const result = selectBroadcastRecipient([older, recipient], {
      contactId: 'contact-1',
      now: new Date('2026-12-21T12:00:00.000Z'),
    })
    expect(result?.id).toBe('recipient-1')
  })

  it('does not attribute an ordinary message to an expired broadcast', () => {
    const result = selectBroadcastRecipient([recipient], {
      contactId: 'contact-1',
      now: new Date('2026-12-24T12:00:01.000Z'),
    })
    expect(result).toBeNull()
  })

  it('does not select pending, failed, replied, or another contact in fallback mode', () => {
    const rows = [
      { ...recipient, status: 'pending' },
      { ...recipient, status: 'failed' },
      { ...recipient, status: 'replied' },
      { ...recipient, contact_id: 'contact-other' },
    ]
    expect(selectBroadcastRecipient(rows, {
      contactId: 'contact-1',
      now: new Date('2026-12-21T12:00:00.000Z'),
    })).toBeNull()
  })

  it('uses the configured attribution window', () => {
    const shortWindow = {
      ...recipient,
      broadcasts: { ...recipient.broadcasts, reply_attribution_window_hours: 2 },
    }
    expect(selectBroadcastRecipient([shortWindow], {
      contactId: 'contact-1',
      now: new Date('2026-12-20T14:00:01.000Z'),
    })).toBeNull()
  })
})

describe('resolveBroadcastReply', () => {
  function lookupDb(rows: BroadcastReplyRecipient[]) {
    const filters: { column: string; value: unknown }[] = []
    const db = {
      from(table: string) {
        expect(table).toBe('broadcast_recipients')
        const builder = {
          select: () => builder,
          eq(column: string, value: unknown) {
            filters.push({ column, value })
            return builder
          },
          in: () => builder,
          order: () => builder,
          limit: () => Promise.resolve({ data: rows, error: null }),
        }
        return builder
      },
    } as unknown as SupabaseClient
    return { db, filters }
  }

  it('loads same-account candidates and resolves explicit reply context', async () => {
    const explicit = { ...recipient, whatsapp_message_id: 'wamid.explicit' }
    const { db, filters } = lookupDb([explicit])
    const result = await resolveBroadcastReply({
      db,
      accountId: 'account-1',
      contactId: 'contact-1',
      contextMessageId: 'wamid.explicit',
      now: new Date('2026-12-21T12:00:00.000Z'),
    })
    expect(result?.id).toBe('recipient-1')
    expect(filters).toContainEqual({ column: 'broadcasts.account_id', value: 'account-1' })
    expect(filters).toContainEqual({ column: 'whatsapp_message_id', value: 'wamid.explicit' })
  })

  it('returns null when no eligible recipient exists', async () => {
    const { db } = lookupDb([])
    await expect(resolveBroadcastReply({
      db,
      accountId: 'account-1',
      contactId: 'contact-1',
      now: new Date('2026-12-21T12:00:00.000Z'),
    })).resolves.toBeNull()
  })
})

describe('recordBroadcastReply', () => {
  it('marks the recipient replied and persists the documented internal event', async () => {
    const writes: { table: string; operation: string; value: Record<string, unknown> }[] = []
    const db = {
      from(table: string) {
        return {
          update(value: Record<string, unknown>) {
            writes.push({ table, operation: 'update', value })
            return { eq: () => ({ eq: () => Promise.resolve({ error: null }) }) }
          },
          insert(value: Record<string, unknown>) {
            writes.push({ table, operation: 'insert', value })
            return Promise.resolve({ error: null })
          },
        }
      },
    } as unknown as SupabaseClient

    const event = await recordBroadcastReply({
      db,
      accountId: 'account-1',
      recipient,
      conversationId: 'conversation-1',
      replyType: 'quick_reply',
      replyPayload: 'BEAUTY_ADVISOR',
      replyText: 'Ask a beauty advisor',
      inboundMessageId: 'wamid.inbound.1',
      routingDecision: 'human',
      now: new Date('2026-12-21T12:00:00.000Z'),
    })

    expect(event).toEqual({
      event: 'broadcast_reply_received',
      broadcast_id: 'broadcast-1',
      recipient_id: 'recipient-1',
      contact_id: 'contact-1',
      conversation_id: 'conversation-1',
      template_name: 'bp_offer_image_buttons_en',
      reply_type: 'quick_reply',
      reply_payload: 'BEAUTY_ADVISOR',
      reply_text: 'Ask a beauty advisor',
      inbound_message_id: 'wamid.inbound.1',
    })
    expect(writes[0]).toMatchObject({
      table: 'broadcast_recipients',
      operation: 'update',
      value: {
        status: 'replied',
        reply_type: 'quick_reply',
        reply_payload: 'BEAUTY_ADVISOR',
        reply_text: 'Ask a beauty advisor',
        routing_decision: 'human',
        response_flow_id: 'flow-1',
      },
    })
    expect(writes[1]).toMatchObject({
      table: 'contacts',
      operation: 'update',
      value: {
        last_broadcast_id: 'broadcast-1',
        last_broadcast_recipient_id: 'recipient-1',
        last_broadcast_template: 'bp_offer_image_buttons_en',
      },
    })
    expect(writes[2]).toMatchObject({
      table: 'internal_events',
      operation: 'insert',
      value: { account_id: 'account-1', event: 'broadcast_reply_received', payload: event },
    })
  })
})
