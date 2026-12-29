import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiProvider } from './types'
import { chunkText } from './chunk'
import { embedTexts, toVectorLiteral } from './embeddings'
import { resolveEmbeddingsBaseUrl } from './defaults'

// ============================================================
// Knowledge base: ingest (chunk + optionally embed) and hybrid
// retrieve (semantic when an embeddings key is present, Postgres
// FTS, plus smart app-side keyword/title/synonym fallback so
// conversational questions never miss relevant KB documents).
// ============================================================

interface MatchRow {
  id: string
  content: string
}

export interface KnowledgeChunkCandidate {
  id: string
  content: string
  documentTitle?: string | null
}

export type KnowledgeConfigInput = {
  embeddingsApiKey?: string | null
  provider?: AiProvider
  baseUrl?: string | null
  embeddingsBaseUrl?: string | null
}

const KB_STOP_WORDS = new Set([
  // English filler / conversational words
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had',
  'what', 'whats', 'which', 'who', 'where', 'when', 'why', 'how', 'can', 'could',
  'would', 'should', 'will', 'shall', 'may', 'might', 'must', 'does', 'did',
  'are', 'was', 'were', 'been', 'being', 'your', 'yours', 'you', 'our', 'ours',
  'they', 'their', 'them', 'his', 'her', 'its', 'about', 'into', 'onto', 'over',
  'tell', 'give', 'show', 'know', 'need', 'want', 'looking', 'please', 'thanks',
  'thank', 'hello', 'hey', 'hi', 'any', 'some', 'more', 'very', 'just', 'like',
  'also', 'much', 'many', 'there', 'here', 'not', 'but', 'all', 'one', 'two',
  'get', 'let', 'got', 'ask', 'yes', 'no', 'okay', 'ok', 'me', 'my', 'we', 'us',
  'it', 'is', 'in', 'on', 'at', 'to', 'of', 'by', 'or', 'an', 'as', 'if', 'be', 'do',
  // Arabic filler / conversational words
  'في', 'من', 'على', 'الى', 'إلى', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'تلك',
  'كم', 'شو', 'ايش', 'وش', 'هل', 'ما', 'ماذا', 'كيف', 'وين', 'متى', 'ليش',
  'او', 'أو', 'ثم', 'أن', 'إن', 'لا', 'نعم', 'يا', 'ابي', 'أبغى', 'اريد', 'أريد',
  'ممكن', 'لو', 'سمحت', 'شكرا', 'شكراً', 'عندك', 'عندكم', 'كل',
])

const DOMAIN_SYNONYMS: string[][] = [
  ['policy', 'policies', 'return', 'returns', 'refund', 'refunds', 'exchange', 'exchanges', 'warranty', 'terms', 'سياسة', 'سياسات', 'استرجاع', 'ارجاع', 'استبدال', 'شروط'],
  ['delivery', 'deliver', 'deliveries', 'shipping', 'ship', 'shipment', 'dispatch', 'courier', 'توصيل', 'التسليم', 'تسليم', 'شحن', 'الشحن'],
  ['payment', 'payments', 'pay', 'paying', 'knet', 'cash', 'card', 'visa', 'mastercard', 'cod', 'دفع', 'الدفع', 'كاش', 'كي'],
  ['ingredient', 'ingredients', 'formula', 'composition', 'contains', 'contain', 'vegan', 'paraben', 'gluten', 'spf', 'مكونات', 'المكونات', 'تركيبة'],
  ['product', 'products', 'catalog', 'catalogue', 'item', 'items', 'منتج', 'منتجات', 'المنتجات'],
  ['lipstick', 'lipsticks', 'lip', 'lips', 'gloss', 'matte', 'روج', 'أحمر', 'شفاه', 'الشفاه'],
]

const SYNONYM_INDEX = new Map<string, string[]>()
for (const group of DOMAIN_SYNONYMS) {
  for (const term of group) {
    SYNONYM_INDEX.set(term, group)
  }
}

function normalizeKbText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u064b-\u065f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function stemVariants(token: string): string[] {
  const out = new Set<string>([token])
  if (token.length >= 4 && token.endsWith('ies')) {
    out.add(`${token.slice(0, -3)}y`)
  }
  if (token.length >= 4 && token.endsWith('es')) {
    out.add(token.slice(0, -2))
  }
  if (token.length >= 3 && token.endsWith('s') && !token.endsWith('ss')) {
    out.add(token.slice(0, -1))
  }
  if (token.length >= 4 && token.endsWith('y') && !/[aeiou]y$/.test(token)) {
    out.add(`${token.slice(0, -1)}ies`)
  }
  return Array.from(out)
}

function extractKbTokens(raw: string | undefined): string[] {
  if (!raw) return []
  const norm = normalizeKbText(raw)
  if (!norm) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const tok of norm.split(' ')) {
    if (tok.length < 2 || KB_STOP_WORDS.has(tok)) continue
    if (!seen.has(tok)) {
      seen.add(tok)
      out.push(tok)
    }
  }
  return out
}

