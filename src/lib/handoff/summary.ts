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
