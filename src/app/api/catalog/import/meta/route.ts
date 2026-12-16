import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { listMetaCatalogProducts } from '@/lib/whatsapp/meta-api';
import { planMetaCatalogImport } from '@/lib/catalog/meta-import';

/**
 * POST /api/catalog/import/meta
 *
 * Imports products from a linked Meta Commerce Manager catalog into the
 * caller's Prima catalog, preserving existing Prima-only fields and never
 * deleting Prima-only products. Admin+ only.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const rl = checkRateLimit(userId, RATE_LIMITS.adminAction);
    if (!rl.success) return rateLimitResponse(rl);

    let body: { config_id?: string } = {};
    try {
      body = await request.json();
    } catch {
      // Optional JSON body
    }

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
        { error: 'Failed to decrypt WhatsApp access token.' },
        { status: 500 },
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
      return NextResponse.json(
        {
          error: `Meta could not read this catalog. Confirm catalog access and catalog_management permission. ${detail}`,
        },
        { status: 502 },
      );
    }

    const [{ data: existing, error: productError }, { data: account, error: accountError }] =
      await Promise.all([
        supabase
          .from('catalog_products')
          .select('id, sku, meta_product_id, meta_retailer_id, meta_catalog_id')
          .eq('account_id', accountId),
        supabase
          .from('accounts')
          .select('default_currency')
          .eq('id', accountId)
          .maybeSingle(),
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
        } else {
          created++;
        }
        continue;
      }

      const { error } = await supabase
        .from('catalog_products')
        .update({ ...action.row, meta_synced_at: now })
        .eq('id', action.id)
        .eq('account_id', accountId);
      if (error) {
        failed++;
        details.push({ id: action.remoteId, reason: `Update failed: ${error.message}` });
      } else {
        updated++;
      }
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
