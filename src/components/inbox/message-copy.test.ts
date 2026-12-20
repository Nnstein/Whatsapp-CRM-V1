import { describe, expect, it, vi } from 'vitest'
import { copyMessageToClipboard } from './message-copy'

describe('copyMessageToClipboard', () => {
  it('copies an uncaptioned image blob instead of reporting nothing to copy', async () => {
    const blob = new Blob(['image'], { type: 'image/png' })
    const fetchMedia = vi.fn().mockResolvedValue(new Response(blob, { status: 200 }))
    const writeImage = vi.fn().mockResolvedValue(undefined)
    const writeText = vi.fn().mockResolvedValue(undefined)

    await expect(copyMessageToClipboard({
      content_type: 'image',
      media_url: '/api/whatsapp/media/media-1',
      content_text: undefined,
    }, { fetchMedia, writeImage, writeText })).resolves.toBe('image')

    expect(fetchMedia).toHaveBeenCalledWith('/api/whatsapp/media/media-1')
    expect(writeImage).toHaveBeenCalledWith(expect.any(Blob))
    expect(writeText).not.toHaveBeenCalled()
  })

  it('keeps normal text copying behavior', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    await expect(copyMessageToClipboard({
      content_type: 'text',
      content_text: 'Hello',
    }, {
      fetchMedia: vi.fn(),
      writeImage: vi.fn(),
      writeText,
    })).resolves.toBe('text')
    expect(writeText).toHaveBeenCalledWith('Hello')
  })

  it('rejects messages that have neither copyable text nor an image', async () => {
    await expect(copyMessageToClipboard({
      content_type: 'audio',
      content_text: undefined,
      media_url: '/api/whatsapp/media/audio-1',
    }, {
      fetchMedia: vi.fn(),
      writeImage: vi.fn(),
      writeText: vi.fn(),
    })).rejects.toThrow('Nothing to copy')
  })
})
