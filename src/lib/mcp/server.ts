import type { ApiKeyContext } from '@/lib/auth/api-context';
import { hasScope, type ApiScope } from '@/lib/api-keys/scopes';
import { ContactError, resolveAuditUserId } from '@/lib/api/v1/contacts';
import { ApiError } from '@/lib/api/v1/respond';
import {
  AUTOMATION_TRIGGER_TYPES,
  createDraftAutomation,
  deleteDraftAutomation,
  getAutomation,
  listAutomations,
  updateDraftAutomation,
  type DraftAutomationInput,
} from '@/lib/api/v1/automations';
import {
  createDraftFlow,
  deleteDraftFlow,
  FLOW_TRIGGER_TYPES,
  getFlow,
  listFlows,
  updateDraftFlow,
  type DraftFlowInput,
} from '@/lib/api/v1/flows';
import { createTag, listTags } from '@/lib/api/v1/tags';
import { listTemplates } from '@/lib/api/v1/templates';
import type { BuilderStepInput } from '@/lib/automations/steps-tree';
import { AUTOMATION_TEMPLATES } from '@/lib/automations/templates';
import { listFlowTemplates } from '@/lib/flows/templates';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope: ApiScope;
  inputSchema: Record<string, unknown>;
  handler: (ctx: ApiKeyContext, args: Record<string, unknown>) => Promise<unknown>;
}

const FLOW_NODES_SCHEMA = {
  type: 'array',
  description:
    'Flow node graph. Leave position_x/position_y omitted (or 0) to let Dagre auto-layout on the server. Node types: start ({ next_node_key }), send_message ({ text, next_node_key }), send_buttons ({ text, header_text?, footer_text?, buttons: [{ reply_id, title <=20 chars, next_node_key }] max 3 }), send_list ({ text, button_label <=20 chars, sections: [{ title?, rows: [{ reply_id, title <=24 chars, description? <=72 chars, next_node_key }] }] max 10 rows total }), send_media ({ media_type: image|video|document, media_url, caption?, filename?, next_node_key }), collect_input ({ prompt_text, var_key, next_node_key }), condition ({ subject: var|tag|contact_field, subject_key, operator: equals|contains|present|absent, value?, true_next, false_next }), set_tag ({ mode: add|remove, tag_id, next_node_key }), handoff ({ note?, assign_to? }), end ({}).',
  items: {
    type: 'object',
    required: ['node_key', 'node_type', 'config'],
    properties: {
      node_key: { type: 'string' },
      node_type: {
        type: 'string',
        enum: [
          'start',
          'send_message',
          'send_buttons',
          'send_list',
          'send_media',
          'collect_input',
          'condition',
          'set_tag',
          'handoff',
          'end',
        ],
      },
      config: { type: 'object' },
      position_x: { type: 'number' },
      position_y: { type: 'number' },
    },
  },
};

const AUTOMATION_STEPS_SCHEMA = {
  type: 'array',
  description:
    'Ordered automation step tree. Step types: send_message ({ text }), send_template ({ template_name, language? }), add_tag ({ tag_id }), remove_tag ({ tag_id }), assign_conversation ({ mode: round_robin|specific, agent_id? }), update_contact_field ({ field, value }), create_deal ({ pipeline_id, stage_id, title, value? }), wait ({ amount, unit: minutes|hours|days }), condition ({ subject, operand }, branches: { yes: [...], no: [...] }), send_webhook ({ url }), close_conversation ({}).',
  items: {
    type: 'object',
    required: ['step_type', 'step_config'],
    properties: {
      step_type: { type: 'string' },
      step_config: { type: 'object' },
      branches: {
        type: 'object',
        properties: {
          yes: { type: 'array', items: { type: 'object' } },
          no: { type: 'array', items: { type: 'object' } },
        },
      },
    },
  },
};

