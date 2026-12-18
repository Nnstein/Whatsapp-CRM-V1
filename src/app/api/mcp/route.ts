import { NextResponse } from 'next/server';
import { requireApiKey } from '@/lib/auth/api-context';
import { toApiErrorResponse } from '@/lib/api/v1/respond';
import { handleMcpRequest } from '@/lib/mcp/server';

/**
 * POST /api/mcp — Stateless Streamable HTTP Remote MCP endpoint.
 * Authenticated with the same `Authorization: Bearer wacrm_live_...` API keys.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request);

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON body' },
        },
        { status: 400 },
      );
    }

    const result = await handleMcpRequest(ctx, payload);
    if (result.body === null) {
      return new Response(null, { status: result.status });
    }
    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function GET() {
  return NextResponse.json(
    {
      error: {
        code: 'method_not_allowed',
        message: 'This MCP server is stateless Streamable HTTP; send JSON-RPC requests via POST.',
      },
    },
    { status: 405, headers: { Allow: 'POST' } },
  );
}

export async function DELETE() {
  return NextResponse.json(
    {
      error: {
        code: 'method_not_allowed',
        message: 'This MCP server is stateless Streamable HTTP; sessions are not used.',
      },
    },
    { status: 405, headers: { Allow: 'POST' } },
  );
}
