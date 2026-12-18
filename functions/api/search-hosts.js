import { searchWeb } from '../../src/inspector/hostFinder.js';
import { json, readJson, requireSameOrigin } from '../_lib/http.js';

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  let body;
  try {
    body = await readJson(request, 4096);
  } catch (error) {
    return json({ error: error.message }, error instanceof RangeError ? 413 : 400);
  }
  const queries = body?.queries;
  if (
    !Array.isArray(queries) ||
    queries.length < 1 ||
    queries.length > 2 ||
    queries.some((query) => typeof query !== 'string' || query.trim().length === 0 || query.length > 240)
  ) {
    return json({ error: 'Send one or two short host-search phrases.' }, 400);
  }

  const web = await searchWeb(queries.map((query) => query.trim()), env.TAVILY_API_KEY ?? '');
  return json({
    queries: queries.map((query) => query.trim()),
    web,
    webSearched: web.mode === 'tavily',
    notice: web.notice,
  });
}