function requireStringArg(args: Record<string, unknown>, key: string): string {
  const val = typeof args[key] === 'string' ? args[key].trim() : '';
  if (!val) throw new ApiError('bad_request', `'${key}' is required`, 400);
  return val;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'list_templates',
    description:
      'List WhatsApp message templates for this account (optionally filter by status like APPROVED, category, or search text).',
    requiredScope: 'templates:read',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          description: 'Filter by template status, e.g. APPROVED, PENDING, DRAFT, REJECTED.',
        },
        category: { type: 'string', description: 'Marketing, Utility, or Authentication.' },
        search: { type: 'string', description: 'Case-insensitive substring match on name or body.' },
      },
    },
    handler: async (ctx, args) => ({
      templates: await listTemplates(ctx.supabase, ctx.accountId, {
        status: typeof args.status === 'string' ? args.status : undefined,
        category: typeof args.category === 'string' ? args.category : undefined,
        search: typeof args.search === 'string' ? args.search : undefined,
      }),
    }),
  },
  {
    name: 'list_tags',
    description: 'List all contact tags in the account (returns id, name, color).',
    requiredScope: 'tags:manage',
    inputSchema: { type: 'object', properties: {} },
    handler: async (ctx) => ({
      tags: await listTags(ctx.supabase, ctx.accountId),
    }),
  },
  {
    name: 'create_tag',
    description: 'Find-or-create a contact tag by name (case-insensitive) and optional 6-digit hex color.',
    requiredScope: 'tags:manage',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Tag name (1-64 characters).' },
        color: { type: 'string', description: 'Hex color like #3b82f6 (optional).' },
      },
    },
    handler: async (ctx, args) => {
      const userId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
      return createTag(ctx.supabase, ctx.accountId, userId, {
        name: requireStringArg(args, 'name'),
        color: typeof args.color === 'string' ? args.color : undefined,
      });
    },
  },
  {
    name: 'list_automations',
    description: 'List all automations in the account (active and inactive drafts) plus built-in template slugs.',
    requiredScope: 'automations:draft',
    inputSchema: { type: 'object', properties: {} },
    handler: async (ctx) => ({
      automations: await listAutomations(ctx.supabase, ctx.accountId),
      built_in_templates: Object.values(AUTOMATION_TEMPLATES).map((t) => ({
        slug: t.slug,
        name: t.name,
        description: t.description,
        trigger_type: t.trigger_type,
      })),
    }),
  },
  {
    name: 'get_automation',
    description: 'Fetch a single automation with its nested step tree and activation validation issues.',
    requiredScope: 'automations:draft',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Automation UUID.' },
      },
    },
    handler: async (ctx, args) =>
      getAutomation(ctx.supabase, ctx.accountId, requireStringArg(args, 'id')),
  },
  {
    name: 'create_draft_automation',
    description:
      'Create a new INACTIVE draft automation and validate it for activation readiness. Draft-only: automations are never activated automatically.',
    requiredScope: 'automations:draft',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        trigger_type: { type: 'string', enum: [...AUTOMATION_TRIGGER_TYPES] },
        trigger_config: {
          type: 'object',
          description: 'For keyword_match: { keywords: string[], match_type?: contains|exact|starts_with }.',
        },
        steps: AUTOMATION_STEPS_SCHEMA,
        template: {
          type: 'string',
          description: 'Optional starter template slug (e.g. welcome_message, out_of_office, lead_qualifier, follow_up_reminder).',
        },
      },
    },
    handler: async (ctx, args) => {
      const userId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
      return createDraftAutomation(
        ctx.supabase,
        ctx.accountId,
        userId,
        args as DraftAutomationInput,
      );
    },
  },
  {
    name: 'update_draft_automation',
    description:
      'Edit an existing INACTIVE draft automation and re-validate it. Refuses already-active automations with a conflict error.',
    requiredScope: 'automations:draft',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Automation UUID.' },
        name: { type: 'string' },
        description: { type: 'string' },
        trigger_type: { type: 'string', enum: [...AUTOMATION_TRIGGER_TYPES] },
        trigger_config: { type: 'object' },
        steps: AUTOMATION_STEPS_SCHEMA,
      },
    },
    handler: async (ctx, args) => {
      const id = requireStringArg(args, 'id');
      const input: DraftAutomationInput = {
        name: typeof args.name === 'string' ? args.name : undefined,
        description:
          args.description === null || typeof args.description === 'string'
            ? args.description
            : undefined,
        trigger_type: typeof args.trigger_type === 'string' ? args.trigger_type : undefined,
        trigger_config:
          args.trigger_config && typeof args.trigger_config === 'object'
            ? (args.trigger_config as Record<string, unknown>)
            : undefined,
        steps: Array.isArray(args.steps) ? (args.steps as BuilderStepInput[]) : undefined,
      };
      return updateDraftAutomation(ctx.supabase, ctx.accountId, id, input);
    },
  },
  {
    name: 'delete_draft_automation',
    description: 'Delete an INACTIVE draft automation. Refuses already-active automations.',
    requiredScope: 'automations:draft',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'Automation UUID.' } },
    },
    handler: async (ctx, args) =>
      deleteDraftAutomation(ctx.supabase, ctx.accountId, requireStringArg(args, 'id')),
  },
  {
    name: 'list_flows',
    description: 'List all conversational Flows in the account (draft, active, archived).',
    requiredScope: 'flows:draft',
    inputSchema: { type: 'object', properties: {} },
    handler: async (ctx) => ({
      flows: await listFlows(ctx.supabase, ctx.accountId),
    }),
  },
  {
    name: 'get_flow',
    description: 'Fetch one Flow with all nodes and activation validation issues.',
    requiredScope: 'flows:draft',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'Flow UUID.' } },
    },
    handler: async (ctx, args) =>
      getFlow(ctx.supabase, ctx.accountId, requireStringArg(args, 'id')),
  },
  {
    name: 'list_flow_templates',
    description: 'List built-in starter flow templates that can be cloned into create_draft_flow via template_slug.',
    requiredScope: 'flows:draft',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => ({
      templates: listFlowTemplates().map((t) => ({
        slug: t.slug,
        name: t.name,
        description: t.description,
        trigger_type: t.trigger_type,
        trigger_config: t.trigger_config,
        node_count: t.nodes.length,
      })),
    }),
  },
  {
    name: 'create_draft_flow',
    description:
      'Create a new DRAFT Flow with server-side Dagre canvas auto-layout and activation validation. Draft-only: flows remain status="draft" for human review.',
    requiredScope: 'flows:draft',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        trigger_type: { type: 'string', enum: [...FLOW_TRIGGER_TYPES] },
        trigger_config: {
          type: 'object',
          description: 'For keyword trigger: { keywords: string[], match_type?: contains|exact }.',
        },
        entry_node_id: { type: 'string', description: 'node_key of the entry node (usually "start").' },
        fallback_policy: { type: 'object' },
        nodes: FLOW_NODES_SCHEMA,
        template_slug: { type: 'string', description: 'Optional starter template slug from list_flow_templates.' },
      },
    },
    handler: async (ctx, args) => {
      const userId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
      return createDraftFlow(
        ctx.supabase,
        ctx.accountId,
        userId,
        args as DraftFlowInput,
      );
    },
  },
  {
    name: 'update_draft_flow',
    description:
      'Replace metadata and/or node graph of a DRAFT Flow (runs Dagre auto-layout when positions are omitted/zero and returns validation issues). Refuses already-active flows with conflict.',
    requiredScope: 'flows:draft',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Flow UUID.' },
        name: { type: 'string' },
        description: { type: 'string' },
        trigger_type: { type: 'string', enum: [...FLOW_TRIGGER_TYPES] },
        trigger_config: { type: 'object' },
        entry_node_id: { type: 'string' },
        fallback_policy: { type: 'object' },
        nodes: FLOW_NODES_SCHEMA,
      },
    },
    handler: async (ctx, args) => {
      const id = requireStringArg(args, 'id');
      const { id: _ignored, ...rest } = args;
      void _ignored;
      return updateDraftFlow(ctx.supabase, ctx.accountId, id, rest as DraftFlowInput);
    },
  },
  {
    name: 'delete_draft_flow',
    description: 'Delete a non-active draft Flow. Refuses already-active flows.',
    requiredScope: 'flows:draft',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'Flow UUID.' } },
    },
    handler: async (ctx, args) =>
      deleteDraftFlow(ctx.supabase, ctx.accountId, requireStringArg(args, 'id')),
  },
];

