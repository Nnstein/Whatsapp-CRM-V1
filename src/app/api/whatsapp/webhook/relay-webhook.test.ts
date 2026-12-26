import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  claimInboundMessage: vi.fn(async () => true),
  refreshAgentWindowIfKnownAgent: vi.fn(async () => false),
  tryHandleAgentInboundMessage: vi.fn(async () => ({ handled: false })),
  tryHandleCustomerRelayMessage: vi.fn(async () => ({ handled: false })),
  tryForwardCustomerReaction: vi.fn(async () => false),
  handleRelayStatusUpdate: vi.fn(async () => false),
  dispatchInboundToFlows: vi.fn(async () => ({ consumed: false, route: null })),
  dispatchInboundToAiReply: vi.fn(async () => undefined),
  dispatchHandoffIntent: vi.fn(async () => false),
  runAutomationsForTrigger: vi.fn(async () => 0),
  routingDecisions: [] as Array<{ accountId: string; metaMessageId: string; route: string }>,
  contactInserts: 0,
  messageInserts: 0,
  messageStatusUpdates: [] as Array<Record<string, unknown>>,
  afterPromises: [] as Promise<unknown>[],
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) =>
      new Response(JSON.stringify(body), { status: init?.status ?? 200 }),
  },
  after: (fn: () => unknown) => {
    const p = Promise.resolve().then(fn)
    h.afterPromises.push(p)
  },
}))

vi.mock('@/lib/whatsapp/webhook-signature', () => ({
  verifyMetaWebhookSignature: () => true,
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}))
vi.mock('@/lib/whatsapp/inbound-receipts', () => ({
  claimInboundMessage: h.claimInboundMessage,
}))
vi.mock('@/lib/handoff/relay-router', () => ({
  refreshAgentWindowIfKnownAgent: h.refreshAgentWindowIfKnownAgent,
  tryHandleAgentInboundMessage: h.tryHandleAgentInboundMessage,
  tryHandleCustomerRelayMessage: h.tryHandleCustomerRelayMessage,
  tryForwardCustomerReaction: h.tryForwardCustomerReaction,
}))
vi.mock('@/lib/handoff/relay-service', () => ({
  handleRelayStatusUpdate: h.handleRelayStatusUpdate,
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
  startFlowForContact: vi.fn(),
}))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
  runAutomationById: vi.fn(),
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/ai/cart-intent', () => ({
  dispatchCartIntent: vi.fn(async () => false),
}))
vi.mock('@/lib/ai/handoff-intent', () => ({
  dispatchHandoffIntent: h.dispatchHandoffIntent,
}))
vi.mock('@/lib/ai/extract-contact', () => ({
  dispatchContactEnrichment: vi.fn(async () => undefined),
}))
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: vi.fn(async () => null),
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: vi.fn(async () => undefined),
}))
vi.mock('@/lib/whatsapp/broadcast-replies', () => ({
  recordBroadcastReply: vi.fn(async () => undefined),
  resolveBroadcastReply: vi.fn(async () => null),
}))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: vi.fn(async () => ({
    id: 'contact-1',
    phone: '+96550009999',
    name: 'Noura',
    language: 'en',
  })),
  isUniqueViolation: () => false,
}))
vi.mock('@/lib/whatsapp/template-webhook', () => ({
  isTemplateWebhookField: () => false,
  handleTemplateWebhookChange: vi.fn(),
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      const filters: Record<string, unknown> = {}
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (k: string, v: unknown) => {
          filters[k] = v
          return builder
        },
        in: () => builder,
        limit: () => builder,
        order: () => builder,
        insert: (payload: Record<string, unknown>) => {
          if (table === 'contacts') h.contactInserts += 1
          if (table === 'messages') h.messageInserts += 1
          return {
            select: () => ({
              single: () =>
                Promise.resolve({
                  data: {
                    id: table === 'messages' ? 'msg-row-1' : 'row-1',
                    created_at: '2026-12-26T10:00:00.000Z',
                    ...payload,
                  },
                  error: null,
                }),
            }),
          }
        },
        update: (payload: Record<string, unknown>) => {
          if (table === 'whatsapp_inbound_receipts' && payload.routing_decision) {
            h.routingDecisions.push({
              accountId: String(filters.account_id ?? ''),
              metaMessageId: String(filters.meta_message_id ?? ''),
              route: String(payload.routing_decision),
            })
          }
          if (table === 'messages') {
            h.messageStatusUpdates.push(payload)
          }
          return builder
        },
        maybeSingle: () => {
          if (table === 'conversations') {
            return Promise.resolve({
              data: {
                id: 'conv-1',
                contact_id: 'contact-1',
                unread_count: 0,
                handling_mode: 'human',
                assigned_agent_id: 'agent-1',
              },
              error: null,
            })
          }
          return Promise.resolve({ data: null, error: null })
        },
        single: () => Promise.resolve({ data: { id: 'row-1' }, error: null }),
        then: (resolve: (v: unknown) => unknown) => {
          if (table === 'whatsapp_config') {
            return Promise.resolve({
              data: [
                {
                  id: 'cfg-1',
                  account_id: 'account-1',
                  user_id: 'owner-1',
                  phone_number_id: 'pn-1',
                  access_token: 'tok',
                },
              ],
              error: null,
            }).then(resolve)
          }
          if (table === 'messages') {
            return Promise.resolve({ data: null, count: 1, error: null }).then(resolve)
          }
          return Promise.resolve({ data: null, error: null }).then(resolve)
        },
      }
      return builder
    },
  }),
}))

