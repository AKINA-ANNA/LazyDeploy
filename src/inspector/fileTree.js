/**
 * fileTree.js — safe, bounded project crawler.
 *
 * The crawler is deliberately conservative:
 *   - never descends into dependency, VCS or build-output folders
 *   - never returns secret dotenv files (only `.env.example` / `.env.sample`)
 *   - never follows symlinks (avoids loops and escaping the project root)
 *   - stops at MAX_DEPTH and MAX_ENTRIES so a huge folder cannot hang the app
 */

import { lstat, readdir, readlink } from 'node:fs/promises';
import path from 'node:path';
import { formatTree } from '../../public/js/treeFormat.js';
import {
  MAX_DEPTH,
  MAX_ENTRIES,
  isSecretEnvFile,
  shouldIgnoreDir,
  shouldIgnoreFile,
} from '../../public/js/scanRules.js';

export { MAX_DEPTH, MAX_ENTRIES, isSecretEnvFile, shouldIgnoreDir, shouldIgnoreFile };

function sortEntries(a, b) {
  const aIsDir = a.isDirectory();
  const bIsDir = b.isDirectory();
  if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
  return a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
}

async function safeRealpath(target) {
  try {
    return await readlink(target);
  } catch {
    return null;
  }
}

/**
 * Walk a project and return a nested node tree.
 *
 * @param {string} rootPath absolute path to the project folder
 * @param {{ maxDepth?: number, maxEntries?: number }} [options]
 * @returns {Promise<{ nodes: object[], fileCount: number, dirCount: number, truncated: boolean }>}
 */
export async function walkProject(rootPath, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : MAX_DEPTH;
  const maxEntries = Number.isInteger(options.maxEntries) ? options.maxEntries : MAX_ENTRIES;

  let seen = 0;
  let fileCount = 0;
  let dirCount = 0;
  let truncated = false;

  async function visit(absDir, relDir, depth) {
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return []; // unreadable folder (permissions) — skip quietly
    }

    entries.sort(sortEntries);
    const children = [];

    for (const entry of entries) {
      if (seen >= maxEntries) {
        truncated = true;
        break;
      }

      const name = entry.name;
      const absPath = path.join(absDir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;

      if (entry.isSymbolicLink()) {
        seen += 1;
        const target = await safeRealpath(absPath);
        children.push({ name, relPath, absPath, type: 'symlink', target, children: [] });
        continue;
      }

      if (entry.isDirectory()) {
        if (shouldIgnoreDir(name)) continue;
        seen += 1;
        dirCount += 1;
        const node = { name, relPath, absPath, type: 'dir', children: [] };
        if (depth < maxDepth) {
          node.children = await visit(absPath, relPath, depth + 1);
        }
        children.push(node);
        continue;
      }

      if (entry.isFile()) {
        if (shouldIgnoreFile(name)) continue;
        seen += 1;
        fileCount += 1;
        let size = 0;
        try {
          size = (await lstat(absPath)).size;
        } catch {
          /* size is cosmetic */
        }
        children.push({ name, relPath, absPath, type: 'file', size, children: [] });
      }
    }

    return children;
  }

  const nodes = await visit(rootPath, '', 1);
  return { nodes, fileCount, dirCount, truncated };
}

/**
 * Render nodes as an indented ASCII tree, e.g.
 *
 *   my-app/
 *   ├── index.html
 *   └── src/
 *       └── main.js
 */
export { formatTree };

/** Flatten the node tree into a list of regular files. */
export function collectFiles(nodes) {
  const files = [];
  const stack = [...nodes];

  while (stack.length > 0) {
    const node = stack.pop();
    if (node.type === 'file') {
      files.push(node);
    } else if (node.type === 'dir') {
      stack.push(...node.children);
    }
  }

  return files;
}

/**
 * Crawl a project and return the formatted tree plus the raw nodes.
 *
 * @param {string} rootPath
 * @param {{ maxDepth?: number, maxEntries?: number }} [options]
 */
export async function buildFileTree(rootPath, options = {}) {
  const { nodes, fileCount, dirCount, truncated } = await walkProject(rootPath, options);
  const tree = formatTree(nodes, path.basename(rootPath) || rootPath);

  return { tree, nodes, fileCount, dirCount, truncated };
}
