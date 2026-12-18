#!/usr/bin/env node
/**
 * Quick inspector CLI — useful for debugging without the UI.
 *
 *   node src/inspector/cli.js ~/Projects/my-app
 *   node src/inspector/cli.js . --tree
 */

import { inspectProject } from './index.js';

const args = process.argv.slice(2);
const treeOnly = args.includes('--tree');
const target = args.find((arg) => !arg.startsWith('-'));

if (!target) {
  process.stderr.write('Usage: node src/inspector/cli.js <project-folder> [--tree]\n');
  process.exit(1);
}

try {
  const report = await inspectProject(target, {
    onProgress: ({ label, detail }) => {
      if (!treeOnly) process.stderr.write(`  · ${label}${detail ? ` — ${detail}` : ''}\n`);
    },
  });

  if (treeOnly) {
    process.stdout.write(`${report.fileTree}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(`Inspection failed: ${error.message}\n`);
  process.exitCode = 1;
}