import { POST } from './route'

async function postWebhook(entryValue: Record<string, unknown>) {
  const req = new Request('https://prima.test/api/whatsapp/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=ok' },
    body: JSON.stringify({
      entry: [{ id: 'waba-1', changes: [{ field: 'messages', value: entryValue }] }],
    }),
  })
  const res = await POST(req)
  await Promise.all(h.afterPromises)
  h.afterPromises = []
  return res
}

beforeEach(() => {
  vi.clearAllMocks()
  h.claimInboundMessage.mockResolvedValue(true)
  h.tryHandleAgentInboundMessage.mockResolvedValue({ handled: false })
  h.tryHandleCustomerRelayMessage.mockResolvedValue({ handled: false })
  h.routingDecisions = []
  h.contactInserts = 0
  h.messageInserts = 0
  h.messageStatusUpdates = []
  h.afterPromises = []
})

describe('webhook relay integration', () => {
  it('suppresses duplicate Meta webhook deliveries before any relay forward', async () => {
    h.claimInboundMessage.mockResolvedValueOnce(false)
    await postWebhook({
      metadata: { phone_number_id: 'pn-1' },
      contacts: [{ profile: { name: 'Sara' }, wa_id: '96550001111' }],
      messages: [
        {
          id: 'wamid.dup',
          from: '96550001111',
          timestamp: '1798280000',
          type: 'text',
          text: { body: 'hello' },
        },
      ],
    })
    expect(h.tryHandleAgentInboundMessage).not.toHaveBeenCalled()
    expect(h.tryHandleCustomerRelayMessage).not.toHaveBeenCalled()
  })

  it('intercepts active agent messages before contact creation and records agent_relay', async () => {
    h.tryHandleAgentInboundMessage.mockResolvedValueOnce({ handled: true })
    await postWebhook({
      metadata: { phone_number_id: 'pn-1' },
      contacts: [{ profile: { name: 'Sara' }, wa_id: '96550001111' }],
      messages: [
        {
          id: 'wamid.agent-1',
          from: '96550001111',
          timestamp: '1798280000',
          type: 'text',
          text: { body: 'Hi Noura!' },
        },
      ],
    })
    expect(h.refreshAgentWindowIfKnownAgent).toHaveBeenCalledTimes(1)
    expect(h.contactInserts).toBe(0)
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.routingDecisions.some((d) => d.route === 'agent_relay')).toBe(true)
  })

  it('saves customer message once, intercepts before flows/AI, and records customer_relay', async () => {
    h.tryHandleCustomerRelayMessage.mockResolvedValueOnce({ handled: true })
    await postWebhook({
      metadata: { phone_number_id: 'pn-1' },
      contacts: [{ profile: { name: 'Noura' }, wa_id: '96550009999' }],
      messages: [
        {
          id: 'wamid.cust-1',
          from: '96550009999',
          timestamp: '1798280000',
          type: 'text',
          text: { body: 'Still need help' },
        },
      ],
    })
    expect(h.messageInserts).toBe(1)
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    expect(h.dispatchHandoffIntent).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.routingDecisions.some((d) => d.route === 'customer_relay')).toBe(true)
  })

  it('writes error_message and invokes handleRelayStatusUpdate on failed status webhooks', async () => {
    await postWebhook({
      metadata: { phone_number_id: 'pn-1' },
      statuses: [
        {
          id: 'wamid.summary-1',
          status: 'failed',
          timestamp: '1798280000',
          recipient_id: '96550001111',
          errors: [{ code: 131047, title: 'Re-engagement message' }],
        },
      ],
    })
    expect(h.messageStatusUpdates[0]).toMatchObject({
      status: 'failed',
      error_message: '[131047] Re-engagement message',
    })
    expect(h.handleRelayStatusUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        whatsappMessageId: 'wamid.summary-1',
        status: 'failed',
        failureCode: '131047',
      }),
    )
  })
})
