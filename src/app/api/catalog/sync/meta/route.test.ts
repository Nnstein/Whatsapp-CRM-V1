import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireRole, syncProductToMetaCatalog } = vi.hoisted(() => ({
  requireRole: vi.fn(),
  syncProductToMetaCatalog: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole,
  toErrorResponse: (error: unknown) => Response.json(
    { error: error instanceof Error ? error.message : 'Error' },
    { status: 500 },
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
        if (table === 'whatsapp_config') {
          return resolve({
            data: [{ id: 'cfg-1', access_token: 'encrypted', meta_catalog_id: 'catalog-1' }],
            error: null,
          });
        }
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
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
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
