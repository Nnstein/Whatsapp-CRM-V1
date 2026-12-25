import type { SupabaseClient } from '@supabase/supabase-js'
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  isRecipientNotAllowedError,
  phoneVariants,
  sanitizePhoneForMeta,
} from '@/lib/whatsapp/phone-utils'
import { getBroadcastEligibility } from '@/lib/whatsapp/broadcast-eligibility'
import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard'
import { validateTemplateSendReadiness } from '@/lib/whatsapp/template-definition'
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder'
import {
  isMediaHeaderType,
  parsePersistedBroadcastMeta,
  resolveOrderedBodyValues,
} from '@/lib/broadcasts/composer'
import type { Contact } from '@/types'

export const AUTO_RETRY_ERROR_CODE = '131049'
export const AUTO_RETRY_MIN_DAYS = 1
export const AUTO_RETRY_MAX_DAYS = 7
export const AUTO_RETRY_DEFAULT_DAYS = 3
export const RETRY_BACKOFF_HOURS = [24, 36, 48] as const
/** Atomic lease window so crashed workers auto-recover without double-sending. */
export const RETRY_CLAIM_LEASE_MS = 5 * 60 * 1000

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** Meta has paused all Marketing template delivery to US (+1) numbers. */
export function isUsPhoneNumber(phone: string): boolean {
  const digits = sanitizePhoneForMeta(phone)
  return digits.length === 11 && digits.startsWith('1')
}

export function clampAutoRetryDays(days?: number | null): number {
  if (typeof days !== 'number' || !Number.isFinite(days)) {
    return AUTO_RETRY_DEFAULT_DAYS
  }
  const rounded = Math.round(days)
  if (rounded < AUTO_RETRY_MIN_DAYS) return AUTO_RETRY_MIN_DAYS
  if (rounded > AUTO_RETRY_MAX_DAYS) return AUTO_RETRY_MAX_DAYS
  return rounded
}

export function computeAutoRetryDeadline(
  days?: number | null,
  from: Date = new Date(),
): string {
  return new Date(from.getTime() + clampAutoRetryDays(days) * DAY_MS).toISOString()
}

export function getRetryBackoffHours(retryCount: number): number {
  const idx = Math.min(Math.max(0, Math.floor(retryCount)), RETRY_BACKOFF_HOURS.length - 1)
  return RETRY_BACKOFF_HOURS[idx]
}

export function computeNextRetryAt(
  retryCount: number,
  now: Date,
  deadlineIso?: string | null,
): string | null {
  if (!deadlineIso) return null
  const deadlineMs = Date.parse(deadlineIso)
  if (!Number.isFinite(deadlineMs)) return null

  const candidateMs = now.getTime() + getRetryBackoffHours(retryCount) * HOUR_MS
  if (candidateMs > deadlineMs) return null
  return new Date(candidateMs).toISOString()
}

export interface ShouldScheduleRetryInput {
  failureCode: string | null
  autoRetryEnabled: boolean
  autoRetryUntil?: string | null
  retryCount?: number
  recipientPhone?: string | null
  now?: Date
}

export function shouldSchedule131049Retry(
  input: ShouldScheduleRetryInput,
): string | null {
  if (input.failureCode !== AUTO_RETRY_ERROR_CODE) return null
  if (!input.autoRetryEnabled) return null
  if (input.recipientPhone && isUsPhoneNumber(input.recipientPhone)) return null
  return computeNextRetryAt(
    input.retryCount ?? 0,
    input.now ?? new Date(),
    input.autoRetryUntil,
  )
}

export type BroadcastAutoRetryMutationResult =
  | {
      ok: true
      broadcastId: string
      auto_retry_131049: true
      auto_retry_until: string
      scheduledCount: number
      skippedUsCount: number
      skippedPastDeadlineCount: number
    }
  | {
      ok: true
      broadcastId: string
      auto_retry_131049: false
      auto_retry_until: null
    }
  | {
      ok: false
      status: 400 | 404 | 500
      error: string
    }

