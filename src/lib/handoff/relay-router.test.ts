import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import {
  refreshAgentWindowIfKnownAgent,
  tryHandleAgentInboundMessage,
  tryHandleCustomerRelayMessage,
} from './relay-router'
import { RELAY_MESSAGES, RELAY_TEMPLATE_NAME } from './relay-types'
import type { AgentRelaySession } from '@/types'

const serviceMocks = vi.hoisted(() => ({
  endRelaySession: vi.fn(async () => ({ ended: true, priorStatus: 'active', endedSession: null, promotedSession: null })),
  flushPendingCustomerMessages: vi.fn(async () => 0),
  sendRelayReengagementTemplate: vi.fn(async () => ({ ok: true as const, messageId: 'wamid.reengage' })),
}))

vi.mock('./relay-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./relay-service')>()
  return {
    ...actual,
    endRelaySession: serviceMocks.endRelaySession,
    flushPendingCustomerMessages: serviceMocks.flushPendingCustomerMessages,
    sendRelayReengagementTemplate: serviceMocks.sendRelayReengagementTemplate,
  }
})

function makeSession(overrides: Partial<AgentRelaySession> = {}): AgentRelaySession {
  return {
    id: 'session-1',
    account_id: 'account-1',
    conversation_id: 'conv-1',
    whatsapp_config_id: 'cfg-1',
    agent_user_id: 'agent-1',
    agent_phone: '96550001111',
    status: 'active',
    summary_text: 'Customer: Noura\nTopic: Returns',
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

function makeMockDb(tables: Record<string, unknown>, onRpc?: (name: string, args: Record<string, unknown>) => unknown) {
  const inserts: Array<{ table: string; payload: Record<string, unknown> }> = []
  const updates: Array<{ table: string; payload: Record<string, unknown>; filters: Record<string, unknown> }> = []
  const upserts: Array<{ table: string; payload: Record<string, unknown> }> = []
  const queries: Array<{ table: string; filters: Record<string, unknown> }> = []
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []

  const db = {
    from(table: string) {
      const filters: Record<string, unknown> = {}
      const state: { mode: 'select' | 'insert' | 'update' | 'upsert' } = { mode: 'select' }
      const getVal = () => {
        const val = tables[table]
        if (typeof val === 'function') return val(filters)
        return val ?? null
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
        insert: (payload: Record<string, unknown>) => {
          state.mode = 'insert'
          inserts.push({ table, payload })
          return Promise.resolve({ error: null })
        },
        update: (payload: Record<string, unknown>) => {
          state.mode = 'update'
          updates.push({ table, payload, filters })
          return builder
        },
        upsert: (payload: Record<string, unknown>) => {
          state.mode = 'upsert'
          upserts.push({ table, payload })
          return Promise.resolve({ error: null })
        },
        maybeSingle: () => {
          queries.push({ table, filters: { ...filters } })
          const v = getVal()
          return Promise.resolve({ data: Array.isArray(v) ? (v[0] ?? null) : v, error: null })
        },
        then: (resolve: (v: unknown) => unknown) => {
          queries.push({ table, filters: { ...filters } })
          const v = getVal()
          const data =
            state.mode === 'update'
              ? null
              : Array.isArray(v)
                ? v
                : v
                  ? [v]
                  : []
          return Promise.resolve({ data, error: null }).then(resolve)
        },
      }
      return builder
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args })
      const data = onRpc ? onRpc(name, args) : null
      return Promise.resolve({ data, error: null })
    },
  } as unknown as SupabaseClient

  return { db, inserts, updates, upserts, queries, rpcCalls }
}

function makeDeps() {
  return {
    sendText: vi.fn(async () => ({ messageId: 'wamid.out-text' })),
    sendMedia: vi.fn(async () => ({ messageId: 'wamid.out-media' })),
  }
}

beforeEach(() => {
  serviceMocks.endRelaySession.mockClear()
  serviceMocks.flushPendingCustomerMessages.mockClear()
  serviceMocks.sendRelayReengagementTemplate.mockClear()
})

describe('refreshAgentWindowIfKnownAgent', () => {
  it('refreshes window for a known agent phone even without an open session', async () => {
    const { db, upserts } = makeMockDb({
      profiles: [{ notification_phone: '+965 5000 1111' }],
    })
    const refreshed = await refreshAgentWindowIfKnownAgent(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      senderPhone: '96550001111',
      timestampSec: '1798280000',
    })
    expect(refreshed).toBe(true)
    expect(upserts).toHaveLength(1)
    expect(upserts[0].table).toBe('agent_whatsapp_windows')
    expect(upserts[0].payload.agent_phone).toBe('96550001111')
  })
})

