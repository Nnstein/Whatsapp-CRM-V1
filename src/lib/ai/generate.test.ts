import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generateReply, parseGeneration } from './generate'
import { buildSystemPrompt, MAX_OUTPUT_TOKENS } from './defaults'
import { AiError, type AiConfig } from './types'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    baseUrl: null,
    embeddingsBaseUrl: null,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    embeddingsApiKey: null,
    autoEnrichContactsEnabled: true,
    autoEnrichMaxMessages: 5,
    ...overrides,
  }
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => vi.unstubAllGlobals())

describe('parseGeneration', () => {
  it('returns text with no handoff', () => {
    expect(parseGeneration('Hello there')).toEqual({
      text: 'Hello there',
      handoff: false,
    })
  })

  it('detects + strips the handoff sentinel', () => {
    expect(parseGeneration('[[HANDOFF]]')).toEqual({ text: '', handoff: true })
    expect(parseGeneration('Let me get a human [[HANDOFF]]')).toEqual({
      text: 'Let me get a human',
      handoff: true,
    })
  })
})

describe('generateReply — OpenAI & OpenAI-compatible providers', () => {
  it('calls the OpenAI chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ choices: [{ message: { content: 'Sure — happy to help!' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({ text: 'Sure — happy to help!', handoff: false })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.openai.com/v1/chat/completions')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
  })

  it('calls Google Gemini OpenAI-compatible endpoint', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ choices: [{ message: { content: 'Gemini reply' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'google', model: 'gemini-2.0-flash' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({ text: 'Gemini reply', handoff: false })
    const [url] = fetchMock.mock.calls[0]
    expect(url).toContain('generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  })

  it('calls OpenRouter endpoint with custom headers', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ choices: [{ message: { content: 'OpenRouter reply' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'openrouter', apiKey: 'sk-or-123' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({ text: 'OpenRouter reply', handoff: false })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('openrouter.ai/api/v1/chat/completions')
    expect(opts.headers['HTTP-Referer']).toBeTruthy()
    expect(opts.headers['X-Title']).toBe('wacrm WhatsApp CRM')
  })

  it('supports custom base URL override', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ choices: [{ message: { content: 'Ollama reply' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({
        provider: 'custom',
        baseUrl: 'http://localhost:11434/v1',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({ text: 'Ollama reply', handoff: false })
    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:11434/v1/chat/completions')
  })

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(401, { error: { message: 'Incorrect API key' } }),
      ),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
  })

  it('maps Google Gemini HTTP 400 array response with invalid key to invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(400, [
          {
            error: {
              code: 400,
              message: 'Please pass a valid API key',
              status: 'INVALID_ARGUMENT',
            },
          },
        ]),
      ),
    )

    await expect(
      generateReply({
        config: config({ provider: 'google' }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({
      code: 'invalid_key',
      message: 'google rejected the API key: Please pass a valid API key',
    })
  })

  it('throws on an empty completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ choices: [{ message: { content: '' } }] })),
    )
    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toBeInstanceOf(AiError)
  })
})

describe('generateReply — Anthropic', () => {
  it('calls the messages endpoint with the version header and parses text blocks', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ content: [{ type: 'text', text: 'Hi there!' }] }))
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'anthropic', apiKey: 'sk-ant-x' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hello' }],
    })

    expect(res).toEqual({ text: 'Hi there!', handoff: false })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.anthropic.com')
    expect(opts.headers['x-api-key']).toBe('sk-ant-x')
    expect(opts.headers['anthropic-version']).toBeTruthy()
  })

  it('detects handoff in the model output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ content: [{ type: 'text', text: '[[HANDOFF]]' }] }),
      ),
    )
    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want to speak to a person' }],
    })
    expect(res.handoff).toBe(true)
    expect(res.text).toBe('')
  })

  it('drops a leading assistant turn so the payload starts on the customer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'Hi' },
      ],
    })

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.messages[0].role).toBe('user')
    expect(body.messages).toHaveLength(1)
  })
})

