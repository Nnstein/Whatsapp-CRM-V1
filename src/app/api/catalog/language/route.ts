import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import {
  isMissingColumnError,
  isValidLanguageCode,
  normalizeLanguageCode,
  resolveLocalizedProduct,
  resolveLocalizedVariantLabel,
  type ProductTranslations,
  type VariantTranslations,
} from '@/lib/catalog/i18n';

interface ProductRow {
  id: string;
  name: string;
  description: string | null;
  categories: string[] | null;
  variants: Array<Record<string, unknown>> | null;
  translations: ProductTranslations | null;
}

/**
 * POST /api/catalog/language
 *
 * Updates the workspace's preferred catalog language (`accounts.default_language`)
 * and refreshes top-level `catalog_products` display fields from stored `translations`
 * so both Prima UI and the WhatsApp AI/cart agent use the selected language immediately.
 * Admin+ only.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');

    const rl = checkRateLimit(userId, RATE_LIMITS.adminAction);
    if (!rl.success) return rateLimitResponse(rl);

    const body = (await request.json().catch(() => null)) as { language?: unknown } | null;
    if (!isValidLanguageCode(body?.language)) {
      return NextResponse.json(
        { error: "'language' must be a valid language code (e.g. 'en', 'ar')" },
        { status: 400 },
      );
    }

    const language = normalizeLanguageCode(body.language);
    let migrationPending = false;

    // 1. Persist workspace default language
    const { error: acctErr } = await supabase
      .from('accounts')
      .update({ default_language: language })
      .eq('id', accountId);

    if (acctErr) {
      if (isMissingColumnError(acctErr, 'default_language')) {
        migrationPending = true;
      } else {
        console.error('[catalog/language] failed to update account default_language:', acctErr);
        return NextResponse.json({ error: 'Failed to update workspace language' }, { status: 500 });
      }
    }

    // 2. Apply stored translations onto top-level product columns
    const { data: rows, error: fetchErr } = await supabase
      .from('catalog_products')
      .select('id, name, description, categories, variants, translations')
      .eq('account_id', accountId);

    if (fetchErr) {
      if (isMissingColumnError(fetchErr, 'translations')) {
        return NextResponse.json({
          ok: true,
          language,
          updated_count: 0,
          total_products: 0,
          has_translations_count: 0,
          migration_pending: true,
        });
      }
      console.error('[catalog/language] failed to fetch products:', fetchErr);
      return NextResponse.json({ error: 'Failed to load catalog products' }, { status: 500 });
    }

    const products = (rows ?? []) as ProductRow[];
    let updatedCount = 0;
    let hasTranslationsCount = 0;

    for (const p of products) {
      const translations =
        p.translations && typeof p.translations === 'object' && !Array.isArray(p.translations)
          ? p.translations
          : {};
      const hasLangEntry = Boolean(translations[language]);

      const rawVariants = Array.isArray(p.variants) ? p.variants : [];
      let variantChanged = false;
      const nextVariants = rawVariants.map((v) => {
        const currentLabel = typeof v.label === 'string' ? v.label : '';
        const vTranslations =
          v.translations && typeof v.translations === 'object' && !Array.isArray(v.translations)
            ? (v.translations as VariantTranslations)
            : undefined;
        const nextLabel = resolveLocalizedVariantLabel(
          { label: currentLabel, translations: vTranslations },
          language,
        );
        if (nextLabel !== currentLabel) {
          variantChanged = true;
          return { ...v, label: nextLabel };
        }
        return v;
      });

      if (hasLangEntry || variantChanged) {
        hasTranslationsCount++;
      }
      if (!hasLangEntry && !variantChanged) {
        continue;
      }

      const resolved = resolveLocalizedProduct(
        {
          name: p.name,
          description: p.description,
          categories: Array.isArray(p.categories) ? p.categories : [],
          translations,
        },
        language,
      );

      const currentCats = Array.isArray(p.categories) ? p.categories : [];
      const categoriesChanged =
        JSON.stringify(resolved.categories) !== JSON.stringify(currentCats);
      const changed =
        resolved.name !== p.name ||
        resolved.description !== p.description ||
        categoriesChanged ||
        variantChanged;

      if (!changed) continue;

      const { error: updateErr } = await supabase
        .from('catalog_products')
        .update({
          name: resolved.name,
          description: resolved.description,
          categories: resolved.categories,
          tags: resolved.categories,
          ...(variantChanged ? { variants: nextVariants } : {}),
        })
        .eq('id', p.id)
        .eq('account_id', accountId);

      if (updateErr) {
        console.error(`[catalog/language] failed to update product ${p.id}:`, updateErr);
        continue;
      }
      updatedCount++;
    }

    return NextResponse.json({
      ok: true,
      language,
      updated_count: updatedCount,
      total_products: products.length,
      has_translations_count: hasTranslationsCount,
      migration_pending: migrationPending,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
