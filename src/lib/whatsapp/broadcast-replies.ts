import type { SupabaseClient } from '@supabase/supabase-js'

export interface BroadcastReplyRoute {
  type: 'flow' | 'automation'
  id: string
  entry_node_id?: string
  selected_offer?: string
}

export interface BroadcastReplyRecipient {
  id: string
  broadcast_id: string
  contact_id: string
  whatsapp_message_id: string | null
  status: string
  created_at: string
  sent_at?: string | null
  replied_at?: string | null
  broadcasts: BroadcastReplyBroadcast
}

export interface BroadcastReplyBroadcast {
  template_name: string
  default_reply_route?: BroadcastReplyRoute | null
  reply_attribution_window_hours?: number | null
}

export interface SelectBroadcastRecipientInput {
  contactId: string
  contextMessageId?: string | null
  now: Date
}

const ELIGIBLE_STATUSES = new Set(['sent', 'delivered', 'read'])
const DEFAULT_ATTRIBUTION_WINDOW_HOURS = 72

/**
 * Select the outbound broadcast a reply belongs to. Explicit WhatsApp
 * reply context is authoritative; without it, only the newest eligible
 * recipient inside that broadcast's attribution window is considered.
 */
export function selectBroadcastRecipient(
  recipients: BroadcastReplyRecipient[],
  input: SelectBroadcastRecipientInput,
): BroadcastReplyRecipient | null {
  const candidates = recipients.filter(
    (recipient) =>
      recipient.contact_id === input.contactId &&
      ELIGIBLE_STATUSES.has(recipient.status) &&
      !recipient.replied_at,
  )

  if (input.contextMessageId) {
    return candidates.find(
      (recipient) => recipient.whatsapp_message_id === input.contextMessageId,
    ) ?? null
  }

  const eligible = candidates.filter((recipient) => {
    const sentAt = Date.parse(recipient.sent_at ?? recipient.created_at)
    if (!Number.isFinite(sentAt)) return false
    const configuredWindow = recipient.broadcasts.reply_attribution_window_hours
    const windowHours =
      typeof configuredWindow === 'number' && configuredWindow > 0
        ? configuredWindow
        : DEFAULT_ATTRIBUTION_WINDOW_HOURS
    const age = input.now.getTime() - sentAt
    return age >= 0 && age <= windowHours * 60 * 60 * 1000
  })

  eligible.sort((left, right) => {
    const leftTime = Date.parse(left.sent_at ?? left.created_at)
    const rightTime = Date.parse(right.sent_at ?? right.created_at)
    return rightTime - leftTime
  })

  return eligible[0] ?? null
}

export interface ResolveBroadcastReplyInput {
  db: SupabaseClient
  accountId: string
  contactId: string
  contextMessageId?: string | null
  now?: Date
}

/** Load and select a reply recipient without performing routing side effects. */
export async function resolveBroadcastReply(
  input: ResolveBroadcastReplyInput,
): Promise<BroadcastReplyRecipient | null> {
  let query = input.db
    .from('broadcast_recipients')
    .select(
      'id, broadcast_id, contact_id, whatsapp_message_id, status, created_at, sent_at, replied_at, ' +
      'broadcasts!inner(template_name, default_reply_route, reply_attribution_window_hours, account_id)',
    )
    .eq('contact_id', input.contactId)
    .eq('broadcasts.account_id', input.accountId)
    .in('status', [...ELIGIBLE_STATUSES])
    .order('created_at', { ascending: false })

  if (input.contextMessageId) {
    query = query.eq('whatsapp_message_id', input.contextMessageId)
  }

  const { data, error } = await query.limit(input.contextMessageId ? 1 : 50)
  if (error) throw new Error(error.message)

  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>
  const recipients = rows.flatMap((row) => {
    const relation = row.broadcasts as
      | BroadcastReplyBroadcast
      | BroadcastReplyBroadcast[]
      | null
      | undefined
    const broadcast = Array.isArray(relation) ? relation[0] : relation
    return broadcast
      ? [{ ...row, broadcasts: broadcast } as unknown as BroadcastReplyRecipient]
      : []
  })

  return selectBroadcastRecipient(recipients, {
    contactId: input.contactId,
    contextMessageId: input.contextMessageId,
    now: input.now ?? new Date(),
  })
}

export interface BroadcastReplyReceivedEvent {
  event: 'broadcast_reply_received'
  broadcast_id: string
  recipient_id: string
  contact_id: string
  conversation_id: string
  template_name: string
  reply_type: 'text' | 'quick_reply'
  reply_payload: string | null
  reply_text: string | null
  inbound_message_id: string
}

export interface RecordBroadcastReplyInput {
  db: SupabaseClient
  accountId: string
  recipient: BroadcastReplyRecipient
  conversationId: string
  replyType: 'text' | 'quick_reply'
  replyPayload?: string | null
  replyText?: string | null
  inboundMessageId: string
  routingDecision?: string
  now?: Date
}

/** Persist reply attribution before any automation is started. */
export async function recordBroadcastReply(
  input: RecordBroadcastReplyInput,
): Promise<BroadcastReplyReceivedEvent> {
  const { recipient } = input
  const repliedAt = (input.now ?? new Date()).toISOString()
  const route = recipient.broadcasts.default_reply_route ?? null
  const { error: recipientError } = await input.db
    .from('broadcast_recipients')
    .update({
      status: 'replied',
      replied_at: repliedAt,
      selected_reply_route: route,
      response_flow_id: route?.type === 'flow' ? route.id : null,
      response_automation_id: route?.type === 'automation' ? route.id : null,
      reply_type: input.replyType,
      reply_payload: input.replyPayload ?? null,
      reply_text: input.replyText ?? null,
      routing_decision: input.routingDecision ?? 'broadcast_reply',
      updated_at: repliedAt,
    })
    .eq('id', recipient.id)
    .eq('contact_id', input.recipient.contact_id)
  if (recipientError) throw new Error(recipientError.message)

  const { error: contactError } = await input.db
    .from('contacts')
    .update({
      last_broadcast_id: recipient.broadcast_id,
      last_broadcast_template: recipient.broadcasts.template_name,
      last_broadcast_at: recipient.sent_at ?? recipient.created_at,
      last_broadcast_recipient_id: recipient.id,
    })
    .eq('id', recipient.contact_id)
    .eq('account_id', input.accountId)
  if (contactError) throw new Error(contactError.message)

  const event: BroadcastReplyReceivedEvent = {
    event: 'broadcast_reply_received',
    broadcast_id: recipient.broadcast_id,
    recipient_id: recipient.id,
    contact_id: recipient.contact_id,
    conversation_id: input.conversationId,
    template_name: recipient.broadcasts.template_name,
    reply_type: input.replyType,
    reply_payload: input.replyPayload ?? null,
    reply_text: input.replyText ?? null,
    inbound_message_id: input.inboundMessageId,
  }
  const { error: eventError } = await input.db.from('internal_events').insert({
    account_id: input.accountId,
    event: event.event,
    payload: event,
    created_at: repliedAt,
  })
  if (eventError) throw new Error(eventError.message)
  return event
}
