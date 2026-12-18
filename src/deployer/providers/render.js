import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getGitHubAccessToken, githubApiRequest } from '../githubApi.js';
import { isPaywallOutput, PaywallError } from '../paywall.js';
import { sanitizeLiveUrl } from '../verifier.js';
import {
  defaultSlugFromProject,
  normalizeEnvVars,
  sanitizeSlug,
} from './utils.js';

const RENDER_API_ORIGIN = 'https://api.render.com/v1';
const RENDER_BILLING_URL = 'https://dashboard.render.com/billing';
const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const IGNORED_DIRS = new Set([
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
  '.aws',
  '.ssh',
  '.config',
  '.vscode',
  '.idea',
  '.firebase',
  '.wrangler',
  '.vercel',
  '.netlify',
  '.render',
]);
const IGNORED_FILES = new Set([
  '.ds_store',
  '.npmrc',
  '.pypirc',
  'thumbs.db',
  'desktop.ini',
  'id_rsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  'secrets.json',
]);

function isSecretOrLocalFile(filePath) {
  const name = path.posix.basename(filePath).toLowerCase();
  return (
    IGNORED_FILES.has(name) ||
    /^(credentials?|secrets?)(\..*)?$/.test(name) ||
    name === '.env' ||
    (name.startsWith('.env.') && !/\.(example|sample|template)$/.test(name)) ||
    /\.(pem|key|p12|pfx)$/i.test(name)
  );
}

function isIgnoredPath(filePath) {
  const segments = filePath.split('/');
  return segments.some((segment) => IGNORED_DIRS.has(segment.toLowerCase())) ||
    isSecretOrLocalFile(filePath);
}

async function collectSourceFiles(projectPath) {
  const projectRoot = await realpath(projectPath);
  const files = [];
  let totalBytes = 0;

  const visit = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = path.join(directory, entry.name);
      const relativePath = path.relative(projectRoot, absolutePath).split(path.sep).join('/');
      if (isIgnoredPath(relativePath)) continue;
      if (entry.isDirectory()) {
        await visit(absolutePath);
      } else if (entry.isFile()) {
        if (files.length >= MAX_FILES) {
          throw new Error(`Render upload is limited to ${MAX_FILES.toLocaleString()} files.`);
        }
        const content = await readFile(absolutePath);
        if (content.length > MAX_FILE_BYTES) {
          throw new Error(`Render files are limited to ${MAX_FILE_BYTES / (1024 * 1024)} MB each.`);
        }
        totalBytes += content.length;
        if (totalBytes > MAX_UPLOAD_BYTES) {
          throw new Error('Render source upload is limited to 100 MB.');
        }
        files.push({ path: relativePath, content });
      }
    }
  };

  await visit(projectRoot);
  if (files.length === 0) throw new Error('No source files were found to push for Render.');
  return files;
}

function derivedRuntime(blueprint) {
  const framework = String(blueprint?.framework ?? '').toLowerCase();
  const type = String(blueprint?.projectType ?? '').toLowerCase();
  if (framework === 'docker' || type === 'docker' || existsSync(path.join(blueprint?.rootPath ?? '', 'Dockerfile'))) {
    return 'docker';
  }
  if (framework.includes('python')) return 'python';
  if (framework === 'go') return 'go';
  if (framework === 'rust') return 'rust';
  if (framework === 'ruby') return 'ruby';
  return 'node';
}

