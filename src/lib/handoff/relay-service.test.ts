import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import {
  endRelaySession,
  flushPendingCustomerMessages,
  handleRelayStatusUpdate,
  startRelayHandoff,
  type RelayMetaDeps,
} from './relay-service'
import { RELAY_MESSAGES, RELAY_TEMPLATE_NAME } from './relay-types'
import type { AgentRelaySession } from '@/types'

function makeSession(overrides: Partial<AgentRelaySession> = {}): AgentRelaySession {
  return {
    id: 'session-1',
    account_id: 'account-1',
    conversation_id: 'conv-1',
    whatsapp_config_id: 'cfg-1',
    agent_user_id: 'agent-1',
    agent_phone: '96550001111',
    status: 'active',
    summary_text: 'Customer: Noura',
    summary_message_id: 'wamid.summary-1',
    summary_error: null,
    queued_at: '2026-12-26T10:00:00.000Z',
    started_at: '2026-12-26T10:00:00.000Z',
    ended_at: null,
    end_reason: null,
    last_relayed_customer_message_at: null,
    created_at: '2026-12-26T10:00:00.000Z',
    updated_at: '2026-12-26T10:00:00.000Z',
    ...overrides,
  }
}

interface DbConfig {
  tables?: Record<string, unknown>
  onRpc?: (name: string, args: Record<string, unknown>) => unknown
}

function makeMockDb(cfg: DbConfig = {}) {
  const updates: Array<{ table: string; payload: Record<string, unknown>; filters: Record<string, unknown> }> = []
  const upserts: Array<{ table: string; payload: Record<string, unknown> }> = []
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []

  const db = {
    from(table: string) {
      const filters: Record<string, unknown> = {}
      const state: { mode: 'select' | 'update' | 'upsert'; payload?: Record<string, unknown> } = {
        mode: 'select',
      }
      const resolveSingle = () => {
        const val = cfg.tables?.[table]
        if (typeof val === 'function') return val(filters)
        if (Array.isArray(val)) return val[0] ?? null
        return val ?? null
      }
      const resolveList = () => {
        const val = cfg.tables?.[table]
        if (typeof val === 'function') return val(filters)
        if (Array.isArray(val)) return val
        return val ? [val] : []
      }
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (k: string, v: unknown) => {
          filters[k] = v
          return builder
        },
        in: (k: string, v: unknown) => {
          filters[k] = v
          return builder
        },
        not: () => builder,
        gt: (k: string, v: unknown) => {
          filters[`gt:${k}`] = v
          return builder
        },
        order: () => builder,
        limit: () => builder,
        update: (payload: Record<string, unknown>) => {
          state.mode = 'update'
          state.payload = payload
          updates.push({ table, payload, filters })
          return builder
        },
        upsert: (payload: Record<string, unknown>) => {
          state.mode = 'upsert'
          upserts.push({ table, payload })
          return Promise.resolve({ error: null })
        },
        maybeSingle: () => Promise.resolve({ data: resolveSingle(), error: null }),
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({
            data: state.mode === 'update' ? null : resolveList(),
            error: null,
          }).then(resolve),
      }
      return builder
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args })
      const data = cfg.onRpc ? cfg.onRpc(name, args) : null
      return Promise.resolve({ data, error: null })
    },
  } as unknown as SupabaseClient

  return { db, updates, upserts, rpcCalls }
}

function makeDeps() {
  return {
    sendText: vi.fn(async () => ({ messageId: 'wamid.text-1' })),
    sendMedia: vi.fn(async () => ({ messageId: 'wamid.media-1' })),
    sendTemplate: vi.fn(async () => ({ messageId: 'wamid.tpl-1' })),
    decryptToken: (t: string) => `dec:${t}`,
    summarize: vi.fn(async () => 'Noura is asking for help choosing a product and wants confirmation on ingredients.'),
  } satisfies RelayMetaDeps
}

