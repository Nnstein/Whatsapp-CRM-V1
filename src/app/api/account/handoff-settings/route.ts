import { NextResponse } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  DEFAULT_HANDOFF_SETTINGS,
  isValidNotificationPhone,
  normalizeHandoffSettings,
  type HandoffMemberPhone,
} from '@/lib/handoff/settings'
import {
  RELAY_TEMPLATE_LANGUAGE,
  RELAY_TEMPLATE_NAME,
} from '@/lib/handoff/relay-types'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

function supabaseAdmin() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
}

/**
 * GET /api/account/handoff-settings
 * Returns account relay settings, team members + notification phones, and the
 * real Meta status/category of Prima's fixed `prima_agent_relay` template.
 */
export async function GET() {
  try {
    const ctx = await requireRole('admin')
    const admin = supabaseAdmin()

    // 1. Settings row
    let settings = { ...DEFAULT_HANDOFF_SETTINGS }
    let migrationPending = false
    const { data: settingsRow, error: settingsErr } = await admin
      .from('account_handoff_settings')
      .select('*')
      .eq('account_id', ctx.account.id)
      .maybeSingle()

    if (settingsErr) {
      if (
        settingsErr.code === '42P01' ||
        settingsErr.message?.includes('does not exist')
      ) {
        migrationPending = true
      }
    } else if (settingsRow) {
      settings = normalizeHandoffSettings(settingsRow)
    }

    // Check migration 054 table presence cleanly
    if (!migrationPending) {
      const { error: relayErr } = await admin
        .from('agent_relay_sessions')
        .select('id')
        .eq('account_id', ctx.account.id)
        .limit(1)
      if (
        relayErr &&
        (relayErr.code === '42P01' ||
          relayErr.message?.includes('does not exist'))
      ) {
        migrationPending = true
      }
    }

    // 2. Members + notification_phone
    let members: HandoffMemberPhone[] = []
    const { data: memberRows, error: memberErr } = await admin
      .from('profiles')
      .select('user_id, full_name, email, account_role, notification_phone')
      .eq('account_id', ctx.account.id)
      .order('created_at', { ascending: true })

    if (
      memberErr &&
      (memberErr.code === '42703' ||
        memberErr.message?.includes('notification_phone'))
    ) {
      const { data: fallbackRows } = await admin
        .from('profiles')
        .select('user_id, full_name, email, account_role')
        .eq('account_id', ctx.account.id)
        .order('created_at', { ascending: true })
      members = (fallbackRows ?? []).map((m) => ({
        user_id: m.user_id as string,
        full_name: (m.full_name as string) || (m.email as string) || 'Agent',
        email: (m.email as string | null) ?? null,
        account_role: (m.account_role as string) || 'agent',
        notification_phone: null,
      }))
    } else {
      members = (memberRows ?? []).map((m) => ({
        user_id: m.user_id as string,
        full_name: (m.full_name as string) || (m.email as string) || 'Agent',
        email: (m.email as string | null) ?? null,
        account_role: (m.account_role as string) || 'agent',
        notification_phone: (m.notification_phone as string | null) ?? null,
      }))
    }

    // 3. Fixed prima_agent_relay template status (real Meta status & category)
    const { data: tplRow } = await admin
      .from('message_templates')
      .select('name, language, status, category, rejection_reason')
      .eq('account_id', ctx.account.id)
      .eq('name', RELAY_TEMPLATE_NAME)
      .eq('language', RELAY_TEMPLATE_LANGUAGE)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    return NextResponse.json({
      settings,
      members,
      relay_template: tplRow
        ? {
            name: tplRow.name as string,
            language: tplRow.language as string,
            status: tplRow.status as string,
            category: tplRow.category as string,
            rejection_reason: (tplRow.rejection_reason as string | null) ?? null,
          }
        : null,
      migration_pending: migrationPending,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * PUT /api/account/handoff-settings
 * Persists account handoff settings and per-agent WhatsApp numbers.
 */
export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin')
    const body = (await request.json().catch(() => null)) as {
      settings?: unknown
      agent_phones?: Record<string, string>
    } | null

    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'Invalid request body' },
        { status: 400 },
      )
    }

    const normalized = normalizeHandoffSettings(body.settings)
    const admin = supabaseAdmin()

    const phoneEntries = Object.entries(body.agent_phones ?? {})
    for (const [, phone] of phoneEntries) {
      if (typeof phone === 'string' && !isValidNotificationPhone(phone)) {
        return NextResponse.json(
          {
            error: `Invalid WhatsApp phone number: ${phone}. Use E.164 format (e.g. +96550001234).`,
          },
          { status: 400 },
        )
      }
    }

    // Reject duplicate normalized agent numbers within the account before writing
    // (comparing submitted entries against each other and existing stored numbers).
    if (phoneEntries.length > 0) {
      const { data: existingProfiles, error: profilesErr } = await admin
        .from('profiles')
        .select('user_id, notification_phone')
        .eq('account_id', ctx.account.id)

      if (profilesErr && profilesErr.code !== '42703') {
        return NextResponse.json(
          { error: `Failed to validate agent phones: ${profilesErr.message}` },
          { status: 500 },
        )
      }

      const finalPhoneByUser = new Map<string, string>()
      for (const row of (existingProfiles ?? []) as Array<{
        user_id: string
        notification_phone?: string | null
      }>) {
        const normalized = normalizePhone(row.notification_phone ?? '')
        if (normalized) finalPhoneByUser.set(row.user_id, normalized)
      }

      for (const [userId, rawPhone] of phoneEntries) {
        const normalized =
          typeof rawPhone === 'string' ? normalizePhone(rawPhone) : ''
        if (normalized) finalPhoneByUser.set(userId, normalized)
        else finalPhoneByUser.delete(userId)
      }

      const seenPhones = new Map<string, string>()
      for (const [userId, normalized] of finalPhoneByUser.entries()) {
        if (seenPhones.has(normalized)) {
          return NextResponse.json(
            {
              error:
                'Duplicate WhatsApp phone number: each agent must have a unique WhatsApp number.',
            },
            { status: 400 },
          )
        }
        seenPhones.set(normalized, userId)
      }
    }

    const { error: upsertErr } = await admin
      .from('account_handoff_settings')
      .upsert(
        {
          account_id: ctx.account.id,
          whatsapp_notifications_enabled:
            normalized.whatsapp_notifications_enabled,
          default_agent_id: normalized.default_agent_id,
          notification_template_name: RELAY_TEMPLATE_NAME,
          notification_template_language: RELAY_TEMPLATE_LANGUAGE,
          language_assignments: normalized.language_assignments,
          topic_assignments: normalized.topic_assignments,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id' },
      )

    if (upsertErr) {
      return NextResponse.json(
        { error: `Failed to save handoff settings: ${upsertErr.message}` },
        { status: 500 },
      )
    }

    for (const [userId, rawPhone] of phoneEntries) {
      const cleaned = typeof rawPhone === 'string' ? rawPhone.trim() : ''
      const { error: phoneErr } = await admin
        .from('profiles')
        .update({ notification_phone: cleaned || null })
        .eq('account_id', ctx.account.id)
        .eq('user_id', userId)

      if (phoneErr && phoneErr.code !== '42703') {
        if (phoneErr.code === '23505') {
          return NextResponse.json(
            {
              error:
                'Duplicate WhatsApp phone number: each agent must have a unique WhatsApp number.',
            },
            { status: 400 },
          )
        }
        return NextResponse.json(
          { error: `Failed to update agent phone: ${phoneErr.message}` },
          { status: 500 },
        )
      }
    }

    return NextResponse.json({ ok: true, settings: normalized })
  } catch (err) {
    return toErrorResponse(err)
  }
}
