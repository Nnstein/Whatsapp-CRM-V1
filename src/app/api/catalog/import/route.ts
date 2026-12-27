import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import {
  parseCatalogCsv,
  parseCatalogFile,
  type ParsedCsvProduct,
} from '@/lib/catalog/csv';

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
        parsedProducts = parseCatalogFile(bytes, upload.name);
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
      parsedProducts = parseCatalogCsv(body.csv_text);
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

    // Fetch default currency for account
    const { data: acct } = await supabase
      .from('accounts')
      .select('default_currency')
      .eq('id', accountId)
      .maybeSingle();
    const accountCurrency = acct?.default_currency || 'SAR';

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

    for (let i = 0; i < toInsert.length; i += INSERT_CHUNK_SIZE) {
      const chunk = toInsert.slice(i, i + INSERT_CHUNK_SIZE);
      const { data: inserted, error } = await supabase
        .from('catalog_products')
        .insert(chunk)
        .select('id, sku, name, price, sale_price, quantity, variants, has_variants, is_active');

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
      const { data: updated, error } = await supabase
        .from('catalog_products')
        .update(item.payload)
        .eq('id', item.id)
        .eq('account_id', accountId)
        .select('id, sku, name, price, sale_price, quantity, variants, has_variants, is_active')
        .maybeSingle();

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
