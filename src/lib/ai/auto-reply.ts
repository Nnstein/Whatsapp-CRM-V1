import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { latestUserMessage } from './query'
import { engineSendText, engineSendProduct } from '@/lib/flows/meta-send'
import { extractProductMentions, type ProductRef } from './product-suggest'
import { startRelayHandoff } from '@/lib/handoff/relay-service'
import { AiError } from './types'

function isRetryableGenerationError(err: unknown): boolean {
  if (err instanceof AiError) {
    return (
      err.code === 'empty_response' ||
      err.code === 'network' ||
      err.code === 'timeout' ||
      (typeof err.status === 'number' && err.status >= 500)
    )
  }
  return false
}

function buildFallbackHandoffMessage(triggeringText: string): string {
  if (/[\u0600-\u06FF]/.test(triggeringText)) {
    return 'عذراً على التأخير! سأقوم بتحويل رسالتك الآن إلى أحد أعضاء فريقنا لمساعدتك بشكل مباشر. 🙏'
  }
  return "Thanks for your patience! I'm connecting you with a team member who will reply shortly. 🙏"
}

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Latest inbound customer text — when provided, knowledge retrieval runs
   *  in parallel with conversation history and catalog loading. */
  inboundText?: string
  /** Set true when the caller already verified zero message/keyword
   *  automations matched this inbound, skipping the redundant query. */
  automationsChecked?: boolean
}

