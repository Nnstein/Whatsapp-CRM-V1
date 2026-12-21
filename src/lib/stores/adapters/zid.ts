/**
 * Zid Universal Store Adapter.
 *
 * Implements `UniversalStoreAdapter` for Zid stores using Merchant Dashboard tokens.
 */

import type { UniversalStoreAdapter, NormalizedProduct, NormalizedOrderPayload } from './types';
import { parseZidCredentials } from '../zid/client';

const ZID_API_BASE = 'https://api.zid.sa/v1';

function resolveLocalizedText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const preferred = [record.ar, record.en, ...Object.values(record)];
    for (const candidate of preferred) {
      if (typeof candidate === 'string') {
        const trimmed = candidate.trim();
        if (trimmed) return trimmed;
      }
    }
  }
  return null;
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

export const zidAdapter: UniversalStoreAdapter = {
  id: 'zid',
  label: 'Zid',

  async fetchProducts(credentials: Record<string, unknown>): Promise<NormalizedProduct[]> {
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
      'Accept-Language': 'en',
    };
    if (parsedCreds.store_id) {
      headers['Store-Id'] = parsedCreds.store_id.trim();
    }

    // Zid paginates the products endpoint — walk pages until a short/empty
    // page is returned. Capped at MAX_PAGES as a safety valve against a
    // misbehaving API returning full pages forever.
    const PER_PAGE = 50;
    const MAX_PAGES = 20; // up to 1,000 products per sync

    const rawProducts: any[] = [];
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

    return rawProducts.map((p: any): NormalizedProduct => {
      // Resolve localized name
      const name = resolveLocalizedText(p.name) ?? 'Unnamed Product';

      // Resolve description (fallback to short_description when description is absent/empty)
      const description =
        resolveLocalizedText(p.description) ?? resolveLocalizedText(p.short_description);

      // Resolve price
      const price = typeof p.price === 'number' ? p.price : parseFloat(String(p.price || '0')) || 0;

      // Resolve primary image (Zid nests image URLs under images[0].image.full_size, etc.)
      const imageUrl =
        Array.isArray(p.images) && p.images.length > 0
          ? extractZidImageUrl(p.images[0])
          : extractZidImageUrl(p.image);

      // Resolve variants
      const variants: Array<{ label: string; priceModifier?: number }> = [];
      if (Array.isArray(p.variants)) {
        for (const v of p.variants) {
          const vName =
            resolveLocalizedText(v.name) ??
            (v.id !== undefined && v.id !== null ? String(v.id) : null);
          if (vName) variants.push({ label: vName, priceModifier: v.price ? Number(v.price) - price : 0 });
        }
      }

      // Resolve tags
      const tags: string[] = [];
      if (Array.isArray(p.categories)) {
        for (const cat of p.categories) {
          const cName = resolveLocalizedText(cat.name);
          if (cName) tags.push(cName);
        }
      }

      return {
        externalId: String(p.id || p.slug || Math.random()),
        name,
        description,
        price,
        currency: p.currency || 'SAR',
        imageUrl,
        variants,
        tags,
        isActive: p.is_draft !== true && p.is_active !== false && p.is_published !== false,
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

    const payload = body as Record<string, any>;
    const order = payload.order || payload.data || payload;

    const externalOrderId = String(order.id || order.code || order.order_id || '');
    if (!externalOrderId) return null;

    // Mobile phone from Zid order customer
    const mobile =
      order.customer?.mobile ||
      order.customer?.phone ||
      order.shipping_address?.phone ||
      order.mobile ||
      '';

    if (!mobile) return null;

    // Status mapping
    const statusCode = String(order.order_status?.code || order.status || '').toLowerCase();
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
      currency: order.currency || 'SAR',
    };
  },
};
