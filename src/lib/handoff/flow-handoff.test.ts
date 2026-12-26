import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { notifyFlowHandoff } from './flow-handoff'

const h = vi.hoisted(() => ({
  startRelay: vi.fn(async () => ({ outcome: 'active' as const, sessionId: 'session-1' })),
}))

vi.mock('./relay-service', () => ({ startRelayHandoff: h.startRelay }))

beforeEach(() => h.startRelay.mockClear())

describe('notifyFlowHandoff', () => {
  it('delegates flow handoffs to startRelayHandoff with flow context', async () => {
    const db = {} as SupabaseClient
    const res = await notifyFlowHandoff({
      db,
      accountId: 'account-1',
      conversationId: 'conversation-1',
      flowRunId: 'flow-run-1',
      assignedAgentId: 'agent-1',
      note: 'Needs human help',
    })

    expect(res).toEqual({ outcome: 'active', sessionId: 'session-1' })
    expect(h.startRelay).toHaveBeenCalledWith({
      db,
      accountId: 'account-1',
      conversationId: 'conversation-1',
      flowRunId: 'flow-run-1',
      assignedAgentId: 'agent-1',
      note: 'Needs human help',
      skipCustomerWaitingMessage: undefined,
    })
  })
})
