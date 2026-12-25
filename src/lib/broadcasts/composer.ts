import type { Contact, MessageTemplate, TemplateButton } from '@/types';
import {
  extractVariableIndices,
  extractVariableTokens,
  type TemplateVariableToken,
} from '@/lib/whatsapp/template-validators';
import {
  getBroadcastEligibility,
  type BroadcastContactEligibility,
} from '@/lib/whatsapp/broadcast-eligibility';

export type BroadcastVariableType = 'static' | 'field' | 'custom_field';

export interface BroadcastVariableMapping {
  type: BroadcastVariableType;
  value: string;
}

export type BroadcastAudienceType = 'all' | 'tags' | 'custom_field' | 'csv';
export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface BroadcastCustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export interface BroadcastAudienceConfig {
  type: BroadcastAudienceType;
  tagIds?: string[];
  customField?: BroadcastCustomFieldFilter;
  csvContacts?: { phone: string; name?: string }[];
  excludeTagIds?: string[];
  allowServiceRecovery?: boolean;
}

export type ReplyActionKind = 'start_flow' | 'assign_agent' | 'keyword_routing';

export interface BroadcastReplyAction {
  type: ReplyActionKind;
  flowId?: string;
  flowName?: string;
  entryNodeId?: string;
  agentId?: string;
  agentName?: string;
}

export interface BroadcastButtonRoute {
  buttonIndex: number;
  buttonText: string;
  payload?: string;
  action: 'default' | ReplyActionKind;
  flowId?: string;
  flowName?: string;
  entryNodeId?: string;
  agentId?: string;
  agentName?: string;
}

export interface BroadcastReplyRoutingConfig {
  defaultAction: BroadcastReplyAction;
  buttonRoutes: BroadcastButtonRoute[];
}

export interface BroadcastComposerState {
  name: string;
  template: MessageTemplate | null;
  languageFilter: string;
  headerMediaUrl: string;
  headerText: string;
  variables: Record<string, BroadcastVariableMapping>;
  discountCode: string;
  buttonParams: Record<number, string>;
  audience: BroadcastAudienceConfig;
  replyRouting: BroadcastReplyRoutingConfig;
  whatsappConfigId: string;
  /** Auto-retry recipients that fail with Meta error 131049. */
  autoRetry131049?: boolean;
  /** Auto-retry window in days (1–7). */
  autoRetryDays?: number;
}

export type TemplateSlotKind =
  | 'customer_name'
  | 'offer_details'
  | 'expiry_date'
  | 'generic';

export interface RequiredButtonField {
  index: number;
  type: 'URL' | 'COPY_CODE';
  text: string;
  url?: string;
  example?: string;
  label: string;
  placeholder: string;
}

export interface QuickReplyButtonMeta {
  index: number;
  text: string;
  payload?: string;
}

export interface ConsentSuppressionSummary {
  totalMatched: number;
  eligibleCount: number;
  suppressedCount: number;
  missingConsentCount: number;
  optedOutCount: number;
  unsubscribedCount: number;
  invalidNumberCount: number;
  serviceRecoveryCount: number;
  /** True when the contacts table has not yet been backfilled with marketing_opt_in flags. */
  consentFieldMissing: boolean;
}

export interface BroadcastValidationIssue {
  field: string;
  step: 0 | 1 | 2 | 3;
  message: string;
}

export const MEDIA_HEADER_TYPES = ['image', 'video', 'document'] as const;
export type MediaHeaderType = (typeof MEDIA_HEADER_TYPES)[number];

export function isMediaHeaderType(value: unknown): value is MediaHeaderType {
  return MEDIA_HEADER_TYPES.includes(value as MediaHeaderType);
}

export function isArabicLanguage(language?: string | null): boolean {
  const norm = (language ?? '').trim().toLowerCase();
  return norm === 'ar' || norm.startsWith('ar_') || norm.startsWith('ar-');
}

export function formatLanguageLabel(language?: string | null): string {
  const norm = (language ?? 'en_US').trim();
  const lower = norm.toLowerCase();
  if (lower === 'en' || lower === 'en_us') return 'English (US)';
  if (lower === 'en_gb') return 'English (UK)';
  if (lower === 'ar') return 'Arabic (العربية)';
  if (lower.startsWith('ar_')) return `Arabic (${norm})`;
  return norm;
}

