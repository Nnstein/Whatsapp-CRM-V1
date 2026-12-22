import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder'
import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard'
import { validateTemplateSendReadiness } from '@/lib/whatsapp/template-definition'
import { getBroadcastEligibility } from '@/lib/whatsapp/broadcast-eligibility'
import { persistBroadcastDelivery } from '@/lib/whatsapp/broadcast-core'
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'

interface BroadcastResult {
  phone: string
  status: 'sent' | 'failed'
  whatsapp_message_id?: string
  error?: string
}

/**
 * Two input shapes are accepted:
 *
 *   NEW (preferred — supports per-recipient variable substitution):
 *     {
 *       recipients: Array<{ phone: string; params: string[] }>,
 *       template_name, template_language
 *     }
 *
 *   LEGACY (all phones receive the same params — kept so existing
 *   callers don't break):
 *     {
 *       phone_numbers: string[],
 *       template_params: string[],
 *       template_name, template_language
 *     }
 *
 * Previous implementation only supported the legacy shape, and the
 * sending hook was forced to ship every batch with `templateParams[0]`
 * — meaning every recipient got contact-0's personalization. The new
 * shape is what actually fixes that.
 */
interface NewRecipient {
  phone: string
  /** Body variable values, one per {{N}}. Legacy field. */
  params?: string[]
  /**
   * Structured per-send values (header text variable, media URL
   * override, URL/COPY_CODE button values). When set, takes
   * precedence over `params` for the body too — see
   * sendTemplateMessage for the merge rules.
   */
  messageParams?: SendTimeParams
}

