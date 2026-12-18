import type { SupabaseClient } from '@supabase/supabase-js';

export interface ApiTemplate {
  id: string;
  name: string;
  language: string | null;
  category: string;
  status: string | null;
  header_type: string | null;
  header_content: string | null;
  body_text: string;
  footer_text: string | null;
  buttons: unknown;
  sample_values: unknown;
  quality_score: string | null;
  created_at: string;
}

export interface ListTemplatesFilters {
  status?: string;
  category?: string;
  search?: string;
}

const TEMPLATE_SELECT =
  'id, name, language, category, status, header_type, header_content, body_text, footer_text, buttons, sample_values, quality_score, created_at';

/**
 * List WhatsApp message templates for an account with optional status, category,
 * and substring search filtering.
 */
export async function listTemplates(
  db: SupabaseClient,
  accountId: string,
  filters: ListTemplatesFilters = {},
): Promise<ApiTemplate[]> {
  let query = db
    .from('message_templates')
    .select(TEMPLATE_SELECT)
    .eq('account_id', accountId)
    .order('created_at', { ascending: false });

  if (filters.status?.trim()) {
    query = query.eq('status', filters.status.trim().toUpperCase());
  }
  if (filters.category?.trim()) {
    query = query.eq('category', filters.category.trim());
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(`Failed to list message templates: ${error.message}`);
  }

  const rows = (data ?? []) as ApiTemplate[];
  const search = filters.search?.trim().toLowerCase();
  if (!search) return rows;

  return rows.filter(
    (t) =>
      t.name.toLowerCase().includes(search) ||
      t.body_text.toLowerCase().includes(search),
  );
}
