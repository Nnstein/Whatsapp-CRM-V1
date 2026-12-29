import { describe, expect, it } from 'vitest'

import {
  buildCompactTemplateSummary,
  buildHandoffSummary,
  buildRelaySummary,
} from './summary'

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

describe('buildRelaySummary', () => {
  it('renders personalized AI summary without raw transcript dump or robotic note', () => {
    const out = buildRelaySummary({
      customerName: 'Noura',
      customerPhone: '+96550001234',
      language: 'en',
      tags: ['new_lead'],
      note: 'AI assistant requested human hand-off',
      aiSummary:
        'Noura has dry skin and is interested in Derma Renew BB Cream 50ml. She asked for the full ingredients list before ordering.',
      recentMessages: [
        { senderType: 'customer', text: 'I want something for rough and dry skin' },
        { senderType: 'bot', text: 'Try Derma Renew BB Cream 50ml' },
        { senderType: 'customer', text: 'What are the ingredients' },
      ],
    })

    expect(out).toContain('Customer: Noura')
    expect(out).toContain('Tags: new_lead')
    expect(out).toContain(
      'Summary:\nNoura has dry skin and is interested in Derma Renew BB Cream 50ml. She asked for the full ingredients list before ordering.',
    )
    expect(out).not.toContain('Recent messages:')
    expect(out).not.toContain('Bot:')
    expect(out).not.toContain('AI assistant requested human hand-off')
  })

  it('falls back cleanly to latest customer request without quoting bot messages', () => {
    const out = buildRelaySummary({
      customerName: 'Noura',
      customerPhone: '+96550001234',
      supportCategory: 'Products',
      note: 'AI assistant requested human hand-off',
      recentMessages: [
        { senderType: 'customer', text: 'I want something for dry skin' },
        { senderType: 'bot', text: 'The Derma Renew BB Cream is KWD 8' },
        { senderType: 'customer', text: 'What are the ingredients?' },
      ],
    })

    expect(out).toContain('Summary:\nNoura is asking about Products: "What are the ingredients?"')
    expect(out).not.toContain('Recent messages:')
    expect(out).not.toContain('Bot:')
    expect(out).not.toContain('AI assistant requested human hand-off')
  })

  it('keeps non-generic notes such as auto-reply limit reached', () => {
    const out = buildRelaySummary({
      customerName: 'Noura',
      note: 'AI auto-reply limit reached (6 replies)',
      aiSummary: 'Noura still needs help confirming return eligibility.',
    })
    expect(out).toContain('Note: AI auto-reply limit reached (6 replies)')
    expect(out).toContain('Summary:\nNoura still needs help confirming return eligibility.')
  })

  it('builds a single-line compact template summary with snippet', () => {
    const compact = buildCompactTemplateSummary({
      customerName: 'Noura',
      customerPhone: '+96550001234',
      summarySnippet: 'Asking about\ningredients for Derma Renew BB Cream',
    })
    expect(compact).not.toMatch(/[\r\n\t]/)
    expect(compact).toContain('Noura')
    expect(compact).toContain('Asking about ingredients')
    expect(compact.length).toBeLessThanOrEqual(200)
  })
})
