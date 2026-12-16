# Meta Catalog Bidirectional Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add safe manual Meta-to-Prima catalog imports while preserving duplicate-safe Prima-to-Meta uploads and correct native WhatsApp product messages.

**Architecture:** A paginated Meta API reader feeds a pure import planner that normalizes products and decides insert/update/skip actions. Thin Next.js route handlers perform account-scoped writes, while a shared batch resolver maps Prima UUIDs to catalog-specific Meta retailer IDs for uploads and native product messages.

**Tech Stack:** Next.js 16.2.6 Route Handlers, React 19, TypeScript 6, Supabase/PostgreSQL, Meta Graph API, Vitest 4, Tailwind 4, lucide-react, Sonner.

## Global Constraints

- Follow the approved spec at `docs/superpowers/specs/2026-12-16-meta-catalog-bidirectional-sync-design.md`.
- Read `node_modules/next/dist/docs/01-app/01-getting-started/15-route-handlers.md` before changing route handlers; use Web `Request`/`Response` APIs and named HTTP exports.
- Both directions require admin or owner authorization through `requireRole('admin')` and existing admin-action rate limits.
- Scope every configuration and product query to the caller's account. Decrypt Meta tokens only on the server; never return or log tokens.
- Do not add automatic synchronization, deletion, scheduling, variant merging, timestamp conflict resolution, or simultaneous multi-catalog associations.
- Match by Meta product ID, retailer ID/legacy Prima UUID, then unique eligible SKU. Never update an arbitrary ambiguous match.
- Keep Prima's `numeric(12,2)` storage. Convert upload prices using ISO currency exponents (`toMetaMinorUnits`): USD 100, KWD 1,000, JPY 1.
- Use TDD: write each regression test, run it and observe the expected failure, implement the minimum code, then rerun it and observe a pass.
- Do not add component-test or other package dependencies.
- Preserve unrelated workspace changes. Do not read or modify `.env` files.
- Do not run `git commit`, `git push`, `git reset`, or `git rebase` unless the owner explicitly requests that Git operation. The commit commands below are optional checkpoints and must be skipped without that explicit request.
- Never claim a live Meta import or production build passed unless it actually ran successfully.

---

### Task 1: Meta catalog reading, direct updates, and currency exponents

**Files:**
- Modify: `src/lib/whatsapp/meta-api.ts:1292-1350`
- Create: `src/lib/whatsapp/meta-api.catalog.test.ts`

**Interfaces:**
- Consumes: existing `throwMetaError`, `META_API_BASE`, `SyncMetaProductItem`, and `syncProductToMetaCatalog` in `meta-api.ts`.
- Produces:
  - `MetaCatalogProduct` raw Graph API record type.
  - `listMetaCatalogProducts(args: { catalogId: string; accessToken: string }): Promise<MetaCatalogProduct[]>`.
  - `toMetaMinorUnits(amount: number, currency: string): number`.
  - Optional `metaProductId?: string` on `SyncProductToMetaCatalogArgs`; when supplied, update `POST /{metaProductId}` without `retailer_id`.

- [ ] **Step 1: Write failing Meta API regression tests**

Create `src/lib/whatsapp/meta-api.catalog.test.ts`:

```ts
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
      const url = String(_url);
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      const currentAfter = new URL(url).searchParams.get('after');
      const nextPage = currentAfter ? Number(currentAfter) + 1 : 2;
      void init;
      void page;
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
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await syncProductToMetaCatalog({
      catalogId: 'catalog-1',
      accessToken: 'secret',
      metaProductId: 'meta-1',
      product,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v21.0/meta-1');
    expect(JSON.parse(String(init.body))).not.toHaveProperty('retailer_id');
    expect(JSON.parse(String(init.body)).price).toBe(12500);
    expect(result).toEqual({ id: 'meta-1', success: true });
  });

  it('creates/upserts via catalog products endpoint with retailer_id when metaProductId is absent', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'meta-new' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await syncProductToMetaCatalog({
      catalogId: 'catalog-1',
      accessToken: 'secret',
      product,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v21.0/catalog-1/products');
    expect(JSON.parse(String(init.body)).retailer_id).toBe('sku-1');
    expect(JSON.parse(String(init.body)).price).toBe(12500);
    expect(result).toEqual({ id: 'meta-new', success: true });
  });

  it('converts JPY and USD upload prices using their currency exponents', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'meta-id' }), { status: 200 }));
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
});
```

- [ ] **Step 2: Run the tests and verify RED**

Run: `npm test -- src/lib/whatsapp/meta-api.catalog.test.ts`

Expected: FAIL because `listMetaCatalogProducts` and `toMetaMinorUnits` are not exported and `SyncProductToMetaCatalogArgs` does not accept `metaProductId`.

- [ ] **Step 3: Implement the Meta API additions**

Add these exports near the catalog section of `src/lib/whatsapp/meta-api.ts`:

```ts
export interface MetaCatalogProduct {
  id?: string;
  retailer_id?: string;
  name?: string;
  description?: string | null;
  price?: string | number | null;
  sale_price?: string | number | null;
  currency?: string | null;
  image_url?: string | null;
  additional_image_urls?: string[] | null;
  availability?: string | null;
  inventory?: number | null;
  category?: string | null;
}

const META_CATALOG_PRODUCT_FIELDS = [
  'id', 'retailer_id', 'name', 'description', 'price', 'sale_price',
  'currency', 'image_url', 'additional_image_urls', 'availability',
  'inventory', 'category',
].join(',');

export async function listMetaCatalogProducts(args: {
  catalogId: string;
  accessToken: string;
}): Promise<MetaCatalogProduct[]> {
  const products: MetaCatalogProduct[] = [];
  const seenCursors = new Set<string>();
  const params = new URLSearchParams({
    fields: META_CATALOG_PRODUCT_FIELDS,
    limit: '100',
  });
  let after: string | null = null;
  let pages = 0;

  do {
    if (after) params.set('after', after);
    else params.delete('after');

    const response = await fetch(
      `${META_API_BASE}/${encodeURIComponent(args.catalogId)}/products?${params}`,
      { headers: { Authorization: `Bearer ${args.accessToken}` } },
    );
    if (!response.ok) {
      await throwMetaError(response, `Meta Catalog read error: ${response.status}`);
    }

    const page = await response.json() as {
      data?: MetaCatalogProduct[];
      paging?: { next?: string; cursors?: { after?: string } };
    };
    if (!Array.isArray(page.data)) {
      throw new Error('Meta returned a malformed product page: data is not an array.');
    }
    products.push(...page.data);
    pages++;

    const nextUrl = page.paging?.next;
    const cursor = page.paging?.cursors?.after?.trim();
    const nextAfter = nextUrl && cursor ? cursor : null;
    if (!nextAfter) break;
    if (seenCursors.has(nextAfter)) {
      throw new Error(`Meta Catalog read encountered a repeated pagination cursor: ${nextAfter}`);
    }
    if (pages >= 1000) {
      throw new Error('Meta Catalog read exceeded the 1,000-page safety limit.');
    }
    seenCursors.add(nextAfter);
    after = nextAfter;
  } while (after);

  return products;
}

export function toMetaMinorUnits(amount: number, currency: string): number {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('Meta product price must be a non-negative finite number.');
  }
  let exponent = 2;
  try {
    exponent = new Intl.NumberFormat('en', {
      style: 'currency',
      currency: currency.trim().toUpperCase(),
    }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    // Preserve the previous two-decimal behavior for malformed legacy codes.
  }
  return Math.round(amount * 10 ** exponent);
}
```

