import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (val: string) => {
    if (val === 'encrypted-valid') {
      return JSON.stringify({
        access_token: 'SUPER_SECRET_TOKEN',
        store_url: 'https://bellapierre.com.kw',
      })
    }
    throw new Error('bad ciphertext')
  },
}))

import {
  extractPublicStoreUrl,
  rankCatalogProductsForQuery,
  type AiCatalogProduct,
} from './store-context'

function makeProducts(count: number): AiCatalogProduct[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `p-${i}`,
    name: `Standard Item ${i}`,
    price: 10,
    currency: 'KWD',
    categories: ['General'],
    description: 'Regular everyday product',
  }))
}

describe('rankCatalogProductsForQuery', () => {
  it('surfaces a deeply buried product when query matches its name, translation, or description', () => {
    const products = makeProducts(95)
    products[88] = {
      id: 'p-bb',
      sku: 'BP-BB-50',
      name: 'Derma Renew BB Cream 50ml',
      price: 12.5,
      sale_price: 8,
      currency: 'KWD',
      categories: ['Face', 'Skin Prep'],
      description: 'Hydrating 4-in-1 BB cream for rough and dry skin. Ingredients: Aqua, Titanium Dioxide, Jojoba Oil.',
      translations: {
        ar: {
          name: 'كريم بي بي ديرما رينيو',
          description: 'كريم مرطب للبشرة الجافة مع حماية SPF 20',
          categories: ['الوجه'],
        },
      },
    }

    const byEnglish = rankCatalogProductsForQuery(products, {
      latestQuery: 'dry skin hydrating bb cream',
      maxProducts: 10,
    })
    expect(byEnglish.products[0].id).toBe('p-bb')
    expect(byEnglish.products[0].isMatched).toBe(true)
    expect(byEnglish.categories).toContain('Face')

    const byArabic = rankCatalogProductsForQuery(products, {
      latestQuery: 'كريم بي بي للبشرة الجافة',
      maxProducts: 10,
    })
    expect(byArabic.products[0].id).toBe('p-bb')
    expect(byArabic.products[0].isMatched).toBe(true)
  })

  it('keeps previously discussed product matched during a follow-up question', () => {
    const products = makeProducts(60)
    products[52] = {
      id: 'p-derma',
      name: 'Derma Renew BB Cream 50ml',
      price: 8,
      currency: 'KWD',
      description: 'Contains Aloe Vera and Vitamin E for hydration.',
    }

    const ranked = rankCatalogProductsForQuery(products, {
      latestQuery: 'What are the ingredients?',
      conversationText: 'Customer: I want something for dry skin\nAssistant: Try Derma Renew BB Cream 50ml\nCustomer: What are the ingredients?',
      maxProducts: 10,
    })
    expect(ranked.products[0].id).toBe('p-derma')
    expect(ranked.products[0].isMatched).toBe(true)
  })

  it('marks all products as matched in small catalogs (<= 15 items)', () => {
    const products = makeProducts(8)
    const ranked = rankCatalogProductsForQuery(products, {})
    expect(ranked.products).toHaveLength(8)
    expect(ranked.products.every((p) => p.isMatched)).toBe(true)
  })
})

describe('extractPublicStoreUrl', () => {
  it('returns only the public store URL and never leaks credentials', () => {
    const url = extractPublicStoreUrl('encrypted-valid')
    expect(url).toBe('https://bellapierre.com.kw')
    expect(url).not.toContain('SUPER_SECRET_TOKEN')
  })

  it('returns null on decrypt failure', () => {
    expect(extractPublicStoreUrl('corrupt')).toBeNull()
  })
})
