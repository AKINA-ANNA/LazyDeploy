#!/usr/bin/env node
/**
 * LazyDeploy CLI
 *
 *   npx lazydeploy-ai [project-path]
 *   npx lazydeploy-ai ./my-app --no-open --port 4322
 *
 * Starts the loopback companion for the current project folder, then opens the
 * hosted wizard (or the local wizard with --local). The user's working
 * directory is passed to the server as launchCwd; package files are always
 * loaded relative to server.js, never relative to that folder.
 */

import { existsSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openInBrowser, startServer } from '../server.js';

const HOSTED_URL = 'https://lazydeploy.pages.dev/?app=1';
const LOCAL_HOST = '127.0.0.1';
const DEFAULT_PORT = 4322;

function expandHome(input) {
  if (!input) return input;
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(os.homedir(), input.slice(2));
  return input;
}

function printHelp() {
  process.stdout.write(
    [
      'LazyDeploy — calm, local-first deploys',
      '',
      'Usage:',
      '  npx lazydeploy-ai [project-path] [options]',
      '',
      'Options:',
      '  --local          Open the local wizard instead of https://lazydeploy.pages.dev/?app=1',
      '  --no-open        Start the companion without opening a browser tab',
      '  --port <number>  Companion port (default 4322)',
      '  --help, -h       Show this help',
      '',
      'The project path defaults to the current working directory.',
      '',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const options = {
    local: false,
    open: true,
    port: DEFAULT_PORT,
    target: '',
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--local') options.local = true;
    else if (arg === '--no-open') options.open = false;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--port' || arg === '-p') {
      const value = argv[++index];
      if (value === undefined) throw new Error('--port needs a number.');
      options.port = Number(value);
    } else if (arg.startsWith('--port=')) {
      options.port = Number(arg.slice('--port='.length));
    } else if (arg === '--open' || arg === '-o') {
      options.open = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!options.target) {
      options.target = arg;
    } else {
      throw new Error(`Unexpected extra path: ${arg}`);
    }
  }

  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error('Port must be an integer between 1 and 65535.');
  }
  return options;
}

function resolveTargetFolder(input) {
  const candidate = path.resolve(process.cwd(), expandHome(input || '.'));
  if (!existsSync(candidate)) {
    throw new Error(`Folder not found: ${candidate}`);
  }
  let info;
  try {
    info = statSync(candidate);
  } catch {
    throw new Error(`Cannot read folder: ${candidate}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Not a folder: ${candidate}`);
  }
  try {
    return realpathSync(candidate);
  } catch {
    return candidate;
  }
}

function companionUrls({ local, port }) {
  const localBase = `http://${LOCAL_HOST}:${port}`;
  const hosted = new URL(HOSTED_URL);
  if (port !== DEFAULT_PORT) hosted.searchParams.set('companion', String(port));
  return {
    localBase,
    hostedUrl: hosted.href,
    localUrl: localBase,
    browserUrl: local ? localBase : hosted.href,
  };
}

async function probeCompanion(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/api/health`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(1800),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (payload?.ok && payload?.mode === 'local-companion') return payload;
  } catch {
    // Nothing is listening, or it is not our companion.
  }
  return null;
}

function paint(line, color) {
  return process.stdout.isTTY ? `${color}${line}\u001b[0m` : line;
}

function printSummary({ browserUrl, localBase, launchCwd, pairingCode, alreadyRunning = false }) {
  const bold = '\u001b[1m';
  const dim = '\u001b[2m';
  const cyan = '\u001b[36m';
  const lines = [
    '',
    `  ${paint('LazyDeploy', `${bold}${cyan}`)} ${paint('// local-first deploys', dim)}`,
    '',
    `  ${paint('Web Console:', dim)}      ${browserUrl}`,
    `  ${paint('Local Companion:', dim)}  ${localBase}`,
    `  ${paint('Target Folder:', dim)}    ${launchCwd ?? 'not set'}`,
  ];
  if (alreadyRunning) {
    lines.push('', 'LazyDeploy companion is already running');
  } else {
    if (pairingCode) lines.push(`  ${paint('Companion code:', dim)}    ${pairingCode} ${paint('(built-in deploy pairing)', dim)}`);
    lines.push('', '  Press Ctrl+C to stop the companion.');
  }
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
}

function installShutdown(instance, onStop) {
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(0), 1500);
    force.unref();
    try {
      await instance.close();
    } finally {
      onStop?.();
      process.exit(0);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const launchCwd = resolveTargetFolder(options.target);
  const urls = companionUrls({ local: options.local, port: options.port });

  // If our companion is already listening, never crash with EADDRINUSE: just
  // open the wizard. A foreign process on the same port is a clear error.
  const existing = await probeCompanion(urls.localBase);
  if (existing) {
    printSummary({
      browserUrl: urls.browserUrl,
      localBase: urls.localBase,
      launchCwd: existing.launchCwd ?? null,
      alreadyRunning: true,
    });
    if (options.open) openInBrowser(urls.browserUrl);
    return;
  }

  let instance;
  try {
    instance = await startServer({ port: options.port, launchCwd });
  } catch (error) {
    if (error?.code !== 'EADDRINUSE') throw error;
    const running = await probeCompanion(urls.localBase);
    if (running) {
      printSummary({
        browserUrl: urls.browserUrl,
        localBase: urls.localBase,
        launchCwd: running.launchCwd ?? null,
        alreadyRunning: true,
      });
      if (options.open) openInBrowser(urls.browserUrl);
      return;
    }
    throw new Error(
      `Port ${options.port} is already in use by another application. Choose another one with --port <number>.`,
    );
  }

  printSummary({
    browserUrl: urls.browserUrl,
    localBase: urls.localBase,
    launchCwd: instance.launchCwd,
    pairingCode: instance.pairingCode,
  });

  if (options.open) openInBrowser(urls.browserUrl);
  installShutdown(instance);
}

main().catch((error) => {
  process.stderr.write(`\n  LazyDeploy could not start: ${error?.message ?? error}\n\n`);
  process.exitCode = 1;
});
