import { describe, it, expect, vi, afterEach } from 'vitest';
import { zidAdapter } from './zid';

describe('zidAdapter — parseOrderWebhook', () => {
  it('parses valid Zid order webhook payload with paid status', () => {
    const payload = {
      event: 'order.status.update',
      order: {
        id: '99481',
        order_status: { code: 'paid' },
        order_total: 250.50,
        currency: 'SAR',
        customer: {
          mobile: '966501234567',
        },
      },
    };

    const headers = new Headers();
    const result = zidAdapter.parseOrderWebhook!(headers, payload);

    expect(result).not.toBeNull();
    expect(result?.externalOrderId).toBe('99481');
    expect(result?.customerPhone).toBe('966501234567');
    expect(result?.status).toBe('paid');
    expect(result?.totalAmount).toBe(250.50);
    expect(result?.currency).toBe('SAR');
  });

  it('parses Zid cancelled status correctly', () => {
    const payload = {
      order: {
        id: '12345',
        order_status: { code: 'cancelled' },
        order_total: 100,
        customer: { phone: '+966555555555' },
      },
    };

    const result = zidAdapter.parseOrderWebhook!(new Headers(), payload);
    expect(result?.status).toBe('cancelled');
  });

  it('returns null for missing order id or phone', () => {
    expect(zidAdapter.parseOrderWebhook!(new Headers(), {})).toBeNull();
    expect(zidAdapter.parseOrderWebhook!(new Headers(), { order: { id: '123' } })).toBeNull();
  });
});

