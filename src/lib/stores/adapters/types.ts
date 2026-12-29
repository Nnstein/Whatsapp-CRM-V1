/**
 * Universal Store Adapter Types & Interface definition.
 *
 * Every e-commerce store connector (Zid, Salla, Shopify, WooCommerce, Generic Webhook)
 * implements this single interface.
 */

import type { ProductTranslations, VariantTranslations } from '@/lib/catalog/i18n';

export interface NormalizedProductVariant {
  label: string;
  sku?: string;
  price?: number;
  sale_price?: number | null;
  quantity?: string;
  image_url?: string | null;
  priceModifier?: number;
  option_name?: string;
  translations?: VariantTranslations;
}

export interface NormalizedProduct {
  externalId: string;
  sku?: string | null;
  name: string;
  description: string | null;
  price: number;
  salePrice?: number | null;
  currency: string;
  quantity?: string;
  imageUrl: string | null;
  images?: string[];
  categories?: string[];
  variants: NormalizedProductVariant[];
  tags: string[];
  isActive: boolean;
  translations?: ProductTranslations;
}

export interface NormalizedOrderItem {
  productName: string;
  quantity: number;
  price: number;
}

export interface NormalizedOrderPayload {
  externalOrderId: string;
  customerPhone: string;
  status: 'paid' | 'pending' | 'cancelled';
  totalAmount: number;
  currency: string;
  items?: NormalizedOrderItem[];
}

export interface UniversalStoreAdapter {
  /** Connector type ID matching store_connections.connector_type (e.g. 'zid', 'generic') */
  id: string;
  label: string;

  /** Fetch normalized product list from store API (if supported by platform) */
  fetchProducts?(
    credentials: Record<string, unknown>,
    options?: { preferredLanguage?: string; defaultCurrency?: string }
  ): Promise<NormalizedProduct[]>;

  /** Generate store pre-filled checkout link for a cart (if supported by platform) */
  generateCheckoutUrl?(
    credentials: Record<string, unknown>,
    cart: {
      items: Array<{ product_name: string; product_price: number; quantity: number; variant_label?: string | null }>;
      total: number;
      currency: string;
    }
  ): Promise<string | null>;

  /** Parse incoming HTTP webhook request body into a normalized order payload */
  parseOrderWebhook?(
    headers: Headers,
    body: unknown
  ): NormalizedOrderPayload | null;
}
