import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError } from './respond';
import {
  createDraftAutomation,
  deleteDraftAutomation,
  updateDraftAutomation,
} from './automations';

interface AutomationRow {
  id: string;
  account_id: string;
  user_id: string;
  name: string;
  description: string | null;
  trigger_type: string;
  trigger_config: Record<string, unknown>;
  is_active: boolean;
  created_at: string;
}

interface StepRow {
  id: string;
  automation_id: string;
  parent_step_id: string | null;
  branch: 'yes' | 'no' | null;
  step_type: string;
  step_config: Record<string, unknown>;
  position: number;
}

let automations: AutomationRow[] = [];
let steps: StepRow[] = [];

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
        if (table === 'automations') {
          if (op === 'insert') {
            const p = payload as Record<string, unknown>;
            const created: AutomationRow = {
              id: `auto-${automations.length + 1}`,
              account_id: p.account_id as string,
              user_id: p.user_id as string,
              name: p.name as string,
              description: (p.description as string | null) ?? null,
              trigger_type: p.trigger_type as string,
              trigger_config: (p.trigger_config as Record<string, unknown>) ?? {},
              is_active: Boolean(p.is_active),
              created_at: '2026-12-18T00:00:00.000Z',
            };
            automations.push(created);
            return { data: created, error: null };
          }
          if (op === 'update') {
            const p = payload as Record<string, unknown>;
            for (const row of automations) {
              if (matchRow(row as unknown as Record<string, unknown>)) {
                Object.assign(row, p);
              }
            }
            return { data: null, error: null };
          }
          if (op === 'delete') {
            automations = automations.filter(
              (r) => !matchRow(r as unknown as Record<string, unknown>),
            );
            return { data: null, error: null };
          }
          const matched = automations.filter((r) =>
            matchRow(r as unknown as Record<string, unknown>),
          );
          return { data: matched, error: null };
        }

        if (table === 'automation_steps') {
          if (op === 'insert') {
            const rows = (Array.isArray(payload) ? payload : [payload]) as StepRow[];
            steps.push(...rows);
            return { data: rows, error: null };
          }
          if (op === 'delete') {
            steps = steps.filter(
              (r) => !matchRow(r as unknown as Record<string, unknown>),
            );
            return { data: null, error: null };
          }
          const matched = steps.filter((r) =>
            matchRow(r as unknown as Record<string, unknown>),
          );
          return { data: matched, error: null };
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

describe('v1 draft automations service', () => {
  beforeEach(() => {
    automations = [];
    steps = [];
  });

  it('rejects attempts to create an active automation', async () => {
    await expect(
      createDraftAutomation(makeDb(), 'acct-1', 'user-1', {
        name: 'Auto Welcome',
        trigger_type: 'first_inbound_message',
        is_active: true,
        steps: [{ step_type: 'send_message', step_config: { text: 'Hi' } }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('creates an inactive draft automation and reports activation readiness', async () => {
    const valid = await createDraftAutomation(makeDb(), 'acct-1', 'user-1', {
      name: 'Keyword Reply',
      trigger_type: 'keyword_match',
      trigger_config: { keywords: ['price'], match_type: 'contains' },
      steps: [{ step_type: 'send_message', step_config: { text: 'Check our catalog!' } }],
    });

    expect(valid.automation.is_active).toBe(false);
    expect(valid.steps).toHaveLength(1);
    expect(valid.ready_to_activate).toBe(true);
    expect(valid.validation_issues).toEqual([]);

    const incomplete = await createDraftAutomation(makeDb(), 'acct-1', 'user-1', {
      name: 'Empty Draft',
      trigger_type: 'keyword_match',
      trigger_config: {},
      steps: [],
    });
    expect(incomplete.automation.is_active).toBe(false);
    expect(incomplete.ready_to_activate).toBe(false);
    expect(incomplete.validation_issues.length).toBeGreaterThan(0);
  });

  it('accepts start_flow only with a target flow', async () => {
    const valid = await createDraftAutomation(makeDb(), 'acct-1', 'user-1', {
      name: 'Start Concierge',
      trigger_type: 'first_inbound_message',
      steps: [{
        step_type: 'start_flow',
        step_config: { flow_id: 'flow-1', entry_node_id: 'start' },
      }],
    });
    expect(valid.ready_to_activate).toBe(true)

    const invalid = await createDraftAutomation(makeDb(), 'acct-1', 'user-1', {
      name: 'Missing Flow',
      trigger_type: 'first_inbound_message',
      steps: [{ step_type: 'start_flow', step_config: {} }],
    });
    expect(invalid.ready_to_activate).toBe(false)
    expect(invalid.validation_issues.some((issue) => issue.path.endsWith('flow_id'))).toBe(true)
  });

  it('clones a built-in automation template as an inactive draft', async () => {
    const created = await createDraftAutomation(makeDb(), 'acct-1', 'user-1', {
      template: 'welcome_message',
    });
    expect(created.automation.is_active).toBe(false);
    expect(created.automation.name).toBe('Welcome Message');
    expect(created.steps.length).toBeGreaterThan(0);
  });

  it('refuses to update or delete an already-active automation (409 conflict)', async () => {
    automations.push({
      id: 'active-1',
      account_id: 'acct-1',
      user_id: 'user-1',
      name: 'Live Rule',
      description: null,
      trigger_type: 'first_inbound_message',
      trigger_config: {},
      is_active: true,
      created_at: '2026-12-18T00:00:00.000Z',
    });

    await expect(
      updateDraftAutomation(makeDb(), 'acct-1', 'active-1', { name: 'Hijacked' }),
    ).rejects.toSatisfy((e: unknown) => e instanceof ApiError && e.code === 'conflict' && e.status === 409);

    await expect(
      deleteDraftAutomation(makeDb(), 'acct-1', 'active-1'),
    ).rejects.toSatisfy((e: unknown) => e instanceof ApiError && e.code === 'conflict' && e.status === 409);
  });

  it('updates and deletes an inactive draft scoped by account', async () => {
    const created = await createDraftAutomation(makeDb(), 'acct-1', 'user-1', {
      name: 'Draft v1',
      trigger_type: 'new_contact_created',
      steps: [{ step_type: 'send_message', step_config: { text: 'v1' } }],
    });

    const updated = await updateDraftAutomation(makeDb(), 'acct-1', created.automation.id, {
      name: 'Draft v2',
      steps: [{ step_type: 'send_message', step_config: { text: 'v2' } }],
    });
    expect(updated.automation.name).toBe('Draft v2');
    expect(updated.steps[0].step_config).toEqual({ text: 'v2' });

    await expect(
      updateDraftAutomation(makeDb(), 'other-acct', created.automation.id, { name: 'Cross-tenant' }),
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });

    const del = await deleteDraftAutomation(makeDb(), 'acct-1', created.automation.id);
    expect(del).toEqual({ deleted: true, id: created.automation.id });
  });
});
