import { describe, expect, it } from 'vitest'

import { buildBroadcastFlowVars, selectInboundRoute } from './inbound-routing'

describe('selectInboundRoute', () => {
  it('prioritizes an active flow over human ownership and broadcast replies', () => {
    expect(selectInboundRoute({
      hasActiveFlow: true,
      humanOwned: true,
      hasBroadcastReply: true,
      isFirstInbound: true,
      hasKeywordMatch: true,
    })).toBe('active_flow')
  })

  it('preserves a human-owned conversation before broadcast automation', () => {
    expect(selectInboundRoute({
      hasActiveFlow: false,
      humanOwned: true,
      hasBroadcastReply: true,
      isFirstInbound: true,
      hasKeywordMatch: true,
    })).toBe('human')
  })

  it('routes a mapped broadcast reply before first-inbound and keywords', () => {
    expect(selectInboundRoute({
      hasActiveFlow: false,
      humanOwned: false,
      hasBroadcastReply: true,
      isFirstInbound: true,
      hasKeywordMatch: true,
    })).toBe('broadcast_reply')
  })

  it('routes first-inbound before keyword automation', () => {
    expect(selectInboundRoute({
      hasActiveFlow: false,
      humanOwned: false,
      hasBroadcastReply: false,
      isFirstInbound: true,
      hasKeywordMatch: true,
    })).toBe('first_inbound_message')
  })

  it('routes keyword automation before the general fallback', () => {
    expect(selectInboundRoute({
      hasActiveFlow: false,
      humanOwned: false,
      hasBroadcastReply: false,
      isFirstInbound: false,
      hasKeywordMatch: true,
    })).toBe('keyword_automation')
  })

  it('selects exactly one general fallback', () => {
    expect(selectInboundRoute({
      hasActiveFlow: false,
      humanOwned: false,
      hasBroadcastReply: false,
      isFirstInbound: false,
      hasKeywordMatch: false,
    })).toBe('general_fallback')
  })
})

describe('buildBroadcastFlowVars', () => {
  it('preserves broadcast context and the selected reply values', () => {
    expect(buildBroadcastFlowVars({
      broadcastId: 'broadcast-1',
      recipientId: 'recipient-1',
      language: 'en',
      selectedOffer: 'summer',
      buttonPayload: 'BEAUTY_ADVISOR',
      replyText: 'Ask a beauty advisor',
    })).toEqual({
      execution_source: 'broadcast_reply',
      broadcast_id: 'broadcast-1',
      broadcast_recipient_id: 'recipient-1',
      language: 'en',
      selected_offer: 'summer',
      button_payload: 'BEAUTY_ADVISOR',
      reply_text: 'Ask a beauty advisor',
    })
  })
})
