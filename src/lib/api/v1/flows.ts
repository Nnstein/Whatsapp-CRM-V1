import type { SupabaseClient } from '@supabase/supabase-js';
import type { BuilderNode, NodeType } from '@/components/flows/shared';
import { badRequest, conflict, notFound } from '@/lib/api/v1/respond';
import { deriveCanvasEdges } from '@/lib/flows/edges';
import { autoLayout, shouldAutoLayout } from '@/lib/flows/layout';
import { getFlowTemplate } from '@/lib/flows/templates';
import {
  validateFlowForActivation,
  type ValidationIssue,
} from '@/lib/flows/validate';

export const FLOW_TRIGGER_TYPES = [
  'keyword',
  'first_inbound_message',
  'manual',
] as const;

export type FlowTriggerTypeValue = (typeof FLOW_TRIGGER_TYPES)[number];

export interface FlowNodeInput {
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
  position_x?: number;
  position_y?: number;
}

export interface ApiFlowRecord {
  id: string;
  account_id: string;
  user_id: string;
  name: string;
  description: string | null;
  status: 'draft' | 'active' | 'archived';
  trigger_type: FlowTriggerTypeValue;
  trigger_config: Record<string, unknown>;
  entry_node_id: string | null;
  fallback_policy: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export interface ApiFlowNodeRecord {
  id: string;
  flow_id: string;
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
  position_x: number;
  position_y: number;
  created_at: string;
}

export interface ApiFlowDetail {
  flow: ApiFlowRecord;
  nodes: ApiFlowNodeRecord[];
  ready_to_activate: boolean;
  validation_issues: ValidationIssue[];
}

export interface DraftFlowInput {
  name?: string;
  description?: string | null;
  status?: string;
  trigger_type?: string;
  trigger_config?: Record<string, unknown>;
  entry_node_id?: string | null;
  fallback_policy?: Record<string, unknown>;
  nodes?: FlowNodeInput[];
  template_slug?: string;
}

function isValidFlowTriggerType(value: unknown): value is FlowTriggerTypeValue {
  return (
    typeof value === 'string' &&
    (FLOW_TRIGGER_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Compute Dagre canvas coordinates when all supplied nodes sit at `(0, 0)` or
 * omit positions; preserves explicit coordinates otherwise.
 */
export function layoutFlowNodes(nodes: FlowNodeInput[]): Array<Required<FlowNodeInput>> {
  const normalized: Array<Required<FlowNodeInput>> = nodes.map((n) => ({
    node_key: n.node_key,
    node_type: n.node_type,
    config: n.config ?? {},
    position_x: typeof n.position_x === 'number' && Number.isFinite(n.position_x) ? Math.round(n.position_x) : 0,
    position_y: typeof n.position_y === 'number' && Number.isFinite(n.position_y) ? Math.round(n.position_y) : 0,
  }));

  if (!shouldAutoLayout(normalized)) {
    return normalized;
  }

  const builderNodes: BuilderNode[] = normalized.map((n) => ({
    node_key: n.node_key,
    node_type: n.node_type as NodeType,
    config: n.config,
    position_x: n.position_x,
    position_y: n.position_y,
  }));
  const edges = deriveCanvasEdges(builderNodes);
  const positions = autoLayout(
    normalized.map((n) => ({ id: n.node_key })),
    edges.map((e) => ({ source: e.source, target: e.target })),
  );

  return normalized.map((n) => {
    const pos = positions.get(n.node_key);
    return pos
      ? { ...n, position_x: Math.round(pos.x), position_y: Math.round(pos.y) }
      : n;
  });
}

function validateFlowDraft(
  flow: {
    name: string;
    trigger_type: FlowTriggerTypeValue;
    trigger_config: Record<string, unknown>;
    entry_node_id: string | null;
  },
  nodes: Array<{ node_key: string; node_type: string; config: Record<string, unknown> }>,
): { ready_to_activate: boolean; validation_issues: ValidationIssue[] } {
  const validation_issues = validateFlowForActivation(flow, nodes);
  const blockers = validation_issues.filter((i) => i.severity === 'error');
  return {
    ready_to_activate: blockers.length === 0,
    validation_issues,
  };
}

/** List all flows belonging to an account. */
export async function listFlows(
  db: SupabaseClient,
  accountId: string,
): Promise<ApiFlowRecord[]> {
  const { data, error } = await db
    .from('flows')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(`Failed to list flows: ${error.message}`);
  }
  return (data ?? []) as ApiFlowRecord[];
}

/** Fetch one flow with its ordered nodes and activation validation issues. */
export async function getFlow(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<ApiFlowDetail> {
  const [{ data: flowData, error: flowErr }, { data: nodesData, error: nodesErr }] =
    await Promise.all([
      db
        .from('flows')
        .select('*')
        .eq('id', id)
        .eq('account_id', accountId)
        .maybeSingle(),
      db
        .from('flow_nodes')
        .select('*')
        .eq('flow_id', id)
        .order('created_at', { ascending: true }),
    ]);

  if (flowErr) {
    throw new Error(`Failed to load flow: ${flowErr.message}`);
  }
  if (!flowData) {
    throw notFound('Flow not found');
  }
  if (nodesErr) {
    throw new Error(`Failed to load flow nodes: ${nodesErr.message}`);
  }

  const flow = flowData as ApiFlowRecord;
  const nodes = (nodesData ?? []) as ApiFlowNodeRecord[];
  const validation = validateFlowDraft(
    {
      name: flow.name,
      trigger_type: flow.trigger_type,
      trigger_config: flow.trigger_config ?? {},
      entry_node_id: flow.entry_node_id,
    },
    nodes,
  );

  return {
    flow,
    nodes,
    ...validation,
  };
}

/** Create a draft flow (auto-laid-out via Dagre) without ever activating it. */
export async function createDraftFlow(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  input: DraftFlowInput,
): Promise<ApiFlowDetail> {
  if (input.status !== undefined && input.status !== 'draft') {
    throw badRequest(
      'Draft-only API can only create draft flows. Activate flows in the dashboard after review.',
    );
  }

  let flowName = typeof input.name === 'string' ? input.name.trim() : '';
  let description = input.description ?? null;
  let triggerType: FlowTriggerTypeValue = 'keyword';
  let triggerConfig: Record<string, unknown> = input.trigger_config ?? {};
  let entryNodeId = input.entry_node_id ?? null;
  const fallbackPolicy: Record<string, unknown> =
    input.fallback_policy ?? { max_retries: 2, on_exhausted: 'handoff' };
  let rawNodes: FlowNodeInput[] = Array.isArray(input.nodes) ? input.nodes : [];

  if (input.template_slug) {
    const template = getFlowTemplate(input.template_slug);
    if (!template) {
      throw badRequest(`Unknown flow template_slug "${input.template_slug}"`);
    }
    flowName = flowName || template.name;
    description = description ?? template.description;
    triggerType = template.trigger_type;
    triggerConfig = input.trigger_config ?? (template.trigger_config as unknown as Record<string, unknown>);
    entryNodeId = input.entry_node_id ?? template.entry_node_id;
    if (!Array.isArray(input.nodes)) {
      rawNodes = template.nodes.map((n) => ({
        node_key: n.node_key,
        node_type: n.node_type,
        config: n.config as unknown as Record<string, unknown>,
      }));
    }
  } else {
    if (!flowName) {
      throw badRequest("'name' is required");
    }
    const candidateTrigger = input.trigger_type ?? 'keyword';
    if (!isValidFlowTriggerType(candidateTrigger)) {
      throw badRequest(
        `'trigger_type' must be one of: ${FLOW_TRIGGER_TYPES.join(', ')}`,
      );
    }
    triggerType = candidateTrigger;
  }

  const laidOutNodes = layoutFlowNodes(rawNodes);

  const { data: created, error: flowErr } = await db
    .from('flows')
    .insert({
      user_id: userId,
      account_id: accountId,
      name: flowName,
      description,
      status: 'draft',
      trigger_type: triggerType,
      trigger_config: triggerConfig,
      entry_node_id: entryNodeId,
      fallback_policy: fallbackPolicy,
    })
    .select('id')
    .single();

  if (flowErr || !created) {
    throw new Error(`Failed to create draft flow: ${flowErr?.message ?? 'no row returned'}`);
  }

  if (laidOutNodes.length > 0) {
    const { error: nodesErr } = await db.from('flow_nodes').insert(
      laidOutNodes.map((n) => ({
        flow_id: created.id as string,
        node_key: n.node_key,
        node_type: n.node_type,
        config: n.config,
        position_x: n.position_x,
        position_y: n.position_y,
      })),
    );
    if (nodesErr) {
      await db.from('flows').delete().eq('id', created.id).eq('account_id', accountId);
      throw new Error(`Failed to save flow nodes: ${nodesErr.message}`);
    }
  }

  return getFlow(db, accountId, created.id as string);
}

/** Update a non-active draft flow (refuses active flows with 409 conflict). */
export async function updateDraftFlow(
  db: SupabaseClient,
  accountId: string,
  id: string,
  input: DraftFlowInput,
): Promise<ApiFlowDetail> {
  const { data: existing, error: fetchErr } = await db
    .from('flows')
    .select('id, status')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();

  if (fetchErr) {
    throw new Error(`Failed to load flow: ${fetchErr.message}`);
  }
  if (!existing) {
    throw notFound('Flow not found');
  }
  if (existing.status === 'active') {
    throw conflict(
      'Active flows cannot be modified via the draft-only API. Switch it to draft in the dashboard or create a new draft.',
    );
  }
  if (input.status !== undefined && input.status !== 'draft') {
    throw badRequest(
      'Draft-only API cannot activate or archive flows. Change flow status in the dashboard.',
    );
  }

  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (input.name !== undefined) {
    const trimmed = typeof input.name === 'string' ? input.name.trim() : '';
    if (!trimmed) throw badRequest("'name' cannot be empty");
    patch.name = trimmed;
  }
  if (input.description !== undefined) patch.description = input.description;
  if (input.trigger_type !== undefined) {
    if (!isValidFlowTriggerType(input.trigger_type)) {
      throw badRequest(
        `'trigger_type' must be one of: ${FLOW_TRIGGER_TYPES.join(', ')}`,
      );
    }
    patch.trigger_type = input.trigger_type;
  }
  if (input.trigger_config !== undefined) patch.trigger_config = input.trigger_config;
  if (input.entry_node_id !== undefined) patch.entry_node_id = input.entry_node_id;
  if (input.fallback_policy !== undefined) patch.fallback_policy = input.fallback_policy;

  const { error: updErr } = await db
    .from('flows')
    .update(patch)
    .eq('id', id)
    .eq('account_id', accountId);
  if (updErr) {
    throw new Error(`Failed to update draft flow: ${updErr.message}`);
  }

  if (input.nodes !== undefined) {
    const laidOutNodes = layoutFlowNodes(input.nodes);
    const { error: delErr } = await db
      .from('flow_nodes')
      .delete()
      .eq('flow_id', id);
    if (delErr) {
      throw new Error(`Failed to clear existing flow nodes: ${delErr.message}`);
    }
    if (laidOutNodes.length > 0) {
      const { error: insErr } = await db.from('flow_nodes').insert(
        laidOutNodes.map((n) => ({
          flow_id: id,
          node_key: n.node_key,
          node_type: n.node_type,
          config: n.config,
          position_x: n.position_x,
          position_y: n.position_y,
        })),
      );
      if (insErr) {
        throw new Error(`Failed to insert flow nodes: ${insErr.message}`);
      }
    }
  }

  return getFlow(db, accountId, id);
}

/** Delete a non-active draft flow (refuses active flows with 409 conflict). */
export async function deleteDraftFlow(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<{ deleted: true; id: string }> {
  const { data: existing, error: fetchErr } = await db
    .from('flows')
    .select('id, status')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();

  if (fetchErr) {
    throw new Error(`Failed to load flow: ${fetchErr.message}`);
  }
  if (!existing) {
    throw notFound('Flow not found');
  }
  if (existing.status === 'active') {
    throw conflict('Active flows cannot be deleted via the draft-only API.');
  }

  const { error: delErr } = await db
    .from('flows')
    .delete()
    .eq('id', id)
    .eq('account_id', accountId);

  if (delErr) {
    throw new Error(`Failed to delete draft flow: ${delErr.message}`);
  }
  return { deleted: true, id };
}
