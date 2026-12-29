import type { SupabaseClient } from '@supabase/supabase-js'

import { decrypt } from '@/lib/whatsapp/encryption'
import {
  sendMediaMessage,
  sendTemplateMessage,
  sendTextMessage,
  type MediaKind,
} from '@/lib/whatsapp/meta-api'
import {
  isValidE164,
  normalizePhone,
  sanitizePhoneForMeta,
} from '@/lib/whatsapp/phone-utils'
import type {
  AgentRelayEndReason,
  AgentRelaySession,
  MessageTemplate,
} from '@/types'
import {
  buildCustomerWaitingMessage,
  isMetaWindowClosedError,
  isWindowOpen,
  parseMetaMediaIdFromUrl,
  RELAY_MESSAGES,
  RELAY_TEMPLATE_LANGUAGE,
  RELAY_TEMPLATE_NAME,
} from './relay-types'
import { normalizeHandoffSettings, resolveHandoffAssignee } from './settings'
import {
  buildCompactTemplateSummary,
  buildRelaySummary,
  generatePersonalizedRelaySummary,
  type RelaySummaryInput,
} from './summary'

const MAX_PROMOTION_FAILURE_HOPS = 20

const CONTEXT_KEYS = new Set([
  'execution_source',
  'broadcast_id',
  'broadcast_recipient_id',
  'language',
  'selected_offer',
  'support_category',
  'order_number',
  'return_details',
  'damaged_item_details',
  'button_payload',
  'reply_text',
  'topic',
  'text',
  'preferences',
])

const SUPPORTED_MEDIA_KINDS = new Set<MediaKind>([
  'image',
  'video',
  'document',
  'audio',
])

export interface RelayMetaDeps {
  sendText?: typeof sendTextMessage
  sendMedia?: typeof sendMediaMessage
  sendTemplate?: typeof sendTemplateMessage
  decryptToken?: (token: string) => string
  summarize?: (input: RelaySummaryInput) => Promise<string | null>
}

export interface StartRelayHandoffInput {
  db: SupabaseClient
  accountId: string
  conversationId: string
  flowRunId?: string
  assignedAgentId?: string | null
  triggeringText?: string | null
  note?: string | null
  skipCustomerWaitingMessage?: boolean
  deps?: RelayMetaDeps
}

export interface StartRelayHandoffResult {
  outcome:
    | 'active'
    | 'awaiting_start'
    | 'queued'
    | 'already_open'
    | 'fallback'
    | 'summary_failed'
  sessionId?: string
  reason?: string
}

export interface EndRelaySessionInput {
  db: SupabaseClient
  sessionId: string
  reason: AgentRelayEndReason
  takeoverUserId?: string | null
  summaryError?: string | null
  deps?: RelayMetaDeps
}

export interface EndRelaySessionResult {
  ended: boolean
  priorStatus: string | null
  endedSession: AgentRelaySession | null
  promotedSession: AgentRelaySession | null
  promotedOutcome?: 'active' | 'awaiting_start' | 'summary_failed'
}

export interface FlushPendingInput {
  db: SupabaseClient
  session: AgentRelaySession
  phoneNumberId: string
  accessToken: string
  deps?: RelayMetaDeps
}

export interface RelayStatusUpdateInput {
  whatsappMessageId: string
  status: string
  failureCode: string | null
  failureMessage: string | null
  deps?: RelayMetaDeps
}

interface WaCreds {
  phoneNumberId: string
  accessToken: string
}

function getDeps(deps?: RelayMetaDeps) {
  return {
    sendText: deps?.sendText ?? sendTextMessage,
    sendMedia: deps?.sendMedia ?? sendMediaMessage,
    sendTemplate: deps?.sendTemplate ?? sendTemplateMessage,
    decryptToken: deps?.decryptToken ?? decrypt,
  }
}

async function loadWaCreds(
  db: SupabaseClient,
  accountId: string,
  whatsappConfigId: string,
  deps?: RelayMetaDeps,
): Promise<WaCreds | null> {
  const { data: cfg } = await db
    .from('whatsapp_config')
    .select('phone_number_id, access_token')
    .eq('id', whatsappConfigId)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!cfg?.phone_number_id || !cfg?.access_token) return null
  const { decryptToken } = getDeps(deps)
  return {
    phoneNumberId: cfg.phone_number_id as string,
    accessToken: decryptToken(cfg.access_token as string),
  }
}