describe('tryHandleAgentInboundMessage', () => {
  it('treats known agent with no open session as normal customer (handled=false)', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({ agent_relay_sessions: null })
    const res = await tryHandleAgentInboundMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      message: { id: 'm1', from: '96550001111', timestamp: '1798280000', type: 'text', text: { body: 'hi' } },
      deps,
    })
    expect(res.handled).toBe(false)
    expect(deps.sendText).not.toHaveBeenCalled()
  })

  it('scopes open session lookup by account_id and whatsapp_config_id (multi-tenant isolation)', async () => {
    const deps = makeDeps()
    const { db, queries } = makeMockDb({
      agent_relay_sessions: (filters: Record<string, unknown>) =>
        filters.account_id === 'account-A' && filters.whatsapp_config_id === 'cfg-A'
          ? makeSession({ account_id: 'account-A', whatsapp_config_id: 'cfg-A' })
          : null,
    })

    const res = await tryHandleAgentInboundMessage(db, {
      accountId: 'account-B',
      whatsappConfigId: 'cfg-B',
      phoneNumberId: 'pn-B',
      accessToken: 'tok',
      message: { id: 'm1', from: '96550001111', timestamp: '1798280000', type: 'text', text: { body: 'hi' } },
      deps,
    })
    expect(res.handled).toBe(false)
    expect(queries[0].filters.account_id).toBe('account-B')
    expect(queries[0].filters.whatsapp_config_id).toBe('cfg-B')
  })

  it('rejects stale Start chat button tap when no session is open', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({
      agent_relay_sessions: (filters: Record<string, unknown>) =>
        filters.status === 'ended' ? { id: 'old-session' } : null,
    })
    const res = await tryHandleAgentInboundMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      message: {
        id: 'm1',
        from: '96550001111',
        timestamp: '1798280000',
        type: 'button',
        button: { payload: 'RELAY_START', text: 'Start chat' },
        context: { id: 'wamid.old-summary' },
      },
      deps,
    })
    expect(res.handled).toBe(true)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: RELAY_MESSAGES.STALE_BUTTON,
      }),
    )
  })

  it('rejects mismatched Start chat button tap when another session is active', async () => {
    const deps = makeDeps()
    const { db, rpcCalls } = makeMockDb({
      agent_relay_sessions: makeSession({
        status: 'awaiting_start',
        summary_message_id: 'wamid.current-summary',
      }),
    })
    const res = await tryHandleAgentInboundMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      message: {
        id: 'm1',
        from: '96550001111',
        timestamp: '1798280000',
        type: 'button',
        button: { payload: 'RELAY_START', text: 'Start chat' },
        context: { id: 'wamid.old-summary' },
      },
      deps,
    })
    expect(res.handled).toBe(true)
    expect(rpcCalls).toHaveLength(0)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: RELAY_MESSAGES.STALE_BUTTON }),
    )
  })

  it('activates awaiting_start session on matching Start chat tap and flushes pending messages', async () => {
    const deps = makeDeps()
    const session = makeSession({ status: 'awaiting_start', summary_message_id: 'wamid.summary-1' })
    const { db, rpcCalls } = makeMockDb(
      { agent_relay_sessions: session },
      (name) => (name === 'relay_activate_session' ? { activated: true, session: { ...session, status: 'active' } } : null),
    )

    const res = await tryHandleAgentInboundMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      message: {
        id: 'm1',
        from: '96550001111',
        timestamp: '1798280000',
        type: 'button',
        button: { payload: 'RELAY_START', text: 'Start chat' },
        context: { id: 'wamid.summary-1' },
      },
      deps,
    })

    expect(res.handled).toBe(true)
    expect(rpcCalls[0].name).toBe('relay_activate_session')
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: expect.stringContaining(RELAY_MESSAGES.CONNECTED),
      }),
    )
    expect(serviceMocks.flushPendingCustomerMessages).toHaveBeenCalledTimes(1)
  })

  it('intercepts /end case-insensitively and never forwards to customer', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({ agent_relay_sessions: makeSession() })
    const res = await tryHandleAgentInboundMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      message: { id: 'm1', from: '96550001111', timestamp: '1798280000', type: 'text', text: { body: ' /END ' } },
      deps,
    })
    expect(res.handled).toBe(true)
    expect(serviceMocks.endRelaySession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', reason: 'agent_end' }),
    )
    expect(deps.sendText).not.toHaveBeenCalled()
  })

  it('relays agent text and media using mediaId and stores sender_id + relay_session_id', async () => {
    const deps = makeDeps()
    const { db, inserts } = makeMockDb({
      agent_relay_sessions: makeSession(),
      conversations: { id: 'conv-1', contact_id: 'c1', window_expires_at: '2099-01-01T00:00:00.000Z' },
      contacts: { phone: '+96550009999' },
    })

    await tryHandleAgentInboundMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      message: {
        id: 'm1',
        from: '96550001111',
        timestamp: '1798280000',
        type: 'image',
        image: { id: 'img-55', mime_type: 'image/jpeg', caption: 'here is the shade' },
      },
      deps,
    })

    expect(deps.sendMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550009999',
        kind: 'image',
        mediaId: 'img-55',
        caption: 'here is the shade',
      }),
    )
    expect(inserts[0]).toMatchObject({
      table: 'messages',
      payload: expect.objectContaining({
        sender_type: 'agent',
        sender_id: 'agent-1',
        relay_session_id: 'session-1',
        media_url: '/api/whatsapp/media/img-55',
        status: 'sent',
      }),
    })
  })

  it('blocks agent reply and stores failed message when customer 24h window is closed', async () => {
    const deps = makeDeps()
    const { db, inserts } = makeMockDb({
      agent_relay_sessions: makeSession(),
      conversations: { id: 'conv-1', contact_id: 'c1', window_expires_at: '2020-01-01T00:00:00.000Z' },
      contacts: { phone: '+96550009999' },
    })

    await tryHandleAgentInboundMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      message: { id: 'm1', from: '96550001111', timestamp: '1798280000', type: 'text', text: { body: 'Hello?' } },
      deps,
    })

    expect(inserts[0].payload.status).toBe('failed')
    expect(deps.sendText).toHaveBeenCalledTimes(1)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: RELAY_MESSAGES.CUSTOMER_WINDOW_CLOSED,
      }),
    )
  })
})

