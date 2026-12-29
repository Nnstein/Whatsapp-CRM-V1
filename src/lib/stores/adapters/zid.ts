/**
 * Zid Universal Store Adapter.
 *
 * Implements `UniversalStoreAdapter` for Zid stores using Merchant Dashboard tokens.
 */

import type {
  UniversalStoreAdapter,
  NormalizedProduct,
  NormalizedProductVariant,
  NormalizedOrderPayload,
} from './types';
import {
  cleanHtmlDescription,
  extractLocalizedRecordMap,
  normalizeLanguageCode,
  pickLocalizedRecordValue,
  type ProductTranslations,
} from '@/lib/catalog/i18n';
import { parseZidCredentials } from '../zid/client';

const ZID_API_BASE = 'https://api.zid.sa/v1';

function extractZidImageUrls(rawImages: unknown, fallbackImage: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (url: string | null) => {
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  };
  if (Array.isArray(rawImages)) {
    for (const img of rawImages) {
      push(extractZidImageUrl(img));
    }
  }
  if (out.length === 0) {
    push(extractZidImageUrl(fallbackImage));
  }
  return out;
}

function parseOptionalPrice(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function resolveZidQuantity(record: Record<string, unknown>): string {
  if (record.is_infinite === true) return 'Infinite';
  if (record.quantity !== undefined && record.quantity !== null) {
    const str = String(record.quantity).trim();
    if (str) return str;
  }
  return 'Infinite';
}

function extractZidImageUrl(img: unknown): string | null {
  if (typeof img === 'string') {
    const trimmed = img.trim();
    return trimmed || null;
  }
  if (img && typeof img === 'object') {
    const record = img as Record<string, unknown>;
    for (const key of ['url', 'full_size', 'large', 'medium', 'small', 'thumbnail']) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
    if (record.image !== undefined) {
      return extractZidImageUrl(record.image);
    }
  }
  return null;
}

function extractCurrencyCode(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value.trim().toUpperCase();
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    for (const key of ['code', 'iso_code', 'currency_code']) {
      const candidate = rec[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim().toUpperCase();
      }
    }
  }
  return null;
}