async function loadApprovedRelayTemplate(
  db: SupabaseClient,
  accountId: string,
): Promise<MessageTemplate | null> {
  const { data } = await db
    .from('message_templates')
    .select('*')
    .eq('account_id', accountId)
    .eq('name', RELAY_TEMPLATE_NAME)
    .eq('language', RELAY_TEMPLATE_LANGUAGE)
    .eq('status', 'APPROVED')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return (data as MessageTemplate | null) ?? null
}

async function fallbackToCrm(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  reason: string,
): Promise<StartRelayHandoffResult> {
  await db
    .from('conversations')
    .update({
      handling_mode: 'human',
      ai_autoreply_disabled: true,
      status: 'pending',
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId)
    .eq('account_id', accountId)

  // The conversations UPDATE above triggers `on_conversation_handoff`, which
  // inserts a generic "Handoff to human agent" notification when no relay
  // session is open. Remove that generic duplicate before inserting the more
  // specific reason notification below (best-effort; also guarded in DB by
  // migration 057_dedupe_handoff_notifications.sql).
  try {
    const cutoffIso = new Date(Date.now() - 15_000).toISOString()
    const delQuery = db.from('notifications')
    if (typeof delQuery?.delete === 'function') {
      await delQuery
        .delete()
        .eq('account_id', accountId)
        .eq('conversation_id', conversationId)
        .eq('type', 'conversation_handoff')
        .ilike('body', '%(Handoff to human agent)%')
        .gte('created_at', cutoffIso)
    }
  } catch {
    // Non-fatal dedupe cleanup
  }

  try {
    await db.rpc('create_handoff_notification', {
      p_account_id: accountId,
      p_conversation_id: conversationId,
      p_reason: reason,
    })
  } catch (err) {
    console.error('[relay] create_handoff_notification fallback failed:', err)
  }
  return { outcome: 'fallback', reason }
}

async function loadSessionContext(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<{
  customerName: string | null
  customerPhone: string | null
  language: string | null
  compactSummary: string
  windowExpiresAt: string | null
}> {
  const { data: conv } = await db
    .from('conversations')
    .select('contact_id, window_expires_at')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle()

  if (!conv?.contact_id) {
    return {
      customerName: null,
      customerPhone: null,
      language: null,
      compactSummary: 'Customer waiting',
      windowExpiresAt: (conv?.window_expires_at as string | null) ?? null,
    }
  }

  const { data: contact } = await db
    .from('contacts')
    .select('name, phone, language')
    .eq('id', conv.contact_id)
    .eq('account_id', accountId)
    .maybeSingle()

  const customerName = (contact?.name as string | null) ?? null
  const customerPhone = (contact?.phone as string | null) ?? null
  const language = (contact?.language as string | null) ?? null
  return {
    customerName,
    customerPhone,
    language,
    compactSummary: buildCompactTemplateSummary({
      customerName,
      customerPhone,
      supportCategory: null,
      selectedProduct: null,
    }),
    windowExpiresAt: (conv.window_expires_at as string | null) ?? null,
  }
}

async function expireAgentWindow(
  db: SupabaseClient,
  accountId: string,
  whatsappConfigId: string,
  agentPhone: string,
): Promise<void> {
  await db
    .from('agent_whatsapp_windows')
    .upsert(
      {
        account_id: accountId,
        whatsapp_config_id: whatsappConfigId,
        agent_phone: agentPhone,
        window_expires_at: new Date(0).toISOString(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id,whatsapp_config_id,agent_phone' },
    )
}

export async function sendRelayReengagementTemplate(input: {
  db: SupabaseClient
  session: AgentRelaySession
  creds: WaCreds
  compactSummary: string
  deps?: RelayMetaDeps
}): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> {
  const { sendTemplate } = getDeps(input.deps)
  const template = await loadApprovedRelayTemplate(
    input.db,
    input.session.account_id,
  )
  if (!template) {
    return {
      ok: false,
      error: `Approved ${RELAY_TEMPLATE_NAME} template is not available`,
    }
  }

  try {
    const sent = await sendTemplate({
      phoneNumberId: input.creds.phoneNumberId,
      accessToken: input.creds.accessToken,
      to: input.session.agent_phone,
      templateName: template.name,
      language: template.language,
      template,
      params: [input.compactSummary],
      messageParams: {
        body: [input.compactSummary],
      },
    })
    await input.db
      .from('agent_relay_sessions')
      .update({
        summary_message_id: sent.messageId,
        summary_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', input.session.id)
    return { ok: true, messageId: sent.messageId }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Meta template send failed',
    }
  }
}

async function sendCustomerWaitingIfOpen(input: {
  creds: WaCreds
  customerPhone: string | null
  customerWindowExpiresAt: string | null
  language: string | null
  skip?: boolean
  deps?: RelayMetaDeps
}): Promise<void> {
  if (input.skip || !input.customerPhone) return
  if (!isWindowOpen(input.customerWindowExpiresAt)) return
  const sanitized = sanitizePhoneForMeta(input.customerPhone)
  if (!sanitized) return
  const { sendText } = getDeps(input.deps)
  try {
    await sendText({
      phoneNumberId: input.creds.phoneNumberId,
      accessToken: input.creds.accessToken,
      to: sanitized,
      text: buildCustomerWaitingMessage(input.language),
    })
  } catch (err) {
    console.error('[relay] customer waiting message failed:', err)
  }
}

async function attemptDispatchSummary(input: {
  db: SupabaseClient
  session: AgentRelaySession
  action: 'send_freeform' | 'send_template'
  compactSummary: string
  creds: WaCreds
  customerPhone: string | null
  customerWindowExpiresAt: string | null
  language: string | null
  skipCustomerWaitingMessage?: boolean
  deps?: RelayMetaDeps
}): Promise<{ ok: true; outcome: 'active' | 'awaiting_start' } | { ok: false; error: string }> {
  const { sendText } = getDeps(input.deps)
  const summaryBody = input.session.summary_text || 'Customer requested a human agent.'

  if (input.action === 'send_freeform') {
    try {
      const sent = await sendText({
        phoneNumberId: input.creds.phoneNumberId,
        accessToken: input.creds.accessToken,
        to: input.session.agent_phone,
        text: `${summaryBody}\n\n${RELAY_MESSAGES.FREEFORM_FOOTER}`,
      })
      await input.db
        .from('agent_relay_sessions')
        .update({
          summary_message_id: sent.messageId,
          summary_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', input.session.id)
      return { ok: true, outcome: 'active' }
    } catch (err) {
      if (isMetaWindowClosedError(err)) {
        // Window record was stale — expire it, move to awaiting_start, retry once as template
        await expireAgentWindow(
          input.db,
          input.session.account_id,
          input.session.whatsapp_config_id,
          input.session.agent_phone,
        )
        await input.db
          .from('agent_relay_sessions')
          .update({
            status: 'awaiting_start',
            updated_at: new Date().toISOString(),
          })
          .eq('id', input.session.id)

        const tplRes = await sendRelayReengagementTemplate({
          db: input.db,
          session: { ...input.session, status: 'awaiting_start' },
          creds: input.creds,
          compactSummary: input.compactSummary,
          deps: input.deps,
        })
        if (!tplRes.ok) return { ok: false, error: tplRes.error }

        await sendCustomerWaitingIfOpen({
          creds: input.creds,
          customerPhone: input.customerPhone,
          customerWindowExpiresAt: input.customerWindowExpiresAt,
          language: input.language,
          skip: input.skipCustomerWaitingMessage,
          deps: input.deps,
        })
        return { ok: true, outcome: 'awaiting_start' }
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Meta free-form send failed',
      }
    }
  }

  // send_template path
  const tplRes = await sendRelayReengagementTemplate({
    db: input.db,
    session: input.session,
    creds: input.creds,
    compactSummary: input.compactSummary,
    deps: input.deps,
  })
  if (!tplRes.ok) return { ok: false, error: tplRes.error }

  await sendCustomerWaitingIfOpen({
    creds: input.creds,
    customerPhone: input.customerPhone,
    customerWindowExpiresAt: input.customerWindowExpiresAt,
    language: input.language,
    skip: input.skipCustomerWaitingMessage,
    deps: input.deps,
  })
  return { ok: true, outcome: 'awaiting_start' }
}

async function notifySummaryFailure(
  db: SupabaseClient,
  session: AgentRelaySession,
  errorMessage: string,
): Promise<void> {
  try {
    await db.rpc('create_handoff_notification', {
      p_account_id: session.account_id,
      p_conversation_id: session.conversation_id,
      p_reason: `Couldn't reach agent on WhatsApp: ${errorMessage}`,
    })
  } catch (err) {
    console.error('[relay] summary failure notification failed:', err)
  }
}

export interface PromotedRelayEntry {
  session: AgentRelaySession
  action: 'send_freeform' | 'send_template'
}

interface RelayEndRpcResult {
  ended?: boolean
  prior_status?: string | null
  ended_session?: AgentRelaySession | null
  promoted_session?: AgentRelaySession | null
  promoted_action?: 'send_freeform' | 'send_template' | null
  promoted_sessions?: Array<{
    session?: AgentRelaySession | null
    action?: 'send_freeform' | 'send_template' | null
  }> | null
}

function extractPromotedEntries(endRes: RelayEndRpcResult): PromotedRelayEntry[] {
  if (Array.isArray(endRes.promoted_sessions) && endRes.promoted_sessions.length > 0) {
    return endRes.promoted_sessions.filter(
      (entry): entry is PromotedRelayEntry => Boolean(entry?.session && entry?.action),
    )
  }
  if (endRes.promoted_session && endRes.promoted_action) {
    return [{ session: endRes.promoted_session, action: endRes.promoted_action }]
  }
  return []
}

/**
 * Iterative (bounded) dispatch loop for promoted sessions and summary failures.
 * Ensures cascading summary failures never leave an agent or phone stuck or recurse infinitely.
 */
async function dispatchWithFailureAdvance(input: {
  db: SupabaseClient
  session: AgentRelaySession
  action: 'send_freeform' | 'send_template'
  compactSummary: string
  creds: WaCreds | null
  customerPhone: string | null
  customerWindowExpiresAt: string | null
  language: string | null
  skipCustomerWaitingMessage?: boolean
  deps?: RelayMetaDeps
}): Promise<{
  outcome: 'active' | 'awaiting_start' | 'summary_failed'
  reason?: string
  promotedCount: number
}> {
  const queue: Array<{
    session: AgentRelaySession
    action: 'send_freeform' | 'send_template'
    compactSummary: string
    creds: WaCreds | null
    customerPhone: string | null
    customerWindowExpiresAt: string | null
    language: string | null
    skipCustomerWaitingMessage: boolean
  }> = [
    {
      session: input.session,
      action: input.action,
      compactSummary: input.compactSummary,
      creds: input.creds,
      customerPhone: input.customerPhone,
      customerWindowExpiresAt: input.customerWindowExpiresAt,
      language: input.language,
      skipCustomerWaitingMessage: input.skipCustomerWaitingMessage ?? false,
    },
  ]

  let firstOutcome: 'active' | 'awaiting_start' | 'summary_failed' | null = null
  let firstError: string | undefined
  let hops = 0

  while (queue.length > 0 && hops < MAX_PROMOTION_FAILURE_HOPS) {
    const item = queue.shift()!
    hops += 1
    const creds =
      item.creds ??
      (await loadWaCreds(
        input.db,
        item.session.account_id,
        item.session.whatsapp_config_id,
        input.deps,
      ))

    const res: { ok: true; outcome: 'active' | 'awaiting_start' } | { ok: false; error: string } =
      !creds
        ? { ok: false, error: 'WhatsApp Business is not configured for this account' }
        : await attemptDispatchSummary({
            db: input.db,
            session: item.session,
            action: item.action,
            compactSummary: item.compactSummary,
            creds,
            customerPhone: item.customerPhone,
            customerWindowExpiresAt: item.customerWindowExpiresAt,
            language: item.language,
            skipCustomerWaitingMessage: item.skipCustomerWaitingMessage,
            deps: input.deps,
          })

    if (res.ok) {
      if (firstOutcome === null) firstOutcome = res.outcome
      continue
    }

    if (firstOutcome === null) firstOutcome = 'summary_failed'
    if (!firstError) firstError = res.error

    const { data: endRaw } = await input.db.rpc('relay_end_and_next', {
      p_session_id: item.session.id,
      p_end_reason: 'summary_failed',
      p_summary_error: res.error,
      p_takeover_user_id: null,
    })

    await notifySummaryFailure(input.db, item.session, res.error)

    const promoted = extractPromotedEntries((endRaw ?? {}) as RelayEndRpcResult)
    for (const nextEntry of promoted) {
      const ctx = await loadSessionContext(
        input.db,
        nextEntry.session.account_id,
        nextEntry.session.conversation_id,
      )
      queue.push({
        session: nextEntry.session,
        action: nextEntry.action,
        compactSummary: ctx.compactSummary,
        creds: null,
        customerPhone: ctx.customerPhone,
        customerWindowExpiresAt: ctx.windowExpiresAt,
        language: ctx.language,
        skipCustomerWaitingMessage: true, // promoted queued customers already got waiting copy
      })
    }
  }

  return {
    outcome: firstOutcome ?? 'summary_failed',
    reason: firstError ?? (hops >= MAX_PROMOTION_FAILURE_HOPS && queue.length > 0 ? 'Max promotion failure hops exceeded' : undefined),
    promotedCount: Math.max(0, hops - 1),
  }
}

export async function startRelayHandoff(
  input: StartRelayHandoffInput,
): Promise<StartRelayHandoffResult> {
  const { db, accountId, conversationId } = input

  const { data: conversation } = await db
    .from('conversations')
    .select('id, contact_id, assigned_agent_id, whatsapp_config_id, window_expires_at')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!conversation) {
    return { outcome: 'fallback', reason: 'Conversation not found' }
  }

  const [{ data: contact }, { data: settingsRow }] = await Promise.all([
    db
      .from('contacts')
      .select('id, name, phone, language')
      .eq('id', conversation.contact_id)
      .eq('account_id', accountId)
      .maybeSingle(),
    db
      .from('account_handoff_settings')
      .select('*')
      .eq('account_id', accountId)
      .maybeSingle(),
  ])
  if (!contact) {
    return fallbackToCrm(db, accountId, conversationId, input.note || 'Contact not found')
  }

  const settings = normalizeHandoffSettings(settingsRow)
  if (!settings.whatsapp_notifications_enabled) {
    return fallbackToCrm(
      db,
      accountId,
      conversationId,
      input.note || 'WhatsApp agent relay is turned off',
    )
  }

  let vars: Record<string, unknown> = {}
  if (input.flowRunId) {
    const { data: run } = await db
      .from('flow_runs')
      .select('vars')
      .eq('id', input.flowRunId)
      .eq('account_id', accountId)
      .maybeSingle()
    vars = (run?.vars ?? {}) as Record<string, unknown>
  }

  const language = String(vars.language ?? contact.language ?? '') || null
  const topic = String(vars.support_category ?? vars.topic ?? '') || null
  const textForRouting =
    input.triggeringText ?? String(vars.text ?? vars.reply_text ?? '')
  const resolved = resolveHandoffAssignee(settings, {
    language,
    topic,
    text: textForRouting,
  })
  const agentId =
    input.assignedAgentId ?? conversation.assigned_agent_id ?? resolved.agentId
  if (!agentId) {
    return fallbackToCrm(
      db,
      accountId,
      conversationId,
      input.note || 'No designated agent available for handoff',
    )
  }

  const [{ data: profile }, { data: tagRows }, { data: recentRows }] =
    await Promise.all([
      db
        .from('profiles')
        .select('user_id, notification_phone')
        .eq('user_id', agentId)
        .eq('account_id', accountId)
        .maybeSingle(),
      db
        .from('contact_tags')
        .select('tags(name)')
        .eq('contact_id', conversation.contact_id),
      db
        .from('messages')
        .select('sender_type, content_text, content_type')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: false })
        .limit(12),
    ])

  const agentPhoneRaw = (profile?.notification_phone as string | null) ?? ''
  const agentPhone = normalizePhone(agentPhoneRaw)
  if (!agentPhoneRaw || !isValidE164(agentPhone)) {
    return fallbackToCrm(
      db,
      accountId,
      conversationId,
      'Assigned agent has no valid WhatsApp phone number',
    )
  }

  const creds = await loadWaCreds(
    db,
    accountId,
    conversation.whatsapp_config_id as string,
    input.deps,
  )
  if (!creds) {
    return fallbackToCrm(
      db,
      accountId,
      conversationId,
      'WhatsApp Business is not configured for this account',
    )
  }

  const tags = (
    (tagRows ?? []) as unknown as Array<{
      tags?: { name?: string } | Array<{ name?: string }>
    }>
  ).flatMap((row) => {
    const relation = Array.isArray(row.tags) ? row.tags[0] : row.tags
    return relation?.name ? [relation.name] : []
  })

  const preferences =
    vars.preferences && typeof vars.preferences === 'object'
      ? (vars.preferences as Record<string, unknown>)
      : Object.fromEntries(
          Object.entries(vars).filter(([key]) => !CONTEXT_KEYS.has(key)),
        )

  const recentMessages = (
    (recentRows ?? []) as Array<{
      sender_type: 'customer' | 'agent' | 'bot'
      content_text: string | null
      content_type: string
    }>
  )
    .slice()
    .reverse()
    .map((m) => ({
      senderType: m.sender_type,
      text: m.content_text?.trim() || `[${m.content_type}]`,
    }))

  const selectedProduct = String(vars.selected_offer ?? '') || null
  const summaryInput: RelaySummaryInput = {
    customerName: contact.name as string | null,
    customerPhone: contact.phone as string | null,
    language,
    selectedProduct,
    supportCategory: topic,
    preferences,
    orderNumber: String(vars.order_number ?? '') || null,
    returnDetails: String(vars.return_details ?? '') || null,
    damagedItemDetails: String(vars.damaged_item_details ?? '') || null,
    tags,
    note: input.note,
    recentMessages,
  }
  let aiSummary: string | null = null
  try {
    aiSummary = input.deps?.summarize
      ? await input.deps.summarize(summaryInput)
      : await generatePersonalizedRelaySummary({
          db,
          accountId,
          input: summaryInput,
        })
  } catch (err) {
    console.warn('[relay-service] summarize failed, falling back:', err)
    aiSummary = null
  }
  const summaryText = buildRelaySummary({
    ...summaryInput,
    aiSummary,
  })
  const latestCustomerText =
    recentMessages
      .slice()
      .reverse()
      .find((m) => m.senderType === 'customer')?.text ?? null
  const compactSummary = buildCompactTemplateSummary({
    customerName: contact.name as string | null,
    customerPhone: contact.phone as string | null,
    supportCategory: topic,
    selectedProduct,
    summarySnippet: aiSummary ?? latestCustomerText,
  })

  const { data: windowRow } = await db
    .from('agent_whatsapp_windows')
    .select('window_expires_at')
    .eq('account_id', accountId)
    .eq('whatsapp_config_id', conversation.whatsapp_config_id)
    .eq('agent_phone', agentPhone)
    .maybeSingle()
  const windowOpen = isWindowOpen(
    (windowRow?.window_expires_at as string | null) ?? null,
  )

  const { data: rpcRaw, error: rpcErr } = await db.rpc('relay_create_handoff', {
    p_account_id: accountId,
    p_conversation_id: conversationId,
    p_whatsapp_config_id: conversation.whatsapp_config_id,
    p_agent_user_id: agentId,
    p_agent_phone: agentPhone,
    p_summary_text: summaryText,
    p_window_open: windowOpen,
  })
  if (rpcErr || !rpcRaw) {
    throw new Error(rpcErr?.message ?? 'relay_create_handoff failed')
  }

  const rpcRes = rpcRaw as {
    created: boolean
    action: 'send_freeform' | 'send_template' | 'queued' | 'already_open'
    session: AgentRelaySession
  }

  if (rpcRes.action === 'already_open') {
    return { outcome: 'already_open', sessionId: rpcRes.session.id }
  }

  if (rpcRes.action === 'queued') {
    await sendCustomerWaitingIfOpen({
      creds,
      customerPhone: (contact.phone as string | null) ?? null,
      customerWindowExpiresAt:
        (conversation.window_expires_at as string | null) ?? null,
      language,
      skip: input.skipCustomerWaitingMessage,
      deps: input.deps,
    })
    return { outcome: 'queued', sessionId: rpcRes.session.id }
  }

  const dispatched = await dispatchWithFailureAdvance({
    db,
    session: rpcRes.session,
    action: rpcRes.action,
    compactSummary,
    creds,
    customerPhone: (contact.phone as string | null) ?? null,
    customerWindowExpiresAt:
      (conversation.window_expires_at as string | null) ?? null,
    language,
    skipCustomerWaitingMessage: input.skipCustomerWaitingMessage,
    deps: input.deps,
  })

  return {
    outcome: dispatched.outcome,
    sessionId: rpcRes.session.id,
    reason: dispatched.reason,
  }
}

export async function endRelaySession(
  input: EndRelaySessionInput,
): Promise<EndRelaySessionResult> {
  const { db, sessionId, reason, takeoverUserId, summaryError, deps } = input
  const { sendText } = getDeps(deps)

  const { data: raw, error } = await db.rpc('relay_end_and_next', {
    p_session_id: sessionId,
    p_end_reason: reason,
    p_summary_error: summaryError ?? null,
    p_takeover_user_id: takeoverUserId ?? null,
  })
  if (error || !raw) {
    throw new Error(error?.message ?? 'relay_end_and_next failed')
  }

  const res = raw as RelayEndRpcResult

  if (!res.ended || !res.ended_session) {
    return {
      ended: false,
      priorStatus: res.prior_status ?? null,
      endedSession: res.ended_session ?? null,
      promotedSession: null,
    }
  }

  const endedSession = res.ended_session
  const promotedEntries = extractPromotedEntries(res)
  const wasOccupied =
    res.prior_status === 'active' || res.prior_status === 'awaiting_start'

  // Only message the agent when an occupied session ends
  if (wasOccupied) {
    const creds = await loadWaCreds(
      db,
      endedSession.account_id,
      endedSession.whatsapp_config_id,
      deps,
    )
    if (creds) {
      let notice: string | null = null
      if (reason === 'agent_end') {
        const hasNextForEndedAgent = promotedEntries.some(
          (e) => e.session.agent_user_id === endedSession.agent_user_id,
        )
        notice = hasNextForEndedAgent
          ? RELAY_MESSAGES.ENDED_NEXT
          : RELAY_MESSAGES.ENDED_NONE
      } else if (reason === 'taken_over') {
        notice = RELAY_MESSAGES.TAKEN_OVER
      }
      if (notice) {
        try {
          await sendText({
            phoneNumberId: creds.phoneNumberId,
            accessToken: creds.accessToken,
            to: endedSession.agent_phone,
            text: notice,
          })
        } catch (err) {
          console.error('[relay] end notice failed:', err)
        }
      }
    }
  }

  let promotedOutcome: 'active' | 'awaiting_start' | 'summary_failed' | undefined
  for (const entry of promotedEntries) {
    const ctx = await loadSessionContext(
      db,
      entry.session.account_id,
      entry.session.conversation_id,
    )
    const dispatchRes = await dispatchWithFailureAdvance({
      db,
      session: entry.session,
      action: entry.action,
      compactSummary: ctx.compactSummary,
      creds: null,
      customerPhone: ctx.customerPhone,
      customerWindowExpiresAt: ctx.windowExpiresAt,
      language: ctx.language,
      skipCustomerWaitingMessage: true,
      deps,
    })
    if (promotedOutcome === undefined) promotedOutcome = dispatchRes.outcome
  }

  return {
    ended: true,
    priorStatus: res.prior_status ?? null,
    endedSession,
    promotedSession: promotedEntries[0]?.session ?? null,
    promotedOutcome,
  }
}

export async function flushPendingCustomerMessages(
  input: FlushPendingInput,
): Promise<number> {
  const { db, session, phoneNumberId, accessToken, deps } = input
  const { sendText, sendMedia } = getDeps(deps)

  const watermark =
    session.last_relayed_customer_message_at ?? session.queued_at

  const { data: rows, error } = await db
    .from('messages')
    .select('id, content_type, content_text, media_url, created_at')
    .eq('conversation_id', session.conversation_id)
    .eq('sender_type', 'customer')
    .gt('created_at', watermark)
    .order('created_at', { ascending: true })

  if (error || !rows || rows.length === 0) return 0

  let forwarded = 0
  for (const row of rows as Array<{
    id: string
    content_type: string
    content_text: string | null
    media_url: string | null
    created_at: string
  }>) {
    try {
      const mediaId = parseMetaMediaIdFromUrl(row.media_url)
      if (
        mediaId &&
        SUPPORTED_MEDIA_KINDS.has(row.content_type as MediaKind)
      ) {
        const kind = row.content_type as MediaKind
        await sendMedia({
          phoneNumberId,
          accessToken,
          to: session.agent_phone,
          kind,
          mediaId,
          ...(kind !== 'audio' && row.content_text
            ? { caption: row.content_text }
            : {}),
          ...(kind === 'document' && row.content_text
            ? { filename: row.content_text }
            : {}),
        })
      } else if (row.content_type === 'text' && row.content_text) {
        await sendText({
          phoneNumberId,
          accessToken,
          to: session.agent_phone,
          text: row.content_text,
        })
      } else {
        await sendText({
          phoneNumberId,
          accessToken,
          to: session.agent_phone,
          text: `[Customer sent a ${row.content_type}. View it in Prima.]`,
        })
      }

      await db
        .from('agent_relay_sessions')
        .update({
          last_relayed_customer_message_at: row.created_at,
          updated_at: new Date().toISOString(),
        })
        .eq('id', session.id)
      forwarded += 1
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Failed to forward pending message'
      await db
        .from('messages')
        .update({ error_message: errMsg })
        .eq('id', row.id)
      console.error('[relay] flush pending message failed:', err)
      break
    }
  }

  return forwarded
}

export async function handleRelayStatusUpdate(
  db: SupabaseClient,
  input: RelayStatusUpdateInput,
): Promise<boolean> {
  if (input.status !== 'failed') return false

  const reason = input.failureMessage
    ? input.failureCode
      ? `[${input.failureCode}] ${input.failureMessage}`
      : input.failureMessage
    : input.failureCode
      ? `Meta delivery error ${input.failureCode}`
      : 'Delivery failed'

  // 1. Late failure on a relay summary message
  const { data: sessionRow } = await db
    .from('agent_relay_sessions')
    .select('*')
    .eq('summary_message_id', input.whatsappMessageId)
    .in('status', ['active', 'awaiting_start'])
    .maybeSingle()

  if (sessionRow) {
    const session = sessionRow as AgentRelaySession
    if (input.failureCode === '131047' && session.status === 'active') {
      await expireAgentWindow(
        db,
        session.account_id,
        session.whatsapp_config_id,
        session.agent_phone,
      )
      await db
        .from('agent_relay_sessions')
        .update({
          status: 'awaiting_start',
          updated_at: new Date().toISOString(),
        })
        .eq('id', session.id)

      const creds = await loadWaCreds(
        db,
        session.account_id,
        session.whatsapp_config_id,
        input.deps,
      )
      if (creds) {
        const ctx = await loadSessionContext(
          db,
          session.account_id,
          session.conversation_id,
        )
        const tplRes = await sendRelayReengagementTemplate({
          db,
          session: { ...session, status: 'awaiting_start' },
          creds,
          compactSummary: ctx.compactSummary,
          deps: input.deps,
        })
        if (tplRes.ok) return true
      }
    }

    const { data: endRaw } = await db.rpc('relay_end_and_next', {
      p_session_id: session.id,
      p_end_reason: 'summary_failed',
      p_summary_error: reason,
      p_takeover_user_id: null,
    })
    await notifySummaryFailure(db, session, reason)

    const promoted = extractPromotedEntries((endRaw ?? {}) as RelayEndRpcResult)
    for (const entry of promoted) {
      const ctx = await loadSessionContext(
        db,
        entry.session.account_id,
        entry.session.conversation_id,
      )
      await dispatchWithFailureAdvance({
        db,
        session: entry.session,
        action: entry.action,
        compactSummary: ctx.compactSummary,
        creds: null,
        customerPhone: ctx.customerPhone,
        customerWindowExpiresAt: ctx.windowExpiresAt,
        language: ctx.language,
        skipCustomerWaitingMessage: true,
        deps: input.deps,
      })
    }
    return true
  }

  // 2. Late failure on a relayed message
  const { data: msgRow } = await db
    .from('messages')
    .select('id, sender_type, relay_session_id')
    .eq('message_id', input.whatsappMessageId)
    .not('relay_session_id', 'is', null)
    .limit(1)
    .maybeSingle()

  if (!msgRow) return false

  await db
    .from('messages')
    .update({ status: 'failed', error_message: reason })
    .eq('id', msgRow.id)

  if (msgRow.sender_type === 'agent' && msgRow.relay_session_id) {
    const { data: relayRow } = await db
      .from('agent_relay_sessions')
      .select('account_id, whatsapp_config_id, agent_phone, status')
      .eq('id', msgRow.relay_session_id)
      .maybeSingle()

    if (
      relayRow &&
      (relayRow.status === 'active' || relayRow.status === 'awaiting_start')
    ) {
      const creds = await loadWaCreds(
        db,
        relayRow.account_id as string,
        relayRow.whatsapp_config_id as string,
        input.deps,
      )
      if (creds) {
        const { sendText } = getDeps(input.deps)
        try {
          await sendText({
            phoneNumberId: creds.phoneNumberId,
            accessToken: creds.accessToken,
            to: relayRow.agent_phone as string,
            text: `Couldn't deliver your last message to the customer: ${reason}`,
          })
        } catch (err) {
          console.error('[relay] agent delivery-failure notice failed:', err)
        }
      }
    }
  }

  return true
}
