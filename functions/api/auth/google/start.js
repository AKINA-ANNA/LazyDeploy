import { authConfigError, makeOAuthStateCookie, redirectUriFor } from '../../../_lib/auth.js';
import { json } from '../../../_lib/http.js';

function randomState() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function onRequestGet({ request, env }) {
  if (!env.GOOGLE_CLIENT_ID) return json({ error: 'Google sign-in is not configured.' }, 503);
  let redirectUri;
  try {
    redirectUri = redirectUriFor(request, env);
  } catch (error) {
    return authConfigError(error);
  }

  const state = randomState();
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  }).toString();
  return new Response(null, {
    status: 302,
    headers: {
      location: url.toString(),
      'cache-control': 'no-store',
      'set-cookie': makeOAuthStateCookie(state),
    },
  });
}
