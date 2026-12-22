import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  DEFAULT_HANDOFF_SETTINGS,
  isValidNotificationPhone,
  normalizeHandoffSettings,
  type HandoffDeliveryRecord,
  type HandoffMemberPhone,
} from '@/lib/handoff/settings';

function supabaseAdmin() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

/**
 * GET /api/account/handoff-settings
 * Returns account handoff configuration, team members + notification phones,
 * approved Meta templates, sample conversations for link testing, and recent
 * WhatsApp handoff delivery statuses.
 */
export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const admin = supabaseAdmin();

    // 1. Settings row (graceful fallback if migration 050 not yet applied)
    let settings = { ...DEFAULT_HANDOFF_SETTINGS };
    let settingsTableMissing = false;
    const { data: settingsRow, error: settingsErr } = await admin
      .from('account_handoff_settings')
      .select('*')
      .eq('account_id', ctx.account.id)
      .maybeSingle();

    if (settingsErr) {
      if (settingsErr.code === '42P01' || settingsErr.message?.includes('does not exist')) {
        settingsTableMissing = true;
      }
    } else if (settingsRow) {
      settings = normalizeHandoffSettings(settingsRow);
    }

    // 2. Members + notification_phone (falls back cleanly if column not yet added)
    let members: HandoffMemberPhone[] = [];
    const { data: memberRows, error: memberErr } = await admin
      .from('profiles')
      .select('user_id, full_name, email, account_role, notification_phone')
      .eq('account_id', ctx.account.id)
      .order('created_at', { ascending: true });

    if (memberErr && (memberErr.code === '42703' || memberErr.message?.includes('notification_phone'))) {
      const { data: fallbackRows } = await admin
        .from('profiles')
        .select('user_id, full_name, email, account_role')
        .eq('account_id', ctx.account.id)
        .order('created_at', { ascending: true });
      members = (fallbackRows ?? []).map((m) => ({
        user_id: m.user_id as string,
        full_name: (m.full_name as string) || (m.email as string) || 'Agent',
        email: (m.email as string | null) ?? null,
        account_role: (m.account_role as string) || 'agent',
        notification_phone: null,
      }));
    } else {
      members = (memberRows ?? []).map((m) => ({
        user_id: m.user_id as string,
        full_name: (m.full_name as string) || (m.email as string) || 'Agent',
        email: (m.email as string | null) ?? null,
        account_role: (m.account_role as string) || 'agent',
        notification_phone: (m.notification_phone as string | null) ?? null,
      }));
    }

    const memberNameById = new Map(members.map((m) => [m.user_id, m.full_name]));

    // 3. Approved templates + recent conversations for link testing
    const [tplRes, convRes] = await Promise.all([
      admin
        .from('message_templates')
        .select('id, name, language, category, status, body_text, buttons')
        .eq('account_id', ctx.account.id)
        .eq('status', 'APPROVED')
        .order('name', { ascending: true }),
      admin
        .from('conversations')
        .select('id, status, last_message_text, updated_at, contact:contacts(id, name, phone)')
        .eq('account_id', ctx.account.id)
        .order('updated_at', { ascending: false })
        .limit(10),
    ]);

    // 4. WhatsApp handoff delivery statuses (primary: agent_handoff_notifications; fallback: notifications)
    let deliveries: HandoffDeliveryRecord[] = [];
    const { data: waRows, error: waErr } = await admin
      .from('agent_handoff_notifications')
      .select('*')
      .eq('account_id', ctx.account.id)
      .order('created_at', { ascending: false })
      .limit(25);

    if (!waErr && Array.isArray(waRows) && waRows.length > 0) {
      deliveries = waRows.map((row) => ({
        id: row.id as string,
        conversation_id: (row.conversation_id as string | null) ?? null,
        agent_user_id: (row.agent_user_id as string | null) ?? null,
        agent_name: row.agent_user_id
          ? memberNameById.get(row.agent_user_id as string) ?? null
          : null,
        agent_phone: (row.agent_phone as string | null) ?? null,
        template_name: (row.template_name as string | null) ?? null,
        status: (row.status as HandoffDeliveryRecord['status']) ?? 'pending',
        whatsapp_message_id: (row.whatsapp_message_id as string | null) ?? null,
        error_message: (row.error_message as string | null) ?? null,
        summary_preview:
          (row.summary_text as string | null) ??
          (row.summary as string | null) ??
          null,
        created_at: row.created_at as string,
        source: 'whatsapp',
      }));
    } else {
      const { data: crmRows } = await admin
        .from('notifications')
        .select('id, conversation_id, user_id, title, body, created_at')
        .eq('account_id', ctx.account.id)
        .eq('type', 'conversation_handoff')
        .order('created_at', { ascending: false })
        .limit(15);

      deliveries = (crmRows ?? []).map((row) => ({
        id: row.id as string,
        conversation_id: (row.conversation_id as string | null) ?? null,
        agent_user_id: (row.user_id as string | null) ?? null,
        agent_name: row.user_id
          ? memberNameById.get(row.user_id as string) ?? null
          : null,
        agent_phone: null,
        template_name: null,
        status: 'delivered',
        whatsapp_message_id: null,
        error_message: null,
        summary_preview: (row.body as string | null) ?? (row.title as string | null),
        created_at: row.created_at as string,
        source: 'crm_fallback',
      }));
    }

    return NextResponse.json({
      settings,
      members,
      approved_templates: tplRes.data ?? [],
      recent_conversations: convRes.data ?? [],
      deliveries,
      migration_pending: settingsTableMissing,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * PUT /api/account/handoff-settings
 * Persists account handoff settings and per-agent notification WhatsApp phones.
 */
export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as {
      settings?: unknown;
      agent_phones?: Record<string, string>;
    } | null;

    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const normalized = normalizeHandoffSettings(body.settings);
    const admin = supabaseAdmin();

    // Validate all supplied agent phones before writing
    const phoneEntries = Object.entries(body.agent_phones ?? {});
    for (const [, phone] of phoneEntries) {
      if (typeof phone === 'string' && !isValidNotificationPhone(phone)) {
        return NextResponse.json(
          { error: `Invalid WhatsApp phone number: ${phone}. Use E.164 format (e.g. +96550001234).` },
          { status: 400 },
        );
      }
    }

    const { error: upsertErr } = await admin
      .from('account_handoff_settings')
      .upsert(
        {
          account_id: ctx.account.id,
          whatsapp_notifications_enabled: normalized.whatsapp_notifications_enabled,
          default_agent_id: normalized.default_agent_id,
          notification_template_name: normalized.notification_template_name,
          notification_template_language: normalized.notification_template_language,
          language_assignments: normalized.language_assignments,
          topic_assignments: normalized.topic_assignments,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id' },
      );

    if (upsertErr) {
      return NextResponse.json(
        { error: `Failed to save handoff settings: ${upsertErr.message}` },
        { status: 500 },
      );
    }

    // Update each account member's notification_phone
    for (const [userId, rawPhone] of phoneEntries) {
      const cleaned = typeof rawPhone === 'string' ? rawPhone.trim() : '';
      const { error: phoneErr } = await admin
        .from('profiles')
        .update({ notification_phone: cleaned || null })
        .eq('account_id', ctx.account.id)
        .eq('user_id', userId);

      if (phoneErr && phoneErr.code !== '42703') {
        return NextResponse.json(
          { error: `Failed to update agent phone: ${phoneErr.message}` },
          { status: 500 },
        );
      }
    }

    return NextResponse.json({ ok: true, settings: normalized });
  } catch (err) {
    return toErrorResponse(err);
  }
}
