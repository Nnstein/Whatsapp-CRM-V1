import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import {
  exportCatalogCsv,
  generateCatalogTemplateCsv,
  type ParsedCsvProduct,
} from '@/lib/catalog/csv';

const UTF8_BOM = '\uFEFF';

/**
 * GET /api/catalog/export
 *
 * Export all catalog products for the account in Zid-compatible CSV format
 * (with UTF-8 BOM so Excel opens Arabic and accented text cleanly).
 * Pass `?template=1` to download a clean starter template showing variants.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);

    if (searchParams.get('template') === '1') {
      const templateCsv = UTF8_BOM + generateCatalogTemplateCsv();
      return new Response(templateCsv, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="prima_catalog_template.csv"',
        },
      });
    }

    const { data: rawProducts, error } = await supabase
      .from('catalog_products')
      .select('*')
      .eq('account_id', accountId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) {
      console.error('[catalog/export] fetch error:', error);
      return NextResponse.json(
        { error: 'Failed to fetch catalog products' },
        { status: 500 },
      );
    }

    const parsedProducts: ParsedCsvProduct[] = (rawProducts || []).map(
      (p: Record<string, unknown>) => ({
        sku: typeof p.sku === 'string' ? p.sku : null,
        name: typeof p.name === 'string' ? p.name : '',
        description: typeof p.description === 'string' ? p.description : null,
        price: Number(p.price) || 0,
        sale_price: p.sale_price != null ? Number(p.sale_price) : null,
        cost: p.cost != null ? Number(p.cost) : null,
        currency: typeof p.currency === 'string' ? p.currency : 'SAR',
        quantity: typeof p.quantity === 'string' && p.quantity ? p.quantity : 'Infinite',
        categories: Array.isArray(p.categories) ? (p.categories as string[]) : [],
        image_url: typeof p.image_url === 'string' ? p.image_url : null,
        images: Array.isArray(p.images) ? (p.images as string[]) : [],
        weight: Number(p.weight) || 0,
        weight_unit: typeof p.weight_unit === 'string' && p.weight_unit ? p.weight_unit : 'kg',
        has_variants: Boolean(p.has_variants),
        variants: Array.isArray(p.variants)
          ? (p.variants as ParsedCsvProduct['variants'])
          : [],
        tags: Array.isArray(p.tags) ? (p.tags as string[]) : [],
        is_active: p.is_active !== false,
      }),
    );

    const csvContent = UTF8_BOM + exportCatalogCsv(parsedProducts);

    return new Response(csvContent, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="catalog_export.csv"',
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
