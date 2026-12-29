import type { SupabaseClient } from '@supabase/supabase-js'

import { decrypt } from '@/lib/whatsapp/encryption'
import type { ProductRef } from './product-suggest'

export interface AiConnectedStore {
  id: string
  connectorType: string
  label: string
  storeUrl: string | null
}

export interface AiCatalogProductTranslation {
  name?: string
  description?: string
  categories?: string[]
}

export interface AiCatalogProduct extends ProductRef {
  sku?: string | null
  sale_price?: number | null
  quantity?: string | null
  categories?: string[] | null
  translations?: Record<string, AiCatalogProductTranslation> | null
  /** Set by rankCatalogProductsForQuery when relevant to the current turn/thread. */
  isMatched?: boolean
}

export interface AiStoreContext {
  accountName: string | null
  defaultCurrency: string | null
  defaultLanguage: string | null
  stores: AiConnectedStore[]
  totalCatalogCount: number
  categories: string[]
  products: AiCatalogProduct[]
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'which',
  'your', 'you', 'are', 'can', 'about', 'want', 'need', 'looking', 'something',
  'does', 'how', 'much', 'any', 'some', 'please', 'tell', 'more', 'there', 'into',
  'they', 'their', 'will', 'would', 'could', 'should', 'here', 'just', 'like',
  'very', 'good', 'best', 'one', 'two', 'get', 'buy', 'order', 'show', 'list',
  'hello', 'hey', 'hi', 'thanks', 'thank',
  // Common Arabic stop words
  'في', 'من', 'على', 'الى', 'إلى', 'عن', 'مع', 'هذا', 'هذه', 'كم', 'شو', 'ايش', 'وش', 'هل', 'ما', 'او', 'أو', 'و',
])

const MAX_CATEGORIES = 40
const DEFAULT_MAX_PRODUCTS = 40
const CATALOG_FETCH_LIMIT = 250

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u064b-\u065f]/g, '')
    .replace(/<[^>]+>/g, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenizeQuery(raw: string | undefined): string[] {
  if (!raw) return []
  const norm = normalizeText(raw)
  if (!norm) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const token of norm.split(' ')) {
    if (token.length < 2 || STOP_WORDS.has(token)) continue
    if (!seen.has(token)) {
      seen.add(token)
      out.push(token)
    }
  }
  return out
}

function collectCategories(products: AiCatalogProduct[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of products) {
    if (Array.isArray(p.categories)) {
      for (const c of p.categories) {
        if (typeof c !== 'string') continue
        const trimmed = c.trim()
        if (!trimmed) continue
        const key = trimmed.toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          out.push(trimmed)
          if (out.length >= MAX_CATEGORIES) return out
        }
      }
    }
  }
  return out
}

function scoreField(haystackRaw: string | null | undefined, tokens: string[], weight: number): number {
  if (!haystackRaw || tokens.length === 0) return 0
  const haystack = normalizeText(haystackRaw)
  if (!haystack) return 0
  let score = 0
  for (const tok of tokens) {
    if (haystack.includes(tok)) {
      score += weight
    }
  }
  return score
}

function scoreProduct(
  product: AiCatalogProduct,
  latestNorm: string,
  latestTokens: string[],
  convTokens: string[],
): number {
  let score = 0

  const nameNorm = normalizeText(product.name ?? '')
  if (latestNorm.length >= 3 && nameNorm.length >= 3) {
    if (nameNorm.includes(latestNorm) || latestNorm.includes(nameNorm)) {
      score += 25
    }
  }

  const variantText = Array.isArray(product.variants)
    ? product.variants
        .map((v) => (v && typeof v === 'object' && 'label' in v ? String((v as { label?: unknown }).label ?? '') : ''))
        .join(' ')
    : ''
  const categoriesText = Array.isArray(product.categories) ? product.categories.join(' ') : ''
  const translations = product.translations && typeof product.translations === 'object'
    ? Object.values(product.translations)
    : []
  const transNames = translations.map((t) => t?.name ?? '').join(' ')
  const transDesc = translations.map((t) => t?.description ?? '').join(' ')
  const transCats = translations.flatMap((t) => (Array.isArray(t?.categories) ? t.categories : [])).join(' ')

  const applyTokens = (tokens: string[], multiplier: number) => {
    if (tokens.length === 0) return
    score += scoreField(product.name, tokens, 10 * multiplier)
    score += scoreField(product.sku, tokens, 20 * multiplier)
    score += scoreField(transNames, tokens, 8 * multiplier)
    score += scoreField(transCats, tokens, 6 * multiplier)
    score += scoreField(categoriesText, tokens, 6 * multiplier)
    score += scoreField(variantText, tokens, 6 * multiplier)
    score += scoreField(product.description, tokens, 4 * multiplier)
    score += scoreField(transDesc, tokens, 4 * multiplier)
  }

  applyTokens(latestTokens, 3)
  // Avoid double-counting tokens already scored from latestQuery.
  const latestSet = new Set(latestTokens)
  const priorTokens = convTokens.filter((t) => !latestSet.has(t))
  applyTokens(priorTokens, 1)

  return score
}

