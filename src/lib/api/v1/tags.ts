import type { SupabaseClient } from '@supabase/supabase-js';
import { badRequest } from '@/lib/api/v1/respond';

export interface ApiTag {
  id: string;
  name: string;
  color: string;
  created_at: string;
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_TAG_COLOR = '#3b82f6';
const MAX_TAG_NAME_LENGTH = 64;

/** List all contact tags for an account sorted alphabetically. */
export async function listTags(
  db: SupabaseClient,
  accountId: string,
): Promise<ApiTag[]> {
  const { data, error } = await db
    .from('tags')
    .select('id, name, color, created_at')
    .eq('account_id', accountId)
    .order('name', { ascending: true });

  if (error) {
    throw new Error(`Failed to list tags: ${error.message}`);
  }
  return (data ?? []) as ApiTag[];
}

/**
 * Find an existing tag case-insensitively or create a new tag for the account.
 */
export async function createTag(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  input: { name: string; color?: string },
): Promise<{ tag: ApiTag; created: boolean }> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > MAX_TAG_NAME_LENGTH) {
    throw badRequest(`'name' must be a non-empty string up to ${MAX_TAG_NAME_LENGTH} characters`);
  }

  let color = DEFAULT_TAG_COLOR;
  if (input.color !== undefined) {
    if (typeof input.color !== 'string' || !HEX_COLOR_RE.test(input.color.trim())) {
      throw badRequest("'color' must be a 6-digit hex color like #3b82f6");
    }
    color = input.color.trim();
  }

  const existing = await listTags(db, accountId);
  const matched = existing.find((t) => t.name.trim().toLowerCase() === name.toLowerCase());
  if (matched) {
    return { tag: matched, created: false };
  }

  const { data, error } = await db
    .from('tags')
    .insert({
      account_id: accountId,
      user_id: userId,
      name,
      color,
    })
    .select('id, name, color, created_at')
    .single();

  if (error || !data) {
    throw new Error(`Failed to create tag: ${error?.message ?? 'no row returned'}`);
  }

  return { tag: data as ApiTag, created: true };
}
