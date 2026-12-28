import { AiError } from '../types'
import { MAX_OUTPUT_TOKENS, normalizeBaseUrl } from '../defaults'
import {
  mergeConsecutive,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
const EXPANDED_REASONING_MAX_TOKENS = 4096

type OpenAiMessageContent =
  | string
  | Array<{ type?: string; text?: string }>
  | null
  | undefined

interface OpenAiResponse {
  choices?: {
    finish_reason?: string | null
    message?: {
      content?: OpenAiMessageContent
      reasoning_content?: string | null
      reasoning?: string | null
    }
  }[]
}

/**
 * Bound hidden reasoning tokens across OpenAI-compatible reasoning models
 * (Gemini 2.5+/3, OpenAI o-series/GPT-5/Codex, Grok, OpenRouter reasoning
 * aliases) so thinking never burns the entire `max_tokens` budget or adds
 * avoidable latency to WhatsApp chats.
 */
function resolveReasoningEffort(
  rootUrl: string,
  model: string,
): 'none' | 'low' | undefined {
  if (rootUrl.includes('generativelanguage.googleapis.com')) {
    if (/^gemini-2\.5-flash/i.test(model)) return 'none'
    if (/^gemini-(?:2\.5-pro|3)/i.test(model)) return 'low'
    return undefined
  }
  if (rootUrl.includes('api.openai.com')) {
    if (/^(?:o[134]|gpt-5|codex)/i.test(model)) return 'low'
    return undefined
  }
  if (rootUrl.includes('api.x.ai')) {
    if (/^grok-(?:3-mini|4)/i.test(model)) return 'low'
    return undefined
  }
  if (rootUrl.includes('openrouter.ai')) {
    if (/gemini-2\.5-flash/i.test(model)) return 'none'
    if (/(?:gemini-2\.5-pro|gemini-3|\/o[134]|gpt-5|codex|deepseek-r1|kimi-k2|thinking|reasoner)/i.test(model)) {
      return 'low'
    }
    return undefined
  }
  return undefined
}

/**
 * OpenAI reasoning / GPT-5 / Codex models require `max_completion_tokens`
 * instead of the legacy `max_tokens` parameter.
 */
function usesMaxCompletionTokens(rootUrl: string, model: string): boolean {
  return rootUrl.includes('api.openai.com') && /^(?:o[134]|gpt-5|codex)/i.test(model)
}

function extractMessageText(content: OpenAiMessageContent): string {
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .filter((part) => (!part.type || part.type === 'text') && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
      .trim()
  }
  return ''
}

async function peekErrorText(res: Response): Promise<string> {
  try {
    if (typeof res.clone === 'function') {
      return await res.clone().text()
    }
    const parsed = await res.json().catch(() => null)
    // Re-attach json() so providerHttpError can still inspect the payload if we don't retry.
    ;(res as { json: () => Promise<unknown> }).json = async () => parsed
    return parsed ? JSON.stringify(parsed) : ''
  } catch {
    return ''
  }
}

/**
 * Call any OpenAI-compatible Chat Completions endpoint with the caller's own key and base URL.
 * Works with OpenAI (GPT/o-series/Codex), Gemini, Grok, Kimi, DeepSeek, OpenRouter, Groq, Ollama, vLLM, etc.
 */
export async function generateOpenAiCompatible(
  args: ProviderArgs,
): Promise<string> {
  const { apiKey, model, systemPrompt, messages, timeoutMs, baseUrl, providerName } = args

  const rootUrl = normalizeBaseUrl(baseUrl) || DEFAULT_OPENAI_BASE_URL
  const endpoint = `${rootUrl}/chat/completions`
  const displayName = providerName || 'AI Provider'

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  }

  // Add OpenRouter specific headers if targeting OpenRouter
  if (rootUrl.includes('openrouter.ai')) {
    headers['HTTP-Referer'] = process.env.NEXT_PUBLIC_SITE_URL || 'https://wacrm.app'
    headers['X-Title'] = 'wacrm WhatsApp CRM'
  }

  const normalizedMessages = [
    { role: 'system', content: systemPrompt },
    ...mergeConsecutive(messages),
  ]

  let useCompletionTokens = usesMaxCompletionTokens(rootUrl, model)
  let reasoningEffort = resolveReasoningEffort(rootUrl, model)

  const buildPayload = (tokenLimit: number): Record<string, unknown> => ({
    model,
    messages: normalizedMessages,
    ...(useCompletionTokens
      ? { max_completion_tokens: tokenLimit }
      : { max_tokens: tokenLimit }),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
  })

  const sendRequest = async (body: Record<string, unknown>): Promise<Response> => {
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw toNetworkError(err)
    }
  }

  let res = await sendRequest(buildPayload(MAX_OUTPUT_TOKENS))

  // Smart HTTP 400 compatibility retry (at most once) — handles proxies,
  // Codex/GPT-5 requiring `max_completion_tokens`, or aliases rejecting
  // `reasoning_effort`, while never retrying auth/API-key errors.
  if (res.status === 400) {
    const errText = await peekErrorText(res)
    if (!/api.?key/i.test(errText)) {
      if (!useCompletionTokens && /max_completion_tokens/i.test(errText)) {
        console.warn(
          `[ai] ${displayName} (${model}) requested max_completion_tokens; retrying`,
        )
        useCompletionTokens = true
        res = await sendRequest(buildPayload(MAX_OUTPUT_TOKENS))
      } else if (reasoningEffort) {
        console.warn(
          `[ai] ${displayName} (${model}) returned 400 with reasoning_effort=${reasoningEffort}; retrying without it`,
        )
        reasoningEffort = undefined
        res = await sendRequest(buildPayload(MAX_OUTPUT_TOKENS))
      }
    }
  }

  if (!res.ok) {
    throw await providerHttpError(displayName, res)
  }

  let data = (await res.json().catch(() => null)) as OpenAiResponse | null
  let choice = data?.choices?.[0]
  let text = extractMessageText(choice?.message?.content)

  // Universal recovery for ANY reasoning model (Kimi, DeepSeek, Codex, Gemini,
  // Qwen, local vLLM/Ollama, etc.) whose hidden thinking exhausted the token limit.
  if (!text && choice?.finish_reason === 'length') {
    console.warn(
      '[ai] empty content at length limit (likely reasoning tokens); retrying with expanded token ceiling:',
      { provider: displayName, model },
    )
    const retryRes = await sendRequest(buildPayload(EXPANDED_REASONING_MAX_TOKENS))
    if (retryRes.ok) {
      data = (await retryRes.json().catch(() => null)) as OpenAiResponse | null
      choice = data?.choices?.[0]
      text = extractMessageText(choice?.message?.content)
    }
  }

  if (!text) {
    console.warn('[ai] empty response:', {
      provider: displayName,
      model,
      finishReason: choice?.finish_reason ?? null,
      hasReasoning: Boolean(choice?.message?.reasoning_content || choice?.message?.reasoning),
    })
    throw new AiError(`${displayName} returned an empty response.`, {
      code: 'empty_response',
    })
  }
  return text
}
