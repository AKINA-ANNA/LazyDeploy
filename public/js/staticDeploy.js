const BACKEND_MANIFESTS = new Set([
  'requirements.txt',
  'pyproject.toml',
  'pipfile',
  'pipfile.lock',
  'setup.py',
  'go.mod',
  'dockerfile',
  'docker-compose.yml',
  'compose.yml',
  'compose.yaml',
  'cargo.toml',
  'gemfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
]);
const BACKEND_SOURCES = new Set([
  '.py',
  '.go',
  '.rs',
  '.rb',
  '.java',
  '.php',
  '.cs',
  '.swift',
  '.kt',
]);
const BACKEND_ENTRY_FILES = new Set([
  'server.py',
  'main.py',
  'app.py',
  'manage.py',
  'main.go',
  'server.go',
  'server.js',
  'index.php',
]);
const IGNORED_DEPLOY_FILES = new Set([
  '.gitignore',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '.npmrc',
  '.pypirc',
  'id_rsa',
  'id_ed25519',
  'netlify.toml',
  'vercel.json',
  'wrangler.toml',
  'firebase.json',
]);
const IGNORED_DEPLOY_DIRS = new Set([
  'node_modules',
  'bower_components',
  '.git',
  '.svn',
  '.hg',
  'venv',
  '.venv',
  'env',
  '__pycache__',
  '.cache',
  '.next',
  '.output',
  '.turbo',
  'coverage',
  'functions',
  '.aws',
  '.ssh',
  '.config',
  '.vscode',
  '.idea',
  '.firebase',
  '.wrangler',
  '.vercel',
  '.netlify',
  '.github',
]);
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

function isSecretEnv(name) {
  const lower = name.toLowerCase();
  return lower === '.env' || (lower.startsWith('.env.') && !['.env.example', '.env.sample'].includes(lower));
}

function filePath(file) {
  const raw = String(file?.webkitRelativePath || '');
  const parts = raw.split('/').filter(Boolean);
  if (
    parts.length < 2 ||
    parts.some((part) => part === '.' || part === '..' || part.includes('\\')) ||
    parts.slice(1).some((part) => part.includes('?') || part.includes('#'))
  ) return null;
  return { root: parts[0], parts: parts.slice(1), path: parts.slice(1).join('/') };
}

export function getStaticSiteFiles(fileList) {
  const files = Array.from(fileList ?? []);
  if (files.length === 0) return null;
  const parsed = files.map((file) => ({ file, entry: filePath(file) }));
  const valid = parsed.filter(({ entry }) => entry);
  if (valid.length !== files.length) return null;
  const root = valid[0].entry.root;
  if (valid.some(({ entry }) => entry.root !== root)) return null;
  if (valid.some(({ entry }) => entry.parts.slice(0, -1).some((part) => part.toLowerCase() === 'functions'))) {
    return null;
  }

  const usable = valid.filter(({ entry }) =>
    !entry.parts.slice(0, -1).some((part) =>
      IGNORED_DEPLOY_DIRS.has(part.toLowerCase()) ||
      (part.startsWith('.') && part.toLowerCase() !== '.well-known')) &&
    !isSecretEnv(entry.parts.at(-1)) &&
    !IGNORED_DEPLOY_FILES.has(entry.parts.at(-1).toLowerCase()) &&
    !/\.(?:pem|key|p12|pfx|crt|cer)$/i.test(entry.parts.at(-1)) &&
    !/^(?:credentials|secrets|service-account|firebase-adminsdk)(?:[-_.].*)?\.json$/i.test(entry.parts.at(-1)),
  );
  const hasRootIndex = usable.some(({ entry }) =>
    entry.parts.length === 1 && entry.parts[0] === 'index.html',
  );
  const containsBackendManifest = usable.some(({ entry }) =>
    BACKEND_MANIFESTS.has(entry.parts.at(-1).toLowerCase()) ||
    entry.parts.at(-1).toLowerCase() === 'package.json' ||
    BACKEND_ENTRY_FILES.has(entry.parts.at(-1).toLowerCase()) ||
    BACKEND_SOURCES.has(entry.parts.at(-1).slice(entry.parts.at(-1).lastIndexOf('.')).toLowerCase()),
  );
  if (!hasRootIndex || containsBackendManifest || usable.length > MAX_FILES) return null;

  const deploymentFiles = usable.map(({ file, entry }) => ({ file, path: entry.path }));
  if (deploymentFiles.some(({ file }) => file.size > MAX_FILE_BYTES)) {
    throw new Error('Static deploy supports files up to 25 MiB. Use the companion for larger assets.');
  }
  const totalBytes = deploymentFiles.reduce((sum, { file }) => sum + file.size, 0);
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new Error('This static site is larger than the 100 MiB browser-upload limit. Use the companion to deploy it.');
  }
  if (new Set(deploymentFiles.map(({ path }) => path)).size !== deploymentFiles.length) {
    throw new Error('The selected folder contains duplicate file paths and cannot be deployed safely.');
  }
  return { root, files: deploymentFiles, totalBytes };
}