Replace `SyncProductToMetaCatalogArgs` and `syncProductToMetaCatalog` with:

```ts
export interface SyncProductToMetaCatalogArgs {
  catalogId: string;
  accessToken: string;
  product: SyncMetaProductItem;
  metaProductId?: string;
}

export async function syncProductToMetaCatalog(
  args: SyncProductToMetaCatalogArgs,
): Promise<{ id?: string; success: boolean }> {
  const { catalogId, accessToken, product, metaProductId } = args;
  const currency = product.currency || 'SAR';
  const payload: Record<string, unknown> = {
    name: product.name,
    description: product.description || product.name,
    availability: product.availability || 'in stock',
    condition: product.condition || 'new',
    price: toMetaMinorUnits(product.price, currency),
    currency,
    image_url: product.image_url || 'https://placehold.co/600x600/png?text=Product',
  };
  if (!metaProductId) payload.retailer_id = product.retailer_id;
  if (product.brand) payload.brand = product.brand;
  if (product.category) payload.category = product.category;
  if (product.url) payload.url = product.url;

  const resource = metaProductId
    ? encodeURIComponent(metaProductId)
    : `${encodeURIComponent(catalogId)}/products`;
  const response = await fetch(`${META_API_BASE}/${resource}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta Catalog Sync error: ${response.status}`);
  }
  const data = await response.json().catch(() => ({}));
  return {
    id: data.id ? String(data.id) : metaProductId,
    success: true,
  };
}
```

Do not add a fallback create after a direct-update failure; the route must surface stale-ID and external-feed errors.

- [ ] **Step 4: Run the focused tests and existing Meta tests**

Run: `npm test -- src/lib/whatsapp/meta-api.catalog.test.ts src/lib/whatsapp/meta-api.test.ts`

Expected: PASS for both files. The repeated-cursor test makes exactly two requests and the direct-update body has no `retailer_id`.

- [ ] **Step 5: Optional Git checkpoint**

Skip unless the owner explicitly requested commits. With that request:

```bash
git add src/lib/whatsapp/meta-api.ts src/lib/whatsapp/meta-api.catalog.test.ts
git commit -m "feat: read and update Meta catalog products safely"
```

---

### Task 2: Pure Meta import normalization and matching planner

**Files:**
- Create: `src/lib/catalog/meta-import.ts`
- Create: `src/lib/catalog/meta-import.test.ts`

**Interfaces:**
- Consumes: `MetaCatalogProduct` from `@/lib/whatsapp/meta-api`.
- Produces:
  - `MetaImportExistingProduct` and `MetaImportValues` types.
  - `MetaImportAction = insert | update | skip`.
  - `planMetaCatalogImport(remote, existing, catalogId, defaultCurrency): MetaImportAction[]`.

- [ ] **Step 1: Write failing planner tests**

Create `src/lib/catalog/meta-import.test.ts` with fixtures and these cases:

```ts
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

it('parses lowercase currency aliases like kd case-insensitively', () => {
  const actions = planMetaCatalogImport(
    [{ ...remote, price: 'kd 12.500', sale_price: null, currency: null }],
    [], 'catalog-1', 'SAR',
  );
  expect(actions[0]).toMatchObject({ type: 'insert', row: { price: 12.5, currency: 'KWD' } });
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
```

Include these additional concrete cases in the same test file:

```ts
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
```

- [ ] **Step 2: Run the planner tests and verify RED**

Run: `npm test -- src/lib/catalog/meta-import.test.ts`

Expected: FAIL because `@/lib/catalog/meta-import` does not exist.

- [ ] **Step 3: Implement the pure planner**

Create `src/lib/catalog/meta-import.ts`. Keep all database and network access outside this module. Use these exact public types:

```ts
import type { MetaCatalogProduct } from '@/lib/whatsapp/meta-api';

export interface MetaImportExistingProduct {
  id: string;
  sku?: string | null;
  meta_product_id?: string | null;
  meta_retailer_id?: string | null;
  meta_catalog_id?: string | null;
}

export interface MetaImportValues {
  sku: string;
  name: string;
  description: string | null;
  price: number;
  sale_price: number | null;
  currency: string;
  quantity: string;
  categories: string[];
  image_url: string | null;
  images: string[];
  is_active: true;
  meta_product_id: string;
  meta_retailer_id: string;
  meta_catalog_id: string;
}

export type MetaImportAction =
  | { type: 'insert'; remoteId: string; row: MetaImportValues & { sort_order: number } }
  | { type: 'update'; remoteId: string; id: string; row: MetaImportValues }
  | { type: 'skip'; remoteId: string; reason: string };
```

Implement these private helpers and the exported planner:

