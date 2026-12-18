import { readSession } from '../../_lib/auth.js';
import { json, requireSameOrigin } from '../../_lib/http.js';

export async function onRequestDelete({ request, env, params }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  let user;
  try {
    user = await readSession(request, env, env.DB);
  } catch (error) {
    return json({ error: error.message }, 500);
  }
  if (!user) return json({ error: 'Sign in to delete a saved scan.' }, 401);

  const id = String(params.id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: 'Saved scan not found.' }, 404);
  const result = await env.DB.prepare('DELETE FROM saved_reports WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .run();
  if (!result.meta.changes) return json({ error: 'Saved scan not found.' }, 404);
  return json({ ok: true });
}
