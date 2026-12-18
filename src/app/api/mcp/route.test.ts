import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { unauthorized } from '@/lib/api/v1/respond';

const { requireApiKey } = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey }));

import { DELETE, GET, POST } from './route';

describe('/api/mcp HTTP route', () => {
  beforeEach(() => {
    requireApiKey.mockReset();
  });

  it('rejects unauthenticated requests with 401', async () => {
    requireApiKey.mockRejectedValueOnce(unauthorized());
    const res = await POST(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it('authenticates valid Bearer keys and handles initialize and notifications', async () => {
    requireApiKey.mockResolvedValue({
      authType: 'api_key',
      supabase: {} as unknown as SupabaseClient,
      accountId: 'acct-1',
      keyId: 'key-1',
      scopes: ['flows:draft'],
      createdBy: 'user-1',
    });

    const initRes = await POST(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer wacrm_live_abc',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
    );
    expect(initRes.status).toBe(200);
    expect(await initRes.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { serverInfo: { name: 'prima-crm' } },
    });

    const notifyRes = await POST(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer wacrm_live_abc',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }),
    );
    expect(notifyRes.status).toBe(202);
  });

  it('returns 405 Method Not Allowed for GET and DELETE with Allow: POST', async () => {
    const getRes = await GET();
    const delRes = await DELETE();
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('Allow')).toBe('POST');
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get('Allow')).toBe('POST');
  });
});
