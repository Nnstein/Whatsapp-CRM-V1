import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  submitMessageTemplate: vi.fn(async () => ({ id: 'meta-tpl-1', status: 'PENDING' })),
  upsertedRow: null as Record<string, unknown> | null,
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
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: h.submitMessageTemplate,
}))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        limit: () => builder,
        upsert: (payload: Record<string, unknown>) => {
          h.upsertedRow = payload
          return builder
        },
        single: () =>
          Promise.resolve({
            data: {
              name: h.upsertedRow?.name,
              language: h.upsertedRow?.language,
              status: h.upsertedRow?.status,
              category: h.upsertedRow?.category,
              rejection_reason: null,
            },
            error: null,
          }),
        maybeSingle: () =>
          Promise.resolve({
            data:
              table === 'whatsapp_config'
                ? { waba_id: 'waba-1', access_token: 'tok' }
                : null,
            error: null,
          }),
      }
      return builder
    },
  }),
}))

import { POST } from './route'

const origDryRun = process.env.WHATSAPP_TEMPLATES_DRY_RUN

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.WHATSAPP_TEMPLATES_DRY_RUN
  h.upsertedRow = null
  h.requireRole.mockResolvedValue({
    account: { id: 'account-1' },
    userId: 'admin-1',
  })
})

afterEach(() => {
  if (origDryRun === undefined) delete process.env.WHATSAPP_TEMPLATES_DRY_RUN
  else process.env.WHATSAPP_TEMPLATES_DRY_RUN = origDryRun
})

describe('POST /api/account/handoff-settings/template', () => {
  it('enforces admin role', async () => {
    h.requireRole.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
    const res = await POST()
    expect(res.status).toBe(403)
    expect(h.submitMessageTemplate).not.toHaveBeenCalled()
  })

  it('submits fixed prima_agent_relay UTILITY en template with Start chat quick reply', async () => {
    const res = await POST()
    expect(res.status).toBe(200)
    expect(h.submitMessageTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        wabaId: 'waba-1',
        payload: expect.objectContaining({
          name: 'prima_agent_relay',
          category: 'UTILITY',
          language: 'en',
        }),
      }),
    )
    expect(h.upsertedRow?.name).toBe('prima_agent_relay')
    expect(h.upsertedRow?.status).toBe('PENDING')
  })

  it('honors WHATSAPP_TEMPLATES_DRY_RUN=true without calling Meta', async () => {
    process.env.WHATSAPP_TEMPLATES_DRY_RUN = 'true'
    const res = await POST()
    expect(res.status).toBe(200)
    expect(h.submitMessageTemplate).not.toHaveBeenCalled()
    const body = (await res.json()) as { dry_run?: boolean; template?: { name: string } }
    expect(body.dry_run).toBe(true)
    expect(body.template?.name).toBe('prima_agent_relay')
  })
})
