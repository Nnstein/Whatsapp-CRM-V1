import { describe, it, expect } from 'vitest';
import {
  cleanHtmlDescription,
  extractLocalizedRecordMap,
  isCorruptedText,
  isMissingColumnError,
  isValidLanguageCode,
  normalizeLanguageCode,
  pickLocalizedRecordValue,
  resolveLocalizedProduct,
  resolveLocalizedVariantLabel,
} from './i18n';

describe('catalog i18n helpers', () => {
  it('validates and normalizes language codes', () => {
    expect(isValidLanguageCode('en')).toBe(true);
    expect(isValidLanguageCode('ar-SA')).toBe(true);
    expect(isValidLanguageCode('123')).toBe(false);
    expect(isValidLanguageCode('toolonglanguage')).toBe(false);

    expect(normalizeLanguageCode('AR-kw')).toBe('ar');
    expect(normalizeLanguageCode('en_US')).toBe('en');
    expect(normalizeLanguageCode('')).toBe('en');
    expect(normalizeLanguageCode(null)).toBe('en');
    expect(normalizeLanguageCode('123')).toBe('en');
  });

  it('extracts and picks localized record values preferring requested lang then en then ar', () => {
    const bilingual = { ar: 'إضاءة ليكويد جولد', en: 'Liquid Gold', fr: 'Or Liquide' };
    expect(extractLocalizedRecordMap(bilingual)).toEqual({
      ar: 'إضاءة ليكويد جولد',
      en: 'Liquid Gold',
      fr: 'Or Liquide',
    });

    expect(pickLocalizedRecordValue(bilingual)).toBe('Liquid Gold');
    expect(pickLocalizedRecordValue(bilingual, 'en')).toBe('Liquid Gold');
    expect(pickLocalizedRecordValue(bilingual, 'ar')).toBe('إضاءة ليكويد جولد');
    expect(pickLocalizedRecordValue(bilingual, 'fr')).toBe('Or Liquide');
    expect(pickLocalizedRecordValue(bilingual, 'de')).toBe('Liquid Gold');
    expect(pickLocalizedRecordValue({ ar: 'مسودة فقط', en: '   ' }, 'en')).toBe('مسودة فقط');
    expect(pickLocalizedRecordValue({ ar: '????', en: 'Valid' }, 'ar')).toBe('Valid');
  });

  it('cleans HTML tags and detects corrupted placeholder strings', () => {
    expect(isCorruptedText('???? ?????')).toBe(true);
    expect(isCorruptedText('Liquid Gold')).toBe(false);
    expect(
      cleanHtmlDescription('<p style="margin:6px 0px">Soft &amp; silky<br/>brush</p>'),
    ).toBe('Soft & silky\nbrush');
  });

  it('resolves product fields with fallback and strips legacy HTML descriptions', () => {
    const product = {
      name: 'إضاءة ليكويد جولد',
      description: '<p style="margin:6px 0px">وصف قديم</p>',
      categories: ['الوجه'],
      translations: {
        en: {
          name: 'Liquid Gold',
          description: 'Illuminating liquid highlighter',
          categories: ['Face'],
        },
        ar: {
          name: 'إضاءة ليكويد جولد',
          description: 'هايلايتر سائل مضيء',
          categories: ['الوجه'],
        },
      },
    };

    expect(resolveLocalizedProduct(product, 'en')).toEqual({
      name: 'Liquid Gold',
      description: 'Illuminating liquid highlighter',
      categories: ['Face'],
      resolvedLang: 'en',
      availableLanguages: ['en', 'ar'],
    });

    expect(resolveLocalizedProduct(product, 'ar')).toEqual({
      name: 'إضاءة ليكويد جولد',
      description: 'هايلايتر سائل مضيء',
      categories: ['الوجه'],
      resolvedLang: 'ar',
      availableLanguages: ['en', 'ar'],
    });

    // Legacy product with no translations still gets HTML stripped
    const legacy = {
      name: 'Foundation Brush',
      description: '<p style="margin:6px 0px">Soft bristles</p>',
    };
    expect(resolveLocalizedProduct(legacy, 'en').description).toBe('Soft bristles');
  });

  it('resolves variant labels by language with fallback', () => {
    const variant = {
      label: 'Ivory',
      translations: { en: 'Ivory', ar: 'عاجي' },
    };
    expect(resolveLocalizedVariantLabel(variant, 'en')).toBe('Ivory');
    expect(resolveLocalizedVariantLabel(variant, 'ar')).toBe('عاجي');
    expect(resolveLocalizedVariantLabel(variant, 'fr')).toBe('Ivory');
  });

  it('detects missing column errors accurately', () => {
    expect(
      isMissingColumnError(
        { code: '42703', message: 'column catalog_products.translations does not exist' },
        'translations',
      ),
    ).toBe(true);
    expect(
      isMissingColumnError(
        { code: 'PGRST204', message: "Could not find the 'default_language' column of 'accounts'" },
        'default_language',
      ),
    ).toBe(true);
    expect(
      isMissingColumnError(
        { code: '42501', message: 'column translations permission denied' },
        'translations',
      ),
    ).toBe(false);
    expect(
      isMissingColumnError(
        { code: '42703', message: 'column other_col does not exist' },
        'translations',
      ),
    ).toBe(false);
  });
});
