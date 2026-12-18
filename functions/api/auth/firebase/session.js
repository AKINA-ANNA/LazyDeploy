import { authConfigError, makeSessionCookie } from '../../../_lib/auth.js';
import { FirebaseServiceError, FirebaseTokenError, lookupFirebaseIdentity } from '../../../_lib/firebaseAuth.js';
import { json, readJson, requireSameOrigin } from '../../../_lib/http.js';
import { consumeAuthLimit } from '../../../_lib/rateLimit.js';
import { AccountLinkError, resolveFirebaseAccount } from '../../../_lib/userAccounts.js';

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  let body;
  try {
    body = await readJson(request, 12_288);
  } catch (error) {
    return json({ error: error.message }, error instanceof RangeError ? 413 : 400);
  }

  try {
    if (!(await consumeAuthLimit(env.DB, request, 'firebase-session', 'session', 30, 15 * 60 * 1000))) {
      return json({ error: 'Too many sign-in attempts. Wait a little, then try again.' }, 429);
    }

    const profile = await lookupFirebaseIdentity(body?.idToken, env.FIREBASE_API_KEY);
    if (!profile.emailVerified) {
      return json({ error: 'Confirm your email before signing in.' }, 403);
    }
    const user = await resolveFirebaseAccount(env.DB, profile);
    const cookie = await makeSessionCookie(
      {
        id: user.id,
        email: user.email,
        name: profile.name || user.email.split('@')[0],
        picture: profile.picture,
        sessionVersion: user.session_version ?? 0,
      },
      env,
    );
    return json(
      { user: { email: user.email, name: profile.name || user.email.split('@')[0] } },
      200,
      { 'set-cookie': cookie },
    );
  } catch (error) {
    if (error instanceof FirebaseTokenError) return json({ error: error.message }, 401);
    if (error instanceof FirebaseServiceError) return json({ error: error.message }, 503);
    if (error instanceof AccountLinkError) return json({ error: error.message }, 409);
    return authConfigError(error);
  }
}