export const zidAdapter: UniversalStoreAdapter = {
  id: 'zid',
  label: 'Zid',

  async fetchProducts(
    credentials: Record<string, unknown>,
    options?: { preferredLanguage?: string; defaultCurrency?: string },
  ): Promise<NormalizedProduct[]> {
    const preferredLang = normalizeLanguageCode(options?.preferredLanguage);
    const fallbackCurrency =
      typeof options?.defaultCurrency === 'string' && options.defaultCurrency.trim()
        ? options.defaultCurrency.trim().toUpperCase()
        : 'SAR';
    const jsonStr = typeof credentials === 'string' ? credentials : JSON.stringify(credentials);
    const parsedCreds = parseZidCredentials(jsonStr);

    // Zid requires BOTH tokens, and they are different values:
    //   Authorization: Bearer <authorization_token>  (app-level JWT)
    //   X-Manager-Token: <access_token>              (per-store Manager Token)
    const managerToken = (parsedCreds.access_token || parsedCreds.manager_token || '').trim();
    const authToken = (parsedCreds.authorization_token || parsedCreds.auth_token || '').trim();

    if (!authToken) {
      throw new Error(
        'Zid connection is missing its Authorization Token — update it in Settings → Stores with BOTH the Authorization Token (JWT) and the Manager Token.',
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${authToken.replace(/^bearer\s+/i, '')}`,
      'X-Manager-Token': managerToken,
      'Access-Token': managerToken,
      Role: 'Manager',
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Language': preferredLang,
    };
    if (parsedCreds.store_id) {
      headers['Store-Id'] = parsedCreds.store_id.trim();
    }

    // Zid paginates the products endpoint — walk pages until a short/empty
    // page is returned. Capped at MAX_PAGES as a safety valve against a
    // misbehaving API returning full pages forever.
    const PER_PAGE = 50;
    const MAX_PAGES = 20; // up to 1,000 products per sync

    const rawProducts: Array<Record<string, unknown>> = [];
    let bodyCurrency: string | null = null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await fetch(
        `${ZID_API_BASE}/products/?page=${page}&page_size=${PER_PAGE}`,
        {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(15_000),
        },
      );

      if (!response.ok) {
        const errSnippet = (await response.text().catch(() => '')).slice(0, 300);
        // Page 1 failing is fatal — that's where auth/permission errors
        // surface, and there's nothing partial to salvage. A LATER page
        // failing shouldn't nuke an otherwise-good sync: keep what we
        // already pulled and stop paginating.
        if (page === 1) {
          console.error(
            `[zid] fetchProducts page 1 failed (HTTP ${response.status}):`,
            errSnippet,
          );
          throw new Error(`Zid API error (HTTP ${response.status}) when fetching products (page 1).`);
        }
        console.warn(
          `[zid] page ${page} failed (HTTP ${response.status}); syncing ${rawProducts.length} products from earlier pages.`,
          errSnippet,
        );
        break;
      }

      const body = await response.json();
      if (!bodyCurrency) {
        bodyCurrency =
          extractCurrencyCode(body?.currency) ??
          extractCurrencyCode(body?.store?.currency) ??
          extractCurrencyCode(body?.data?.currency);
      }
      const pageProducts = Array.isArray(body?.products)
        ? body.products
        : Array.isArray(body?.data?.products)
        ? body.data.products
        : Array.isArray(body?.results)
        ? body.results
        : [];

      rawProducts.push(...pageProducts);

      // Short or empty page (or explicit null next pointer) → end of catalog.
      if (pageProducts.length < PER_PAGE || body?.next === null) break;
    }

    return rawProducts.map((p): NormalizedProduct => {
      // Extract all localized maps so Prima stores every language Zid returns
      const nameMap = extractLocalizedRecordMap(p.name);
      const descMap = extractLocalizedRecordMap(p.description, cleanHtmlDescription);
      const shortDescMap = extractLocalizedRecordMap(p.short_description, cleanHtmlDescription);

      const categoryMaps: Array<Record<string, string>> = [];
      const categories: string[] = [];
      if (Array.isArray(p.categories)) {
        for (const cat of p.categories) {
          const catMap = extractLocalizedRecordMap(cat?.name);
          if (Object.keys(catMap).length > 0) {
            categoryMaps.push(catMap);
          }
          const cName = pickLocalizedRecordValue(cat?.name, preferredLang);
          if (cName) categories.push(cName);
        }
      }

      const localeCodes = new Set<string>([
        ...Object.keys(nameMap),
        ...Object.keys(descMap),
        ...Object.keys(shortDescMap),
      ]);
      for (const cmap of categoryMaps) {
        for (const code of Object.keys(cmap)) localeCodes.add(code);
      }

      const translations: ProductTranslations = {};
      for (const code of localeCodes) {
        const entry: ProductTranslations[string] = {};
        if (nameMap[code]) entry.name = nameMap[code];
        const localizedDesc = descMap[code] ?? shortDescMap[code];
        if (localizedDesc) entry.description = localizedDesc;
        const localizedCats = categoryMaps.map((cm) => cm[code]).filter(Boolean);
        if (localizedCats.length > 0) entry.categories = localizedCats;
        if (entry.name || entry.description || entry.categories) {
          translations[code] = entry;
        }
      }

      // Resolve top-level fields in workspace preferred language (default 'en')
      const name = pickLocalizedRecordValue(p.name, preferredLang) ?? 'Unnamed Product';
      const description =
        pickLocalizedRecordValue(p.description, preferredLang, cleanHtmlDescription) ??
        pickLocalizedRecordValue(p.short_description, preferredLang, cleanHtmlDescription);

      // Resolve price, sale price, SKU, stock
      const price = typeof p.price === 'number' ? p.price : parseFloat(String(p.price || '0')) || 0;
      const salePrice = parseOptionalPrice(p.sale_price);
      const sku = typeof p.sku === 'string' && p.sku.trim() ? p.sku.trim() : null;
      const quantity = resolveZidQuantity(p);

      // Resolve full image gallery (Zid nests URLs under images[i].image.full_size, etc.)
      const images = extractZidImageUrls(p.images, p.image);
      const imageUrl = images[0] ?? null;

      // Resolve variants with localized names & optional SKU/price/stock/image
      const variants: NormalizedProductVariant[] = [];
      if (Array.isArray(p.variants)) {
        for (const v of p.variants) {
          const vTranslations = extractLocalizedRecordMap(v.name);
          const vName =
            pickLocalizedRecordValue(v.name, preferredLang) ??
            (v.id !== undefined && v.id !== null ? String(v.id) : null);
          if (!vName) continue;

          const vPrice = parseOptionalPrice(v.price);
          const vSalePrice = parseOptionalPrice(v.sale_price);
          const vSku = typeof v.sku === 'string' && v.sku.trim() ? v.sku.trim() : undefined;
          const vQty =
            v.is_infinite === true
              ? 'Infinite'
              : v.quantity !== undefined && v.quantity !== null && String(v.quantity).trim() !== ''
                ? String(v.quantity).trim()
                : undefined;
          const vImages = extractZidImageUrls(v.images, v.image);
          const vImageUrl = vImages[0] ?? undefined;

          const variant: NormalizedProductVariant = {
            label: vName,
            priceModifier: vPrice !== null ? vPrice - price : 0,
            ...(vSku ? { sku: vSku } : {}),
            ...(vPrice !== null ? { price: vPrice } : {}),
            ...(vSalePrice !== null ? { sale_price: vSalePrice } : {}),
            ...(vQty ? { quantity: vQty } : {}),
            ...(vImageUrl ? { image_url: vImageUrl } : {}),
            ...(Object.keys(vTranslations).length > 0 ? { translations: vTranslations } : {}),
          };
          variants.push(variant);
        }
      }

      return {
        externalId: String(p.id || p.slug || Math.random()),
        sku,
        name,
        description,
        price,
        salePrice,
        currency:
          extractCurrencyCode(p.currency) ??
          extractCurrencyCode(p.currency_code) ??
          bodyCurrency ??
          fallbackCurrency,
        quantity,
        imageUrl,
        images,
        categories,
        variants,
        tags: categories,
        isActive: p.is_draft !== true && p.is_active !== false && p.is_published !== false,
        ...(Object.keys(translations).length > 0 ? { translations } : {}),
      };
    });
  },

  async generateCheckoutUrl(credentials: Record<string, unknown>, cart): Promise<string | null> {
    // If store URL is known or provided in credentials, return formatted URL
    const storeUrl = typeof credentials.store_url === 'string' ? credentials.store_url.trim() : null;
    if (storeUrl) {
      return `${storeUrl.replace(/\/+$/, '')}/cart`;
    }
    return null;
  },

  parseOrderWebhook(headers: Headers, body: unknown): NormalizedOrderPayload | null {
    if (!body || typeof body !== 'object') return null;

    const payload = body as Record<string, Record<string, unknown> | unknown>;
    const order = (payload.order || payload.data || payload) as Record<string, unknown>;

    const externalOrderId = String(order.id || order.code || order.order_id || '');
    if (!externalOrderId) return null;

    // Mobile phone from Zid order customer
    const customer = order.customer as Record<string, unknown> | undefined;
    const shippingAddress = order.shipping_address as Record<string, unknown> | undefined;
    const mobile =
      customer?.mobile ||
      customer?.phone ||
      shippingAddress?.phone ||
      order.mobile ||
      '';

    if (!mobile) return null;

    // Status mapping
    const orderStatus = order.order_status as Record<string, unknown> | undefined;
    const statusCode = String(orderStatus?.code || order.status || '').toLowerCase();
    let status: 'paid' | 'pending' | 'cancelled' = 'pending';
    if (['paid', 'completed', 'delivered', 'processing', 'ready_for_shipping', 'shipped'].includes(statusCode)) {
      status = 'paid';
    } else if (['cancelled', 'canceled', 'refunded', 'failed'].includes(statusCode)) {
      status = 'cancelled';
    }

    const totalAmount = typeof order.order_total === 'number'
      ? order.order_total
      : parseFloat(String(order.order_total || order.total || '0')) || 0;

    return {
      externalOrderId,
      customerPhone: String(mobile),
      status,
      totalAmount,
      currency: typeof order.currency === 'string' && order.currency.trim() ? order.currency.trim() : 'SAR',
    };
  },
};
