/**
 * envScanner.js — finds environment variable *names* referenced by code.
 *
 * Only names are collected. No values are read, and dotenv files are never
 * scanned (they are already excluded by the file-tree filter; the check is
 * repeated here as defence in depth).
 */

import { readFile, stat } from 'node:fs/promises';

import { collectFiles } from './fileTree.js';
import { scanEnvText } from '../../public/js/envScan.js';
import { isScannableFile, MAX_FILE_BYTES, MAX_SCANNED_FILES } from '../../public/js/scanRules.js';

/**
 * @param {object[]} nodes file-tree nodes from walkProject()
 * @param {{ maxFiles?: number, maxFileBytes?: number }} [options]
 * @returns {Promise<string[]>} deduplicated, alphabetically sorted variable names
 */
export async function scanEnvVars(nodes, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) ? options.maxFiles : MAX_SCANNED_FILES;
  const maxFileBytes = Number.isInteger(options.maxFileBytes) ? options.maxFileBytes : MAX_FILE_BYTES;

  const files = collectFiles(nodes).filter(isScannableFile).slice(0, maxFiles);
  const found = new Set();

  for (const file of files) {
    try {
      const info = await stat(file.absPath);
      if (info.size > maxFileBytes) continue;
      const content = await readFile(file.absPath, 'utf8');
      scanEnvText(content, found);
    } catch {
      // unreadable or non-UTF8 file — skip
    }
  }

  return [...found].sort((a, b) => a.localeCompare(b, 'en'));
}