/**
 * Ranks active catalog products against the customer's latest message and recent
 * conversation context so relevant products (including multi-turn follow-ups and
 * Arabic/translated names) always reach the AI prompt even for large catalogs.
 */
export function rankCatalogProductsForQuery(
  allProducts: AiCatalogProduct[],
  options: {
    latestQuery?: string
    conversationText?: string
    maxProducts?: number
  } = {},
): { products: AiCatalogProduct[]; categories: string[] } {
  const maxProducts = options.maxProducts ?? DEFAULT_MAX_PRODUCTS
  const categories = collectCategories(allProducts)

  if (allProducts.length === 0) {
    return { products: [], categories }
  }

  const latestNorm = normalizeText(options.latestQuery ?? '')
  const latestTokens = tokenizeQuery(options.latestQuery)
  const convTokens = tokenizeQuery(options.conversationText)
  const hasQuery = latestTokens.length > 0 || convTokens.length > 0
  const smallCatalog = allProducts.length <= 15

  if (!hasQuery) {
    return {
      products: allProducts.slice(0, maxProducts).map((p) => ({
        ...p,
        isMatched: smallCatalog,
      })),
      categories,
    }
  }

  const scored = allProducts.map((product, index) => ({
    product,
    index,
    score: scoreProduct(product, latestNorm, latestTokens, convTokens),
  }))

  const matched = scored
    .filter((entry) => entry.score > 0)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))

  const rest = scored.filter((entry) => entry.score === 0)

  const selected: AiCatalogProduct[] = []
  for (const entry of matched) {
    if (selected.length >= maxProducts) break
    selected.push({ ...entry.product, isMatched: true })
  }
  for (const entry of rest) {
    if (selected.length >= maxProducts) break
    selected.push({ ...entry.product, isMatched: smallCatalog })
  }

  return { products: selected, categories }
}

/**
 * Safely extracts ONLY public store URL fields from encrypted connector credentials.
 * Never returns API keys, tokens, or secrets.
 */