interface RecipientForScheduling {
  id: string
  retry_count?: number | null
  last_retry_at?: string | null
  sent_at?: string | null
  created_at?: string | null
  contact?: { phone?: string | null } | Array<{ phone?: string | null }> | null
}

function getContactPhone(row: RecipientForScheduling): string {
  const c = row.contact
  if (!c) return ''
  if (Array.isArray(c)) return c[0]?.phone ?? ''
  return c.phone ?? ''
}

export async function enableBroadcastAutoRetry(
  db: SupabaseClient,
  input: {
    accountId: string
    broadcastId: string
    days?: number | null
    until?: string | null
    now?: Date
  },
): Promise<BroadcastAutoRetryMutationResult> {
  const now = input.now ?? new Date()

  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select('id')
    .eq('id', input.broadcastId)
    .eq('account_id', input.accountId)
    .maybeSingle()

  if (bcError) {
    return { ok: false, status: 500, error: bcError.message }
  }
  if (!broadcast) {
    return { ok: false, status: 404, error: 'Broadcast not found' }
  }

  let deadlineIso: string
  if (typeof input.until === 'string' && input.until.trim()) {
    const parsedMs = Date.parse(input.until)
    if (!Number.isFinite(parsedMs)) {
      return { ok: false, status: 400, error: 'Invalid auto-retry deadline timestamp' }
    }
    if (parsedMs <= now.getTime()) {
      return { ok: false, status: 400, error: 'Auto-retry deadline must be in the future' }
    }
    if (parsedMs > now.getTime() + AUTO_RETRY_MAX_DAYS * DAY_MS) {
      return {
        ok: false,
        status: 400,
        error: `Auto-retry deadline cannot exceed ${AUTO_RETRY_MAX_DAYS} days from now`,
      }
    }
    deadlineIso = new Date(parsedMs).toISOString()
  } else {
    deadlineIso = computeAutoRetryDeadline(input.days, now)
  }

  const { error: updateErr } = await db
    .from('broadcasts')
    .update({
      auto_retry_131049: true,
      auto_retry_until: deadlineIso,
    })
    .eq('id', input.broadcastId)
    .eq('account_id', input.accountId)

  if (updateErr) {
    return { ok: false, status: 500, error: updateErr.message }
  }

  const { data: failedRows, error: rowsErr } = await db
    .from('broadcast_recipients')
    .select(
      'id, retry_count, last_retry_at, sent_at, created_at, contact:contacts!broadcast_recipients_contact_id_fkey(phone)',
    )
    .eq('broadcast_id', input.broadcastId)
    .eq('status', 'failed')
    .eq('failure_code', AUTO_RETRY_ERROR_CODE)

  if (rowsErr) {
    return { ok: false, status: 500, error: rowsErr.message }
  }

  const deadlineMs = Date.parse(deadlineIso)
  let scheduledCount = 0
  let skippedUsCount = 0
  let skippedPastDeadlineCount = 0

  for (const rawRow of (failedRows ?? []) as RecipientForScheduling[]) {
    const phone = getContactPhone(rawRow)
    if (phone && isUsPhoneNumber(phone)) {
      await db
        .from('broadcast_recipients')
        .update({ next_retry_at: null, retry_claimed_at: null })
        .eq('id', rawRow.id)
      skippedUsCount++
      continue
    }

    const lastAttemptRaw = rawRow.last_retry_at ?? rawRow.sent_at ?? rawRow.created_at
    const lastAttemptMs = lastAttemptRaw ? Date.parse(lastAttemptRaw) : NaN
    const backoffMs = getRetryBackoffHours(rawRow.retry_count ?? 0) * HOUR_MS
    const earliestMs = Number.isFinite(lastAttemptMs)
      ? Math.max(now.getTime(), lastAttemptMs + backoffMs)
      : now.getTime() + backoffMs

    if (earliestMs > deadlineMs) {
      await db
        .from('broadcast_recipients')
        .update({ next_retry_at: null, retry_claimed_at: null })
        .eq('id', rawRow.id)
      skippedPastDeadlineCount++
      continue
    }

    await db
      .from('broadcast_recipients')
      .update({
        next_retry_at: new Date(earliestMs).toISOString(),
        retry_claimed_at: null,
      })
      .eq('id', rawRow.id)
    scheduledCount++
  }

  return {
    ok: true,
    broadcastId: input.broadcastId,
    auto_retry_131049: true,
    auto_retry_until: deadlineIso,
    scheduledCount,
    skippedUsCount,
    skippedPastDeadlineCount,
  }
}