describe('zidAdapter — fetchProducts', () => {
  const credentials = {
    authorization_token: 'auth-jwt-token',
    access_token: 'manager-token',
    store_id: '10042',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls the official /v1/products/ endpoint with required headers and page_size', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ results: [], next: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const products = await zidAdapter.fetchProducts!(credentials);

    expect(products).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.zid.sa/v1/products/?page=1&page_size=50');
    expect(init?.method).toBe('GET');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer auth-jwt-token',
      'X-Manager-Token': 'manager-token',
      'Access-Token': 'manager-token',
      'Store-Id': '10042',
      Role: 'Manager',
      'Accept-Language': 'en',
    });
  });

  it('normalizes nested images, localized names, short_description, and is_draft', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: [
            {
              id: 'prod-1',
              name: { ar: '', en: 'Mineral Foundation' },
              short_description: { ar: '', en: 'Lightweight mineral coverage' },
              price: 120,
              currency: 'SAR',
              is_draft: false,
              images: [
                {
                  id: 'img-1',
                  image: {
                    full_size: 'https://media.zid.store/full.jpg',
                    medium: 'https://media.zid.store/med.jpg',
                  },
                },
              ],
              variants: [{ id: 'v1', name: { ar: '', en: 'Ivory' }, price: 125 }],
              categories: [{ name: { ar: '', en: 'Face' } }],
            },
            {
              id: 'prod-2',
              name: { ar: 'مسودة', en: 'Draft Item' },
              price: '55.5',
              is_draft: true,
              images: [],
            },
          ],
          next: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const products = await zidAdapter.fetchProducts!(credentials);

    expect(products).toHaveLength(2);
    expect(products[0]).toMatchObject({
      externalId: 'prod-1',
      name: 'Mineral Foundation',
      description: 'Lightweight mineral coverage',
      price: 120,
      currency: 'SAR',
      imageUrl: 'https://media.zid.store/full.jpg',
      variants: [{ label: 'Ivory', priceModifier: 5 }],
      tags: ['Face'],
      isActive: true,
    });
    expect(products[1]).toMatchObject({
      externalId: 'prod-2',
      name: 'Draft Item',
      description: null,
      price: 55.5,
      imageUrl: null,
      isActive: false,
      translations: {
        en: { name: 'Draft Item' },
        ar: { name: 'مسودة' },
      },
    });
  });

  it('uses options.defaultCurrency when Zid omits currency and extracts object-shaped currency codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: [
            { id: 'p-1', name: { en: 'BB Cream' }, price: 8 },
            { id: 'p-2', name: { en: 'Primer' }, price: 9, currency: { code: 'kwd' } },
          ],
          next: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const products = await zidAdapter.fetchProducts!(credentials, {
      defaultCurrency: 'KWD',
    });

    expect(products[0].currency).toBe('KWD');
    expect(products[1].currency).toBe('KWD');
  });

  it('respects preferredLanguage=ar, strips HTML descriptions, and extracts rich metadata', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: [
            {
              id: 'prod-3',
              sku: 'BR-01',
              name: { ar: 'فرشاة الأساس', en: 'Foundation Brush' },
              description: {
                ar: '<p style="margin:6px 0px">فرشاة ناعمة<br/>لتغطية مثالية</p>',
                en: '<p style="margin:6px 0px">Soft &amp; dense bristles</p>',
              },
              price: 10,
              sale_price: 8.5,
              currency: 'KWD',
              is_infinite: false,
              quantity: 14,
              is_draft: false,
              images: [
                { image: { full_size: 'https://media.zid.store/1.jpg' } },
                { image: { full_size: 'https://media.zid.store/2.jpg' } },
              ],
              categories: [{ name: { ar: 'الفرش', en: 'Brushes' } }],
              variants: [
                {
                  id: 'v-1',
                  sku: 'BR-01-S',
                  name: { ar: 'صغير', en: 'Small' },
                  price: 10,
                  sale_price: 8,
                  quantity: 5,
                },
              ],
            },
          ],
          next: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const products = await zidAdapter.fetchProducts!(credentials, { preferredLanguage: 'ar' });

    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ 'Accept-Language': 'ar' });
    expect(products).toHaveLength(1);
    expect(products[0]).toMatchObject({
      externalId: 'prod-3',
      sku: 'BR-01',
      name: 'فرشاة الأساس',
      description: 'فرشاة ناعمة\nلتغطية مثالية',
      price: 10,
      salePrice: 8.5,
      currency: 'KWD',
      quantity: '14',
      imageUrl: 'https://media.zid.store/1.jpg',
      images: ['https://media.zid.store/1.jpg', 'https://media.zid.store/2.jpg'],
      categories: ['الفرش'],
      tags: ['الفرش'],
      variants: [
        {
          label: 'صغير',
          sku: 'BR-01-S',
          price: 10,
          sale_price: 8,
          quantity: '5',
          priceModifier: 0,
          translations: { ar: 'صغير', en: 'Small' },
        },
      ],
      translations: {
        ar: {
          name: 'فرشاة الأساس',
          description: 'فرشاة ناعمة\nلتغطية مثالية',
          categories: ['الفرش'],
        },
        en: {
          name: 'Foundation Brush',
          description: 'Soft & dense bristles',
          categories: ['Brushes'],
        },
      },
    });
  });

  it('paginates across multiple pages using page and page_size', async () => {
    const pageOneItems = Array.from({ length: 50 }, (_, idx) => ({
      id: `p-${idx + 1}`,
      name: { en: `Product ${idx + 1}` },
      price: 10,
      is_draft: false,
    }));
    const pageTwoItems = [
      { id: 'p-51', name: { en: 'Product 51' }, price: 20, is_draft: false },
      { id: 'p-52', name: { en: 'Product 52' }, price: 30, is_draft: false },
    ];

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ results: pageOneItems, next: 'https://api.zid.sa/v1/products/?page=2' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ results: pageTwoItems, next: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const products = await zidAdapter.fetchProducts!(credentials);

    expect(products).toHaveLength(52);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.zid.sa/v1/products/?page=1&page_size=50');
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.zid.sa/v1/products/?page=2&page_size=50');
  });

  it('throws on a non-OK page 1 response and logs a snippet', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Not found', { status: 404 }),
    );

    await expect(zidAdapter.fetchProducts!(credentials)).rejects.toThrow(
      'Zid API error (HTTP 404) when fetching products (page 1).',
    );
    expect(errorSpy).toHaveBeenCalled();
  });
});
