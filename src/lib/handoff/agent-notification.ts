import type { SupabaseClient } from '@supabase/supabase-js'

import { decrypt } from '@/lib/whatsapp/encryption'
import {
  sendTemplateMessage,
  type SendTemplateMessageArgs,
} from '@/lib/whatsapp/meta-api'
import { isValidE164, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils'
import type { MessageTemplate } from '@/types'

export interface AgentHandoffDeliveryRecord {
  id: string
  account_id: string
  conversation_id: string | null
  agent_user_id: string | null
  agent_phone: string | null
  template_name: string | null
  summary_text: string | null
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed'
  whatsapp_message_id: string | null
  error_message: string | null
  idempotency_key: string | null
  created_at: string
  updated_at: string
}

export interface NotifyAgentOfHandoffInput {
  db: SupabaseClient
  accountId: string
  conversationId: string
  contactId: string
  agentUserId: string
  agentPhone?: string | null
  summary: string
  template?: MessageTemplate | null
  whatsappConfig?: { phone_number_id: string; access_token: string } | null
  whatsappNotificationsEnabled: boolean
  idempotencyKey: string
  send?: (args: SendTemplateMessageArgs) => Promise<{ messageId: string }>
}

export async function updateAgentHandoffDeliveryStatus(
  db: SupabaseClient,
  input: {
    whatsappMessageId: string
    status: AgentHandoffDeliveryRecord['status']
    timestamp: string
    errorMessage?: string | null
  },
): Promise<boolean> {
  const { data: existing, error } = await db
    .from('agent_handoff_notifications')
    .select('id, status')
    .eq('whatsapp_message_id', input.whatsappMessageId)
    .maybeSingle()
  if (error || !existing) return false

  const current = existing.status as AgentHandoffDeliveryRecord['status']
  const rank: Partial<Record<AgentHandoffDeliveryRecord['status'], number>> = {
    pending: 0,
    sent: 1,
    delivered: 2,
    read: 3,
  }
  const canAdvance = input.status === 'failed'
    ? current === 'pending' || current === 'sent'
    : current !== 'failed' && (rank[input.status] ?? -1) > (rank[current] ?? -1)
  if (!canAdvance) return false

  const { error: updateError } = await db
    .from('agent_handoff_notifications')
    .update({
      status: input.status,
      updated_at: input.timestamp,
      ...(input.status === 'failed' && input.errorMessage
        ? { error_message: input.errorMessage }
        : {}),
    })
    .eq('id', existing.id)
  return !updateError
}

/**
 * Persist the CRM alert before attempting Meta. Successful deliveries are
 * idempotent; failed rows can be retried with the same key without creating
 * another CRM notification or delivery record.
 */
export async function notifyAgentOfHandoff(
  input: NotifyAgentOfHandoffInput,
): Promise<AgentHandoffDeliveryRecord> {
  const { db } = input
  const { data: existing } = await db
    .from('agent_handoff_notifications')
    .select('*')
    .eq('account_id', input.accountId)
    .eq('idempotency_key', input.idempotencyKey)
    .maybeSingle()
  const prior = existing as AgentHandoffDeliveryRecord | null
  if (prior && prior.status !== 'failed') return prior

  let record = prior
  if (!record) {
    // This direct insert intentionally precedes every external side effect.
    await db.from('notifications').insert({
      account_id: input.accountId,
      user_id: input.agentUserId,
      type: 'conversation_handoff',
      conversation_id: input.conversationId,
      contact_id: input.contactId,
      title: 'Action Required: Customer Hand-off',
      body: input.summary,
    }).select('id').single()

    const now = new Date().toISOString()
    const { data: inserted, error } = await db
      .from('agent_handoff_notifications')
      .insert({
        account_id: input.accountId,
        conversation_id: input.conversationId,
        agent_user_id: input.agentUserId,
        agent_phone: input.agentPhone ?? null,
        template_name: input.template?.name ?? 'bp_agent_handoff_en',
        summary_text: input.summary,
        status: 'pending',
        idempotency_key: input.idempotencyKey,
      })
      .select('*')
      .single()
    if (error || !inserted) throw new Error(error?.message ?? 'Failed to create handoff delivery record')
    record = { ...inserted, created_at: inserted.created_at ?? now, updated_at: inserted.updated_at ?? now } as AgentHandoffDeliveryRecord
  }

  const update = async (patch: Partial<AgentHandoffDeliveryRecord>) => {
    const updatedAt = new Date().toISOString()
    await db.from('agent_handoff_notifications')
      .update({ ...patch, updated_at: updatedAt })
      .eq('id', record!.id)
    record = { ...record!, ...patch, updated_at: updatedAt }
    return record
  }
  const fail = (message: string) => update({ status: 'failed', error_message: message })

  if (!input.whatsappNotificationsEnabled) {
    return fail('WhatsApp handoff notifications are disabled')
  }
  const agentPhone = sanitizePhoneForMeta(input.agentPhone ?? '')
  if (!input.agentPhone || !isValidE164(agentPhone)) {
    return fail('Responsible agent has no valid WhatsApp notification phone')
  }
  if (!input.template || input.template.status !== 'APPROVED') {
    return fail('Approved bp_agent_handoff_en template is not available')
  }
  if (!input.whatsappConfig?.phone_number_id || !input.whatsappConfig.access_token) {
    return fail('WhatsApp Business is not configured for this account')
  }

  const buttonParams: Record<number, string> = {}
  for (const [index, button] of (input.template.buttons ?? []).entries()) {
    if (button.type === 'URL' && button.url.includes('{{')) {
      buttonParams[index] = input.conversationId
    }
  }

  try {
    const send = input.send ?? sendTemplateMessage
    const sent = await send({
      phoneNumberId: input.whatsappConfig.phone_number_id,
      accessToken: decrypt(input.whatsappConfig.access_token),
      to: agentPhone,
      templateName: input.template.name,
      language: input.template.language,
      template: input.template,
      params: [input.summary],
      messageParams: {
        body: [input.summary],
        ...(Object.keys(buttonParams).length > 0 ? { buttonParams } : {}),
      },
    })
    return update({
      status: 'sent',
      whatsapp_message_id: sent.messageId,
      error_message: null,
    })
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Meta API send failed')
  }
}
