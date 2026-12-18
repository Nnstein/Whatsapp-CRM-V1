import type { SupabaseClient } from '@supabase/supabase-js';
import { badRequest, conflict, notFound } from '@/lib/api/v1/respond';
import {
  insertSteps,
  loadStepsTree,
  replaceSteps,
  type BuilderStepInput,
  type BuilderStepNode,
} from '@/lib/automations/steps-tree';
import { getTemplate } from '@/lib/automations/templates';
import {
  validateStepsForActivation,
  validateTriggerForActivation,
  type ValidationIssue,
} from '@/lib/automations/validate';

export const AUTOMATION_TRIGGER_TYPES = [
  'new_message_received',
  'first_inbound_message',
  'keyword_match',
  'new_contact_created',
  'conversation_assigned',
  'tag_added',
  'time_based',
] as const;

export type AutomationTriggerTypeValue = (typeof AUTOMATION_TRIGGER_TYPES)[number];

export interface ApiAutomationRecord {
  id: string;
  account_id: string;
  user_id: string;
  name: string;
  description: string | null;
  trigger_type: string;
  trigger_config: Record<string, unknown>;
  is_active: boolean;
  trigger_count?: number;
  last_triggered_at?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface ApiAutomationDetail {
  automation: ApiAutomationRecord;
  steps: BuilderStepNode[];
  ready_to_activate: boolean;
  validation_issues: ValidationIssue[];
}

export interface DraftAutomationInput {
  name?: string;
  description?: string | null;
  trigger_type?: string;
  trigger_config?: Record<string, unknown>;
  is_active?: boolean;
  steps?: BuilderStepInput[];
  template?: string;
}

function isValidTriggerType(value: unknown): value is AutomationTriggerTypeValue {
  return (
    typeof value === 'string' &&
    (AUTOMATION_TRIGGER_TYPES as readonly string[]).includes(value)
  );
}

function computeAutomationValidation(
  triggerType: string,
  triggerConfig: unknown,
  steps: Array<{ step_type: string; step_config: Record<string, unknown>; branches?: { yes?: unknown[]; no?: unknown[] } }>,
): ValidationIssue[] {
  return [
    ...validateTriggerForActivation(triggerType, triggerConfig ?? {}),
    ...validateStepsForActivation(
      steps as unknown as Parameters<typeof validateStepsForActivation>[0],
    ),
  ];
}

/** List all automations belonging to an account. */
export async function listAutomations(
  db: SupabaseClient,
  accountId: string,
): Promise<ApiAutomationRecord[]> {
  const { data, error } = await db
    .from('automations')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(`Failed to list automations: ${error.message}`);
  }
  return (data ?? []) as ApiAutomationRecord[];
}

