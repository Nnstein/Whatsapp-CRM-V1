import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ApiKeyContext } from '@/lib/auth/api-context';
import { ApiError } from '@/lib/api/v1/respond';
import { handleMcpRequest, MCP_PROTOCOL_VERSION, MCP_TOOLS } from './server';

const { createDraftFlowMock, updateDraftFlowMock } = vi.hoisted(() => ({
  createDraftFlowMock: vi.fn(),
  updateDraftFlowMock: vi.fn(),
}));

vi.mock('@/lib/api/v1/flows', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/v1/flows')>('@/lib/api/v1/flows');
  return {
    ...actual,
    createDraftFlow: createDraftFlowMock,
    updateDraftFlow: updateDraftFlowMock,
  };
});

function makeContext(scopes: string[]): ApiKeyContext {
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order', 'maybeSingle', 'single']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: { user_id: 'user-1' }, error: null });

  return {
    authType: 'api_key',
    supabase: {
      from: vi.fn(() => chain),
    } as unknown as SupabaseClient,
    accountId: 'acct-1',
    keyId: 'key-1',
    scopes,
    createdBy: 'user-1',
  };
}

describe('MCP server protocol & scope enforcement', () => {
  it('handles initialize, ping, notifications, and invalid requests', async () => {
    const ctx = makeContext([]);

    const init = await handleMcpRequest(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    expect(init.status).toBe(200);
    expect(init.body).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'prima-crm' },
      },
    });

    const fallbackInit = await handleMcpRequest(ctx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    });
    expect((fallbackInit.body?.result as Record<string, unknown>).protocolVersion).toBe(MCP_PROTOCOL_VERSION);

    const ping = await handleMcpRequest(ctx, { jsonrpc: '2.0', id: 3, method: 'ping' });
    expect(ping).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 3, result: {} } });

    const notify = await handleMcpRequest(ctx, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notify).toEqual({ status: 202, body: null });

    const invalid = await handleMcpRequest(ctx, { method: 'ping' });
    expect(invalid.status).toBe(400);
  });

  it('filters tools/list strictly by API key scopes and excludes broadcast/activation tools', async () => {
    const templatesOnly = await handleMcpRequest(makeContext(['templates:read']), {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const tools1 = (templatesOnly.body?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools1.map((t) => t.name)).toEqual(['list_templates']);

    const allDraft = await handleMcpRequest(
      makeContext(['templates:read', 'tags:manage', 'automations:draft', 'flows:draft', 'broadcasts:send']),
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    );
    const tools2 = (allDraft.body?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools2).toHaveLength(MCP_TOOLS.length);
    expect(tools2.some((t) => /broadcast|activate/i.test(t.name))).toBe(false);
  });

  it('denies tool calls when the required scope is missing and handles unknown tools', async () => {
    const denied = await handleMcpRequest(makeContext(['templates:read']), {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'create_draft_flow', arguments: { name: 'Test' } },
    });
    expect(denied.body?.result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining("flows:draft") }],
    });
    expect(createDraftFlowMock).not.toHaveBeenCalled();

    const unknown = await handleMcpRequest(makeContext(['flows:draft']), {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'activate_flow', arguments: {} },
    });
    expect(unknown.body?.result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'Unknown tool: activate_flow' }],
    });
  });

  it('executes flow tools and surfaces domain conflict errors cleanly without leaking internals', async () => {
    const flowTemplates = await handleMcpRequest(makeContext(['flows:draft']), {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'list_flow_templates', arguments: {} },
    });
    const templateData = (flowTemplates.body?.result as { structuredContent: { templates: Array<{ slug: string }> } })
      .structuredContent;
    expect(templateData.templates.map((t) => t.slug)).toContain('welcome_menu');

    createDraftFlowMock.mockResolvedValueOnce({
      flow: { id: 'flow-1', status: 'draft', name: 'Support' },
      nodes: [{ node_key: 'start', position_x: 0, position_y: 0 }],
      ready_to_activate: true,
      validation_issues: [],
    });
    const created = await handleMcpRequest(makeContext(['flows:draft']), {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'create_draft_flow', arguments: { name: 'Support' } },
    });
    expect(created.body?.result).toMatchObject({
      structuredContent: { flow: { id: 'flow-1', status: 'draft' }, ready_to_activate: true },
    });

    updateDraftFlowMock.mockRejectedValueOnce(
      new ApiError('conflict', 'Active flows cannot be modified via the draft-only API.', 409),
    );
    const conflictRes = await handleMcpRequest(makeContext(['flows:draft']), {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'update_draft_flow', arguments: { id: 'flow-1', name: 'Edit' } },
    });
    expect(conflictRes.body?.result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('Active flows cannot be modified') }],
    });
  });
});