export function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Classify a template body token so Step 2 renders tailored inputs:
 * - Customer-name mapping
 * - Offer-details input (with discount-code helper)
 * - Expiry-date input
 * - Generic variable input
 */
export function classifyTemplateVariable(
  token: TemplateVariableToken,
  totalTokens: number,
): TemplateSlotKind {
  const lower = (token.name ?? '').toLowerCase();

  if (
    lower.includes('name') ||
    lower.includes('customer') ||
    lower.includes('client') ||
    lower.includes('first')
  ) {
    return 'customer_name';
  }
  if (
    lower.includes('expir') ||
    lower.includes('valid') ||
    lower.includes('until') ||
    lower.includes('date') ||
    lower.includes('deadline')
  ) {
    return 'expiry_date';
  }
  if (
    lower.includes('offer') ||
    lower.includes('promo') ||
    lower.includes('discount') ||
    lower.includes('detail') ||
    lower.includes('deal') ||
    lower.includes('campaign')
  ) {
    return 'offer_details';
  }

  // Positional fallback for standard 3-variable marketing templates:
  // {{1}} customer name, {{2}} offer details, {{3}} expiry date.
  if (!token.name) {
    if (token.index === 1) return 'customer_name';
    if (token.index === 2 && totalTokens >= 2) return 'offer_details';
    if (token.index === 3 && totalTokens >= 3) return 'expiry_date';
  }

  return 'generic';
}

export function getTokenKey(token: TemplateVariableToken): string {
  return token.name ?? String(token.index);
}

export function getDefaultVariableMapping(
  token: TemplateVariableToken,
  totalTokens: number,
): BroadcastVariableMapping {
  const kind = classifyTemplateVariable(token, totalTokens);
  if (kind === 'customer_name') {
    return { type: 'field', value: 'name' };
  }
  const lower = (token.name ?? '').toLowerCase();
  if (lower.includes('company') || lower.includes('business')) {
    return { type: 'field', value: 'company' };
  }
  if (lower.includes('email')) {
    return { type: 'field', value: 'email' };
  }
  if (lower.includes('phone') || lower.includes('mobile')) {
    return { type: 'field', value: 'phone' };
  }
  return { type: 'static', value: '' };
}

/**
 * Insert or update a discount code snippet inside the offer details string
 * without duplicating it if clicked more than once.
 */
export function insertDiscountCodeIntoOffer(
  currentOffer: string,
  rawCode: string,
  language?: string | null,
): string {
  const code = rawCode.trim();
  if (!code) return currentOffer;

  const trimmed = currentOffer.trim();
  const snippet = isArabicLanguage(language)
    ? `استخدم الكود: ${code}`
    : `Use code: ${code}`;

  if (trimmed.toLowerCase().includes(code.toLowerCase())) {
    return currentOffer;
  }

  // Replace an existing helper phrase if the user updated the code
  const enPattern = /Use code:\s*[A-Za-z0-9_-]+/i;
  const arPattern = /استخدم الكود:\s*[^\s.,!؟]+/;
  if (enPattern.test(trimmed)) {
    return trimmed.replace(enPattern, snippet);
  }
  if (arPattern.test(trimmed)) {
    return trimmed.replace(arPattern, snippet);
  }

  if (!trimmed) return snippet;
  const sep = /[.!؟،]$/.test(trimmed) ? ' ' : ' — ';
  return `${trimmed}${sep}${snippet}`;
}

/**
 * Extract ONLY the buttons that require send-time parameters (dynamic URL buttons
 * with `{{N}}` placeholders and `COPY_CODE` buttons).
 */
export function getRequiredButtonFields(
  template: MessageTemplate | null,
): RequiredButtonField[] {
  if (!template?.buttons?.length) return [];

  const fields: RequiredButtonField[] = [];
  template.buttons.forEach((btn: TemplateButton, index: number) => {
    if (btn.type === 'URL' && extractVariableIndices(btn.url).length > 0) {
      fields.push({
        index,
        type: 'URL',
        text: btn.text,
        url: btn.url,
        example: btn.example,
        label: `URL parameter for "${btn.text}"`,
        placeholder: btn.example || 'e.g. summer-sale',
      });
    } else if (btn.type === 'COPY_CODE') {
      fields.push({
        index,
        type: 'COPY_CODE',
        text: btn.text,
        example: btn.example,
        label: `Coupon code for "${btn.text}"`,
        placeholder: btn.example || 'e.g. SAVE20',
      });
    }
  });
  return fields;
}