function renderServiceConfig(folderPath, blueprint, envVars, slug) {
  const type = String(blueprint?.projectType ?? '').toLowerCase();
  const framework = String(blueprint?.framework ?? '').toLowerCase();
  const staticTypes = new Set(['static', 'frontend', 'spa', 'spa-static', 'static-build', 'spa-router']);
  const serverFrameworks = new Set([
    'nextjs',
    'nuxt',
    'sveltekit',
    'node-api',
    'node',
    'python',
    'go',
    'rust',
    'ruby',
    'docker',
  ]);
  const isStatic = staticTypes.has(type) && !blueprint?.startCommand && !serverFrameworks.has(framework);
  const runtime = isStatic ? 'static' : derivedRuntime({ ...blueprint, rootPath: folderPath });
  const buildCommand = String(
    blueprint?.buildCommand || blueprint?.installCommand || (runtime === 'node' ? 'npm install' : ''),
  ).trim();
  const startCommand = String(
    blueprint?.startCommand || (runtime === 'node' ? 'npm start' : ''),
  ).trim();
  const publishPath = String(blueprint?.outputDirectory || '.').trim() || '.';
  const envKeys = Object.keys(normalizeEnvVars(envVars)).sort();
  return {
    type,
    framework,
    isStatic,
    runtime,
    buildCommand,
    startCommand,
    publishPath,
    envKeys,
    name: slug,
  };
}

function yamlString(value) {
  return JSON.stringify(String(value));
}

function renderYaml(config) {
  const lines = [
    'services:',
    '  - type: web',
    `    name: ${yamlString(config.name)}`,
    `    runtime: ${yamlString(config.runtime)}`,
    '    plan: free',
  ];
  if (config.buildCommand) lines.push(`    buildCommand: ${yamlString(config.buildCommand)}`);
  if (config.isStatic) {
    lines.push(`    staticPublishPath: ${yamlString(config.publishPath)}`);
  } else if (config.startCommand) {
    lines.push(`    startCommand: ${yamlString(config.startCommand)}`);
  }
  if (config.envKeys.length > 0) {
    lines.push('    envVars:');
    for (const key of config.envKeys) {
      lines.push(`      - key: ${yamlString(key)}`);
      lines.push('        sync: false');
    }
  }
  return `${lines.join('\n')}\n`;
}

function expandHome(input) {
  if (!input || typeof input !== 'string') return '';
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

function renderCliConfigPaths(options = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const paths = [];
  const explicitPath = env.RENDER_CLI_CONFIG_PATH;
  if (typeof explicitPath === 'string' && explicitPath.trim()) {
    const expanded = expandHome(explicitPath.trim());
    if (path.isAbsolute(expanded)) paths.push(expanded);
  }
  const explicitDir = env.RENDER_CLI_CONFIG_DIR;
  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    const expanded = expandHome(explicitDir.trim());
    if (path.isAbsolute(expanded)) paths.push(path.join(expanded, 'cli.yaml'));
  }
  paths.push(path.join(homeDir, '.render', 'cli.yaml'));
  return [...new Set(paths)];
}

