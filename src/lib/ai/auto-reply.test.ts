import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AiError, type AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  startRelayHandoff: vi.fn(
    async (): Promise<{ outcome: 'active' | 'fallback' | 'queued' | 'awaiting_start'; sessionId?: string }> => ({
      outcome: 'active',
      sessionId: 's1',
    }),
  ),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    rpcCalls: [] as { name: string; args: unknown }[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }))
vi.mock('@/lib/handoff/relay-service', () => ({ startRelayHandoff: h.startRelayHandoff }))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = payload
          return { eq: () => Promise.resolve({ error: null }) }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    embeddingsApiKey: null,
    autoEnrichContactsEnabled: true,
    autoEnrichMaxMessages: 5,
    ...overrides,
  }
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.updatePayload = null
  h.state.rpcCalls = []
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.startRelayHandoff.mockClear()
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('passes inboundText directly to retrieveKnowledge so it runs in parallel with context loading', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Free shipping over KWD 20.'])
    await dispatchInboundToAiReply({ ...ARGS, inboundText: '  Do you have free shipping?  ' })
    expect(h.retrieveKnowledge).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      expect.anything(),
      'Do you have free shipping?',
    )
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('proceeds when automationsChecked is true even if unrelated automations exist', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply({ ...ARGS, automationsChecked: true })
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('logs the skip reason when the reply cap is reached or thread is in human mode', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      handling_mode: 'human',
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('[ai-reply-skip] conv=conv-1 reason=handling_mode_human'),
    )

    infoSpy.mockClear()
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      handling_mode: 'ai',
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('[ai-reply-skip] conv=conv-1 reason=reply_cap_reached count=3/3'),
    )
    infoSpy.mockRestore()
  })

  it('hands off to a human relay instead of sending when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, skips sending, and hands off so the customer isn't dropped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.startRelayHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        note: expect.stringContaining('limit reached'),
      }),
    )
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when handling_mode is human (migration 046)', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      handling_mode: 'human',
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('ignores the legacy disabled flag when handling_mode is ai', async () => {
    // Stale ai_autoreply_disabled rows must not silence the bot once a
    // human flips the thread back to AI via the Inbox toggle.
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      handling_mode: 'ai',
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalled()
  })

  it('hands off to a human relay when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.startRelayHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        triggeringText: 'hi',
        note: expect.stringContaining('limit reached'),
      }),
    )
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('delegates to startRelayHandoff and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.startRelayHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        triggeringText: 'hi',
        note: 'AI assistant requested human hand-off',
      }),
    )
    expect(h.state.rpcCalls).toHaveLength(0)
  })

  it('sends a polite customer confirmation when AI handoff falls back to CRM-only mode', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    h.startRelayHandoff.mockResolvedValueOnce({ outcome: 'fallback', sessionId: 's1' })
    await dispatchInboundToAiReply(ARGS)
    expect(h.startRelayHandoff).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: expect.stringContaining('team member'),
      }),
    )
  })

  it('retries once on empty_response and succeeds when retry returns text', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.generateReply
      .mockRejectedValueOnce(new AiError('google returned an empty response.', { code: 'empty_response' }))
      .mockResolvedValueOnce({ text: 'Recovered answer!', handoff: false })

    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Recovered answer!' }),
    )
    expect(h.startRelayHandoff).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('hands off and sends fallback notice when empty_response persists after retry', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.generateReply.mockRejectedValue(
      new AiError('google returned an empty response.', { code: 'empty_response' }),
    )
    h.startRelayHandoff.mockResolvedValueOnce({ outcome: 'fallback' as const, sessionId: 's1' })

    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(h.startRelayHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        note: 'AI assistant could not generate a reply — handed off to human',
      }),
    )
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('team member'),
      }),
    )
    warnSpy.mockRestore()
    errSpy.mockRestore()
  })
})
