import type { SupabaseClient } from '@supabase/supabase-js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Resolve Prima product UUIDs to their Meta catalog `meta_retailer_id` values
 * for the given account and target `catalogId`, preserving input order and
 * falling back to each original ID for legacy/unlinked products.
 */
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
  if (error) {
    throw new Error(`Failed to resolve Meta product retailer IDs: ${error.message}`);
  }

  const identities = new Map((data ?? []).map((product) => [product.id, product]));
  return args.productIds.map((id) => {
    const product = identities.get(id);
    return product?.meta_catalog_id === args.catalogId && product.meta_retailer_id
      ? product.meta_retailer_id
      : id;
  });
}
