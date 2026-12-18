export function json(data, status = 200, headers = {}) {
  const responseHeaders = new Headers(headers);
  if (!responseHeaders.has('content-type')) responseHeaders.set('content-type', 'application/json; charset=utf-8');
  if (!responseHeaders.has('cache-control')) responseHeaders.set('cache-control', 'no-store');
  if (!responseHeaders.has('x-content-type-options')) responseHeaders.set('x-content-type-options', 'nosniff');
  if (!responseHeaders.has('x-frame-options')) responseHeaders.set('x-frame-options', 'DENY');
  if (!responseHeaders.has('referrer-policy')) responseHeaders.set('referrer-policy', 'strict-origin-when-cross-origin');
  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders,
  });
}

export function requireSameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin || origin !== new URL(request.url).origin) {
    return json({ error: 'This request must come from this site.' }, 403);
  }
  return null;
}

export async function readJson(request, maxBytes = 16_384) {
  const contentLength = Number(request.headers.get('content-length') ?? 0);
  if (contentLength > maxBytes) throw new RangeError('Request body is too large.');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new RangeError('Request body is too large.');
  try {
    return JSON.parse(text);
  } catch {
    throw new TypeError('Request body must be valid JSON.');
  }
}
