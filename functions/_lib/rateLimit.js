import { sha256, encodeBase64Url } from './encoding.js';

export async function consumeAuthLimit(db, request, scope, identity, maxAttempts, windowMs) {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const keyBytes = await sha256(new TextEncoder().encode(`${scope}\u0000${ip}\u0000${identity}`));
  const key = encodeBase64Url(keyBytes);
  const now = Date.now();
  const row = await db.prepare('SELECT attempts, window_started_at FROM auth_rate_limits WHERE key_hash = ?')
    .bind(key)
    .first();
  const active = row && now - row.window_started_at < windowMs;
  if (active && row.attempts >= maxAttempts) return false;

  await db.prepare(
    `INSERT INTO auth_rate_limits (key_hash, attempts, window_started_at)
     VALUES (?, 1, ?)
     ON CONFLICT(key_hash) DO UPDATE SET
       attempts = CASE WHEN ? THEN attempts + 1 ELSE 1 END,
       window_started_at = CASE WHEN ? THEN window_started_at ELSE excluded.window_started_at END`,
  )
    .bind(key, now, Boolean(active), Boolean(active))
    .run();
  return true;
}
