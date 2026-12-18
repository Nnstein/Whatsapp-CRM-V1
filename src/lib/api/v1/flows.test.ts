import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError } from './respond';
import {
  createDraftFlow,
  deleteDraftFlow,
  layoutFlowNodes,
  updateDraftFlow,
} from './flows';

interface FlowRow {
  id: string;
  account_id: string;
  user_id: string;
  name: string;
  description: string | null;
  status: 'draft' | 'active' | 'archived';
  trigger_type: 'keyword' | 'first_inbound_message' | 'manual';
  trigger_config: Record<string, unknown>;
  entry_node_id: string | null;
  fallback_policy: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

interface NodeRow {
  id: string;
  flow_id: string;
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
  position_x: number;
  position_y: number;
  created_at: string;
}

let flows: FlowRow[] = [];
let flowNodes: NodeRow[] = [];

function makeDb() {
  return {
    from(table: string) {
      let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
      let payload: unknown = null;
      const filters: Array<[string, unknown]> = [];

      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.eq = vi.fn((col: string, val: unknown) => {
        filters.push([col, val]);
        return builder;
      });
      builder.insert = vi.fn((row: unknown) => {
        op = 'insert';
        payload = row;
        return builder;
      });
      builder.update = vi.fn((row: unknown) => {
        op = 'update';
        payload = row;
        return builder;
      });
      builder.delete = vi.fn(() => {
        op = 'delete';
        return builder;
      });

      const matchRow = <T extends Record<string, unknown>>(row: T) =>
        filters.every(([k, v]) => row[k] === v);

      const execute = () => {
        if (table === 'flows') {
          if (op === 'insert') {
            const p = payload as Record<string, unknown>;
            const created: FlowRow = {
              id: `flow-${flows.length + 1}`,
              account_id: p.account_id as string,
              user_id: p.user_id as string,
              name: p.name as string,
              description: (p.description as string | null) ?? null,
              status: p.status as FlowRow['status'],
              trigger_type: p.trigger_type as FlowRow['trigger_type'],
              trigger_config: (p.trigger_config as Record<string, unknown>) ?? {},
              entry_node_id: (p.entry_node_id as string | null) ?? null,
              fallback_policy: (p.fallback_policy as Record<string, unknown> | null) ?? null,
              created_at: '2026-12-18T00:00:00.000Z',
              updated_at: '2026-12-18T00:00:00.000Z',
            };
            flows.push(created);
            return { data: created, error: null };
          }
          if (op === 'update') {
            const p = payload as Record<string, unknown>;
            for (const row of flows) {
              if (matchRow(row as unknown as Record<string, unknown>)) {
                Object.assign(row, p);
              }
            }
            return { data: null, error: null };
          }
          if (op === 'delete') {
            flows = flows.filter(
              (r) => !matchRow(r as unknown as Record<string, unknown>),
            );
            return { data: null, error: null };
          }
          return {
            data: flows.filter((r) => matchRow(r as unknown as Record<string, unknown>)),
            error: null,
          };
        }

        if (table === 'flow_nodes') {
          if (op === 'insert') {
            const rows = (Array.isArray(payload) ? payload : [payload]).map((r, idx) => ({
              ...(r as Record<string, unknown>),
              id: `node-${flowNodes.length + idx + 1}`,
              created_at: '2026-12-18T00:00:00.000Z',
            })) as NodeRow[];
            flowNodes.push(...rows);
            return { data: rows, error: null };
          }
          if (op === 'delete') {
            flowNodes = flowNodes.filter(
              (r) => !matchRow(r as unknown as Record<string, unknown>),
            );
            return { data: null, error: null };
          }
          return {
            data: flowNodes.filter((r) => matchRow(r as unknown as Record<string, unknown>)),
            error: null,
          };
        }

        return { data: null, error: null };
      };

      builder.single = vi.fn(async () => {
        const res = execute();
        const data = Array.isArray(res.data) ? res.data[0] ?? null : res.data;
        return { data, error: res.error };
      });
      builder.maybeSingle = vi.fn(async () => {
        const res = execute();
        const data = Array.isArray(res.data) ? res.data[0] ?? null : res.data;
        return { data, error: res.error };
      });
      builder.then = (resolve: (v: unknown) => unknown) => resolve(execute());

      return builder;
    },
  } as unknown as SupabaseClient;
}

describe('v1 draft flows service', () => {
  beforeEach(() => {
    flows = [];
    flowNodes = [];
  });

  it('auto-layouts nodes with Dagre when positions are omitted and preserves explicit ones', () => {
    const laidOut = layoutFlowNodes([
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'msg_1' } },
      { node_key: 'msg_1', node_type: 'send_message', config: { text: 'Hi', next_node_key: 'end' } },
      { node_key: 'end', node_type: 'end', config: {} },
    ]);
    expect(laidOut[0].position_y).toBeLessThan(laidOut[1].position_y);
    expect(laidOut[1].position_y).toBeLessThan(laidOut[2].position_y);

    const explicit = layoutFlowNodes([
      { node_key: 'start', node_type: 'start', config: {}, position_x: 100, position_y: 50 },
      { node_key: 'end', node_type: 'end', config: {}, position_x: 100, position_y: 250 },
    ]);
    expect(explicit[0]).toMatchObject({ position_x: 100, position_y: 50 });
    expect(explicit[1]).toMatchObject({ position_x: 100, position_y: 250 });
  });

