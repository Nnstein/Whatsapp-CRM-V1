import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Message } from '@/types'
import { MessageActions } from './message-actions'

describe('MessageActions media discoverability', () => {
  it('offers a visible actions trigger and image-specific copy action', () => {
    const message = {
      id: 'message-1',
      conversation_id: 'conversation-1',
      sender_type: 'customer',
      content_type: 'image',
      media_url: '/api/whatsapp/media/media-1',
      status: 'delivered',
      created_at: '2026-12-20T13:23:00.000Z',
    } as Message

    const html = renderToStaticMarkup(
      <MessageActions message={message} onReply={vi.fn()} onReact={vi.fn()}>
        <div>Image</div>
      </MessageActions>,
    )

    expect(html).toContain('aria-label="Message actions"')
    expect(html).toContain('aria-label="Copy image"')
    expect(html).toContain('aria-label="React"')
  })
})
