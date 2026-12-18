import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

export const PROVIDER_CLI_MAP = Object.freeze({
  cloudflare: { cmd: 'wrangler', pkg: 'wrangler', canonical: 'cloudflare' },
  'cloudflare-pages': { cmd: 'wrangler', pkg: 'wrangler', canonical: 'cloudflare' },
  vercel: { cmd: 'vercel', pkg: 'vercel', canonical: 'vercel' },
  netlify: { cmd: 'netlify', pkg: 'netlify-cli', canonical: 'netlify' },
  railway: { cmd: 'railway', pkg: '@railway/cli', canonical: 'railway' },
  render: { cmd: 'render', pkg: '@render/cli', canonical: 'render' },
  fly: { cmd: 'flyctl', pkg: 'flyctl', canonical: 'fly' },
  firebase: { cmd: 'firebase-tools', pkg: 'firebase-tools', canonical: 'firebase' },
  'firebase-hosting': { cmd: 'firebase-tools', pkg: 'firebase-tools', canonical: 'firebase' },
});

export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g, '')
    .replace(/\r/g, '');
}

export function lastMeaningfulLine(text) {
  const lines = stripAnsi(text)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1)?.slice(-500) ?? null;
}

export function scrubSecrets(text, secrets = []) {
  let value = stripAnsi(text);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      value = value.split(secret).join('[REDACTED]');
    }
  }
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:token|access[_ -]?token|api[_ -]?key|password)\s*[:=]\s*["']?[^"' \t,;]+/gi, 'credential=[REDACTED]');
}

export function sensitiveEnvValues(env) {
  return Object.entries(env ?? {})
    .filter(([key, value]) =>
      /(TOKEN|SECRET|PASSWORD|API_KEY|AUTH|CREDENTIAL)/i.test(key) &&
      typeof value === 'string' &&
      value.length > 0,
    )
    .map(([, value]) => value);
}

export function resolveLocalBin(cmd, cwd = process.cwd()) {
  const candidates = process.platform === 'win32'
    ? [`${cmd}.cmd`, `${cmd}.exe`, cmd]
    : [cmd];
  const roots = [cwd, REPO_ROOT].filter(Boolean);
  for (const root of roots) {
    for (const name of candidates) {
      const candidate = path.join(root, 'node_modules', '.bin', name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function spawnOnce(executable, args, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    secrets = [],
    onOutput,
    onLine,
    timeoutMs = 15 * 60 * 1000,
    stdinInput = null,
    spawnImpl = nodeSpawn,
  } = options;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(executable, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: stdinInput !== null ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }

    if (stdinInput !== null && child.stdin) {
      try {
        child.stdin.end(String(stdinInput));
      } catch {
        // Ignore broken stdin pipe if process exited early.
      }
    }

    let fullOutput = '';
    const streams = {
      stdout: { full: '', pending: '', lineRemainder: '' },
      stderr: { full: '', pending: '', lineRemainder: '' },
    };
    let settled = false;
    let timeout;
    let forceKillTimeout;

    const clearTimers = () => {
      clearTimeout(timeout);
      clearTimeout(forceKillTimeout);
    };

    const emitLines = (cleanChunk, stream) => {
      if (typeof onLine !== 'function') return;
      stream.lineRemainder += cleanChunk;
      const lines = stream.lineRemainder.split('\n');
      stream.lineRemainder = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length > 0) onLine(line);
      }
    };

    const handleChunk = (chunk, streamName) => {
      const stream = streams[streamName];
      stream.pending += chunk.toString('utf8');
      let safeEnd = stream.pending.lastIndexOf('\n') + 1;
      for (const secret of secrets) {
        if (typeof secret !== 'string' || secret.length === 0) continue;
        let matchAt = stream.pending.indexOf(secret);
        while (matchAt >= 0) {
          const matchEnd = matchAt + secret.length;
          if (matchAt < safeEnd && matchEnd > safeEnd) safeEnd = matchAt;
          matchAt = stream.pending.indexOf(secret, matchAt + 1);
        }
      }
      if (safeEnd > 0) {
        const clean = scrubSecrets(stream.pending.slice(0, safeEnd), secrets);
        fullOutput = `${fullOutput}${clean}`.slice(-24_000);
        stream.full = `${stream.full}${clean}`.slice(-24_000);
        onOutput?.(clean);
        emitLines(clean, stream);
        stream.pending = stream.pending.slice(safeEnd);
      }
    };

    const flushStream = (stream) => {
      if (stream.pending.length > 0) {
        const clean = scrubSecrets(stream.pending, secrets);
        fullOutput = `${fullOutput}${clean}`.slice(-24_000);
        stream.full = `${stream.full}${clean}`.slice(-24_000);
        onOutput?.(clean);
        emitLines(clean, stream);
        stream.pending = '';
      }
      if (typeof onLine === 'function' && stream.lineRemainder.trim().length > 0) {
        onLine(stream.lineRemainder);
        stream.lineRemainder = '';
      }
    };

    child.stdout?.on('data', (chunk) => handleChunk(chunk, 'stdout'));
    child.stderr?.on('data', (chunk) => handleChunk(chunk, 'stderr'));

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(error);
    });

    child.once('close', (code) => {
      if (settled) {
        clearTimers();
        return;
      }
      settled = true;
      clearTimers();
      flushStream(streams.stdout);
      flushStream(streams.stderr);
      resolve({
        code: Number.isInteger(code) ? code : 1,
        output: fullOutput,
        stdout: streams.stdout.full,
        stderr: streams.stderr.full,
      });
    });

    timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        forceKillTimeout = setTimeout(() => child.kill('SIGKILL'), 2000);
        child.kill('SIGTERM');
      } catch {
        // Ignore kill failures on already-terminated children.
      }
      const err = new Error(`Command timed out: ${executable}`);
      err.code = 'COMMAND_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });
}