const BASE_TABLES = {
  conversations: {
    id: 'conv-1',
    contact_id: 'contact-1',
    assigned_agent_id: null,
    whatsapp_config_id: 'cfg-1',
    window_expires_at: '2099-01-01T00:00:00.000Z',
  },
  contacts: { id: 'contact-1', name: 'Noura', phone: '+96550009999', language: 'en' },
  account_handoff_settings: {
    whatsapp_notifications_enabled: true,
    default_agent_id: 'agent-1',
    language_assignments: {},
    topic_assignments: [],
  },
  profiles: { user_id: 'agent-1', notification_phone: '+96550001111' },
  whatsapp_config: { phone_number_id: 'pn-1', access_token: 'tok' },
  contact_tags: [{ tags: { name: 'vip' } }],
  messages: [{ sender_type: 'customer', content_text: 'Need help', content_type: 'text' }],
  message_templates: {
    id: 'tpl-1',
    name: RELAY_TEMPLATE_NAME,
    language: 'en',
    status: 'APPROVED',
    body_text: 'New customer waiting: {{1}}. Tap Start chat to reply.',
    buttons: [{ type: 'QUICK_REPLY', text: 'Start chat' }],
  },
}

describe('startRelayHandoff', () => {
  it('starts active immediately with free-form summary when agent window is open', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({
      tables: {
        ...BASE_TABLES,
        agent_whatsapp_windows: { window_expires_at: '2099-01-01T00:00:00.000Z' },
      },
      onRpc: (name) => {
        if (name === 'relay_create_handoff') {
          return { created: true, action: 'send_freeform', session: makeSession() }
        }
        return null
      },
    })

    const res = await startRelayHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conv-1',
      triggeringText: 'talk to human',
      deps,
    })

    expect(res).toEqual({ outcome: 'active', sessionId: 'session-1', reason: undefined })
    expect(deps.sendText).toHaveBeenCalledTimes(1)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: expect.stringContaining(RELAY_MESSAGES.FREEFORM_FOOTER),
      }),
    )
    expect(deps.summarize).toHaveBeenCalledTimes(1)
    expect(deps.sendTemplate).not.toHaveBeenCalled()
  })

  it('sends prima_agent_relay template and customer waiting message when window is closed', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({
      tables: {
        ...BASE_TABLES,
        agent_whatsapp_windows: null,
      },
      onRpc: (name) => {
        if (name === 'relay_create_handoff') {
          return {
            created: true,
            action: 'send_template',
            session: makeSession({ status: 'awaiting_start' }),
          }
        }
        return null
      },
    })

    const res = await startRelayHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conv-1',
      deps,
    })

    expect(res.outcome).toBe('awaiting_start')
    expect(deps.sendTemplate).toHaveBeenCalledTimes(1)
    expect(deps.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        templateName: RELAY_TEMPLATE_NAME,
      }),
    )
    const firstCall = deps.sendTemplate.mock.calls[0] as unknown as Array<{
      params?: string[]
    }>
    const param = firstCall?.[0]?.params?.[0] ?? ''
    expect(param).not.toMatch(/[\r\n\t]/)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550009999',
        text: expect.stringContaining('shortly'),
      }),
    )
  })

  it('queues second customer and sends waiting message unless skipped', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({
      tables: BASE_TABLES,
      onRpc: () => ({
        created: true,
        action: 'queued',
        session: makeSession({ status: 'queued' }),
      }),
    })

    const res = await startRelayHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conv-1',
      deps,
    })
    expect(res.outcome).toBe('queued')
    expect(deps.sendText).toHaveBeenCalledTimes(1)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ to: '96550009999' }),
    )
    expect(deps.sendTemplate).not.toHaveBeenCalled()

    deps.sendText.mockClear()
    await startRelayHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conv-1',
      skipCustomerWaitingMessage: true,
      deps,
    })
    expect(deps.sendText).not.toHaveBeenCalled()
  })

  it('falls back to CRM notification when relay is disabled or no agent resolves', async () => {
    const deps = makeDeps()
    const { db, rpcCalls } = makeMockDb({
      tables: {
        ...BASE_TABLES,
        account_handoff_settings: {
          whatsapp_notifications_enabled: false,
          default_agent_id: 'agent-1',
        },
      },
    })

    const res = await startRelayHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conv-1',
      deps,
    })
    expect(res.outcome).toBe('fallback')
    expect(rpcCalls.some((c) => c.name === 'create_handoff_notification')).toBe(true)
    expect(rpcCalls.some((c) => c.name === 'relay_create_handoff')).toBe(false)
  })

  it('advances queue cleanly across cascading summary failures without looping', async () => {
    const deps = makeDeps()
    deps.sendText
      .mockRejectedValueOnce(new Error('Meta 500 boom'))
      .mockRejectedValueOnce(new Error('Meta 500 boom again'))

    const s1 = makeSession({ id: 'session-1', conversation_id: 'conv-1' })
    const s2 = makeSession({ id: 'session-2', conversation_id: 'conv-2' })
    const { db, rpcCalls } = makeMockDb({
      tables: {
        ...BASE_TABLES,
        agent_whatsapp_windows: { window_expires_at: '2099-01-01T00:00:00.000Z' },
      },
      onRpc: (name, args) => {
        if (name === 'relay_create_handoff') {
          return { created: true, action: 'send_freeform', session: s1 }
        }
        if (name === 'relay_end_and_next' && args.p_session_id === 'session-1') {
          return {
            ended: true,
            prior_status: 'active',
            ended_session: { ...s1, status: 'ended', end_reason: 'summary_failed' },
            promoted_session: s2,
            promoted_action: 'send_freeform',
          }
        }
        if (name === 'relay_end_and_next' && args.p_session_id === 'session-2') {
          return {
            ended: true,
            prior_status: 'active',
            ended_session: { ...s2, status: 'ended', end_reason: 'summary_failed' },
            promoted_session: null,
            promoted_action: null,
          }
        }
        return null
      },
    })

    const res = await startRelayHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conv-1',
      deps,
    })

    expect(res.outcome).toBe('summary_failed')
    const endCalls = rpcCalls.filter((c) => c.name === 'relay_end_and_next')
    expect(endCalls).toHaveLength(2)
    expect(endCalls[0].args.p_end_reason).toBe('summary_failed')
    expect(endCalls[1].args.p_end_reason).toBe('summary_failed')
    const notifCalls = rpcCalls.filter((c) => c.name === 'create_handoff_notification')
    expect(notifCalls).toHaveLength(2)
  })
})

