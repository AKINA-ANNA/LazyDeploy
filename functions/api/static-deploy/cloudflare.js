import { json, readJson, requireSameOrigin } from '../../_lib/http.js';
import {
  CloudflareDeployError,
  handleCloudflarePagesAction,
} from '../../_lib/cloudflarePagesDeploy.js';

const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024;

function bearerToken(request) {
  const value = request.headers.get('authorization') ?? '';
  return /^Bearer [A-Za-z0-9._~+/-]+=*$/.test(value) ? value.slice(7) : '';
}

export async function onRequestPost({ request }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const action = new URL(request.url).searchParams.get('action');
  try {
    if (action === 'upload') {
      const length = Number(request.headers.get('content-length') ?? 0);
      if (length > MAX_ASSET_BYTES) return json({ error: 'A static file exceeds Cloudflare Pages’ 25 MiB file limit.' }, 413);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > MAX_ASSET_BYTES) return json({ error: 'A static file exceeds Cloudflare Pages’ 25 MiB file limit.' }, 413);
      const result = await handleCloudflarePagesAction(
        {
          action,
          hash: request.headers.get('x-pages-hash'),
          contentType: request.headers.get('content-type') || 'application/octet-stream',
        },
        { bytes, uploadToken: bearerToken(request) },
      );
      return json(result);
    }

    const body = await readJson(request, MAX_JSON_BYTES);
    if (body?.action !== action) return json({ error: 'The Cloudflare deployment action is invalid.' }, 400);
    return json(await handleCloudflarePagesAction(body));
  } catch (error) {
    const status = error instanceof CloudflareDeployError
      ? error.status
      : error instanceof RangeError
        ? 413
        : error instanceof TypeError
          ? 400
          : 502;
    return json({ error: error.message || 'Cloudflare deployment failed.' }, status);
  }
}