function hex(bytes) {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export function md5Hex(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLength = bytes.length * 8;
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x1_0000_0000), true);

  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const constants = Array.from({ length: 64 }, (_, index) =>
    Math.floor(Math.abs(Math.sin(index + 1)) * 0x1_0000_0000) >>> 0,
  );
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < paddedLength; offset += 64) {
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    const words = Array.from({ length: 16 }, (_, index) => view.getUint32(offset + index * 4, true));

    for (let index = 0; index < 64; index += 1) {
      let fn;
      let wordIndex;
      if (index < 16) {
        fn = (b & c) | (~b & d);
        wordIndex = index;
      } else if (index < 32) {
        fn = (d & b) | (~d & c);
        wordIndex = (5 * index + 1) % 16;
      } else if (index < 48) {
        fn = b ^ c ^ d;
        wordIndex = (3 * index + 5) % 16;
      } else {
        fn = c ^ (b | ~d);
        wordIndex = (7 * index) % 16;
      }
      const sum = (a + fn + constants[index] + words[wordIndex]) >>> 0;
      const shift = shifts[index];
      const rotated = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      [a, d, c, b] = [d, c, b, (b + rotated) >>> 0];
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const digest = new Uint8Array(16);
  const digestView = new DataView(digest.buffer);
  [a0, b0, c0, d0].forEach((word, index) => digestView.setUint32(index * 4, word, true));
  return hex(digest);
}

async function digest(file, algorithm = 'SHA-1') {
  const bytes = await file.arrayBuffer();
  return { bytes, hash: hex(new Uint8Array(await crypto.subtle.digest(algorithm, bytes))) };
}

function apiError(payload, status, token = '') {
  const message = payload?.message ?? payload?.error?.message ?? payload?.error ??
    `Provider request failed (${status}).`;
  const safeMessage = String(message)
    .split(token || '\u0000').join('[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 400);
  return new Error(safeMessage);
}

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

async function providerRequest(url, token, options = {}, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body instanceof FormData ? {} : {}),
        ...options.headers,
      },
    });
  } catch {
    throw new Error('Could not reach the hosting provider. Check your internet connection and try again.');
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) throw apiError(payload, response.status, token);
  return payload ?? {};
}

function netlifyName(value) {
  return String(value || 'my-static-site')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'my-static-site';
}

function vercelName(value) {
  return String(value || 'my-static-site')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 52) || 'my-static-site';
}

function report(progress, text) {
  if (typeof progress === 'function') progress(text);
}

async function waitForNetlifyDeploy(token, deployId, fetchImpl, progress) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const deploy = await providerRequest(
      `https://api.netlify.com/api/v1/deploys/${encodeURIComponent(deployId)}`,
      token,
      {},
      fetchImpl,
    );
    if (deploy.state === 'ready') return deploy;
    if (['error', 'failed'].includes(deploy.state)) {
      throw new Error('Netlify could not finish processing this deployment.');
    }
    if (attempt === 0 || attempt % 5 === 0) report(progress, 'Waiting for Netlify to publish the uploaded files…');
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error('Netlify is still processing the site. Check its Deploys page for the latest status.');
}