  it('rejects non-draft status on create', async () => {
    await expect(
      createDraftFlow(makeDb(), 'acct-1', 'user-1', {
        name: 'Active Attempt',
        status: 'active',
        trigger_type: 'manual',
      }),
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('creates an auto-laid-out draft flow and returns validation readiness', async () => {
    const detail = await createDraftFlow(makeDb(), 'acct-1', 'user-1', {
      name: 'Support Triage',
      trigger_type: 'keyword',
      trigger_config: { keywords: ['help'], match_type: 'contains' },
      entry_node_id: 'start',
      nodes: [
        { node_key: 'start', node_type: 'start', config: { next_node_key: 'reply' } },
        { node_key: 'reply', node_type: 'send_message', config: { text: 'How can we help?', next_node_key: 'done' } },
        { node_key: 'done', node_type: 'end', config: {} },
      ],
    });

    expect(detail.flow.status).toBe('draft');
    expect(detail.ready_to_activate).toBe(true);
    expect(detail.validation_issues).toEqual([]);
    expect(detail.nodes).toHaveLength(3);
    expect(detail.nodes[0].position_y).toBeLessThan(detail.nodes[1].position_y);
  });

  it('clones a built-in flow template with Dagre layout as a draft', async () => {
    const detail = await createDraftFlow(makeDb(), 'acct-1', 'user-1', {
      template_slug: 'welcome_menu',
    });
    expect(detail.flow.status).toBe('draft');
    expect(detail.nodes.length).toBeGreaterThan(2);
    expect(detail.nodes.some((n) => n.position_y > 0)).toBe(true);
  });

  it('refuses to edit or delete an already-active flow (409 conflict)', async () => {
    flows.push({
      id: 'flow-active',
      account_id: 'acct-1',
      user_id: 'user-1',
      name: 'Live Flow',
      description: null,
      status: 'active',
      trigger_type: 'manual',
      trigger_config: {},
      entry_node_id: 'start',
      fallback_policy: null,
      created_at: '2026-12-18T00:00:00.000Z',
      updated_at: '2026-12-18T00:00:00.000Z',
    });

    await expect(
      updateDraftFlow(makeDb(), 'acct-1', 'flow-active', { name: 'Overwrite' }),
    ).rejects.toSatisfy((e: unknown) => e instanceof ApiError && e.code === 'conflict' && e.status === 409);

    await expect(
      deleteDraftFlow(makeDb(), 'acct-1', 'flow-active'),
    ).rejects.toSatisfy((e: unknown) => e instanceof ApiError && e.code === 'conflict' && e.status === 409);
  });
});
