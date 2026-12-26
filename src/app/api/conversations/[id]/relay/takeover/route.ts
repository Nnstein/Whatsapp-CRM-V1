import { NextResponse } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { endRelaySession } from '@/lib/handoff/relay-service'

function supabaseAdmin() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
}

/**
 * POST /api/conversations/[id]/relay/takeover
 * Ends the conversation's open WhatsApp relay session, notifies the agent if
 * the session occupied them (silent for queued), promotes the next queued
 * customer, and keeps the conversation human-owned assigned to the caller.
 */
export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params
    const { supabase, accountId, userId } = await requireRole('agent')

    const { data: conv, error: convErr } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()

    if (convErr || !conv) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 },
      )
    }

    const admin = supabaseAdmin()
    const { data: sessionRow } = await admin
      .from('agent_relay_sessions')
      .select('id')
      .eq('account_id', accountId)
      .eq('conversation_id', id)
      .in('status', ['queued', 'awaiting_start', 'active'])
      .maybeSingle()

    if (!sessionRow?.id) {
      return NextResponse.json(
        { error: 'No open relay session found for this conversation' },
        { status: 404 },
      )
    }

    await endRelaySession({
      db: admin,
      sessionId: sessionRow.id as string,
      reason: 'taken_over',
      takeoverUserId: userId,
    })

    const { data: updated } = await admin
      .from('conversations')
      .select('id, handling_mode, assigned_agent_id, status')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()

    return NextResponse.json({
      ok: true,
      ended_session_id: sessionRow.id,
      conversation: updated ?? {
        id,
        handling_mode: 'human',
        assigned_agent_id: userId,
        status: 'open',
      },
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
