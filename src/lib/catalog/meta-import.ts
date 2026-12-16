import type { MetaCatalogProduct } from '@/lib/whatsapp/meta-api';

export interface MetaImportExistingProduct {
  id: string;
  sku?: string | null;
  meta_product_id?: string | null;
  meta_retailer_id?: string | null;
  meta_catalog_id?: string | null;
}

export interface MetaImportValues {
  sku: string;
  name: string;
  description: string | null;
  price: number;
  sale_price: number | null;
  currency: string;
  quantity: string;
  categories: string[];
  image_url: string | null;
  images: string[];
  is_active: true;
  meta_product_id: string;
  meta_retailer_id: string;
  meta_catalog_id: string;
}

export type MetaImportAction =
  | { type: 'insert'; remoteId: string; row: MetaImportValues & { sort_order: number } }
  | { type: 'update'; remoteId: string; id: string; row: MetaImportValues }
  | { type: 'skip'; remoteId: string; reason: string };

const CURRENCY_ALIASES: Record<string, string> = {
  KD: 'KWD',
  'د.ك': 'KWD',
  '€': 'EUR',
  '£': 'GBP',
  '₹': 'INR',
  'ر.س': 'SAR',
};

function normalizeCurrency(value?: string | null): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (CURRENCY_ALIASES[text]) return CURRENCY_ALIASES[text];
  const upper = text.toUpperCase();
  return CURRENCY_ALIASES[upper] ?? (/^[A-Z]{3}$/.test(upper) ? upper : null);
}

function findCurrencyAlias(text: string): string | null {
  for (const [alias, code] of Object.entries(CURRENCY_ALIASES)) {
    if (/^[A-Za-z]+$/.test(alias)) {
      if (new RegExp(`\\b${alias}\\b`, 'i').test(text)) return code;
    } else if (text.includes(alias)) {
      return code;
    }
  }
  return null;
}

function parseMoney(value: unknown): { amount: number; currency: string | null } | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? { amount: value, currency: null } : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const amountMatch = text.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  if (!amountMatch) return null;
  const amount = Number(amountMatch[0]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const aliasCurrency = findCurrencyAlias(text);
  const code = text.match(/\b[A-Za-z]{3}\b/)?.[0] ?? null;
  return { amount, currency: aliasCurrency ?? normalizeCurrency(code) };
}

function normalizeProduct(
  raw: MetaCatalogProduct,
  catalogId: string,
  defaultCurrency: string,
  sortOrder: number,
): { values: MetaImportValues & { sort_order: number } } | { reason: string } {
  const id = raw.id?.trim() ?? '';
  const retailerId = raw.retailer_id?.trim() ?? '';
  const name = raw.name?.trim() ?? '';
  if (!id) return { reason: 'Missing Meta product ID.' };
  if (!retailerId) return { reason: 'Missing retailer ID.' };
  if (!name) return { reason: 'Missing product name.' };

  const mainPrice = parseMoney(raw.price);
  if (!mainPrice) return { reason: 'Missing or invalid non-negative price.' };

  const salePrice = parseMoney(raw.sale_price);
  if (raw.sale_price !== null && raw.sale_price !== undefined && raw.sale_price !== '' && !salePrice) {
    return { reason: 'Invalid sale price.' };
  }

  const fallbackCurrency = normalizeCurrency(defaultCurrency) ?? 'SAR';
  const currency =
    normalizeCurrency(raw.currency) ??
    mainPrice.currency ??
    salePrice?.currency ??
    fallbackCurrency;

  const cover = raw.image_url?.trim() || null;
  const images = [
    ...new Set(
      [cover, ...(raw.additional_image_urls ?? [])]
        .filter((url): url is string => typeof url === 'string' && !!url.trim())
        .map((url) => url.trim()),
    ),
  ];

  const quantity =
    typeof raw.inventory === 'number' && Number.isFinite(raw.inventory) && raw.inventory >= 0
      ? String(Math.trunc(raw.inventory))
      : raw.availability?.trim().toLowerCase() === 'out of stock'
        ? '0'
        : 'Infinite';

  return {
    values: {
      sku: retailerId,
      name,
      description: raw.description?.trim() || null,
      price: mainPrice.amount,
      sale_price: salePrice?.amount ?? null,
      currency,
      quantity,
      categories: raw.category?.trim() ? [raw.category.trim()] : [],
      image_url: cover,
      images,
      is_active: true,
      meta_product_id: id,
      meta_retailer_id: retailerId,
      meta_catalog_id: catalogId,
      sort_order: sortOrder,
    },
  };
}

