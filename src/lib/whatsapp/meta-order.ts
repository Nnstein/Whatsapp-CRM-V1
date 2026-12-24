import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchMetaCatalogProductsByRetailerIds } from './meta-api'

export interface MetaOrderItem {
  product_retailer_id: string
  product_id: string | null
  product_name: string
  image_url?: string | null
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
  image_url?: string | null
  images?: string[] | null
  external_product_id?: string | null
  meta_catalog_id?: string | null
  meta_retailer_id?: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const PRODUCT_SELECT_FIELDS =
  'id, name, sku, image_url, images, external_product_id, meta_catalog_id, meta_retailer_id'

function resolveProductImage(product: MetaOrderProductRow): string | null {
  if (typeof product.image_url === 'string' && product.image_url.trim()) {
    return product.image_url.trim()
  }
  if (Array.isArray(product.images)) {
    const first = product.images.find((u) => typeof u === 'string' && u.trim())
    if (first) return first.trim()
  }
  return null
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

/** Attach local product IDs/names/thumbnails while preserving the customer's submitted order. */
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
      const metaRetailerScoped = products.filter((product) =>
        product.meta_retailer_id === retailerId && (!product.meta_catalog_id || product.meta_catalog_id === order.catalog_id)
      )
      const metaRetailerAny = products.filter((product) => product.meta_retailer_id === retailerId)
      const legacyScoped = products.find((product) =>
        product.id === retailerId && (!product.meta_catalog_id || product.meta_catalog_id === order.catalog_id)
      )
      const legacyAny = products.find((product) => product.id === retailerId)
      const externalMatches = products.filter((product) =>
        product.external_product_id === retailerId
      )
      const skuMatches = products.filter((product) =>
        product.sku === retailerId && (!product.meta_catalog_id || product.meta_catalog_id === order.catalog_id)
      )
      const product =
        linked ??
        (metaRetailerScoped.length === 1 ? metaRetailerScoped[0] : undefined) ??
        (metaRetailerAny.length === 1 ? metaRetailerAny[0] : undefined) ??
        legacyScoped ??
        legacyAny ??
        (externalMatches.length === 1 ? externalMatches[0] : undefined) ??
        (skuMatches.length === 1 ? skuMatches[0] : undefined)

      if (!product) return item
      const imageUrl = resolveProductImage(product) ?? item.image_url ?? null
      return {
        ...item,
        product_id: product.id,
        product_name: product.name,
        ...(imageUrl ? { image_url: imageUrl } : {}),
      }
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


/**
 * Look up catalog_products matching Meta retailer IDs. Checks the exact
 * (meta_catalog_id, meta_retailer_id) pair first, then falls back for any
 * unresolved IDs across meta_retailer_id, UUID id, external_product_id, and sku
 * so legacy / pre-047 / store-synced products resolve to real names.
 */
export async function resolveMetaOrderProducts(
  db: SupabaseClient,
  args: {
    accountId: string
    catalogId?: string | null
    retailerIds: string[]
  },
): Promise<MetaOrderProductRow[]> {
  const uniqueIds = [...new Set(args.retailerIds.map((id) => id.trim()).filter(Boolean))]
  if (uniqueIds.length === 0) return []

  const byId = new Map<string, MetaOrderProductRow>()
  const addRows = (rows: MetaOrderProductRow[]) => {
    for (const row of rows) {
      if (row.id) byId.set(row.id, row)
    }
  }

  let unresolved = uniqueIds

  if (args.catalogId) {
    const { data, error } = await db
      .from('catalog_products')
      .select(PRODUCT_SELECT_FIELDS)
      .eq('account_id', args.accountId)
      .eq('meta_catalog_id', args.catalogId)
      .in('meta_retailer_id', uniqueIds)
    if (error) throw new Error(`Failed to resolve WhatsApp cart products: ${error.message}`)

    const rows = (data ?? []) as MetaOrderProductRow[]
    addRows(rows)
    const matchedRetailerIds = new Set(
      rows.map((r) => r.meta_retailer_id).filter((id): id is string => Boolean(id)),
    )
    unresolved = uniqueIds.filter((id) => !matchedRetailerIds.has(id))
  }

  if (unresolved.length === 0) {
    return Array.from(byId.values())
  }

  const uuidIds = unresolved.filter((id) => UUID_RE.test(id))
  const fallbackQueries: Promise<{ label: string; data: unknown[] | null; error: { message: string } | null }>[] = [
    Promise.resolve(
      db
        .from('catalog_products')
        .select(PRODUCT_SELECT_FIELDS)
        .eq('account_id', args.accountId)
        .in('meta_retailer_id', unresolved),
    ).then((res) => ({ label: 'meta_retailer_id', data: res.data, error: res.error })),
    Promise.resolve(
      db
        .from('catalog_products')
        .select(PRODUCT_SELECT_FIELDS)
        .eq('account_id', args.accountId)
        .in('sku', unresolved),
    ).then((res) => ({ label: 'sku', data: res.data, error: res.error })),
    Promise.resolve(
      db
        .from('catalog_products')
        .select(PRODUCT_SELECT_FIELDS)
        .eq('account_id', args.accountId)
        .in('external_product_id', unresolved),
    ).then((res) => ({ label: 'external_product_id', data: res.data, error: res.error })),
  ]

  if (uuidIds.length > 0) {
    fallbackQueries.push(
      Promise.resolve(
        db
          .from('catalog_products')
          .select(PRODUCT_SELECT_FIELDS)
          .eq('account_id', args.accountId)
          .in('id', uuidIds),
      ).then((res) => ({ label: 'id', data: res.data, error: res.error })),
    )
  }

  const results = await Promise.all(fallbackQueries)
  for (const res of results) {
    if (res.error) {
      console.warn(`[meta-order] fallback lookup by ${res.label} failed:`, res.error.message)
      continue
    }
    if (res.data) {
      addRows(res.data as MetaOrderProductRow[])
    }
  }

  return Array.from(byId.values())
}

/**
 * Merge product names/thumbnails fetched directly from Meta Commerce Catalog
 * into order items that weren't matched in local `catalog_products`.
 */
export function mergeMetaCatalogProducts(
  order: MetaOrderData,
  metaProducts: Array<{
    retailer_id?: string | null
    name?: string | null
    image_url?: string | null
  }>,
): MetaOrderData {
  const byRetailerId = new Map<
    string,
    { name?: string | null; image_url?: string | null }
  >()
  for (const product of metaProducts) {
    const retailerId = typeof product.retailer_id === 'string' ? product.retailer_id.trim() : ''
    if (!retailerId) continue
    byRetailerId.set(retailerId, {
      name: product.name,
      image_url: product.image_url,
    })
  }

  return {
    ...order,
    product_items: order.product_items.map((item) => {
      const match = byRetailerId.get(item.product_retailer_id)
      if (!match) return item
      const isUnresolvedName = !item.product_id && item.product_name === item.product_retailer_id
      const name =
        isUnresolvedName && typeof match.name === 'string' && match.name.trim()
          ? match.name.trim()
          : item.product_name
      const imageUrl =
        item.image_url ||
        (typeof match.image_url === 'string' && match.image_url.trim()
          ? match.image_url.trim()
          : null)
      return {
        ...item,
        product_name: name,
        ...(imageUrl ? { image_url: imageUrl } : {}),
      }
    }),
  }
}

/**
 * Best-effort live lookup from Meta Commerce Catalog for any order items whose
 * `product_retailer_id` is still unresolved after local DB matching.
 */
export async function resolveUnresolvedOrderFromMeta(
  order: MetaOrderData,
  accessToken?: string | null,
): Promise<MetaOrderData> {
  const unresolvedIds = [
    ...new Set(
      order.product_items
        .filter((item) => !item.product_id && item.product_name === item.product_retailer_id)
        .map((item) => item.product_retailer_id),
    ),
  ]
  if (unresolvedIds.length === 0 || !accessToken || !order.catalog_id) {
    return order
  }

  try {
    const metaProducts = await fetchMetaCatalogProductsByRetailerIds({
      catalogId: order.catalog_id,
      accessToken,
      retailerIds: unresolvedIds,
    })
    return mergeMetaCatalogProducts(order, metaProducts)
  } catch (err) {
    console.warn(
      '[meta-order] Meta catalog fallback failed for catalog',
      order.catalog_id,
      'retailerIds:',
      unresolvedIds,
      '—',
      err instanceof Error ? err.message : err,
    )
    return order
  }
}

/** Resolve product names inside the source catalog (with legacy + live Meta fallbacks), then atomically mirror the open cart. */
export async function syncMetaOrderCart(
  db: SupabaseClient,
  args: {
    accountId: string
    contactId: string
    conversationId: string
    metaMessageId: string
    order: MetaOrderData
    accessToken?: string
  },
): Promise<MetaOrderData> {
  const retailerIds = [...new Set(args.order.product_items.map((item) => item.product_retailer_id))]
  const rows = await resolveMetaOrderProducts(db, {
    accountId: args.accountId,
    catalogId: args.order.catalog_id,
    retailerIds,
  })

  let order = enrichMetaOrder(args.order, rows)

  const stillUnresolved = order.product_items.filter(
    (item) => !item.product_id && item.product_name === item.product_retailer_id,
  )
  if (stillUnresolved.length > 0) {
    if (args.accessToken) {
      order = await resolveUnresolvedOrderFromMeta(order, args.accessToken)
    } else {
      console.warn(
        '[meta-order] unresolved retailer IDs without accessToken for catalog',
        order.catalog_id,
        stillUnresolved.map((i) => i.product_retailer_id),
      )
    }
  }

  await persistMetaOrderCart(db, {
    accountId: args.accountId,
    contactId: args.contactId,
    conversationId: args.conversationId,
    metaMessageId: args.metaMessageId,
    order,
  })
  return order
}
