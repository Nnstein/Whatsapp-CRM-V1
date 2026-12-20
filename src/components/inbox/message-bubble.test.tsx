import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Message } from '@/types'
import { MessageBubble } from './message-bubble'
import { parseMetaOrder } from '@/lib/whatsapp/meta-order'

describe('MessageBubble native WhatsApp orders', () => {
  it('renders cart items and totals instead of an unsupported-message placeholder', () => {
    const order = parseMetaOrder({
      catalog_id: 'catalog-1',
      product_items: [{
        product_retailer_id: 'bellapierre-blush',
        quantity: 1,
        item_price: 7.75,
        currency: 'KWD',
      }],
    })!
    order.product_items[0].product_name = 'Bellapierre Blush'

    const message = {
      id: 'message-1',
      conversation_id: 'conversation-1',
      sender_type: 'customer',
      content_type: 'order',
      content_text: '[Unsupported message type: order]',
      order_data: order,
      status: 'delivered',
      created_at: '2026-12-20T13:23:00.000Z',
    } as Message

    const html = renderToStaticMarkup(<MessageBubble message={message} />)
    expect(html).toContain('WhatsApp cart')
    expect(html).toContain('Bellapierre Blush')
    expect(html).toContain('7.750')
    expect(html).not.toContain('Unsupported message type')
  })
})
