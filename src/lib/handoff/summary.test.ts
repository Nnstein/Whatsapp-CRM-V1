import { describe, expect, it } from 'vitest'

import { buildHandoffSummary } from './summary'

describe('buildHandoffSummary', () => {
  it('includes customer, flow, order, return, tags, and conversation context in stable order', () => {
    expect(buildHandoffSummary({
      customerName: 'Noura',
      customerPhone: '+96550001234',
      language: 'en',
      selectedProduct: 'Lipstick',
      supportCategory: 'Returns',
      preferences: { shade: 'Ruby', budget: '20 KWD' },
      orderNumber: 'ZID-1001',
      returnDetails: 'Unopened',
      damagedItemDetails: 'Outer box crushed',
      tags: ['vip', 'new'],
      conversationId: 'conversation-1',
      conversationUrl: 'https://prima.test/inbox?c=conversation-1',
    })).toBe([
      'Customer: Noura',
      'WhatsApp: +96550001234',
      'Language: en',
      'Topic: Returns — Lipstick',
      'Preferences: budget=20 KWD; shade=Ruby',
      'Order: ZID-1001',
      'Return: Unopened',
      'Damaged item: Outer box crushed',
      'Tags: new, vip',
      'Conversation: conversation-1',
      'Open: https://prima.test/inbox?c=conversation-1',
    ].join('\n'))
  })

  it('truncates deterministically to at most 500 characters', () => {
    const input = {
      customerName: 'A'.repeat(200),
      customerPhone: '+96550001234',
      preferences: { details: 'B'.repeat(500) },
      conversationId: 'conversation-1',
      conversationUrl: 'https://prima.test/inbox?c=conversation-1',
    }
    const first = buildHandoffSummary(input)
    expect(first).toBe(buildHandoffSummary(input))
    expect(first.length).toBeLessThanOrEqual(500)
    expect(first).toContain('Conversation: conversation-1')
  })
})
