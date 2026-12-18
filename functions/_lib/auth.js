import { json } from './http.js';
import { decodeBase64Url, encodeBase64Url } from './encoding.js';

const SESSION_COOKIE = 'lazydeploy_session';
const OAUTH_STATE_COOKIE = 'lazydeploy_oauth_state';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

function readCookie(request, name) {
  const cookies = request.headers.get('cookie') ?? '';
  for (const item of cookies.split(';')) {
    const [key, ...parts] = item.trim().split('=');
    if (key === name) return parts.join('=');
  }
  return '';
}

async function hmacKey(env) {
  const secret = env.SESSION_SECRET;
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('SESSION_SECRET must be configured with at least 32 characters.');
  }
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function makeSessionCookie(user, env) {
  const payload = {
    sub: user.id,
    email: user.email,
    name: user.name,
    picture: user.picture,
    ver: user.sessionVersion ?? 0,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  };
  const encoded = encodeBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(encoded));
  const token = `${encoded}.${encodeBase64Url(new Uint8Array(signature))}`;
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; Secure; HttpOnly; SameSite=Lax`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

export function makeOAuthStateCookie(state) {
  return `${OAUTH_STATE_COOKIE}=${state}; Path=/api/auth/google/callback; Max-Age=600; Secure; HttpOnly; SameSite=Lax`;
}

export function clearOAuthStateCookie() {
  return `${OAUTH_STATE_COOKIE}=; Path=/api/auth/google/callback; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

export async function readSession(request, env, db) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const [encoded, signature, extra] = token.split('.');
  if (!encoded || !signature || extra) return null;

  const key = await hmacKey(env);
  let valid;
  try {
    valid = await crypto.subtle.verify(
      'HMAC',
      key,
      decodeBase64Url(signature),
      new TextEncoder().encode(encoded),
    );
  } catch {
    return null;
  }

  if (!valid) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(encoded)));
  } catch {
    return null;
  }
  if (!payload || !Number.isInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') return null;
  const sessionVersion = Number.isInteger(payload.ver) ? payload.ver : 0;
  if (db) {
    const user = await db.prepare('SELECT session_version FROM users WHERE id = ?').bind(payload.sub).first();
    if (!user || user.session_version !== sessionVersion) return null;
  }
  return {
    id: payload.sub,
    email: payload.email,
    name: payload.name ?? '',
    picture: payload.picture ?? '',
    sessionVersion,
  };
}

export function oauthStateFromCookie(request) {
  return readCookie(request, OAUTH_STATE_COOKIE);
}

export function redirectUriFor(request, env) {
  if (typeof env.GOOGLE_REDIRECT_URI !== 'string') {
    throw new Error('GOOGLE_REDIRECT_URI must be configured.');
  }
  const configured = new URL(env.GOOGLE_REDIRECT_URI);
  if (
    configured.protocol !== 'https:' ||
    configured.origin !== new URL(request.url).origin ||
    configured.pathname !== '/api/auth/google/callback' ||
    configured.search ||
    configured.hash ||
    configured.username ||
    configured.password
  ) {
    throw new Error('GOOGLE_REDIRECT_URI must be this HTTPS site with the exact /api/auth/google/callback path.');
  }
  return configured.toString();
}

export function authConfigError(error) {
  return json({ error: error.message }, 500);
}
