const LOOKUP_ENDPOINT = 'https://identitytoolkit.googleapis.com/v1/accounts:lookup';

export class FirebaseTokenError extends Error {}
export class FirebaseServiceError extends Error {}

export async function lookupFirebaseIdentity(idToken, apiKey) {
  if (typeof idToken !== 'string' || idToken.length < 100 || idToken.length > 8192) {
    throw new FirebaseTokenError('Sign in again to continue.');
  }
  if (typeof apiKey !== 'string' || !apiKey) {
    throw new FirebaseServiceError('Firebase Authentication is not configured.');
  }

  let response;
  try {
    response = await fetch(`${LOOKUP_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
  } catch {
    throw new FirebaseServiceError('Could not reach Firebase Authentication. Try again.');
  }

  if (!response.ok) {
    if (response.status < 500) throw new FirebaseTokenError('Sign in again to continue.');
    throw new FirebaseServiceError('Firebase Authentication is temporarily unavailable.');
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new FirebaseServiceError('Firebase returned an invalid response.');
  }

  const identity = payload?.users?.[0];
  if (
    typeof identity?.localId !== 'string' ||
    typeof identity.email !== 'string' ||
    typeof identity.emailVerified !== 'boolean'
  ) {
    throw new FirebaseTokenError('Sign in again to continue.');
  }

  return {
    uid: identity.localId,
    email: identity.email,
    emailVerified: identity.emailVerified,
    name: typeof identity.displayName === 'string' ? identity.displayName.slice(0, 100) : '',
    picture: typeof identity.photoUrl === 'string' ? identity.photoUrl.slice(0, 500) : '',
  };
}
