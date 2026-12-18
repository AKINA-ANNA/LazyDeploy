import { json } from '../../../_lib/http.js';

export function onRequestGet({ env }) {
  const config = {
    apiKey: env.FIREBASE_API_KEY,
    authDomain: env.FIREBASE_AUTH_DOMAIN,
    projectId: env.FIREBASE_PROJECT_ID,
    appId: env.FIREBASE_APP_ID,
  };
  if (Object.values(config).some((value) => typeof value !== 'string' || !value)) {
    return json({ error: 'Firebase Authentication is not configured.' }, 503, {
      'cache-control': 'no-store',
    });
  }
  return json({ config }, 200, { 'cache-control': 'no-store' });
}
