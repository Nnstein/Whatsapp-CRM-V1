import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import {
  disableBroadcastAutoRetry,
  enableBroadcastAutoRetry,
} from '@/lib/whatsapp/broadcast-retry'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('account_id')
      .eq('user_id', user.id)
      .maybeSingle()

    const accountId = profile?.account_id as string | undefined
    if (!accountId) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 },
      )
    }

    const { id: broadcastId } = await params
    const body = (await request.json().catch(() => ({}))) as {
      enabled?: boolean
      days?: number
      until?: string
    }

    const enabled = body.enabled !== false
    const result = enabled
      ? await enableBroadcastAutoRetry(supabaseAdmin(), {
          accountId,
          broadcastId,
          days: body.days,
          until: body.until,
        })
      : await disableBroadcastAutoRetry(supabaseAdmin(), {
          accountId,
          broadcastId,
        })

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status })
    }

    return NextResponse.json(result)
  } catch (err) {
    console.error('[api/broadcasts/auto-retry] error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to update auto-retry' },
      { status: 500 },
    )
  }
}
