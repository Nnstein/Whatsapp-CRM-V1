import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  endRelaySession: vi.fn(async () => ({
    ended: true,
    priorStatus: 'active',
    endedSession: null,
    promotedSession: null,
  })),
  convRow: { id: 'conv-1' } as Record<string, unknown> | null,
  sessionRow: { id: 'session-1' } as Record<string, unknown> | null,
  updatedConv: {
    id: 'conv-1',
    handling_mode: 'human',
    assigned_agent_id: 'admin-1',
    status: 'open',
  } as Record<string, unknown> | null,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (err: unknown) => {
    const status =
      err && typeof err === 'object' && 'status' in err
        ? Number((err as { status: number }).status)
        : 500
    const message = err instanceof Error ? err.message : String(err)
    return new Response(JSON.stringify({ error: message }), { status })
  },
}))
vi.mock('@/lib/handoff/relay-service', () => ({
  endRelaySession: h.endRelaySession,
}))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        maybeSingle: () =>
          Promise.resolve({
            data: table === 'agent_relay_sessions' ? h.sessionRow : h.updatedConv,
            error: null,
          }),
      }
      return builder
    },
  }),
}))

import { POST } from './route'

beforeEach(() => {
  vi.clearAllMocks()
  h.convRow = { id: 'conv-1' }
  h.sessionRow = { id: 'session-1' }
  h.requireRole.mockResolvedValue({
    accountId: 'account-1',
    userId: 'admin-1',
    supabase: {
      from: () => {
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          maybeSingle: () => Promise.resolve({ data: h.convRow, error: null }),
        }
        return builder
      },
    },
  })
})

describe('POST /api/conversations/[id]/relay/takeover', () => {
  it('returns 403 for read-only viewer and does not end the relay', async () => {
    h.requireRole.mockRejectedValueOnce(
      Object.assign(new Error("This action requires the 'agent' role or higher"), {
        status: 403,
      }),
    )
    const res = await POST(
      new Request('https://prima.test/api/conversations/conv-1/relay/takeover', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    )
    expect(res.status).toBe(403)
    expect(h.requireRole).toHaveBeenCalledWith('agent')
    expect(h.endRelaySession).not.toHaveBeenCalled()
  })

  it('returns 404 when conversation is outside caller account', async () => {
    h.convRow = null
    const res = await POST(
      new Request('https://prima.test/api/conversations/conv-x/relay/takeover', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'conv-x' }) },
    )
    expect(res.status).toBe(404)
    expect(h.endRelaySession).not.toHaveBeenCalled()
  })

  it('returns 404 when no open relay session exists', async () => {
    h.sessionRow = null
    const res = await POST(
      new Request('https://prima.test/api/conversations/conv-1/relay/takeover', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    )
    expect(res.status).toBe(404)
    expect(h.endRelaySession).not.toHaveBeenCalled()
  })

  it('calls endRelaySession with taken_over and caller userId', async () => {
    const res = await POST(
      new Request('https://prima.test/api/conversations/conv-1/relay/takeover', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    )
    expect(res.status).toBe(200)
    expect(h.requireRole).toHaveBeenCalledWith('agent')
    expect(h.endRelaySession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        reason: 'taken_over',
        takeoverUserId: 'admin-1',
      }),
    )
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.ended_session_id).toBe('session-1')
  })
})