async function deployNetlify({ files, fields, fetchImpl, progress }) {
  const token = fields.apiToken;
  if (!token) throw new Error('Enter a Netlify personal access token.');
  const prepared = [];
  for (const item of files) {
    const { bytes, hash } = await digest(item.file);
    prepared.push({ ...item, bytes, hash });
  }

  let siteId = fields.siteId?.trim();
  if (!siteId) {
    report(progress, 'Creating a Netlify site…');
    const created = await providerRequest('https://api.netlify.com/api/v1/sites', token, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: netlifyName(fields.siteName) }),
    }, fetchImpl);
    siteId = created.id;
  }
  if (typeof siteId !== 'string' || !siteId) throw new Error('Netlify did not return a site ID.');

  report(progress, 'Sending the file manifest to Netlify…');
  const digestMap = Object.fromEntries(prepared.map(({ path, hash }) => [`/${path}`, hash]));
  const createdDeploy = await providerRequest(
    `https://api.netlify.com/api/v1/sites/${encodeURIComponent(siteId)}/deploys`,
    token,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ async: true, files: digestMap }),
    },
    fetchImpl,
  );
  if (!createdDeploy.id) throw new Error('Netlify did not return a deployment ID.');

  let deploy = createdDeploy;
  for (let attempt = 0; deploy.state === 'preparing' && attempt < 60; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    deploy = await providerRequest(
      `https://api.netlify.com/api/v1/deploys/${encodeURIComponent(createdDeploy.id)}`,
      token,
      {},
      fetchImpl,
    );
  }
  if (deploy.state === 'preparing') {
    throw new Error('Netlify is still preparing the deployment. Check its Deploys page and try again shortly.');
  }
  const required = new Set(deploy.required ?? createdDeploy.required ?? []);
  for (const [index, item] of prepared.entries()) {
    if (!required.has(item.hash)) continue;
    report(progress, `Uploading ${index + 1} of ${prepared.length} files to Netlify…`);
    const encodedPath = item.path.split('/').map(encodeURIComponent).join('/');
    await providerRequest(
      `https://api.netlify.com/api/v1/deploys/${encodeURIComponent(createdDeploy.id)}/files/${encodedPath}`,
      token,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: item.bytes,
      },
      fetchImpl,
    );
  }
  deploy = await waitForNetlifyDeploy(token, createdDeploy.id, fetchImpl, progress);
  return {
    url: httpsUrl(deploy.ssl_url ?? deploy.deploy_ssl_url ?? deploy.url ?? createdDeploy.ssl_url ?? createdDeploy.url),
    siteId,
  };
}

function teamQuery(teamId) {
  return teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
}

async function deployVercel({ files, fields, fetchImpl, progress }) {
  const token = fields.apiToken;
  if (!token) throw new Error('Enter a Vercel access token.');
  const teamId = fields.teamId?.trim();
  const query = teamQuery(teamId);
  const prepared = [];
  const uploaded = new Set();
  for (const [index, item] of files.entries()) {
    report(progress, `Preparing ${index + 1} of ${files.length} files for Vercel…`);
    const { bytes, hash } = await digest(item.file);
    if (!uploaded.has(hash)) {
      await providerRequest(
        `https://api.vercel.com/v2/files${query}`,
        token,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'x-vercel-digest': hash,
          },
          body: bytes,
        },
        fetchImpl,
      );
      uploaded.add(hash);
    }
    prepared.push({ file: item.path, sha: hash, size: bytes.byteLength });
  }

  report(progress, 'Creating the Vercel deployment…');
  const created = await providerRequest(
    `https://api.vercel.com/v13/deployments${query}`,
    token,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: vercelName(fields.projectName),
        files: prepared,
        projectSettings: {
          framework: null,
          buildCommand: null,
          devCommand: null,
          installCommand: null,
          outputDirectory: null,
          rootDirectory: null,
          sourceFilesOutsideRootDirectory: false,
        },
      }),
    },
    fetchImpl,
  );
  if (!created.id) throw new Error('Vercel did not return a deployment ID.');

  let deployment = created;
  for (let attempt = 0; !['READY', 'ERROR', 'CANCELED'].includes(deployment.readyState) && attempt < 60; attempt += 1) {
    if (attempt === 0 || attempt % 5 === 0) report(progress, 'Waiting for Vercel to publish the uploaded files…');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    deployment = await providerRequest(
      `https://api.vercel.com/v13/deployments/${encodeURIComponent(created.id)}${query}`,
      token,
      {},
      fetchImpl,
    );
  }
  if (deployment.readyState === 'ERROR' || deployment.readyState === 'CANCELED') {
    throw new Error('Vercel could not finish processing this deployment.');
  }
  return { url: httpsUrl(deployment.url ?? created.url) };
}