/** Extract QUICK_REPLY buttons so Step 3 renders button-specific reply routing only when present. */
export function getQuickReplyButtons(
  template: MessageTemplate | null,
): QuickReplyButtonMeta[] {
  if (!template?.buttons?.length) return [];
  const quickReplies: QuickReplyButtonMeta[] = [];
  template.buttons.forEach((btn: TemplateButton, index: number) => {
    if (btn.type === 'QUICK_REPLY') {
      quickReplies.push({
        index,
        text: btn.text,
        payload: (btn as { payload?: string }).payload,
      });
    }
  });
  return quickReplies;
}

/**
 * Resolve body variable values in the exact order required by Meta's template
 * definition (`{{1}}`, `{{2}}`, `{{3}}` or named parameter order).
 */
export function resolveOrderedBodyValues(
  template: MessageTemplate,
  variables: Record<string, BroadcastVariableMapping>,
  contact: Partial<Contact>,
  customValues?: Map<string, string>,
): string[] {
  const tokens = extractVariableTokens(template.body_text);
  return tokens.map((token) => {
    const key = getTokenKey(token);
    const mapping = variables[key] ?? variables[String(token.index)];
    if (!mapping) return '';

    if (mapping.type === 'static') return mapping.value;
    if (mapping.type === 'field') {
      const fieldMap: Record<string, string | undefined> = {
        name: contact.name || undefined,
        phone: contact.phone || undefined,
        email: contact.email || undefined,
        company: contact.company || undefined,
      };
      return fieldMap[mapping.value] ?? '';
    }
    return customValues?.get(mapping.value) ?? '';
  });
}

export interface RenderedBroadcastPreview {
  isRtl: boolean;
  headerType: MessageTemplate['header_type'] | null;
  headerMediaUrl: string | null;
  headerText: string | null;
  bodyText: string;
  footerText: string | null;
  buttons: Array<{
    type: TemplateButton['type'];
    text: string;
    resolvedUrl?: string;
    couponCode?: string;
    phoneNumber?: string;
  }>;
}

export function renderBroadcastPreview(
  template: MessageTemplate,
  state: Pick<
    BroadcastComposerState,
    'headerMediaUrl' | 'headerText' | 'variables' | 'buttonParams'
  >,
  contact: Partial<Contact>,
  customValues?: Map<string, string>,
): RenderedBroadcastPreview {
  const isRtl = isArabicLanguage(template.language);
  const tokens = extractVariableTokens(template.body_text);
  const orderedValues = resolveOrderedBodyValues(
    template,
    state.variables,
    contact,
    customValues,
  );

  let bodyText = template.body_text;
  tokens.forEach((token, idx) => {
    const key = getTokenKey(token);
    const resolved = orderedValues[idx]?.trim() || `{{${key}}}`;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    bodyText = bodyText.replace(
      new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, 'g'),
      resolved,
    );
  });

  let headerText: string | null = null;
  if (template.header_type === 'text' && template.header_content) {
    headerText = template.header_content;
    if (state.headerText?.trim()) {
      headerText = headerText.replace(/\{\{\s*1\s*\}\}/g, state.headerText.trim());
    }
  }

  const headerMediaUrl = isMediaHeaderType(template.header_type)
    ? (state.headerMediaUrl.trim() || template.header_media_url || null)
    : null;

  const buttons = (template.buttons ?? []).map((btn, index) => {
    if (btn.type === 'URL') {
      const param = state.buttonParams[index]?.trim() || btn.example || '';
      const resolvedUrl =
        extractVariableIndices(btn.url).length > 0 && param
          ? btn.url.replace(/\{\{\s*\d+\s*\}\}/g, param)
          : btn.url;
      return { type: btn.type, text: btn.text, resolvedUrl };
    }
    if (btn.type === 'COPY_CODE') {
      return {
        type: btn.type,
        text: btn.text,
        couponCode: state.buttonParams[index]?.trim() || btn.example || '',
      };
    }
    if (btn.type === 'PHONE_NUMBER') {
      return { type: btn.type, text: btn.text, phoneNumber: btn.phone_number };
    }
    return { type: btn.type, text: btn.text };
  });

  return {
    isRtl,
    headerType: template.header_type ?? null,
    headerMediaUrl,
    headerText,
    bodyText,
    footerText: template.footer_text ?? null,
    buttons,
  };
}

