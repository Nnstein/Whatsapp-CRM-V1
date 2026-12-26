import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  existingProfiles: [] as Array<{ user_id: string; notification_phone: string | null }>,
  settingsUpserts: [] as Array<Record<string, unknown>>,
  profileUpdates: [] as Array<Record<string, unknown>>,
  phoneUpdateError: null as { code?: string; message: string } | null,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (err: unknown) => {
    const status =
      err && typeof err === 'object' && 'status' in err
        ? Number((err as { status: number }).status)
        : 500
    return new Response(JSON.stringify({ error: String(err) }), { status })
  },
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        upsert: (payload: Record<string, unknown>) => {
          if (table === 'account_handoff_settings') h.settingsUpserts.push(payload)
          return Promise.resolve({ error: null })
        },
        update: (payload: Record<string, unknown>) => {
          if (table === 'profiles') h.profileUpdates.push(payload)
          const chain: Record<string, unknown> = {
            eq: () => chain,
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve({ error: h.phoneUpdateError }).then(resolve),
          }
          return chain
        },
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({
            data: table === 'profiles' ? h.existingProfiles : [],
            error: null,
          }).then(resolve),
      }
      return builder
    },
  }),
}))

import { PUT } from './route'

beforeEach(() => {
  vi.clearAllMocks()
  h.existingProfiles = []
  h.settingsUpserts = []
  h.profileUpdates = []
  h.phoneUpdateError = null
  h.requireRole.mockResolvedValue({
    account: { id: 'account-1' },
    userId: 'admin-1',
  })
})

function putRequest(body: Record<string, unknown>) {
  return new Request('https://prima.test/api/account/handoff-settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('PUT /api/account/handoff-settings — duplicate agent phones', () => {
  it('rejects duplicate normalized numbers across submitted entries before writing', async () => {
    const res = await PUT(
      putRequest({
        settings: { whatsapp_notifications_enabled: true },
        agent_phones: {
          'agent-1': '+965 5000 1111',
          'agent-2': '96550001111',
        },
      }),
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toMatch(/duplicate/i)
    expect(h.settingsUpserts).toHaveLength(0)
    expect(h.profileUpdates).toHaveLength(0)
  })

  it('rejects a phone that conflicts with another member stored phone', async () => {
    h.existingProfiles = [
      { user_id: 'agent-1', notification_phone: '+96550001111' },
      { user_id: 'agent-2', notification_phone: null },
    ]
    const res = await PUT(
      putRequest({
        settings: { whatsapp_notifications_enabled: true },
        agent_phones: {
          'agent-2': '+965 5000-1111',
        },
      }),
    )
    expect(res.status).toBe(400)
    expect(h.settingsUpserts).toHaveLength(0)
    expect(h.profileUpdates).toHaveLength(0)
  })

  it('allows distinct numbers and clearing a phone', async () => {
    h.existingProfiles = [
      { user_id: 'agent-1', notification_phone: '+96550001111' },
      { user_id: 'agent-2', notification_phone: '+96550002222' },
    ]
    const res = await PUT(
      putRequest({
        settings: { whatsapp_notifications_enabled: true },
        agent_phones: {
          'agent-1': '',
          'agent-2': '+96550001111',
        },
      }),
    )
    expect(res.status).toBe(200)
    expect(h.settingsUpserts).toHaveLength(1)
    expect(h.profileUpdates).toHaveLength(2)
  })

  it('maps Postgres unique violation (23505) on profiles update to HTTP 400', async () => {
    h.phoneUpdateError = { code: '23505', message: 'duplicate key value' }
    const res = await PUT(
      putRequest({
        settings: { whatsapp_notifications_enabled: true },
        agent_phones: {
          'agent-1': '+96550001111',
        },
      }),
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toMatch(/duplicate/i)
  })
})
