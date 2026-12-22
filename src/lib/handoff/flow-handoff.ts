import type { SupabaseClient } from '@supabase/supabase-js'

import { notifyAgentOfHandoff, type AgentHandoffDeliveryRecord } from './agent-notification'
import { buildHandoffSummary } from './summary'
import {
  buildConversationDeepLink,
  normalizeHandoffSettings,
  resolveHandoffAssignee,
} from './settings'
import { normalizeAppUrl } from '@/lib/payments/payment-link'
import type { MessageTemplate } from '@/types'

export interface NotifyFlowHandoffInput {
  db: SupabaseClient
  accountId: string
  conversationId: string
  flowRunId?: string
  assignedAgentId?: string | null
  note?: string | null
  baseUrl?: string
}

const CONTEXT_KEYS = new Set([
  'execution_source', 'broadcast_id', 'broadcast_recipient_id', 'language',
  'selected_offer', 'support_category', 'order_number', 'return_details',
  'damaged_item_details', 'button_payload', 'reply_text', 'topic', 'text',
])

/** Resolve a flow handoff into one durable CRM + WhatsApp delivery attempt. */
export async function notifyFlowHandoff(
  input: NotifyFlowHandoffInput,
): Promise<AgentHandoffDeliveryRecord | null> {
  const { db } = input
  const { data: conversation } = await db
    .from('conversations')
    .select('id, contact_id, assigned_agent_id, whatsapp_config_id')
    .eq('id', input.conversationId)
    .eq('account_id', input.accountId)
    .maybeSingle()
  if (!conversation) return null

  const [{ data: contact }, { data: settingsRow }] = await Promise.all([
    db.from('contacts')
      .select('id, name, phone, language')
      .eq('id', conversation.contact_id)
      .eq('account_id', input.accountId)
      .maybeSingle(),
    db.from('account_handoff_settings')
      .select('*')
      .eq('account_id', input.accountId)
      .maybeSingle(),
  ])
  if (!contact) return null

  let vars: Record<string, unknown> = {}
  if (input.flowRunId) {
    const { data: run } = await db
      .from('flow_runs')
      .select('vars')
      .eq('id', input.flowRunId)
      .eq('account_id', input.accountId)
      .maybeSingle()
    vars = (run?.vars ?? {}) as Record<string, unknown>
  }

  const settings = normalizeHandoffSettings(settingsRow)
  const language = String(vars.language ?? contact.language ?? '') || null
  const topic = String(vars.support_category ?? vars.topic ?? '') || null
  const resolved = resolveHandoffAssignee(settings, {
    language,
    topic,
    text: String(vars.text ?? vars.reply_text ?? ''),
  })
  const agentId = input.assignedAgentId ?? conversation.assigned_agent_id ?? resolved.agentId
  if (!agentId) {
    await db.rpc('create_handoff_notification', {
      p_account_id: input.accountId,
      p_conversation_id: input.conversationId,
      p_reason: input.note || 'Handed off by chat flow',
    })
    return null
  }

  if (conversation.assigned_agent_id !== agentId) {
    await db.from('conversations')
      .update({ assigned_agent_id: agentId, updated_at: new Date().toISOString() })
      .eq('id', input.conversationId)
      .eq('account_id', input.accountId)
  }

  const [
    { data: profile },
    { data: template },
    { data: tagRows },
    { data: config },
  ] = await Promise.all([
    db.from('profiles')
      .select('user_id, notification_phone')
      .eq('user_id', agentId)
      .eq('account_id', input.accountId)
      .maybeSingle(),
    db.from('message_templates')
      .select('*')
      .eq('account_id', input.accountId)
      .eq('name', settings.notification_template_name)
      .eq('language', settings.notification_template_language)
      .eq('status', 'APPROVED')
      .maybeSingle(),
    db.from('contact_tags')
      .select('tags(name)')
      .eq('contact_id', conversation.contact_id),
    db.from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('id', conversation.whatsapp_config_id)
      .eq('account_id', input.accountId)
      .maybeSingle(),
  ])

  const tags = ((tagRows ?? []) as unknown as Array<{ tags?: { name?: string } | Array<{ name?: string }> }>)
    .flatMap((row) => {
      const relation = Array.isArray(row.tags) ? row.tags[0] : row.tags
      return relation?.name ? [relation.name] : []
    })
  const preferences = vars.preferences && typeof vars.preferences === 'object'
    ? vars.preferences as Record<string, unknown>
    : Object.fromEntries(Object.entries(vars).filter(([key]) => !CONTEXT_KEYS.has(key)))
  const baseUrl = normalizeAppUrl(input.baseUrl ?? process.env.APP_URL)
  const summary = buildHandoffSummary({
    customerName: contact.name,
    customerPhone: contact.phone,
    language,
    selectedProduct: String(vars.selected_offer ?? '') || null,
    supportCategory: topic,
    preferences,
    orderNumber: String(vars.order_number ?? '') || null,
    returnDetails: String(vars.return_details ?? '') || null,
    damagedItemDetails: String(vars.damaged_item_details ?? '') || null,
    tags,
    conversationId: input.conversationId,
    conversationUrl: buildConversationDeepLink(baseUrl, input.conversationId),
  })

  return notifyAgentOfHandoff({
    db,
    accountId: input.accountId,
    conversationId: input.conversationId,
    contactId: conversation.contact_id,
    agentUserId: agentId,
    agentPhone: profile?.notification_phone,
    summary,
    template: template as MessageTemplate | null,
    whatsappConfig: config,
    whatsappNotificationsEnabled: settings.whatsapp_notifications_enabled,
    idempotencyKey: `${input.flowRunId ?? input.conversationId}:${agentId}`,
  })
}