function expandTokenGroup(token: string): { direct: string[]; synonyms: string[] } {
  const direct = stemVariants(token)
  const synSet = new Set<string>()
  for (const variant of direct) {
    const group = SYNONYM_INDEX.get(variant)
    if (group) {
      for (const s of group) {
        if (!direct.includes(s)) synSet.add(s)
      }
    }
  }
  return { direct, synonyms: Array.from(synSet) }
}

function formatChunkOutput(chunk: KnowledgeChunkCandidate): string {
  const title = chunk.documentTitle?.trim()
  return title ? `[${title}]\n${chunk.content}` : chunk.content
}

/**
 * Scores knowledge chunks against a conversational query (and optional recent
 * conversation context) across BOTH document title and chunk content, using
 * stop-word stripping, singular/plural stems, and domain synonyms.
 */
export function scoreKnowledgeChunks(
  chunks: KnowledgeChunkCandidate[],
  queryText: string,
  conversationText?: string,
): Array<{ id: string; content: string; formatted: string; score: number }> {
  if (chunks.length === 0) return []
  const queryTokens = extractKbTokens(queryText)
  const querySet = new Set(queryTokens)
  const convTokens = extractKbTokens(conversationText).filter((t) => !querySet.has(t))

  if (queryTokens.length === 0 && convTokens.length === 0) return []

  const scored: Array<{ id: string; content: string; formatted: string; score: number }> = []

  for (const chunk of chunks) {
    const titleNorm = normalizeKbText(chunk.documentTitle ?? '')
    const contentNorm = normalizeKbText(chunk.content ?? '')
    if (!titleNorm && !contentNorm) continue

    let score = 0
    let directHits = 0

    const scoreGroup = (tokens: string[], weight: number, countDirect: boolean) => {
      for (const token of tokens) {
        const { direct, synonyms } = expandTokenGroup(token)
        let matchedThisToken = false

        if (direct.some((v) => titleNorm.includes(v))) {
          score += 6 * weight
          matchedThisToken = true
        }
        if (direct.some((v) => contentNorm.includes(v))) {
          score += 3 * weight
          matchedThisToken = true
        }

        if (!matchedThisToken && synonyms.length > 0) {
          if (synonyms.some((s) => titleNorm.includes(s))) {
            score += 4 * weight
            matchedThisToken = true
          }
          if (synonyms.some((s) => contentNorm.includes(s))) {
            score += 2 * weight
            matchedThisToken = true
          }
        }

        if (countDirect && matchedThisToken) directHits += 1
      }
    }

    scoreGroup(queryTokens, 2, true)
    scoreGroup(convTokens, 1, false)

    // Bonus for covering multiple distinct concepts from the user's question.
    if (directHits > 1) score += directHits * 3

    if (score > 0) {
      scored.push({
        id: chunk.id,
        content: chunk.content,
        formatted: formatChunkOutput(chunk),
        score,
      })
    }
  }

  return scored.sort((a, b) => b.score - a.score)
}

/**
 * (Re)build the chunks for one document. Deletes the document's
 * existing chunks, re-chunks the content, and — when the account has an
 * embeddings key — embeds each chunk. Runs under whatever client the
 * caller passes (service-role for ingest routes).
 *
 * Throws on embedding failure so the ingest route can report it; the
 * chunks are only written once embedding (if attempted) succeeds, so a
 * failed embed never leaves half-indexed rows.
 */
export async function ingestDocument(
  db: SupabaseClient,
  accountId: string,
  config: KnowledgeConfigInput,
  documentId: string,
  content: string,
): Promise<void> {
  const chunks = chunkText(content)

  // Replace, don't append — re-ingest must be idempotent.
  const { error: delErr } = await db
    .from('ai_knowledge_chunks')
    .delete()
    .eq('document_id', documentId)
  if (delErr) throw delErr

  if (chunks.length === 0) return

  // Embed if a key is set, but DON'T let an embedding failure stop the
  // chunks from being stored: a failed embed must still leave the
  // document searchable lexically. We record the error and rethrow it
  // AFTER inserting (embedding-less) rows, so the route can warn
  // "semantic indexing failed" — which is now truthful, because lexical
  // search really does still work.
  let embeddings: number[][] | null = null
  let embedError: unknown = null
  if (config.embeddingsApiKey) {
    try {
      const resolvedEmbeddingsUrl = resolveEmbeddingsBaseUrl(config)
      embeddings = await embedTexts(config.embeddingsApiKey, chunks, resolvedEmbeddingsUrl)
    } catch (err) {
      embedError = err
    }
  }

  const rows = chunks.map((chunkContent, i) => ({
    document_id: documentId,
    account_id: accountId,
    chunk_index: i,
    content: chunkContent,
    embedding: embeddings ? toVectorLiteral(embeddings[i]) : null,
  }))

  const { error: insErr } = await db.from('ai_knowledge_chunks').insert(rows)
  if (insErr) throw insErr

  if (embedError) throw embedError
}

