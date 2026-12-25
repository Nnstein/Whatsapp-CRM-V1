import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { processDueBroadcastRetries } from '@/lib/whatsapp/broadcast-retry'

/**
 * Optional host-agnostic HTTP trigger for processing due 131049 broadcast retries.
 * Protected by `x-cron-secret` matching `AUTOMATION_CRON_SECRET` — useful for
 * Linux crontab, Supabase pg_cron, or serverless hosts when
 * `DISABLE_INTERNAL_SCHEDULER=true` is set.
 */
async function handleCron(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret')
  if (supplied !== expected) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const result = await processDueBroadcastRetries(supabaseAdmin())
    return NextResponse.json({ ok: true, ...result })
  } catch (err) {
    console.error('[broadcasts/cron] failed:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Retry cron failed' },
      { status: 500 },
    )
  }
}

export async function GET(request: Request) {
  return handleCron(request)
}

export async function POST(request: Request) {
  return handleCron(request)
}
