import { requireApiKey } from '@/lib/auth/api-context';
import { okList, toApiErrorResponse } from '@/lib/api/v1/respond';
import { listTemplates } from '@/lib/api/v1/templates';

/** GET /api/v1/templates — list WhatsApp message templates (scope: templates:read). */
export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'templates:read');
    const url = new URL(request.url);
    const templates = await listTemplates(ctx.supabase, ctx.accountId, {
      status: url.searchParams.get('status') ?? undefined,
      category: url.searchParams.get('category') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
    });
    return okList(templates, null);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
