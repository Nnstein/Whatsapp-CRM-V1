import { describe, expect, it } from 'vitest'

import { buildSystemPrompt } from './defaults'

describe('buildSystemPrompt currency handling', () => {
  it('overrides legacy SAR fallback with store defaultCurrency when all products are SAR/empty', () => {
    const prompt = buildSystemPrompt({
      userPrompt: 'Bellapierre Kuwait',
      mode: 'auto_reply',
      defaultCurrency: 'KWD',
      catalogProducts: [
        { name: 'Derma Renew BB Cream 50ml', price: 12.5, sale_price: 8, currency: 'SAR' },
        { name: 'HD Make Up Primer', price: 9.5 },
      ],
    })

    expect(prompt).toContain('Derma Renew BB Cream 50ml — KWD 8 (was KWD 12.5)')
    expect(prompt).toContain('HD Make Up Primer — KWD 9.5')
    expect(prompt).toContain('Store currency is KWD.')
    expect(prompt).not.toContain('SAR 12.5')
    expect(prompt).not.toContain('SAR 9.5')
  })

  it('includes explicit store currency guidance even when no catalog products are loaded', () => {
    const prompt = buildSystemPrompt({
      userPrompt: 'Bellapierre Kuwait',
      mode: 'draft',
      defaultCurrency: 'kwd',
    })

    expect(prompt).toContain('Store currency is KWD.')
  })

  it('preserves explicit mixed currencies when products are not all legacy SAR', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      defaultCurrency: 'KWD',
      catalogProducts: [
        { name: 'Item A', price: 10, currency: 'KWD' },
        { name: 'Item B', price: 100, currency: 'SAR' },
      ],
    })

    expect(prompt).toContain('Item A — KWD 10')
    expect(prompt).toContain('Item B — SAR 100')
  })

  it('includes connected store metadata, full descriptions for matched items, stock, SKU, and Arabic names', () => {
    const longIngredients =
      'Hydrating 4-in-1 BB cream ideal for rough and dry skin. ' +
      'Active ingredients include Aqua, Titanium Dioxide, Caprylic/Capric Triglyceride, ' +
      'Jojoba Seed Oil, Aloe Barbadensis Leaf Extract, Tocopheryl Acetate (Vitamin E), ' +
      'and mineral pigments for natural SPF 20 coverage without clogging pores.'

    const prompt = buildSystemPrompt({
      userPrompt: 'Warm, concise tone.',
      mode: 'auto_reply',
      defaultCurrency: 'KWD',
      knowledge: ['Returns accepted within 14 days if unopened.'],
      storeContext: {
        accountName: 'Bellapierre Kuwait',
        stores: [
          {
            id: 'store-1',
            connectorType: 'zid',
            label: 'Bellapierre Kuwait',
            storeUrl: 'https://bellapierre.com.kw',
          },
        ],
        totalCatalogCount: 84,
        categories: ['Face', 'Eyes', 'Lips'],
      },
      catalogProducts: [
        {
          name: 'Derma Renew BB Cream 50ml',
          sku: 'BP-BB-50',
          price: 12.5,
          sale_price: 8,
          currency: 'KWD',
          quantity: '0',
          categories: ['Face'],
          description: longIngredients,
          translations: { ar: { name: 'كريم بي بي ديرما رينيو' } },
          isMatched: true,
        },
      ],
    })

    expect(prompt).toContain('Connected Store Information:')
    expect(prompt).toContain('Bellapierre Kuwait (Zid) — https://bellapierre.com.kw')
    expect(prompt).toContain('Active Catalog Size: 84 products')
    expect(prompt).toContain('Store Categories: Face, Eyes, Lips')
    expect(prompt).toContain('[SKU: BP-BB-50]')
    expect(prompt).toContain('[Out of stock]')
    expect(prompt).toContain('كريم بي بي ديرما رينيو')
    expect(prompt).toContain('Tocopheryl Acetate (Vitamin E)')
    expect(prompt).toContain(
      'use them alongside the Connected Store Information, Product Catalog, and Business Instructions above',
    )
    expect(prompt).toContain('do NOT hand off just because a request is broad or exploratory')
  })
})