async function fetchCandidateChunksForFallback(
  db: SupabaseClient,
  accountId: string,
): Promise<KnowledgeChunkCandidate[]> {
  try {
    const query = db
      .from('ai_knowledge_chunks')
      .select('id, content, document:ai_knowledge_documents(title)')
      .eq('account_id', accountId) as unknown as {
      limit?: (n: number) => Promise<{ data: unknown[] | null; error: { message?: string } | null }>
    }

    if (typeof query.limit !== 'function') {
      return []
    }

    const res = await query.limit(200)
    if (!res.error && Array.isArray(res.data)) {
      return res.data
        .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
        .map((row) => {
          const docRel = row.document as { title?: string } | Array<{ title?: string }> | null | undefined
          const title = Array.isArray(docRel) ? docRel[0]?.title : docRel?.title
          return {
            id: String(row.id ?? ''),
            content: String(row.content ?? ''),
            documentTitle: typeof title === 'string' ? title : null,
          }
        })
        .filter((c) => c.id && c.content)
    }

    // Fallback without join if FK alias differs
    const simpleQuery = db
      .from('ai_knowledge_chunks')
      .select('id, content')
      .eq('account_id', accountId) as unknown as {
      limit?: (n: number) => Promise<{ data: unknown[] | null; error: unknown }>
    }
    if (typeof simpleQuery.limit !== 'function') return []
    const simpleRes = await simpleQuery.limit(200)
    if (!simpleRes.error && Array.isArray(simpleRes.data)) {
      return simpleRes.data
        .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
        .map((row) => ({
          id: String(row.id ?? ''),
          content: String(row.content ?? ''),
          documentTitle: null,
        }))
        .filter((c) => c.id && c.content)
    }
    return []
  } catch {
    return []
  }
}

/**
 * Retrieve up to `k` knowledge excerpts relevant to `queryText`.
 *
 * 1. Semantic-primary when an embeddings key is configured.
 * 2. Postgres lexical FTS top-up (`match_ai_knowledge_fts`).
 * 3. Smart app-side keyword/title/synonym fallback so conversational questions
 *    (containing filler words like "what can you tell me about...") still find
 *    relevant KB chunks even without an embeddings key.
 *
 * Best-effort: any failure degrades to fewer or zero results and never throws.
 */
export async function retrieveKnowledge(
  db: SupabaseClient,
  accountId: string,
  config: KnowledgeConfigInput,
  queryText: string,
  k = 5,
  options?: { conversationText?: string },
): Promise<string[]> {
  const query = queryText.trim()
  if (!query || k <= 0) return []

  // Skip everything when the account has no knowledge base — otherwise
  // every draft / auto-reply would pay for a query embedding + RPCs
  // just to get [].
  try {
    const { count, error } = await db
      .from('ai_knowledge_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
    if (error || !count) return []
  } catch {
    return []
  }

  const picked = new Map<string, string>() // id → formatted content, preserves order

  // 1. Semantic path.
  if (config.embeddingsApiKey) {
    try {
      const resolvedEmbeddingsUrl = resolveEmbeddingsBaseUrl(config)
      const [queryEmbedding] = await embedTexts(config.embeddingsApiKey, [query], resolvedEmbeddingsUrl)
      if (queryEmbedding) {
        const { data, error } = await db.rpc('match_ai_knowledge_semantic', {
          p_account_id: accountId,
          p_query_embedding: toVectorLiteral(queryEmbedding),
          p_match_count: k,
        })
        if (!error && Array.isArray(data)) {
          for (const row of data as MatchRow[]) picked.set(row.id, row.content)
        }
      }
    } catch (err) {
      console.error('[ai knowledge] semantic retrieval failed, falling back to FTS:', err)
    }
  }

  // 2. Lexical FTS RPC top-up.
  if (picked.size < k) {
    try {
      const { data, error } = await db.rpc('match_ai_knowledge_fts', {
        p_account_id: accountId,
        p_query: query,
        p_match_count: k,
      })
      if (!error && Array.isArray(data)) {
        for (const row of data as MatchRow[]) {
          if (picked.size >= k) break
          if (!picked.has(row.id)) picked.set(row.id, row.content)
        }
      }
    } catch (err) {
      console.error('[ai knowledge] lexical retrieval failed:', err)
    }
  }

  // 3. Smart app-side keyword/title/synonym fallback when FTS came up short.
  if (picked.size < k) {
    const candidates = await fetchCandidateChunksForFallback(db, accountId)
    if (candidates.length > 0) {
      const ranked = scoreKnowledgeChunks(candidates, query, options?.conversationText)
      for (const hit of ranked) {
        if (picked.size >= k) break
        if (!picked.has(hit.id)) picked.set(hit.id, hit.formatted)
      }
    }
  }

  return Array.from(picked.values()).slice(0, k)
}
