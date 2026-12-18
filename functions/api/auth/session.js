import { authConfigError, readSession } from '../../_lib/auth.js';
import { json } from '../../_lib/http.js';

export async function onRequestGet({ request, env }) {
  try {
    const user = await readSession(request, env, env.DB);
    if (!user) return json({ user: null });
    return json({ user: { email: user.email, name: user.name, picture: user.picture } });
  } catch (error) {
    return authConfigError(error);
  }
}
