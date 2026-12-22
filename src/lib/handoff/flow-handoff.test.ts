import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { notifyFlowHandoff } from './flow-handoff'

const h = vi.hoisted(() => ({
  notify: vi.fn(async (input: Record<string, unknown>) => ({ id: 'delivery-1', ...input })),
}))

vi.mock('./agent-notification', () => ({ notifyAgentOfHandoff: h.notify }))

function makeDb(options: { assignedAgentId?: string | null; defaultAgentId?: string | null }) {
  const rows: Record<string, unknown> = {
    conversations: {
      id: 'conversation-1',
      contact_id: 'contact-1',
      assigned_agent_id: options.assignedAgentId ?? null,
      whatsapp_config_id: 'config-1',
    },
    contacts: { id: 'contact-1', name: 'Noura', phone: '+96550001234', language: 'en' },
    flow_runs: {
      vars: {
        support_category: 'Returns',
        selected_offer: 'Lipstick',
        order_number: 'ZID-1001',
      },
    },
    account_handoff_settings: {
      whatsapp_notifications_enabled: true,
      default_agent_id: options.defaultAgentId ?? null,
      notification_template_name: 'bp_agent_handoff_en',
      notification_template_language: 'en',
      language_assignments: {},
      topic_assignments: [],
    },
    profiles: { user_id: 'agent-1', notification_phone: '+96550001111' },
    message_templates: {
      id: 'template-1',
      name: 'bp_agent_handoff_en',
      language: 'en',
      status: 'APPROVED',
      body_text: '{{1}}',
      buttons: [],
    },
    whatsapp_config: { phone_number_id: 'phone-1', access_token: 'secret' },
  }
  const rpcCalls: Record<string, unknown>[] = []
  const db = {
    from(table: string) {
      const builder: Record<string, unknown> = {}
      builder.select = () => builder
      builder.eq = () => builder
      builder.maybeSingle = () => Promise.resolve({ data: rows[table] ?? null, error: null })
      builder.update = () => ({ eq: () => ({ eq: () => Promise.resolve({ error: null }) }) })
      builder.then = (resolve: (value: unknown) => unknown) => resolve({
        data: table === 'contact_tags' ? [{ tags: { name: 'vip' } }] : rows[table] ?? null,
        error: null,
      })
      return builder
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      return Promise.resolve({ error: null })
    },
  } as unknown as SupabaseClient
  return { db, rpcCalls }
}

beforeEach(() => h.notify.mockClear())

describe('notifyFlowHandoff', () => {
  it('resolves the responsible agent and builds a contextual summary', async () => {
    const { db } = makeDb({ defaultAgentId: 'agent-1' })
    await notifyFlowHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conversation-1',
      flowRunId: 'flow-run-1',
      baseUrl: 'https://prima.test',
    })

    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'account-1',
      conversationId: 'conversation-1',
      contactId: 'contact-1',
      agentUserId: 'agent-1',
      agentPhone: '+96550001111',
      idempotencyKey: 'flow-run-1:agent-1',
      whatsappNotificationsEnabled: true,
    }))
    const summary = h.notify.mock.calls[0][0].summary as string
    expect(summary).toContain('Customer: Noura')
    expect(summary).toContain('Topic: Returns — Lipstick')
    expect(summary).toContain('Order: ZID-1001')
    expect(summary).toContain('Tags: vip')
    expect(summary).toContain('Open: https://prima.test/inbox?c=conversation-1')
  })

  it('keeps an unassigned handoff in the CRM without inventing an agent', async () => {
    const { db, rpcCalls } = makeDb({})
    await notifyFlowHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conversation-1',
      flowRunId: 'flow-run-1',
    })
    expect(h.notify).not.toHaveBeenCalled()
    expect(rpcCalls[0]).toMatchObject({ name: 'create_handoff_notification' })
  })
})
