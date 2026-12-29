import { AiError, type AiConfig, type ChatMessage, type GenerateResult } from './types'
import { HANDOFF_SENTINEL, aiRequestTimeoutMs, resolveChatBaseUrl } from './defaults'
import { generateOpenAiCompatible } from './providers/openai-compatible'
import { generateAnthropic } from './providers/anthropic'

export interface GenerateArgs {
  config: AiConfig
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
  /** Optional per-call timeout override (ms). */
  timeoutMs?: number
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure.
 */
export async function generateReply(args: GenerateArgs): Promise<GenerateResult> {
  const { config, systemPrompt, messages } = args
  const timeoutMs = args.timeoutMs ?? aiRequestTimeoutMs()
  const baseUrl = resolveChatBaseUrl(config)

  const providerArgs = {
    apiKey: config.apiKey,
    model: config.model,
    systemPrompt,
    messages,
    timeoutMs,
    baseUrl,
    providerName: config.provider,
  }

  let raw: string
  switch (config.provider) {
    case 'anthropic':
      raw = await generateAnthropic(providerArgs)
      break
    case 'openai':
    case 'google':
    case 'xai':
    case 'kimi':
    case 'deepseek':
    case 'openrouter':
    case 'custom':
      raw = await generateOpenAiCompatible(providerArgs)
      break
    default:
      throw new AiError(`Unsupported AI provider: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }

  return parseGeneration(raw)
}

/**
 * Split the raw model output into `{ text, handoff }`. The sentinel can
 * appear alone or trailing a partial reply; either way we treat the
 * turn as a handoff and strip the marker from any remaining text.
 * Also cleans reasoning tags (<think>...</think>) and any leaked prompt prefixes.
 */
export function parseGeneration(raw: string): GenerateResult {
  // Strip reasoning tags from models like DeepSeek R1, Qwen, etc.
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()

  const handoff = cleaned.includes(HANDOFF_SENTINEL)
  let text = cleaned.split(HANDOFF_SENTINEL).join('').trim()

  // Clean prompt leak residue if the model quoted system instructions
  text = text.replace(/^[^\n]*?(?:interactive WhatsApp product card|so our system can attach)[^\n]*\n*/i, '').trim()
  text = text.replace(/^\s*\*\s*So use:[^\n]*\n*/i, '').trim()

  return { text, handoff }
}
