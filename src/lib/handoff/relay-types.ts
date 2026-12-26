import type { TemplatePayload } from '@/lib/whatsapp/template-validators'

export const RELAY_TEMPLATE_NAME = 'prima_agent_relay'
export const RELAY_TEMPLATE_LANGUAGE = 'en'
export const RELAY_START_BUTTON_TEXT = 'Start chat'
export const RELAY_START_PAYLOAD = 'RELAY_START'

export const RELAY_TEMPLATE_PAYLOAD: TemplatePayload = {
  name: RELAY_TEMPLATE_NAME,
  category: 'Utility',
  language: RELAY_TEMPLATE_LANGUAGE,
  body_text: 'New customer waiting: {{1}}. Tap Start chat to reply.',
  buttons: [{ type: 'QUICK_REPLY', text: RELAY_START_BUTTON_TEXT }],
  sample_values: {
    body: ['Noura · +96550001234 · Returns · Lipstick'],
  },
}

export const RELAY_MESSAGES = {
  CONNECTED:
    'Connected. Reply here to message the customer. Send /end when finished.',
  FREEFORM_FOOTER:
    'Reply here to message the customer. Send /end when finished.',
  ENDED_NEXT: 'Chat ended.',
  ENDED_NONE: 'Chat ended. No customers waiting.',
  TAKEN_OVER: 'This chat was taken over in Prima.',
  STALE_BUTTON: 'That chat is no longer waiting.',
  CUSTOMER_WINDOW_CLOSED:
    "The customer's 24-hour window has closed. They need to message again before you can reply.",
} as const

const CUSTOMER_WAITING_COPY: Record<'en' | 'ar' | 'hi', string> = {
  en: "Thanks! An agent will be with you shortly.",
  ar: 'شكراً لتواصلك! سيتواصل معك أحد موظفينا قريباً.',
  hi: 'धन्यवाद! हमारी टीम का एक सदस्य जल्द ही आपसे बात करेगा।',
}

export function buildCustomerWaitingMessage(
  language: string | null | undefined,
): string {
  const code = (language ?? '').trim().toLowerCase().split(/[-_]/)[0]
  if (code === 'ar') return CUSTOMER_WAITING_COPY.ar
  if (code === 'hi') return CUSTOMER_WAITING_COPY.hi
  return CUSTOMER_WAITING_COPY.en
}

export function isRelayEndCommand(text: string | null | undefined): boolean {
  if (!text) return false
  return text.trim().toLowerCase() === '/end'
}

export function isStartChatTap(message: {
  type: string
  button?: { payload?: string; text?: string }
}): boolean {
  if (message.type !== 'button') return false
  const payload = message.button?.payload?.trim().toUpperCase()
  const text = message.button?.text?.trim().toLowerCase()
  return (
    payload === RELAY_START_PAYLOAD ||
    text === RELAY_START_BUTTON_TEXT.toLowerCase()
  )
}

export function isWindowOpen(
  windowExpiresAt: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!windowExpiresAt) return false
  const expiresMs = Date.parse(windowExpiresAt)
  if (Number.isNaN(expiresMs)) return false
  return expiresMs > now.getTime()
}

export function isMetaWindowClosedError(error: unknown): boolean {
  if (!error) return false
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if (String((error as { code?: unknown }).code) === '131047') return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /\b131047\b|re-?engagement message|more than 24 hours/i.test(msg)
}

export function parseMetaMediaIdFromUrl(
  mediaUrl: string | null | undefined,
): string | null {
  if (!mediaUrl) return null
  const prefix = '/api/whatsapp/media/'
  if (!mediaUrl.startsWith(prefix)) return null
  const rest = mediaUrl.slice(prefix.length).split('?')[0].trim()
  return rest || null
}
