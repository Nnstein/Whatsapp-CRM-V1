export interface HandoffSummaryInput {
  customerName?: string | null
  customerPhone?: string | null
  language?: string | null
  selectedProduct?: string | null
  supportCategory?: string | null
  preferences?: Record<string, unknown>
  orderNumber?: string | null
  returnDetails?: string | null
  damagedItemDetails?: string | null
  tags?: string[]
  conversationId: string
  conversationUrl: string
}

function line(label: string, value: unknown): string | null {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  return text ? `${label}: ${text}` : null
}

/** Build the concise agent alert; the full customer history stays in Prima. */
export function buildHandoffSummary(input: HandoffSummaryInput): string {
  const topic = [input.supportCategory, input.selectedProduct]
    .map((value) => value?.trim())
    .filter(Boolean)
    .join(' — ')
  const preferences = Object.keys(input.preferences ?? {})
    .sort()
    .map((key) => `${key}=${String(input.preferences?.[key] ?? '')}`)
    .join('; ')

  const details = [
    line('Customer', input.customerName),
    line('WhatsApp', input.customerPhone),
    line('Language', input.language),
    line('Topic', topic),
    line('Preferences', preferences),
    line('Order', input.orderNumber),
    line('Return', input.returnDetails),
    line('Damaged item', input.damagedItemDetails),
    line('Tags', [...(input.tags ?? [])].sort().join(', ')),
  ].filter((value): value is string => Boolean(value))
  const tail = [
    `Conversation: ${input.conversationId}`,
    `Open: ${input.conversationUrl}`,
  ]

  const kept = [...details]
  const joined = () => [...kept, ...tail].join('\n')
  while (joined().length > 500 && kept.length > 0) kept.pop()
  if (joined().length <= 500) return joined()

  const tailText = tail.join('\n')
  const prefix = kept.join('\n')
  const available = Math.max(0, 500 - tailText.length - 4)
  if (available > 0) return `${prefix.slice(0, available)}...\n${tailText}`
  return tailText.slice(0, 500)
}

export interface RelayRecentMessage {
  senderType: 'customer' | 'agent' | 'bot'
  text: string
}

export interface RelaySummaryInput {
  customerName?: string | null
  customerPhone?: string | null
  language?: string | null
  selectedProduct?: string | null
  supportCategory?: string | null
  preferences?: Record<string, unknown>
  orderNumber?: string | null
  returnDetails?: string | null
  damagedItemDetails?: string | null
  tags?: string[]
  note?: string | null
  recentMessages?: RelayRecentMessage[]
}

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()
}

/**
 * Compact single-line summary for the fixed prima_agent_relay template variable.
 * Meta rejects newlines, tabs, and 4+ consecutive spaces (error 132018).
 */
export function buildCompactTemplateSummary(
  input: Pick<
    RelaySummaryInput,
    'customerName' | 'customerPhone' | 'supportCategory' | 'selectedProduct'
  >,
): string {
  const parts = [
    input.customerName,
    input.customerPhone,
    input.supportCategory,
    input.selectedProduct,
  ]
    .map((v) => (v ? sanitizeSingleLine(String(v)) : ''))
    .filter(Boolean)

  const combined = sanitizeSingleLine(parts.join(' · ')) || 'Customer needs help'
  if (combined.length <= 200) return combined
  return `${combined.slice(0, 197).trimEnd()}...`
}

/**
 * Full free-form handoff summary sent to the agent's WhatsApp (and shown once
 * in the Prima sidebar). Omits the legacy deep link and appends up to the last
 * 5 relevant customer/bot messages.
 */
export function buildRelaySummary(input: RelaySummaryInput): string {
  const topic = [input.supportCategory, input.selectedProduct]
    .map((value) => value?.trim())
    .filter(Boolean)
    .join(' — ')
  const preferences = Object.keys(input.preferences ?? {})
    .sort()
    .map((key) => `${key}=${String(input.preferences?.[key] ?? '')}`)
    .join('; ')

  const details = [
    line('Customer', input.customerName),
    line('WhatsApp', input.customerPhone),
    line('Language', input.language),
    line('Topic', topic),
    line('Preferences', preferences),
    line('Order', input.orderNumber),
    line('Return', input.returnDetails),
    line('Damaged item', input.damagedItemDetails),
    line('Tags', [...(input.tags ?? [])].sort().join(', ')),
    line('Note', input.note),
  ].filter((value): value is string => Boolean(value))

  const quotes = (input.recentMessages ?? [])
    .map((m) => ({
      label:
        m.senderType === 'customer'
          ? 'Customer'
          : m.senderType === 'agent'
            ? 'Agent'
            : 'Bot',
      text: sanitizeSingleLine(m.text),
    }))
    .filter((m) => m.text.length > 0)
    .slice(-5)
    .map((m) => {
      const clipped = m.text.length > 140 ? `${m.text.slice(0, 137)}...` : m.text
      return `${m.label}: "${clipped}"`
    })

  const sections: string[] = []
  if (details.length > 0) sections.push(details.join('\n'))
  if (quotes.length > 0) {
    sections.push(['Recent messages:', ...quotes].join('\n'))
  }
  return sections.join('\n\n') || 'Customer requested a human agent.'
}
