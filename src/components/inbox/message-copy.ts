import type { Message } from '@/types'

export interface MessageCopyDependencies {
  fetchMedia: (url: string) => Promise<Response>
  writeImage: (blob: Blob) => Promise<void>
  writeText: (text: string) => Promise<void>
}

function browserDependencies(): MessageCopyDependencies {
  return {
    fetchMedia: (url) => fetch(url),
    writeText: (text) => navigator.clipboard.writeText(text),
    writeImage: async (blob) => {
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        throw new Error('Image copying is not supported in this browser')
      }
      const type = blob.type || 'image/png'
      await navigator.clipboard.write([new ClipboardItem({ [type]: blob })])
    },
  }
}

/** Copy message text, or the actual image bytes for image messages. */
export async function copyMessageToClipboard(
  message: Pick<Message, 'content_type' | 'content_text' | 'media_url'>,
  dependencies?: MessageCopyDependencies,
): Promise<'text' | 'image'> {
  const deps = dependencies ?? browserDependencies()

  if (message.content_type === 'image' && message.media_url) {
    const response = await deps.fetchMedia(message.media_url)
    if (!response.ok) throw new Error('Failed to load the image')
    await deps.writeImage(await response.blob())
    return 'image'
  }

  if (message.content_text) {
    await deps.writeText(message.content_text)
    return 'text'
  }

  throw new Error('Nothing to copy')
}
