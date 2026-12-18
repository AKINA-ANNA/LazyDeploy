import { scanEnvText } from './envScan.js';
import { createDeployabilityAnalyzer } from './deploymentAnalyzer.js';
import { MANIFEST_CANDIDATES, MAX_MANIFEST_BYTES, TRUNCATION_MARKER } from './manifestRules.js';
import { formatTree } from './treeFormat.js';
import {
  isScannableFile,
  MAX_DEPTH,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_SCANNED_FILES,
  isSecretEnvFile,
  shouldIgnoreDir,
  shouldIgnoreFile,
} from './scanRules.js';

const MAX_FILE_LIST_ITEMS = 50_000;

function relativeParts(file) {
  const raw = String(file.webkitRelativePath || file.name || '');
  const parts = raw.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) return null;
  return parts;
}

function compareNodes(a, b) {
  if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
  return a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
}

async function readManifest(file) {
  const content = await file.slice(0, MAX_MANIFEST_BYTES).text();
  return file.size > MAX_MANIFEST_BYTES ? `${content}${TRUNCATION_MARKER}` : content;
}

/**
 * Inspect selected files in the browser. File contents stay in this tab and
 * secret dotenv files are filtered before any content is read.
 */
export async function inspectBrowserFiles(fileList, { onProgress = () => {} } = {}) {
  const files = Array.from(fileList ?? []);
  if (files.length === 0) throw new Error('Choose a project folder first.');

  const firstParts = relativeParts(files[0]);
  if (!firstParts) throw new Error('The selected files do not include a usable folder name.');
  const rootName = firstParts[0];
  if (files.some((file) => relativeParts(file)?.[0] !== rootName)) {
    throw new Error('Select one project folder at a time.');
  }
  if (files.some((file) => (relativeParts(file)?.length ?? 0) < 2)) {
    throw new Error('Select a folder, not individual files.');
  }
  const secretEnvFiles = files.flatMap((file) => {
    const parts = relativeParts(file);
    if (
      !parts ||
      parts[0] !== rootName ||
      parts.length < 2 ||
      parts.length - 1 > MAX_DEPTH ||
      parts.slice(1, -1).some(shouldIgnoreDir)
    ) return [];
    return isSecretEnvFile(parts.at(-1)) ? [parts.slice(1).join('/')] : [];
  });
  const hasEnvFile = secretEnvFiles.some((filePath) => !filePath.includes('/'));
  const root = { children: [] };
  const directories = new Map([['', root]]);
  const fileEntries = [];
  const rootFiles = new Map();
  let entryCount = 0;
  let fileCount = 0;
  let dirCount = 0;
  let truncated = files.length > MAX_FILE_LIST_ITEMS;

  onProgress({ phase: 'init', label: 'Getting folder ready', detail: rootName });

  for (const file of files.slice(0, MAX_FILE_LIST_ITEMS)) {
    const parts = relativeParts(file);
    if (!parts || parts[0] !== rootName || parts.length < 2) continue;

    const localParts = parts.slice(1);
    if (localParts.length > MAX_DEPTH || shouldIgnoreFile(localParts.at(-1))) continue;

    let parent = root;
    let relativeParent = '';
    let skipped = false;

    for (const folderName of localParts.slice(0, -1)) {
      if (shouldIgnoreDir(folderName)) {
        skipped = true;
        break;
      }

      relativeParent = relativeParent ? `${relativeParent}/${folderName}` : folderName;
      let directory = directories.get(relativeParent);
      if (!directory) {
        if (entryCount >= MAX_ENTRIES) {
          truncated = true;
          skipped = true;
          break;
        }
        directory = { name: folderName, relPath: relativeParent, type: 'dir', children: [] };
        directories.set(relativeParent, directory);
        parent.children.push(directory);
        entryCount += 1;
        dirCount += 1;
      }
      parent = directory;
    }

    if (skipped || entryCount >= MAX_ENTRIES) {
      if (entryCount >= MAX_ENTRIES) truncated = true;
      continue;
    }

    const filename = localParts.at(-1);
    const relPath = localParts.join('/');
    const node = { name: filename, relPath, type: 'file', size: file.size, children: [] };
    parent.children.push(node);
    fileEntries.push({ file, name: filename, relPath, node });
    entryCount += 1;
    fileCount += 1;
    if (localParts.length === 1) rootFiles.set(filename, file);
  }

  for (const directory of directories.values()) directory.children.sort(compareNodes);
  const nodes = root.children;
  const fileTree = formatTree(nodes, rootName);
  onProgress({
    phase: 'tree',
    label: truncated ? 'File list mapped (scan capped)' : 'File list mapped',
    detail: `${fileCount} files · ${dirCount} folders`,
  });

  const manifestByName = new Map(fileEntries.filter(({ relPath }) => !relPath.includes('/')).map(({ name, file }) => [name, file]));
  const manifests = [];
  for (const filename of MANIFEST_CANDIDATES) {
    const file = manifestByName.get(filename);
    if (!file) continue;
    try {
      manifests.push({ filename, path: filename, content: await readManifest(file) });
    } catch (error) {
      throw new Error(`Could not read ${filename}: ${error.message}`);
    }
  }
  onProgress({
    phase: 'manifests',
    label: manifests.length ? 'Project settings checked' : 'No project settings found',
    detail: manifests.map(({ filename }) => filename).join(' · ') || undefined,
  });

  const envNames = new Set();
  const scannableFiles = fileEntries.filter(({ file }) => file.size <= MAX_FILE_BYTES && isScannableFile(file)).slice(0, MAX_SCANNED_FILES);
  const deploymentAnalyzer = createDeployabilityAnalyzer();
  let scannedSourceFiles = 0;
  for (const { file, relPath } of scannableFiles) {
    try {
      const content = await file.text();
      scanEnvText(content, envNames);
      deploymentAnalyzer.addSource({ path: relPath, content });
      scannedSourceFiles += 1;
    } catch {
      continue;
    }
  }
  const detectedEnvVars = [...envNames].sort((a, b) => a.localeCompare(b, 'en'));
  onProgress({
    phase: 'env',
    label: 'Project settings checked',
    detail: `${detectedEnvVars.length} names found`,
  });

  const rootFileNames = new Set(rootFiles.keys());
  const configNames = new Set([
    '.gitignore',
    '_redirects',
    'netlify.toml',
    'vercel.json',
    'firebase.json',
    'staticwebapp.config.json',
    'package.json',
    'vite.config.js',
    'vite.config.mjs',
    'wrangler.toml',
    'render.yaml',
    'fly.toml',
    'procfile',
    'dockerfile',
    'schema.prisma',
  ]);
  const possibleConfigEntries = fileEntries
    .filter(({ name, relPath }) => configNames.has(name.toLowerCase()) || relPath.endsWith('/_redirects'));
  const configEntries = possibleConfigEntries
    .filter(({ name }) => name.toLowerCase() !== 'package.json')
    .slice(0, 40);
  const configFiles = [];
  let configReadFailed = possibleConfigEntries.length > 40;
  for (const { file, relPath } of configEntries) {
    if (file.size > MAX_FILE_BYTES) {
      configReadFailed = true;
      continue;
    }
    try {
      configFiles.push({ path: relPath, content: await file.text() });
    } catch {
      configReadFailed = true;
    }
  }
  const gitignore = configFiles.find((item) => item.path === '.gitignore')?.content;
  const sourceLimitReached = fileEntries.filter(({ file }) =>
    file.size <= MAX_FILE_BYTES && isScannableFile(file),
  ).length > MAX_SCANNED_FILES;
  const databaseFilePaths = files.flatMap((file) => {
    const parts = relativeParts(file);
    if (!parts || parts[0] !== rootName || parts.length < 2 || parts.length - 1 > MAX_DEPTH) return [];
    if (parts.slice(1, -1).some(shouldIgnoreDir)) return [];
    return /\.(?:db|sqlite|sqlite3)$/i.test(parts.at(-1)) ? [parts.slice(1).join('/')] : [];
  });
  const deploymentHealth = deploymentAnalyzer.finish({
    configFiles,
    manifests,
    filePaths: [...fileEntries.map(({ relPath }) => relPath), ...databaseFilePaths],
    secretEnvFiles,
    gitignore,
    truncated,
    scanLimited: sourceLimitReached || scannedSourceFiles < scannableFiles.length || configReadFailed,
  });
  onProgress({ phase: 'done', label: 'Folder scan complete' });

  return {
    rootPath: rootName,
    fileTree,
    nodes,
    fileCount,
    dirCount,
    truncated,
    manifests,
    detectedEnvVars,
    deploymentHealth,
    hasGitIgnore: rootFileNames.has('.gitignore'),
    hasEnvFile,
  };
}