function parseRenderCliApiKey(raw) {
  const lines = String(raw ?? '').split(/\r?\n/);
  let inApi = false;
  for (const line of lines) {
    if (/^api:\s*(?:#.*)?$/.test(line)) {
      inApi = true;
      continue;
    }
    if (!inApi) continue;
    if (/^\S/.test(line)) break;
    const match = line.match(/^\s+key:\s*(.+?)\s*$/);
    if (!match) continue;
    const value = match[1].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
    if (value) return value;
  }
  return '';
}

async function resolveRenderApiKey(options = {}) {
  const env = options.env ?? process.env;
  const direct = String(
    options.renderApiKey ??
    env?.RENDER_API_KEY ??
    process.env.RENDER_API_KEY ??
    '',
  ).trim();
  if (direct) return direct;

  for (const configPath of renderCliConfigPaths(options)) {
    try {
      const key = parseRenderCliApiKey(await readFile(configPath, 'utf8'));
      if (key) return key;
    } catch {
      // Try the next standard Render CLI config location.
    }
  }
  return '';
}

async function ensureRepository(owner, repository, apiRequest) {
  try {
    return await apiRequest(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`,
      { method: 'GET' },
    );
  } catch (error) {
    if (error.status !== 404) throw error;
  }

  return apiRequest('/user/repos', {
    method: 'POST',
    body: {
      name: repository,
      description: 'Deployed with LazyDeploy',
      private: false,
      auto_init: true,
    },
  });
}

async function tryGetRef(owner, repository, branch, apiRequest) {
  try {
    return await apiRequest(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/git/ref/heads/${encodeURIComponent(branch)}`,
      { method: 'GET' },
    );
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function readBaseTree(owner, repository, ref, apiRequest) {
  if (!ref) return { commitSha: null, treeSha: null, files: [] };
  const commitSha = ref.object?.sha;
  if (!commitSha) throw new Error('GitHub returned a branch without a commit.');
  const commit = await apiRequest(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/git/commits/${encodeURIComponent(commitSha)}`,
    { method: 'GET' },
  );
  const treeSha = commit.tree?.sha;
  if (!treeSha) throw new Error('GitHub returned a commit without a file tree.');
  const tree = await apiRequest(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
    { method: 'GET' },
  );
  if (tree.truncated) throw new Error('The existing GitHub repository is too large to update safely.');
  return {
    commitSha,
    treeSha,
    files: (tree.tree ?? []).filter((entry) => entry.type === 'blob'),
  };
}

function gitBlobSha(content) {
  const header = Buffer.from(`blob ${content.length}\0`);
  return createHash('sha1').update(header).update(content).digest('hex');
}

async function createTreeEntries(owner, repository, files, existingFiles, apiRequest) {
  const existingByPath = new Map(existingFiles.map((file) => [file.path, file.sha]));
  const desiredByPath = new Map(files.map((file) => [file.path, file]));
  const entries = [];

  for (const oldFile of existingFiles) {
    if (!desiredByPath.has(oldFile.path)) {
      entries.push({ path: oldFile.path, mode: '100644', type: 'blob', sha: null });
    }
  }

  let nextFile = 0;
  const workers = Array.from({ length: Math.min(4, files.length) }, async () => {
    while (nextFile < files.length) {
      const file = files[nextFile++];
      const sha = gitBlobSha(file.content);
      if (existingByPath.get(file.path) === sha) continue;
      const blob = await apiRequest(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/git/blobs`,
        {
          method: 'POST',
          body: { content: file.content.toString('base64'), encoding: 'base64' },
        },
      );
      entries.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
  });
  await Promise.all(workers);
  return entries;
}

async function pushSourceToGitHub(files, repositoryName, options, emitLog) {
  const accessToken = options.accessToken ?? options.githubAccessToken ?? getGitHubAccessToken() ??
    options.env?.GH_TOKEN ?? options.env?.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (!accessToken) {
    const error = new Error(
      'Connect your GitHub account before deploying to Render. Render builds services from a GitHub repository.',
    );
    error.code = 'GITHUB_AUTH_REQUIRED';
    throw error;
  }
  const apiRequest = (pathname, requestOptions = {}) => githubApiRequest(
    accessToken,
    pathname,
    {
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      ...requestOptions,
    },
  );

  emitLog('> Verifying GitHub authorization...');
  const user = await apiRequest('/user', { method: 'GET' });
  if (!user?.login) throw new Error('GitHub did not return the signed-in account name.');

  emitLog(`> Checking GitHub repository ${user.login}/${repositoryName}...`);
  const repository = await ensureRepository(user.login, repositoryName, apiRequest);
  const repoName = repository?.name || repositoryName;
  const branch = String(repository?.default_branch || 'main');
  const repoUrl = `https://github.com/${user.login}/${repoName}`;

  emitLog(`> Pushing source files to ${repoUrl} (${branch})...`);
  const baseRef = await tryGetRef(user.login, repoName, branch, apiRequest);
  const base = await readBaseTree(user.login, repoName, baseRef, apiRequest);
  const treeEntries = await createTreeEntries(
    user.login,
    repoName,
    files,
    base.files,
    apiRequest,
  );

  let deployedCommitSha = base.commitSha;
  if (treeEntries.length > 0) {
    const tree = await apiRequest(
      `/repos/${encodeURIComponent(user.login)}/${encodeURIComponent(repoName)}/git/trees`,
      {
        method: 'POST',
        body: {
          ...(base.treeSha ? { base_tree: base.treeSha } : {}),
          tree: treeEntries,
        },
      },
    );
    const commit = await apiRequest(
      `/repos/${encodeURIComponent(user.login)}/${encodeURIComponent(repoName)}/git/commits`,
      {
        method: 'POST',
        body: {
          message: 'Deploy with LazyDeploy',
          tree: tree.sha,
          parents: base.commitSha ? [base.commitSha] : [],
        },
      },
    );
    deployedCommitSha = commit.sha;
  }

  if (!deployedCommitSha) throw new Error('GitHub could not create a source commit for Render.');
  if (baseRef) {
    await apiRequest(
      `/repos/${encodeURIComponent(user.login)}/${encodeURIComponent(repoName)}/git/refs/heads/${encodeURIComponent(branch)}`,
      {
        method: 'PATCH',
        body: { sha: deployedCommitSha, force: true },
      },
    );
  } else {
    await apiRequest(
      `/repos/${encodeURIComponent(user.login)}/${encodeURIComponent(repoName)}/git/refs`,
      {
        method: 'POST',
        body: { ref: `refs/heads/${branch}`, sha: deployedCommitSha },
      },
    );
  }

  return { repoUrl, branch, owner: user.login, repository: repoName };
}

async function readRenderPayload(response) {
  if (typeof response?.text === 'function') {
    const text = await response.text();
    if (text) {
      try {
        return JSON.parse(text);
      } catch {
        return { message: text.slice(0, 500) };
      }
    }
    return null;
  }
  if (typeof response?.json === 'function') {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }
  return null;
}

async function renderApiRequest(apiKey, route, options = {}, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Render deployment requires fetch support in this Node runtime.');
  }
  const method = options.method ?? 'GET';
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetchImpl(`${options.origin ?? RENDER_API_ORIGIN}${route}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'error',
    signal: options.signal ?? AbortSignal.timeout?.(30_000),
  });
  const payload = await readRenderPayload(response);
  const ok = typeof response?.ok === 'boolean'
    ? response.ok
    : Number(response?.status) >= 200 && Number(response?.status) < 300;
  if (!ok) {
    const message = payload?.message ?? payload?.error ?? `Render API request failed (${response?.status ?? 500}).`;
    const error = new Error(String(message));
    error.status = response?.status ?? 500;
    error.payload = payload;
    throw error;
  }
  return payload;
}

function ownerIdFromPayload(payload) {
  const first = Array.isArray(payload) ? payload[0] : payload;
  const owner = first?.owner ?? first?.data?.owner ?? first;
  return owner?.id ?? owner?.ownerId ?? owner?.workspaceId ?? null;
}

function serviceFromPayload(payload) {
  return payload?.service ?? payload?.data?.service ?? payload ?? {};
}

async function createRenderService({
  apiKey,
  ownerId,
  config,
  repoUrl,
  branch,
  envVars,
  fetchImpl,
  signal,
  emitLog,
  options,
}) {
  const normalizedEnv = normalizeEnvVars(envVars);
  const envEntries = Object.entries(normalizedEnv)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ key, value }));
  let serviceName = config.name;
  let lastError = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const serviceDetails = config.isStatic
      ? {
          buildCommand: config.buildCommand || '',
          publishPath: config.publishPath || '.',
          pullRequestPreviewsEnabled: 'no',
        }
      : config.runtime === 'docker'
        ? {
            runtime: 'docker',
            envSpecificDetails: {
              dockerfilePath: './Dockerfile',
              dockerContext: '.',
            },
            plan: 'free',
          }
        : {
            runtime: config.runtime,
            envSpecificDetails: {
              buildCommand: config.buildCommand || '',
              startCommand: config.startCommand || '',
            },
            plan: 'free',
          };

    const body = {
      type: config.isStatic ? 'static_site' : 'web_service',
      name: serviceName,
      ownerId,
      repo: repoUrl,
      branch,
      autoDeploy: 'yes',
      serviceDetails,
    };
    if (envEntries.length > 0) body.envVars = envEntries;

    if (attempt === 0) {
      emitLog(`> Creating Render ${config.isStatic ? 'static site' : 'web service'} "${serviceName}" from GitHub...`);
      if (envEntries.length > 0) {
        emitLog(`> Passing ${envEntries.length} environment variable${envEntries.length === 1 ? '' : 's'} to Render (values hidden).`);
      }
    } else {
      emitLog(`> Render name "${serviceName}" is already in use; trying another name...`);
    }

    try {
      const payload = await renderApiRequest(apiKey, '/services', {
        method: 'POST',
        body,
        fetchImpl,
        signal,
        origin: options?.renderApiOrigin,
      }, fetchImpl);
      const service = serviceFromPayload(payload);
      const slug = sanitizeSlug(service.slug || service.name || serviceName, 63);
      const liveUrl = sanitizeLiveUrl(`https://${slug}.onrender.com`);
      if (!liveUrl) throw new Error('Render returned an invalid service address.');
      emitLog(`> Render service created: ${liveUrl}`);
      return {
        liveUrl,
        serviceId: service.id ?? null,
        deployId: payload?.deployId ?? null,
        name: service.name || serviceName,
      };
    } catch (error) {
      lastError = error;
      if (error?.status === 402 || isPaywallOutput(error?.message ?? '')) {
        throw new PaywallError('render', 'Render requires an active billing method or plan upgrade.', RENDER_BILLING_URL);
      }
      if (error?.status === 409 || /already (?:exists|in use)|unique.*name|name.*(?:taken|used)/i.test(error?.message ?? '')) {
        const suffix = Math.random().toString(36).slice(2, 6);
        serviceName = `${config.name.slice(0, 48)}-${suffix}`;
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error('Render service creation failed.');
}

export async function deployRender(
  folderPath,
  blueprint = {},
  rawEnvVars = {},
  emitLog = () => {},
  options = {},
) {
  const slug = defaultSlugFromProject(folderPath, blueprint);
  const envVars = normalizeEnvVars(rawEnvVars);
  const config = renderServiceConfig(folderPath, blueprint, envVars, slug);

  const renderConfigPath = path.join(folderPath, 'render.yaml');
  if (!existsSync(renderConfigPath)) {
    await writeFile(renderConfigPath, renderYaml(config));
    emitLog('> Generated render.yaml Blueprint for this project.');
  } else {
    emitLog('> Using existing render.yaml Blueprint.');
  }

  emitLog('> Collecting local source files for Render...');
  const files = await collectSourceFiles(folderPath);

  const repositorySlug = sanitizeSlug(blueprint?.projectName || slug, 52).toLowerCase();
  const pushed = await pushSourceToGitHub(files, repositorySlug, options, emitLog);

  const apiKey = await resolveRenderApiKey(options);
  if (!apiKey) {
    const blueprintUrl = `https://dashboard.render.com/blueprint/new?repo=${encodeURIComponent(pushed.repoUrl)}`;
    emitLog('> Render API key not found. Created a Blueprint URL for one-click service creation:');
    emitLog(`> ${blueprintUrl}`);
    return {
      blueprintUrl,
      liveUrl: blueprintUrl,
      manual: true,
      repoUrl: pushed.repoUrl,
      branch: pushed.branch,
    };
  }

  emitLog('> Checking Render workspace...');
  let owners;
  try {
    owners = await renderApiRequest(apiKey, '/owners?limit=1', {
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      origin: options.renderApiOrigin,
    }, options.fetchImpl);
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) {
      const authError = new Error('Render rejected the API session. Run `render login` or update RENDER_API_KEY.');
      authError.code = 'RENDER_AUTH_FAILED';
      throw authError;
    }
    if (error?.status === 402 || isPaywallOutput(error?.message ?? '')) {
      throw new PaywallError('render', 'Render requires an active billing method or plan upgrade.', RENDER_BILLING_URL);
    }
    throw error;
  }

  const ownerId = ownerIdFromPayload(owners);
  if (!ownerId) {
    throw new Error('Render did not return a workspace for this account. Set a workspace in Render and retry.');
  }

  const created = await createRenderService({
    apiKey,
    ownerId,
    config,
    repoUrl: pushed.repoUrl,
    branch: pushed.branch,
    envVars,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    emitLog,
    options,
  });
  return created;
}
