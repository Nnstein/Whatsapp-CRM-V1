import type { SupabaseClient } from '@supabase/supabase-js'

import {
  sendMediaMessage,
  sendTextMessage,
  type MediaKind,
} from '@/lib/whatsapp/meta-api'
import { normalizePhone, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils'
import type { AgentRelaySession } from '@/types'
import {
  endRelaySession,
  flushPendingCustomerMessages,
  sendRelayReengagementTemplate,
  type RelayMetaDeps,
} from './relay-service'
import {
  isMetaWindowClosedError,
  isRelayEndCommand,
  isStartChatTap,
  isWindowOpen,
  RELAY_MESSAGES,
} from './relay-types'
import { buildCompactTemplateSummary } from './summary'

const SUPPORTED_MEDIA_KINDS = new Set<MediaKind>([
  'image',
  'video',
  'document',
  'audio',
])

export interface RelayInboundMessage {
  id: string
  from: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  button?: { payload?: string; text?: string }
  context?: { id: string }
}

function getDeps(deps?: RelayMetaDeps) {
  return {
    sendText: deps?.sendText ?? sendTextMessage,
    sendMedia: deps?.sendMedia ?? sendMediaMessage,
  }
}

function extractMediaFromInbound(message: RelayInboundMessage): {
  kind: MediaKind
  mediaId: string
  caption?: string
  filename?: string
} | null {
  if (!SUPPORTED_MEDIA_KINDS.has(message.type as MediaKind)) return null
  switch (message.type as MediaKind) {
    case 'image':
      return message.image?.id
        ? { kind: 'image', mediaId: message.image.id, caption: message.image.caption }
        : null
    case 'video':
      return message.video?.id
        ? { kind: 'video', mediaId: message.video.id, caption: message.video.caption }
        : null
    case 'document':
      return message.document?.id
        ? {
            kind: 'document',
            mediaId: message.document.id,
            caption: message.document.caption,
            filename: message.document.filename,
          }
        : null
    case 'audio':
      return message.audio?.id
        ? { kind: 'audio', mediaId: message.audio.id }
        : null
  }
}

function messagePreview(message: RelayInboundMessage): string {
  if (message.type === 'text') return message.text?.body ?? ''
  const media = extractMediaFromInbound(message)
  if (media) return media.caption || media.filename || `[${media.kind}]`
  return `[${message.type}]`
}

function messageCreatedAtIso(timestampSec: string): string {
  const parsed = Number.parseInt(timestampSec, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return new Date().toISOString()
  return new Date(parsed * 1000).toISOString()
}

/**
 * Refresh agent_whatsapp_windows whenever an inbound message comes from a
 * phone matching any profile's notification_phone in this account — even when
 * that agent has no open relay session (so testing as a customer still keeps
 * their 24h window fresh).
 */
export async function refreshAgentWindowIfKnownAgent(
  db: SupabaseClient,
  input: {
    accountId: string
    whatsappConfigId: string
    senderPhone: string
    timestampSec: string
  },
): Promise<boolean> {
  const normalizedSender = normalizePhone(input.senderPhone)
  if (!normalizedSender) return false

  const { data: profiles } = await db
    .from('profiles')
    .select('notification_phone')
    .eq('account_id', input.accountId)
    .not('notification_phone', 'is', null)

  const matched = ((profiles ?? []) as Array<{ notification_phone?: string | null }>).some(
    (p) => p.notification_phone && normalizePhone(p.notification_phone) === normalizedSender,
  )
  if (!matched) return false

  const tsMs = Date.parse(messageCreatedAtIso(input.timestampSec))
  const expiresAt = new Date(tsMs + 24 * 60 * 60 * 1000).toISOString()
  await db.from('agent_whatsapp_windows').upsert(
    {
      account_id: input.accountId,
      whatsapp_config_id: input.whatsappConfigId,
      agent_phone: normalizedSender,
      window_expires_at: expiresAt,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'account_id,whatsapp_config_id,agent_phone' },
  )
  return true
}

/**
 * Intercept inbound messages from an agent who currently owns an open
 * ('awaiting_start' or 'active') relay session on this account & WhatsApp
 * config. Runs BEFORE findOrCreateContact so agent replies never create a
 * customer contact or trigger AI/flows.
 */
export async function tryHandleAgentInboundMessage(
  db: SupabaseClient,
  input: {
    accountId: string
    whatsappConfigId: string
    phoneNumberId: string
    accessToken: string
    message: RelayInboundMessage
    deps?: RelayMetaDeps
  },
): Promise<{ handled: boolean }> {
  const { accountId, whatsappConfigId, phoneNumberId, accessToken, message, deps } = input
  const { sendText, sendMedia } = getDeps(deps)
  const agentPhone = normalizePhone(message.from)
  if (!agentPhone) return { handled: false }

  const { data: sessionRow, error: sessionErr } = await db
    .from('agent_relay_sessions')
    .select('*')
    .eq('account_id', accountId)
    .eq('whatsapp_config_id', whatsappConfigId)
    .eq('agent_phone', agentPhone)
    .in('status', ['awaiting_start', 'active'])
    .maybeSingle()

  if (sessionErr) {
    console.error('[relay] agent session lookup failed:', {
      accountId,
      whatsappConfigId,
      agentPhone,
      error: sessionErr,
    })
    return { handled: false }
  }

  if (!sessionRow) {
    // Check for stale "Start chat" button tap on an ended session
    if (isStartChatTap(message) && message.context?.id) {
      const { data: stale } = await db
        .from('agent_relay_sessions')
        .select('id')
        .eq('account_id', accountId)
        .eq('whatsapp_config_id', whatsappConfigId)
        .eq('agent_phone', agentPhone)
        .eq('summary_message_id', message.context.id)
        .eq('status', 'ended')
        .maybeSingle()
      if (stale) {
        try {
          await sendText({
            phoneNumberId,
            accessToken,
            to: agentPhone,
            text: RELAY_MESSAGES.STALE_BUTTON,
          })
        } catch (err) {
          console.error('[relay] stale button notice failed:', err)
        }
        return { handled: true }
      }
    }
    return { handled: false }
  }

  let session = sessionRow as AgentRelaySession

  // 1. Handle "Start chat" button tap
  if (isStartChatTap(message)) {
    if (
      !message.context?.id ||
      message.context.id !== session.summary_message_id
    ) {
      try {
        await sendText({
          phoneNumberId,
          accessToken,
          to: agentPhone,
          text: RELAY_MESSAGES.STALE_BUTTON,
        })
      } catch (err) {
        console.error('[relay] mismatched start button notice failed:', err)
      }
      return { handled: true }
    }

    if (session.status === 'awaiting_start') {
      const { data: actRaw } = await db.rpc('relay_activate_session', {
        p_session_id: session.id,
        p_expected_summary_message_id: message.context.id,
      })
      const act = (actRaw ?? {}) as {
        activated?: boolean
        session?: AgentRelaySession | null
      }
      if (act.activated && act.session) {
        session = act.session
      }

      const fullSummary = session.summary_text?.trim()
      const connectText = fullSummary
        ? `${fullSummary}\n\n${RELAY_MESSAGES.CONNECTED}`
        : RELAY_MESSAGES.CONNECTED
      try {
        await sendText({
          phoneNumberId,
          accessToken,
          to: agentPhone,
          text: connectText,
        })
      } catch (err) {
        console.error('[relay] connected confirmation failed:', err)
      }

      await flushPendingCustomerMessages({
        db,
        session,
        phoneNumberId,
        accessToken,
        deps,
      })
    }
    return { handled: true }
  }

  // 2. Handle /end command (never forwarded to customer)
  if (message.type === 'text' && isRelayEndCommand(message.text?.body)) {
    await endRelaySession({
      db,
      sessionId: session.id,
      reason: 'agent_end',
      deps,
    })
    return { handled: true }
  }

  // 3. Agent typed or sent media directly while awaiting_start -> activate now
  if (session.status === 'awaiting_start') {
    const { data: actRaw } = await db.rpc('relay_activate_session', {
      p_session_id: session.id,
      p_expected_summary_message_id: null,
    })
    const act = (actRaw ?? {}) as {
      activated?: boolean
      session?: AgentRelaySession | null
    }
    if (act.activated && act.session) {
      session = act.session
    }
    await flushPendingCustomerMessages({
      db,
      session,
      phoneNumberId,
      accessToken,
      deps,
    })
  }

  // 4. Load customer conversation & phone
  const { data: conv } = await db
    .from('conversations')
    .select('id, contact_id, window_expires_at')
    .eq('id', session.conversation_id)
    .eq('account_id', accountId)
    .maybeSingle()

  if (!conv) return { handled: true }

  const { data: contact } = await db
    .from('contacts')
    .select('phone')
    .eq('id', conv.contact_id)
    .eq('account_id', accountId)
    .maybeSingle()

  const customerTo = sanitizePhoneForMeta((contact?.phone as string | null) ?? '')
  const media = extractMediaFromInbound(message)
  const contentType =
    message.type === 'text'
      ? 'text'
      : media
        ? media.kind
        : 'text'
  const contentText =
    message.type === 'text'
      ? (message.text?.body ?? '')
      : media
        ? (media.caption || media.filename || null)
        : '[Agent sent an unsupported message.]'
  const mediaUrl = media ? `/api/whatsapp/media/${media.mediaId}` : null
  const createdAt = messageCreatedAtIso(message.timestamp)

  // 5. Enforce customer 24-hour window (never send a template to bypass it)
  if (!customerTo || !isWindowOpen((conv.window_expires_at as string | null) ?? null)) {
    await db.from('messages').insert({
      conversation_id: session.conversation_id,
      sender_type: 'agent',
      sender_id: session.agent_user_id,
      relay_session_id: session.id,
      content_type: contentType,
      content_text: contentText,
      media_url: mediaUrl,
      status: 'failed',
      error_message: 'Customer 24-hour window has closed',
      created_at: createdAt,
    })
    try {
      await sendText({
        phoneNumberId,
        accessToken,
        to: agentPhone,
        text: RELAY_MESSAGES.CUSTOMER_WINDOW_CLOSED,
      })
    } catch (err) {
      console.error('[relay] customer window closed notice failed:', err)
    }
    return { handled: true }
  }

  // 6. Forward agent message to customer
  let outboundMessageId: string | null = null
  let sendError: string | null = null
  try {
    if (message.type === 'text' && message.text?.body) {
      const sent = await sendText({
        phoneNumberId,
        accessToken,
        to: customerTo,
        text: message.text.body,
      })
      outboundMessageId = sent.messageId
    } else if (media) {
      const sent = await sendMedia({
        phoneNumberId,
        accessToken,
        to: customerTo,
        kind: media.kind,
        mediaId: media.mediaId,
        ...(media.kind !== 'audio' && media.caption
          ? { caption: media.caption }
          : {}),
        ...(media.kind === 'document' && media.filename
          ? { filename: media.filename }
          : {}),
      })
      outboundMessageId = sent.messageId
    } else {
      const sent = await sendText({
        phoneNumberId,
        accessToken,
        to: customerTo,
        text: '[Agent sent an unsupported message.]',
      })
      outboundMessageId = sent.messageId
    }
  } catch (err) {
    sendError = err instanceof Error ? err.message : 'Meta API send failed'
  }

  await db.from('messages').insert({
    conversation_id: session.conversation_id,
    sender_type: 'agent',
    sender_id: session.agent_user_id,
    relay_session_id: session.id,
    content_type: contentType,
    content_text: contentText,
    media_url: mediaUrl,
    message_id: outboundMessageId,
    status: sendError ? 'failed' : 'sent',
    error_message: sendError,
    created_at: createdAt,
  })

  await db
    .from('conversations')
    .update({
      last_message_text: messagePreview(message),
      last_message_at: createdAt,
      updated_at: new Date().toISOString(),
    })
    .eq('id', session.conversation_id)
    .eq('account_id', accountId)

  if (sendError) {
    try {
      await sendText({
        phoneNumberId,
        accessToken,
        to: agentPhone,
        text: `Couldn't deliver your last message to the customer: ${sendError}`,
      })
    } catch (err) {
      console.error('[relay] agent failure notice failed:', err)
    }
  }

  return { handled: true }
}

/**
 * Intercept inbound customer messages belonging to an open relay session.
 * Runs AFTER the message is saved in `messages` and BEFORE flows/AI routing.
 */
export async function tryHandleCustomerRelayMessage(
  db: SupabaseClient,
  input: {
    accountId: string
    whatsappConfigId: string
    phoneNumberId: string
    accessToken: string
    conversationId: string
    messageRowId: string
    messageCreatedAt: string
    message: RelayInboundMessage
    deps?: RelayMetaDeps
  },
): Promise<{ handled: boolean }> {
  const {
    accountId,
    whatsappConfigId,
    phoneNumberId,
    accessToken,
    conversationId,
    messageRowId,
    messageCreatedAt,
    message,
    deps,
  } = input
  const { sendText, sendMedia } = getDeps(deps)

  const { data: sessionRow } = await db
    .from('agent_relay_sessions')
    .select('*')
    .eq('account_id', accountId)
    .eq('conversation_id', conversationId)
    .in('status', ['queued', 'awaiting_start', 'active'])
    .maybeSingle()

  if (!sessionRow) return { handled: false }

  const session = sessionRow as AgentRelaySession

  // Queued or awaiting_start: hold safely in CRM until session activates
  if (session.status === 'queued' || session.status === 'awaiting_start') {
    return { handled: true }
  }

  // Active: verify agent 24h window is still open
  const { data: windowRow } = await db
    .from('agent_whatsapp_windows')
    .select('window_expires_at')
    .eq('account_id', accountId)
    .eq('whatsapp_config_id', whatsappConfigId)
    .eq('agent_phone', session.agent_phone)
    .maybeSingle()

  const reengageAgent = async () => {
    await db
      .from('agent_whatsapp_windows')
      .upsert(
        {
          account_id: accountId,
          whatsapp_config_id: whatsappConfigId,
          agent_phone: session.agent_phone,
          window_expires_at: new Date(0).toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id,whatsapp_config_id,agent_phone' },
      )
    await db
      .from('agent_relay_sessions')
      .update({
        status: 'awaiting_start',
        updated_at: new Date().toISOString(),
      })
      .eq('id', session.id)

    const compact = buildCompactTemplateSummary({
      customerName: null,
      customerPhone: message.from,
      supportCategory: 'New reply waiting',
      selectedProduct: null,
    })
    await sendRelayReengagementTemplate({
      db,
      session: { ...session, status: 'awaiting_start' },
      creds: { phoneNumberId, accessToken },
      compactSummary: compact,
      deps,
    })
  }

  if (!isWindowOpen((windowRow?.window_expires_at as string | null) ?? null)) {
    await reengageAgent()
    return { handled: true }
  }

  // Forward verbatim (no prefix)
  const media = extractMediaFromInbound(message)
  try {
    if (message.type === 'text' && message.text?.body) {
      await sendText({
        phoneNumberId,
        accessToken,
        to: session.agent_phone,
        text: message.text.body,
      })
    } else if (media) {
      await sendMedia({
        phoneNumberId,
        accessToken,
        to: session.agent_phone,
        kind: media.kind,
        mediaId: media.mediaId,
        ...(media.kind !== 'audio' && media.caption
          ? { caption: media.caption }
          : {}),
        ...(media.kind === 'document' && media.filename
          ? { filename: media.filename }
          : {}),
      })
    } else {
      await sendText({
        phoneNumberId,
        accessToken,
        to: session.agent_phone,
        text: `[Customer sent a ${message.type}. View it in Prima.]`,
      })
    }

    await db
      .from('agent_relay_sessions')
      .update({
        last_relayed_customer_message_at: messageCreatedAt,
        updated_at: new Date().toISOString(),
      })
      .eq('id', session.id)
  } catch (err) {
    if (isMetaWindowClosedError(err)) {
      await reengageAgent()
      return { handled: true }
    }
    const errMsg = err instanceof Error ? err.message : 'Relay forward failed'
    await db
      .from('messages')
      .update({ error_message: errMsg })
      .eq('id', messageRowId)
    console.error('[relay] customer -> agent forward failed:', err)
  }

  return { handled: true }
}

/** Forward a short notice when a customer reacts during an active relay. */
export async function tryForwardCustomerReaction(
  db: SupabaseClient,
  input: {
    accountId: string
    whatsappConfigId: string
    phoneNumberId: string
    accessToken: string
    conversationId: string
    deps?: RelayMetaDeps
  },
): Promise<boolean> {
  const { sendText } = getDeps(input.deps)
  const { data: session } = await db
    .from('agent_relay_sessions')
    .select('agent_phone, status')
    .eq('account_id', input.accountId)
    .eq('conversation_id', input.conversationId)
    .eq('status', 'active')
    .maybeSingle()

  if (!session?.agent_phone) return false

  const { data: windowRow } = await db
    .from('agent_whatsapp_windows')
    .select('window_expires_at')
    .eq('account_id', input.accountId)
    .eq('whatsapp_config_id', input.whatsappConfigId)
    .eq('agent_phone', session.agent_phone)
    .maybeSingle()

  if (!isWindowOpen((windowRow?.window_expires_at as string | null) ?? null)) {
    return false
  }

  try {
    await sendText({
      phoneNumberId: input.phoneNumberId,
      accessToken: input.accessToken,
      to: session.agent_phone as string,
      text: '[Customer sent a reaction. View it in Prima.]',
    })
    return true
  } catch (err) {
    console.error('[relay] reaction notice failed:', err)
    return false
  }
}
