/**
 * runtimes.js — detects what is available on the *local* machine.
 *
 * Everything here is best-effort and wrapped in try/catch: a missing Python
 * install must never break an inspection.
 */

import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROBE_TIMEOUT_MS = 3000;

/** Lockfiles tell us which package manager the project *wants*. */
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

const MANAGER_PROBE_ORDER = ['npm', 'pnpm', 'yarn', 'bun'];

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run `<command> --version` without a shell (Windows needs a shell shim for
 * .cmd wrappers, which is safe here because the command names are constants).
 */
async function probeVersion(command, args = ['--version']) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    const output = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
    const firstLine = output.split(/\r?\n/).find((line) => line.trim().length > 0);
    return firstLine ? firstLine.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Returns a Python version string ("Python 3.12.1") or null.
 */
async function detectPythonVersion() {
  const candidates =
    process.platform === 'win32'
      ? [['py', ['-3', '--version']], ['python', ['--version']], ['python3', ['--version']]]
      : [['python3', ['--version']], ['python', ['--version']]];

  for (const [command, args] of candidates) {
    const output = await probeVersion(command, args);
    if (output && /^python\s+\d+\.\d+/i.test(output)) {
      return output;
    }
  }
  return null;
}

/**
 * Prefer the project's lockfile, then the first manager installed on PATH.
 */
async function detectPackageManager(rootPath) {
  for (const [lockfile, manager] of LOCKFILES) {
    if (await exists(path.join(rootPath, lockfile))) return manager;
  }

  for (const manager of MANAGER_PROBE_ORDER) {
    const version = await probeVersion(manager);
    if (version) return manager;
  }

  return 'npm';
}

/**
 * @param {string} rootPath project root, used for lockfile detection
 * @returns {Promise<{ nodeVersion: string, hasPython: boolean, packageManager: string }>}
 */
export async function detectRuntimes(rootPath) {
  const [pythonVersion, packageManager] = await Promise.all([
    detectPythonVersion(),
    detectPackageManager(rootPath),
  ]);

  return {
    nodeVersion: process.version,
    hasPython: Boolean(pythonVersion),
    packageManager,
  };
}
