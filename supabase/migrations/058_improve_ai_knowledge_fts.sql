-- ============================================================
-- 058_improve_ai_knowledge_fts.sql
--
-- Problem:
--   match_ai_knowledge_fts (migrations 030 / 032) used:
--     plainto_tsquery('simple', p_query)
--   which AND-joins every word in the customer's question including
--   filler words ("what", "can", "you", "tell", "me", "about", "your")
--   and only searches chunk content, ignoring document titles.
--   As a result, normal conversational questions returned 0 KB rows
--   whenever no embeddings API key was configured.
--
-- Fix:
--   - Recreate match_ai_knowledge_fts as SECURITY INVOKER (preserving
--     tenant RLS enforcement from migration 032).
--   - Strip common English & Arabic filler words and match with OR
--     across BOTH ai_knowledge_documents.title and ai_knowledge_chunks.content.
--   - Fall back safely to plainto_tsquery('simple', p_query) if no
--     non-stop-word tokens remain.
-- ============================================================

CREATE OR REPLACE FUNCTION public.match_ai_knowledge_fts(
  p_account_id  uuid,
  p_query       text,
  p_match_count integer
)
RETURNS TABLE (id uuid, content text, rank real) AS $$
DECLARE
  v_or_query text;
  v_tsq      tsquery;
BEGIN
  SELECT string_agg(token, ' | ')
  INTO v_or_query
  FROM (
    SELECT DISTINCT lower(tok) AS token
    FROM regexp_split_to_table(
      regexp_replace(coalesce(p_query, ''), '[^\p{L}\p{N}\s]+', ' ', 'g'),
      '\s+'
    ) AS tok
    WHERE length(tok) >= 2
      AND lower(tok) NOT IN (
        'the','and','for','with','that','this','from','have','has','had',
        'what','whats','which','who','where','when','why','how','can','could',
        'would','should','will','shall','may','might','must','does','did',
        'are','was','were','been','being','your','yours','you','our','ours',
        'they','their','them','his','her','its','about','into','onto','over',
        'tell','give','show','know','need','want','looking','please','thanks',
        'thank','hello','hey','any','some','more','very','just','like','also',
        'much','many','there','here','not','but','all','one','two','get','let',
        'got','ask','yes','no','okay','ok','me','my','we','us','it','is','in',
        'on','at','to','of','by','or','an','as','if','be','do',
        'في','من','على','الى','إلى','عن','مع','هذا','هذه','كم','شو','ايش','وش',
        'هل','ما','ماذا','كيف','وين','متى','ليش','او','أو','لا','نعم','يا',
        'ابي','أبغى','اريد','أريد','ممكن','شكرا','شكراً','عندك','عندكم','كل'
      )
    LIMIT 16
  ) AS cleaned;

  IF v_or_query IS NOT NULL AND v_or_query <> '' THEN
    v_tsq := to_tsquery('simple', v_or_query);
  ELSE
    v_tsq := plainto_tsquery('simple', coalesce(p_query, ''));
  END IF;

  RETURN QUERY
  SELECT c.id,
         CASE
           WHEN d.title IS NOT NULL AND btrim(d.title) <> ''
             THEN '[' || d.title || E']\n' || c.content
           ELSE c.content
         END AS content,
         (
           ts_rank(
             to_tsvector('simple', coalesce(d.title, '')) || c.fts,
             v_tsq
           )
         )::real AS rank
  FROM ai_knowledge_chunks c
  LEFT JOIN ai_knowledge_documents d ON d.id = c.document_id
  WHERE c.account_id = p_account_id
    AND (to_tsvector('simple', coalesce(d.title, '')) || c.fts) @@ v_tsq
  ORDER BY rank DESC
  LIMIT GREATEST(p_match_count, 0);
END;
$$ LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_fts(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_fts(uuid, text, integer) TO authenticated, service_role;
