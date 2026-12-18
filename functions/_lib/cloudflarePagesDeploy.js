const API_BASE = 'https://api.cloudflare.com/client/v4';
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ASSET_HASH_PATTERN = /^[a-f0-9]{32}$/;
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_MANIFEST_ENTRIES = 20_000;

export class CloudflareDeployError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'CloudflareDeployError';
    this.status = status;
  }
}

function requireValue(condition, message) {
  if (!condition) throw new CloudflareDeployError(message);
}

function validateCredentials(token, accountId, projectName) {
  requireValue(typeof token === 'string' && token.length >= 10 && token.length <= 4096, 'Enter a valid Cloudflare API token.');
  requireValue(typeof accountId === 'string' && ACCOUNT_ID_PATTERN.test(accountId), 'Enter a valid 32-character Cloudflare account ID.');
  requireValue(typeof projectName === 'string' && PROJECT_NAME_PATTERN.test(projectName), 'Use a project name with lowercase letters, numbers, and hyphens.');
}

function validateUploadToken(token) {
  requireValue(typeof token === 'string' && token.length >= 20 && token.length <= 8192, 'The Cloudflare upload session expired. Start the deployment again.');
}

function validateManifest(manifest) {
  requireValue(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'The deployment file manifest is invalid.');
  const entries = Object.entries(manifest);
  requireValue(entries.length > 0 && entries.length <= MAX_MANIFEST_ENTRIES, 'The static deployment has an unsupported number of files.');
  requireValue(Object.hasOwn(manifest, '/index.html'), 'The selected static site must have an index.html file at its root.');
  for (const [filePath, hash] of entries) {
    requireValue(
      typeof filePath === 'string' &&
        filePath.startsWith('/') &&
        !filePath.includes('\\') &&
        !filePath.split('/').some((part) => part === '.' || part === '..') &&
        typeof hash === 'string' &&
        ASSET_HASH_PATTERN.test(hash),
      'A deployment file path or content hash is invalid.',
    );
  }
  return manifest;
}

async function cloudflareRequest(fetchImpl, url, token, options = {}) {
  let response;
  try {
    response = await fetchImpl(`${API_BASE}${url}`, {
      ...options,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body instanceof FormData ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
    });
  } catch {
    throw new CloudflareDeployError('Could not reach the Cloudflare API. Check your connection and try again.', 502);
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || payload?.success === false) {
    const message = payload?.errors?.map((item) => item?.message).filter(Boolean).join(' ') ||
      `Cloudflare API request failed (${response.status}).`;
    throw new CloudflareDeployError(
      message.split(token).join('[redacted]').slice(0, 400),
      response.ok ? 400 : response.status,
    );
  }
  return payload?.result;
}

function encodeBase64(bytes) {
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
  }
  return btoa(parts.join(''));
}

async function getOrCreateProject(fetchImpl, token, accountId, projectName) {
  const projectPath = `/accounts/${accountId}/pages/projects/${encodeURIComponent(projectName)}`;
  let project;
  try {
    project = await cloudflareRequest(fetchImpl, projectPath, token);
  } catch (error) {
    if (!(error instanceof CloudflareDeployError) || error.status !== 404) throw error;
    try {
      project = await cloudflareRequest(fetchImpl, `/accounts/${accountId}/pages/projects`, token, {
        method: 'POST',
        body: JSON.stringify({ name: projectName, production_branch: 'main' }),
      });
    } catch (createError) {
      try {
        project = await cloudflareRequest(fetchImpl, projectPath, token);
      } catch {
        throw createError;
      }
    }
  }
  const sourceType = String(project?.source?.type ?? '').toLowerCase();
  if (sourceType && !sourceType.includes('direct') && sourceType !== 'upload') {
    throw new CloudflareDeployError(
      'That Cloudflare Pages project is connected to Git. Choose a Direct Upload project or create a new project name.',
      409,
    );
  }
  return project;
}

export async function handleCloudflarePagesAction(body, {
  bytes,
  uploadToken,
  fetchImpl = fetch,
} = {}) {
  const action = body?.action;

  if (action === 'prepare') {
    const { apiToken, accountId, projectName } = body;
    validateCredentials(apiToken, accountId, projectName);
    await getOrCreateProject(fetchImpl, apiToken, accountId, projectName);
    const result = await cloudflareRequest(
      fetchImpl,
      `/accounts/${accountId}/pages/projects/${encodeURIComponent(projectName)}/upload-token`,
      apiToken,
    );
    if (typeof result?.jwt !== 'string') {
      throw new CloudflareDeployError('Cloudflare did not return an upload session. Check the token permissions.', 502);
    }
    return { uploadToken: result.jwt };
  }

  if (action === 'check-missing') {
    validateUploadToken(body?.uploadToken);
    const { hashes } = body;
    requireValue(
      Array.isArray(hashes) &&
        hashes.length <= MAX_MANIFEST_ENTRIES &&
        hashes.every((hash) => typeof hash === 'string' && ASSET_HASH_PATTERN.test(hash)),
      'The Cloudflare asset list is invalid.',
    );
    const result = await cloudflareRequest(fetchImpl, '/pages/assets/check-missing', body.uploadToken, {
      method: 'POST',
      body: JSON.stringify({ hashes }),
    });
    return { missing: Array.isArray(result) ? result : [] };
  }

  if (action === 'upload') {
    validateUploadToken(uploadToken);
    const { hash, contentType } = body;
    requireValue(typeof hash === 'string' && ASSET_HASH_PATTERN.test(hash), 'The Cloudflare asset hash is invalid.');
    requireValue(
      typeof contentType === 'string' &&
        contentType.length <= 200 &&
        !/[\r\n]/.test(contentType),
      'The file type is invalid.',
    );
    requireValue(bytes instanceof Uint8Array && bytes.length <= MAX_ASSET_BYTES, 'A static file exceeds Cloudflare Pages’ 25 MiB file limit.');
    await cloudflareRequest(fetchImpl, '/pages/assets/upload', uploadToken, {
      method: 'POST',
      body: JSON.stringify([{
        base64: true,
        key: hash,
        metadata: { contentType },
        value: encodeBase64(bytes),
      }]),
    });
    return { uploaded: true };
  }

  if (action === 'deploy') {
    const { apiToken, accountId, projectName } = body;
    validateCredentials(apiToken, accountId, projectName);
    const manifest = validateManifest(body.manifest);
    const form = new FormData();
    form.append('manifest', JSON.stringify(manifest));
    form.append('branch', 'main');
    form.append('commit_dirty', 'true');
    form.append('commit_message', 'Static upload via LazyDeploy');
    const result = await cloudflareRequest(
      fetchImpl,
      `/accounts/${accountId}/pages/projects/${encodeURIComponent(projectName)}/deployments`,
      apiToken,
      { method: 'POST', body: form },
    );
    const url = result?.url ??
      result?.aliases?.[0] ??
      (result?.project_name ? `https://${result.project_name}.pages.dev` : null);
    return { deploymentId: result?.id ?? null, url: typeof url === 'string' ? url : null };
  }

  throw new CloudflareDeployError('Unsupported Cloudflare static deployment operation.');
}
