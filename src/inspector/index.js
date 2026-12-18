/**
 * LazyDeploy AI — Module 1: Local Project Inspector
 *
 *   import { inspectProject } from './src/inspector/index.js';
 *   const report = await inspectProject('/path/to/project');
 *
 * Everything runs locally with Node built-ins. Nothing is uploaded, no
 * network calls are made, and secret dotenv files are never opened.
 */

import { access, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildFileTree } from './fileTree.js';
import { extractManifests } from './manifests.js';
import { scanEnvVars } from './envScanner.js';
import { detectRuntimes } from './runtimes.js';

export { MAX_DEPTH } from './fileTree.js';

export class InspectorError extends Error {
  constructor(message, code = 'INSPECTOR_ERROR') {
    super(message);
    this.name = 'InspectorError';
    this.code = code;
  }
}

/** Files that prove a dotenv setup exists — existence only, never contents. */
const ENV_FILE_CANDIDATES = ['.env', '.env.local', '.env.development', '.env.production', '.env.test'];

function expandHome(input) {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function anyExists(rootPath, names) {
  for (const name of names) {
    if (await exists(path.join(rootPath, name))) return true;
  }
  return false;
}

async function resolveProjectRoot(folderPath) {
  if (typeof folderPath !== 'string' || folderPath.trim() === '') {
    throw new InspectorError('A folder path is required.', 'INVALID_PATH');
  }

  const candidate = path.resolve(expandHome(folderPath.trim()));

  let info;
  try {
    info = await stat(candidate);
  } catch {
    throw new InspectorError(`Folder not found: ${candidate}`, 'ENOENT');
  }

  if (!info.isDirectory()) {
    throw new InspectorError(`That path is a file, not a folder: ${candidate}`, 'ENOTDIR');
  }

  // Normalise symlinked roots so the reported path is stable.
  try {
    return await realpath(candidate);
  } catch {
    return candidate;
  }
}

/**
 * Inspect a project folder.
 *
 * @param {string} folderPath absolute (or `~`-prefixed) path to the project
 * @param {{ onProgress?: (event: { phase: string, label: string, detail?: string }) => void, maxDepth?: number }} [options]
 * @returns {Promise<{
 *   rootPath: string,
 *   fileTree: string,
 *   manifests: Array<{ filename: string, path: string, content: string }>,
 *   detectedEnvVars: string[],
 *   localRuntimes: { nodeVersion: string, hasPython: boolean, packageManager: string },
 *   hasGitIgnore: boolean,
 *   hasEnvFile: boolean
 * }>}
 */
export async function inspectProject(folderPath, options = {}) {
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const emit = (phase, label, detail) => {
    try {
      onProgress({ phase, label, detail });
    } catch {
      // a broken listener must not abort the inspection
    }
  };

  emit('init', 'Resolving project root');
  const rootPath = await resolveProjectRoot(folderPath);
  emit('init', 'Project root resolved', rootPath);

  emit('tree', 'Crawling file tree');
  const { tree, nodes, fileCount, dirCount, truncated } = await buildFileTree(rootPath, {
    maxDepth: options.maxDepth,
  });
  emit(
    'tree',
    'File tree mapped',
    `${fileCount} file${fileCount === 1 ? '' : 's'} · ${dirCount} folder${dirCount === 1 ? '' : 's'}${truncated ? ' · capped' : ''}`,
  );

  emit('manifests', 'Extracting manifests');
  const manifests = await extractManifests(rootPath);
  emit(
    'manifests',
    manifests.length > 0 ? 'Manifests extracted' : 'No manifests found',
    manifests.map((manifest) => manifest.filename).join(' · ') || undefined,
  );

  emit('env', 'Scanning for environment references');
  const detectedEnvVars = await scanEnvVars(nodes);
  emit(
    'env',
    'Environment scan complete',
    `${detectedEnvVars.length} variable${detectedEnvVars.length === 1 ? '' : 's'} referenced`,
  );

  emit('runtimes', 'Probing local runtimes');
  const localRuntimes = await detectRuntimes(rootPath);
  emit(
    'runtimes',
    'Runtime probe complete',
    `Node ${localRuntimes.nodeVersion} · ${localRuntimes.packageManager}${localRuntimes.hasPython ? ' · Python' : ''}`,
  );

  const [hasGitIgnore, hasEnvFile] = await Promise.all([
    exists(path.join(rootPath, '.gitignore')),
    anyExists(rootPath, ENV_FILE_CANDIDATES),
  ]);

  emit('done', 'Inspection complete');

  return {
    rootPath,
    fileTree: tree,
    manifests,
    detectedEnvVars,
    localRuntimes,
    hasGitIgnore,
    hasEnvFile,
  };
}

export default inspectProject;