export async function disableBroadcastAutoRetry(
  db: SupabaseClient,
  input: { accountId: string; broadcastId: string },
): Promise<BroadcastAutoRetryMutationResult> {
  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select('id')
    .eq('id', input.broadcastId)
    .eq('account_id', input.accountId)
    .maybeSingle()

  if (bcError) {
    return { ok: false, status: 500, error: bcError.message }
  }
  if (!broadcast) {
    return { ok: false, status: 404, error: 'Broadcast not found' }
  }

  const { error: updateErr } = await db
    .from('broadcasts')
    .update({
      auto_retry_131049: false,
      auto_retry_until: null,
    })
    .eq('id', input.broadcastId)
    .eq('account_id', input.accountId)

  if (updateErr) {
    return { ok: false, status: 500, error: updateErr.message }
  }

  await db
    .from('broadcast_recipients')
    .update({ next_retry_at: null, retry_claimed_at: null })
    .eq('broadcast_id', input.broadcastId)

  return {
    ok: true,
    broadcastId: input.broadcastId,
    auto_retry_131049: false,
    auto_retry_until: null,
  }
}

export interface ProcessDueRetriesResult {
  processed: number
  retried: number
  failed: number
  skipped: number
  expired: number
}

interface DueRecipientRow {
  id: string
  broadcast_id: string
  contact_id: string | null
  retry_count: number | null
}

async function clearRetrySchedule(db: SupabaseClient, recipientId: string) {
  await db
    .from('broadcast_recipients')
    .update({ next_retry_at: null, retry_claimed_at: null })
    .eq('id', recipientId)
}