export function extractPublicStoreUrl(credentialsEncrypted: string | null | undefined): string | null {
  if (!credentialsEncrypted) return null
  try {
    const raw = decrypt(credentialsEncrypted)
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return null
    for (const key of ['store_url', 'shop_url', 'site_url', 'shop_domain']) {
      const candidate = parsed[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        const trimmed = candidate.trim()
        if (/^https?:\/\//i.test(trimmed)) return trimmed
        return `https://${trimmed}`
      }
    }
  } catch {
    return null
  }
  return null
}

function isValidCatalogRow(row: unknown): row is AiCatalogProduct {
  return (
    Boolean(row) &&
    typeof row === 'object' &&
    typeof (row as { name?: unknown }).name === 'string' &&
    (row as { name: string }).name.trim().length > 0
  )
}

async function fetchAccountMeta(
  db: SupabaseClient,
  accountId: string,
): Promise<{
  accountName: string | null
  defaultCurrency: string | null
  defaultLanguage: string | null
}> {
  try {
    const { data, error } = await db
      .from('accounts')
      .select('name, default_currency, default_language')
      .eq('id', accountId)
      .maybeSingle()

    if (error && /default_language/i.test(error.message ?? '')) {
      const fallback = await db
        .from('accounts')
        .select('name, default_currency')
        .eq('id', accountId)
        .maybeSingle()
      const row = fallback.data as { name?: string | null; default_currency?: string | null } | null
      return {
        accountName: typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : null,
        defaultCurrency:
          typeof row?.default_currency === 'string' && row.default_currency.trim()
            ? row.default_currency.trim().toUpperCase()
            : null,
        defaultLanguage: null,
      }
    }

    const row = data as {
      name?: string | null
      default_currency?: string | null
      default_language?: string | null
    } | null
    return {
      accountName: typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : null,
      defaultCurrency:
        typeof row?.default_currency === 'string' && row.default_currency.trim()
          ? row.default_currency.trim().toUpperCase()
          : null,
      defaultLanguage:
        typeof row?.default_language === 'string' && row.default_language.trim()
          ? row.default_language.trim().toLowerCase()
          : null,
    }
  } catch {
    return { accountName: null, defaultCurrency: null, defaultLanguage: null }
  }
}

async function fetchActiveStores(
  db: SupabaseClient,
  accountId: string,
): Promise<Array<{ id: string; connector_type: string; store_label: string | null; credentials_encrypted: string | null }>> {
  try {
    const { data, error } = await db
      .from('store_connections')
      .select('id, connector_type, store_label, credentials_encrypted')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
    if (error || !Array.isArray(data)) return []
    return data.filter(
      (row): row is { id: string; connector_type: string; store_label: string | null; credentials_encrypted: string | null } =>
        Boolean(row) &&
        typeof row === 'object' &&
        typeof (row as { connector_type?: unknown }).connector_type === 'string',
    )
  } catch {
    return []
  }
}

async function fetchActiveCatalogProducts(
  db: SupabaseClient,
  accountId: string,
): Promise<AiCatalogProduct[]> {
  try {
    const { data, error } = await db
      .from('catalog_products')
      .select('id, sku, name, price, sale_price, currency, quantity, categories, description, variants, translations')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .limit(CATALOG_FETCH_LIMIT)

    if (!error && Array.isArray(data)) {
      return data.filter(isValidCatalogRow)
    }

    // Fallback for older schemas missing translations/categories/sku/quantity
    const mid = await db
      .from('catalog_products')
      .select('id, name, price, sale_price, currency, description, variants')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .limit(CATALOG_FETCH_LIMIT)

    if (!mid.error && Array.isArray(mid.data)) {
      return mid.data.filter(isValidCatalogRow)
    }

    // Minimal fallback missing sale_price
    const min = await db
      .from('catalog_products')
      .select('id, name, price, currency, description, variants')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .limit(CATALOG_FETCH_LIMIT)

    if (!min.error && Array.isArray(min.data)) {
      return min.data.filter(isValidCatalogRow)
    }

    return []
  } catch {
    return []
  }
}

/**
 * Loads connected store info, account currency/name, and query-ranked active
 * catalog products in one unified server-side call shared by live Auto-Reply,
 * Draft with AI, and the Playground. Best-effort: never throws.
 */
export async function loadAiStoreContext(
  db: SupabaseClient,
  accountId: string,
  options: {
    latestQuery?: string
    conversationText?: string
    maxProducts?: number
  } = {},
): Promise<AiStoreContext> {
  const [accountMeta, rawStores, rawProducts] = await Promise.all([
    fetchAccountMeta(db, accountId),
    fetchActiveStores(db, accountId),
    fetchActiveCatalogProducts(db, accountId),
  ])

  const stores: AiConnectedStore[] = rawStores.map((row) => ({
    id: row.id,
    connectorType: row.connector_type,
    label:
      (typeof row.store_label === 'string' && row.store_label.trim()) ||
      accountMeta.accountName ||
      row.connector_type,
    storeUrl: extractPublicStoreUrl(row.credentials_encrypted),
  }))

  const { products, categories } = rankCatalogProductsForQuery(rawProducts, options)

  return {
    accountName: accountMeta.accountName,
    defaultCurrency: accountMeta.defaultCurrency,
    defaultLanguage: accountMeta.defaultLanguage,
    stores,
    totalCatalogCount: rawProducts.length,
    categories,
    products,
  }
}
