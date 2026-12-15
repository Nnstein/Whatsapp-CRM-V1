import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireRole } = vi.hoisted(() => ({
  requireRole: vi.fn(async () => ({
    supabase: {},
    accountId: 'account-1',
    userId: 'user-1',
  })),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole,
  toErrorResponse: (error: unknown) =>
    Response.json({ error: error instanceof Error ? error.message : 'Error' }, { status: 500 }),
}));

import { GET } from './route';

function connectRequest() {
  return new NextRequest('https://crm.example.com/api/stores/zid/connect');
}

describe('GET /api/stores/zid/connect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ZID_CLIENT_ID = 'client-id';
    process.env.ZID_CLIENT_SECRET = 'client-secret';
    process.env.APP_URL = 'https://crm.example.com';
  });

  it('redirects an admin to Zid authorization with a matching HttpOnly state cookie', async () => {
    const response = await GET(connectRequest());
    const location = new URL(response.headers.get('location')!);
    const state = location.searchParams.get('state');
    const cookie = response.headers.get('set-cookie') ?? '';

    expect(response.status).toBe(307);
    expect(location.origin).toBe('https://oauth.zid.sa');
    expect(location.pathname).toBe('/oauth/authorize');
    expect(location.searchParams.get('client_id')).toBe('client-id');
    expect(location.searchParams.get('redirect_uri')).toBe(
      'https://crm.example.com/api/stores/zid/callback',
    );
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(state).toMatch(/^[a-f0-9]{64}$/);
    expect(cookie).toContain(`wacrm_zid_oauth_state=${state}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=lax');
    expect(cookie).toContain('Max-Age=600');
    expect(response.headers.get('location')).not.toContain('client-secret');
    expect(cookie).not.toContain('client-secret');
  });

  it('returns to Settings with a safe error when OAuth is not configured', async () => {
    delete process.env.ZID_CLIENT_ID;

    const response = await GET(connectRequest());
    const location = new URL(response.headers.get('location')!);

    expect(response.status).toBe(307);
    expect(location.pathname).toBe('/settings');
    expect(location.searchParams.get('tab')).toBe('stores');
    expect(location.searchParams.get('zid_error')).toBe('server_not_configured');
  });
});