/**
 * Evaluate consent & suppression rules across candidate contacts using the
 * shared backend eligibility rules (`getBroadcastEligibility`).
 */
export function summarizeAudienceEligibility(
  contacts: Array<Contact & BroadcastContactEligibility>,
  category: MessageTemplate['category'],
  allowServiceRecovery = false,
): {
  summary: ConsentSuppressionSummary;
  eligibleContacts: Array<Contact & BroadcastContactEligibility>;
} {
  const summary: ConsentSuppressionSummary = {
    totalMatched: contacts.length,
    eligibleCount: 0,
    suppressedCount: 0,
    missingConsentCount: 0,
    optedOutCount: 0,
    unsubscribedCount: 0,
    invalidNumberCount: 0,
    serviceRecoveryCount: 0,
    consentFieldMissing:
      contacts.length > 0 &&
      contacts.every((c) => typeof c.marketing_opt_in === 'undefined'),
  };

  const eligibleContacts: Array<Contact & BroadcastContactEligibility> = [];

  for (const contact of contacts) {
    // If migration 049 has not yet added the consent columns, treat undefined
    // marketing_opt_in as consented for preview/fallback unless explicitly false.
    const candidate: BroadcastContactEligibility = summary.consentFieldMissing
      ? { ...contact, marketing_opt_in: true }
      : contact;

    const result = getBroadcastEligibility(candidate, {
      category,
      allowServiceRecovery: category !== 'Marketing' && allowServiceRecovery,
    });

    if (result.eligible) {
      summary.eligibleCount++;
      eligibleContacts.push(contact);
    } else {
      summary.suppressedCount++;
      switch (result.reason) {
        case 'marketing_consent_required':
          summary.missingConsentCount++;
          break;
        case 'marketing_opted_out':
          summary.optedOutCount++;
          break;
        case 'unsubscribed':
          summary.unsubscribedCount++;
          break;
        case 'invalid_number':
          summary.invalidNumberCount++;
          break;
        case 'service_recovery':
          summary.serviceRecoveryCount++;
          break;
      }
    }
  }

  return { summary, eligibleContacts };
}

/**
 * Strict pre-send validator used by Step 2, Step 3, and Step 4 to block
 * broadcast submission whenever required template parameters, media, audience,
 * or routing config are incomplete.
 */
export function validateBroadcastComposer(
  state: BroadcastComposerState,
  eligibleRecipientCount: number,
): BroadcastValidationIssue[] {
  const issues: BroadcastValidationIssue[] = [];
  const template = state.template;

  if (!template) {
    issues.push({
      field: 'template',
      step: 0,
      message: 'Select an approved template.',
    });
    return issues;
  }

  if (template.status !== 'APPROVED') {
    issues.push({
      field: 'template',
      step: 0,
      message: `Template "${template.name}" is ${template.status ?? 'not approved'} and cannot be sent.`,
    });
  }

  // Step 2: Header media / text
  if (isMediaHeaderType(template.header_type)) {
    const url = state.headerMediaUrl.trim();
    if (!url) {
      issues.push({
        field: 'headerMediaUrl',
        step: 1,
        message: `Upload or provide a ${template.header_type} header URL before sending.`,
      });
    } else if (!isValidHttpUrl(url)) {
      issues.push({
        field: 'headerMediaUrl',
        step: 1,
        message: 'Header media URL must be a valid http(s) URL.',
      });
    }
  } else if (
    template.header_type === 'text' &&
    extractVariableIndices(template.header_content ?? '').length > 0 &&
    !state.headerText.trim()
  ) {
    issues.push({
      field: 'headerText',
      step: 1,
      message: 'Header text variable {{1}} is required.',
    });
  }

  // Step 2: Body parameters in order
  const bodyTokens = extractVariableTokens(template.body_text);
  for (const token of bodyTokens) {
    const key = getTokenKey(token);
    const mapping = state.variables[key];
    if (!mapping || !mapping.value?.trim()) {
      issues.push({
        field: `variable:${key}`,
        step: 1,
        message: `Missing required value for body placeholder {{${key}}}.`,
      });
    }
  }

  // Step 2: Required dynamic button parameters
  const requiredButtons = getRequiredButtonFields(template);
  for (const btn of requiredButtons) {
    const val = state.buttonParams[btn.index]?.trim();
    if (!val) {
      issues.push({
        field: `button:${btn.index}`,
        step: 1,
        message: `Missing required parameter for button "${btn.text}".`,
      });
    }
  }

  // Step 3: Audience & reply routing
  if (eligibleRecipientCount <= 0) {
    issues.push({
      field: 'audience',
      step: 2,
      message: 'At least one eligible recipient is required to send.',
    });
  }

  const defAction = state.replyRouting.defaultAction;
  if (defAction.type === 'start_flow' && !defAction.flowId) {
    issues.push({
      field: 'replyRouting.defaultAction',
      step: 2,
      message: 'Select a flow for the default reply action.',
    });
  }
  if (defAction.type === 'assign_agent' && !defAction.agentId) {
    issues.push({
      field: 'replyRouting.defaultAction',
      step: 2,
      message: 'Select an agent for the default reply action.',
    });
  }

  for (const route of state.replyRouting.buttonRoutes) {
    if (route.action === 'start_flow' && !route.flowId) {
      issues.push({
        field: `replyRouting.button:${route.buttonIndex}`,
        step: 2,
        message: `Select a flow for quick reply button "${route.buttonText}".`,
      });
    }
    if (route.action === 'assign_agent' && !route.agentId) {
      issues.push({
        field: `replyRouting.button:${route.buttonIndex}`,
        step: 2,
        message: `Select an agent for quick reply button "${route.buttonText}".`,
      });
    }
  }

  // Step 4: Broadcast name
  if (!state.name.trim()) {
    issues.push({
      field: 'name',
      step: 3,
      message: 'Give this broadcast a campaign name before sending.',
    });
  }

  return issues;
}

