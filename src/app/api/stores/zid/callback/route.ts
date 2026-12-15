import { randomBytes, timingSafeEqual } from 'crypto';
import { type NextRequest, NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { encrypt } from '@/lib/whatsapp/encryption';
import { testZidConnection, type ZidCredentials } from '@/lib/stores/zid/client';

const ZID_OAUTH_STATE_COOKIE = 'wacrm_zid_oauth_state';

function publicOrigin(request: NextRequest): string {
  const configured = process.env.APP_URL?.trim().replace(/\/+$/, '');
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      console.error('[zid/callback] APP_URL is invalid; using the request origin.');
    }
  }
  return request.nextUrl.origin;
}

function settingsRedirect(
  request: NextRequest,
  params: { connected?: boolean; error?: string },
) {
  const url = new URL('/settings', publicOrigin(request));
  url.searchParams.set('tab', 'stores');
  if (params.connected) url.searchParams.set('zid', 'connected');
  if (params.error) url.searchParams.set('zid_error', params.error);

  const response = NextResponse.redirect(url);
  response.cookies.set(ZID_OAUTH_STATE_COOKIE, '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/stores/zid',
    maxAge: 0,
  });
  return response;
}

function statesMatch(received: string, expected: string): boolean {
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return receivedBytes.length === expectedBytes.length && timingSafeEqual(receivedBytes, expectedBytes);
}

/**
 * Complete a Zid Authorization Code flow.
 *
 * The one-time state value must match the HttpOnly cookie created by the
 * connect route. Tokens are exchanged at Zid's OAuth server, verified against
 * the authorized store, encrypted, and stored without ever reaching HTML,
 * redirect URLs, browser storage, or application logs.
 */
export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const state = url.searchParams.get('state') ?? '';
  const expectedState = request.cookies.get(ZID_OAUTH_STATE_COOKIE)?.value ?? '';

  if (!state || !expectedState || !statesMatch(state, expectedState)) {
    return settingsRedirect(request, { error: 'invalid_state' });
  }

  if (url.searchParams.get('error')) {
    return settingsRedirect(request, { error: 'authorization_denied' });
  }

  const code = url.searchParams.get('code');
  if (!code) {
    return settingsRedirect(request, { error: 'missing_code' });
  }

  let account: Awaited<ReturnType<typeof requireRole>>;
  try {
    account = await requireRole('admin');
  } catch (error) {
    return toErrorResponse(error);
  }

  const clientId = process.env.ZID_CLIENT_ID?.trim();
  const clientSecret = process.env.ZID_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return settingsRedirect(request, { error: 'server_not_configured' });
  }

  const redirectUri = `${publicOrigin(request)}/api/stores/zid/callback`;

  let tokenData: Record<string, unknown>;
  try {
    const tokenResponse = await fetch('https://oauth.zid.sa/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    });

    tokenData = (await tokenResponse.json().catch(() => ({}))) as Record<string, unknown>;
    if (!tokenResponse.ok) {
      const message = tokenData.message as { code?: unknown } | undefined;
      console.error('[zid/callback] Token exchange failed', {
        status: tokenResponse.status,
        code: typeof message?.code === 'string' ? message.code : undefined,
      });
      return settingsRedirect(request, { error: 'token_exchange_failed' });
    }
  } catch {
    return settingsRedirect(request, { error: 'token_exchange_failed' });
  }

  const authorizationToken = String(tokenData.authorization ?? '').trim();
  const managerToken = String(tokenData.access_token ?? '').trim();
  const refreshToken = String(tokenData.refresh_token ?? '').trim();
  const expiresIn = Number(tokenData.expires_in);

  if (!authorizationToken || !managerToken || !refreshToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return settingsRedirect(request, { error: 'invalid_token_response' });
  }

  const credentials: ZidCredentials = {
    authorization_token: authorizationToken,
    access_token: managerToken,
    refresh_token: refreshToken,
    expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };

  const verification = await testZidConnection(credentials);
  if (!verification.ok) {
    return settingsRedirect(request, { error: 'store_verification_failed' });
  }

  credentials.store_id = verification.storeId;
  credentials.store_url = verification.storeUrl;

  const testedAt = new Date().toISOString();
  const { data, error } = await account.supabase
    .from('store_connections')
    .upsert(
      {
        account_id: account.accountId,
        created_by: account.userId,
        connector_type: 'zid',
        credentials_encrypted: encrypt(JSON.stringify(credentials)),
        store_label: verification.storeName ?? null,
        is_active: true,
        last_tested_at: testedAt,
        last_test_status: 'ok',
        last_test_error: null,
      },
      { onConflict: 'account_id,connector_type' },
    )
    .select('id, webhook_secret')
    .single();

  if (error || !data) {
    console.error('[zid/callback] Could not save the verified connection', error);
    return settingsRedirect(request, { error: 'save_failed' });
  }

  // Preserve an existing webhook token through the upsert. Backfill only new
  // rows so a reconnect never invalidates an already registered target URL.
  if (!data.webhook_secret) {
    const { error: tokenError } = await account.supabase
      .from('store_connections')
      .update({ webhook_secret: randomBytes(16).toString('hex') })
      .eq('id', data.id);
    if (tokenError) {
      console.error('[zid/callback] Could not initialize the webhook token', tokenError);
    }
  }

  return settingsRedirect(request, { connected: true });
}
