import { NextResponse } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  RELAY_TEMPLATE_LANGUAGE,
  RELAY_TEMPLATE_NAME,
  RELAY_TEMPLATE_PAYLOAD,
} from '@/lib/handoff/relay-types'
import { decrypt } from '@/lib/whatsapp/encryption'
import { submitMessageTemplate } from '@/lib/whatsapp/meta-api'
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components'
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize'
import { validateTemplatePayload } from '@/lib/whatsapp/template-validators'

function supabaseAdmin() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
}

/**
 * POST /api/account/handoff-settings/template
 * Submits Prima's fixed `prima_agent_relay` template (en, UTILITY, Start chat
 * quick-reply button) to Meta and persists its local row.
 */
export async function POST() {
  try {
    const ctx = await requireRole('admin')
    const admin = supabaseAdmin()

    validateTemplatePayload(RELAY_TEMPLATE_PAYLOAD)

    const dryRun =
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === 'true' ||
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === '1'

    let metaTemplateId: string
    let metaStatus: string

    if (dryRun) {
      metaTemplateId = `dry-run-${crypto.randomUUID()}`
      metaStatus = 'PENDING'
    } else {
      let { data: config } = await admin
        .from('whatsapp_config')
        .select('waba_id, access_token')
        .eq('account_id', ctx.account.id)
        .eq('is_default', true)
        .maybeSingle()

      if (!config) {
        const fallback = await admin
          .from('whatsapp_config')
          .select('waba_id, access_token')
          .eq('account_id', ctx.account.id)
          .limit(1)
          .maybeSingle()
        config = fallback.data
      }

      if (!config?.waba_id || !config?.access_token) {
        return NextResponse.json(
          {
            error:
              'WhatsApp Business Account (WABA) ID is missing. Connect WhatsApp in Settings first.',
          },
          { status: 400 },
        )
      }

      const metaPayload = buildMetaTemplatePayload(RELAY_TEMPLATE_PAYLOAD)
      try {
        const meta = await submitMessageTemplate({
          wabaId: config.waba_id as string,
          accessToken: decrypt(config.access_token as string),
          payload: metaPayload,
        })
        metaTemplateId = meta.id
        metaStatus = meta.status
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Meta template submit failed.'
        const isRateLimit = /\b429\b/.test(message)
        return NextResponse.json(
          {
            error: isRateLimit
              ? 'Meta rate limit hit (100 template creates per hour). Try again later.'
              : message,
          },
          { status: isRateLimit ? 429 : 502 },
        )
      }
    }

    const row = {
      account_id: ctx.account.id,
      user_id: ctx.userId,
      name: RELAY_TEMPLATE_NAME,
      category: RELAY_TEMPLATE_PAYLOAD.category,
      language: RELAY_TEMPLATE_LANGUAGE,
      header_type: null,
      header_content: null,
      header_media_url: null,
      header_handle: null,
      body_text: RELAY_TEMPLATE_PAYLOAD.body_text,
      footer_text: null,
      buttons: RELAY_TEMPLATE_PAYLOAD.buttons ?? null,
      sample_values: RELAY_TEMPLATE_PAYLOAD.sample_values ?? null,
      status: normalizeStatus(metaStatus),
      meta_template_id: metaTemplateId,
      submission_error: null,
      rejection_reason: null,
      last_submitted_at: new Date().toISOString(),
    }

    const { data: saved, error: upsertErr } = await admin
      .from('message_templates')
      .upsert(row, { onConflict: 'user_id,name,language' })
      .select('name, language, status, category, rejection_reason')
      .single()

    if (upsertErr) {
      return NextResponse.json(
        {
          error: `Submitted to Meta but failed to save locally: ${upsertErr.message}. Run "Sync from Meta" to recover.`,
        },
        { status: 500 },
      )
    }

    return NextResponse.json({
      ok: true,
      dry_run: dryRun,
      template: saved,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
