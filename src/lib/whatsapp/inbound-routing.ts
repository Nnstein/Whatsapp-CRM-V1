export type InboundRoute =
  | 'active_flow'
  | 'human'
  | 'broadcast_reply'
  | 'first_inbound_message'
  | 'keyword_automation'
  | 'general_fallback'
  | 'agent_relay'
  | 'customer_relay'

export interface InboundRouteFacts {
  hasActiveFlow: boolean
  humanOwned: boolean
  hasBroadcastReply: boolean
  isFirstInbound: boolean
  hasKeywordMatch: boolean
}

/** The single-primary-route policy for every inbound WhatsApp message. */
export function selectInboundRoute(facts: InboundRouteFacts): InboundRoute {
  if (facts.hasActiveFlow) return 'active_flow'
  if (facts.humanOwned) return 'human'
  if (facts.hasBroadcastReply) return 'broadcast_reply'
  if (facts.isFirstInbound) return 'first_inbound_message'
  if (facts.hasKeywordMatch) return 'keyword_automation'
  return 'general_fallback'
}

export interface BroadcastFlowContext {
  broadcastId: string
  recipientId: string
  language?: string | null
  selectedOffer?: string | null
  buttonPayload?: string | null
  replyText?: string | null
}

export function buildBroadcastFlowVars(
  input: BroadcastFlowContext,
): Record<string, unknown> {
  return {
    execution_source: 'broadcast_reply',
    broadcast_id: input.broadcastId,
    broadcast_recipient_id: input.recipientId,
    language: input.language ?? null,
    selected_offer: input.selectedOffer ?? null,
    button_payload: input.buttonPayload ?? null,
    reply_text: input.replyText ?? null,
  }
}
