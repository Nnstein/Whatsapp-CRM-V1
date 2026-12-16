import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireRole, listMetaCatalogProducts, decrypt } = vi.hoisted(() => ({
  requireRole: vi.fn(),
  listMetaCatalogProducts: vi.fn(),
  decrypt: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole,
  toErrorResponse: (error: unknown) => Response.json(
    { error: error instanceof Error ? error.message : 'Error' },
    { status: 500 },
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
      let operation: 'select' | 'insert' | 'update' = 'select';
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ['select', 'eq', 'order']) builder[method] = vi.fn(chain);
      builder.maybeSingle = vi.fn(async () => (
        table === 'accounts'
          ? { data: { default_currency: 'SAR' }, error: null }
          : { data: null, error: null }
      ));
      builder.insert = vi.fn((row: Record<string, unknown>) => {
        operation = 'insert';
        inserted.push(row);
        return {
          then: (resolve: (value: unknown) => unknown) => resolve({
            error: failInsert ? { message: 'insert failed' } : null,
          }),
        };
      });
      builder.update = vi.fn((row: Record<string, unknown>) => {
        operation = 'update';
        updated.push(row);
        return builder;
      });
      builder.then = (resolve: (value: unknown) => unknown) => {
        if (table === 'whatsapp_config') return resolve({ data: configs, error: null });
        if (table === 'catalog_products' && operation === 'update') {
          return resolve({ error: null });
        }
        if (table === 'catalog_products') return resolve({ data: existing, error: null });
        return resolve({ data: null, error: null });
      };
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
