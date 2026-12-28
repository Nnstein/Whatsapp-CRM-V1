// ============================================================
// Shared types for the AI reply assistant (bring-your-own-key).
//
// One small provider-agnostic surface so the inbox draft route and the
// inbound auto-reply bot both talk to `generateReply` without caring
// which provider is selected.
// ============================================================

export type AiProvider =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'xai'
  | 'kimi'
  | 'deepseek'
  | 'openrouter'
  | 'custom'

export interface AutoEnrichRules {
  extractName: boolean
  extractEmail: boolean
  extractCompany: boolean
  extractIntentTags: boolean
  allowedIntentTags: string[]
  blockSensitiveAttributes: boolean
  customInstructions: string | null
}

export const DEFAULT_AUTO_ENRICH_RULES: AutoEnrichRules = {
  extractName: true,
  extractEmail: true,
  extractCompany: true,
  extractIntentTags: true,
  allowedIntentTags: [],
  blockSensitiveAttributes: true,
  customInstructions: null,
}

export function normalizeAutoEnrichRules(raw: unknown): AutoEnrichRules {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_AUTO_ENRICH_RULES, allowedIntentTags: [] }
  }
  const obj = raw as Record<string, unknown>
  const seen = new Set<string>()
  const allowedIntentTags: string[] = []
  if (Array.isArray(obj.allowedIntentTags)) {
    for (const item of obj.allowedIntentTags) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed) continue
      const key = trimmed.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      allowedIntentTags.push(trimmed)
      if (allowedIntentTags.length >= 50) break
    }
  }
  const customInstructions =
    typeof obj.customInstructions === 'string' && obj.customInstructions.trim()
      ? obj.customInstructions.trim().slice(0, 1000)
      : null

  return {
    extractName: obj.extractName !== false,
    extractEmail: obj.extractEmail !== false,
    extractCompany: obj.extractCompany !== false,
    extractIntentTags: obj.extractIntentTags !== false,
    allowedIntentTags,
    blockSensitiveAttributes: obj.blockSensitiveAttributes !== false,
    customInstructions,
  }
}

/**
 * Account AI setup, decrypted and ready to use. Produced by
 * `loadAiConfig` — `apiKey` is the plaintext BYO provider key
 * (stored AES-256-GCM-encrypted at rest).
 */
export interface AiConfig {
  provider: AiProvider
  model: string
  apiKey: string
  baseUrl?: string | null
  embeddingsBaseUrl?: string | null
  systemPrompt: string | null
  isActive: boolean
  autoReplyEnabled: boolean
  autoReplyMaxPerConversation: number
  /** Optional OpenAI-compatible key for embeddings. When set, the
   *  knowledge base is embedded and semantic retrieval turns on; when
   *  null, retrieval falls back to lexical full-text search. */
  embeddingsApiKey: string | null
  /** Master switch for AI-powered contact detail extraction. Defaults
   *  true — the feature is opt-out so accounts benefit immediately. */
  autoEnrichContactsEnabled: boolean
  /** How many inbound messages per conversation to run enrichment on.
   *  Once this threshold is passed (or the profile is complete) the
   *  engine silently skips. Bounded 1–20, default 5. */
  autoEnrichMaxMessages: number
  /** Optional per-account restrictions for AI contact enrichment. */
  autoEnrichRules?: AutoEnrichRules
}


/** A single conversation turn in the shape both providers accept. */
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

/** Outcome of a generation call. */
export interface GenerateResult {
  /** The reply text, with any handoff sentinel stripped. */
  text: string
  /** True when the model asked to hand off to a human (auto-reply mode). */
  handoff: boolean
}

/**
 * Typed error for every AI failure mode. `status` maps cleanly to an
 * HTTP response in the draft route; `code` lets the UI/tests branch
 * (invalid_key vs rate_limited vs timeout, etc.).
 */
export class AiError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, opts: { code?: string; status?: number } = {}) {
    super(message)
    this.name = 'AiError'
    this.code = opts.code ?? 'ai_error'
    this.status = opts.status ?? 502
  }
}