async function callCloudflare(action, body, { uploadToken, file, hash, fetchImpl }) {
  const url = `/api/static-deploy/cloudflare?action=${encodeURIComponent(action)}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: action === 'upload'
        ? {
            authorization: `Bearer ${uploadToken}`,
            'content-type': file.type || 'application/octet-stream',
            'x-pages-hash': hash,
          }
        : { 'content-type': 'application/json' },
      body: action === 'upload' ? file : JSON.stringify({ action, ...body }),
    });
  } catch {
    throw new Error('Could not reach LazyDeploy’s Cloudflare upload relay. Check the hosted site connection and try again.');
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) throw apiError(payload, response.status);
  return payload ?? {};
}

async function deployCloudflare({ files, fields, fetchImpl, progress }) {
  const apiToken = fields.apiToken;
  const accountId = fields.accountId?.trim();
  const projectName = String(fields.projectName || 'my-static-site')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  if (!apiToken) throw new Error('Enter a Cloudflare API token with Pages Write permission.');
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? '')) throw new Error('Enter your 32-character Cloudflare account ID.');
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectName)) throw new Error('Use a lowercase Cloudflare Pages project name.');

  report(progress, 'Preparing your Cloudflare Pages project…');
  const { uploadToken } = await callCloudflare(
    'prepare',
    { apiToken, accountId, projectName },
    { fetchImpl },
  );
  const prepared = [];
  for (const [index, item] of files.entries()) {
    report(progress, `Hashing ${index + 1} of ${files.length} static files…`);
    const bytes = await item.file.arrayBuffer();
    prepared.push({ ...item, bytes, hash: md5Hex(new Uint8Array(bytes)) });
  }
  const { missing } = await callCloudflare(
    'check-missing',
    { uploadToken, hashes: prepared.map(({ hash }) => hash) },
    { fetchImpl },
  );
  const missingSet = new Set(missing ?? []);
  let uploadedCount = 0;
  for (const item of prepared) {
    if (!missingSet.has(item.hash)) continue;
    report(progress, `Uploading ${++uploadedCount} of ${missingSet.size} files to Cloudflare…`);
    await callCloudflare(
      'upload',
      {},
      { fetchImpl, uploadToken, file: item.file, hash: item.hash },
    );
  }
  const manifest = Object.fromEntries(prepared.map(({ path, hash }) => [`/${path}`, hash]));
  report(progress, 'Publishing your files to Cloudflare Pages…');
  const deployment = await callCloudflare(
    'deploy',
    { apiToken, accountId, projectName, manifest },
    { fetchImpl },
  );
  return { url: deployment.url };
}

export async function deployStaticProject({
  provider,
  files,
  fields,
  onProgress,
  fetchImpl = fetch,
}) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('No static site files were selected.');
  const options = { files, fields, fetchImpl, progress: onProgress };
  if (provider === 'cloudflare-pages') return deployCloudflare(options);
  if (provider === 'netlify') return deployNetlify(options);
  if (provider === 'vercel') return deployVercel(options);
  throw new Error('Direct static uploads are not available for this hosting provider.');
}
