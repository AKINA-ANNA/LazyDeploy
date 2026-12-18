import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { getGitHubAccessToken, githubApiRequest } from '../githubApi.js';
import { sanitizeLiveUrl } from '../verifier.js';
import { defaultSlugFromProject } from './utils.js';

const PAGES_BRANCH = 'gh-pages';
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
  'netlify.toml',
  'vercel.json',
  'wrangler.toml',
  'firebase.json',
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

async function collectDeploymentFiles(projectPath, outputPath) {
  const projectRoot = await realpath(projectPath);
  const outputRoot = await realpath(path.resolve(projectRoot, outputPath || '.'));
  const relativeOutput = path.relative(projectRoot, outputRoot);
  if (relativeOutput === '..' || relativeOutput.startsWith(`..${path.sep}`) || path.isAbsolute(relativeOutput)) {
    throw new Error('GitHub Pages output directory must be inside the project folder.');
  }

  const outputStat = await stat(outputRoot);
  if (!outputStat.isDirectory()) {
    throw new Error('GitHub Pages output path is not a directory.');
  }

  const files = [];
  let totalBytes = 0;
  const visit = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = path.join(directory, entry.name);
      const relativePath = path.relative(outputRoot, absolutePath).split(path.sep).join('/');
      if (isIgnoredPath(relativePath)) continue;
      if (entry.isDirectory()) {
        await visit(absolutePath);
      } else if (entry.isFile()) {
        if (files.length >= MAX_FILES) {
          throw new Error(`GitHub Pages upload is limited to ${MAX_FILES.toLocaleString()} files.`);
        }
        const content = await readFile(absolutePath);
        if (content.length > MAX_FILE_BYTES) {
          throw new Error(`GitHub Pages files are limited to ${MAX_FILE_BYTES / (1024 * 1024)} MB each.`);
        }
        totalBytes += content.length;
        if (totalBytes > MAX_UPLOAD_BYTES) {
          throw new Error('GitHub Pages upload is limited to 100 MB of static files.');
        }
        files.push({ path: relativePath, content });
      }
    }
  };

  await visit(outputRoot);
  if (files.length === 0) throw new Error('No deployable static files were found.');
  if (!files.some((file) => file.path === '.nojekyll')) {
    if (files.length >= MAX_FILES) {
      throw new Error(`GitHub Pages upload is limited to ${MAX_FILES.toLocaleString()} files.`);
    }
    files.push({ path: '.nojekyll', content: Buffer.alloc(0) });
  }
  return files;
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
  if (tree.truncated) {
    throw new Error('The existing GitHub Pages branch is too large to update safely.');
  }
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

async function enablePages(owner, repository, apiRequest) {
  const route = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/pages`;
  const source = { branch: PAGES_BRANCH, path: '/' };
  try {
    const current = await apiRequest(route, { method: 'GET' });
    if (current.source?.branch === PAGES_BRANCH && (current.source?.path ?? '/') === '/') {
      return current.html_url;
    }
    const updated = await apiRequest(route, {
      method: 'PUT',
      body: { source },
    });
    return updated.html_url;
  } catch (error) {
    if (error.status !== 404) throw error;
  }

  const created = await apiRequest(route, {
    method: 'POST',
    body: { source },
  });
  return created.html_url;
}

function defaultPagesUrl(owner, repository) {
  const normalizedOwner = owner.toLowerCase();
  const normalizedRepository = repository.toLowerCase();
  if (normalizedRepository === `${normalizedOwner}.github.io`) {
    return `https://${normalizedRepository}/`;
  }
  return `https://${normalizedOwner}.github.io/${normalizedRepository}/`;
}

function sanitizePagesUrl(input) {
  const safeOrigin = sanitizeLiveUrl(input);
  if (!safeOrigin) return null;
  return `${safeOrigin}${new URL(input).pathname}`;
}

export async function deployGitHubPages(
  folderPath,
  blueprint = {},
  _rawEnvVars = {},
  emitLog = () => {},
  options = {},
) {
  const accessToken = options.accessToken ?? getGitHubAccessToken();
  if (!accessToken) {
    throw new Error('Connect your GitHub account before deploying to GitHub Pages.');
  }
  const projectName = blueprint.projectName || path.basename(path.resolve(folderPath));
  const repositoryName = defaultSlugFromProject(projectName).toLowerCase();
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
  if (!user.login) throw new Error('GitHub did not return the signed-in account name.');

  emitLog(`> Checking GitHub repository ${user.login}/${repositoryName}...`);
  const repository = await ensureRepository(user.login, repositoryName, apiRequest);

  emitLog('> Reading static deployment files...');
  const outputDirectory = blueprint.outputDirectory || '.';
  const files = await collectDeploymentFiles(folderPath, outputDirectory);
  if (files.length === 0) throw new Error('No deployable static files were found.');

  emitLog(`> Publishing ${files.length.toLocaleString()} files to GitHub Pages...`);
  const pagesRef = await tryGetRef(user.login, repository.name, PAGES_BRANCH, apiRequest);
  const defaultRef = pagesRef ?? (
    repository.default_branch
      ? await tryGetRef(user.login, repository.name, repository.default_branch, apiRequest)
      : null
  );
  const base = await readBaseTree(user.login, repository.name, defaultRef, apiRequest);
  const treeEntries = await createTreeEntries(
    user.login,
    repository.name,
    files,
    base.files,
    apiRequest,
  );

  let deployedCommitSha = base.commitSha;
  if (treeEntries.length > 0) {
    const tree = await apiRequest(
      `/repos/${encodeURIComponent(user.login)}/${encodeURIComponent(repository.name)}/git/trees`,
      {
        method: 'POST',
        body: {
          ...(base.treeSha ? { base_tree: base.treeSha } : {}),
          tree: treeEntries,
        },
      },
    );
    const commit = await apiRequest(
      `/repos/${encodeURIComponent(user.login)}/${encodeURIComponent(repository.name)}/git/commits`,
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

  if (!deployedCommitSha) throw new Error('GitHub could not create a deployment commit.');
  if (pagesRef) {
    await apiRequest(
      `/repos/${encodeURIComponent(user.login)}/${encodeURIComponent(repository.name)}/git/refs/heads/${PAGES_BRANCH}`,
      {
        method: 'PATCH',
        body: { sha: deployedCommitSha, force: true },
      },
    );
  } else {
    await apiRequest(
      `/repos/${encodeURIComponent(user.login)}/${encodeURIComponent(repository.name)}/git/refs`,
      {
        method: 'POST',
        body: { ref: `refs/heads/${PAGES_BRANCH}`, sha: deployedCommitSha },
      },
    );
  }

  emitLog('> Enabling GitHub Pages...');
  const configuredUrl = await enablePages(user.login, repository.name, apiRequest);
  const liveUrl = sanitizePagesUrl(configuredUrl || defaultPagesUrl(user.login, repository.name));
  if (!liveUrl) throw new Error('GitHub returned an invalid GitHub Pages URL.');
  emitLog(`> GitHub Pages configured: ${liveUrl}`);
  return { liveUrl };
}