```ts
const CURRENCY_ALIASES: Record<string, string> = {
  KD: 'KWD', 'د.ك': 'KWD', '€': 'EUR', '£': 'GBP', '₹': 'INR', 'ر.س': 'SAR',
};

function normalizeCurrency(value?: string | null): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (CURRENCY_ALIASES[text]) return CURRENCY_ALIASES[text];
  const upper = text.toUpperCase();
  return CURRENCY_ALIASES[upper] ?? (/^[A-Z]{3}$/.test(upper) ? upper : null);
}

function findCurrencyAlias(text: string): string | null {
  for (const [alias, code] of Object.entries(CURRENCY_ALIASES)) {
    if (/^[A-Za-z]+$/.test(alias)) {
      if (new RegExp(`\\b${alias}\\b`, 'i').test(text)) return code;
    } else if (text.includes(alias)) {
      return code;
    }
  }
  return null;
}

function parseMoney(value: unknown): { amount: number; currency: string | null } | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? { amount: value, currency: null } : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const amountMatch = text.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  if (!amountMatch) return null;
  const amount = Number(amountMatch[0]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const aliasCurrency = findCurrencyAlias(text);
  const code = text.match(/\b[A-Za-z]{3}\b/)?.[0] ?? null;
  return { amount, currency: aliasCurrency ?? normalizeCurrency(code) };
}

function normalizeProduct(
  raw: MetaCatalogProduct,
  catalogId: string,
  defaultCurrency: string,
  sortOrder: number,
): { values: MetaImportValues & { sort_order: number } } | { reason: string } {
  const id = raw.id?.trim() ?? '';
  const retailerId = raw.retailer_id?.trim() ?? '';
  const name = raw.name?.trim() ?? '';
  if (!id) return { reason: 'Missing Meta product ID.' };
  if (!retailerId) return { reason: 'Missing retailer ID.' };
  if (!name) return { reason: 'Missing product name.' };
  const mainPrice = parseMoney(raw.price);
  if (!mainPrice) return { reason: 'Missing or invalid non-negative price.' };
  const salePrice = parseMoney(raw.sale_price);
  if (raw.sale_price !== null && raw.sale_price !== undefined && raw.sale_price !== '' && !salePrice) {
    return { reason: 'Invalid sale price.' };
  }
  const fallbackCurrency = normalizeCurrency(defaultCurrency) ?? 'SAR';
  const currency = normalizeCurrency(raw.currency)
    ?? mainPrice.currency
    ?? salePrice?.currency
    ?? fallbackCurrency;
  const cover = raw.image_url?.trim() || null;
  const images = [...new Set([cover, ...(raw.additional_image_urls ?? [])]
    .filter((url): url is string => typeof url === 'string' && !!url.trim())
    .map((url) => url.trim()))];
  const quantity = typeof raw.inventory === 'number' && Number.isFinite(raw.inventory) && raw.inventory >= 0
    ? String(Math.trunc(raw.inventory))
    : raw.availability?.trim().toLowerCase() === 'out of stock' ? '0' : 'Infinite';
  return {
    values: {
      sku: retailerId,
      name,
      description: raw.description?.trim() || null,
      price: mainPrice.amount,
      sale_price: salePrice?.amount ?? null,
      currency,
      quantity,
      categories: raw.category?.trim() ? [raw.category.trim()] : [],
      image_url: cover,
      images,
      is_active: true,
      meta_product_id: id,
      meta_retailer_id: retailerId,
      meta_catalog_id: catalogId,
      sort_order: sortOrder,
    },
  };
}

export function planMetaCatalogImport(
  remote: MetaCatalogProduct[],
  existing: MetaImportExistingProduct[],
  catalogId: string,
  defaultCurrency: string,
): MetaImportAction[] {
  const actions: MetaImportAction[] = [];
  const seenProductIds = new Set<string>();
  const seenRetailerIds = new Map<string, string>();
  const claimedLocalIds = new Set<string>();

  for (const [index, raw] of remote.entries()) {
    const normalized = normalizeProduct(raw, catalogId, defaultCurrency, index);
    if ('reason' in normalized) {
      actions.push({ type: 'skip', remoteId: raw.id || `row-${index + 1}`, reason: normalized.reason });
      continue;
    }
    const values = normalized.values;
    const { meta_product_id: productId, meta_retailer_id: retailerId } = values;
    if (seenProductIds.has(productId)) {
      actions.push({ type: 'skip', remoteId: productId, reason: 'Repeated Meta product ID.' });
      continue;
    }
    const previousProductId = seenRetailerIds.get(retailerId);
    if (previousProductId && previousProductId !== productId) {
      actions.push({ type: 'skip', remoteId: productId, reason: 'Repeated retailer ID belongs to a different Meta product.' });
      continue;
    }
    seenProductIds.add(productId);
    seenRetailerIds.set(retailerId, productId);

    const productMatches = existing.filter((p) =>
      p.meta_catalog_id === catalogId && p.meta_product_id === productId);
    if (productMatches.length > 1) {
      actions.push({ type: 'skip', remoteId: productId, reason: 'Multiple Prima products have this Meta product ID.' });
      continue;
    }
    let match = productMatches[0];

    if (!match) {
      const retailerMatches = existing.filter((p) => {
        if (p.meta_catalog_id === catalogId && p.meta_retailer_id === retailerId) {
          return !p.meta_product_id || p.meta_product_id === productId;
        }
        if (p.id === retailerId) {
          if (p.meta_catalog_id && p.meta_catalog_id !== catalogId) return false;
          if (p.meta_product_id && p.meta_product_id !== productId) return false;
          return true;
        }
        return false;
      });
      if (retailerMatches.length > 1) {
        actions.push({ type: 'skip', remoteId: productId, reason: 'Multiple Prima products have this retailer ID.' });
        continue;
      }
      match = retailerMatches[0];
    }

    if (!match) {
      const skuMatches = existing.filter((p) => {
        if (p.sku?.trim() !== retailerId) return false;
        if (p.meta_catalog_id && p.meta_catalog_id !== catalogId) return false;
        if (p.meta_product_id && p.meta_product_id !== productId) return false;
        if (p.meta_retailer_id && p.meta_retailer_id !== retailerId) return false;
        return true;
      });
      if (skuMatches.length > 1) {
        actions.push({ type: 'skip', remoteId: productId, reason: `Ambiguous SKU "${retailerId}" matches multiple Prima products.` });
        continue;
      }
      match = skuMatches[0];
    }

    if (match) {
      if (claimedLocalIds.has(match.id)) {
        actions.push({
          type: 'skip',
          remoteId: productId,
          reason: 'Another Meta product in this import already matched the same Prima product.',
        });
        continue;
      }
      claimedLocalIds.add(match.id);
      const updateValues = { ...values } as Partial<typeof values>;
      delete updateValues.sort_order;
      const row = updateValues as MetaImportValues;
      if (retailerId === match.id && match.sku?.trim()) row.sku = match.sku.trim();
      actions.push({ type: 'update', remoteId: productId, id: match.id, row });
    } else {
      actions.push({ type: 'insert', remoteId: productId, row: values });
    }
  }
  return actions;
}
```

Updates deliberately omit `sort_order`; inserts retain the deterministic remote index. The typed copy above prevents TypeScript and lint unused-variable errors without changing any Prima-only fields.

- [ ] **Step 4: Run the planner tests**

Run: `npm test -- src/lib/catalog/meta-import.test.ts`

Expected: PASS, including exact `insert`, `update`, and `skip` reasons. No network or Supabase calls occur in this file.

- [ ] **Step 5: Optional Git checkpoint**

Skip unless the owner explicitly requested commits. With that request:

```bash
git add src/lib/catalog/meta-import.ts src/lib/catalog/meta-import.test.ts
git commit -m "feat: plan idempotent Meta catalog imports"
```

---

### Task 3: Import migration, route, and account-scoped writes

**Files:**
- Create: `supabase/migrations/047_meta_catalog_import.sql`
- Modify: `src/types/index.ts:307-328`
- Create: `src/app/api/catalog/import/meta/route.ts`
- Create: `src/app/api/catalog/import/meta/route.test.ts`

**Interfaces:**
- Consumes: `listMetaCatalogProducts` from Task 1 and `planMetaCatalogImport` from Task 2.
- Produces: `POST /api/catalog/import/meta`, accepting optional JSON `{ config_id?: string }` and returning `{ success, total, created, updated, skipped, failed, details }`.
- Produces database columns `catalog_products.meta_product_id`, `meta_retailer_id`, and `meta_catalog_id` with partial unique indexes.

- [ ] **Step 1: Write failing route tests**