/**
 * Build the off-CRM personal WhatsApp fallback link required on the mobile
 * conversation view: `https://wa.me/{customer_number_without_plus}`.
 */
export function buildOffCrmWhatsAppUrl(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D+/g, '');
  if (digits.length < 7) return null;
  return `https://wa.me/${digits}`;
}

/**
 * Extract structured composer metadata back out of a persisted Broadcast row
 * (handles both legacy bare variable maps and enriched composer payloads).
 */
export function parsePersistedBroadcastMeta(
  templateVariables?: Record<string, unknown> | null,
  audienceFilter?: Record<string, unknown> | null,
): {
  headerMediaUrl?: string;
  headerText?: string;
  discountCode?: string;
  bodyMappings: Record<string, BroadcastVariableMapping>;
  buttonParams: Record<number, string>;
  replyRouting: BroadcastReplyRoutingConfig | null;
  consentSummary: ConsentSuppressionSummary | null;
} {
  const tv = (templateVariables ?? {}) as Record<string, unknown>;
  const af = (audienceFilter ?? {}) as Record<string, unknown>;

  let bodyMappings: Record<string, BroadcastVariableMapping> = {};
  if (tv.variables && typeof tv.variables === 'object' && !Array.isArray(tv.variables)) {
    bodyMappings = tv.variables as Record<string, BroadcastVariableMapping>;
  } else {
    // Legacy flat shape: { "1": { type, value }, ... }
    for (const [k, v] of Object.entries(tv)) {
      if (v && typeof v === 'object' && 'type' in v && 'value' in v) {
        bodyMappings[k] = v as BroadcastVariableMapping;
      }
    }
  }

  const buttonParams: Record<number, string> = {};
  if (tv.buttonParams && typeof tv.buttonParams === 'object') {
    for (const [k, v] of Object.entries(tv.buttonParams as Record<string, unknown>)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && typeof v === 'string') {
        buttonParams[idx] = v;
      }
    }
  }

  const replyRouting =
    (af.replyRouting as BroadcastReplyRoutingConfig | undefined) ??
    (tv.replyRouting as BroadcastReplyRoutingConfig | undefined) ??
    null;

  const consentSummary =
    (af.consentSummary as ConsentSuppressionSummary | undefined) ?? null;

  return {
    headerMediaUrl: typeof tv.headerMediaUrl === 'string' ? tv.headerMediaUrl : undefined,
    headerText: typeof tv.headerText === 'string' ? tv.headerText : undefined,
    discountCode: typeof tv.discountCode === 'string' ? tv.discountCode : undefined,
    bodyMappings,
    buttonParams,
    replyRouting,
    consentSummary,
  };
}
