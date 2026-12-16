import { describe, expect, it } from 'vitest';
import { planMetaCatalogImport } from './meta-import';
import type { MetaCatalogProduct } from '@/lib/whatsapp/meta-api';

const remote: MetaCatalogProduct = {
  id: 'meta-1',
  retailer_id: 'sku-1',
  name: 'Lipstick',
  description: 'Red matte',
  price: '1,250.00 SAR',
  sale_price: '$19.99',
  currency: 'SAR',
  image_url: 'https://cdn.example.com/cover.jpg',
  additional_image_urls: ['https://cdn.example.com/detail.jpg', 'https://cdn.example.com/cover.jpg'],
  inventory: 7,
  category: 'Makeup',
};

describe('planMetaCatalogImport', () => {
  it('normalizes formatted money, images, inventory, and category for an insert', () => {
    const actions = planMetaCatalogImport([remote], [], 'catalog-1', 'USD');
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      type: 'insert',
      row: {
        sku: 'sku-1',
        price: 1250,
        sale_price: 19.99,
        currency: 'SAR',
        quantity: '7',
        image_url: 'https://cdn.example.com/cover.jpg',
        images: ['https://cdn.example.com/cover.jpg', 'https://cdn.example.com/detail.jpg'],
        categories: ['Makeup'],
        meta_product_id: 'meta-1',
        meta_retailer_id: 'sku-1',
        meta_catalog_id: 'catalog-1',
      },
    });
  });

  it.each([
    ['19.99 USD', 19.99],
    ['$19.99', 19.99],
    ['KD 12.500', 12.5],
    ['1,250.00 SAR', 1250],
  ])('parses major units in %s', (price, expected) => {
    const actions = planMetaCatalogImport(
      [{ ...remote, price, sale_price: null, currency: null }],
      [], 'catalog-1', 'USD',
    );
    expect(actions[0].type).toBe('insert');
    if (actions[0].type === 'insert') expect(actions[0].row.price).toBe(expected);
  });

  it('parses lowercase currency aliases like kd case-insensitively', () => {
    const actions = planMetaCatalogImport(
      [{ ...remote, price: 'kd 12.500', sale_price: null, currency: null }],
      [], 'catalog-1', 'SAR',
    );
    expect(actions[0]).toMatchObject({ type: 'insert', row: { price: 12.5, currency: 'KWD' } });
  });

  it('updates by Meta product ID without changing Prima-only fields', () => {
    const existing = [{
      id: 'local-1', sku: 'old-sku', meta_product_id: 'meta-1',
      meta_retailer_id: 'sku-1', meta_catalog_id: 'catalog-1',
      tags: ['keep'], variants: [{ label: 'Keep' }],
    }];
    const actions = planMetaCatalogImport([remote], existing, 'catalog-1', 'SAR');
    expect(actions[0]).toMatchObject({ type: 'update', id: 'local-1' });
    expect(actions[0]).not.toHaveProperty('row.tags');
    expect(actions[0]).not.toHaveProperty('row.variants');
  });

  it('matches a legacy UUID retailer ID and preserves a non-empty SKU on first and repeat imports', () => {
    const actions = planMetaCatalogImport(
      [{ ...remote, retailer_id: 'local-1' }],
      [{ id: 'local-1', sku: 'merchant-sku' }],
      'catalog-1', 'SAR',
    );
    expect(actions[0]).toMatchObject({
      type: 'update', id: 'local-1',
      row: { sku: 'merchant-sku', meta_retailer_id: 'local-1' },
    });

    const repeat = planMetaCatalogImport(
      [{ ...remote, retailer_id: 'local-1' }],
      [{
        id: 'local-1', sku: 'merchant-sku', meta_product_id: 'meta-1',
        meta_retailer_id: 'local-1', meta_catalog_id: 'catalog-1',
      }],
      'catalog-1', 'SAR',
    );
    expect(repeat[0]).toMatchObject({
      type: 'update', id: 'local-1',
      row: { sku: 'merchant-sku', meta_retailer_id: 'local-1' },
    });
  });

  it('does not let legacy UUID fallback match a row linked to another catalog or product', () => {
    const actions = planMetaCatalogImport(
      [{ ...remote, retailer_id: 'local-1' }],
      [{
        id: 'local-1', sku: 'merchant-sku', meta_catalog_id: 'other-catalog',
        meta_product_id: 'other-product', meta_retailer_id: 'other-sku',
      }],
      'catalog-1', 'SAR',
    );
    expect(actions[0]).toMatchObject({ type: 'insert', row: { meta_catalog_id: 'catalog-1' } });
  });

  it('skips when another remote item already claimed the same Prima product in the batch', () => {
    const actions = planMetaCatalogImport(
      [
        { ...remote, id: 'meta-1', retailer_id: 'local-1' },
        { ...remote, id: 'meta-2', retailer_id: 'merchant-sku' },
      ],
      [{ id: 'local-1', sku: 'merchant-sku' }],
      'catalog-1', 'SAR',
    );
    expect(actions[0]).toMatchObject({ type: 'update', id: 'local-1' });
    expect(actions[1]).toMatchObject({
      type: 'skip',
      reason: 'Another Meta product in this import already matched the same Prima product.',
    });
  });

  it('skips ambiguous SKU matches and conflicting duplicate retailer IDs', () => {
    const existing = [
      { id: 'local-1', sku: 'sku-1' },
      { id: 'local-2', sku: 'sku-1' },
    ];
    const actions = planMetaCatalogImport([
      remote,
      { ...remote, id: 'meta-2', retailer_id: 'sku-1' },
    ], existing, 'catalog-1', 'SAR');
    expect(actions.map((a) => a.type)).toEqual(['skip', 'skip']);
    expect(actions[0]).toMatchObject({ reason: expect.stringMatching(/ambiguous SKU/i) });
    expect(actions[1]).toMatchObject({ reason: expect.stringMatching(/repeated retailer ID/i) });
  });

  it('is idempotent when imported identity already exists', () => {
    const first = planMetaCatalogImport([remote], [], 'catalog-1', 'SAR');
    expect(first[0].type).toBe('insert');
    const second = planMetaCatalogImport([remote], [{
      id: 'local-1', sku: 'sku-1', meta_product_id: 'meta-1',
      meta_retailer_id: 'sku-1', meta_catalog_id: 'catalog-1',
    }], 'catalog-1', 'SAR');
    expect(second[0].type).toBe('update');
  });

  it('skips invalid products and maps missing inventory from availability', () => {
    const actions = planMetaCatalogImport([
      { ...remote, id: '', name: '' },
      { ...remote, id: 'meta-2', retailer_id: 'sku-2', inventory: null, availability: 'out of stock' },
      { ...remote, id: 'meta-3', retailer_id: 'sku-3', inventory: null, availability: 'in stock' },
    ], [], 'catalog-1', 'SAR');
    expect(actions[0].type).toBe('skip');
    expect(actions[1]).toMatchObject({ type: 'insert', row: { quantity: '0' } });
    expect(actions[2]).toMatchObject({ type: 'insert', row: { quantity: 'Infinite' } });
  });

  it('matches stored retailer ID and then unique SKU', () => {
    const byRetailer = planMetaCatalogImport([remote], [{
      id: 'local-retailer', sku: 'old', meta_retailer_id: 'sku-1', meta_catalog_id: 'catalog-1',
    }], 'catalog-1', 'SAR');
    const bySku = planMetaCatalogImport([remote], [{
      id: 'local-sku', sku: 'sku-1',
    }], 'catalog-1', 'SAR');
    expect(byRetailer[0]).toMatchObject({ type: 'update', id: 'local-retailer' });
    expect(bySku[0]).toMatchObject({ type: 'update', id: 'local-sku' });
  });

  it('does not take over a SKU linked to another catalog', () => {
    const actions = planMetaCatalogImport([remote], [{
      id: 'local-other', sku: 'sku-1', meta_catalog_id: 'other-catalog',
      meta_product_id: 'other-product', meta_retailer_id: 'sku-1',
    }], 'catalog-1', 'SAR');
    expect(actions[0]).toMatchObject({ type: 'insert', row: { meta_catalog_id: 'catalog-1' } });
  });

  it('skips a repeated Meta product ID', () => {
    const actions = planMetaCatalogImport([remote, remote], [], 'catalog-1', 'SAR');
    expect(actions.map((action) => action.type)).toEqual(['insert', 'skip']);
    expect(actions[1]).toMatchObject({ reason: 'Repeated Meta product ID.' });
  });

  it.each([-1, Number.NaN, 'not money'])('skips invalid price %s', (price) => {
    const actions = planMetaCatalogImport([{ ...remote, price }], [], 'catalog-1', 'SAR');
    expect(actions[0]).toMatchObject({ type: 'skip', reason: expect.stringMatching(/price/i) });
  });

  it('skips missing retailer IDs and names with specific reasons', () => {
    const actions = planMetaCatalogImport([
      { ...remote, retailer_id: '' },
      { ...remote, name: '' },
    ], [], 'catalog-1', 'SAR');
    expect(actions[0]).toMatchObject({ type: 'skip', reason: 'Missing retailer ID.' });
    expect(actions[1]).toMatchObject({ type: 'skip', reason: 'Missing product name.' });
  });

  it('handles empty images and falls back to account currency', () => {
    const actions = planMetaCatalogImport([{
      ...remote, price: 12.5, sale_price: null, currency: null,
      image_url: null, additional_image_urls: null,
    }], [], 'catalog-1', 'KWD');
    expect(actions[0]).toMatchObject({
      type: 'insert', row: { price: 12.5, currency: 'KWD', image_url: null, images: [] },
    });
  });
});
