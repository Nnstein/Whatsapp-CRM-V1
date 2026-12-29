import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import { generateReply } from '@/lib/ai/generate'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { latestUserMessage } from '@/lib/ai/query'
import { loadAiStoreContext } from '@/lib/ai/store-context'
import { AiError, type ChatMessage } from '@/lib/ai/types'

// Keep the tested transcript bounded, mirroring the live context window.
const MAX_TURNS = 20

/**
 * GET /api/ai/playground  (agent+)
 *
 * Returns a lightweight summary of the live connected context available to the
 * AI agent (connected stores, active product count, categories, currency, and
 * knowledge-base document count) so Setup and Playground show clearly what the
 * agent can already access.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const [storeContext, kbRes] = await Promise.all([
      loadAiStoreContext(supabase, accountId, { maxProducts: 0 }),
      Promise.resolve(
        supabase
          .from('ai_knowledge_documents')
          .select('id', { count: 'exact', head: true })
          .eq('account_id', accountId),
      ).catch(() => ({ count: 0 })),
    ])

    return NextResponse.json({
      accountName: storeContext.accountName,
      defaultCurrency: storeContext.defaultCurrency,
      stores: storeContext.stores,
      activeProductCount: storeContext.totalCatalogCount,
      categories: storeContext.categories,
      knowledgeDocCount: typeof kbRes?.count === 'number' ? kbRes.count : 0,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * POST /api/ai/playground  (agent+)
 *
 * Test-chat with the account's agent WITHOUT touching WhatsApp. Runs the
 * exact same path the auto-reply bot uses — knowledge-base retrieval +
 * connected store/catalog context + `auto_reply` system prompt + configured
 * provider — so what you see here matches what a real customer gets.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`ai-playground:${userId}`, RATE_LIMITS.aiDraft)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const rawMessages = Array.isArray(body?.messages) ? body.messages : null
    if (!rawMessages) {
      return NextResponse.json({ error: 'messages is required' }, { status: 400 })
    }

    const messages: ChatMessage[] = rawMessages
      .filter(
        (m: unknown): m is ChatMessage =>
          !!m &&
          typeof m === 'object' &&
          ((m as ChatMessage).role === 'user' ||
            (m as ChatMessage).role === 'assistant') &&
          typeof (m as ChatMessage).content === 'string' &&
          (m as ChatMessage).content.trim().length > 0,
      )
      .slice(-MAX_TURNS)

    if (messages.length === 0) {
      return NextResponse.json(
        { error: 'Send a message to test the agent.' },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId, {
      requireActive: false,
    }).catch((err) => {
      console.error('[ai/playground] loadAiConfig error:', err)
      throw new AiError('Stored API key could not be decrypted.', {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error: 'No agent configured yet. Add your provider key in Setup.',
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    const latestQuery = latestUserMessage(messages)
    const conversationText = messages
      .slice(-6)
      .map((m) => m.content)
      .join('\n')

    const [knowledge, storeContext] = await Promise.all([
      retrieveKnowledge(supabase, accountId, config, latestQuery, 5, {
        conversationText,
      }),
      loadAiStoreContext(supabase, accountId, {
        latestQuery,
        conversationText,
      }),
    ])

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      defaultCurrency: storeContext.defaultCurrency,
      storeContext,
      catalogProducts:
        storeContext.products.length > 0 ? storeContext.products : undefined,
    })

    const { text, handoff } = await generateReply({ config, systemPrompt, messages })
    return NextResponse.json({
      reply: text,
      handoff,
      context: {
        storeCount: storeContext.stores.length,
        activeProductCount: storeContext.totalCatalogCount,
        matchedProductCount: storeContext.products.filter((p) => p.isMatched).length,
        knowledgeCount: knowledge.length,
        defaultCurrency: storeContext.defaultCurrency,
      },
    })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
