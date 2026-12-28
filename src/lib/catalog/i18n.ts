/**
 * Shared multilingual helpers for product catalog & universal store connectors.
 */

export interface ProductTranslation {
  name?: string;
  description?: string | null;
  categories?: string[];
}

export type ProductTranslations = Record<string, ProductTranslation>;
export type VariantTranslations = Record<string, string>;

export const DEFAULT_CATALOG_LANGUAGE = 'en';

export const CATALOG_LANGUAGE_OPTIONS = [
  { code: 'en', label: 'English (EN)' },
  { code: 'ar', label: 'العربية (AR)' },
  { code: 'fr', label: 'Français (FR)' },
  { code: 'es', label: 'Español (ES)' },
  { code: 'de', label: 'Deutsch (DE)' },
  { code: 'tr', label: 'Türkçe (TR)' },
] as const;

/**
 * Detect text mangled by Excel/ANSI export (e.g. "???? ?????" or replacement chars).
 */
export function isCorruptedText(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (!/[?\uFFFD]/.test(trimmed)) return false;
  // Strip question marks, replacement chars, whitespace, and punctuation.
  const remaining = trimmed.replace(/[?\uFFFD\s\-_.,:;'"()[\]{}/\\|!@#$%^&*+=<>~`]/g, '');
  return remaining.length === 0;
}

/**
 * Strip HTML tags from rich descriptions (e.g. Zid API/export) while keeping readable spacing.
 */
export function cleanHtmlDescription(raw: string): string | null {
  if (!raw) return null;
  const normalized = raw
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|li|tr|h[1-6]|ul|ol|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!normalized || isCorruptedText(normalized)) return null;
  return normalized;
}

/**
 * Validates a BCP-47 style short language code (e.g. "en", "ar", "en-US").
 */
export function isValidLanguageCode(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^[a-z]{2,5}(?:[-_][a-z0-9]{2,8})?$/i.test(value.trim());
}

/**
 * Normalizes a language tag to a lowercase primary subtag (default: 'en').
 */
export function normalizeLanguageCode(value?: string | null): string {
  if (!value || typeof value !== 'string') return DEFAULT_CATALOG_LANGUAGE;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return DEFAULT_CATALOG_LANGUAGE;
  const primary = trimmed.split(/[-_]/)[0];
  return /^[a-z]{2,5}$/.test(primary) ? primary : DEFAULT_CATALOG_LANGUAGE;
}

/**
 * Extracts all non-empty localized string values from a map like `{ en: '...', ar: '...' }`.
 */
export function extractLocalizedRecordMap(
  value: unknown,
  clean?: (s: string) => string | null,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return result;
  }

  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    if (typeof rawVal !== 'string') continue;
    const key = rawKey.trim().toLowerCase().split(/[-_]/)[0];
    if (!/^[a-z]{2,5}$/.test(key)) continue;

    const processed = clean ? clean(rawVal) : rawVal.trim();
    if (!processed || isCorruptedText(processed)) continue;
    if (!(key in result)) {
      result[key] = processed;
    }
  }

  return result;
}

/**
 * Picks the best localized string value from either a plain string or `{ en, ar, ... }` record.
 * Priority: preferredLang -> 'en' -> 'ar' -> any other non-empty value.
 */
export function pickLocalizedRecordValue(
  value: unknown,
  preferredLang: string = DEFAULT_CATALOG_LANGUAGE,
  clean?: (s: string) => string | null,
): string | null {
  if (typeof value === 'string') {
    const processed = clean ? clean(value) : value.trim();
    if (!processed || isCorruptedText(processed)) return null;
    return processed;
  }

  const map = extractLocalizedRecordMap(value, clean);
  const keys = Object.keys(map);
  if (keys.length === 0) return null;

  const lang = normalizeLanguageCode(preferredLang);
  const ordered = [lang, 'en', 'ar', ...keys];
  for (const candidateKey of ordered) {
    if (map[candidateKey]) return map[candidateKey];
  }

  return null;
}

