import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { decrypt } from '@/lib/whatsapp/encryption';

const {
  requireRole,
  single,
  upsert,
} = vi.hoisted(() => {
  const single = vi.fn();
  const upsert = vi.fn((payload: Record<string, unknown>) => {
    void payload;
    return {
      select: vi.fn(() => ({ single })),
    };
  });

  return {
    single,
    upsert,
    requireRole: vi.fn(async () => ({
      supabase: { from: vi.fn(() => ({ upsert })) },
      accountId: 'account-1',
      userId: 'user-1',
    })),
  };
});

vi.mock('@/lib/auth/account', () => ({
  requireRole,
  toErrorResponse: (error: unknown) =>
    Response.json({ error: error instanceof Error ? error.message : 'Error' }, { status: 500 }),
}));

import { GET } from './route';

function callbackRequest(state = 'expected-state') {
  return new NextRequest(
    `https://crm.example.com/api/stores/zid/callback?code=one-time-code&state=${state}`,
    {
      headers: {
        cookie: 'wacrm_zid_oauth_state=expected-state',
      },
    },
  );
}

function mockSuccessfulZidExchange(fetchMock: ReturnType<typeof vi.fn>) {
  fetchMock
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        token_type: 'Bearer',
        expires_in: 94_608_000,
        authorization: 'jwt-authorization-token',
        access_token: 'store-manager-token',
        refresh_token: 'refresh-token',
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        store: {
          id: 10_042,
          title: 'Pilot Store',
          url: 'https://pilot.zid.store/',
        },
      }),
    });
}

describe('GET /api/stores/zid/callback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ZID_CLIENT_ID = 'client-id';
    process.env.ZID_CLIENT_SECRET = 'client-secret';
    process.env.APP_URL = 'https://crm.example.com';
    single.mockResolvedValue({
      data: {
        id: 'connection-1',
        connector_type: 'zid',
        store_label: 'Pilot Store',
        is_active: true,
        webhook_secret: 'existing-webhook-secret',
      },
      error: null,
    });
  });

  it('rejects a callback whose state does not match the OAuth session', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(callbackRequest('forged-state'));
    const location = new URL(response.headers.get('location')!);

    expect(response.status).toBe(307);
    expect(location.pathname).toBe('/settings');
    expect(location.searchParams.get('zid_error')).toBe('invalid_state');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('exchanges the code at the Zid OAuth server and stores the complete token set', async () => {
    const fetchMock = vi.fn();
    mockSuccessfulZidExchange(fetchMock);
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(callbackRequest());
    const location = new URL(response.headers.get('location')!);

    expect(response.status).toBe(307);
    expect(location.pathname).toBe('/settings');
    expect(location.searchParams.get('tab')).toBe('stores');
    expect(location.searchParams.get('zid')).toBe('connected');

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://oauth.zid.sa/oauth/token',
      expect.objectContaining({ method: 'POST' }),
    );
    const tokenRequest = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(tokenRequest.body))).toEqual({
      client_id: 'client-id',
      client_secret: 'client-secret',
      code: 'one-time-code',
      grant_type: 'authorization_code',
      redirect_uri: 'https://crm.example.com/api/stores/zid/callback',
    });

    const stored = upsert.mock.calls[0][0] as Record<string, unknown>;
    expect(stored).toMatchObject({
      account_id: 'account-1',
      created_by: 'user-1',
      connector_type: 'zid',
      store_label: 'Pilot Store',
      is_active: true,
      last_test_status: 'ok',
      last_test_error: null,
    });

    const credentials = JSON.parse(decrypt(String(stored.credentials_encrypted)));
    expect(credentials).toMatchObject({
      store_id: '10042',
      store_url: 'https://pilot.zid.store/',
      authorization_token: 'jwt-authorization-token',
      access_token: 'store-manager-token',
      refresh_token: 'refresh-token',
    });
    expect(Number.isNaN(Date.parse(credentials.expires_at))).toBe(false);
  });

  it('never exposes OAuth tokens in the browser response', async () => {
    const fetchMock = vi.fn();
    mockSuccessfulZidExchange(fetchMock);
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(callbackRequest());
    const body = await response.text();

    expect(body).not.toContain('jwt-authorization-token');
    expect(body).not.toContain('store-manager-token');
    expect(body).not.toContain('refresh-token');
    expect(response.headers.get('location')).not.toContain('token');
  });
});