async function loadActiveCatalogProducts(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
): Promise<ProductRef[] | null> {
  try {
    const { data: prods } = await db
      .from('catalog_products')
      .select('id, name, price, currency, description, variants')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .limit(30)
    return prods ?? null
  } catch {
    // Non-fatal catalog context query (and keeps minimal DB mocks happy).
    return null
  }
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
async function handoffOnReplyLimit(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  conversationId: string,
  contactId: string,
  configOwnerUserId: string,
  maxReplies: number,
  triggeringText: string,
): Promise<void> {
  try {
    const relayResult = await startRelayHandoff({
      db,
      accountId,
      conversationId,
      triggeringText,
      note: `AI auto-reply limit reached (${maxReplies} replies)`,
    })
    if (relayResult?.outcome === 'fallback') {
      await engineSendText({
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        text: buildFallbackHandoffMessage(triggeringText),
      }).catch((sendErr) => {
        console.error('[ai auto-reply] reply-limit fallback notice send failed:', sendErr)
      })
    }
  } catch (err) {
    console.error('[ai auto-reply] reply-limit startRelayHandoff failed:', err)
  }
}

export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundText,
    automationsChecked,
  } = args
  const tStart = Date.now()

  try {
    const db = supabaseAdmin()

    // Parallelize eligibility gate reads (skipping the redundant automations
    // query when the webhook already confirmed zero automations matched).
    const [config, autoRespondersRes, convRes] = await Promise.all([
      loadAiConfig(db, accountId),
      automationsChecked
        ? Promise.resolve({ data: [] as { id: string }[], error: null })
        : db
            .from('automations')
            .select('id')
            .eq('account_id', accountId)
            .eq('is_active', true)
            .in('trigger_type', ['new_message_received'])
            .limit(1),
      db
        .from('conversations')
        .select('assigned_agent_id, ai_autoreply_disabled, handling_mode, ai_reply_count, whatsapp_config_id')
        .eq('id', conversationId)
        .maybeSingle(),
    ])

    if (!config || !config.autoReplyEnabled) {
      console.info(`[ai-reply-skip] conv=${conversationId} reason=ai_disabled`)
      return
    }

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed and (when
    // `automationsChecked` is true) messages a keyword/message automation
    // matched. When called directly without `automationsChecked`, only
    // blanket `new_message_received` auto-responders stand down here so
    // non-matching `keyword_match` automations never silence the AI.
    if (autoRespondersRes.data && autoRespondersRes.data.length > 0) {
      console.info(`[ai-reply-skip] conv=${conversationId} reason=active_auto_responder`)
      return
    }

    const { data: conv, error: convErr } = convRes
    if (convErr || !conv) {
      console.info(`[ai-reply-skip] conv=${conversationId} reason=conversation_not_found`)
      return
    }
    if (conv.assigned_agent_id) {
      console.info(`[ai-reply-skip] conv=${conversationId} reason=assigned_to_agent agent=${conv.assigned_agent_id}`)
      return // a human owns this thread
    }
    // handling_mode (migration 046) is the sticky AI/human gate; the legacy
    // ai_autoreply_disabled flag is kept in sync but no longer authoritative.
    const effectiveMode = (conv as { handling_mode?: string }).handling_mode
      ?? ((conv as { ai_autoreply_disabled?: boolean }).ai_autoreply_disabled ? 'human' : 'ai')
    if (effectiveMode !== 'ai') {
      console.info(`[ai-reply-skip] conv=${conversationId} reason=handling_mode_${effectiveMode}`)
      return // handed off / turned off here
    }
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound). Hand off to a human
    // with conversation summary + agent relay so the customer is never left hanging.
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      console.info(
        `[ai-reply-skip] conv=${conversationId} reason=reply_cap_reached count=${conv.ai_reply_count}/${config.autoReplyMaxPerConversation}`,
      )
      const ctxMessages = await buildConversationContext(db, conversationId).catch(() => [])
      await handoffOnReplyLimit(
        db,
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        config.autoReplyMaxPerConversation,
        ctxMessages.length > 0 ? latestUserMessage(ctxMessages) : '',
      )
      return
    }

    // Load conversation context, catalog, and knowledge in parallel when
    // `inboundText` is supplied by the webhook.
    let messages: Awaited<ReturnType<typeof buildConversationContext>>
    let catalogProducts: ProductRef[] | null
    let knowledge: string[]

    if (inboundText && inboundText.trim()) {
      ;[messages, catalogProducts, knowledge] = await Promise.all([
        buildConversationContext(db, conversationId),
        loadActiveCatalogProducts(db, accountId),
        retrieveKnowledge(db, accountId, config, inboundText.trim()),
      ])
      if (messages.length === 0) {
        console.info(`[ai-reply-skip] conv=${conversationId} reason=empty_context`)
        return
      }
    } else {
      ;[messages, catalogProducts] = await Promise.all([
        buildConversationContext(db, conversationId),
        loadActiveCatalogProducts(db, accountId),
      ])
      if (messages.length === 0) {
        console.info(`[ai-reply-skip] conv=${conversationId} reason=empty_context`)
        return
      }
      knowledge = await retrieveKnowledge(
        db,
        accountId,
        config,
        latestUserMessage(messages),
      )
    }

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      catalogProducts: catalogProducts ?? undefined,
    })

    const tPrep = Date.now()
    let generated: Awaited<ReturnType<typeof generateReply>>
    try {
      generated = await generateReply({
        config,
        systemPrompt,
        messages,
      })
    } catch (firstErr) {
      if (isRetryableGenerationError(firstErr)) {
        const errCode = firstErr instanceof AiError ? firstErr.code : 'unknown'
        console.warn(
          `[ai auto-reply] retrying after ${errCode}:`,
          firstErr instanceof Error ? firstErr.message : firstErr,
        )
        try {
          generated = await generateReply({
            config,
            systemPrompt,
            messages,
          })
        } catch (retryErr) {
          console.error('[ai auto-reply] generation failed after retry, handing off to human:', retryErr)
          const triggeringText = latestUserMessage(messages)
          try {
            const relayResult = await startRelayHandoff({
              db,
              accountId,
              conversationId,
              triggeringText,
              note: 'AI assistant could not generate a reply — handed off to human',
            })
            if (relayResult?.outcome === 'fallback') {
              await engineSendText({
                accountId,
                userId: configOwnerUserId,
                conversationId,
                contactId,
                text: buildFallbackHandoffMessage(triggeringText),
              }).catch((sendErr) => {
                console.error('[ai auto-reply] fallback notice send failed:', sendErr)
              })
            }
          } catch (handoffErr) {
            console.error('[ai auto-reply] failure handoff failed:', handoffErr)
          }
          return
        }
      } else {
        console.error('[ai auto-reply] generation failed, handing off to human:', firstErr)
        const triggeringText = latestUserMessage(messages)
        try {
          const relayResult = await startRelayHandoff({
            db,
            accountId,
            conversationId,
            triggeringText,
            note: 'AI assistant could not generate a reply — handed off to human',
          })
          if (relayResult?.outcome === 'fallback') {
            await engineSendText({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              text: buildFallbackHandoffMessage(triggeringText),
            }).catch((sendErr) => {
              console.error('[ai auto-reply] fallback notice send failed:', sendErr)
            })
          }
        } catch (handoffErr) {
          console.error('[ai auto-reply] failure handoff failed:', handoffErr)
        }
        return
      }
    }
    const { text, handoff } = generated
    const tLlm = Date.now()

    if (handoff || !text) {
      console.info(
        `[ai-reply-skip] conv=${conversationId} reason=${handoff ? 'handoff_triggered' : 'empty_llm_output'}`,
      )
      // The model can't (or shouldn't) answer — funnel through the unified
      // WhatsApp agent relay (which falls back to CRM-only human ownership +
      // admin notification when relay is off / no agent resolves).
      try {
        const triggeringText = latestUserMessage(messages)
        const relayResult = await startRelayHandoff({
          db,
          accountId,
          conversationId,
          triggeringText,
          note: 'AI assistant requested human hand-off',
        })
        if (relayResult?.outcome === 'fallback') {
          await engineSendText({
            accountId,
            userId: configOwnerUserId,
            conversationId,
            contactId,
            text: buildFallbackHandoffMessage(triggeringText),
          }).catch((sendErr) => {
            console.error('[ai auto-reply] handoff fallback notice send failed:', sendErr)
          })
        }
      } catch (err) {
        console.error('[ai auto-reply] startRelayHandoff failed:', err)
      }
      return
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) {
      console.info(`[ai-reply-skip] conv=${conversationId} reason=reply_cap_race_lost`)
      // Lost the per-conversation cap race — hand off cleanly instead of going silent.
      await handoffOnReplyLimit(
        db,
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        config.autoReplyMaxPerConversation,
        latestUserMessage(messages),
      )
      return
    }

    // Deliver the text reply FIRST so the customer never waits on optional
    // Meta catalog lookups or product card sends.
    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
    })
    const tSend = Date.now()

    console.info(
      `[ai-reply-timing] conv=${conversationId} provider=${config.provider} model=${config.model} prep=${tPrep - tStart}ms llm=${tLlm - tPrep}ms send=${tSend - tLlm}ms total=${tSend - tStart}ms`,
    )

    // Optionally attach native WhatsApp product cards after the text lands.
    if (catalogProducts && catalogProducts.length > 0) {
      const mentions = extractProductMentions(text, catalogProducts)
      if (mentions.length > 0) {
        let targetConfig: { meta_catalog_id?: string | null } | null = null
        if (conv.whatsapp_config_id) {
          const { data: cfg } = await db
            .from('whatsapp_config')
            .select('meta_catalog_id')
            .eq('id', conv.whatsapp_config_id)
            .maybeSingle()
          targetConfig = cfg
        }
        if (!targetConfig?.meta_catalog_id) {
          const { data: cfg } = await db
            .from('whatsapp_config')
            .select('meta_catalog_id')
            .eq('account_id', accountId)
            .eq('is_default', true)
            .maybeSingle()
          targetConfig = cfg
        }

        if (targetConfig?.meta_catalog_id) {
          try {
            await engineSendProduct({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              productIds: mentions.map((m) => m.id),
              metaCatalogId: targetConfig.meta_catalog_id,
            })
          } catch (productSendErr) {
            console.warn('[ai auto-reply] Failed to send native product card (non-fatal):', productSendErr)
          }
        }
      }
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}