/** Fetch one automation with its nested step tree and activation readiness issues. */
export async function getAutomation(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<ApiAutomationDetail> {
  const { data, error } = await db
    .from('automations')
    .select('*')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to load automation: ${error.message}`);
  }
  if (!data) {
    throw notFound('Automation not found');
  }

  const automation = data as ApiAutomationRecord;
  const steps = await loadStepsTree(id, db);
  const validation_issues = computeAutomationValidation(
    automation.trigger_type,
    automation.trigger_config,
    steps,
  );

  return {
    automation,
    steps,
    ready_to_activate: validation_issues.length === 0,
    validation_issues,
  };
}

/** Create an inactive draft automation (activation is always blocked on this API). */
export async function createDraftAutomation(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  input: DraftAutomationInput,
): Promise<ApiAutomationDetail> {
  if (input.is_active === true) {
    throw badRequest(
      'Draft-only API cannot activate automations. Create a draft and activate it in the dashboard after review.',
    );
  }

  let effectiveSteps = input.steps;
  let effectiveName = typeof input.name === 'string' ? input.name.trim() : '';
  let effectiveDescription = input.description ?? null;
  let effectiveTriggerType = input.trigger_type;
  let effectiveTriggerConfig = input.trigger_config;

  if (input.template && (!effectiveSteps || effectiveSteps.length === 0)) {
    const template = getTemplate(input.template);
    if (!template) {
      throw badRequest(`Unknown automation template "${input.template}"`);
    }
    effectiveName = effectiveName || template.name;
    effectiveDescription = effectiveDescription ?? template.description;
    effectiveTriggerType = effectiveTriggerType ?? template.trigger_type;
    effectiveTriggerConfig = effectiveTriggerConfig ?? (template.trigger_config as Record<string, unknown>);
    effectiveSteps = template.steps as unknown as BuilderStepInput[];
  }

  if (!effectiveName) {
    throw badRequest("'name' is required");
  }
  if (!isValidTriggerType(effectiveTriggerType)) {
    throw badRequest(
      `'trigger_type' must be one of: ${AUTOMATION_TRIGGER_TYPES.join(', ')}`,
    );
  }

  const { data: created, error: insertErr } = await db
    .from('automations')
    .insert({
      user_id: userId,
      account_id: accountId,
      name: effectiveName,
      description: effectiveDescription,
      trigger_type: effectiveTriggerType,
      trigger_config: effectiveTriggerConfig ?? {},
      is_active: false,
    })
    .select('*')
    .single();

  if (insertErr || !created) {
    throw new Error(`Failed to create draft automation: ${insertErr?.message ?? 'no row returned'}`);
  }

  if (Array.isArray(effectiveSteps) && effectiveSteps.length > 0) {
    const stepErr = await insertSteps(created.id as string, effectiveSteps, db);
    if (stepErr) {
      await db.from('automations').delete().eq('id', created.id).eq('account_id', accountId);
      throw new Error(`Failed to save automation steps: ${stepErr}`);
    }
  }

  return getAutomation(db, accountId, created.id as string);
}

/** Update an existing inactive draft automation. Refuses active automations with 409 conflict. */
export async function updateDraftAutomation(
  db: SupabaseClient,
  accountId: string,
  id: string,
  input: DraftAutomationInput,
): Promise<ApiAutomationDetail> {
  const { data: existing, error: fetchErr } = await db
    .from('automations')
    .select('id, is_active')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();

  if (fetchErr) {
    throw new Error(`Failed to load automation: ${fetchErr.message}`);
  }
  if (!existing) {
    throw notFound('Automation not found');
  }
  if (existing.is_active === true) {
    throw conflict(
      'Active automations cannot be modified via the draft-only API. Pause it in the dashboard or create a new draft.',
    );
  }
  if (input.is_active === true) {
    throw badRequest(
      'Draft-only API cannot activate automations. Activate it in the dashboard after review.',
    );
  }

  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) {
    const trimmed = typeof input.name === 'string' ? input.name.trim() : '';
    if (!trimmed) throw badRequest("'name' cannot be empty");
    patch.name = trimmed;
  }
  if (input.description !== undefined) patch.description = input.description;
  if (input.trigger_type !== undefined) {
    if (!isValidTriggerType(input.trigger_type)) {
      throw badRequest(
        `'trigger_type' must be one of: ${AUTOMATION_TRIGGER_TYPES.join(', ')}`,
      );
    }
    patch.trigger_type = input.trigger_type;
  }
  if (input.trigger_config !== undefined) patch.trigger_config = input.trigger_config;
  if (input.is_active === false) patch.is_active = false;

  if (Object.keys(patch).length > 0) {
    const { error: updErr } = await db
      .from('automations')
      .update(patch)
      .eq('id', id)
      .eq('account_id', accountId);
    if (updErr) {
      throw new Error(`Failed to update draft automation: ${updErr.message}`);
    }
  }

  if (Array.isArray(input.steps)) {
    const stepErr = await replaceSteps(id, input.steps, db);
    if (stepErr) {
      throw new Error(`Failed to replace automation steps: ${stepErr}`);
    }
  }

  return getAutomation(db, accountId, id);
}

/** Delete an inactive draft automation. Refuses active automations with 409 conflict. */
export async function deleteDraftAutomation(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<{ deleted: true; id: string }> {
  const { data: existing, error: fetchErr } = await db
    .from('automations')
    .select('id, is_active')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();

  if (fetchErr) {
    throw new Error(`Failed to load automation: ${fetchErr.message}`);
  }
  if (!existing) {
    throw notFound('Automation not found');
  }
  if (existing.is_active === true) {
    throw conflict('Active automations cannot be deleted via the draft-only API.');
  }

  const { error: delErr } = await db
    .from('automations')
    .delete()
    .eq('id', id)
    .eq('account_id', accountId);

  if (delErr) {
    throw new Error(`Failed to delete draft automation: ${delErr.message}`);
  }
  return { deleted: true, id };
}
