import { describe, expect, it } from 'vitest';
import type { Contact, MessageTemplate } from '@/types';
import type { BroadcastContactEligibility } from '@/lib/whatsapp/broadcast-eligibility';
import {
  buildOffCrmWhatsAppUrl,
  classifyTemplateVariable,
  getQuickReplyButtons,
  getRequiredButtonFields,
  insertDiscountCodeIntoOffer,
  isArabicLanguage,
  parsePersistedBroadcastMeta,
  renderBroadcastPreview,
  resolveOrderedBodyValues,
  summarizeAudienceEligibility,
  validateBroadcastComposer,
  type BroadcastComposerState,
} from './composer';

const BASE_CONTACT: Contact & BroadcastContactEligibility = {
  id: 'c-1',
  user_id: 'u-1',
  account_id: 'a-1',
  phone: '+96550001234',
  name: 'Sara',
  email: 'sara@example.com',
  company: 'Bellapierre',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  marketing_opt_in: true,
};

function makeTemplate(overrides: Partial<MessageTemplate>): MessageTemplate {
  return {
    id: 'tpl-1',
    user_id: 'u-1',
    name: 'promo_test',
    category: 'Marketing',
    language: 'en_US',
    body_text: 'Hi {{1}}, {{2}}. Valid until {{3}}.',
    status: 'APPROVED',
    created_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeState(
  template: MessageTemplate,
  overrides: Partial<BroadcastComposerState> = {},
): BroadcastComposerState {
  return {
    name: 'Winter Campaign',
    template,
    languageFilter: 'all',
    headerMediaUrl:
      template.header_type === 'image'
        ? 'https://cdn.example.com/offer.jpg'
        : '',
    headerText: '',
    variables: {
      '1': { type: 'field', value: 'name' },
      '2': { type: 'static', value: '20% off skincare — Use code: GLOW20' },
      '3': { type: 'static', value: 'Dec 31, 2026' },
    },
    discountCode: 'GLOW20',
    buttonParams: {},
    audience: { type: 'all', allowServiceRecovery: false },
    replyRouting: {
      defaultAction: { type: 'keyword_routing' },
      buttonRoutes: [],
    },
    whatsappConfigId: 'cfg-1',
    ...overrides,
  };
}

describe('Template Broadcast Matrix (3 structures × EN & AR)', () => {
  const structures: Array<{
    label: string;
    language: string;
    rtl: boolean;
    template: MessageTemplate;
    buttonParams?: Record<number, string>;
  }> = [
    {
      label: 'Image with buttons (English)',
      language: 'en_US',
      rtl: false,
      template: makeTemplate({
        name: 'promo_img_btn_en',
        language: 'en_US',
        header_type: 'image',
        body_text: 'Hi {{1}}, {{2}}. Expires {{3}}.',
        footer_text: 'Reply STOP to opt out',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Shop Offer' },
          {
            type: 'URL',
            text: 'View Collection',
            url: 'https://shop.example.com/deals/{{1}}',
            example: 'winter',
          },
        ],
      }),
      buttonParams: { 1: 'winter-2026' },
    },
    {
      label: 'Image with buttons (Arabic)',
      language: 'ar',
      rtl: true,
      template: makeTemplate({
        name: 'promo_img_btn_ar',
        language: 'ar',
        header_type: 'image',
        body_text: 'مرحباً {{1}}، {{2}}. يسري حتى {{3}}.',
        footer_text: 'للإلغاء أرسل إيقاف',
        buttons: [
          { type: 'QUICK_REPLY', text: 'تسوق العرض' },
          {
            type: 'URL',
            text: 'تصفح المجموعة',
            url: 'https://shop.example.com/ar/{{1}}',
            example: 'winter',
          },
        ],
      }),
      buttonParams: { 1: 'ramadan' },
    },
    {
      label: 'Image without buttons (English)',
      language: 'en_US',
      rtl: false,
      template: makeTemplate({
        name: 'promo_img_only_en',
        language: 'en_US',
        header_type: 'image',
        body_text: 'Hello {{1}}, {{2}}. Valid until {{3}}.',
        buttons: [],
      }),
    },
    {
      label: 'Image without buttons (Arabic)',
      language: 'ar',
      rtl: true,
      template: makeTemplate({
        name: 'promo_img_only_ar',
        language: 'ar',
        header_type: 'image',
        body_text: 'أهلاً {{1}}، {{2}}. صالح حتى {{3}}.',
        buttons: [],
      }),
    },
    {
      label: 'Text only (English)',
      language: 'en_US',
      rtl: false,
      template: makeTemplate({
        name: 'promo_text_en',
        language: 'en_US',
        header_type: undefined,
        body_text: 'Hi {{1}}, {{2}}. Valid until {{3}}.',
        buttons: [],
      }),
    },
    {
      label: 'Text only (Arabic)',
      language: 'ar',
      rtl: true,
      template: makeTemplate({
        name: 'promo_text_ar',
        language: 'ar',
        header_type: undefined,
        body_text: 'مرحباً {{1}}، {{2}}. ينتهي في {{3}}.',
        buttons: [],
      }),
    },
  ];

  it.each(structures)(
    'validates, resolves ordered variables, and renders preview for $label',
    ({ template, rtl, buttonParams }) => {
      const offerText = insertDiscountCodeIntoOffer(
        rtl ? 'خصم 20% على العناية بالبشرة' : '20% off mineral skincare',
        'GLOW20',
        template.language,
      );
      const state = makeState(template, {
        variables: {
          '1': { type: 'field', value: 'name' },
          '2': { type: 'static', value: offerText },
          '3': { type: 'static', value: rtl ? '31 ديسمبر 2026' : 'Dec 31, 2026' },
        },
        buttonParams: buttonParams ?? {},
      });

      // Valid state passes validation
      expect(validateBroadcastComposer(state, 5)).toEqual([]);

      // Ordered body values match {{1}}, {{2}}, {{3}}
      const ordered = resolveOrderedBodyValues(
        template,
        state.variables,
        BASE_CONTACT,
      );
      expect(ordered).toEqual([
        'Sara',
        offerText,
        rtl ? '31 ديسمبر 2026' : 'Dec 31, 2026',
      ]);

      // Preview renders RTL/LTR, image, discount text, and buttons accurately
      const preview = renderBroadcastPreview(template, state, BASE_CONTACT);
      expect(preview.isRtl).toBe(rtl);
      expect(preview.bodyText).toContain('Sara');
      expect(preview.bodyText).toContain('GLOW20');
      if (template.header_type === 'image') {
        expect(preview.headerMediaUrl).toBe('https://cdn.example.com/offer.jpg');
      } else {
        expect(preview.headerMediaUrl).toBeNull();
      }
      if (template.buttons?.length) {
        expect(preview.buttons).toHaveLength(template.buttons.length);
        const urlBtn = preview.buttons.find((b) => b.type === 'URL');
        expect(urlBtn?.resolvedUrl).toContain(buttonParams?.[1]);
      } else {
        expect(preview.buttons).toHaveLength(0);
      }

      // Dynamic button fields appear ONLY when template requires button params
      const requiredBtns = getRequiredButtonFields(template);
      if (buttonParams) {
        expect(requiredBtns).toHaveLength(1);
        expect(requiredBtns[0].type).toBe('URL');
      } else {
        expect(requiredBtns).toHaveLength(0);
      }
    },
  );

  it('blocks submission before sending when image, body variable, or button param is missing', () => {
    const imgBtnTpl = structures[0].template;

    // Missing image URL
    const noImage = makeState(imgBtnTpl, {
      headerMediaUrl: '',
      buttonParams: { 1: 'winter' },
    });
    expect(
      validateBroadcastComposer(noImage, 3).some(
        (i) => i.field === 'headerMediaUrl',
      ),
    ).toBe(true);

    // Missing body variable {{2}}
    const noVar2 = makeState(imgBtnTpl, {
      variables: {
        '1': { type: 'field', value: 'name' },
        '2': { type: 'static', value: '' },
        '3': { type: 'static', value: 'Dec 31' },
      },
      buttonParams: { 1: 'winter' },
    });
    expect(
      validateBroadcastComposer(noVar2, 3).some(
        (i) => i.field === 'variable:2',
      ),
    ).toBe(true);

    // Missing required dynamic URL button parameter
    const noBtnParam = makeState(imgBtnTpl, { buttonParams: {} });
    expect(
      validateBroadcastComposer(noBtnParam, 3).some(
        (i) => i.field === 'button:1',
      ),
    ).toBe(true);

    // Zero eligible recipients blocks sending
    const validContent = makeState(imgBtnTpl, { buttonParams: { 1: 'winter' } });
    expect(
      validateBroadcastComposer(validContent, 0).some(
        (i) => i.field === 'audience',
      ),
    ).toBe(true);
  });
});

describe('Helpers: discount code, slots, consent summary, off-CRM link, persisted meta', () => {
  it('inserts discount code in English and Arabic without duplication', () => {
    const en = insertDiscountCodeIntoOffer('20% off lipsticks', 'SAVE20', 'en_US');
    expect(en).toBe('20% off lipsticks — Use code: SAVE20');
    expect(insertDiscountCodeIntoOffer(en, 'SAVE20', 'en_US')).toBe(en);
    expect(insertDiscountCodeIntoOffer(en, 'NEW25', 'en_US')).toBe(
      '20% off lipsticks — Use code: NEW25',
    );

    const ar = insertDiscountCodeIntoOffer('خصم 20%', 'VIP20', 'ar');
    expect(ar).toBe('خصم 20% — استخدم الكود: VIP20');
    expect(isArabicLanguage('ar_SA')).toBe(true);
  });

  it('classifies customer_name, offer_details, and expiry_date slots accurately', () => {
    expect(classifyTemplateVariable({ index: 1, name: null }, 3)).toBe('customer_name');
    expect(classifyTemplateVariable({ index: 2, name: null }, 3)).toBe('offer_details');
    expect(classifyTemplateVariable({ index: 3, name: null }, 3)).toBe('expiry_date');
    expect(
      classifyTemplateVariable({ index: 1, name: 'expiry_date' }, 1),
    ).toBe('expiry_date');
  });

  it('extracts quick reply buttons for Step 3 button routing', () => {
    const tpl = makeTemplate({
      buttons: [
        { type: 'QUICK_REPLY', text: 'Yes, interested', payload: 'qr_yes' },
        { type: 'URL', text: 'Visit', url: 'https://example.com' },
        { type: 'QUICK_REPLY', text: 'Talk to agent' },
      ],
    });
    expect(getQuickReplyButtons(tpl)).toEqual([
      { index: 0, text: 'Yes, interested', payload: 'qr_yes' },
      { index: 2, text: 'Talk to agent', payload: undefined },
    ]);
  });

  it('summarizes consent and suppression counts accurately', () => {
    const contacts: Array<Contact & BroadcastContactEligibility> = [
      { ...BASE_CONTACT, id: '1', marketing_opt_in: true },
      { ...BASE_CONTACT, id: '2', marketing_opt_in: false },
      { ...BASE_CONTACT, id: '3', marketing_opt_in: true, marketing_opt_out: true },
      { ...BASE_CONTACT, id: '4', marketing_opt_in: true, unsubscribed_at: '2026-12-10T00:00:00Z' },
      { ...BASE_CONTACT, id: '5', marketing_opt_in: true, invalid_number: true },
      { ...BASE_CONTACT, id: '6', marketing_opt_in: true, service_recovery: true },
    ];

    const mkt = summarizeAudienceEligibility(contacts, 'Marketing', true);
    expect(mkt.summary.eligibleCount).toBe(1);
    expect(mkt.summary.suppressedCount).toBe(5);
    expect(mkt.summary.missingConsentCount).toBe(1);
    expect(mkt.summary.optedOutCount).toBe(1);
    expect(mkt.summary.unsubscribedCount).toBe(1);
    expect(mkt.summary.invalidNumberCount).toBe(1);
    expect(mkt.summary.serviceRecoveryCount).toBe(1);

    // Utility broadcast with allowServiceRecovery includes contacts #1, #2 (no marketing opt-in required), and #6
    const util = summarizeAudienceEligibility(contacts, 'Utility', true);
    expect(util.summary.eligibleCount).toBe(3);
    expect(util.summary.missingConsentCount).toBe(0);
    expect(util.summary.serviceRecoveryCount).toBe(0);
  });

  it('builds the off-CRM personal WhatsApp URL without leading plus', () => {
    expect(buildOffCrmWhatsAppUrl('+965 5000-1234')).toBe(
      'https://wa.me/96550001234',
    );
    expect(buildOffCrmWhatsAppUrl('96550001234')).toBe(
      'https://wa.me/96550001234',
    );
    expect(buildOffCrmWhatsAppUrl('')).toBeNull();
  });

  it('round-trips persisted broadcast metadata for Broadcast Detail page', () => {
    const meta = parsePersistedBroadcastMeta(
      {
        variables: { '1': { type: 'field', value: 'name' } },
        headerMediaUrl: 'https://cdn.example.com/a.jpg',
        discountCode: 'SAVE10',
        buttonParams: { '1': 'summer' },
      },
      {
        replyRouting: {
          defaultAction: { type: 'start_flow', flowId: 'f-1', flowName: 'Promo Flow' },
          buttonRoutes: [],
        },
      },
    );
    expect(meta.headerMediaUrl).toBe('https://cdn.example.com/a.jpg');
    expect(meta.discountCode).toBe('SAVE10');
    expect(meta.buttonParams[1]).toBe('summer');
    expect(meta.replyRouting?.defaultAction.flowName).toBe('Promo Flow');
  });
});
