import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

type BulkAction = 'delete' | 'activate' | 'hide';

const CHUNK_SIZE = 200;

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

/**
 * POST /api/catalog/bulk
 *
 * Perform bulk actions (`delete`, `activate`, `hide`) on catalog products.
 * Strictly account-scoped. Admin+ only.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');

    const rl = checkRateLimit(userId, RATE_LIMITS.adminAction);
    if (!rl.success) return rateLimitResponse(rl);

    let body: { action?: unknown; ids?: unknown };
    try {
      body = (await request.json()) as { action?: unknown; ids?: unknown };
    } catch {
      return bad('Invalid JSON body');
    }

    const action = body.action as BulkAction;
    if (action !== 'delete' && action !== 'activate' && action !== 'hide') {
      return bad("'action' must be one of: delete, activate, hide");
    }

    if (!Array.isArray(body.ids) || body.ids.length === 0) {
      return bad("'ids' must be a non-empty array of product IDs");
    }

    const uniqueIds = [
      ...new Set(
        body.ids.filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
      ),
    ];

    if (uniqueIds.length === 0) {
      return bad("No valid product IDs provided in 'ids'");
    }

    let affectedCount = 0;

    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);

      if (action === 'delete') {
        const { data, error } = await supabase
          .from('catalog_products')
          .delete()
          .eq('account_id', accountId)
          .in('id', chunk)
          .select('id');

        if (error) {
          console.error('[catalog/bulk delete] error:', error);
          return NextResponse.json(
            { error: `Failed to delete products: ${error.message}` },
            { status: 500 },
          );
        }
        affectedCount += data?.length ?? 0;
      } else {
        const isActive = action === 'activate';
        const { data, error } = await supabase
          .from('catalog_products')
          .update({ is_active: isActive })
          .eq('account_id', accountId)
          .in('id', chunk)
          .select('id');

        if (error) {
          console.error('[catalog/bulk update] error:', error);
          return NextResponse.json(
            { error: `Failed to update products: ${error.message}` },
            { status: 500 },
          );
        }
        affectedCount += data?.length ?? 0;
      }
    }

    return NextResponse.json({
      ok: true,
      action,
      affected_count: affectedCount,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
