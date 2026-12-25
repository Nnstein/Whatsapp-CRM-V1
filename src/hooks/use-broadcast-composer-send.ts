'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import type { Contact } from '@/types';
import { sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils';
import type { BroadcastContactEligibility } from '@/lib/whatsapp/broadcast-eligibility';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import {
  isMediaHeaderType,
  resolveOrderedBodyValues,
  summarizeAudienceEligibility,
  validateBroadcastComposer,
  type BroadcastAudienceConfig,
  type BroadcastComposerState,
} from '@/lib/broadcasts/composer';

const SEND_BATCH_SIZE = 10;
const SEND_BATCH_DELAY_MS = 1000;
const INSERT_BATCH_SIZE = 200;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BroadcastApiResult {
  phone: string;
  status: 'sent' | 'failed';
  whatsapp_message_id?: string;
  error?: string;
  error_code?: string;
}

type CustomValueIndex = Map<string, Map<string, string>>;

async function fetchCustomValueIndex(
  supabase: ReturnType<typeof createClient>,
  contactIds: string[],
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  if (contactIds.length === 0) return index;

  const PAGE = 500;
  for (let i = 0; i < contactIds.length; i += PAGE) {
    const slice = contactIds.slice(i, i + PAGE);
    const { data } = await supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice);

    for (const row of data ?? []) {
      const bucket = index.get(row.contact_id) ?? new Map<string, string>();
      bucket.set(row.custom_field_id, row.value ?? '');
      index.set(row.contact_id, bucket);
    }
  }
  return index;
}

export async function fetchAudienceContacts(
  supabase: ReturnType<typeof createClient>,
  audience: BroadcastAudienceConfig,
  userId?: string,
  accountId?: string,
  upsertCsv = false,
): Promise<Array<Contact & BroadcastContactEligibility>> {
  let contacts: Array<Contact & BroadcastContactEligibility> = [];

  if (audience.type === 'all') {
    const { data, error } = await supabase.from('contacts').select('*');
    if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
    contacts = (data ?? []) as Array<Contact & BroadcastContactEligibility>;
  } else if (
    audience.type === 'tags' &&
    audience.tagIds &&
    audience.tagIds.length > 0
  ) {
    const { data: contactTags, error: tagError } = await supabase
      .from('contact_tags')
      .select('contact_id')
      .in('tag_id', audience.tagIds);
    if (tagError) throw new Error(`Failed to fetch contact tags: ${tagError.message}`);
    const uniqueIds = [...new Set((contactTags ?? []).map((ct) => ct.contact_id))];
    if (uniqueIds.length > 0) {
      const { data, error } = await supabase
        .from('contacts')
        .select('*')
        .in('id', uniqueIds);
      if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
      contacts = (data ?? []) as Array<Contact & BroadcastContactEligibility>;
    }
  } else if (
    audience.type === 'custom_field' &&
    audience.customField?.fieldId &&
    audience.customField.value
  ) {
    const { fieldId, operator, value } = audience.customField;
    let q = supabase
      .from('contact_custom_values')
      .select('contact_id')
      .eq('custom_field_id', fieldId);
    if (operator === 'is') q = q.eq('value', value);
    else if (operator === 'is_not') q = q.neq('value', value);
    else q = q.ilike('value', `%${value}%`);

    const { data: matches, error: matchErr } = await q;
    if (matchErr) throw new Error(`Custom-field filter failed: ${matchErr.message}`);
    const ids = [...new Set((matches ?? []).map((m) => m.contact_id))];
    if (ids.length > 0) {
      const { data, error } = await supabase
        .from('contacts')
        .select('*')
        .in('id', ids);
      if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
      contacts = (data ?? []) as Array<Contact & BroadcastContactEligibility>;
    }
  } else if (audience.type === 'csv' && audience.csvContacts?.length) {
    if (upsertCsv && userId && accountId) {
      const uniqueByNormalized = new Map<
        string,
        { phone: string; name?: string }
      >();
      for (const row of audience.csvContacts) {
        const clean = row.phone ? sanitizePhoneForMeta(row.phone.trim()) : '';
        if (clean) uniqueByNormalized.set(clean, { ...row, phone: row.phone.trim() });
      }
      const normalizedPhones = [...uniqueByNormalized.keys()];
      const { data: existing, error: lookupErr } = await supabase
        .from('contacts')
        .select('*')
        .eq('account_id', accountId)
        .in('phone_normalized', normalizedPhones);
      if (lookupErr) throw new Error(`Failed to look up CSV contacts: ${lookupErr.message}`);

      const byNormalized = new Map<string, Contact & BroadcastContactEligibility>();
      for (const c of (existing ?? []) as Array<Contact & BroadcastContactEligibility>) {
        if (c.phone) byNormalized.set(sanitizePhoneForMeta(c.phone), c);
      }

      const missing = normalizedPhones
        .filter((norm) => !byNormalized.has(norm))
        .map((norm) => {
          const row = uniqueByNormalized.get(norm)!;
          return {
            user_id: userId,
            account_id: accountId,
            phone: row.phone,
            name: row.name ?? null,
            marketing_opt_in: true,
          };
        });

      for (let i = 0; i < missing.length; i += INSERT_BATCH_SIZE) {
        const chunk = missing.slice(i, i + INSERT_BATCH_SIZE);
        const { data: inserted, error: insErr } = await supabase
          .from('contacts')
          .insert(chunk)
          .select();
        if (insErr) throw new Error(`Failed to create CSV contacts: ${insErr.message}`);
        for (const c of (inserted ?? []) as Array<Contact & BroadcastContactEligibility>) {
          if (c.phone) byNormalized.set(sanitizePhoneForMeta(c.phone), c);
        }
      }
      contacts = normalizedPhones
        .map((norm) => byNormalized.get(norm))
        .filter((c): c is Contact & BroadcastContactEligibility => Boolean(c));
    } else {
      contacts = audience.csvContacts.map((row, i) => ({
        id: `csv-preview-${i}`,
        user_id: '',
        account_id: '',
        phone: row.phone,
        name: row.name,
        created_at: '',
        updated_at: '',
        marketing_opt_in: true,
      }));
    }
  }

  if (audience.excludeTagIds && audience.excludeTagIds.length > 0 && contacts.length > 0) {
    const { data: excludeRows } = await supabase
      .from('contact_tags')
      .select('contact_id')
      .in('tag_id', audience.excludeTagIds);
    const excludedIds = new Set((excludeRows ?? []).map((r) => r.contact_id));
    contacts = contacts.filter((c) => !excludedIds.has(c.id));
  }

  return contacts;
}

