import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  enrichMetaOrder,
  formatMetaOrderPreview,
  parseMetaOrder,
  persistMetaOrderCart,
  syncMetaOrderCart,
} from './meta-order'

const payload = {
  catalog_id: 'catalog-1',
  text: 'Please prepare my order',
  product_items: [
    {
      product_retailer_id: 'bellapierre-blush',
      quantity: '1',
      item_price: '7.750',
      currency: 'KWD',
    },
  ],
}

describe('parseMetaOrder', () => {
  it('parses the native WhatsApp cart payload from the customer', () => {
    expect(parseMetaOrder(payload)).toEqual({
      catalog_id: 'catalog-1',
      text: 'Please prepare my order',
      currency: 'KWD',
      total: 7.75,
      product_items: [
        {
          product_retailer_id: 'bellapierre-blush',
          product_id: null,
          product_name: 'bellapierre-blush',
          quantity: 1,
          item_price: 7.75,
          currency: 'KWD',
        },
      ],
    })
  })

  it.each([
    ['missing catalog', { ...payload, catalog_id: '' }],
    ['missing items', { ...payload, product_items: [] }],
    ['invalid quantity', {
      ...payload,
      product_items: [{ ...payload.product_items[0], quantity: 0 }],
    }],
    ['negative price', {
      ...payload,
      product_items: [{ ...payload.product_items[0], item_price: -1 }],
    }],
    ['null quantity', {
      ...payload,
      product_items: [{ ...payload.product_items[0], quantity: null }],
    }],
    ['null price', {
      ...payload,
      product_items: [{ ...payload.product_items[0], item_price: null }],
    }],
    ['mixed currencies', {
      ...payload,
      product_items: [
        payload.product_items[0],
        { ...payload.product_items[0], product_retailer_id: 'second', currency: 'USD' },
      ],
    }],
  ])('rejects %s instead of saving a misleading cart', (_label, value) => {
    expect(parseMetaOrder(value)).toBeNull()
  })
})

describe('enrichMetaOrder', () => {
  it('uses the imported Prima product name and UUID without changing the submitted price', () => {
    const order = parseMetaOrder(payload)!
    const enriched = enrichMetaOrder(order, [
      {
        id: 'product-uuid',
        name: 'Bellapierre Blush',
        sku: 'BB-01',
        meta_catalog_id: 'catalog-1',
        meta_retailer_id: 'bellapierre-blush',
      },
    ])

    expect(enriched.product_items[0]).toMatchObject({
      product_id: 'product-uuid',
      product_name: 'Bellapierre Blush',
      item_price: 7.75,
      quantity: 1,
    })
  })

  it('keeps an unmatched retailer ID visible instead of dropping the item', () => {
    const order = parseMetaOrder(payload)!
    const enriched = enrichMetaOrder(order, [])
    expect(enriched.product_items[0]).toMatchObject({
      product_id: null,
      product_name: 'bellapierre-blush',
    })
  })
})

describe('formatMetaOrderPreview', () => {
  it('formats KWD with three minor digits and the submitted quantity', () => {
    const order = parseMetaOrder(payload)!
    expect(formatMetaOrderPreview(order)).toBe('WhatsApp cart: 1 item · KWD 7.750')
  })
})

describe('persistMetaOrderCart', () => {
  it('passes the complete order to one atomic idempotent cart sync', async () => {
    const order = parseMetaOrder(payload)!
    const rpc = vi.fn().mockResolvedValue({ data: 'cart-1', error: null })
    const db = { rpc } as unknown as SupabaseClient

    await expect(persistMetaOrderCart(db, {
      accountId: 'account-1',
      contactId: 'contact-1',
      conversationId: 'conversation-1',
      metaMessageId: 'wamid.1',
      order,
    })).resolves.toBe('cart-1')

    expect(rpc).toHaveBeenCalledWith('sync_meta_order_cart', {
      p_account_id: 'account-1',
      p_contact_id: 'contact-1',
      p_conversation_id: 'conversation-1',
      p_meta_message_id: 'wamid.1',
      p_meta_catalog_id: 'catalog-1',
      p_order: order,
    })
  })

  it('surfaces a failed cart write so the webhook can log it', async () => {
    const order = parseMetaOrder(payload)!
    const db = {
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'database unavailable' } }),
    } as unknown as SupabaseClient

    await expect(persistMetaOrderCart(db, {
      accountId: 'account-1',
      contactId: 'contact-1',
      conversationId: 'conversation-1',
      metaMessageId: 'wamid.1',
      order,
    })).rejects.toThrow('Failed to sync WhatsApp cart: database unavailable')
  })
})


describe('syncMetaOrderCart', () => {
  it('resolves imported products in the order catalog before persisting the cart', async () => {
    const order = parseMetaOrder(payload)!
    const inMock = vi.fn().mockResolvedValue({
      data: [{
        id: 'product-uuid',
        name: 'Bellapierre Blush',
        sku: 'BB-01',
        meta_catalog_id: 'catalog-1',
        meta_retailer_id: 'bellapierre-blush',
      }],
      error: null,
    })
    const eqCatalog = vi.fn().mockReturnValue({ in: inMock })
    const eqAccount = vi.fn().mockReturnValue({ eq: eqCatalog })
    const select = vi.fn().mockReturnValue({ eq: eqAccount })
    const rpc = vi.fn().mockResolvedValue({ data: 'cart-1', error: null })
    const db = { from: vi.fn().mockReturnValue({ select }), rpc } as unknown as SupabaseClient

    const enriched = await syncMetaOrderCart(db, {
      accountId: 'account-1',
      contactId: 'contact-1',
      conversationId: 'conversation-1',
      metaMessageId: 'wamid.1',
      order,
    })

    expect(enriched.product_items[0]).toMatchObject({
      product_id: 'product-uuid',
      product_name: 'Bellapierre Blush',
    })
    expect(eqAccount).toHaveBeenCalledWith('account_id', 'account-1')
    expect(eqCatalog).toHaveBeenCalledWith('meta_catalog_id', 'catalog-1')
    expect(inMock).toHaveBeenCalledWith('meta_retailer_id', ['bellapierre-blush'])
    expect(rpc).toHaveBeenCalledOnce()
  })
})
