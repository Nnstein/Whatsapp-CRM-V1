import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { normalizeAppUrl } from '@/lib/payments/payment-link';
import { buildConversationDeepLink } from '@/lib/handoff/settings';
import { decrypt } from '@/lib/whatsapp/encryption';
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api';
import { isValidE164, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils';
import type { MessageTemplate } from '@/types';

function supabaseAdmin() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

/**
 * POST /api/account/handoff-settings/test
 * - Verifies that a conversation belongs to the caller's account and produces
 *   its authenticated Prima deep link (`/inbox?c=<uuid>`).
 * - When `send_whatsapp: true`, dispatches a real test WhatsApp notification to
 *   the specified agent phone using the selected approved template and records
 *   the delivery status in `agent_handoff_notifications`.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as {
      conversation_id?: string;
      agent_user_id?: string;
      agent_phone?: string;
      template_name?: string;
      template_language?: string;
      send_whatsapp?: boolean;
    } | null;

    const admin = supabaseAdmin();

    // Resolve conversation for deep-link test
    let convId = body?.conversation_id?.trim() || '';
    if (convId) {
      const { data: conv } = await admin
        .from('conversations')
        .select('id')
        .eq('id', convId)
        .eq('account_id', ctx.account.id)
        .maybeSingle();
      if (!conv) {
        return NextResponse.json(
          { error: 'Selected conversation was not found in this workspace.' },
          { status: 404 },
        );
      }
    } else {
      const { data: latest } = await admin
        .from('conversations')
        .select('id')
        .eq('account_id', ctx.account.id)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      convId = (latest?.id as string | undefined) ?? '';
    }

    if (!convId) {
      return NextResponse.json(
        { error: 'No conversations exist in this workspace yet to generate a test link.' },
        { status: 400 },
      );
    }

    const baseUrl = normalizeAppUrl(process.env.APP_URL || new URL(request.url).origin);
    const conversationUrl = buildConversationDeepLink(baseUrl, convId);

    if (!body?.send_whatsapp) {
      return NextResponse.json({
        ok: true,
        conversation_id: convId,
        conversation_url: conversationUrl,
        whatsapp_sent: false,
      });
    }

    const rawPhone = body.agent_phone?.trim() ?? '';
    const sanitized = sanitizePhoneForMeta(rawPhone);
    if (!rawPhone || !isValidE164(sanitized)) {
      return NextResponse.json(
        { error: 'Provide a valid E.164 agent WhatsApp number before sending a test notification.' },
        { status: 400 },
      );
    }

    const templateName = body.template_name?.trim() || 'bp_agent_handoff_en';
    const templateLanguage = body.template_language?.trim() || 'en';

    const { data: waCfg } = await admin
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', ctx.account.id)
      .order('is_default', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!waCfg?.phone_number_id || !waCfg?.access_token) {
      return NextResponse.json(
        { error: 'No connected WhatsApp Business number found for this workspace.' },
        { status: 400 },
      );
    }

    const { data: templateRow } = await admin
      .from('message_templates')
      .select('*')
      .eq('account_id', ctx.account.id)
      .eq('name', templateName)
      .eq('language', templateLanguage)
      .eq('status', 'APPROVED')
      .maybeSingle();

    if (!templateRow) {
      return NextResponse.json(
        {
          error: `Approved template "${templateName}" (${templateLanguage}) was not found. Sync templates in Settings → Templates first.`,
        },
        { status: 400 },
      );
    }

    const summaryText = `Test handoff notification from Prima CRM. Open conversation ${convId.slice(0, 8)} to verify mobile deep-link.`;
    const template = templateRow as MessageTemplate;
    const buttonParams: Record<number, string> = {};
    (template.buttons ?? []).forEach((btn, idx) => {
      if (btn.type === 'URL' && btn.url.includes('{{')) {
        buttonParams[idx] = convId;
      }
    });

    let whatsappMessageId: string | null = null;
    let sendError: string | null = null;

    try {
      const sent = await sendTemplateMessage({
        phoneNumberId: waCfg.phone_number_id as string,
        accessToken: decrypt(waCfg.access_token as string),
        to: sanitized,
        templateName,
        language: templateLanguage,
        template,
        messageParams: {
          body: [summaryText],
          ...(Object.keys(buttonParams).length > 0 ? { buttonParams } : {}),
        },
        params: [summaryText],
      });
      whatsappMessageId = sent.messageId;
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Meta API send failed';
    }

    // Best-effort log into agent_handoff_notifications so failed or sent tests stay visible
    await admin
      .from('agent_handoff_notifications')
      .insert({
        account_id: ctx.account.id,
        conversation_id: convId,
        agent_user_id: body.agent_user_id || ctx.userId,
        agent_phone: rawPhone,
        template_name: templateName,
        summary_text: summaryText,
        status: sendError ? 'failed' : 'sent',
        whatsapp_message_id: whatsappMessageId,
        error_message: sendError,
      })
      .then(() => undefined, () => undefined);

    if (sendError) {
      return NextResponse.json(
        {
          ok: false,
          conversation_id: convId,
          conversation_url: conversationUrl,
          whatsapp_sent: false,
          error: sendError,
        },
        { status: 502 },
      );
    }

    return NextResponse.json({
      ok: true,
      conversation_id: convId,
      conversation_url: conversationUrl,
      whatsapp_sent: true,
      whatsapp_message_id: whatsappMessageId,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