describe('endRelaySession', () => {
  it('stays silent to agent when taking over a queued session', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({
      tables: BASE_TABLES,
      onRpc: () => ({
        ended: true,
        prior_status: 'queued',
        ended_session: makeSession({ status: 'ended', end_reason: 'taken_over' }),
        promoted_session: null,
        promoted_action: null,
      }),
    })

    await endRelaySession({
      db,
      sessionId: 'session-1',
      reason: 'taken_over',
      takeoverUserId: 'admin-1',
      deps,
    })
    expect(deps.sendText).not.toHaveBeenCalled()
  })

  it('notifies agent when an active session is taken over', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({
      tables: BASE_TABLES,
      onRpc: () => ({
        ended: true,
        prior_status: 'active',
        ended_session: makeSession({ status: 'ended', end_reason: 'taken_over' }),
        promoted_session: null,
        promoted_action: null,
      }),
    })

    await endRelaySession({
      db,
      sessionId: 'session-1',
      reason: 'taken_over',
      takeoverUserId: 'admin-1',
      deps,
    })
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: RELAY_MESSAGES.TAKEN_OVER,
      }),
    )
  })

  it('dispatches summaries for both agent-id and phone-queued sessions promoted after reassignment', async () => {
    const deps = makeDeps()
    const ended = makeSession({
      id: 'session-a1',
      agent_user_id: 'agent-a',
      agent_phone: '96550001111',
    })
    const promotedAgentA = makeSession({
      id: 'session-a2',
      conversation_id: 'conv-a2',
      agent_user_id: 'agent-a',
      agent_phone: '96550002222',
      summary_text: 'Customer for Agent A on new phone',
      status: 'active',
    })
    const promotedAgentB = makeSession({
      id: 'session-b1',
      conversation_id: 'conv-b1',
      agent_user_id: 'agent-b',
      agent_phone: '96550001111',
      summary_text: 'Customer for Agent B on reassigned phone',
      status: 'active',
    })
    const { db } = makeMockDb({
      tables: BASE_TABLES,
      onRpc: () => ({
        ended: true,
        prior_status: 'active',
        ended_session: { ...ended, status: 'ended', end_reason: 'agent_end' },
        promoted_session: promotedAgentA,
        promoted_action: 'send_freeform',
        promoted_sessions: [
          { session: promotedAgentA, action: 'send_freeform' },
          { session: promotedAgentB, action: 'send_freeform' },
        ],
      }),
    })

    const res = await endRelaySession({
      db,
      sessionId: 'session-a1',
      reason: 'agent_end',
      deps,
    })

    expect(res.ended).toBe(true)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: RELAY_MESSAGES.ENDED_NEXT,
      }),
    )
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550002222',
        text: expect.stringContaining('Customer for Agent A on new phone'),
      }),
    )
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: expect.stringContaining('Customer for Agent B on reassigned phone'),
      }),
    )
  })
})

