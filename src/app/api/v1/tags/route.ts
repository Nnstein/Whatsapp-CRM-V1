import { requireApiKey } from '@/lib/auth/api-context';
import { ContactError, resolveAuditUserId } from '@/lib/api/v1/contacts';
import { fail, ok, okList, toApiErrorResponse } from '@/lib/api/v1/respond';
import { createTag, listTags } from '@/lib/api/v1/tags';

/** GET /api/v1/tags — list contact tags (scope: tags:manage). */
export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'tags:manage');
    const tags = await listTags(ctx.supabase, ctx.accountId);
    return okList(tags, null);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/** POST /api/v1/tags — find-or-create a contact tag (scope: tags:manage). */
export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'tags:manage');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
    const { tag, created } = await createTag(ctx.supabase, ctx.accountId, auditUserId, {
      name: typeof body.name === 'string' ? body.name : '',
      color: typeof body.color === 'string' ? body.color : undefined,
    });
    return ok(tag, created ? 201 : 200);
  } catch (err) {
    if (err instanceof ContactError) {
      return fail('internal', err.message, err.status);
    }
    return toApiErrorResponse(err);
  }
}