describe('tryHandleCustomerRelayMessage', () => {
  it('forwards active customer text verbatim (no prefix) and updates watermark', async () => {
    const deps = makeDeps()
    const { db, updates } = makeMockDb({
      agent_relay_sessions: makeSession({ status: 'active' }),
      agent_whatsapp_windows: { window_expires_at: '2099-01-01T00:00:00.000Z' },
    })

    const res = await tryHandleCustomerRelayMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      conversationId: 'conv-1',
      messageRowId: 'msg-1',
      messageCreatedAt: '2026-12-26T10:05:00.000Z',
      message: { id: 'm-cust', from: '96550009999', timestamp: '1798280000', type: 'text', text: { body: 'Is it in stock?' } },
      deps,
    })

    expect(res.handled).toBe(true)
    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ to: '96550001111', text: 'Is it in stock?' }),
    )
    expect(
      updates.some(
        (u) =>
          u.table === 'agent_relay_sessions' &&
          u.payload.last_relayed_customer_message_at === '2026-12-26T10:05:00.000Z',
      ),
    ).toBe(true)
  })

  it('holds message and re-engages agent with template if agent window expired mid-relay', async () => {
    const deps = makeDeps()
    const { db, updates } = makeMockDb({
      agent_relay_sessions: makeSession({ status: 'active' }),
      agent_whatsapp_windows: { window_expires_at: '2020-01-01T00:00:00.000Z' },
    })

    const res = await tryHandleCustomerRelayMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      conversationId: 'conv-1',
      messageRowId: 'msg-1',
      messageCreatedAt: '2026-12-26T10:05:00.000Z',
      message: { id: 'm-cust', from: '96550009999', timestamp: '1798280000', type: 'text', text: { body: 'Still there?' } },
      deps,
    })

    expect(res.handled).toBe(true)
    expect(deps.sendText).not.toHaveBeenCalled()
    expect(updates.some((u) => u.table === 'agent_relay_sessions' && u.payload.status === 'awaiting_start')).toBe(true)
    expect(serviceMocks.sendRelayReengagementTemplate).toHaveBeenCalledTimes(1)
    void RELAY_TEMPLATE_NAME
  })

  it('sends short unsupported notice for customer location messages', async () => {
    const deps = makeDeps()
    const { db } = makeMockDb({
      agent_relay_sessions: makeSession({ status: 'active' }),
      agent_whatsapp_windows: { window_expires_at: '2099-01-01T00:00:00.000Z' },
    })

    await tryHandleCustomerRelayMessage(db, {
      accountId: 'account-1',
      whatsappConfigId: 'cfg-1',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      conversationId: 'conv-1',
      messageRowId: 'msg-1',
      messageCreatedAt: '2026-12-26T10:05:00.000Z',
      message: { id: 'm-loc', from: '96550009999', timestamp: '1798280000', type: 'location' },
      deps,
    })

    expect(deps.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '96550001111',
        text: '[Customer sent a location. View it in Prima.]',
      }),
    )
  })
})