function sanitizeDescription(desc: string | null | undefined): string | null {
  if (!desc) return null;
  if (/<[a-z][\s\S]*>/i.test(desc)) {
    return cleanHtmlDescription(desc);
  }
  const trimmed = desc.trim();
  if (!trimmed || isCorruptedText(trimmed)) return null;
  return trimmed;
}

export interface LocalizableProduct {
  name: string;
  description?: string | null;
  categories?: string[];
  translations?: ProductTranslations | null;
}

export interface ResolvedLocalizedProduct {
  name: string;
  description: string | null;
  categories: string[];
  resolvedLang: string;
  availableLanguages: string[];
}

/**
 * Resolves a product's display fields for the chosen language with graceful fallback
 * (`translations[lang]` -> `translations.en` -> top-level product fields).
 */
export function resolveLocalizedProduct(
  product: LocalizableProduct,
  preferredLang: string = DEFAULT_CATALOG_LANGUAGE,
): ResolvedLocalizedProduct {
  const lang = normalizeLanguageCode(preferredLang);
  const translations =
    product.translations && typeof product.translations === 'object' && !Array.isArray(product.translations)
      ? product.translations
      : {};

  const availableLanguages = Object.keys(translations).filter((code) => {
    const t = translations[code];
    return Boolean(
      t &&
        ((typeof t.name === 'string' && t.name.trim()) ||
          (typeof t.description === 'string' && t.description.trim()) ||
          (Array.isArray(t.categories) && t.categories.length > 0)),
    );
  });

  const preferred = translations[lang];
  const fallbackEn = lang !== 'en' ? translations.en : undefined;

  let resolvedLang = lang;
  let name = '';
  if (preferred?.name && preferred.name.trim() && !isCorruptedText(preferred.name)) {
    name = preferred.name.trim();
  } else if (fallbackEn?.name && fallbackEn.name.trim() && !isCorruptedText(fallbackEn.name)) {
    name = fallbackEn.name.trim();
    resolvedLang = 'en';
  } else {
    name = product.name;
    resolvedLang = availableLanguages.includes(lang) ? lang : DEFAULT_CATALOG_LANGUAGE;
  }

  let description: string | null = null;
  const preferredDesc = sanitizeDescription(preferred?.description);
  const fallbackEnDesc = sanitizeDescription(fallbackEn?.description);
  const topLevelDesc = sanitizeDescription(product.description);
  if (preferredDesc !== null) {
    description = preferredDesc;
  } else if (fallbackEnDesc !== null) {
    description = fallbackEnDesc;
  } else {
    description = topLevelDesc;
  }

  let categories: string[] = [];
  if (Array.isArray(preferred?.categories) && preferred.categories.length > 0) {
    categories = preferred.categories;
  } else if (Array.isArray(fallbackEn?.categories) && fallbackEn.categories.length > 0) {
    categories = fallbackEn.categories;
  } else if (Array.isArray(product.categories)) {
    categories = product.categories;
  }

  return {
    name,
    description,
    categories,
    resolvedLang,
    availableLanguages,
  };
}

/**
 * Resolves a variant label for the chosen language with graceful fallback.
 */
export function resolveLocalizedVariantLabel(
  variant: { label: string; translations?: VariantTranslations | null },
  preferredLang: string = DEFAULT_CATALOG_LANGUAGE,
): string {
  const lang = normalizeLanguageCode(preferredLang);
  const translations = variant.translations;
  if (translations && typeof translations === 'object') {
    const preferred = translations[lang];
    if (preferred && preferred.trim() && !isCorruptedText(preferred)) {
      return preferred.trim();
    }
    const en = translations.en;
    if (en && en.trim() && !isCorruptedText(en)) {
      return en.trim();
    }
  }
  return variant.label;
}

/**
 * Detects Postgres / PostgREST missing-column errors so deployments stay resilient
 * before migration 055 is applied.
 */
export function isMissingColumnError(
  error: { code?: string; message?: string } | null | undefined,
  columnName: string,
): boolean {
  if (!error) return false;
  if (error.code !== '42703' && error.code !== 'PGRST204') return false;
  return (error.message || '').toLowerCase().includes(columnName.toLowerCase());
}