/**
 * Compute deterministic insert/update/skip actions for importing Meta catalog
 * items into an existing set of Prima products for one Meta catalog.
 */
export function planMetaCatalogImport(
  remote: MetaCatalogProduct[],
  existing: MetaImportExistingProduct[],
  catalogId: string,
  defaultCurrency: string,
): MetaImportAction[] {
  const actions: MetaImportAction[] = [];
  const seenProductIds = new Set<string>();
  const seenRetailerIds = new Map<string, string>();
  const claimedLocalIds = new Set<string>();

  for (const [index, raw] of remote.entries()) {
    const normalized = normalizeProduct(raw, catalogId, defaultCurrency, index);
    if ('reason' in normalized) {
      actions.push({ type: 'skip', remoteId: raw.id || `row-${index + 1}`, reason: normalized.reason });
      continue;
    }

    const values = normalized.values;
    const { meta_product_id: productId, meta_retailer_id: retailerId } = values;

    if (seenProductIds.has(productId)) {
      actions.push({ type: 'skip', remoteId: productId, reason: 'Repeated Meta product ID.' });
      continue;
    }
    const previousProductId = seenRetailerIds.get(retailerId);
    if (previousProductId && previousProductId !== productId) {
      actions.push({ type: 'skip', remoteId: productId, reason: 'Repeated retailer ID belongs to a different Meta product.' });
      continue;
    }
    seenProductIds.add(productId);
    seenRetailerIds.set(retailerId, productId);

    const productMatches = existing.filter(
      (p) => p.meta_catalog_id === catalogId && p.meta_product_id === productId,
    );
    if (productMatches.length > 1) {
      actions.push({ type: 'skip', remoteId: productId, reason: 'Multiple Prima products have this Meta product ID.' });
      continue;
    }
    let match = productMatches[0];

    if (!match) {
      const retailerMatches = existing.filter((p) => {
        if (p.meta_catalog_id === catalogId && p.meta_retailer_id === retailerId) {
          return !p.meta_product_id || p.meta_product_id === productId;
        }
        if (p.id === retailerId) {
          if (p.meta_catalog_id && p.meta_catalog_id !== catalogId) return false;
          if (p.meta_product_id && p.meta_product_id !== productId) return false;
          return true;
        }
        return false;
      });
      if (retailerMatches.length > 1) {
        actions.push({ type: 'skip', remoteId: productId, reason: 'Multiple Prima products have this retailer ID.' });
        continue;
      }
      match = retailerMatches[0];
    }

    if (!match) {
      const skuMatches = existing.filter((p) => {
        if (p.sku?.trim() !== retailerId) return false;
        if (p.meta_catalog_id && p.meta_catalog_id !== catalogId) return false;
        if (p.meta_product_id && p.meta_product_id !== productId) return false;
        if (p.meta_retailer_id && p.meta_retailer_id !== retailerId) return false;
        return true;
      });
      if (skuMatches.length > 1) {
        actions.push({
          type: 'skip',
          remoteId: productId,
          reason: `Ambiguous SKU "${retailerId}" matches multiple Prima products.`,
        });
        continue;
      }
      match = skuMatches[0];
    }

    if (match) {
      if (claimedLocalIds.has(match.id)) {
        actions.push({
          type: 'skip',
          remoteId: productId,
          reason: 'Another Meta product in this import already matched the same Prima product.',
        });
        continue;
      }
      claimedLocalIds.add(match.id);
      const updateValues = { ...values } as Partial<typeof values>;
      delete updateValues.sort_order;
      const row = updateValues as MetaImportValues;
      if (retailerId === match.id && match.sku?.trim()) row.sku = match.sku.trim();
      actions.push({ type: 'update', remoteId: productId, id: match.id, row });
    } else {
      actions.push({ type: 'insert', remoteId: productId, row: values });
    }
  }

  return actions;
}
