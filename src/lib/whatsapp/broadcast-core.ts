// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast and fan out afterwards (in `after()`):
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending'), return a plan.
//   deliverBroadcast() — send each recipient's template via Meta
//                        (phone-variant retry), stamp each recipient
//                        row + the aggregate counts, finalize status.
//
// Recipient rows carry `whatsapp_message_id`, so the inbound webhook's
// status handler (which matches on that column) updates delivered/read
// for API broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { sendTemplateMessage } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard';
import { validateTemplateSendReadiness } from '@/lib/whatsapp/template-definition';
import { getBroadcastEligibility } from '@/lib/whatsapp/broadcast-eligibility';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  whatsappConfigId?: string | null;
  phoneNumberId?: string | null;
  idempotencyKey?: string | null;
  headerMediaUrl?: string | null;
  headerMediaId?: string | null;
  buttonParams?: Record<number, string>;
  defaultReplyRoute?: Record<string, unknown> | null;
  audienceFilter?: Record<string, unknown> | null;
  allowServiceRecovery?: boolean;
  recipients: BroadcastRecipientInput[];
}

interface PlannedRecipient {
  recipientRowId: string;
  contactId: string;
  phone: string;
  params: string[];
  messageParams: SendTimeParams;
  contactLanguage?: string | null;
}

export interface BroadcastPlan {
  accountId: string;
  broadcastId: string;
  whatsappConfigId: string;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  planned: PlannedRecipient[];
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
  duplicate?: boolean;
}

const MAX_RECIPIENTS = 1000;

/**
 * Validate + persist a broadcast, resolving each recipient to a
 * contact. Returns a plan for {@link deliverBroadcast}. Throws
 * {@link BroadcastError} on bad input / missing config / a malformed
 * template / a DB failure — nothing is sent in this phase.
 */