/**
 * Runs a CLI command safely without hanging on stdin.
 * Checks local node_modules/.bin first, then global PATH, then falls back to `npx -y`.
 */
export async function runCli(cmd, args = [], options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const packageName = options.packageName ?? cmd;
  const localBin = options.skipLocalBin ? null : resolveLocalBin(cmd, cwd);

  if (localBin) {
    try {
      return await spawnOnce(localBin, args, options);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  if (!options.skipPathBin) {
    try {
      return await spawnOnce(cmd, args, options);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  if (options.noNpxFallback || options.packageName === null) {
    const err = new Error(`The ${cmd} CLI is not installed or is unavailable on PATH.`);
    err.code = 'COMMAND_NOT_FOUND';
    throw err;
  }

  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const npxArgs = packageName && packageName !== cmd
    ? ['-y', '--package', packageName, cmd, ...args]
    : ['-y', cmd, ...args];

  try {
    return await spawnOnce(npxCmd, npxArgs, options);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const err = new Error(`The ${cmd} CLI is not installed and npx is unavailable. Install Node.js with npm, then retry.`);
      err.code = 'NODE_RUNTIME_REQUIRED';
      throw err;
    }
    throw error;
  }
}


/**
 * Resolve and run Fly.io's CLI. Supports both the `fly` and `flyctl` binaries,
 * plus the standard ~/.fly/bin/flyctl install location on Linux and macOS.
 */
export async function runFlyCli(args = [], options = {}) {
  const home = options.homeDir ?? os.homedir();
  const candidates = [];
  if (process.platform !== 'win32') {
    const homeBin = path.join(home, '.fly', 'bin', 'flyctl');
    if (existsSync(homeBin)) candidates.push({ cmd: homeBin, skipLocalBin: true, noNpxFallback: true });
  }
  candidates.push({ cmd: 'flyctl', skipLocalBin: false, packageName: 'flyctl' });
  candidates.push({ cmd: 'fly', skipLocalBin: false, packageName: 'flyctl' });

  let lastError = null;
  for (const candidate of candidates) {
    try {
      return await runCli(candidate.cmd, args, {
        ...options,
        skipLocalBin: candidate.skipLocalBin,
        noNpxFallback: candidate.noNpxFallback,
        packageName: candidate.packageName ?? options.packageName ?? 'flyctl',
      });
    } catch (error) {
      lastError = error;
      if (!['COMMAND_NOT_FOUND', 'NODE_RUNTIME_REQUIRED', 'ENOENT'].includes(error?.code)) throw error;
    }
  }
  const err = new Error(
    'The Fly.io CLI (fly or flyctl) is not installed. Install it from https://fly.io/docs/flyctl/install/ and retry.',
  );
  err.code = 'COMMAND_NOT_FOUND';
  err.cause = lastError;
  throw err;
}

/**
 * Firebase CLI is always run through `npx -y firebase-tools` as required by the
 * one-click flow, falling back to a global binary only when one is visible.
 */
function isBrokenFirebaseInstall(result) {
  return result.code !== 0 &&
    /MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/.test(result.output) &&
    /firebase-tools/i.test(result.output) &&
    /requireStack|Cannot find (?:module|package)/i.test(result.output);
}

export async function runFirebaseCli(args = [], options = {}) {
  const run = (env = options.env, skipPathBin = false) => runCli('firebase-tools', args, {
    ...options,
    env,
    skipPathBin,
    skipLocalBin: true,
    packageName: 'firebase-tools',
  });
  const result = await run();
  if (!isBrokenFirebaseInstall(result)) return result;

  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-firebase-npm-'));
  try {
    const retryMessage = 'Firebase CLI package is incomplete; retrying with a fresh temporary npm cache.';
    if (typeof options.onLine === 'function') options.onLine(retryMessage);
    else options.onOutput?.(`${retryMessage}\n`);
    const env = {
      ...(options.env ?? process.env),
      npm_config_cache: cacheDir,
      NPM_CONFIG_CACHE: cacheDir,
    };
    return await run(env, true);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}
