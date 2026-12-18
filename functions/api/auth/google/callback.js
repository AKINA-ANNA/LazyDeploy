import {
  authConfigError,
  clearOAuthStateCookie,
  makeSessionCookie,
  oauthStateFromCookie,
  redirectUriFor,
} from '../../../_lib/auth.js';
import { json } from '../../../_lib/http.js';
import { AccountLinkError, resolveGoogleAccount } from '../../../_lib/userAccounts.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const headers = new Headers({ 'cache-control': 'no-store' });
  headers.append('set-cookie', clearOAuthStateCookie());

  const state = url.searchParams.get('state');
  if (!state || state !== oauthStateFromCookie(request)) {
    return json({ error: 'Google sign-in could not be verified. Please try again.' }, 400, headers);
  }
  if (url.searchParams.has('error')) {
    return json({ error: 'Google sign-in was cancelled.' }, 400, headers);
  }
  const code = url.searchParams.get('code');
  if (!code || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return json({ error: 'Google sign-in is not configured or did not return a code.' }, 400, headers);
  }

  let redirectUri;
  try {
    redirectUri = redirectUriFor(request, env);
  } catch (error) {
    return authConfigError(error);
  }

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!tokenResponse.ok) {
    return json({ error: 'Google could not complete sign-in. Please try again.' }, 502, headers);
  }
  const tokenPayload = await tokenResponse.json();
  if (typeof tokenPayload.access_token !== 'string') {
    return json({ error: 'Google did not return a sign-in token.' }, 502, headers);
  }

  const userResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { authorization: `Bearer ${tokenPayload.access_token}` },
  });
  if (!userResponse.ok) {
    return json({ error: 'Google account details could not be loaded.' }, 502, headers);
  }
  const profile = await userResponse.json();
  if (
    typeof profile.sub !== 'string' ||
    typeof profile.email !== 'string' ||
    profile.email_verified !== true
  ) {
    return json({ error: 'Google returned an incomplete account profile.' }, 502, headers);
  }

  try {
    const user = await resolveGoogleAccount(env.DB, profile);
    headers.append(
      'set-cookie',
      await makeSessionCookie(
        {
          id: user.id,
          email: user.email,
          name: typeof profile.name === 'string' ? profile.name.slice(0, 100) : '',
          picture: typeof profile.picture === 'string' ? profile.picture.slice(0, 500) : '',
          sessionVersion: user.session_version ?? 0,
        },
        env,
      ),
    );
  } catch (error) {
    if (error instanceof AccountLinkError) {
      return json({ error: error.message }, 409, headers);
    }
    return authConfigError(error);
  }
  headers.set('location', '/');
  return new Response(null, { status: 302, headers });
}