export async function processDueBroadcastRetries(
  db: SupabaseClient,
  options: { limit?: number; now?: Date } = {},
): Promise<ProcessDueRetriesResult> {
  const now = options.now ?? new Date()
  const nowIso = now.toISOString()
  const staleLeaseIso = new Date(now.getTime() - RETRY_CLAIM_LEASE_MS).toISOString()
  const limit = options.limit ?? 25

  const { data: candidates, error } = await db
    .from('broadcast_recipients')
    .select('id, broadcast_id, contact_id, retry_count')
    .eq('status', 'failed')
    .eq('failure_code', AUTO_RETRY_ERROR_CODE)
    .lte('next_retry_at', nowIso)
    .or(`retry_claimed_at.is.null,retry_claimed_at.lt.${staleLeaseIso}`)
    .order('next_retry_at', { ascending: true })
    .limit(limit)

  if (error || !candidates || candidates.length === 0) {
    if (error) {
      console.error('[broadcast-retry] failed to query due retries:', error.message)
    }
    return { processed: 0, retried: 0, failed: 0, skipped: 0, expired: 0 }
  }

  let processed = 0
  let retried = 0
  let failed = 0
  let skipped = 0
  let expired = 0

  for (const row of candidates as DueRecipientRow[]) {
    // Atomic lease claim so concurrent workers / VPS replicas never double-send.
    const { data: claimed } = await db
      .from('broadcast_recipients')
      .update({ retry_claimed_at: nowIso })
      .eq('id', row.id)
      .eq('status', 'failed')
      .eq('failure_code', AUTO_RETRY_ERROR_CODE)
      .lte('next_retry_at', nowIso)
      .or(`retry_claimed_at.is.null,retry_claimed_at.lt.${staleLeaseIso}`)
      .select('id')
      .maybeSingle()

    if (!claimed) continue
    processed++

    const currentRetryCount = row.retry_count ?? 0

    const { data: broadcast } = await db
      .from('broadcasts')
      .select(
        'id, account_id, whatsapp_config_id, template_name, template_language, template_variables, audience_filter, header_media_url, header_media_id, button_parameter_values, allow_service_recovery, auto_retry_131049, auto_retry_until, status, sent_at',
      )
      .eq('id', row.broadcast_id)
      .maybeSingle()

    if (
      !broadcast ||
      !broadcast.auto_retry_131049 ||
      !broadcast.auto_retry_until ||
      Date.parse(broadcast.auto_retry_until) < now.getTime()
    ) {
      await clearRetrySchedule(db, row.id)
      expired++
      continue
    }

    if (!row.contact_id) {
      await clearRetrySchedule(db, row.id)
      skipped++
      continue
    }

    const { data: contact } = await db
      .from('contacts')
      .select(
        'id, name, phone, email, company, marketing_opt_in, marketing_opt_out, unsubscribed_at, invalid_number, service_recovery',
      )
      .eq('id', row.contact_id)
      .eq('account_id', broadcast.account_id)
      .maybeSingle()

    if (!contact || !contact.phone || isUsPhoneNumber(contact.phone)) {
      await clearRetrySchedule(db, row.id)
      skipped++
      continue
    }

    const selectedLanguage = broadcast.template_language || 'en_US'
    const { data: rawTemplateRow } = await db
      .from('message_templates')
      .select('*')
      .eq('account_id', broadcast.account_id)
      .eq('name', broadcast.template_name)
      .eq('language', selectedLanguage)
      .maybeSingle()

    if (!isMessageTemplate(rawTemplateRow)) {
      await clearRetrySchedule(db, row.id)
      skipped++
      continue
    }

    const eligibility = getBroadcastEligibility(contact, {
      category: rawTemplateRow.category,
      allowServiceRecovery: broadcast.allow_service_recovery === true,
    })

    if (!eligibility.eligible) {
      await clearRetrySchedule(db, row.id)
      skipped++
      continue
    }

    let config: { phone_number_id: string; access_token: string } | null = null
    if (broadcast.whatsapp_config_id) {
      const { data } = await db
        .from('whatsapp_config')
        .select('phone_number_id, access_token')
        .eq('account_id', broadcast.account_id)
        .eq('id', broadcast.whatsapp_config_id)
        .maybeSingle()
      config = data
    }
    if (!config) {
      const { data } = await db
        .from('whatsapp_config')
        .select('phone_number_id, access_token')
        .eq('account_id', broadcast.account_id)
        .eq('is_default', true)
        .maybeSingle()
      config = data
    }
    if (!config) {
      const { data } = await db
        .from('whatsapp_config')
        .select('phone_number_id, access_token')
        .eq('account_id', broadcast.account_id)
        .limit(1)
        .maybeSingle()
      config = data
    }

    if (!config) {
      await db
        .from('broadcast_recipients')
        .update({
          retry_claimed_at: null,
          next_retry_at: null,
          error_message: 'WhatsApp configuration not found for retry',
        })
        .eq('id', row.id)
      failed++
      continue
    }

    const { data: customRows } = await db
      .from('contact_custom_values')
      .select('custom_field_id, value')
      .eq('contact_id', contact.id)

    const customMap = new Map<string, string>()
    for (const cv of (customRows ?? []) as Array<{ custom_field_id: string; value: string | null }>) {
      customMap.set(cv.custom_field_id, cv.value ?? '')
    }

    const meta = parsePersistedBroadcastMeta(
      broadcast.template_variables as Record<string, unknown> | null,
      broadcast.audience_filter as Record<string, unknown> | null,
    )
    const orderedBody = resolveOrderedBodyValues(
      rawTemplateRow,
      meta.bodyMappings,
      contact as Contact,
      customMap,
    )

    const hasMediaHeader = isMediaHeaderType(rawTemplateRow.header_type)
    const headerMediaUrl =
      meta.headerMediaUrl?.trim() ||
      (typeof broadcast.header_media_url === 'string'
        ? broadcast.header_media_url.trim()
        : '')
    const headerMediaId =
      typeof broadcast.header_media_id === 'string'
        ? broadcast.header_media_id.trim()
        : ''
    const headerText = meta.headerText?.trim() || ''
    const buttonParams =
      Object.keys(meta.buttonParams).length > 0
        ? meta.buttonParams
        : (broadcast.button_parameter_values as Record<number, string> | undefined) ?? {}

    const messageParams: SendTimeParams = {
      body: orderedBody,
      ...(hasMediaHeader && headerMediaUrl ? { headerMediaUrl } : {}),
      ...(hasMediaHeader && headerMediaId ? { headerMediaId } : {}),
      ...(rawTemplateRow.header_type === 'text' && headerText ? { headerText } : {}),
      ...(Object.keys(buttonParams).length > 0 ? { buttonParams } : {}),
    }

    try {
      validateTemplateSendReadiness(rawTemplateRow, selectedLanguage, messageParams)
    } catch (validationErr) {
      await db
        .from('broadcast_recipients')
        .update({
          retry_claimed_at: null,
          next_retry_at: null,
          error_message:
            validationErr instanceof Error
              ? validationErr.message
              : 'Template values are incomplete for retry',
        })
        .eq('id', row.id)
      failed++
      continue
    }

    const accessToken = decrypt(config.access_token)
    const sanitized = sanitizePhoneForMeta(contact.phone)
    const variants = phoneVariants(sanitized)
    let sentMessageId: string | null = null
    let lastError: string | null = null

    for (const variant of variants) {
      try {
        const result = await sendTemplateMessage({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: variant,
          templateName: broadcast.template_name,
          language: selectedLanguage,
          template: rawTemplateRow,
          messageParams,
          params: orderedBody,
        })
        sentMessageId = result.messageId
        lastError = null
        break
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unknown Meta API error'
        lastError = msg
        if (!isRecipientNotAllowedError(msg)) break
      }
    }

    const nextRetryCount = currentRetryCount + 1

    if (sentMessageId) {
      await db
        .from('broadcast_recipients')
        .update({
          status: 'sent',
          sent_at: nowIso,
          whatsapp_message_id: sentMessageId,
          failure_code: null,
          error_message: null,
          retry_count: nextRetryCount,
          last_retry_at: nowIso,
          next_retry_at: null,
          retry_claimed_at: null,
        })
        .eq('id', row.id)

      await db
        .from('contacts')
        .update({
          last_broadcast_id: broadcast.id,
          last_broadcast_template: broadcast.template_name,
          last_broadcast_at: nowIso,
          last_broadcast_recipient_id: row.id,
        })
        .eq('id', contact.id)
        .eq('account_id', broadcast.account_id)

      if (broadcast.status === 'failed') {
        await db
          .from('broadcasts')
          .update({
            status: 'sent',
            sent_at: broadcast.sent_at ?? nowIso,
          })
          .eq('id', broadcast.id)
      }

      retried++
    } else {
      const nextRetryAt = lastError?.includes(AUTO_RETRY_ERROR_CODE)
        ? computeNextRetryAt(nextRetryCount, now, broadcast.auto_retry_until)
        : null

      await db
        .from('broadcast_recipients')
        .update({
          retry_count: nextRetryCount,
          last_retry_at: nowIso,
          next_retry_at: nextRetryAt,
          retry_claimed_at: null,
          error_message: lastError ?? 'Retry failed',
        })
        .eq('id', row.id)

      failed++
    }
  }

  return { processed, retried, failed, skipped, expired }
}
