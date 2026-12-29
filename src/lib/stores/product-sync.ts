/**
 * Universal Store Product Catalog Sync Engine.
 *
 * Pulls products from any connected e-commerce store (Zid, Salla, etc.)
 * via its universal adapter, and upserts them into `catalog_products`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { decrypt } from '@/lib/whatsapp/encryption';
import { isMissingColumnError, normalizeLanguageCode } from '@/lib/catalog/i18n';
import type { NormalizedProduct } from './adapters/types';
import { getStoreAdapter } from './adapters/registry';

const UPSERT_CHUNK_SIZE = 100;

export interface SyncResult {
  ok: boolean;
  syncedCount: number;
  error?: string;
}

function buildProductPayload(
  p: NormalizedProduct,
  updatedAt: string,
  includeTranslations = true,
) {
  const images =
    Array.isArray(p.images) && p.images.length > 0
      ? p.images
      : p.imageUrl
        ? [p.imageUrl]
        : [];
  return {
    name: p.name,
    description: p.description,
    price: p.price,
    currency: p.currency,
    image_url: p.imageUrl,
    images,
    has_variants: Array.isArray(p.variants) && p.variants.length > 0,
    variants: p.variants ?? [],
    tags: p.tags ?? [],
    is_active: p.isActive,
    updated_at: updatedAt,
    ...(p.sku !== undefined ? { sku: p.sku } : {}),
    ...(p.salePrice !== undefined ? { sale_price: p.salePrice } : {}),
    ...(p.quantity !== undefined ? { quantity: p.quantity } : {}),
    ...(p.categories !== undefined ? { categories: p.categories } : {}),
    ...(includeTranslations ? { translations: p.translations ?? {} } : {}),
  };
}

function dedupeProductsByExternalId(products: NormalizedProduct[]): NormalizedProduct[] {
  const byExternalId = new Map<string, NormalizedProduct>();
  for (const product of products) {
    // Last write wins so a single ON CONFLICT DO UPDATE chunk never touches the same row twice (21000).
    byExternalId.set(product.externalId, product);
  }
  return Array.from(byExternalId.values());
}

/**
 * Fallback sync path used when migration 051 (full UNIQUE constraint) has not
 * yet been applied to an existing database. Matches rows against the partial
 * unique index from migration 041 and handles concurrent 23505 races.
 */
async function syncProductsRowByRow(
  db: SupabaseClient,
  accountId: string,
  storeConnectionId: string,
  products: NormalizedProduct[],
  updatedAt: string,
  initialIncludeTranslations = true
): Promise<{ count: number; failedCount: number; lastWriteError: string | null }> {
  let includeTranslations = initialIncludeTranslations;
  const { data: existingRows, error: existingErr } = await db
    .from('catalog_products')
    .select('id, external_product_id')
    .eq('account_id', accountId)
    .eq('store_connection_id', storeConnectionId);

  if (existingErr) {
    throw new Error(`Failed to load existing synced products: ${existingErr.message}`);
  }

  const existingByExternalId = new Map<string, string>();
  for (const row of existingRows ?? []) {
    if (row.external_product_id) {
      existingByExternalId.set(String(row.external_product_id), String(row.id));
    }
  }

  let count = 0;
  let failedCount = 0;
  let lastWriteError: string | null = null;

  for (const p of products) {
    const existingId = existingByExternalId.get(p.externalId);
    let writeErr: { code?: string; message: string } | null = null;

    const attemptWrite = async (withTranslations: boolean) => {
      const payload = buildProductPayload(p, updatedAt, withTranslations);
      if (existingId) {
        const { error } = await db
          .from('catalog_products')
          .update(payload)
          .eq('id', existingId)
          .eq('account_id', accountId);
        return error;
      }

      const { data: inserted, error } = await db
        .from('catalog_products')
        .insert({
          account_id: accountId,
          store_connection_id: storeConnectionId,
          external_product_id: p.externalId,
          ...payload,
        })
        .select('id')
        .single();

      if (error?.code === '23505') {
        // Concurrent sync inserted this product between lookup and insert.
        const { error: retryErr } = await db
          .from('catalog_products')
          .update(payload)
          .eq('account_id', accountId)
          .eq('store_connection_id', storeConnectionId)
          .eq('external_product_id', p.externalId);
        return retryErr;
      }
      if (!error && inserted?.id) {
        existingByExternalId.set(p.externalId, String(inserted.id));
      }
      return error;
    };

    writeErr = await attemptWrite(includeTranslations);
    if (includeTranslations && isMissingColumnError(writeErr, 'translations')) {
      console.warn(
        '[product-sync] migration 055 not applied yet (missing translations column); retrying without translations'
      );
      includeTranslations = false;
      writeErr = await attemptWrite(false);
    }

    if (!writeErr) {
      count++;
    } else {
      failedCount++;
      lastWriteError = writeErr.message;
      console.error(`[product-sync] error syncing ${p.externalId}:`, writeErr);
    }
  }

  return { count, failedCount, lastWriteError };
}

