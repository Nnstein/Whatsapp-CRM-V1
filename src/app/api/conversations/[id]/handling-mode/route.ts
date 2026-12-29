import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { endRelaySession } from '@/lib/handoff/relay-service';

function supabaseAdmin() {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return null;
  }
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
  );
}

function bad(msg: string) {
  return NextResponse.json({ error: msg }, { status: 400 });
}

/**
 * PATCH /api/conversations/[id]/handling-mode
 *
 * Switch who is expected to reply to the customer: the AI bot ('ai')
 * or a human agent ('human').
 *
 *  - → 'human': the bot stands down (sticky until flipped back), and the
 *    thread is marked pending so the team picks it up.
 *  - → 'ai' (End Handoff / Return to AI): closes any open WhatsApp agent
 *    relay session (preserving conversation history), clears any agent
 *    assignment, marks pending handoff notifications read, resets status
 *    to 'open', re-enables auto-reply, and resets the reply budget so
 *    the next customer message reaches the AI immediately.
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const { supabase, accountId } = await getCurrentAccount();

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return bad('Invalid JSON body');
    }

    const mode = body.mode;
    if (mode !== 'ai' && mode !== 'human') {
      return bad("'mode' must be 'ai' or 'human'");
    }

    // Scope check — the conversation must belong to the caller's account.
    const { data: conv, error: fetchErr } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (fetchErr || !conv) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    let endedSessionId: string | null = null;
    if (mode === 'ai') {
      // Close any open WhatsApp agent relay session first so future customer
      // messages are never intercepted by the relay before reaching the AI.
      const admin = supabaseAdmin();
      if (admin) {
        try {
          const { data: sessionRow } = await admin
            .from('agent_relay_sessions')
            .select('id')
            .eq('account_id', accountId)
            .eq('conversation_id', id)
            .in('status', ['queued', 'awaiting_start', 'active'])
            .maybeSingle();

          if (sessionRow?.id) {
            endedSessionId = sessionRow.id as string;
            await endRelaySession({
              db: admin,
              sessionId: endedSessionId,
              reason: 'admin',
            });
          }

          // Mark unread handoff notifications for this conversation as read.
          await admin
            .from('notifications')
            .update({ read_at: new Date().toISOString() })
            .eq('account_id', accountId)
            .eq('conversation_id', id)
            .eq('type', 'conversation_handoff')
            .is('read_at', null);
        } catch (relayErr) {
          console.error('[handling-mode PATCH] relay cleanup error:', relayErr);
        }
      }
    }

    const update =
      mode === 'ai'
        ? {
            handling_mode: 'ai',
            ai_autoreply_disabled: false,
            ai_reply_count: 0,
            assigned_agent_id: null,
            status: 'open',
            updated_at: new Date().toISOString(),
          }
        : {
            handling_mode: 'human',
            ai_autoreply_disabled: true,
            status: 'pending',
            updated_at: new Date().toISOString(),
          };

    const { data: updated, error } = await supabase
      .from('conversations')
      .update(update)
      .eq('id', id)
      .select('id, handling_mode, assigned_agent_id, ai_reply_count, status')
      .single();

    if (error) {
      console.error('[handling-mode PATCH] update error:', error);
      return NextResponse.json({ error: 'Failed to update handling mode' }, { status: 500 });
    }

    return NextResponse.json({
      ok: true,
      conversation: updated,
      ended_session_id: endedSessionId,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