export async function createBroadcast(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<BroadcastPlan> {
  const { name, templateName, recipients, whatsappConfigId, phoneNumberId } = params;
  const templateLanguage = params.templateLanguage || 'en_US';

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  const idempotencyKey = params.idempotencyKey?.trim() || null;
  if (idempotencyKey) {
    const { data: existing, error } = await db
      .from('broadcasts')
      .select('id, whatsapp_config_id, template_name, template_language')
      .eq('account_id', accountId)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();
    if (error) {
      throw new BroadcastError('internal', 'Failed to check broadcast idempotency key', 500);
    }
    if (existing) {
      return {
        accountId,
        broadcastId: existing.id,
        whatsappConfigId: existing.whatsapp_config_id,
        templateName: existing.template_name,
        templateLanguage: existing.template_language,
        phoneNumberId: '',
        accessToken: '',
        templateRow: null,
        planned: [],
        rejected: 0,
        duplicate: true,
      };
    }
  }

  // Config (fail fast + provides the audit trail owner already resolved
  // by the caller). Meta send needs phone_number_id + decrypted token.
  const targetConfigId = whatsappConfigId || phoneNumberId;
  let config: { id: string; phone_number_id: string; access_token: string } | null = null;
  if (targetConfigId) {
    const { data } = await db
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .or(`id.eq.${targetConfigId},phone_number_id.eq.${targetConfigId}`)
      .maybeSingle();
    config = data;
  }
  if (!config) {
    const { data: defaultConfig } = await db
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .eq('is_default', true)
      .maybeSingle();
    config = defaultConfig;
  }
  if (!config) {
    const { data: fallbackConfig } = await db
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .limit(1)
      .maybeSingle();
    config = fallbackConfig;
  }

  if (!config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const accessToken = decrypt(config.access_token);

  // Template row (once) for header/button components; guard a
  // malformed local row rather than N identical opaque failures.
  const { data: rawTemplateRow, error: templateError } = await db
    .from('message_templates')
    .select('*')
    .eq('account_id', accountId)
    .eq('name', templateName)
    .eq('language', templateLanguage)
    .maybeSingle();

  if (templateError) {
    throw new BroadcastError('internal', 'Failed to load the selected template', 500);
  }
  if (!rawTemplateRow) {
    throw new BroadcastError(
      'template_not_found',
      `Template ${templateName} (${templateLanguage}) was not found. Sync it from Meta before broadcasting.`,
      400,
    );
  }
  if (!isMessageTemplate(rawTemplateRow)) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }
  const templateRow = (rawTemplateRow as MessageTemplate | null) ?? null;
  if (!templateRow) {
    throw new BroadcastError('template_not_found', 'Selected template was not found', 400);
  }

  const resolved: {
    contactId: string;
    phone: string;
    contactLanguage?: string | null;
    params: string[];
    messageParams: SendTimeParams;
  }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const sanitized = sanitizePhoneForMeta(typeof r.to === 'string' ? r.to : '');
    if (!isValidE164(sanitized)) {
      rejected++;
      continue;
    }
    const bodyParams = Array.isArray(r.params)
      ? r.params.filter((p): p is string => typeof p === 'string')
      : [];
    const messageParams: SendTimeParams = {
      body: bodyParams,
      ...(params.headerMediaUrl ? { headerMediaUrl: params.headerMediaUrl } : {}),
      ...(params.headerMediaId ? { headerMediaId: params.headerMediaId } : {}),
      ...(params.buttonParams ? { buttonParams: params.buttonParams } : {}),
    };
    try {
      validateTemplateSendReadiness(templateRow, templateLanguage, messageParams);
    } catch (error) {
      throw new BroadcastError(
        'template_invalid',
        error instanceof Error ? error.message : 'Template values are incomplete',
        400,
      );
    }
    const { id, language } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: sanitized,
    });
    resolved.push({
      contactId: id,
      phone: sanitized,
      contactLanguage: language,
      params: bodyParams,
      messageParams,
    });
  }

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const deduped = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  let eligible = deduped;
  if (deduped.length > 0) {
    const { data: contactRows, error: contactError } = await db
      .from('contacts')
      .select('id, marketing_opt_in, marketing_opt_out, unsubscribed_at, invalid_number, service_recovery')
      .eq('account_id', accountId)
      .in('id', deduped.map((recipient) => recipient.contactId));
    if (contactError) {
      throw new BroadcastError('internal', 'Failed to verify recipient marketing consent', 500);
    }
    const contactsById = new Map((contactRows ?? []).map((contact) => [contact.id, contact]));
    eligible = deduped.filter((recipient) => {
      const contact = contactsById.get(recipient.contactId);
      if (!contact) return false;
      return getBroadcastEligibility(contact, {
        category: templateRow.category,
        allowServiceRecovery: params.allowServiceRecovery,
      }).eligible;
    });
    rejected += deduped.length - eligible.length;
  }

  if (eligible.length === 0) {
    throw new BroadcastError(
      'no_eligible_recipients',
      'No recipients had a valid E.164 phone number and the required marketing consent',
      400
    );
  }

  // Persist the broadcast + its recipients. The count columns
  // (sent/delivered/read/replied/failed) are owned by the DB aggregate
  // trigger (migrations 003/005) and derived purely from
  // broadcast_recipients rows — we deliberately do NOT seed them here
  // (a manual value would be clobbered by the trigger on the first
  // recipient change). `rejected` phones have no recipient row, so they
  // are reported to the caller in the POST response, not in these
  // persisted counts.
  const { data: broadcast, error: bErr } = await db
    .from('broadcasts')
    .insert({
      account_id: accountId,
      whatsapp_config_id: config.id,
      user_id: auditUserId,
      name: name || `API broadcast (${templateName})`,
      template_name: templateName,
      template_language: templateLanguage,
      template_id: templateRow.id,
      idempotency_key: idempotencyKey,
      header_media_url: params.headerMediaUrl ?? null,
      body_parameter_values: Object.fromEntries(eligible.map((recipient) => [recipient.contactId, recipient.params])),
      button_parameter_values: params.buttonParams ?? {},
      default_reply_route: params.defaultReplyRoute ?? null,
      audience_filter: params.audienceFilter ?? null,
      status: 'sending',
      total_recipients: eligible.length,
    })
    .select('id')
    .single();
  if (bErr || !broadcast) {
    console.error('[broadcast-core] create broadcast error:', bErr);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }

  const { data: recipientRows, error: rErr } = await db
    .from('broadcast_recipients')
    .insert(
      eligible.map((r) => ({
        broadcast_id: broadcast.id,
        contact_id: r.contactId,
        status: 'pending' as const,
      }))
    )
    .select('id, contact_id');
  if (rErr || !recipientRows) {
    console.error('[broadcast-core] create recipients error:', rErr);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }

  // Pair each inserted recipient row back to its phone/params by
  // contact_id — unambiguous now that duplicates are collapsed.
  const byContact = new Map(eligible.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = recipientRows.map((row) => {
    const r = byContact.get(row.contact_id as string)!;
    return {
      recipientRowId: row.id as string,
      contactId: row.contact_id as string,
      phone: r.phone,
      params: r.params,
      messageParams: r.messageParams,
      contactLanguage: r.contactLanguage,
    };
  });

  return {
    accountId,
    broadcastId: broadcast.id,
    whatsappConfigId: config.id,
    templateName,
    templateLanguage,
    phoneNumberId: config.phone_number_id,
    accessToken,
    templateRow,
    planned,
    rejected,
  };
}

