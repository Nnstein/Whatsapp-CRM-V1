import { requireApiKey } from '@/lib/auth/api-context'
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond'
import {
  disableBroadcastAutoRetry,
  enableBroadcastAutoRetry,
} from '@/lib/whatsapp/broadcast-retry'

/**
 * POST /api/v1/broadcasts/{id}/auto-retry (scope: broadcasts:send)
 * Enable or disable spaced 131049 auto-retries for a broadcast.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send')
    const { id: broadcastId } = await params
    const body = (await request.json().catch(() => ({}))) as {
      enabled?: boolean
      days?: number
      until?: string
    }

    const enabled = body.enabled !== false
    const result = enabled
      ? await enableBroadcastAutoRetry(ctx.supabase, {
          accountId: ctx.accountId,
          broadcastId,
          days: body.days ?? 3,
          until: body.until,
        })
      : await disableBroadcastAutoRetry(ctx.supabase, {
          accountId: ctx.accountId,
          broadcastId,
        })

    if (!result.ok) {
      const code =
        result.status === 404
          ? 'not_found'
          : result.status === 400
            ? 'bad_request'
            : 'internal'
      return fail(code, result.error, result.status)
    }

    return ok(result)
  } catch (err) {
    return toApiErrorResponse(err)
  }
}
