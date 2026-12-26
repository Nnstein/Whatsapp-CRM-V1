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

  it('renders product thumbnails on native WhatsApp order items when image_url is present', () => {
    const order = parseMetaOrder({
      catalog_id: 'catalog-1',
      product_items: [{
        product_retailer_id: '5209997a-196a-41db-b2b7-5fd746636163',
        quantity: 1,
        item_price: 11.75,
        currency: 'KWD',
      }],
    })!
    order.product_items[0].product_name = 'Liquid Gold'
    order.product_items[0].image_url = 'https://example.com/liquid-gold.jpg'

    const message = {
      id: 'message-2',
      conversation_id: 'conversation-1',
      sender_type: 'customer',
      content_type: 'order',
      content_text: 'WhatsApp cart: 1 item · KWD 11.750',
      order_data: order,
      status: 'delivered',
      created_at: '2026-12-24T02:20:00.000Z',
    } as Message

    const html = renderToStaticMarkup(<MessageBubble message={message} />)
    expect(html).toContain('src="https://example.com/liquid-gold.jpg"')
    expect(html).toContain('Liquid Gold')
    expect(html).toContain('11.750')
  })
})

describe('MessageBubble rich templates', () => {
  it('renders image header, body text, footer, and buttons for a template message', () => {
    const message = {
      id: 'message-tpl-1',
      conversation_id: 'conversation-1',
      sender_type: 'agent',
      content_type: 'template',
      content_text: 'Hi Nadia, welcome to BellaPierre Kuwait!',
      media_url: 'https://example.com/welcome-banner.jpg',
      template_name: 'welcome_promo',
      status: 'sent',
      created_at: '2026-12-23T12:00:00.000Z',
    } as Message

    const html = renderToStaticMarkup(
      <MessageBubble
        message={message}
        templateMeta={{
          name: 'welcome_promo',
          header_type: 'image',
          footer_text: 'Reply STOP to unsubscribe',
          buttons: [
            { type: 'QUICK_REPLY', text: 'Shop now' },
            { type: 'URL', text: 'Visit store', url: 'https://example.com' },
          ],
        }}
      />,
    )

    expect(html).toContain('https://example.com/welcome-banner.jpg')
    expect(html).toContain('Hi Nadia, welcome to BellaPierre Kuwait!')
    expect(html).toContain('Reply STOP to unsubscribe')
    expect(html).toContain('Shop now')
    expect(html).toContain('Visit store')
  })

  it('renders a document link card for document-header templates', () => {
    const message = {
      id: 'message-tpl-2',
      conversation_id: 'conversation-1',
      sender_type: 'agent',
      content_type: 'template',
      content_text: 'Here is our latest catalog.',
      media_url: 'https://example.com/BellaPierre-Catalog.pdf',
      template_name: 'catalog_pdf',
      status: 'sent',
      created_at: '2026-12-23T12:05:00.000Z',
    } as Message

    const html = renderToStaticMarkup(
      <MessageBubble
        message={message}
        templateMeta={{
          name: 'catalog_pdf',
          header_type: 'document',
        }}
      />,
    )

    expect(html).toContain('href="https://example.com/BellaPierre-Catalog.pdf"')
    expect(html).toContain('BellaPierre-Catalog.pdf')
    expect(html).toContain('Here is our latest catalog.')
  })
})

describe('MessageBubble WhatsApp relay', () => {
  it('renders faint via WhatsApp caption on agent-relayed outgoing messages', () => {
    const message = {
      id: 'message-relay-1',
      conversation_id: 'conversation-1',
      sender_type: 'agent',
      sender_id: 'agent-1',
      relay_session_id: 'session-1',
      content_type: 'text',
      content_text: 'Hi! Checking your order now.',
      status: 'sent',
      created_at: '2026-12-26T10:00:00.000Z',
    } as Message

    const html = renderToStaticMarkup(
      <MessageBubble message={message} relayAgentName="Sara" />,
    )
    expect(html).toContain('via WhatsApp · Sara')
  })

  it('renders error message under failed outgoing message when error_message is set', () => {
    const message = {
      id: 'message-relay-fail',
      conversation_id: 'conversation-1',
      sender_type: 'agent',
      relay_session_id: 'session-1',
      content_type: 'text',
      content_text: 'Hello?',
      status: 'failed',
      error_message: 'Customer 24-hour window has closed',
      created_at: '2026-12-26T10:05:00.000Z',
    } as Message

    const html = renderToStaticMarkup(<MessageBubble message={message} />)
    expect(html).toContain('Customer 24-hour window has closed')
  })
})
