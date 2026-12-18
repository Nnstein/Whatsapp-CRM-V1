import { requireApiKey } from '@/lib/auth/api-context';
import {
  deleteDraftFlow,
  getFlow,
  updateDraftFlow,
  type DraftFlowInput,
} from '@/lib/api/v1/flows';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';

/** GET /api/v1/flows/[id] — fetch flow + nodes + validation status (scope: flows:draft). */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'flows:draft');
    const { id } = await context.params;
    const detail = await getFlow(ctx.supabase, ctx.accountId, id);
    return ok(detail);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

async function handleDraftFlowUpdate(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'flows:draft');
    const { id } = await context.params;
    const body = (await request.json().catch(() => null)) as DraftFlowInput | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const detail = await updateDraftFlow(ctx.supabase, ctx.accountId, id, body);
    return ok(detail);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/** PUT /api/v1/flows/[id] — replace/edit a non-active draft flow (scope: flows:draft). */
export async function PUT(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return handleDraftFlowUpdate(request, context);
}

/** PATCH /api/v1/flows/[id] — partially edit a non-active draft flow (scope: flows:draft). */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return handleDraftFlowUpdate(request, context);
}

/** DELETE /api/v1/flows/[id] — delete a non-active draft flow (scope: flows:draft). */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'flows:draft');
    const { id } = await context.params;
    const result = await deleteDraftFlow(ctx.supabase, ctx.accountId, id);
    return ok(result);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
