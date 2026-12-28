import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { NormalizedProduct } from './adapters/types';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => value,
}));

const mockFetchProducts = vi.fn();

vi.mock('./adapters/registry', () => ({
  getStoreAdapter: (id: string) =>
    id === 'zid'
      ? {
          id: 'zid',
          label: 'Zid',
          fetchProducts: mockFetchProducts,
        }
      : undefined,
}));

import { syncStoreCatalog } from './product-sync';

interface DbError {
  code?: string;
  message: string;
}

interface MockDbOptions {
  defaultLanguage?: string | null;
  upsertError?: DbError | null;
  upsertErrors?: Array<DbError | null>;
  existingRows?: Array<{ id: string; external_product_id: string | null }>;
  existingErr?: DbError | null;
  insertResult?: { data: { id: string } | null; error: DbError | null };
  updateError?: DbError | null;
}

function createMockDb(options: MockDbOptions = {}) {
  const {
    defaultLanguage = 'en',
    upsertError = null,
    upsertErrors = [],
    existingRows = [],
    existingErr = null,
    insertResult = { data: { id: 'inserted-1' }, error: null },
    updateError = null,
  } = options;

  let upsertCallIndex = 0;

  const storeConnectionUpdates: Array<Record<string, unknown>> = [];
  const catalogInserts: Array<Record<string, unknown>> = [];
  const catalogUpdates: Array<{ payload: Record<string, unknown>; filters: Record<string, unknown> }> = [];
  const catalogUpsertCalls: Array<{
    rows: Array<Record<string, unknown>>;
    options: { onConflict?: string };
  }> = [];

  const db = {
    from: (table: string) => {
      if (table === 'accounts') {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              maybeSingle: async () => ({
                data: { default_language: defaultLanguage },
                error: null,
              }),
            };
            return chain;
          },
        };
      }

      if (table === 'store_connections') {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              maybeSingle: async () => ({
                data: {
                  id: 'conn-1',
                  connector_type: 'zid',
                  credentials_encrypted: JSON.stringify({
                    authorization_token: 'auth-jwt',
                    access_token: 'mgr-token',
                  }),
                  is_active: true,
                },
                error: null,
              }),
            };
            return chain;
          },
          update: (payload: Record<string, unknown>) => {
            storeConnectionUpdates.push(payload);
            return {
              eq: async () => ({ error: null }),
            };
          },
        };
      }

      if (table === 'catalog_products') {
        return {
          upsert: async (
            rows: Array<Record<string, unknown>>,
            opts: { onConflict?: string } = {}
          ) => {
            catalogUpsertCalls.push({ rows, options: opts });
            const err =
              upsertCallIndex < upsertErrors.length
                ? upsertErrors[upsertCallIndex]
                : upsertError;
            upsertCallIndex++;
            return { error: err };
          },
          select: () => {
            const filters: Record<string, unknown> = {};
            const chain = {
              eq: (col: string, val: unknown) => {
                filters[col] = val;
                if ('account_id' in filters && 'store_connection_id' in filters) {
                  return Promise.resolve({ data: existingRows, error: existingErr });
                }
                return chain;
              },
            };
            return chain;
          },
          insert: (payload: Record<string, unknown>) => {
            catalogInserts.push(payload);
            return {
              select: () => ({
                single: async () => insertResult,
              }),
            };
          },
          update: (payload: Record<string, unknown>) => {
            const filters: Record<string, unknown> = {};
            const entry = { payload, filters };
            catalogUpdates.push(entry);
            const chain = {
              eq: (col: string, val: unknown) => {
                filters[col] = val;
                if (
                  ('id' in filters && 'account_id' in filters) ||
                  ('account_id' in filters &&
                    'store_connection_id' in filters &&
                    'external_product_id' in filters)
                ) {
                  return Promise.resolve({ error: updateError });
                }
                return chain;
              },
            };
            return chain;
          },
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };

  return {
    db: db as unknown as SupabaseClient,
    storeConnectionUpdates,
    catalogInserts,
    catalogUpdates,
    catalogUpsertCalls,
  };
}

function makeProduct(overrides: Partial<NormalizedProduct> = {}): NormalizedProduct {
  return {
    externalId: '812573da-d0dc-40ba-9499-0feda74d20d6',
    name: 'Mineral Foundation',
    description: 'Lightweight coverage',
    price: 120,
    currency: 'SAR',
    imageUrl: 'https://media.zid.store/full.jpg',
    variants: [{ label: 'Ivory', priceModifier: 0 }],
    tags: ['Face'],
    isActive: true,
    ...overrides,
  };
}