export interface BroadcastDeliveryPersistenceInput {
  accountId: string;
  broadcastId: string;
  recipientRowId: string;
  contactId: string;
  templateName: string;
  delivery:
    | { status: 'sent'; whatsappMessageId: string; sentAt?: string }
    | { status: 'failed'; errorMessage: string; failureCode?: string };
}

/** Persist delivery once for both public-API and dashboard broadcasts. */
export async function persistBroadcastDelivery(
  db: SupabaseClient,
  input: BroadcastDeliveryPersistenceInput,
): Promise<void> {
  if (input.delivery.status === 'sent') {
    const sentAt = input.delivery.sentAt ?? new Date().toISOString();
    await db.from('broadcast_recipients').update({
      status: 'sent',
      sent_at: sentAt,
      whatsapp_message_id: input.delivery.whatsappMessageId,
      failure_code: null,
      error_message: null,
    }).eq('id', input.recipientRowId);
    await db.from('contacts').update({
      last_broadcast_id: input.broadcastId,
      last_broadcast_template: input.templateName,
      last_broadcast_at: sentAt,
      last_broadcast_recipient_id: input.recipientRowId,
    }).eq('id', input.contactId).eq('account_id', input.accountId);
    return;
  }

  await db.from('broadcast_recipients').update({
    status: 'failed',
    failure_code: input.delivery.failureCode ?? 'META_SEND_FAILED',
    error_message: input.delivery.errorMessage,
  }).eq('id', input.recipientRowId);
}

/**
 * Fan out a {@link BroadcastPlan}: send each recipient's template
 * (phone-variant retry) and stamp its `broadcast_recipients` row.
 * Best-effort per recipient — one failure never aborts the rest.
 * Designed to run inside `after()`.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * below advances them automatically, and later Meta delivery/read
 * webhooks keep advancing them. We therefore never write those columns
 * here — only the terminal `status` — otherwise a manual value would
 * race and clobber the trigger-maintained counts.
 */
export async function deliverBroadcast(
  db: SupabaseClient,
  plan: BroadcastPlan
): Promise<void> {
  if (plan.duplicate) return;
  let sentCount = 0;

  for (const recipient of plan.planned) {
    const variants = phoneVariants(recipient.phone);
    let sentMessageId: string | null = null;
    let lastError: string | null = null;

    // The approved template language selected for this broadcast is authoritative.
    // Contact language preferences are stored for attribution, not silently
    // substituted with a different template variant during delivery.
    const targetLanguage = plan.templateLanguage;

    for (const variant of variants) {
      try {
        const result = await sendTemplateMessage({
          phoneNumberId: plan.phoneNumberId,
          accessToken: plan.accessToken,
          to: variant,
          templateName: plan.templateName,
          language: targetLanguage,
          template: plan.templateRow ?? undefined,
          params: recipient.params,
          messageParams: recipient.messageParams,
        });
        sentMessageId = result.messageId;
        lastError = null;
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        lastError = message;
        // Only a "recipient not allowed" error is worth another variant.
        if (!isRecipientNotAllowedError(message)) break;
      }
    }

    if (sentMessageId) sentCount++;
    await persistBroadcastDelivery(db, {
      accountId: plan.accountId,
      broadcastId: plan.broadcastId,
      recipientRowId: recipient.recipientRowId,
      contactId: recipient.contactId,
      templateName: plan.templateName,
      delivery: sentMessageId
        ? { status: 'sent', whatsappMessageId: sentMessageId }
        : { status: 'failed', errorMessage: lastError || 'Unknown error' },
    });
  }

  // Terminal status only — counts are trigger-owned (see the note
  // above). If nothing sent, the broadcast failed outright; a partial
  // send is still 'sent' (per-recipient failures show in failed_count).
  await db
    .from('broadcasts')
    .update({
      status: sentCount > 0 ? 'sent' : 'failed',
      sent_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', plan.broadcastId);
}
