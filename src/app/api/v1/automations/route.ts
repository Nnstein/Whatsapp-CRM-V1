import { requireApiKey } from '@/lib/auth/api-context';
import { ContactError, resolveAuditUserId } from '@/lib/api/v1/contacts';
import {
  createDraftAutomation,
  listAutomations,
  type DraftAutomationInput,
} from '@/lib/api/v1/automations';
import { fail, ok, okList, toApiErrorResponse } from '@/lib/api/v1/respond';

/** GET /api/v1/automations — list account automations (scope: automations:draft). */
export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'automations:draft');
    const rows = await listAutomations(ctx.supabase, ctx.accountId);
    return okList(rows, null);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/** POST /api/v1/automations — create an inactive draft automation (scope: automations:draft). */
export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'automations:draft');
    const body = (await request.json().catch(() => null)) as DraftAutomationInput | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
    const result = await createDraftAutomation(ctx.supabase, ctx.accountId, auditUserId, body);
    return ok(result, 201);
  } catch (err) {
    if (err instanceof ContactError) {
      return fail('internal', err.message, err.status);
    }
    return toApiErrorResponse(err);
  }
}
