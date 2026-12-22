import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import type { MessageTemplate } from '@/types'
import {
  notifyAgentOfHandoff,
  updateAgentHandoffDeliveryStatus,
  type AgentHandoffDeliveryRecord,
} from './agent-notification'

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (value: string) => value }))

const template = {
  id: 'template-1',
  name: 'bp_agent_handoff_en',
  language: 'en',
  status: 'APPROVED',
  category: 'UTILITY',
  body_text: '{{1}}',
  buttons: [{ type: 'URL', text: 'Open conversation', url: 'https://prima.test/inbox?c={{1}}' }],
} as unknown as MessageTemplate

function makeDb(existing: AgentHandoffDeliveryRecord | null = null) {
  const writes: { table: string; operation: string; payload: Record<string, unknown> }[] = []
  const db = {
    from(table: string) {
      let operation = 'select'
      let payload: Record<string, unknown> = {}
      const builder: Record<string, unknown> = {}
      builder.select = () => builder
      builder.eq = () => builder
      builder.insert = (value: Record<string, unknown>) => {
        operation = 'insert'
        payload = value
        writes.push({ table, operation, payload })
        return builder
      }
      builder.update = (value: Record<string, unknown>) => {
        operation = 'update'
        payload = value
        writes.push({ table, operation, payload })
        return builder
      }
      builder.maybeSingle = () => Promise.resolve({ data: existing, error: null })
      builder.single = () => Promise.resolve({
        data: table === 'notifications'
          ? { id: 'crm-notification-1' }
          : { id: existing?.id ?? 'delivery-1', ...payload },
        error: null,
      })
      builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: null, error: null })
      return builder
    },
  } as unknown as SupabaseClient
  return { db, writes }
}

function input(db: SupabaseClient) {
  return {
    db,
    accountId: 'account-1',
    conversationId: 'conversation-1',
    contactId: 'contact-1',
    agentUserId: 'agent-1',
    agentPhone: '+96550001234',
    summary: 'Customer: Noura\nConversation: conversation-1',
    template,
    whatsappConfig: { phone_number_id: 'phone-1', access_token: 'secret' },
    whatsappNotificationsEnabled: true,
    idempotencyKey: 'flow-run-1:agent-1',
  }
}

describe('updateAgentHandoffDeliveryStatus', () => {
  it('mirrors a Meta delivery status onto the agent notification row', async () => {
    const update = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }))
    const db = {
      from: vi.fn()
        .mockReturnValueOnce({
          select: () => ({ eq: () => ({
            maybeSingle: async () => ({ data: { id: 'delivery-1', status: 'sent' }, error: null }),
          }) }),
        })
        .mockReturnValueOnce({ update }),
    } as unknown as SupabaseClient

    const updated = await updateAgentHandoffDeliveryStatus(db, {
      whatsappMessageId: 'wamid.agent.1',
      status: 'delivered',
      timestamp: '2026-12-22T00:00:00.000Z',
    })

    expect(updated).toBe(true)
    expect(update).toHaveBeenCalledWith({
      status: 'delivered',
      updated_at: '2026-12-22T00:00:00.000Z',
    })
  })

  it('does not regress a read notification when an older delivered status arrives', async () => {
    const update = vi.fn()
    const db = {
      from: vi.fn(() => ({
        select: () => ({ eq: () => ({
          maybeSingle: async () => ({ data: { id: 'delivery-1', status: 'read' }, error: null }),
        }) }),
        update,
      })),
    } as unknown as SupabaseClient

    const updated = await updateAgentHandoffDeliveryStatus(db, {
      whatsappMessageId: 'wamid.agent.1',
      status: 'delivered',
      timestamp: '2026-12-22T00:00:00.000Z',
    })

    expect(updated).toBe(false)
    expect(update).not.toHaveBeenCalled()
  })
})

