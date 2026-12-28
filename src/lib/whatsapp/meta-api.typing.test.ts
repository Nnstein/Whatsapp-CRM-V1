import { describe, it, expect, vi, afterEach } from 'vitest'
import { sendTypingIndicator } from './meta-api'

describe('sendTypingIndicator', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sends a read receipt with typing_indicator to Meta Graph API', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }))

    const ok = await sendTypingIndicator({
      phoneNumberId: '123456',
      accessToken: 'tok-abc',
      messageId: 'wamid.test-1',
    })

    expect(ok).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toContain('/123456/messages')
    expect(JSON.parse(String(init?.body))).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.test-1',
      typing_indicator: { type: 'text' },
    })
  })

  it('returns false without throwing when Meta fails or rejects', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network timeout'))

    await expect(
      sendTypingIndicator({
        phoneNumberId: '123456',
        accessToken: 'tok-abc',
        messageId: 'wamid.test-2',
      }),
    ).resolves.toBe(false)
  })

  it('short-circuits without calling fetch when required params are missing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    expect(
      await sendTypingIndicator({ phoneNumberId: '', accessToken: 'tok', messageId: 'm1' }),
    ).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
