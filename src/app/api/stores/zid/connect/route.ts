import { randomBytes } from 'crypto';
import { type NextRequest, NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';

const STATE_COOKIE = 'wacrm_zid_oauth_state';
const STATE_TTL_SECONDS = 10 * 60;

function publicOrigin(request: NextRequest): string {
  const configured = process.env.APP_URL?.trim().replace(/\/+$/, '');
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      console.error('[zid/connect] APP_URL is invalid; using the request origin.');
    }
  }
  return request.nextUrl.origin;
}

/** Start a Zid Authorization Code flow for the authenticated workspace admin. */
export async function GET(request: NextRequest) {
  try {
    await requireRole('admin');
  } catch (error) {
    return toErrorResponse(error);
  }

  const origin = publicOrigin(request);
  const clientId = process.env.ZID_CLIENT_ID?.trim();
  const clientSecret = process.env.ZID_CLIENT_SECRET?.trim();

  if (!clientId || !clientSecret) {
    const settings = new URL('/settings', origin);
    settings.searchParams.set('tab', 'stores');
    settings.searchParams.set('zid_error', 'server_not_configured');
    return NextResponse.redirect(settings);
  }

  const state = randomBytes(32).toString('hex');
  const authorizationUrl = new URL('https://oauth.zid.sa/oauth/authorize');
  authorizationUrl.searchParams.set('client_id', clientId);
  authorizationUrl.searchParams.set(
    'redirect_uri',
    `${origin}/api/stores/zid/callback`,
  );
  authorizationUrl.searchParams.set('response_type', 'code');
  authorizationUrl.searchParams.set('state', state);

  const response = NextResponse.redirect(authorizationUrl);
  response.cookies.set(STATE_COOKIE, state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/stores/zid',
    maxAge: STATE_TTL_SECONDS,
  });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
