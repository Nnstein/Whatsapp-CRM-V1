import { describe, expect, it } from 'vitest'
import {
  buildCustomerWaitingMessage,
  isMetaWindowClosedError,
  isRelayEndCommand,
  isStartChatTap,
  isWindowOpen,
  parseMetaMediaIdFromUrl,
  RELAY_TEMPLATE_NAME,
  RELAY_TEMPLATE_PAYLOAD,
} from './relay-types'
import { buildCompactTemplateSummary, buildRelaySummary } from './summary'

describe('relay-types helpers', () => {
  it('detects /end case-insensitively with surrounding whitespace only', () => {
    expect(isRelayEndCommand('/end')).toBe(true)
    expect(isRelayEndCommand('  /END \n')).toBe(true)
    expect(isRelayEndCommand('/end now')).toBe(false)
    expect(isRelayEndCommand('please /end')).toBe(false)
    expect(isRelayEndCommand(null)).toBe(false)
  })

  it('detects Start chat quick-reply button taps', () => {
    expect(
      isStartChatTap({
        type: 'button',
        button: { payload: 'RELAY_START', text: 'Start chat' },
      }),
    ).toBe(true)
    expect(
      isStartChatTap({ type: 'button', button: { text: 'Start chat' } }),
    ).toBe(true)
    expect(
      isStartChatTap({ type: 'text', button: { text: 'Start chat' } }),
    ).toBe(false)
  })

  it('checks 24h window expiry against current time', () => {
    const now = new Date('2026-12-26T12:00:00Z')
    expect(isWindowOpen('2026-12-26T12:00:01Z', now)).toBe(true)
    expect(isWindowOpen('2026-12-26T11:59:59Z', now)).toBe(false)
    expect(isWindowOpen(null, now)).toBe(false)
    expect(isWindowOpen('not-a-date', now)).toBe(false)
  })

  it('localizes customer waiting message for en, ar, hi', () => {
    expect(buildCustomerWaitingMessage('en')).toContain('shortly')
    expect(buildCustomerWaitingMessage('ar')).toMatch(/[\u0600-\u06FF]/)
    expect(buildCustomerWaitingMessage('hi')).toMatch(/[\u0900-\u097F]/)
    expect(buildCustomerWaitingMessage(null)).toBe(
      buildCustomerWaitingMessage('en'),
    )
  })

  it('defines fixed Meta-compliant prima_agent_relay template', () => {
    expect(RELAY_TEMPLATE_NAME).toBe('prima_agent_relay')
    expect(RELAY_TEMPLATE_PAYLOAD.body_text).toBe(
      'New customer waiting: {{1}}. Tap Start chat to reply.',
    )
    expect(RELAY_TEMPLATE_PAYLOAD.body_text.startsWith('{{1}}')).toBe(false)
    expect(RELAY_TEMPLATE_PAYLOAD.body_text.endsWith('{{1}}')).toBe(false)
    expect(RELAY_TEMPLATE_PAYLOAD.buttons).toEqual([
      { type: 'QUICK_REPLY', text: 'Start chat' },
    ])
  })

  it('detects Meta 131047 window-closed errors and extracts proxy media IDs', () => {
    expect(isMetaWindowClosedError(new Error('(#131047) Re-engagement message'))).toBe(true)
    expect(isMetaWindowClosedError(new Error('(#131026) Undeliverable'))).toBe(false)
    expect(parseMetaMediaIdFromUrl('/api/whatsapp/media/987654')).toBe('987654')
    expect(parseMetaMediaIdFromUrl('/api/whatsapp/media/987654?foo=bar')).toBe('987654')
    expect(parseMetaMediaIdFromUrl('https://cdn.example.com/a.jpg')).toBeNull()
  })
})

describe('relay summary builders', () => {
  it('sanitizes newlines, tabs, and 4+ spaces out of compact template summary (Meta 132018)', () => {
    const compact = buildCompactTemplateSummary({
      customerName: 'Noura\nAl-Sabah',
      customerPhone: '+96550001234',
      supportCategory: 'Returns\t\tUrgent',
      selectedProduct: 'Mineral     Lipstick',
    })
    expect(compact).not.toMatch(/[\r\n\t]/)
    expect(compact).not.toMatch(/ {4,}/)
    expect(compact.length).toBeLessThanOrEqual(200)
    expect(compact).toContain('Noura Al-Sabah')
    expect(compact).toContain('+96550001234')
  })

  it('builds full relay summary with up to 5 recent quoted messages and no deep link', () => {
    const full = buildRelaySummary({
      customerName: 'Noura',
      customerPhone: '+96550001234',
      language: 'en',
      supportCategory: 'Returns',
      selectedProduct: 'Lipstick',
      orderNumber: 'ZID-1001',
      tags: ['vip'],
      recentMessages: [
        { senderType: 'customer', text: 'msg 1' },
        { senderType: 'bot', text: 'msg 2' },
        { senderType: 'customer', text: 'msg 3' },
        { senderType: 'bot', text: 'msg 4' },
        { senderType: 'customer', text: 'msg 5' },
        { senderType: 'customer', text: 'msg 6' },
      ],
    })
    expect(full).toContain('Customer: Noura')
    expect(full).toContain('Order: ZID-1001')
    expect(full).not.toContain('Open:')
    expect(full).not.toContain('msg 1')
    expect(full).toContain('msg 6')
  })
})