describe('syncStoreCatalog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('upserts products in chunks of 100 using the full UNIQUE constraint', async () => {
    const products = Array.from({ length: 105 }, (_, i) =>
      makeProduct({ externalId: `ext-${i + 1}`, name: `Product ${i + 1}` })
    );
    mockFetchProducts.mockResolvedValueOnce(products);
    const mock = createMockDb();

    const result = await syncStoreCatalog(mock.db, 'acct-1', 'conn-1');

    expect(result).toEqual({ ok: true, syncedCount: 105 });
    expect(mock.catalogUpsertCalls).toHaveLength(2);
    expect(mock.catalogUpsertCalls[0].rows).toHaveLength(100);
    expect(mock.catalogUpsertCalls[1].rows).toHaveLength(5);
    expect(mock.catalogUpsertCalls[0].options).toEqual({
      onConflict: 'store_connection_id,external_product_id',
    });
    expect(mock.catalogUpsertCalls[1].options).toEqual({
      onConflict: 'store_connection_id,external_product_id',
    });
    expect(mock.catalogUpsertCalls[0].rows[0]).toMatchObject({
      account_id: 'acct-1',
      store_connection_id: 'conn-1',
      external_product_id: 'ext-1',
      name: 'Product 1',
      images: ['https://media.zid.store/full.jpg'],
      has_variants: true,
    });
    expect(mock.storeConnectionUpdates).toHaveLength(1);
    expect(mock.storeConnectionUpdates[0]).toMatchObject({
      last_products_sync_status: 'ok',
      last_products_sync_error: null,
    });
  });

  it('deduplicates duplicate externalIds within the same batch (last write wins)', async () => {
    mockFetchProducts.mockResolvedValueOnce([
      makeProduct({ externalId: 'dup-1', name: 'Old Name', price: 10 }),
      makeProduct({ externalId: 'dup-1', name: 'New Name', price: 25 }),
    ]);
    const mock = createMockDb();

    const result = await syncStoreCatalog(mock.db, 'acct-1', 'conn-1');

    expect(result).toEqual({ ok: true, syncedCount: 1 });
    expect(mock.catalogUpsertCalls).toHaveLength(1);
    expect(mock.catalogUpsertCalls[0].rows).toHaveLength(1);
    expect(mock.catalogUpsertCalls[0].rows[0]).toMatchObject({
      external_product_id: 'dup-1',
      name: 'New Name',
      price: 25,
    });
  });

  it('falls back to row-by-row sync with 23505 race recovery when DB returns 42P10', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const product = makeProduct();
    mockFetchProducts.mockResolvedValueOnce([product]);
    const mock = createMockDb({
      upsertError: {
        code: '42P10',
        message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification',
      },
      existingRows: [],
      insertResult: {
        data: null,
        error: { code: '23505', message: 'duplicate key value violates unique constraint' },
      },
      updateError: null,
    });

    const result = await syncStoreCatalog(mock.db, 'acct-1', 'conn-1');

    expect(result).toEqual({ ok: true, syncedCount: 1 });
    expect(warnSpy).toHaveBeenCalled();
    expect(mock.catalogUpsertCalls).toHaveLength(1);
    expect(mock.catalogInserts).toHaveLength(1);
    expect(mock.catalogUpdates).toHaveLength(1);
    expect(mock.catalogUpdates[0].filters).toEqual({
      account_id: 'acct-1',
      store_connection_id: 'conn-1',
      external_product_id: product.externalId,
    });
  });

  it('fails loudly on non-42P10 write errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockFetchProducts.mockResolvedValueOnce([makeProduct()]);
    const mock = createMockDb({
      upsertError: {
        code: '42501',
        message: 'new row violates row-level security policy',
      },
    });

    const result = await syncStoreCatalog(mock.db, 'acct-1', 'conn-1');

    expect(result).toEqual({
      ok: false,
      syncedCount: 0,
      error: 'new row violates row-level security policy',
    });
    expect(mock.catalogInserts).toHaveLength(0);
    expect(mock.storeConnectionUpdates).toHaveLength(1);
    expect(mock.storeConnectionUpdates[0]).toMatchObject({
      last_products_sync_status: 'error',
      last_products_sync_error: 'new row violates row-level security policy',
    });
    expect(errorSpy).toHaveBeenCalled();
  });

  it('passes workspace default_language to adapter and persists translations', async () => {
    mockFetchProducts.mockResolvedValueOnce([
      makeProduct({
        name: 'إضاءة ليكويد جولد',
        translations: {
          en: { name: 'Liquid Gold' },
          ar: { name: 'إضاءة ليكويد جولد' },
        },
      }),
    ]);
    const mock = createMockDb({ defaultLanguage: 'ar' });

    const result = await syncStoreCatalog(mock.db, 'acct-1', 'conn-1');

    expect(result).toEqual({ ok: true, syncedCount: 1 });
    expect(mockFetchProducts).toHaveBeenCalledWith(
      expect.objectContaining({ authorization_token: 'auth-jwt' }),
      { preferredLanguage: 'ar' },
    );
    expect(mock.catalogUpsertCalls[0].rows[0]).toMatchObject({
      translations: {
        en: { name: 'Liquid Gold' },
        ar: { name: 'إضاءة ليكويد جولد' },
      },
    });
  });

  it('retries without translations when migration 055 has not been applied (42703)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockFetchProducts.mockResolvedValueOnce([
      makeProduct({ translations: { en: { name: 'Mineral Foundation' } } }),
    ]);
    const mock = createMockDb({
      upsertErrors: [
        { code: '42703', message: 'column "translations" of relation "catalog_products" does not exist' },
        null,
      ],
    });

    const result = await syncStoreCatalog(mock.db, 'acct-1', 'conn-1');

    expect(result).toEqual({ ok: true, syncedCount: 1 });
    expect(mock.catalogUpsertCalls).toHaveLength(2);
    expect(mock.catalogUpsertCalls[0].rows[0]).toHaveProperty('translations');
    expect(mock.catalogUpsertCalls[1].rows[0]).not.toHaveProperty('translations');
    expect(warnSpy).toHaveBeenCalled();
  });
});