Create `src/app/api/catalog/import/meta/route.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireRole, listMetaCatalogProducts, decrypt } = vi.hoisted(() => ({
  requireRole: vi.fn(),
  listMetaCatalogProducts: vi.fn(),
  decrypt: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole,
  toErrorResponse: (error: unknown) => Response.json(
    { error: error instanceof Error ? error.message : 'Error' }, { status: 500 },
  ),
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({ listMetaCatalogProducts }));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt }));

let configs: Array<Record<string, unknown>> = [];
let existing: Array<Record<string, unknown>> = [];
let inserted: Array<Record<string, unknown>> = [];
let updated: Array<Record<string, unknown>> = [];
let failInsert = false;

function makeDb() {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ['select', 'eq', 'order']) builder[method] = vi.fn(chain);
      builder.maybeSingle = vi.fn(async () => table === 'accounts'
        ? { data: { default_currency: 'SAR' }, error: null }
        : { data: null, error: null });
      builder.insert = vi.fn((row: Record<string, unknown>) => {
        inserted.push(row);
        return { then: (resolve: (value: unknown) => unknown) => resolve({
          error: failInsert ? { message: 'insert failed' } : null,
        }) };
      });
      builder.update = vi.fn((row: Record<string, unknown>) => {
        updated.push(row);
        return builder;
      });
      builder.then = (resolve: (value: unknown) => unknown) => resolve(
        table === 'whatsapp_config'
          ? { data: configs, error: null }
          : table === 'catalog_products'
            ? { data: existing, error: null }
            : { data: null, error: null },
      );
      return builder;
    },
  };
}

import { POST } from './route';

function request(body: Record<string, unknown> = {}) {
  return new Request('http://localhost/api/catalog/import/meta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/catalog/import/meta', () => {
  beforeEach(() => {
    configs = [{ id: 'cfg-1', access_token: 'encrypted', meta_catalog_id: 'catalog-1', is_default: true }];
    existing = [];
    inserted = [];
    updated = [];
    failInsert = false;
    decrypt.mockReturnValue('plain-token');
    requireRole.mockResolvedValue({ supabase: makeDb(), accountId: 'account-1', userId: 'user-1' });
    listMetaCatalogProducts.mockResolvedValue([{
      id: 'meta-1', retailer_id: 'sku-1', name: 'Lipstick', price: '10.00 SAR',
    }]);
  });

  it('rejects a missing Meta catalog configuration before reading Meta', async () => {
    configs = [];
    const response = await POST(request({ config_id: 'cfg-1' }));
    expect(response.status).toBe(400);
    expect(listMetaCatalogProducts).not.toHaveBeenCalled();
  });

  it('imports a remote product with server-side credentials and account identity', async () => {
    const response = await POST(request({ config_id: 'cfg-1' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true, total: 1, created: 1, updated: 0, skipped: 0, failed: 0,
    });
    expect(listMetaCatalogProducts).toHaveBeenCalledWith({
      catalogId: 'catalog-1', accessToken: 'plain-token',
    });
    expect(inserted[0]).toMatchObject({
      account_id: 'account-1', created_by: 'user-1', sku: 'sku-1',
      meta_product_id: 'meta-1', meta_catalog_id: 'catalog-1',
    });
  });

  it('reports a database failure without changing it to a skip', async () => {
    failInsert = true;
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ created: 0, skipped: 0, failed: 1 });
  });

  it('returns a configuration error when token decryption fails', async () => {
    decrypt.mockImplementation(() => { throw new Error('bad ciphertext'); });
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to decrypt WhatsApp access token.' });
    expect(listMetaCatalogProducts).not.toHaveBeenCalled();
  });

  it('does not call Meta when authorization fails', async () => {
    requireRole.mockRejectedValue(new Error('Forbidden'));
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(listMetaCatalogProducts).not.toHaveBeenCalled();
    expect(requireRole).toHaveBeenCalledWith('admin');
  });
});
```

- [ ] **Step 2: Run the route tests and verify RED**

Run: `npm test -- src/app/api/catalog/import/meta/route.test.ts`

Expected: FAIL because `./route` does not exist.

- [ ] **Step 3: Add the migration and TypeScript fields**

Create `supabase/migrations/047_meta_catalog_import.sql`:

```sql
-- Meta Commerce catalog identity for bidirectional product synchronization.
ALTER TABLE catalog_products
  ADD COLUMN IF NOT EXISTS meta_product_id text,
  ADD COLUMN IF NOT EXISTS meta_retailer_id text,
  ADD COLUMN IF NOT EXISTS meta_catalog_id text;

CREATE UNIQUE INDEX IF NOT EXISTS catalog_products_meta_product_id_idx
  ON catalog_products (account_id, meta_catalog_id, meta_product_id)
  WHERE account_id IS NOT NULL
    AND meta_catalog_id IS NOT NULL
    AND meta_product_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS catalog_products_meta_retailer_id_idx
  ON catalog_products (account_id, meta_catalog_id, meta_retailer_id)
  WHERE account_id IS NOT NULL
    AND meta_catalog_id IS NOT NULL
    AND meta_retailer_id IS NOT NULL;
```

Add these optional fields to both `CatalogProduct` in `src/types/index.ts` and the local `CatalogProduct` interface in `src/components/settings/catalog-manager.tsx`:

```ts
sale_price?: number | null;
meta_product_id?: string | null;
meta_retailer_id?: string | null;
meta_catalog_id?: string | null;
```

Do not reuse or alter `store_connection_id` or `external_product_id`.

- [ ] **Step 4: Implement the route**

Create `src/app/api/catalog/import/meta/route.ts`:

```ts
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { listMetaCatalogProducts } from '@/lib/whatsapp/meta-api';
import { planMetaCatalogImport } from '@/lib/catalog/meta-import';

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const rl = checkRateLimit(userId, RATE_LIMITS.adminAction);
    if (!rl.success) return rateLimitResponse(rl);

    let body: { config_id?: string } = {};
    try { body = await request.json(); } catch { /* optional body */ }

    let configQuery = supabase
      .from('whatsapp_config')
      .select('id, access_token, meta_catalog_id, label, is_default')
      .eq('account_id', accountId);
    if (body.config_id) configQuery = configQuery.eq('id', body.config_id);
    else configQuery = configQuery.order('is_default', { ascending: false });

    const { data: configs, error: configError } = await configQuery;
    if (configError || !configs || configs.length === 0) {
      return NextResponse.json(
        { error: 'No WhatsApp number configuration found for this account.' },
        { status: 400 },
      );
    }
    const targetConfig = configs.find((c) => !!c.meta_catalog_id) || configs[0];
    if (!targetConfig.meta_catalog_id) {
      return NextResponse.json(
        { error: 'Meta Catalog ID is not configured. Add it in Settings → WhatsApp first.' },
        { status: 400 },
      );
    }

    let accessToken: string;
    try {
      accessToken = decrypt(targetConfig.access_token);
    } catch {
      return NextResponse.json(
        { error: 'Failed to decrypt WhatsApp access token.' }, { status: 500 },
      );
    }

    let remoteProducts;
    try {
      remoteProducts = await listMetaCatalogProducts({
        catalogId: targetConfig.meta_catalog_id,
        accessToken,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return NextResponse.json({
        error: `Meta could not read this catalog. Confirm catalog access and catalog_management permission. ${detail}`,
      }, { status: 502 });
    }

    const [{ data: existing, error: productError }, { data: account, error: accountError }] =
      await Promise.all([
        supabase.from('catalog_products')
          .select('id, sku, meta_product_id, meta_retailer_id, meta_catalog_id')
          .eq('account_id', accountId),
        supabase.from('accounts').select('default_currency').eq('id', accountId).maybeSingle(),
      ]);
    if (productError || accountError) {
      return NextResponse.json({ error: 'Failed to prepare the Meta import.' }, { status: 500 });
    }

    const actions = planMetaCatalogImport(
      remoteProducts,
      existing ?? [],
      targetConfig.meta_catalog_id,
      account?.default_currency || 'SAR',
    );
    const now = new Date().toISOString();
    let created = 0;
    let updated = 0;
    let failed = 0;
    const details: Array<{ id: string; reason: string }> = [];

    for (const action of actions) {
      if (action.type === 'skip') {
        details.push({ id: action.remoteId, reason: action.reason });
        continue;
      }
      if (action.type === 'insert') {
        const { error } = await supabase.from('catalog_products').insert({
          account_id: accountId,
          created_by: userId,
          ...action.row,
          variants: [],
          tags: [],
          weight: 0,
          weight_unit: 'kg',
          has_variants: false,
          meta_synced_at: now,
        });
        if (error) {
          failed++;
          details.push({ id: action.remoteId, reason: `Insert failed: ${error.message}` });
        } else created++;
        continue;
      }

      const { error } = await supabase.from('catalog_products')
        .update({ ...action.row, meta_synced_at: now })
        .eq('id', action.id)
        .eq('account_id', accountId);
      if (error) {
        failed++;
        details.push({ id: action.remoteId, reason: `Update failed: ${error.message}` });
      } else updated++;
    }

    const skipped = actions.filter((action) => action.type === 'skip').length;
    return NextResponse.json({
      success: true,
      total: remoteProducts.length,
      created,
      updated,
      skipped,
      failed,
      details: details.slice(0, 10),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
```

