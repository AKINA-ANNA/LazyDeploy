import { json } from '../_lib/http.js';

export function onRequestGet() {
  return json({ ok: true, name: 'lazydeploy-ai', version: '0.1.0', provider: 'cloudflare' });
}
