import { beforeEach, describe, expect, it, vi } from 'vitest'

import { POST } from './route'

const h = vi.hoisted(() => ({
  db: null as unknown,
  send: vi.fn(async () => ({ messageId: 'wamid.new.1' })),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.db }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTemplateMessage: h.send }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (value: string) => value }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => new Response('rate limited', { status: 429 }),
  RATE_LIMITS: { broadcast: {} },
}))

function makeDb(recipientStatus: 'pending' | 'failed' | 'sent') {
  const writes: Array<{ table: string; payload: Record<string, unknown> }> = []
  const rows: Record<string, unknown> = {
    profiles: { account_id: 'account-1' },
    whatsapp_config: { id: 'config-1', phone_number_id: 'phone-1', access_token: 'secret' },
    message_templates: {
      id: 'template-1',
      user_id: 'user-1',
      name: 'bp_offer',
      language: 'en',
      status: 'APPROVED',
      category: 'MARKETING',
      body_text: 'Hello',
      header_type: 'text',
      buttons: [],
    },
    broadcasts: {
      id: 'broadcast-1',
      account_id: 'account-1',
      idempotency_key: 'submission-1',
      template_name: 'bp_offer',
    },
    contacts: { id: 'contact-1', marketing_opt_in: true },
    broadcast_recipients: {
      id: 'recipient-1',
      status: recipientStatus,
      whatsapp_message_id: recipientStatus === 'sent' ? 'wamid.original.1' : null,
    },
  }
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }) },
    from(table: string) {
      const builder: Record<string, unknown> = {}
      builder.select = () => builder
      builder.eq = () => builder
      builder.or = () => builder
      builder.limit = () => builder
      builder.maybeSingle = async () => ({ data: rows[table] ?? null, error: null })
      builder.update = (payload: Record<string, unknown>) => {
        writes.push({ table, payload })
        return builder
      }
      builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: null, error: null })
      return builder
    },
  }
  h.db = db
  return { writes }
}

function request() {
  return new Request('http://localhost/api/whatsapp/broadcast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipients: [{ phone: '+96550001234', params: [] }],
      template_name: 'bp_offer',
      template_language: 'en',
      whatsapp_config_id: 'config-1',
      broadcast_id: 'broadcast-1',
      idempotency_key: 'submission-1',
    }),
  })
}

beforeEach(() => h.send.mockClear())

describe('dashboard broadcast reconciliation', () => {
  it('returns an already-sent recipient without sending a duplicate', async () => {
    makeDb('sent')
    const response = await POST(request())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.results[0]).toMatchObject({ status: 'sent', whatsapp_message_id: 'wamid.original.1' })
    expect(h.send).not.toHaveBeenCalled()
  })

  it('persists delivery and contact last-broadcast state through the shared core', async () => {
    const { writes } = makeDb('pending')
    const response = await POST(request())

    expect(response.status).toBe(200)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(writes).toContainEqual(expect.objectContaining({
      table: 'broadcast_recipients',
      payload: expect.objectContaining({ status: 'sent', whatsapp_message_id: 'wamid.new.1' }),
    }))
    expect(writes).toContainEqual(expect.objectContaining({
      table: 'contacts',
      payload: expect.objectContaining({
        last_broadcast_id: 'broadcast-1',
        last_broadcast_recipient_id: 'recipient-1',
        last_broadcast_template: 'bp_offer',
      }),
    }))
  })
})
