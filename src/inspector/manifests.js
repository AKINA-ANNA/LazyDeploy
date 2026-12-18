/**
 * manifests.js — extracts dependency / config manifests as plain text.
 *
 * Only known manifest filenames are read, from the project root. This is
 * intentional: it keeps the inspector predictable and guarantees that
 * secret dotenv files are never opened (`.env.example` / `.env.sample` are
 * the only dotenv files on the allow-list).
 */

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { isSecretEnvFile } from '../../public/js/scanRules.js';
import { MANIFEST_CANDIDATES, MAX_MANIFEST_BYTES, TRUNCATION_MARKER } from '../../public/js/manifestRules.js';

export { MANIFEST_CANDIDATES };

async function readManifest(absPath) {
  let info;
  try {
    info = await stat(absPath);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;

  const handle = await readFile(absPath, 'utf8');
  if (handle.length > MAX_MANIFEST_BYTES) {
    return `${handle.slice(0, MAX_MANIFEST_BYTES)}${TRUNCATION_MARKER}`;
  }
  return handle;
}

/**
 * Read every manifest that exists in the project root.
 *
 * @param {string} rootPath
 * @returns {Promise<Array<{ filename: string, path: string, content: string }>>}
 */
export async function extractManifests(rootPath) {
  const manifests = [];

  for (const filename of MANIFEST_CANDIDATES) {
    // Defensive: never allow a secret dotenv file into the allow-list.
    if (isSecretEnvFile(filename)) continue;

    const content = await readManifest(path.join(rootPath, filename));
    if (content === null) continue;

    manifests.push({
      filename,
      path: filename,
      content,
    });
  }

  return manifests;
}
