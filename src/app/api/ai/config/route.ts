import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'
import { validateAiCredentials } from '@/lib/ai/validate'
import { embedTexts } from '@/lib/ai/embeddings'
import {
  AiError,
  DEFAULT_AUTO_ENRICH_RULES,
  normalizeAutoEnrichRules,
  type AiProvider,
} from '@/lib/ai/types'
import { resolveEmbeddingsBaseUrl } from '@/lib/ai/defaults'

const VALID_PROVIDERS: AiProvider[] = [
  'openai',
  'anthropic',
  'google',
  'xai',
  'kimi',
  'deepseek',
  'openrouter',
  'custom',
]

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 })
}

/**
 * GET /api/ai/config
 *
 * Any member may read the config so the inbox/settings can reflect
 * whether AI is set up. The encrypted key is NEVER returned — only a
 * `has_key` flag; the settings form shows a masked placeholder.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()

    let { data, error } = await supabase
      .from('ai_configs')
      .select(
        'provider, model, base_url, embeddings_base_url, system_prompt, is_active, auto_reply_enabled, auto_reply_max_per_conversation, api_key, embeddings_api_key, auto_enrich_contacts_enabled, auto_enrich_max_messages, auto_enrich_rules',
      )
      .eq('account_id', accountId)
      .maybeSingle()

    if (error && (error.code === '42703' || error.message?.includes('auto_enrich_rules'))) {
      const res = await supabase
        .from('ai_configs')
        .select(
          'provider, model, base_url, embeddings_base_url, system_prompt, is_active, auto_reply_enabled, auto_reply_max_per_conversation, api_key, embeddings_api_key, auto_enrich_contacts_enabled, auto_enrich_max_messages',
        )
        .eq('account_id', accountId)
        .maybeSingle()
      data = res.data
        ? ({ ...res.data, auto_enrich_rules: DEFAULT_AUTO_ENRICH_RULES } as unknown as typeof data)
        : null
      error = res.error
    }

    if (error && (error.code === '42703' || error.message?.includes('base_url'))) {
      const res = await supabase
        .from('ai_configs')
        .select(
          'provider, model, system_prompt, is_active, auto_reply_enabled, auto_reply_max_per_conversation, api_key, embeddings_api_key',
        )
        .eq('account_id', accountId)
        .maybeSingle()
      data = res.data
        ? ({
            ...res.data,
            base_url: null,
            embeddings_base_url: null,
            auto_enrich_contacts_enabled: true,
            auto_enrich_max_messages: 5,
            auto_enrich_rules: DEFAULT_AUTO_ENRICH_RULES,
          } as unknown as typeof data)
        : null
      error = res.error
    }

    if (error) {
      console.error('[ai/config GET] fetch error:', error)
      return NextResponse.json(
        { error: 'Failed to load AI configuration' },
        { status: 500 },
      )
    }

    if (!data) return NextResponse.json({ configured: false })
    const { api_key, embeddings_api_key, ...safe } = data
    return NextResponse.json({
      configured: true,
      has_key: !!api_key,
      has_embeddings_key: !!embeddings_api_key,
      ...safe,
      auto_enrich_rules: normalizeAutoEnrichRules(
        (safe as { auto_enrich_rules?: unknown }).auto_enrich_rules,
      ),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * POST /api/ai/config  (admin+)
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(`ai-config:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') return bad('Invalid request body')

    const provider = body.provider as AiProvider
    if (!VALID_PROVIDERS.includes(provider)) {
      return bad(`provider must be one of: ${VALID_PROVIDERS.join(', ')}`)
    }

    const baseUrl =
      typeof body.base_url === 'string' && body.base_url.trim()
        ? body.base_url.trim()
        : null

    if (provider === 'custom' && !baseUrl) {
      return bad('base_url is required when provider is set to custom')
    }

    const embeddingsBaseUrl =
      typeof body.embeddings_base_url === 'string' && body.embeddings_base_url.trim()
        ? body.embeddings_base_url.trim()
        : null

    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (!model) return bad('model is required')

    const systemPrompt =
      typeof body.system_prompt === 'string' && body.system_prompt.trim()
        ? body.system_prompt.trim()
        : null
    const isActive = body.is_active === true
    const autoReplyEnabled = body.auto_reply_enabled === true

    let maxPer = Number(body.auto_reply_max_per_conversation)
    if (!Number.isFinite(maxPer)) maxPer = 3
    maxPer = Math.min(20, Math.max(1, Math.floor(maxPer)))

    const autoEnrichEnabled = body.auto_enrich_contacts_enabled !== false // default true

    let maxEnrich = Number(body.auto_enrich_max_messages)
    if (!Number.isFinite(maxEnrich)) maxEnrich = 5
    maxEnrich = Math.min(20, Math.max(1, Math.floor(maxEnrich)))

    const autoEnrichRules = normalizeAutoEnrichRules(body.auto_enrich_rules)

    const rawKey = typeof body.api_key === 'string' ? body.api_key.trim() : ''

    const rawEmbeddingsKey =
      typeof body.embeddings_api_key === 'string'
        ? body.embeddings_api_key.trim()
        : ''
    const clearEmbeddingsKey = body.embeddings_api_key === null

    // Reuse stored key when the form didn't send a fresh one.
    const { data: existing } = await supabase
      .from('ai_configs')
      .select('id, provider, model, base_url, embeddings_base_url, api_key')
      .eq('account_id', accountId)
      .maybeSingle()

    let apiKeyPlain: string
    if (rawKey) {
      apiKeyPlain = rawKey
    } else if (existing?.api_key) {
      try {
        apiKeyPlain = decrypt(existing.api_key)
      } catch {
        return bad('Stored API key could not be decrypted — re-enter your key.')
      }
    } else {
      return bad('api_key is required')
    }

    const credentialsChanged =
      !existing ||
      rawKey !== '' ||
      provider !== existing.provider ||
      model !== existing.model ||
      baseUrl !== existing.base_url ||
      embeddingsBaseUrl !== existing.embeddings_base_url

    if (credentialsChanged) {
      try {
        await validateAiCredentials({
          provider,
          model,
          apiKey: apiKeyPlain,
          baseUrl,
          embeddingsBaseUrl,
          systemPrompt,
          isActive,
          autoReplyEnabled,
          autoReplyMaxPerConversation: maxPer,
          embeddingsApiKey: null,
          autoEnrichContactsEnabled: autoEnrichEnabled,
          autoEnrichMaxMessages: maxEnrich,
        })
      } catch (err) {
        if (err instanceof AiError) {
          return NextResponse.json(
            { error: err.message, code: err.code },
            { status: 400 },
          )
        }
        console.error('[ai/config POST] validation error:', err)
        return bad('Could not validate the API key with the provider.')
      }
    }

    if (rawEmbeddingsKey) {
      try {
        const resolvedEmbedUrl = resolveEmbeddingsBaseUrl({
          provider,
          baseUrl,
          embeddingsBaseUrl,
        })
        await embedTexts(rawEmbeddingsKey, ['ping'], resolvedEmbedUrl)
      } catch (err) {
        if (err instanceof AiError) {
          return NextResponse.json(
            { error: `Embeddings key: ${err.message}`, code: err.code },
            { status: 400 },
          )
        }
        console.error('[ai/config POST] embeddings validation error:', err)
        return bad('Could not validate the embeddings key.')
      }
    }

    const encryptedKey = rawKey ? encrypt(rawKey) : null
    const shared: Record<string, unknown> = {
      provider,
      model,
      base_url: baseUrl,
      embeddings_base_url: embeddingsBaseUrl,
      system_prompt: systemPrompt,
      is_active: isActive,
      auto_reply_enabled: autoReplyEnabled,
      auto_reply_max_per_conversation: maxPer,
      auto_enrich_contacts_enabled: autoEnrichEnabled,
      auto_enrich_max_messages: maxEnrich,
      auto_enrich_rules: autoEnrichRules,
    }
    if (rawEmbeddingsKey) {
      shared.embeddings_api_key = encrypt(rawEmbeddingsKey)
    } else if (clearEmbeddingsKey) {
      shared.embeddings_api_key = null
    }

    const isMissingRulesColumn = (err: { code?: string; message?: string } | null) =>
      Boolean(err && (err.code === '42703' || err.message?.includes('auto_enrich_rules')))

    let rulesColumnPending = false
    if (existing) {
      let { error: upErr } = await supabase
        .from('ai_configs')
        .update(encryptedKey ? { ...shared, api_key: encryptedKey } : shared)
        .eq('account_id', accountId)
      if (isMissingRulesColumn(upErr)) {
        rulesColumnPending = true
        const { auto_enrich_rules: _omit, ...withoutRules } = shared
        void _omit
        const retry = await supabase
          .from('ai_configs')
          .update(
            encryptedKey ? { ...withoutRules, api_key: encryptedKey } : withoutRules,
          )
          .eq('account_id', accountId)
        upErr = retry.error
      }
      if (upErr) {
        console.error('[ai/config POST] update error:', upErr)
        return NextResponse.json(
          { error: 'Failed to save AI configuration' },
          { status: 500 },
        )
      }
    } else {
      let { error: insErr } = await supabase.from('ai_configs').insert({
        account_id: accountId,
        created_by: userId,
        api_key: encryptedKey,
        ...shared,
      })
      if (isMissingRulesColumn(insErr)) {
        rulesColumnPending = true
        const { auto_enrich_rules: _omit, ...withoutRules } = shared
        void _omit
        const retry = await supabase.from('ai_configs').insert({
          account_id: accountId,
          created_by: userId,
          api_key: encryptedKey,
          ...withoutRules,
        })
        insErr = retry.error
      }
      if (insErr) {
        console.error('[ai/config POST] insert error:', insErr)
        return NextResponse.json(
          { error: 'Failed to save AI configuration' },
          { status: 500 },
        )
      }
    }

    if (rulesColumnPending) {
      return NextResponse.json({
        success: true,
        warning:
          'Saved, but apply migration 056_ai_enrichment_restrictions.sql to persist enrichment restrictions.',
      })
    }
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * DELETE /api/ai/config  (admin+)
 */
export async function DELETE() {
  try {
    const { supabase, accountId } = await requireRole('admin')
    const { error } = await supabase
      .from('ai_configs')
      .delete()
      .eq('account_id', accountId)
    if (error) {
      console.error('[ai/config DELETE] error:', error)
      return NextResponse.json(
        { error: 'Failed to delete AI configuration' },
        { status: 500 },
      )
    }
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
