import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveMetaProductRetailerIds } from './meta-retailer-ids';

function dbWith(rows: Array<Record<string, unknown>>, error: { message: string } | null = null) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in']) builder[method] = vi.fn(() => builder);
  builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: rows, error });
  return { from: vi.fn(() => builder) } as unknown as SupabaseClient;
}

describe('resolveMetaProductRetailerIds', () => {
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
});