- [ ] **Step 5: Run route and planner tests**

Run: `npm test -- src/app/api/catalog/import/meta/route.test.ts src/lib/catalog/meta-import.test.ts`

Expected: PASS. Confirm no test performs a real network request and no route code calls `.delete()` or `.upsert()` on another catalog's identity.

- [ ] **Step 6: Optional Git checkpoint**

Skip unless the owner explicitly requested commits. With that request:

```bash
git add supabase/migrations/047_meta_catalog_import.sql src/types/index.ts src/components/settings/catalog-manager.tsx src/app/api/catalog/import/meta src/lib/catalog/meta-import.ts src/lib/catalog/meta-import.test.ts
git commit -m "feat: import Meta catalog products into Prima"
```

---

### Task 4: Preserve Meta identity during Prima-to-Meta uploads

**Files:**
- Modify: `src/app/api/catalog/sync/meta/route.ts:98-153`
- Create: `src/app/api/catalog/sync/meta/route.test.ts`

**Interfaces:**
- Consumes: extended `syncProductToMetaCatalog({ catalogId, accessToken, metaProductId, product })` from Task 1.
- Produces: uploads that use the stored retailer ID only for the selected catalog, directly update linked Meta products, and persist returned identity before counting a product as synced.

- [ ] **Step 1: Write failing upload route tests**

Create `src/app/api/catalog/sync/meta/route.test.ts` with a mocked Meta helper and a chainable Supabase double. The fixture must contain one imported product and one legacy product:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireRole, syncProductToMetaCatalog } = vi.hoisted(() => ({
  requireRole: vi.fn(),
  syncProductToMetaCatalog: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole,
  toErrorResponse: (error: unknown) => Response.json(
    { error: error instanceof Error ? error.message : 'Error' }, { status: 500 },
  ),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: vi.fn(() => 'plain-token') }));
vi.mock('@/lib/whatsapp/meta-api', () => ({ syncProductToMetaCatalog }));

const products = [
  {
    id: 'local-imported', sku: 'local-sku', name: 'Imported', price: 10, currency: 'SAR',
    quantity: '2', is_active: true, meta_catalog_id: 'catalog-1',
    meta_product_id: 'meta-1', meta_retailer_id: 'meta-sku-1',
  },
  {
    id: 'local-legacy', sku: 'merchant-sku', name: 'Legacy', price: 20, currency: 'SAR',
    quantity: 'Infinite', is_active: true,
  },
];
let updates: Array<Record<string, unknown>> = [];
let updateErrors: Array<{ message: string } | null> = [];

function makeDb() {
  return {
    from(table: string) {
      let operation: 'select' | 'update' = 'select';
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ['select', 'eq', 'order']) builder[method] = vi.fn(chain);
      builder.update = vi.fn((row: Record<string, unknown>) => {
        operation = 'update';
        updates.push(row);
        return builder;
      });
      builder.then = (resolve: (value: unknown) => unknown) => {
        if (table === 'whatsapp_config') return resolve({
          data: [{ id: 'cfg-1', access_token: 'encrypted', meta_catalog_id: 'catalog-1' }], error: null,
        });
        if (table === 'catalog_products' && operation === 'update') {
          return resolve({ error: updateErrors.shift() ?? null });
        }
        if (table === 'catalog_products') return resolve({ data: products, error: null });
        return resolve({ data: null, error: null });
      };
      return builder;
    },
  };
}

import { POST } from './route';

function request() {
  return new Request('http://localhost/api/catalog/sync/meta', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
}

describe('POST /api/catalog/sync/meta identity preservation', () => {
  beforeEach(() => {
    updates = [];
    updateErrors = [];
    requireRole.mockResolvedValue({ supabase: makeDb(), accountId: 'account-1', userId: 'user-1' });
    syncProductToMetaCatalog.mockReset();
    syncProductToMetaCatalog
      .mockResolvedValueOnce({ id: 'meta-1', success: true })
      .mockResolvedValueOnce({ id: 'meta-new', success: true });
  });

  it('updates imported identity and retains UUID fallback for legacy products', async () => {
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ synced: 2, failed: 0, total: 2 });
    expect(syncProductToMetaCatalog.mock.calls[0][0]).toMatchObject({
      metaProductId: 'meta-1',
      product: { retailer_id: 'meta-sku-1' },
    });
    expect(syncProductToMetaCatalog.mock.calls[1][0]).toMatchObject({
      metaProductId: undefined,
      product: { retailer_id: 'local-legacy' },
    });
    expect(updates[0]).toMatchObject({
      meta_product_id: 'meta-1', meta_retailer_id: 'meta-sku-1', meta_catalog_id: 'catalog-1',
    });
    expect(updates[1]).toMatchObject({
      meta_product_id: 'meta-new', meta_retailer_id: 'local-legacy', meta_catalog_id: 'catalog-1',
    });
  });

  it('does not silently create after a linked direct update fails', async () => {
    syncProductToMetaCatalog.mockReset();
    syncProductToMetaCatalog
      .mockRejectedValueOnce(new Error('Catalog is owned by an external data source'))
      .mockResolvedValueOnce({ id: 'meta-new', success: true });
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ synced: 1, failed: 1 });
    expect(syncProductToMetaCatalog).toHaveBeenCalledTimes(2);
    expect(syncProductToMetaCatalog.mock.calls[0][0].metaProductId).toBe('meta-1');
  });

  it('reports an identity-save failure instead of counting that item as synced', async () => {
    updateErrors = [{ message: 'identity save failed' }, null];
    const response = await POST(request());
    const body = await response.json();
    expect(body).toMatchObject({ synced: 1, failed: 1, total: 2 });
    expect(body.errors[0]).toContain('Meta accepted the product but Prima could not save its identity');
  });

  it('does not reuse retailer identity belonging to another catalog', async () => {
    const originalCatalog = products[0].meta_catalog_id;
    products[0].meta_catalog_id = 'other-catalog';
    try {
      await POST(request());
      expect(syncProductToMetaCatalog.mock.calls[0][0]).toMatchObject({
        metaProductId: undefined,
        product: { retailer_id: 'local-imported' },
      });
    } finally {
      products[0].meta_catalog_id = originalCatalog;
    }
  });
});
```

The operation-aware mock above keeps product-list results separate from update results and allows per-item identity-save failures.

- [ ] **Step 2: Run the upload tests and verify RED**

Run: `npm test -- src/app/api/catalog/sync/meta/route.test.ts`

Expected: FAIL because the current route uses `p.id` for every retailer ID, does not pass `metaProductId`, and performs only a batch timestamp update.

- [ ] **Step 3: Replace the upload loop and remove the batch timestamp update**

In `src/app/api/catalog/sync/meta/route.ts`, keep configuration/product loading unchanged. Replace the loop and old `syncedIds` batch update with:

```ts
let synced = 0;
let failed = 0;
const errors: string[] = [];
const now = new Date().toISOString();

