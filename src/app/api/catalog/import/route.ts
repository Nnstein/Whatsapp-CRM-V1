import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import {
  parseCatalogCsv,
  parseCatalogFile,
  type ParsedCsvProduct,
} from '@/lib/catalog/csv';
import { isMissingColumnError, normalizeLanguageCode } from '@/lib/catalog/i18n';

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

const INSERT_CHUNK_SIZE = 100;

/**
 * POST /api/catalog/import
 *
 * Bulk import products from a Zid-compatible `.xlsx` or `.csv` file.
 * Groups parent products (`has_variants = Yes`) with their variant rows and
 * updates existing products matching the same SKU (case-insensitive).
 * Admin+ only.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');

    const rl = checkRateLimit(userId, RATE_LIMITS.adminAction);
    if (!rl.success) return rateLimitResponse(rl);

    // Fetch default currency & preferred language for account
    let accountCurrency = 'SAR';
    let preferredLanguage = 'en';
    const { data: acct, error: acctErr } = await supabase
      .from('accounts')
      .select('default_currency, default_language')
      .eq('id', accountId)
      .maybeSingle();

    if (isMissingColumnError(acctErr, 'default_language')) {
      const { data: fallbackAcct } = await supabase
        .from('accounts')
        .select('default_currency')
        .eq('id', accountId)
        .maybeSingle();
      accountCurrency = fallbackAcct?.default_currency || 'SAR';
    } else if (acct) {
      accountCurrency = (acct as { default_currency?: string | null }).default_currency || 'SAR';
      preferredLanguage = normalizeLanguageCode(
        (acct as { default_language?: string | null }).default_language,
      );
    }

    let parsedProducts: ParsedCsvProduct[] = [];
    const contentType = request.headers.get('content-type') || '';

    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      const file = formData.get('file');
      if (!file || typeof file === 'string') {
        return bad('Missing or invalid file in "file" form parameter');
      }
      const upload = file as File;
      const bytes = new Uint8Array(await upload.arrayBuffer());
      try {
        parsedProducts = parseCatalogFile(bytes, upload.name, { preferredLanguage });
      } catch (parseErr) {
        console.error('[catalog/import] parse error:', parseErr);
        return bad(
          `Could not read ${upload.name || 'uploaded file'}. Please upload a valid .xlsx or .csv file.`,
        );
      }
    } else {
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return bad('Invalid JSON request body');
      }
      if (typeof body.csv_text !== 'string' || !body.csv_text.trim()) {
        return bad("'csv_text' parameter is required");
      }
      parsedProducts = parseCatalogCsv(body.csv_text, { preferredLanguage });
    }

    if (parsedProducts.length === 0) {
      return bad('No valid products found in the uploaded file');
    }

    // Deduplicate identical SKUs within the same upload (last row wins).
    const deduped: ParsedCsvProduct[] = [];
    const skuPositions = new Map<string, number>();
    for (const product of parsedProducts) {
      const skuKey = product.sku?.trim().toLowerCase();
      if (skuKey) {
        const existingPos = skuPositions.get(skuKey);
        if (existingPos !== undefined) {
          deduped[existingPos] = product;
          continue;
        }
        skuPositions.set(skuKey, deduped.length);
      }
      deduped.push(product);
    }

    // Load existing SKU -> id mapping for smart upsert.
    const { data: existingRows } = await supabase
      .from('catalog_products')
      .select('id, sku')
      .eq('account_id', accountId);

    const existingIdBySku = new Map<string, string>();
    for (const row of (existingRows ?? []) as Array<{ id: string; sku: string | null }>) {
      const key = row.sku?.trim().toLowerCase();
      if (key && !existingIdBySku.has(key)) {
        existingIdBySku.set(key, row.id);
      }
    }

    const toInsert: Array<Record<string, unknown>> = [];
    const toUpdate: Array<{ id: string; payload: Record<string, unknown> }> = [];
    let variantCount = 0;

    deduped.forEach((p, idx) => {
      const hasVariants = Boolean(p.has_variants || p.variants.length > 0);
      variantCount += p.variants.length;

      const payload: Record<string, unknown> = {
        sku: p.sku || null,
        name: p.name,
        description: p.description || null,
        price: p.price,
        sale_price: p.sale_price ?? null,
        cost: p.cost ?? null,
        currency: p.currency || accountCurrency,
        quantity: p.quantity || 'Infinite',
        categories: p.categories || [],
        image_url: p.image_url || null,
        images: p.images || [],
        weight: p.weight || 0,
        weight_unit: p.weight_unit || 'kg',
        has_variants: hasVariants,
        variants: p.variants || [],
        tags: p.tags || [],
        is_active: p.is_active !== false,
        sort_order: idx,
        translations: p.translations ?? {},
      };

      const skuKey = p.sku?.trim().toLowerCase();
      const matchId = skuKey ? existingIdBySku.get(skuKey) : undefined;
      if (matchId) {
        toUpdate.push({ id: matchId, payload });
      } else {
        toInsert.push({
          account_id: accountId,
          created_by: userId,
          ...payload,
        });
      }
    });

    const savedProducts: Array<Record<string, unknown>> = [];
    let createdCount = 0;
    let updatedCount = 0;

    let includeTranslations = true;
    const stripTranslations = (row: Record<string, unknown>) => {
      const copy = { ...row };
      delete copy.translations;
      return copy;
    };

    for (let i = 0; i < toInsert.length; i += INSERT_CHUNK_SIZE) {
      const rawChunk = toInsert.slice(i, i + INSERT_CHUNK_SIZE);
      let chunk = includeTranslations ? rawChunk : rawChunk.map(stripTranslations);
      let { data: inserted, error } = await supabase
        .from('catalog_products')
        .insert(chunk)
        .select('id, sku, name, price, sale_price, quantity, variants, has_variants, is_active');

      if (includeTranslations && isMissingColumnError(error, 'translations')) {
        console.warn('[catalog/import] migration 055 not applied yet; inserting without translations');
        includeTranslations = false;
        chunk = rawChunk.map(stripTranslations);
        const retry = await supabase
          .from('catalog_products')
          .insert(chunk)
          .select('id, sku, name, price, sale_price, quantity, variants, has_variants, is_active');
        inserted = retry.data;
        error = retry.error;
      }

      if (error) {
        console.error('[catalog/import] insert error:', error);
        return NextResponse.json(
          { error: `Import failed: ${error.message}` },
          { status: 500 },
        );
      }
      if (inserted) {
        createdCount += inserted.length;
        savedProducts.push(...inserted);
      }
    }

    for (const item of toUpdate) {
      let payload = includeTranslations ? item.payload : stripTranslations(item.payload);
      let { data: updated, error } = await supabase
        .from('catalog_products')
        .update(payload)
        .eq('id', item.id)
        .eq('account_id', accountId)
        .select('id, sku, name, price, sale_price, quantity, variants, has_variants, is_active')
        .maybeSingle();

      if (includeTranslations && isMissingColumnError(error, 'translations')) {
        console.warn('[catalog/import] migration 055 not applied yet; updating without translations');
        includeTranslations = false;
        payload = stripTranslations(item.payload);
        const retry = await supabase
          .from('catalog_products')
          .update(payload)
          .eq('id', item.id)
          .eq('account_id', accountId)
          .select('id, sku, name, price, sale_price, quantity, variants, has_variants, is_active')
          .maybeSingle();
        updated = retry.data;
        error = retry.error;
      }

      if (error) {
        console.error('[catalog/import] update error:', error);
        return NextResponse.json(
          { error: `Import update failed: ${error.message}` },
          { status: 500 },
        );
      }
      if (updated) {
        updatedCount++;
        savedProducts.push(updated);
      }
    }

    return NextResponse.json({
      success: true,
      imported_count: createdCount + updatedCount,
      created_count: createdCount,
      updated_count: updatedCount,
      variant_count: variantCount,
      products: savedProducts,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