describe('buildSystemPrompt & token budget', () => {
  it('sets MAX_OUTPUT_TOKENS to 1024 and summarizes long HTML product descriptions', () => {
    expect(MAX_OUTPUT_TOKENS).toBe(1024)
    const longHtml = `<p style="margin:6px 0px">${'Soft silky mineral foundation '.repeat(10)}</p>`
    const prompt = buildSystemPrompt({
      userPrompt: 'Help shoppers pick shades.',
      mode: 'auto_reply',
      catalogProducts: [
        {
          name: 'Mineral Foundation',
          price: 13.5,
          currency: 'KWD',
          description: longHtml,
          variants: [{ label: 'Ivory' }, { label: 'Latte' }],
        },
      ],
    })
    expect(prompt).not.toContain('<p style=')
    expect(prompt).toContain('Mineral Foundation — KWD 13.5 [variants: Ivory, Latte]:')
    expect(prompt).toContain('…')
  })
})

describe('generateReply — Gemini reasoning effort & content parts', () => {
  it('sends reasoning_effort=none for gemini-2.5-flash and low for gemini-2.5-pro', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ choices: [{ message: { content: 'Fast reply' } }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'google', model: 'gemini-2.5-flash' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).reasoning_effort).toBe('none')

    await generateReply({
      config: config({ provider: 'google', model: 'gemini-2.5-pro' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).reasoning_effort).toBe('low')
  })

  it('omits reasoning_effort for gemini-2.0-flash and openai', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ choices: [{ message: { content: 'ok' } }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'google', model: 'gemini-2.0-flash' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty('reasoning_effort')

    await generateReply({
      config: config({ provider: 'openai', model: 'gpt-4o-mini' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty('reasoning_effort')
  })

  it('retries without reasoning_effort when Google rejects it with HTTP 400', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(400, { error: { message: 'Unknown field reasoning_effort' } }))
      .mockResolvedValueOnce(okResponse({ choices: [{ message: { content: 'Recovered reply' } }] }))
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'google', model: 'gemini-2.5-flash' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(res.text).toBe('Recovered reply')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).reasoning_effort).toBe('none')
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty('reasoning_effort')
    warnSpy.mockRestore()
  })

  it('extracts text from array-shaped content parts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({
          choices: [
            {
              message: {
                content: [
                  { type: 'text', text: 'Hello ' },
                  { type: 'text', text: 'from parts!' },
                ],
              },
            },
          ],
        }),
      ),
    )

    const res = await generateReply({
      config: config({ provider: 'google', model: 'gemini-2.5-flash' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(res.text).toBe('Hello from parts!')
  })

  it('sends max_completion_tokens and reasoning_effort=low for OpenAI GPT-5/Codex/o-series models', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ choices: [{ message: { content: 'ok' } }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'openai', model: 'gpt-5.4-mini' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    const gpt5Body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(gpt5Body.max_completion_tokens).toBe(1024)
    expect(gpt5Body).not.toHaveProperty('max_tokens')
    expect(gpt5Body.reasoning_effort).toBe('low')

    await generateReply({
      config: config({ provider: 'openai', model: 'codex-mini-latest' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    const codexBody = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(codexBody.max_completion_tokens).toBe(1024)
    expect(codexBody.reasoning_effort).toBe('low')
  })

  it('retries with max_completion_tokens when a custom gateway requests it', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        errResponse(400, { error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } }),
      )
      .mockResolvedValueOnce(okResponse({ choices: [{ message: { content: 'Gateway ok' } }] }))
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({
        provider: 'custom',
        baseUrl: 'https://proxy.example.com/v1',
        model: 'custom-codex',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(res.text).toBe('Gateway ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).max_completion_tokens).toBe(1024)
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty('max_tokens')
    warnSpy.mockRestore()
  })

  it('retries any reasoning model (e.g. Kimi/DeepSeek) with 4096 tokens on empty content + finish_reason=length', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        okResponse({
          choices: [
            {
              finish_reason: 'length',
              message: { content: '', reasoning_content: 'Thinking through shades...' },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        okResponse({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: 'Try Mineral Foundation in Ivory!' },
            },
          ],
        }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'kimi', model: 'kimi-k2-thinking' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Shade advice?' }],
    })
    expect(res.text).toBe('Try Mineral Foundation in Ivory!')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).max_tokens).toBe(4096)
    warnSpy.mockRestore()
  })
})