for (const p of products) {
  const sameCatalog = p.meta_catalog_id === catalogId;
  const retailerId = sameCatalog && p.meta_retailer_id ? p.meta_retailer_id : p.id;
  const metaProductId = sameCatalog && p.meta_product_id ? p.meta_product_id : undefined;
  const item: SyncMetaProductItem = {
    retailer_id: retailerId,
    name: p.name,
    description: p.description || p.name,
    price: Number(p.price) || 0,
    currency: p.currency || 'SAR',
    image_url: (Array.isArray(p.images) && p.images[0]) || p.image_url || null,
    availability: p.quantity === '0' ? 'out of stock' : 'in stock',
    condition: 'new',
    category: Array.isArray(p.categories) && p.categories.length > 0 ? p.categories[0] : undefined,
  };

  try {
    const result = await syncProductToMetaCatalog({
      catalogId,
      accessToken,
      metaProductId,
      product: item,
    });
    const { error: identityError } = await supabase
      .from('catalog_products')
      .update({
        meta_product_id: result.id ?? metaProductId ?? null,
        meta_retailer_id: retailerId,
        meta_catalog_id: catalogId,
        meta_synced_at: now,
      })
      .eq('id', p.id)
      .eq('account_id', accountId);
    if (identityError) {
      failed++;
      errors.push(`"${p.name}": Meta accepted the product but Prima could not save its identity: ${identityError.message}`);
    } else {
      synced++;
    }
  } catch (error) {
    failed++;
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`"${p.name}": ${message}`);
  }

  if (products.length > 1) await new Promise((resolve) => setTimeout(resolve, 50));
}

return NextResponse.json({
  success: true,
  synced,
  failed,
  total: products.length,
  errors: errors.slice(0, 10),
  synced_at: now,
});
```

Delete the now-unused `syncedIds` declaration and old Step 4 `.update({ meta_synced_at: now }).in('id', syncedIds)` block. Do not add a retry against `/{catalog_id}/products` after a linked update error.

- [ ] **Step 4: Run upload and Meta API tests**

Run: `npm test -- src/app/api/catalog/sync/meta/route.test.ts src/lib/whatsapp/meta-api.catalog.test.ts`

Expected: PASS. Imported products use their real retailer ID and direct Meta ID; legacy products retain their Prima UUID fallback.

- [ ] **Step 5: Optional Git checkpoint**

Skip unless the owner explicitly requested commits. With that request:

```bash
git add src/app/api/catalog/sync/meta/route.ts src/app/api/catalog/sync/meta/route.test.ts src/lib/whatsapp/meta-api.ts src/lib/whatsapp/meta-api.catalog.test.ts
git commit -m "fix: preserve Meta identity during catalog uploads"
```

---

### Task 5: Resolve Meta retailer IDs for native product messages

**Files:**
- Create: `src/lib/catalog/meta-retailer-ids.ts`
- Create: `src/lib/catalog/meta-retailer-ids.test.ts`
- Modify: `src/lib/whatsapp/send-message.ts:384-456`
- Modify: `src/lib/flows/meta-send.ts:501-537`
- Create: `src/lib/whatsapp/meta-product-messaging.integration.test.ts`

**Interfaces:**
- Consumes: imported identity columns from Task 3 and existing `sendSingleProduct`/`sendProductList` helpers.
- Produces: `resolveMetaProductRetailerIds(db, { accountId, catalogId, productIds }): Promise<string[]>`, preserving input order and falling back to input UUIDs.

- [ ] **Step 1: Write failing resolver and caller integration tests**

Create `src/lib/catalog/meta-retailer-ids.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveMetaProductRetailerIds } from './meta-retailer-ids';

function dbWith(rows: Array<Record<string, unknown>>, error: { message: string } | null = null) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in']) builder[method] = vi.fn(() => builder);
  builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: rows, error });
  return { from: vi.fn(() => builder) } as unknown as SupabaseClient;
}

it('uses only target-catalog retailer IDs and preserves order and fallbacks', async () => {
  const local1 = '11111111-1111-4111-8111-111111111111';
  const local2 = '22222222-2222-4222-8222-222222222222';
  const unknown = '33333333-3333-4333-8333-333333333333';
  const db = dbWith([
    { id: local2, meta_catalog_id: 'catalog-1', meta_retailer_id: 'meta-sku-2' },
    { id: local1, meta_catalog_id: 'other-catalog', meta_retailer_id: 'wrong-sku' },
  ]);
  const result = await resolveMetaProductRetailerIds(db, {
    accountId: 'account-1', catalogId: 'catalog-1', productIds: [local1, local2, unknown],
  });
  expect(result).toEqual([local1, 'meta-sku-2', unknown]);
});

it('does not query for empty or non-UUID inputs and preserves them', async () => {
  const db = dbWith([]);
  await expect(resolveMetaProductRetailerIds(db, {
    accountId: 'account-1', catalogId: 'catalog-1', productIds: ['already-a-retailer-id'],
  })).resolves.toEqual(['already-a-retailer-id']);
  expect(db.from).not.toHaveBeenCalled();
});

it('fails instead of sending known-wrong identifiers after a database error', async () => {
  await expect(resolveMetaProductRetailerIds(dbWith([], { message: 'database unavailable' }), {
    accountId: 'account-1', catalogId: 'catalog-1',
    productIds: ['11111111-1111-4111-8111-111111111111'],
  })).rejects.toThrow('Failed to resolve Meta product retailer IDs: database unavailable');
});
```

Create `src/lib/whatsapp/meta-product-messaging.integration.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const { sendSingleProduct, sendProductList, resolveMetaProductRetailerIds, supabaseAdmin } = vi.hoisted(() => ({
  sendSingleProduct: vi.fn(async () => ({ messageId: 'wamid-product' })),
  sendProductList: vi.fn(async () => ({ messageId: 'wamid-list' })),
  resolveMetaProductRetailerIds: vi.fn(async () => ['meta-sku-1']),
  supabaseAdmin: vi.fn(),
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendSingleProduct,
  sendProductList,
  sendTextMessage: vi.fn(),
  sendTemplateMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
}));
vi.mock('@/lib/catalog/meta-retailer-ids', () => ({ resolveMetaProductRetailerIds }));
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plain-token'), encrypt: vi.fn(() => 'encrypted'), isLegacyFormat: vi.fn(() => false),
}));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin }));

function makeDb() {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ['select', 'eq', 'in', 'limit', 'update', 'insert']) builder[method] = vi.fn(chain);
      builder.single = vi.fn(async () => {
        if (table === 'conversations') return { data: {
          id: 'conv-1', account_id: 'account-1', contact_id: 'contact-1', whatsapp_config_id: 'cfg-1',
          contact: { id: 'contact-1', phone: '+15551234567' },
        }, error: null };
        if (table === 'messages') return { data: { id: 'message-1' }, error: null };
        return { data: null, error: null };
      });
      builder.maybeSingle = vi.fn(async () => {
        if (table === 'contacts') return { data: { id: 'contact-1', phone: '+15551234567' }, error: null };
        if (table === 'conversations') return { data: { whatsapp_config_id: 'cfg-1' }, error: null };
        if (table === 'whatsapp_config') return { data: {
          id: 'cfg-1', account_id: 'account-1', phone_number_id: 'phone-1',
          access_token: 'encrypted', meta_catalog_id: 'catalog-1',
        }, error: null };
        return { data: null, error: null };
      });
      builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: null, error: null });
      return builder;
    },
  };
}

import { sendMessageToConversation } from './send-message';
import { engineSendProduct } from '@/lib/flows/meta-send';

