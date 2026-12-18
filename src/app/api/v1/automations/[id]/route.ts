import { requireApiKey } from '@/lib/auth/api-context';
import {
  deleteDraftAutomation,
  getAutomation,
  updateDraftAutomation,
  type DraftAutomationInput,
} from '@/lib/api/v1/automations';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';

/** GET /api/v1/automations/[id] — fetch automation + validation status (scope: automations:draft). */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'automations:draft');
    const { id } = await context.params;
    const detail = await getAutomation(ctx.supabase, ctx.accountId, id);
    return ok(detail);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/** PATCH /api/v1/automations/[id] — edit an inactive draft automation (scope: automations:draft). */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'automations:draft');
    const { id } = await context.params;
    const body = (await request.json().catch(() => null)) as DraftAutomationInput | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const detail = await updateDraftAutomation(ctx.supabase, ctx.accountId, id, body);
    return ok(detail);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/** DELETE /api/v1/automations/[id] — delete an inactive draft automation (scope: automations:draft). */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'automations:draft');
    const { id } = await context.params;
    const result = await deleteDraftAutomation(ctx.supabase, ctx.accountId, id);
    return ok(result);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
