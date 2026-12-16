import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listMetaCatalogProducts,
  syncProductToMetaCatalog,
  toMetaMinorUnits,
} from './meta-api';

const product = {
  retailer_id: 'sku-1',
  name: 'Product',
  price: 12.5,
  currency: 'KWD',
};

afterEach(() => vi.unstubAllGlobals());

describe('listMetaCatalogProducts', () => {
  it('uses bearer auth and follows after only while paging.next exists', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: [{ id: 'meta-1', retailer_id: 'sku-1' }],
        paging: { next: 'https://graph.facebook.com/next', cursors: { after: 'cursor-1' } },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: [{ id: 'meta-2', retailer_id: 'sku-2' }],
        paging: { cursors: { after: 'final-cursor-is-ignored' } },
      }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await listMetaCatalogProducts({ catalogId: 'catalog-1', accessToken: 'secret' });

    expect(result.map((p) => p.id)).toEqual(['meta-1', 'meta-2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = new URL(fetchMock.mock.calls[0][0]);
    const secondUrl = new URL(fetchMock.mock.calls[1][0]);
    expect(firstUrl.pathname).toBe('/v21.0/catalog-1/products');
    expect(firstUrl.searchParams.get('limit')).toBe('100');
    expect(firstUrl.searchParams.get('fields')).toContain('additional_image_urls');
    expect(secondUrl.searchParams.get('after')).toBe('cursor-1');
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer secret' });
  });

  it('rejects a repeated cursor before looping', async () => {
    const page = {
      data: [],
      paging: { next: 'next', cursors: { after: 'same-cursor' } },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(page), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listMetaCatalogProducts({ catalogId: 'catalog-1', accessToken: 'secret' }))
      .rejects.toThrow('repeated pagination cursor');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects malformed pages', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ paging: {} }), { status: 200 })));
    await expect(listMetaCatalogProducts({ catalogId: 'catalog-1', accessToken: 'secret' }))
      .rejects.toThrow('malformed product page');
  });

  it('returns an empty catalog without another request', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(listMetaCatalogProducts({ catalogId: 'catalog-1', accessToken: 'secret' }))
      .resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops at the 1,000-page safety cap', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const currentAfter = new URL(String(_url)).searchParams.get('after');
      const nextPage = currentAfter ? Number(currentAfter) + 1 : 2;
      void init;
      return new Response(JSON.stringify({
        data: [],
        paging: { next: 'next', cursors: { after: String(nextPage) } },
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(listMetaCatalogProducts({ catalogId: 'catalog-1', accessToken: 'secret' }))
      .rejects.toThrow('1,000-page safety limit');
    expect(fetchMock).toHaveBeenCalledTimes(1000);
  }, 15_000);
});

describe('syncProductToMetaCatalog', () => {
  it('updates a linked Meta product directly without retailer_id', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await syncProductToMetaCatalog({
      catalogId: 'catalog-1',
      accessToken: 'secret',
      metaProductId: 'meta-1',
      product,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v21.0/meta-1');
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('retailer_id');
    expect(JSON.parse(String(init?.body)).price).toBe(12500);
    expect(result).toEqual({ id: 'meta-1', success: true });
  });

  it('creates/upserts via catalog products endpoint with retailer_id when metaProductId is absent', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ id: 'meta-new' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await syncProductToMetaCatalog({
      catalogId: 'catalog-1',
      accessToken: 'secret',
      product,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v21.0/catalog-1/products');
    expect(JSON.parse(String(init?.body)).retailer_id).toBe('sku-1');
    expect(JSON.parse(String(init?.body)).price).toBe(12500);
    expect(result).toEqual({ id: 'meta-new', success: true });
  });

  it('converts JPY and USD upload prices using their currency exponents', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ id: 'meta-id' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await syncProductToMetaCatalog({
      catalogId: 'catalog-1',
      accessToken: 'secret',
      product: { ...product, price: 1250, currency: 'JPY' },
    });
    await syncProductToMetaCatalog({
      catalogId: 'catalog-1',
      accessToken: 'secret',
      product: { ...product, price: 12.34, currency: 'USD' },
    });

    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).price).toBe(1250);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).price).toBe(1234);
  });

  it('rejects negative or non-finite prices before making a request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(syncProductToMetaCatalog({
      catalogId: 'catalog-1',
      accessToken: 'secret',
      product: { ...product, price: -5 },
    })).rejects.toThrow('non-negative finite number');
    await expect(syncProductToMetaCatalog({
      catalogId: 'catalog-1',
      accessToken: 'secret',
      product: { ...product, price: Number.NaN },
    })).rejects.toThrow('non-negative finite number');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('toMetaMinorUnits', () => {
  it.each([
    [12.34, 'USD', 1234],
    [12.5, 'KWD', 12500],
    [1250, 'JPY', 1250],
    [12.34, 'INVALID', 1234],
  ])('converts %s %s to %s', (amount, currency, expected) => {
    expect(toMetaMinorUnits(amount, currency)).toBe(expected);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid amount %s', (amount) => {
    expect(() => toMetaMinorUnits(amount, 'USD')).toThrow('non-negative finite number');
  });
});
