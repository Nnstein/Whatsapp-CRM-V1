import type { SupabaseClient } from '@supabase/supabase-js'

export interface MetaOrderItem {
  product_retailer_id: string
  product_id: string | null
  product_name: string
  quantity: number
  item_price: number
  currency: string
}

export interface MetaOrderData {
  catalog_id: string
  text?: string | null
  currency: string
  total: number
  product_items: MetaOrderItem[]
}

export interface MetaOrderProductRow {
  id: string
  name: string
  sku?: string | null
  meta_catalog_id?: string | null
  meta_retailer_id?: string | null
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === 'boolean') return null
  if (typeof value === 'string' && !value.trim()) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** Parse Meta's native order object without losing the submitted cart values. */
export function parseMetaOrder(value: unknown): MetaOrderData | null {
  const input = record(value)
  const catalogId = nonEmptyString(input?.catalog_id)
  if (!input || !catalogId || !Array.isArray(input.product_items) || input.product_items.length === 0) {
    return null
  }

  const items: MetaOrderItem[] = []
  for (const value of input.product_items) {
    const item = record(value)
    const retailerId = nonEmptyString(item?.product_retailer_id)
    const quantity = finiteNumber(item?.quantity)
    const price = finiteNumber(item?.item_price)
    const currency = nonEmptyString(item?.currency)?.toUpperCase()
    if (
      !retailerId || quantity === null || !Number.isInteger(quantity) || quantity <= 0 ||
      price === null || price < 0 || !currency || !/^[A-Z]{3}$/.test(currency)
    ) {
      return null
    }
    if (items.length > 0 && items[0].currency !== currency) return null
    items.push({
      product_retailer_id: retailerId,
      product_id: null,
      product_name: retailerId,
      quantity,
      item_price: price,
      currency,
    })
  }

  return {
    catalog_id: catalogId,
    text: typeof input.text === 'string' ? input.text : null,
    currency: items[0].currency,
    total: items.reduce((sum, item) => sum + item.item_price * item.quantity, 0),
    product_items: items,
  }
}

/** Attach local product IDs/names while preserving the customer's submitted order. */
export function enrichMetaOrder(
  order: MetaOrderData,
  products: MetaOrderProductRow[],
): MetaOrderData {
  return {
    ...order,
    product_items: order.product_items.map((item) => {
      const retailerId = item.product_retailer_id
      const linked = products.find((product) =>
        product.meta_catalog_id === order.catalog_id && product.meta_retailer_id === retailerId
      )
      const legacy = products.find((product) =>
        product.id === retailerId && (!product.meta_catalog_id || product.meta_catalog_id === order.catalog_id)
      )
      const skuMatches = products.filter((product) =>
        product.sku === retailerId && (!product.meta_catalog_id || product.meta_catalog_id === order.catalog_id)
      )
      const product = linked ?? legacy ?? (skuMatches.length === 1 ? skuMatches[0] : undefined)
      return product
        ? { ...item, product_id: product.id, product_name: product.name }
        : item
    }),
  }
}

export function formatMetaMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      currencyDisplay: 'code',
    }).format(amount).replace(/\u00a0/g, ' ')
  } catch {
    return `${currency} ${amount.toFixed(2)}`
  }
}

export function formatMetaOrderPreview(order: MetaOrderData): string {
  const quantity = order.product_items.reduce((sum, item) => sum + item.quantity, 0)
  return `WhatsApp cart: ${quantity} ${quantity === 1 ? 'item' : 'items'} · ${formatMetaMoney(order.total, order.currency)}`
}

/** The SQL function replaces the open cart atomically and deduplicates Meta retries. */
export async function persistMetaOrderCart(
  db: SupabaseClient,
  args: {
    accountId: string
    contactId: string
    conversationId: string
    metaMessageId: string
    order: MetaOrderData
  },
): Promise<string> {
  const { data, error } = await db.rpc('sync_meta_order_cart', {
    p_account_id: args.accountId,
    p_contact_id: args.contactId,
    p_conversation_id: args.conversationId,
    p_meta_message_id: args.metaMessageId,
    p_meta_catalog_id: args.order.catalog_id,
    p_order: args.order,
  })
  if (error) throw new Error(`Failed to sync WhatsApp cart: ${error.message}`)
  if (typeof data !== 'string' || !data) throw new Error('Failed to sync WhatsApp cart: no cart ID returned')
  return data
}


/** Resolve product names inside the source catalog, then atomically mirror the open cart. */
export async function syncMetaOrderCart(
  db: SupabaseClient,
  args: {
    accountId: string
    contactId: string
    conversationId: string
    metaMessageId: string
    order: MetaOrderData
  },
): Promise<MetaOrderData> {
  const retailerIds = [...new Set(args.order.product_items.map((item) => item.product_retailer_id))]
  const { data, error } = await db
    .from('catalog_products')
    .select('id, name, sku, meta_catalog_id, meta_retailer_id')
    .eq('account_id', args.accountId)
    .eq('meta_catalog_id', args.order.catalog_id)
    .in('meta_retailer_id', retailerIds)
  if (error) throw new Error(`Failed to resolve WhatsApp cart products: ${error.message}`)

  const order = enrichMetaOrder(args.order, (data ?? []) as MetaOrderProductRow[])
  await persistMetaOrderCart(db, { ...args, order })
  return order
}
