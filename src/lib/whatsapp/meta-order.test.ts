import { describe, expect, it, vi, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import * as metaApi from './meta-api'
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

  it('matches legacy UUID product id, external_product_id, and sku and attaches image_url', () => {
    const multiOrder = parseMetaOrder({
      catalog_id: 'catalog-1',
      product_items: [
        {
          product_retailer_id: '5209997a-196a-41db-b2b7-5fd746636163',
          quantity: 1,
          item_price: 11.75,
          currency: 'KWD',
        },
        {
          product_retailer_id: 'zid-prod-42',
          quantity: 1,
          item_price: 12.5,
          currency: 'KWD',
        },
        {
          product_retailer_id: 'SKU-BB-01',
          quantity: 2,
          item_price: 5.0,
          currency: 'KWD',
        },
      ],
    })!

    const enriched = enrichMetaOrder(multiOrder, [
      {
        id: '5209997a-196a-41db-b2b7-5fd746636163',
        name: 'Liquid Gold',
        image_url: 'https://example.com/liquid-gold.jpg',
        meta_catalog_id: null,
        meta_retailer_id: null,
      },
      {
        id: 'uuid-derma',
        name: 'Derma Renew BB Cream',
        images: ['https://example.com/derma-bb.jpg'],
        external_product_id: 'zid-prod-42',
        meta_catalog_id: null,
      },
      {
        id: 'uuid-primer',
        name: 'HD Primer',
        sku: 'SKU-BB-01',
        meta_catalog_id: 'catalog-1',
      },
    ])

    expect(enriched.product_items[0]).toMatchObject({
      product_id: '5209997a-196a-41db-b2b7-5fd746636163',
      product_name: 'Liquid Gold',
      image_url: 'https://example.com/liquid-gold.jpg',
    })
    expect(enriched.product_items[1]).toMatchObject({
      product_id: 'uuid-derma',
      product_name: 'Derma Renew BB Cream',
      image_url: 'https://example.com/derma-bb.jpg',
    })
    expect(enriched.product_items[2]).toMatchObject({
      product_id: 'uuid-primer',
      product_name: 'HD Primer',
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

  it('falls back to id/sku/external_product_id lookup when meta_retailer_id lookup misses', async () => {
    const legacyUuid = '5209997a-196a-41db-b2b7-5fd746636163'
    const order = parseMetaOrder({
      catalog_id: 'catalog-1',
      product_items: [
        {
          product_retailer_id: legacyUuid,
          quantity: 1,
          item_price: 11.75,
          currency: 'KWD',
        },
      ],
    })!

    const inCalls: Array<{ col: string; values: unknown[] }> = []
    const from = vi.fn().mockImplementation(() => ({
      select: () => {
        let eqCount = 0
        const chain: {
          eq: () => typeof chain
          in: (col: string, values: unknown[]) => Promise<{ data: unknown[]; error: null }>
        } = {
          eq: () => {
            eqCount++
            return chain
          },
          in: async (col: string, values: unknown[]) => {
            inCalls.push({ col, values })
            if (eqCount === 2) {
              // Exact (account_id, meta_catalog_id) lookup returns empty (legacy row has NULL meta columns).
              return { data: [], error: null }
            }
            if (col === 'id') {
              return {
                data: [
                  {
                    id: legacyUuid,
                    name: 'Liquid Gold',
                    image_url: 'https://example.com/liquid-gold.jpg',
                    meta_catalog_id: null,
                    meta_retailer_id: null,
                  },
                ],
                error: null,
              }
            }
            return { data: [], error: null }
          },
        }
        return chain
      },
    }))
    const rpc = vi.fn().mockResolvedValue({ data: 'cart-1', error: null })
    const db = { from, rpc } as unknown as SupabaseClient

    const enriched = await syncMetaOrderCart(db, {
      accountId: 'account-1',
      contactId: 'contact-1',
      conversationId: 'conversation-1',
      metaMessageId: 'wamid.2',
      order,
    })

    expect(enriched.product_items[0]).toMatchObject({
      product_id: legacyUuid,
      product_name: 'Liquid Gold',
      image_url: 'https://example.com/liquid-gold.jpg',
    })
    expect(inCalls).toContainEqual({ col: 'id', values: [legacyUuid] })
    expect(rpc).toHaveBeenCalledWith(
      'sync_meta_order_cart',
      expect.objectContaining({ p_order: enriched }),
    )
  })

  it('does not pass non-UUID retailer IDs to .in("id", ...)', async () => {
    const order = parseMetaOrder(payload)!
    const inCols: string[] = []
    const from = vi.fn().mockImplementation(() => ({
      select: () => {
        const chain: {
          eq: () => typeof chain
          in: (col: string) => Promise<{ data: unknown[]; error: null }>
        } = {
          eq: () => chain,
          in: async (col: string) => {
            inCols.push(col)
            return { data: [], error: null }
          },
        }
        return chain
      },
    }))
    const rpc = vi.fn().mockResolvedValue({ data: 'cart-1', error: null })
    const db = { from, rpc } as unknown as SupabaseClient

    await syncMetaOrderCart(db, {
      accountId: 'account-1',
      contactId: 'contact-1',
      conversationId: 'conversation-1',
      metaMessageId: 'wamid.3',
      order,
    })

    expect(inCols).not.toContain('id')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('falls back to live Meta catalog lookup when local catalog_products misses', async () => {
    const missingUuid = '732f559c-fd32-4897-83bf-b450afab37e1'
    const order = parseMetaOrder({
      catalog_id: 'catalog-1',
      product_items: [
        {
          product_retailer_id: missingUuid,
          quantity: 1,
          item_price: 11.75,
          currency: 'KWD',
        },
      ],
    })!

    const from = vi.fn().mockImplementation(() => ({
      select: () => {
        const chain: {
          eq: () => typeof chain
          in: () => Promise<{ data: unknown[]; error: null }>
        } = {
          eq: () => chain,
          in: async () => ({ data: [], error: null }),
        }
        return chain
      },
    }))
    const rpc = vi.fn().mockResolvedValue({ data: 'cart-1', error: null })
    const metaSpy = vi
      .spyOn(metaApi, 'fetchMetaCatalogProductsByRetailerIds')
      .mockResolvedValueOnce([
        {
          id: 'meta-item-1',
          retailer_id: missingUuid,
          name: 'Mineral Pressed Powder',
          image_url: 'https://scontent.whatsapp.net/powder.jpg',
        },
      ])

    const db = { from, rpc } as unknown as SupabaseClient
    const enriched = await syncMetaOrderCart(db, {
      accountId: 'account-1',
      contactId: 'contact-1',
      conversationId: 'conversation-1',
      metaMessageId: 'wamid.4',
      order,
      accessToken: 'live-meta-token',
    })

    expect(metaSpy).toHaveBeenCalledWith({
      catalogId: 'catalog-1',
      accessToken: 'live-meta-token',
      retailerIds: [missingUuid],
    })
    expect(enriched.product_items[0]).toMatchObject({
      product_retailer_id: missingUuid,
      product_name: 'Mineral Pressed Powder',
      image_url: 'https://scontent.whatsapp.net/powder.jpg',
    })
    expect(rpc).toHaveBeenCalledWith(
      'sync_meta_order_cart',
      expect.objectContaining({ p_order: enriched }),
    )
  })

  it('preserves raw retailer IDs and warns when Meta catalog fallback fails', async () => {
    const missingUuid = 'a045d75e-e580-4d79-9171-b57b7d8d37cd'
    const order = parseMetaOrder({
      catalog_id: 'catalog-1',
      product_items: [
        {
          product_retailer_id: missingUuid,
          quantity: 1,
          item_price: 7.75,
          currency: 'KWD',
        },
      ],
    })!

    const from = vi.fn().mockImplementation(() => ({
      select: () => {
        const chain: {
          eq: () => typeof chain
          in: () => Promise<{ data: unknown[]; error: null }>
        } = {
          eq: () => chain,
          in: async () => ({ data: [], error: null }),
        }
        return chain
      },
    }))
    const rpc = vi.fn().mockResolvedValue({ data: 'cart-1', error: null })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(metaApi, 'fetchMetaCatalogProductsByRetailerIds').mockRejectedValueOnce(
      new Error('Unsupported get request (code 100 / subcode 33)'),
    )

    const db = { from, rpc } as unknown as SupabaseClient
    const result = await syncMetaOrderCart(db, {
      accountId: 'account-1',
      contactId: 'contact-1',
      conversationId: 'conversation-1',
      metaMessageId: 'wamid.5',
      order,
      accessToken: 'live-meta-token',
    })

    expect(result.product_items[0].product_name).toBe(missingUuid)
    expect(warnSpy).toHaveBeenCalled()
    expect(rpc).toHaveBeenCalledOnce()
  })
})
