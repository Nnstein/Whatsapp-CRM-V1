import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  startRelayHandoff: vi.fn(async () => ({ outcome: 'active' as const, sessionId: 's1' })),
  engineSendText: vi.fn(async () => ({ whatsapp_message_id: 'm1' })),
}));

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => ({}) }));
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }));
vi.mock('@/lib/handoff/relay-service', () => ({ startRelayHandoff: h.startRelayHandoff }));

import { classifyHandoffIntent, dispatchHandoffIntent } from './handoff-intent';

beforeEach(() => {
  h.startRelayHandoff.mockClear();
  h.engineSendText.mockClear();
});

describe('dispatchHandoffIntent — relay delegation', () => {
  it('delegates to startRelayHandoff and skips duplicate confirmation when relay handles it', async () => {
    h.startRelayHandoff.mockResolvedValueOnce({ outcome: 'active', sessionId: 's1' });
    const handled = await dispatchHandoffIntent({
      accountId: 'acct-1',
      contactId: 'c1',
      conversationId: 'conv-1',
      configOwnerUserId: 'u1',
      inboundText: 'Can I talk to a human?',
    });
    expect(handled).toBe(true);
    expect(h.startRelayHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        triggeringText: 'Can I talk to a human?',
      }),
    );
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('sends legacy confirmation only when startRelayHandoff falls back to CRM-only mode', async () => {
    h.startRelayHandoff.mockResolvedValueOnce({ outcome: 'fallback', sessionId: '' } as never);
    const handled = await dispatchHandoffIntent({
      accountId: 'acct-1',
      contactId: 'c1',
      conversationId: 'conv-1',
      configOwnerUserId: 'u1',
      inboundText: 'Can I talk to a human?',
    });
    expect(handled).toBe(true);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });
});

describe('classifyHandoffIntent — human_request', () => {
  it('matches English requests', () => {
    expect(classifyHandoffIntent('Can I talk to a human?')).toBe('human_request');
    expect(classifyHandoffIntent('I want to speak with an agent')).toBe('human_request');
    expect(classifyHandoffIntent('human please')).toBe('human_request');
    expect(classifyHandoffIntent('connect me with customer support')).toBe('human_request');
    expect(classifyHandoffIntent('Is anyone there?')).toBe('human_request');
    expect(classifyHandoffIntent('stop the bot')).toBe('human_request');
    expect(classifyHandoffIntent('I need a real person')).toBe('human_request');
  });

  it('matches Arabic requests', () => {
    expect(classifyHandoffIntent('أبغى أتكلم مع موظف')).toBe('human_request');
    expect(classifyHandoffIntent('ابي شخص حقيقي')).toBe('human_request');
    expect(classifyHandoffIntent('كلمني مع خدمة العملاء')).toBe('human_request');
    expect(classifyHandoffIntent('ممكن أتكلم مع وكيل؟')).toBe('human_request');
  });

  it('matches Hindi / Roman Urdu requests', () => {
    expect(classifyHandoffIntent('mujhe agent se baat karni hai')).toBe('human_request');
    expect(classifyHandoffIntent('insaan se baat karo')).toBe('human_request');
    expect(classifyHandoffIntent('mujhe agent chahiye')).toBe('human_request');
  });
});

describe('classifyHandoffIntent — no match', () => {
  it('returns null for normal messages', () => {
    expect(classifyHandoffIntent('Hello!')).toBeNull();
    expect(classifyHandoffIntent('What products do you have?')).toBeNull();
    expect(classifyHandoffIntent('are you a bot?')).toBeNull();
    expect(classifyHandoffIntent('thanks, bye')).toBeNull();
    expect(classifyHandoffIntent('')).toBeNull();
  });

  it('does not hijack ambiguous "agent" mentions', () => {
    // "my agent" without a request verb should fall through to the AI.
    expect(classifyHandoffIntent('my delivery agent never called')).toBeNull();
    expect(classifyHandoffIntent('are you an agent or AI?')).toBeNull();
  });
});
