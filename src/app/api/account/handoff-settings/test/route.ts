import { NextResponse } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  isWindowOpen,
  RELAY_MESSAGES,
  RELAY_TEMPLATE_LANGUAGE,
  RELAY_TEMPLATE_NAME,
} from '@/lib/handoff/relay-types'
import { buildCompactTemplateSummary } from '@/lib/handoff/summary'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  sendTemplateMessage,
  sendTextMessage,
} from '@/lib/whatsapp/meta-api'
import { isValidE164, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils'
import type { MessageTemplate } from '@/types'

function supabaseAdmin() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
}

/**
 * POST /api/account/handoff-settings/test
 * Sends a test relay handoff message to the chosen agent WhatsApp number:
 * free-form text if the agent's 24h window is open, otherwise the approved
 * fixed `prima_agent_relay` template.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin')
    const body = (await request.json().catch(() => null)) as {
      agent_user_id?: string
      agent_phone?: string
    } | null

    const rawPhone = body?.agent_phone?.trim() ?? ''
    const sanitized = sanitizePhoneForMeta(rawPhone)
    if (!rawPhone || !isValidE164(sanitized)) {
      return NextResponse.json(
        {
          error:
            'Provide a valid E.164 agent WhatsApp number before sending a test.',
        },
        { status: 400 },
      )
    }

    const admin = supabaseAdmin()

    const { data: waCfg } = await admin
      .from('whatsapp_config')
      .select('id, phone_number_id, access_token')
      .eq('account_id', ctx.account.id)
      .order('is_default', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (!waCfg?.phone_number_id || !waCfg?.access_token) {
      return NextResponse.json(
        {
          error:
            'No connected WhatsApp Business number found for this workspace.',
        },
        { status: 400 },
      )
    }

    const { data: windowRow } = await admin
      .from('agent_whatsapp_windows')
      .select('window_expires_at')
      .eq('account_id', ctx.account.id)
      .eq('whatsapp_config_id', waCfg.id)
      .eq('agent_phone', sanitized)
      .maybeSingle()

    const windowOpen = isWindowOpen(
      (windowRow?.window_expires_at as string | null) ?? null,
    )

    if (windowOpen) {
      try {
        const sent = await sendTextMessage({
          phoneNumberId: waCfg.phone_number_id as string,
          accessToken: decrypt(waCfg.access_token as string),
          to: sanitized,
          text: `Test relay from Prima CRM\nCustomer: Test Customer\nTopic: Relay setup check\n\n${RELAY_MESSAGES.FREEFORM_FOOTER}`,
        })
        return NextResponse.json({
          ok: true,
          mode: 'freeform',
          whatsapp_message_id: sent.messageId,
        })
      } catch (err) {
        return NextResponse.json(
          {
            ok: false,
            error:
              err instanceof Error ? err.message : 'Meta API send failed',
          },
          { status: 502 },
        )
      }
    }

    const { data: templateRow } = await admin
      .from('message_templates')
      .select('*')
      .eq('account_id', ctx.account.id)
      .eq('name', RELAY_TEMPLATE_NAME)
      .eq('language', RELAY_TEMPLATE_LANGUAGE)
      .eq('status', 'APPROVED')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (!templateRow) {
      return NextResponse.json(
        {
          error: `The 24-hour window with ${rawPhone} is closed and approved template "${RELAY_TEMPLATE_NAME}" is not available yet. Create it above (or send a message from that phone to your business number first).`,
        },
        { status: 400 },
      )
    }

    const compact = buildCompactTemplateSummary({
      customerName: 'Test Customer',
      customerPhone: rawPhone,
      supportCategory: 'Relay check',
      selectedProduct: null,
    })

    try {
      const sent = await sendTemplateMessage({
        phoneNumberId: waCfg.phone_number_id as string,
        accessToken: decrypt(waCfg.access_token as string),
        to: sanitized,
        templateName: RELAY_TEMPLATE_NAME,
        language: RELAY_TEMPLATE_LANGUAGE,
        template: templateRow as MessageTemplate,
        params: [compact],
        messageParams: { body: [compact] },
      })
      return NextResponse.json({
        ok: true,
        mode: 'template',
        whatsapp_message_id: sent.messageId,
      })
    } catch (err) {
      return NextResponse.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : 'Meta API send failed',
        },
        { status: 502 },
      )
    }
  } catch (err) {
    return toErrorResponse(err)
  }
}