const TOOL_MAP = new Map(MCP_TOOLS.map((t) => [t.name, t]));

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function jsonRpcSuccess(
  id: string | number | null,
  result: unknown,
): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

/**
 * Handle one MCP JSON-RPC 2.0 request over stateless Streamable HTTP, enforcing
 * API key scopes on both `tools/list` and `tools/call`.
 */
export async function handleMcpRequest(
  ctx: ApiKeyContext,
  payload: unknown,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 400, body: jsonRpcError(null, -32600, 'Invalid Request') };
  }

  const req = payload as Partial<JsonRpcRequest>;
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || !req.method) {
    return {
      status: 400,
      body: jsonRpcError(req.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request'),
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined;
  const id = req.id ?? null;

  // JSON-RPC notifications (no `id`) receive 202 Accepted with an empty body.
  if (!hasId) {
    return { status: 202, body: null };
  }

  const params = req.params && typeof req.params === 'object' ? req.params : {};

  switch (req.method) {
    case 'initialize': {
      const requestedVersion =
        typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSION;
      return {
        status: 200,
        body: jsonRpcSuccess(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'prima-crm', version: '1.0.0' },
        }),
      };
    }

    case 'ping':
      return { status: 200, body: jsonRpcSuccess(id, {}) };

    case 'tools/list': {
      const visibleTools = MCP_TOOLS.filter((tool) =>
        hasScope(ctx.scopes, tool.requiredScope),
      ).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
      return { status: 200, body: jsonRpcSuccess(id, { tools: visibleTools }) };
    }

    case 'tools/call': {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const tool = TOOL_MAP.get(toolName);
      if (!tool) {
        return {
          status: 200,
          body: jsonRpcSuccess(id, {
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
            isError: true,
          }),
        };
      }

      if (!hasScope(ctx.scopes, tool.requiredScope)) {
        return {
          status: 200,
          body: jsonRpcSuccess(id, {
            content: [
              {
                type: 'text',
                text: `This API key is missing the '${tool.requiredScope}' scope`,
              },
            ],
            isError: true,
          }),
        };
      }

      const rawArgs =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      try {
        const output = await tool.handler(ctx, rawArgs);
        return {
          status: 200,
          body: jsonRpcSuccess(id, {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          }),
        };
      } catch (err) {
        if (err instanceof ApiError || err instanceof ContactError) {
          return {
            status: 200,
            body: jsonRpcSuccess(id, {
              content: [{ type: 'text', text: err.message }],
              isError: true,
            }),
          };
        }
        console.error(`[mcp] tool "${toolName}" failed:`, err);
        return {
          status: 200,
          body: jsonRpcSuccess(id, {
            content: [{ type: 'text', text: 'Internal server error' }],
            isError: true,
          }),
        };
      }
    }

    default:
      return {
        status: 200,
        body: jsonRpcError(id, -32601, `Method not found: ${req.method}`),
      };
  }
}