export async function syncStoreCatalog(
  db: SupabaseClient,
  accountId: string,
  storeConnectionId: string
): Promise<SyncResult> {
  try {
    // 1. Fetch store connection record
    const { data: conn, error: connErr } = await db
      .from('store_connections')
      .select('id, connector_type, credentials_encrypted, is_active')
      .eq('id', storeConnectionId)
      .eq('account_id', accountId)
      .maybeSingle();

    if (connErr || !conn) {
      return { ok: false, syncedCount: 0, error: 'Store connection not found' };
    }
    if (!conn.is_active) {
      return { ok: false, syncedCount: 0, error: 'Store connection is disabled' };
    }

    // 2. Resolve adapter
    const adapter = getStoreAdapter(conn.connector_type);
    if (!adapter || !adapter.fetchProducts) {
      return {
        ok: false,
        syncedCount: 0,
        error: `Connector '${conn.connector_type}' does not support automatic catalog sync.`,
      };
    }

    // 3. Decrypt credentials
    let rawCredentials: Record<string, unknown> = {};
    if (conn.credentials_encrypted) {
      const decrypted = decrypt(conn.credentials_encrypted);
      try {
        rawCredentials = JSON.parse(decrypted);
      } catch {
        rawCredentials = { raw: decrypted };
      }
    }

    // 4. Resolve workspace preferred language (default 'en') and default currency
    let preferredLanguage = 'en';
    let defaultCurrency: string | undefined;
    try {
      const { data: acct, error: acctErr } = await db
        .from('accounts')
        .select('default_language, default_currency')
        .eq('id', accountId)
        .maybeSingle();
      if (acctErr && isMissingColumnError(acctErr, 'default_language')) {
        const { data: fallbackAcct } = await db
          .from('accounts')
          .select('default_currency')
          .eq('id', accountId)
          .maybeSingle();
        const rawCurr = (fallbackAcct as { default_currency?: string | null } | null)?.default_currency;
        if (typeof rawCurr === 'string' && rawCurr.trim()) {
          defaultCurrency = rawCurr.trim().toUpperCase();
        }
      } else {
        preferredLanguage = normalizeLanguageCode(
          (acct as { default_language?: string | null } | null)?.default_language
        );
        const rawCurr = (acct as { default_currency?: string | null } | null)?.default_currency;
        if (typeof rawCurr === 'string' && rawCurr.trim()) {
          defaultCurrency = rawCurr.trim().toUpperCase();
        }
      }
    } catch {
      preferredLanguage = 'en';
    }

    const products = await adapter.fetchProducts(rawCredentials, {
      preferredLanguage,
      ...(defaultCurrency ? { defaultCurrency } : {}),
    });
    const dedupedProducts = dedupeProductsByExternalId(products);
    const updatedAt = new Date().toISOString();

    // 5. Upsert in chunks (uses migration 051 full UNIQUE constraint).
    // Automatically falls back to row-by-row sync if Postgres returns 42P10,
    // and strips `translations` if migration 055 hasn't been applied yet.
    let count = 0;
    let failedCount = 0;
    let lastWriteError: string | null = null;
    let includeTranslations = true;

    const buildChunk = (slice: NormalizedProduct[], withTranslations: boolean) =>
      slice.map((p) => ({
        account_id: accountId,
        store_connection_id: storeConnectionId,
        external_product_id: p.externalId,
        ...buildProductPayload(p, updatedAt, withTranslations),
      }));

    for (let i = 0; i < dedupedProducts.length; i += UPSERT_CHUNK_SIZE) {
      const slice = dedupedProducts.slice(i, i + UPSERT_CHUNK_SIZE);
      let chunk = buildChunk(slice, includeTranslations);
      let { error: upsertErr } = await db
        .from('catalog_products')
        .upsert(chunk, {
          onConflict: 'store_connection_id,external_product_id',
        });

      if (includeTranslations && isMissingColumnError(upsertErr, 'translations')) {
        console.warn(
          '[product-sync] migration 055 not applied yet (missing translations column); retrying without translations'
        );
        includeTranslations = false;
        chunk = buildChunk(slice, false);
        const retryRes = await db
          .from('catalog_products')
          .upsert(chunk, {
            onConflict: 'store_connection_id,external_product_id',
          });
        upsertErr = retryRes.error;
      }

      if (!upsertErr) {
        count += chunk.length;
        continue;
      }

      if (upsertErr.code === '42P10') {
        console.warn(
          '[product-sync] migration 051 not applied yet (42P10); falling back to row-by-row sync'
        );
        const fallback = await syncProductsRowByRow(
          db,
          accountId,
          storeConnectionId,
          dedupedProducts,
          updatedAt,
          includeTranslations
        );
        count = fallback.count;
        failedCount = fallback.failedCount;
        lastWriteError = fallback.lastWriteError;
        break;
      }

      failedCount += chunk.length;
      lastWriteError = upsertErr.message;
      console.error('[product-sync] error upserting chunk:', upsertErr);
    }

    // Fail loudly if the store returned products but zero could be persisted.
    if (dedupedProducts.length > 0 && count === 0) {
      const errorMsg = lastWriteError ?? 'Failed to save synced products';
      await db
        .from('store_connections')
        .update({
          last_products_sync_at: new Date().toISOString(),
          last_products_sync_status: 'error',
          last_products_sync_error: errorMsg,
        })
        .eq('id', storeConnectionId);
      return { ok: false, syncedCount: 0, error: errorMsg };
    }

    // 6. Update sync timestamp on connection
    await db
      .from('store_connections')
      .update({
        last_products_sync_at: new Date().toISOString(),
        last_products_sync_status: 'ok',
        last_products_sync_error:
          failedCount > 0 ? `${failedCount} product(s) failed to sync` : null,
      })
      .eq('id', storeConnectionId);

    return { ok: true, syncedCount: count };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('[product-sync] catalog sync failed:', err);

    // Record error on connection
    try {
      await db
        .from('store_connections')
        .update({
          last_products_sync_at: new Date().toISOString(),
          last_products_sync_status: 'error',
          last_products_sync_error: errorMsg,
        })
        .eq('id', storeConnectionId);
    } catch {
      // Best effort error state update
    }

    return { ok: false, syncedCount: 0, error: errorMsg };
  }
}