export function useBroadcastComposerSend() {
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  async function submitBroadcast(state: BroadcastComposerState): Promise<string> {
    if (!state.template) {
      throw new Error('Select an approved template before sending.');
    }

    setIsProcessing(true);
    setProgress(0);
    const supabase = createClient();
    const idempotencyKey =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `bc-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) throw new Error('You are not signed in.');
      if (!accountId) throw new Error('Your profile is not linked to an account.');

      setProgress(5);
      const rawContacts = await fetchAudienceContacts(
        supabase,
        state.audience,
        user.id,
        accountId,
        true,
      );

      const { summary, eligibleContacts } = summarizeAudienceEligibility(
        rawContacts,
        state.template.category,
        Boolean(state.audience.allowServiceRecovery),
      );

      const issues = validateBroadcastComposer(state, eligibleContacts.length);
      if (issues.length > 0) {
        throw new Error(issues[0].message);
      }

      setProgress(10);
      let resolvedConfigId = state.whatsappConfigId || undefined;
      if (!resolvedConfigId) {
        const { data: defaultConfig } = await supabase
          .from('whatsapp_config')
          .select('id')
          .eq('account_id', accountId)
          .eq('is_default', true)
          .maybeSingle();
        if (defaultConfig?.id) {
          resolvedConfigId = defaultConfig.id;
        } else {
          const { data: fallbackConfig } = await supabase
            .from('whatsapp_config')
            .select('id')
            .eq('account_id', accountId)
            .limit(1)
            .maybeSingle();
          resolvedConfigId = fallbackConfig?.id;
        }
      }

      const cleanHeaderMediaUrl = state.headerMediaUrl.trim();
      const defaultAction = state.replyRouting.defaultAction;
      const defaultReplyRoute =
        defaultAction.type === 'start_flow' && defaultAction.flowId
          ? {
              type: 'flow' as const,
              id: defaultAction.flowId,
              ...(defaultAction.entryNodeId
                ? { entry_node_id: defaultAction.entryNodeId }
                : {}),
            }
          : null;

      const persistedVariables = {
        variables: state.variables,
        headerMediaUrl: cleanHeaderMediaUrl || undefined,
        headerText: state.headerText.trim() || undefined,
        discountCode: state.discountCode.trim() || undefined,
        buttonParams: state.buttonParams,
        replyRouting: state.replyRouting,
        idempotencyKey,
      };

      const persistedAudienceFilter = {
        type: state.audience.type,
        tagIds: state.audience.tagIds,
        customField: state.audience.customField,
        excludeTagIds: state.audience.excludeTagIds,
        allowServiceRecovery: Boolean(state.audience.allowServiceRecovery),
        consentSummary: summary,
        replyRouting: state.replyRouting,
      };

      const isMarketingTemplate =
        (state.template.category ?? '').toLowerCase() === 'marketing';
      const autoRetryEnabled =
        isMarketingTemplate && Boolean(state.autoRetry131049);
      const clampedRetryDays = Math.min(
        7,
        Math.max(1, Math.round(state.autoRetryDays ?? 3)),
      );
      const autoRetryUntil = autoRetryEnabled
        ? new Date(Date.now() + clampedRetryDays * 24 * 60 * 60 * 1000).toISOString()
        : null;

      const baseRow = {
        user_id: user.id,
        account_id: accountId,
        whatsapp_config_id: resolvedConfigId,
        name: state.name.trim(),
        template_id: state.template.id,
        template_name: state.template.name,
        template_language: state.template.language ?? 'en_US',
        idempotency_key: idempotencyKey,
        header_media_url: cleanHeaderMediaUrl || null,
        body_parameter_values: state.variables,
        button_parameter_values: state.buttonParams,
        default_reply_route: defaultReplyRoute,
        allow_service_recovery: Boolean(state.audience.allowServiceRecovery),
        auto_retry_131049: autoRetryEnabled,
        auto_retry_until: autoRetryUntil,
        template_variables: persistedVariables,
        audience_filter: persistedAudienceFilter,
        status: 'sending' as const,
        total_recipients: eligibleContacts.length,
        sent_count: 0,
        delivered_count: 0,
        read_count: 0,
        replied_count: 0,
        failed_count: 0,
      };

      const { data: broadcast, error: broadcastError } = await supabase
        .from('broadcasts')
        .insert(baseRow)
        .select()
        .single();

      if (broadcastError || !broadcast) {
        throw new Error(
          `Failed to create broadcast: ${broadcastError?.message ?? 'unknown error'}`,
        );
      }

      setProgress(20);
      const recipientRows = eligibleContacts.map((contact) => ({
        broadcast_id: broadcast.id,
        contact_id: contact.id,
        status: 'pending' as const,
      }));

      for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
        const batch = recipientRows.slice(i, i + INSERT_BATCH_SIZE);
        const { error: recipientError } = await supabase
          .from('broadcast_recipients')
          .insert(batch);
        if (recipientError) {
          await supabase
            .from('broadcasts')
            .update({ status: 'failed', failed_count: eligibleContacts.length })
            .eq('id', broadcast.id);
          throw new Error(
            `Failed to insert recipient batch ${i / INSERT_BATCH_SIZE + 1}: ${recipientError.message}`,
          );
        }
      }

      setProgress(30);
      const { data: recipients, error: recErr } = await supabase
        .from('broadcast_recipients')
        .select('*, contact:contacts!broadcast_recipients_contact_id_fkey(*)')
        .eq('broadcast_id', broadcast.id);

      if (recErr || !recipients) {
        throw new Error(
          recErr?.message
            ? `Failed to fetch broadcast recipients: ${recErr.message}`
            : 'Failed to fetch broadcast recipients',
        );
      }

      const contactIds = recipients
        .map((r) => r.contact?.id)
        .filter((id): id is string => Boolean(id));
      const customValueIndex = await fetchCustomValueIndex(supabase, contactIds);

      const hasMediaHeader = isMediaHeaderType(state.template.header_type);
      const cleanHeaderText = state.headerText.trim();
      const hasButtonParams = Object.keys(state.buttonParams).length > 0;

      let failedCount = 0;
      const totalRecipients = recipients.length;

      for (let i = 0; i < recipients.length; i += SEND_BATCH_SIZE) {
        const batch = recipients.slice(i, i + SEND_BATCH_SIZE);
        const apiRecipients = batch
          .filter((r) => r.contact?.phone)
          .map((r) => {
            const orderedBody = r.contact
              ? resolveOrderedBodyValues(
                  state.template!,
                  state.variables,
                  r.contact,
                  customValueIndex.get(r.contact.id),
                )
              : [];

            const messageParams: SendTimeParams = {
              body: orderedBody,
              ...(hasMediaHeader && cleanHeaderMediaUrl
                ? { headerMediaUrl: cleanHeaderMediaUrl }
                : {}),
              ...(state.template!.header_type === 'text' && cleanHeaderText
                ? { headerText: cleanHeaderText }
                : {}),
              ...(hasButtonParams ? { buttonParams: state.buttonParams } : {}),
            };

            return {
              phone: r.contact!.phone as string,
              params: orderedBody,
              messageParams,
            };
          });

        if (apiRecipients.length === 0) continue;

        try {
          const res = await fetch('/api/whatsapp/broadcast', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Idempotency-Key': `${idempotencyKey}:${i}`,
            },
            body: JSON.stringify({
              broadcast_id: broadcast.id,
              idempotency_key: idempotencyKey,
              recipients: apiRecipients,
              template_name: state.template.name,
              template_language: state.template.language ?? 'en_US',
              whatsapp_config_id: resolvedConfigId,
              allow_service_recovery: Boolean(state.audience.allowServiceRecovery),
            }),
          });

          const data = await res.json();
          if (!res.ok) {
            throw new Error(data.error || 'Broadcast API request failed');
          }

          const resultsByPhone = new Map<string, BroadcastApiResult>();
          for (const r of (data.results ?? []) as BroadcastApiResult[]) {
            if (r.phone) {
              resultsByPhone.set(r.phone, r);
              resultsByPhone.set(sanitizePhoneForMeta(r.phone), r);
            }
          }

          for (const recipient of batch) {
            const rawPhone = recipient.contact?.phone;
            const cleanPhone = rawPhone ? sanitizePhoneForMeta(rawPhone) : '';
            const result =
              (rawPhone ? resultsByPhone.get(rawPhone) : undefined) ??
              (cleanPhone ? resultsByPhone.get(cleanPhone) : undefined);

            if (!result) {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: 'No phone number on contact',
                })
                .eq('id', recipient.id);
              continue;
            }

            if (result.status === 'sent') {
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'sent',
                  sent_at: new Date().toISOString(),
                  whatsapp_message_id: result.whatsapp_message_id ?? null,
                  error_message: null,
                })
                .eq('id', recipient.id);
            } else {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: result.error ?? 'Unknown error',
                })
                .eq('id', recipient.id);
            }
          }
        } catch (err) {
          for (const recipient of batch) {
            failedCount++;
            await supabase
              .from('broadcast_recipients')
              .update({
                status: 'failed',
                error_message:
                  err instanceof Error ? err.message : 'Unknown error',
              })
              .eq('id', recipient.id);
          }
        }

        const progressPct =
          30 + Math.round(((i + batch.length) / totalRecipients) * 60);
        setProgress(progressPct);

        if (i + SEND_BATCH_SIZE < recipients.length) {
          await sleep(SEND_BATCH_DELAY_MS);
        }
      }

      setProgress(95);
      const finalStatus = failedCount === totalRecipients ? 'failed' : 'sent';
      await supabase
        .from('broadcasts')
        .update({
          status: finalStatus,
          ...(finalStatus === 'sent' ? { sent_at: new Date().toISOString() } : {}),
        })
        .eq('id', broadcast.id);

      if (failedCount > 0) {
        toast.error(
          `Broadcast completed with ${failedCount} recipient failure(s). Check recipient errors for details.`,
        );
      } else {
        toast.success(
          `Broadcast sent to ${totalRecipients.toLocaleString()} recipient(s).`,
        );
      }

      setProgress(100);
      return broadcast.id;
    } finally {
      setIsProcessing(false);
    }
  }

  return { submitBroadcast, isProcessing, progress };
}