describe('native Meta product messaging identity', () => {
  beforeEach(() => {
    const db = makeDb();
    supabaseAdmin.mockReturnValue(db);
    resolveMetaProductRetailerIds.mockClear();
    sendSingleProduct.mockClear();
    sendProductList.mockClear();
  });

  it('dashboard product sends use the resolved retailer ID', async () => {
    await sendMessageToConversation(makeDb() as unknown as SupabaseClient, 'account-1', {
      conversationId: 'conv-1', messageType: 'product', productIds: ['local-1'],
    });
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'account-1', catalogId: 'catalog-1', productIds: ['local-1'],
    });
    expect(sendSingleProduct.mock.calls[0][0]).toMatchObject({
      catalogId: 'catalog-1', productRetailerId: 'meta-sku-1',
    });
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledTimes(1);
  });

  it('bot product sends use the same resolver before calling Meta', async () => {
    await engineSendProduct({
      accountId: 'account-1', conversationId: 'conv-1', contactId: 'contact-1',
      productIds: ['local-1'], metaCatalogId: 'catalog-1',
    });
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'account-1', catalogId: 'catalog-1', productIds: ['local-1'],
    });
    expect(sendSingleProduct.mock.calls[0][0]).toMatchObject({
      catalogId: 'catalog-1', productRetailerId: 'meta-sku-1',
    });
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledTimes(1);
  });

  it('product-list sends preserve resolved Meta order', async () => {
    resolveMetaProductRetailerIds.mockResolvedValueOnce(['meta-sku-1', 'meta-sku-2']);
    await engineSendProduct({
      accountId: 'account-1', conversationId: 'conv-1', contactId: 'contact-1',
      productIds: ['local-1', 'local-2'], metaCatalogId: 'catalog-1',
    });
    expect(sendProductList.mock.calls[0][0].sections[0].productRetailerIds)
      .toEqual(['meta-sku-1', 'meta-sku-2']);
    expect(sendSingleProduct).not.toHaveBeenCalled();
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: Run the new tests and verify RED**

Run: `npm test -- src/lib/catalog/meta-retailer-ids.test.ts src/lib/whatsapp/meta-product-messaging.integration.test.ts`

Expected: FAIL because `meta-retailer-ids.ts` does not exist and both callers still pass Prima UUIDs directly to Meta.

- [ ] **Step 3: Implement the shared batch resolver**

Create `src/lib/catalog/meta-retailer-ids.ts`:

```ts
import type { SupabaseClient } from '@supabase/supabase-js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function resolveMetaProductRetailerIds(
  db: SupabaseClient,
  args: { accountId: string; catalogId: string; productIds: string[] },
): Promise<string[]> {
  if (args.productIds.length === 0) return [];
  const queryIds = [...new Set(args.productIds.filter((id) => UUID_PATTERN.test(id)))];
  if (queryIds.length === 0) return [...args.productIds];

  const { data, error } = await db
    .from('catalog_products')
    .select('id, meta_catalog_id, meta_retailer_id')
    .eq('account_id', args.accountId)
    .in('id', queryIds);
  if (error) throw new Error(`Failed to resolve Meta product retailer IDs: ${error.message}`);

  const identities = new Map((data ?? []).map((product) => [product.id, product]));
  return args.productIds.map((id) => {
    const product = identities.get(id);
    return product?.meta_catalog_id === args.catalogId && product.meta_retailer_id
      ? product.meta_retailer_id
      : id;
  });
}
```

- [ ] **Step 4: Resolve once before each dashboard send, outside phone retries**

Import `resolveMetaProductRetailerIds` in `src/lib/whatsapp/send-message.ts`. Immediately before `const attempt = async (phone: string)` add:

```ts
const metaProductIds = (messageType === 'product' || messageType === 'product_list')
  && config.meta_catalog_id
  ? await resolveMetaProductRetailerIds(db, {
      accountId,
      catalogId: config.meta_catalog_id,
      productIds: productIds!,
    })
  : (productIds ?? []);
```

In the `product` branch replace `productRetailerId: productIds![0]` with:

```ts
productRetailerId: metaProductIds[0],
```

In the `product_list` branch replace `productRetailerIds: productIds!` with:

```ts
productRetailerIds: metaProductIds,
```

Keep persisted previews and cart state based on the original Prima `productIds`, not the resolved Meta identifiers.

- [ ] **Step 5: Resolve once before each bot send, outside phone retries**

Import the same resolver in `src/lib/flows/meta-send.ts`. Immediately after the `args.metaCatalogId` validation and before `const attempt` add:

```ts
const metaProductIds = await resolveMetaProductRetailerIds(db, {
  accountId: args.accountId,
  catalogId: args.metaCatalogId,
  productIds: args.productIds,
});
```

Use `metaProductIds[0]` for `productRetailerId` and `metaProductIds.slice(0, 30)` for `productRetailerIds`. Keep `args.productIds` in previews and subsequent local cart logic.

- [ ] **Step 6: Run resolver, integration, and existing send tests**

Run: `npm test -- src/lib/catalog/meta-retailer-ids.test.ts src/lib/whatsapp/meta-product-messaging.integration.test.ts src/lib/whatsapp/send-message.test.ts src/app/api/whatsapp/send/route.test.ts`

Expected: PASS. The resolver is called once per message send function, not once per product or phone-number retry.

- [ ] **Step 7: Optional Git checkpoint**

Skip unless the owner explicitly requested commits. With that request:

```bash
git add src/lib/catalog/meta-retailer-ids.ts src/lib/catalog/meta-retailer-ids.test.ts src/lib/whatsapp/send-message.ts src/lib/flows/meta-send.ts src/lib/whatsapp/meta-product-messaging.integration.test.ts
git commit -m "fix: send native products with Meta retailer IDs"
```

---

### Task 6: Add explicit two-direction WhatsApp settings controls

**Files:**
- Modify: `src/components/settings/whatsapp-config.tsx:3-24,50-82,178-207,637-653`

**Interfaces:**
- Consumes: `POST /api/catalog/import/meta` and existing `POST /api/catalog/sync/meta`, both with `{ config_id }`.
- Produces: **Import from Meta** and **Upload Products to Meta** controls with independent pending states and count-based feedback.

- [ ] **Step 1: Capture the pre-change manual failure**

Open **Settings → WhatsApp** for a configuration with a Catalog ID. Expected before implementation: only **Sync Products to Meta** exists, so there is no control that can import the 25 existing Meta products. Do not click upload on the empty Prima catalog as a substitute for import.

- [ ] **Step 2: Add import state and handler**

Add `Download` and `Upload` to the lucide imports. Keep `RefreshCw` if used elsewhere. Add beside `syncingCatalogId`:

```ts
const [importingCatalogId, setImportingCatalogId] = useState<string | null>(null);
```

Add this handler beside `handleSyncCatalog`:

```ts
async function handleImportCatalog(configId: string) {
  try {
    setImportingCatalogId(configId);
    const res = await fetch('/api/catalog/import/meta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config_id: configId }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error || 'Failed to import products from Meta');
      return;
    }
    const summary = `${data.created} created, ${data.updated} updated, ${data.skipped} skipped, ${data.failed} failed`;
    if (data.total === 0) toast.info('The selected Meta catalog contains no products.');
    else if (data.failed > 0 || data.skipped > 0) toast.warning(`Meta import finished: ${summary}.`);
    else toast.success(`Meta import complete: ${summary}.`);
    if (accountId) await fetchConfigs(accountId);
  } catch {
    toast.error('Network error while importing products from Meta');
  } finally {
    setImportingCatalogId(null);
  }
}
```

In `handleSyncCatalog`, replace the partial message with `` `Uploaded ${data.synced} products to Meta (${data.failed} failed).` `` and the complete success message with `` `Successfully uploaded ${data.synced} products to Meta Commerce Catalog.` `` Retain the existing zero-count and server-error handling.

- [ ] **Step 3: Render both directional buttons**

Replace the current single catalog-sync button block with:

```tsx
{cfg.meta_catalog_id && (
  <>
    <Button
      variant="outline"
      size="sm"
      onClick={() => handleImportCatalog(cfg.id)}
      disabled={importingCatalogId === cfg.id || syncingCatalogId === cfg.id}
      className="h-7 text-xs border-primary/30 text-primary hover:bg-primary/10"
    >
      {importingCatalogId === cfg.id
        ? <Loader2 className="size-3 animate-spin mr-1" />
        : <Download className="size-3 mr-1" />}
      Import from Meta
    </Button>
    <Button
      variant="outline"
      size="sm"
      onClick={() => handleSyncCatalog(cfg.id)}
      disabled={syncingCatalogId === cfg.id || importingCatalogId === cfg.id}
      className="h-7 text-xs border-primary/30 text-primary hover:bg-primary/10"
    >
      {syncingCatalogId === cfg.id
        ? <Loader2 className="size-3 animate-spin mr-1" />
        : <Upload className="size-3 mr-1" />}
      Upload Products to Meta
    </Button>
  </>
)}
```

Do not put catalog IDs, access tokens, or item-level error details into browser logs.

- [ ] **Step 4: Run static checks**

Run: `npm run typecheck`

Expected: PASS with no new TypeScript errors.

Run: `npm run lint -- src/components/settings/whatsapp-config.tsx src/app/api/catalog/import/meta/route.ts src/app/api/catalog/sync/meta/route.ts src/lib/catalog/meta-import.ts src/lib/catalog/meta-retailer-ids.ts src/lib/whatsapp/meta-api.ts src/lib/whatsapp/send-message.ts src/lib/flows/meta-send.ts`

Expected: PASS with no new warnings or errors in changed files.

- [ ] **Step 5: Manually verify control behavior in the browser**

Start the development server only for validation and stop it before the final response. With a linked catalog, verify:

- Both labels and directional icons are visible.
- Clicking import sends `{ config_id: cfg.id }` to `/api/catalog/import/meta`, never to `/api/catalog/sync/meta`.
- Clicking upload sends the same config ID to `/api/catalog/sync/meta`.
- Each button shows a spinner and both directions for that catalog cannot run concurrently.
- Empty, success, partial, missing-permission, and network responses use the specified toast paths.
- Other WhatsApp configurations retain independent pending states.

- [ ] **Step 6: Optional Git checkpoint**

Skip unless the owner explicitly requested commits. With that request:

```bash
git add src/components/settings/whatsapp-config.tsx
git commit -m "feat: add explicit Meta catalog import controls"
```

---

### Task 7: Full regression and real-catalog acceptance

**Files:**
- Verify all files listed in Tasks 1-6.
- Reference: `docs/superpowers/specs/2026-12-16-meta-catalog-bidirectional-sync-design.md`

**Interfaces:**
- Consumes: the complete two-direction implementation.
- Produces: verified regression results and a documented live-acceptance result for the 25-product pilot.

- [ ] **Step 1: Run all focused tests together**

Run:

```bash
npm test -- src/lib/whatsapp/meta-api.catalog.test.ts src/lib/catalog/meta-import.test.ts src/app/api/catalog/import/meta/route.test.ts src/app/api/catalog/sync/meta/route.test.ts src/lib/catalog/meta-retailer-ids.test.ts src/lib/whatsapp/meta-product-messaging.integration.test.ts src/lib/whatsapp/meta-api.test.ts src/lib/whatsapp/send-message.test.ts src/app/api/whatsapp/send/route.test.ts
```

Expected: PASS for every focused file, with no real Meta or Supabase requests.

- [ ] **Step 2: Run the complete automated suite**

Run: `npm test -- --run`

Expected: PASS for the entire suite. If a pre-existing failure appears, compare against the untouched baseline before assigning it to this feature; do not mark the task complete with feature regressions.

- [ ] **Step 3: Run final static checks**

Run: `npm run typecheck`

Expected: PASS.

Run the focused lint command from Task 6 Step 4. Expected: PASS.

Run: `npm run build`

Expected: PASS when the host can launch Next.js workers. If the known Kimi/Windows apostrophe-path worker error occurs, record the exact environment limitation and leave production build status unverified; never report it as a pass.

- [ ] **Step 4: Apply the migration through the owner's normal Supabase deployment process**

Apply `supabase/migrations/047_meta_catalog_import.sql` to the pilot database before using the new UI. Verify the three columns and two partial unique indexes exist. Do not apply production migrations or read production secrets without the owner's explicit authorization.

- [ ] **Step 5: Test the real 25-product import**

In **Settings → WhatsApp**, select the configuration linked to the existing Meta catalog and click **Import from Meta**.

Expected first-run result when all 25 Meta items are valid and writes succeed: `total = 25`, `created = 25`, `updated = 0`, `skipped = 0`, `failed = 0`, and **Settings → Product Catalog → Products (25)**.

If Meta returns a permission error, grant the token/catalog system user read/manage access to that specific catalog (normally including `catalog_management`) and retry only after correcting the Meta assignment. If counts differ, use the returned bounded `details` to identify invalid, ambiguous, conflicting, or failed rows; do not claim all 25 imported.

- [ ] **Step 6: Test repeat import and native product cards**

Click **Import from Meta** again. Expected with an unchanged remote catalog: `created = 0`, `updated = 25`, no increase in Prima product count, and no duplicate unique-index errors.

Send one imported product through the inbox product picker and one list through the bot/catalog flow. Expected: Meta receives the imported `meta_retailer_id`, cards render from the existing Meta catalog, and local cart/conversation state continues using Prima UUIDs.

- [ ] **Step 7: Test the reverse direction without deleting anything**

For a separate non-production test product, click **Upload Products to Meta**. Expected: the original Meta item updates when linked, a new item is created only for an unlinked Prima product, and `meta_product_id`, `meta_retailer_id`, `meta_catalog_id`, and `meta_synced_at` are saved.

Confirm no Prima-only product was deleted during any import/upload. Test a stale linked Meta ID or external-feed-owned catalog only if that safe fixture exists; expected: a clear per-item failure with no silent fallback create.

- [ ] **Step 8: Stop temporary servers and report verified versus unverified checks**

Stop every development server started for this work. Report exact test/typecheck/lint/build results, migration status, live import counts, native-card results, and any remaining live checks separately. Do not leave an npm, Node, Next.js, or Vite process running.

- [ ] **Step 9: Optional final Git checkpoint**

Skip unless the owner explicitly requested commits. With that request, review the final diff and commit only the intended Meta catalog files:

```bash
git add docs/superpowers/specs/2026-12-16-meta-catalog-bidirectional-sync-design.md docs/superpowers/plans/2026-12-16-meta-catalog-bidirectional-sync.md supabase/migrations/047_meta_catalog_import.sql src/types/index.ts src/components/settings/catalog-manager.tsx src/components/settings/whatsapp-config.tsx src/lib/whatsapp/meta-api.ts src/lib/whatsapp/meta-api.catalog.test.ts src/lib/catalog/meta-import.ts src/lib/catalog/meta-import.test.ts src/app/api/catalog/import/meta src/app/api/catalog/sync/meta src/lib/catalog/meta-retailer-ids.ts src/lib/catalog/meta-retailer-ids.test.ts src/lib/whatsapp/send-message.ts src/lib/flows/meta-send.ts src/lib/whatsapp/meta-product-messaging.integration.test.ts
git commit -m "feat: add bidirectional Meta catalog synchronization"
```
