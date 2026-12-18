import { requireApiKey } from '@/lib/auth/api-context';
import { ContactError, resolveAuditUserId } from '@/lib/api/v1/contacts';
import {
  createDraftFlow,
  listFlows,
  type DraftFlowInput,
} from '@/lib/api/v1/flows';
import { fail, ok, okList, toApiErrorResponse } from '@/lib/api/v1/respond';

/** GET /api/v1/flows — list account flows (scope: flows:draft). */
export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'flows:draft');
    const rows = await listFlows(ctx.supabase, ctx.accountId);
    return okList(rows, null);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/** POST /api/v1/flows — create an auto-laid-out draft flow (scope: flows:draft). */
export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'flows:draft');
    const body = (await request.json().catch(() => null)) as DraftFlowInput | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
    const detail = await createDraftFlow(ctx.supabase, ctx.accountId, auditUserId, body);
    return ok(detail, 201);
  } catch (err) {
    if (err instanceof ContactError) {
      return fail('internal', err.message, err.status);
    }
    return toApiErrorResponse(err);
  }
}
