import type { SupabaseClient } from '@supabase/supabase-js'

import { loadAiConfig } from '@/lib/ai/config'
import { generateReply } from '@/lib/ai/generate'
import type { ChatMessage } from '@/lib/ai/types'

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
  /** Optional AI-generated concise summary tailored for the human agent. */
  aiSummary?: string | null
}

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()
}

const GENERIC_HANDOFF_NOTE_RE =
  /^(ai assistant requested human hand-?off|ai assistant could not generate a reply\s*[—–-]\s*handed off to human|customer requested a human agent\.?)$/i

function isGenericHandoffNote(note: string | null | undefined): boolean {
  if (!note) return true
  return GENERIC_HANDOFF_NOTE_RE.test(note.trim())
}

function latestCustomerMessage(
  messages: RelayRecentMessage[] | undefined,
): string | null {
  if (!messages || messages.length === 0) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].senderType === 'customer') {
      const cleaned = sanitizeSingleLine(messages[i].text)
      if (cleaned) return cleaned
    }
  }
  return null
}

/**
 * Generates a short, personalized handoff brief for a human agent taking over
 * on WhatsApp. Returns `null` when AI is not configured or fails/times out so
 * callers can fall back cleanly without blocking the handoff.
 */
export async function generatePersonalizedRelaySummary(args: {
  db: SupabaseClient
  accountId: string
  input: RelaySummaryInput
}): Promise<string | null> {
  const { db, accountId, input } = args
  const recent = (input.recentMessages ?? [])
    .map((m) => ({
      senderType: m.senderType,
      text: sanitizeSingleLine(m.text),
    }))
    .filter((m) => m.text.length > 0)
    .slice(-12)

  if (recent.length === 0) return null

  try {
    const config = await loadAiConfig(db, accountId, { requireActive: false })
    if (!config) return null

    const contextLines = [
      line('Customer', input.customerName),
      line('Language', input.language),
      line('Topic', input.supportCategory),
      line('Product', input.selectedProduct),
      line('Order', input.orderNumber),
      line('Return', input.returnDetails),
      line('Damaged item', input.damagedItemDetails),
      !isGenericHandoffNote(input.note) ? line('Reason', input.note) : null,
    ].filter((v): v is string => Boolean(v))

    const transcript = recent
      .map((m) => {
        const who =
          m.senderType === 'customer'
            ? 'Customer'
            : m.senderType === 'agent'
              ? 'Agent'
              : 'Assistant'
        return `${who}: ${m.text}`
      })
      .join('\n')

    const systemPrompt =
      'You are briefing a human customer support agent who is taking over a live WhatsApp chat. ' +
      'Write a crisp, personalized 2-4 sentence summary in plain English (max ~400 characters) covering: ' +
      '(1) who the customer is and what they are looking for or interested in, ' +
      '(2) any specific products, prices, preferences, or orders already discussed, and ' +
      '(3) the exact unanswered question or request the agent needs to handle right now. ' +
      'Do NOT copy or format a chat transcript (no "Customer:" or "Bot:" lines), do NOT use markdown or headings, ' +
      'do NOT use quotes around the whole answer, and do NOT say generic phrases like "AI assistant requested human hand-off". ' +
      'Output only the summary paragraph.'

    const userContent = [
      contextLines.length > 0 ? `Context:\n${contextLines.join('\n')}` : null,
      `Conversation:\n${transcript}`,
    ]
      .filter(Boolean)
      .join('\n\n')

    const messages: ChatMessage[] = [{ role: 'user', content: userContent }]
    const { text } = await generateReply({
      config,
      systemPrompt,
      messages,
      timeoutMs: 8000,
    })

    const cleaned = text
      .replace(/^summary\s*:\s*/i, '')
      .replace(/^["“]|["”]$/g, '')
      .trim()

    if (!cleaned) return null
    return cleaned.length > 480 ? `${cleaned.slice(0, 477).trimEnd()}...` : cleaned
  } catch (err) {
    console.warn('[relay-summary] AI summary failed, using fallback:', err)
    return null
  }
}

/**
 * Compact single-line summary for the fixed prima_agent_relay template variable.
 * Meta rejects newlines, tabs, and 4+ consecutive spaces (error 132018).
 */
export function buildCompactTemplateSummary(
  input: Pick<
    RelaySummaryInput,
    'customerName' | 'customerPhone' | 'supportCategory' | 'selectedProduct'
  > & {
    summarySnippet?: string | null
  },
): string {
  const snippet = input.summarySnippet
    ? sanitizeSingleLine(input.summarySnippet)
    : ''
  const parts = [
    input.customerName,
    input.customerPhone,
    input.supportCategory,
    input.selectedProduct,
    snippet
      ? snippet.length > 90
        ? `${snippet.slice(0, 87).trimEnd()}...`
        : snippet
      : '',
  ]
    .map((v) => (v ? sanitizeSingleLine(String(v)) : ''))
    .filter(Boolean)

  const combined = sanitizeSingleLine(parts.join(' · ')) || 'Customer needs help'
  if (combined.length <= 200) return combined
  return `${combined.slice(0, 197).trimEnd()}...`
}

/**
 * Full free-form handoff summary sent to the agent's WhatsApp (and shown once
 * in the Prima sidebar). Uses a personalized summary brief instead of dumping
 * a raw multi-turn transcript.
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

  const aiSummary = input.aiSummary?.trim() || ''
  const latestCustomer = latestCustomerMessage(input.recentMessages)
  const includeNote =
    input.note &&
    (!isGenericHandoffNote(input.note) || (!aiSummary && !latestCustomer))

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
    includeNote ? line('Note', input.note) : null,
  ].filter((value): value is string => Boolean(value))

  let summaryBody = ''
  if (aiSummary) {
    summaryBody = aiSummary
  } else if (latestCustomer) {
    const clipped =
      latestCustomer.length > 220
        ? `${latestCustomer.slice(0, 217).trimEnd()}...`
        : latestCustomer
    const who = input.customerName?.trim() || 'Customer'
    const about = topic ? ` about ${topic}` : ''
    summaryBody = `${who} is asking${about}: "${clipped}"`
  }

  const sections: string[] = []
  if (details.length > 0) sections.push(details.join('\n'))
  if (summaryBody) {
    sections.push(`Summary:\n${summaryBody}`)
  }
  return sections.join('\n\n') || 'Customer requested a human agent.'
}