describe('notifyAgentOfHandoff', () => {
  it('creates CRM state first and sends the summary with the conversation UUID button', async () => {
    const { db, writes } = makeDb()
    const send = vi.fn(async () => ({ messageId: 'wamid.agent.1' }))
    const result = await notifyAgentOfHandoff({ ...input(db), send })

    expect(writes[0].table).toBe('notifications')
    expect(writes[1]).toMatchObject({
      table: 'agent_handoff_notifications',
      operation: 'insert',
      payload: { status: 'pending', idempotency_key: 'flow-run-1:agent-1' },
    })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      to: '96550001234',
      templateName: 'bp_agent_handoff_en',
      language: 'en',
      messageParams: {
        body: ['Customer: Noura\nConversation: conversation-1'],
        buttonParams: { 0: 'conversation-1' },
      },
    }))
    expect(result).toMatchObject({ status: 'sent', whatsapp_message_id: 'wamid.agent.1' })
  })

  it('keeps the CRM notification and records Meta failures', async () => {
    const { db, writes } = makeDb()
    const send = vi.fn(async () => { throw new Error('Meta rejected the template') })
    const result = await notifyAgentOfHandoff({ ...input(db), send })
    expect(result).toMatchObject({ status: 'failed', error_message: 'Meta rejected the template' })
    expect(writes.some((write) => write.table === 'notifications')).toBe(true)
  })

  it('does not attempt WhatsApp when the agent phone is missing', async () => {
    const { db } = makeDb()
    const send = vi.fn(async () => ({ messageId: 'wamid.unexpected' }))
    const result = await notifyAgentOfHandoff({ ...input(db), agentPhone: null, send })
    expect(result.status).toBe('failed')
    expect(send).not.toHaveBeenCalled()
  })

  it('retries a failed delivery without creating another CRM notification', async () => {
    const existing = {
      id: 'delivery-1',
      account_id: 'account-1',
      conversation_id: 'conversation-1',
      agent_user_id: 'agent-1',
      agent_phone: '+96550001234',
      template_name: 'bp_agent_handoff_en',
      summary_text: 'Summary',
      status: 'failed',
      whatsapp_message_id: null,
      error_message: 'Temporary Meta failure',
      idempotency_key: 'flow-run-1:agent-1',
      created_at: '2026-12-22T00:00:00.000Z',
      updated_at: '2026-12-22T00:00:00.000Z',
    } satisfies AgentHandoffDeliveryRecord
    const { db, writes } = makeDb(existing)
    const send = vi.fn(async () => ({ messageId: 'wamid.retry.1' }))
    const result = await notifyAgentOfHandoff({ ...input(db), send })

    expect(result).toMatchObject({ status: 'sent', whatsapp_message_id: 'wamid.retry.1' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({
      table: 'agent_handoff_notifications',
      operation: 'update',
      payload: { status: 'sent', whatsapp_message_id: 'wamid.retry.1' },
    })
  })

  it('returns a previously sent delivery without sending a duplicate', async () => {
    const existing = {
      id: 'delivery-1',
      account_id: 'account-1',
      conversation_id: 'conversation-1',
      agent_user_id: 'agent-1',
      agent_phone: '+96550001234',
      template_name: 'bp_agent_handoff_en',
      summary_text: 'Summary',
      status: 'sent',
      whatsapp_message_id: 'wamid.original',
      error_message: null,
      idempotency_key: 'flow-run-1:agent-1',
      created_at: '2026-12-22T00:00:00.000Z',
      updated_at: '2026-12-22T00:00:00.000Z',
    } satisfies AgentHandoffDeliveryRecord
    const { db, writes } = makeDb(existing)
    const send = vi.fn(async () => ({ messageId: 'wamid.duplicate' }))
    const result = await notifyAgentOfHandoff({ ...input(db), send })
    expect(result.whatsapp_message_id).toBe('wamid.original')
    expect(send).not.toHaveBeenCalled()
    expect(writes).toHaveLength(0)
  })
})
