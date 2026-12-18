function parsePayload(response, payload) {
  if (!response.ok) {
    const error = new Error(payload?.error ?? `Local companion request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

export function normalizeCompanionUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error('Enter the local companion address shown in its terminal.');
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase()) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('The companion must use an http://localhost or http://127.0.0.1 address.');
  }
  return url.origin;
}

async function request(base, path, { token, body, method = 'GET', signal } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;

  const response = await fetch(`${base}${path}`, {
    method,
    mode: 'cors',
    credentials: 'omit',
    cache: 'no-store',
    headers,
    signal,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return parsePayload(response, payload);
}

export function getCompanionStatus(base) {
  return request(normalizeCompanionUrl(base), '/api/deployer/status');
}

export function pairCompanion(base, code) {
  return request(normalizeCompanionUrl(base), '/api/deployer/pair', {
    method: 'POST',
    body: { code },
  });
}

export function companionRequest(base, token, path, body) {
  return request(normalizeCompanionUrl(base), path, {
    token,
    method: body === undefined ? 'GET' : 'POST',
    body,
  });
}

async function readSseStream(response, onEvent) {
  if (!response.ok || !response.body) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    parsePayload(response, payload);
    throw new Error('The local companion did not provide a live stream.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  while (!finished) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    const records = buffer.split(/\r?\n\r?\n/);
    buffer = records.pop() ?? '';

    for (const record of records) {
      if (!record.trim() || record.trim().startsWith(':')) continue;
      const event = record.match(/^event:\s*(.+)$/m)?.[1]?.trim() ?? 'message';
      const dataLines = record
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      const parsed = JSON.parse(dataLines.join('\n'));
      onEvent(event, parsed);
      if (event === 'complete' || event === 'failure' || event === 'success' || event === 'paywall') {
        if (event === 'complete' || event === 'failure') finished = true;
      }
    }
    if (done) finished = true;
  }
}

export async function streamCompanionJob(base, token, jobId, onEvent) {
  const origin = normalizeCompanionUrl(base);
  const response = await fetch(`${origin}/api/deployer/jobs/${encodeURIComponent(jobId)}/events`, {
    mode: 'cors',
    credentials: 'omit',
    cache: 'no-store',
    headers: {
      accept: 'text/event-stream',
      authorization: `Bearer ${token}`,
    },
  });
  await readSseStream(response, onEvent);
}

function requestedCompanionPort() {
  try {
    const raw = new URLSearchParams(window.location.search).get('companion');
    const port = Number(raw);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 4322;
  } catch {
    return 4322;
  }
}

/**
 * Pings the local companion health endpoint. Checks the same-origin server when
 * running locally, plus http://127.0.0.1:<port> (4322 by default). The hosted
 * wizard can pass ?companion=<port> when the CLI uses a custom --port.
 */
export async function detectCompanionBase() {
  const candidates = [];
  if (
    typeof window !== 'undefined' &&
    window.location.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname.toLowerCase())
  ) {
    candidates.push(window.location.origin);
  }
  const preferred = `http://127.0.0.1:${requestedCompanionPort()}`;
  if (!candidates.includes(preferred)) candidates.push(preferred);

  for (const base of candidates) {
    try {
      const health = await request(base, '/api/health', { signal: AbortSignal.timeout(2200) });
      if (health?.ok && health?.mode === 'local-companion') {
        return { online: true, base, health };
      }
    } catch {
      // Try next candidate.
    }
  }
  return { online: false, base: preferred, health: null };
}

export function fetchAuthStatus(base, provider) {
  return request(
    normalizeCompanionUrl(base),
    `/api/auth/status?provider=${encodeURIComponent(provider)}`,
  );
}

export function resolveLocalFolder(base, name) {
  return request(
    normalizeCompanionUrl(base),
    `/api/resolve?name=${encodeURIComponent(name)}`,
  );
}

export function pickLocalFolder(base) {
  return request(normalizeCompanionUrl(base), '/api/pick-folder');
}

export function inspectLocalFolderStream(base, folderPath, onProgress = () => {}) {
  const origin = normalizeCompanionUrl(base);
  const url = `${origin}/api/inspect/stream?path=${encodeURIComponent(folderPath)}`;
  return new Promise((resolve, reject) => {
    const es = new EventSource(url);
    let settled = false;

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      es.close();
      fn(arg);
    };

    es.addEventListener('progress', (event) => {
      try {
        onProgress(JSON.parse(event.data));
      } catch {
        // Ignore malformed progress event.
      }
    });

    es.addEventListener('result', (event) => {
      try {
        const parsed = JSON.parse(event.data);
        finish(resolve, parsed.data);
      } catch (error) {
        finish(reject, error);
      }
    });

    es.addEventListener('failure', (event) => {
      let message = 'Local folder inspection failed.';
      try {
        message = JSON.parse(event.data)?.message ?? message;
      } catch {
        // Use fallback message.
      }
      finish(reject, new Error(message));
    });

    es.onerror = () => {
      if (!settled) {
        finish(reject, new Error('Inspection stream disconnected.'));
      }
    };
  });
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function shouldSkipStageFile(relPath) {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  const dirs = parts.slice(0, -1).map((p) => p.toLowerCase());
  if (dirs.some((d) => ['node_modules', '.git', '.venv', 'venv', 'dist'].includes(d))) {
    return true;
  }
  const base = parts.at(-1).toLowerCase();
  if (base === '.env' || (base.startsWith('.env.') && !['.env.example', '.env.sample'].includes(base))) {
    return true;
  }
  return false;
}

export async function stageBrowserFiles(base, projectName, fileList) {
  const files = Array.from(fileList ?? []);
  const stagedFiles = [];
  let totalBytes = 0;
  const MAX_STAGE_BYTES = 40 * 1024 * 1024;

  for (const file of files) {
    const rawRel = String(file.webkitRelativePath || file.name || '');
    const parts = rawRel.split('/').filter(Boolean);
    if (parts.length < 2) continue;
    const relPath = parts.slice(1).join('/');
    if (shouldSkipStageFile(relPath)) continue;
    if (totalBytes + file.size > MAX_STAGE_BYTES) continue;

    const buffer = await file.arrayBuffer();
    totalBytes += buffer.byteLength;
    stagedFiles.push({
      path: relPath,
      contentBase64: bytesToBase64(new Uint8Array(buffer)),
    });
  }

  return request(normalizeCompanionUrl(base), '/api/stage', {
    method: 'POST',
    body: { projectName, files: stagedFiles },
  });
}

export async function streamAuthLogin(base, provider, onEvent, options = {}) {
  const origin = normalizeCompanionUrl(base);
  const rawCode = typeof options === 'string' ? options : options?.code;
  const loginCode = typeof rawCode === 'string' ? rawCode.trim() : '';
  const hasCode = Boolean(loginCode);
  const loginUrl = `${origin}/api/auth/login?provider=${encodeURIComponent(provider)}`;
  const response = await fetch(loginUrl, {
    method: hasCode ? 'POST' : 'GET',
    mode: 'cors',
    credentials: 'omit',
    cache: 'no-store',
    headers: hasCode
      ? { accept: 'text/event-stream', 'content-type': 'application/json' }
      : { accept: 'text/event-stream' },
    body: hasCode ? JSON.stringify({ provider, code: loginCode }) : undefined,
  });

  let needsCode = false;
  let authenticated = false;
  let authError = null;
  await readSseStream(response, (eventType, data) => {
    const kind = data?.type ?? eventType;
    if (kind === 'login_prompt' && data?.needsCode) needsCode = true;
    if (kind === 'authenticated') authenticated = true;
    if (kind === 'error') authError = new Error(data?.message || 'Authentication failed.');
    onEvent?.(kind, data);
  });
  if (authError) throw authError;
  if (!authenticated && !needsCode) {
    throw new Error('Login stream ended before authentication completed.');
  }
  return { authenticated, needsCode: needsCode && !authenticated };
}

export async function streamDeploy(base, endpoint, payload, onEvent) {
  const origin = normalizeCompanionUrl(base);
  const response = await fetch(`${origin}${endpoint}`, {
    method: 'POST',
    mode: 'cors',
    credentials: 'omit',
    cache: 'no-store',
    headers: {
      accept: 'text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  await readSseStream(response, onEvent);
}