export async function POST(request: Request) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    // Per-user broadcast budget. Note: this limits how often a user
    // can *start* a campaign, not how many messages go out inside
    // one — the fan-out loop below runs without additional gating.
    const limit = checkRateLimit(`broadcast:${user.id}`, RATE_LIMITS.broadcast)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    // Resolve the caller's account_id. whatsapp_config + templates
    // + broadcasts are all account-scoped post-multi-user, so the
    // old `.eq('user_id', user.id)` filters miss every row created
    // by a teammate.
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

    const body = await request.json()
    const {
      recipients: newRecipients,
      phone_numbers,
      template_name,
      template_language,
      template_params,
    } = body

    // Normalize to a list of {phone, params} regardless of shape.
    let recipients: NewRecipient[]
    if (Array.isArray(newRecipients) && newRecipients.length > 0) {
      recipients = newRecipients
    } else if (Array.isArray(phone_numbers) && phone_numbers.length > 0) {
      const shared: string[] = Array.isArray(template_params)
        ? template_params
        : []
      recipients = phone_numbers.map((phone: string) => ({
        phone,
        params: shared,
      }))
    } else {
      return NextResponse.json(
        {
          error:
            'Provide either `recipients` (preferred) or `phone_numbers` — must be a non-empty array',
        },
        { status: 400 }
      )
    }

    if (!template_name) {
      return NextResponse.json(
        { error: 'template_name is required' },
        { status: 400 }
      )
    }

    const dashboardBroadcastId = typeof body.broadcast_id === 'string'
      ? body.broadcast_id.trim()
      : ''
    const dashboardIdempotencyKey = typeof body.idempotency_key === 'string'
      ? body.idempotency_key.trim()
      : ''
    let dashboardBroadcast: {
      id: string
      idempotency_key: string | null
      template_name: string
    } | null = null
    if (dashboardBroadcastId || dashboardIdempotencyKey) {
      let query = supabase
        .from('broadcasts')
        .select('id, idempotency_key, template_name')
        .eq('account_id', accountId)
      query = dashboardBroadcastId
        ? query.eq('id', dashboardBroadcastId)
        : query.eq('idempotency_key', dashboardIdempotencyKey)
      const { data, error } = await query.maybeSingle()
      if (error) {
        return NextResponse.json({ error: 'Failed to reconcile the broadcast' }, { status: 500 })
      }
      if (!data) {
        return NextResponse.json({ error: 'Broadcast was not found for this account' }, { status: 404 })
      }
      if (dashboardBroadcastId && dashboardIdempotencyKey
        && data.idempotency_key !== dashboardIdempotencyKey) {
        return NextResponse.json({ error: 'Broadcast idempotency key does not match' }, { status: 409 })
      }
      if (data.template_name !== template_name) {
        return NextResponse.json({ error: 'Broadcast template does not match' }, { status: 400 })
      }
      dashboardBroadcast = data
    }

    const targetConfigId = body.whatsapp_config_id || body.phone_number_id
    let config: { phone_number_id: string; access_token: string } | null = null
    if (targetConfigId) {
      const { data } = await supabase
        .from('whatsapp_config')
        .select('*')
        .eq('account_id', accountId)
        .or(`id.eq.${targetConfigId},phone_number_id.eq.${targetConfigId}`)
        .maybeSingle()
      config = data
    }
    if (!config) {
      const { data: defaultConfig } = await supabase
        .from('whatsapp_config')
        .select('*')
        .eq('account_id', accountId)
        .eq('is_default', true)
        .maybeSingle()
      config = defaultConfig
    }
    if (!config) {
      const { data: fallbackConfig } = await supabase
        .from('whatsapp_config')
        .select('*')
        .eq('account_id', accountId)
        .limit(1)
        .maybeSingle()
      config = fallbackConfig
    }

    if (!config) {
      return NextResponse.json(
        {
          error:
            'WhatsApp not configured. Please set up your WhatsApp integration first.',
        },
        { status: 400 }
      )
    }

    const accessToken = decrypt(config.access_token)

    // Load the template row once so sendTemplateMessage can build
    // header + button components on each iteration. Loading inside
    // the loop would N+1 against Supabase for every recipient.
    // Guard against a malformed local row crashing every send in
    // the loop with the same opaque TypeError — fail loudly once.
    const selectedLanguage = template_language || 'en_US'
    const { data: rawTemplateRow, error: templateError } = await supabase
      .from('message_templates')
      .select('*')
      .eq('account_id', accountId)
      .eq('name', template_name)
      .eq('language', selectedLanguage)
      .maybeSingle()

    if (templateError) {
      return NextResponse.json({ error: 'Failed to load the selected template' }, { status: 500 })
    }
    if (!rawTemplateRow) {
      return NextResponse.json(
        { error: `Template ${template_name} (${selectedLanguage}) was not found. Sync it from Meta before broadcasting.` },
        { status: 400 },
      )
    }
    if (!isMessageTemplate(rawTemplateRow)) {
      return NextResponse.json(
        {
          error:
            'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
        },
        { status: 500 },
      )
    }
    const templateRow = rawTemplateRow ?? null

    const results: BroadcastResult[] = []
    let sentCount = 0
    let failedCount = 0

    for (const recipient of recipients) {
      const sanitized = sanitizePhoneForMeta(recipient.phone)

      if (!isValidE164(sanitized)) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: 'Invalid phone number format',
        })
        failedCount++
        continue
      }

      const messageParams = {
        ...(recipient.messageParams ?? {}),
        body: recipient.messageParams?.body ?? recipient.params ?? [],
      }
      try {
        validateTemplateSendReadiness(templateRow, selectedLanguage, messageParams)
      } catch (error) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: error instanceof Error ? error.message : 'Template values are incomplete',
        })
        failedCount++
        continue
      }

      const { data: contact, error: contactError } = await supabase
        .from('contacts')
        .select('id, marketing_opt_in, marketing_opt_out, unsubscribed_at, invalid_number, service_recovery')
        .eq('account_id', accountId)
        .eq('phone_normalized', sanitized)
        .maybeSingle()
      if (!contact || contactError) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: 'Recipient is not eligible for this broadcast: contact_not_found',
        })
        failedCount++
        continue
      }
      const eligibility = getBroadcastEligibility(contact, {
        category: templateRow.category,
        allowServiceRecovery: body.allow_service_recovery === true,
      })
      if (!eligibility.eligible) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: `Recipient is not eligible for this broadcast: ${eligibility.reason}`,
        })
        failedCount++
        continue
      }

      let dashboardRecipient: {
        id: string
        status: string
        whatsapp_message_id: string | null
      } | null = null
      if (dashboardBroadcast) {
        const { data: recipientRow, error: recipientError } = await supabase
          .from('broadcast_recipients')
          .select('id, status, whatsapp_message_id')
          .eq('broadcast_id', dashboardBroadcast.id)
          .eq('contact_id', contact.id)
          .maybeSingle()
        if (recipientError || !recipientRow) {
          results.push({
            phone: recipient.phone,
            status: 'failed',
            error: 'Broadcast recipient could not be reconciled',
          })
          failedCount++
          continue
        }
        dashboardRecipient = recipientRow
        if (['sent', 'delivered', 'read'].includes(recipientRow.status)) {
          results.push({
            phone: recipient.phone,
            status: 'sent',
            whatsapp_message_id: recipientRow.whatsapp_message_id ?? undefined,
          })
          sentCount++
          continue
        }
      }

      // Retry with phone variants on "not in allowed list" so numbers
      // that differ only in a trunk-prefix 0 still reach recipients.
      const variants = phoneVariants(sanitized)
      let sentMessageId: string | null = null
      let lastError: string | null = null

      for (const variant of variants) {
        try {
          const result = await sendTemplateMessage({
            phoneNumberId: config.phone_number_id,
            accessToken,
            to: variant,
            templateName: template_name,
            language: selectedLanguage,
            template: templateRow,
            messageParams,
            params: recipient.params ?? [],
          })
          sentMessageId = result.messageId
          lastError = null
          break
        } catch (error) {
          const errorMessage =
            error instanceof Error
              ? error.message
              : typeof error === 'string'
              ? error
              : error && typeof error === 'object' && 'message' in error
              ? String((error as { message: unknown }).message)
              : 'Unknown Meta API error';
          if (!isRecipientNotAllowedError(errorMessage)) {
            lastError = errorMessage;
            break;
          }
          lastError = errorMessage;
          // retry with next variant
        }
      }

      if (dashboardBroadcast && dashboardRecipient) {
        await persistBroadcastDelivery(supabase, {
          accountId,
          broadcastId: dashboardBroadcast.id,
          recipientRowId: dashboardRecipient.id,
          contactId: contact.id,
          templateName: template_name,
          delivery: sentMessageId
            ? { status: 'sent', whatsappMessageId: sentMessageId }
            : { status: 'failed', errorMessage: lastError || 'Unknown error' },
        })
      }

      if (sentMessageId) {
        results.push({
          phone: recipient.phone,
          status: 'sent',
          whatsapp_message_id: sentMessageId,
        })
        sentCount++
      } else {
        console.error(
          `Failed to send broadcast to ${recipient.phone}:`,
          lastError
        )
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: lastError || 'Unknown error',
        })
        failedCount++
      }
    }

    return NextResponse.json({
      success: true,
      total: recipients.length,
      sent: sentCount,
      failed: failedCount,
      results,
    })
  } catch (error) {
    console.error('Error in WhatsApp broadcast POST:', error)
    return NextResponse.json(
      { error: 'Failed to process broadcast' },
      { status: 500 }
    )
  }
}