describe('handleRelayStatusUpdate', () => {
  it('retries once as template on late 131047 failure for active summary message', async () => {
    const deps = makeDeps()
    const { db, upserts, updates } = makeMockDb({
      tables: {
        ...BASE_TABLES,
        agent_relay_sessions: makeSession({
          status: 'active',
          summary_message_id: 'wamid.summary-1',
        }),
      },
    })

    const handled = await handleRelayStatusUpdate(db, {
      whatsappMessageId: 'wamid.summary-1',
      status: 'failed',
      failureCode: '131047',
      failureMessage: 'Re-engagement message',
      deps,
    })

    expect(handled).toBe(true)
    expect(upserts.some((u) => u.table === 'agent_whatsapp_windows')).toBe(true)
    expect(
      updates.some(
        (u) => u.table === 'agent_relay_sessions' && u.payload.status === 'awaiting_start',
      ),
    ).toBe(true)
    expect(deps.sendTemplate).toHaveBeenCalledTimes(1)
  })

  it('ends session with summary_failed and promotes next on late 131026 failure', async () => {
    const deps = makeDeps()
    const next = makeSession({ id: 'session-2', conversation_id: 'conv-2', status: 'awaiting_start' })
    const { db, rpcCalls } = makeMockDb({
      tables: {
        ...BASE_TABLES,
        agent_relay_sessions: makeSession({
          status: 'active',
          summary_message_id: 'wamid.summary-1',
        }),
      },
      onRpc: (name) => {
        if (name === 'relay_end_and_next') {
          return {
            ended: true,
            prior_status: 'active',
            ended_session: makeSession({ status: 'ended', end_reason: 'summary_failed' }),
            promoted_session: next,
            promoted_action: 'send_template',
          }
        }
        return null
      },
    })

    const handled = await handleRelayStatusUpdate(db, {
      whatsappMessageId: 'wamid.summary-1',
      status: 'failed',
      failureCode: '131026',
      failureMessage: 'Undeliverable',
      deps,
    })

    expect(handled).toBe(true)
    expect(
      rpcCalls.some(
        (c) => c.name === 'relay_end_and_next' && c.args.p_end_reason === 'summary_failed',
      ),
    ).toBe(true)
    expect(deps.sendTemplate).toHaveBeenCalledTimes(1)
  })

  it('marks relayed agent message failed and notifies agent on late delivery failure', async () => {
    const deps = makeDeps()
    const { db, updates } = makeMockDb({
      tables: {
        ...BASE_TABLES,
        agent_relay_sessions: (filters: Record<string, unknown>) =>
          filters.summary_message_id ? null : makeSession({ status: 'active' }),
        messages: {
          id: 'msg-99',
          sender_type: 'agent',
          relay_session_id: 'session-1',
        },
      },
    })

    const handled = await handleRelayStatusUpdate(db, {
      whatsappMessageId: 'wamid.relayed-1',
      status: 'failed',
      failureCode: '131026',
      failureMessage: 'Undeliverable',
      deps,
    })

    expect(handled).toBe(true)
    expect(
      updates.some(
        (u) =>
          u.table === 'messages' &&
          u.payload.status === 'failed' &&
          String(u.payload.error_message).includes('131026'),
      ),
    ).toBe(true)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: expect.stringContaining("Couldn't deliver"),
      }),
    )
  })
})

describe('flushPendingCustomerMessages', () => {
  it('forwards held text and media in order and advances watermark', async () => {
    const deps = makeDeps()
    const { db, updates } = makeMockDb({
      tables: {
        messages: [
          {
            id: 'm1',
            content_type: 'text',
            content_text: 'first message',
            media_url: null,
            created_at: '2026-12-26T10:01:00.000Z',
          },
          {
            id: 'm2',
            content_type: 'image',
            content_text: 'damage photo',
            media_url: '/api/whatsapp/media/media-999',
            created_at: '2026-12-26T10:02:00.000Z',
          },
        ],
      },
    })

    const count = await flushPendingCustomerMessages({
      db,
      session: makeSession(),
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      deps,
    })

    expect(count).toBe(2)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ to: '96550001111', text: 'first message' }),
    )
    expect(deps.sendMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        kind: 'image',
        mediaId: 'media-999',
        caption: 'damage photo',
      }),
    )
    expect(
      updates.some(
        (u) =>
          u.table === 'agent_relay_sessions' &&
          u.payload.last_relayed_customer_message_at === '2026-12-26T10:02:00.000Z',
      ),
    ).toBe(true)
  })
})
