#!/usr/bin/env node
/**
 * LazyDeploy — local companion server
 *
 * Zero runtime dependencies: Node's built-in HTTP server serves the wizard and
 * exposes the local inspector, deployment and companion APIs.
 *
 *   node server.js [project-path] [--port 4322] [--open]
 *
 * The server binds to 127.0.0.1 only. Internal package files are always
 * resolved relative to this file, never process.cwd() — when launched with npx
 * the current directory belongs to the user's project, not to LazyDeploy.
 */

import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectProject, InspectorError } from './src/inspector/index.js';
import { shouldIgnoreDir } from './src/inspector/fileTree.js';
import { evaluateHosts } from './src/inspector/hostMatcher.js';
import { searchWeb } from './src/inspector/hostFinder.js';
import { checkDeploymentHealth, createDeployer, DeployerError } from './src/deployer/index.js';
import { checkAuthStatus, startCliLogin } from './src/deployer/authManager.js';
import { executeDeploy } from './src/deployer/engine.js';
import { listProviderMetadata } from './src/deployer/providers/registry.js';
import {
  CloudflareDeployError,
  handleCloudflarePagesAction,
} from './functions/_lib/cloudflarePagesDeploy.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');

/**
 * Source modules outside public/ that are intentionally served to the browser
 * under stable /js/ names.
 */
const SHARED_MODULES = new Map([
  ['/js/hostMatcher.js', path.join(HERE, 'src', 'inspector', 'hostMatcher.js')],
  ['/js/hostFinder.js', path.join(HERE, 'src', 'inspector', 'hostFinder.js')],
  ['/js/marketScore.js', path.join(HERE, 'src', 'inspector', 'marketScore.js')],
  ['/deployer/providers/registry.js', path.join(HERE, 'src', 'deployer', 'providers', 'registry.js')],
]);
const PACKAGE = JSON.parse(await readFile(path.join(HERE, 'package.json'), 'utf8'));

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4322;
const DEFAULT_ACCOUNT_ORIGIN = 'https://lazydeploy.pages.dev';
let activePort = DEFAULT_PORT;
let deployer = null;
let deployerPairingCode = '';
let launchCwdState = null;
const MAX_BODY_BYTES = 1_000_000;
const MAX_STAGE_JSON_BYTES = 50 * 1024 * 1024;
const MAX_STATIC_JSON_BYTES = 8 * 1024 * 1024;
const MAX_STATIC_ASSET_BYTES = 25 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' https://www.gstatic.com; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://api.netlify.com https://api.vercel.com; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
};

/**
 * Only accept requests addressed to loopback. This defeats DNS-rebinding
 * attempts from a malicious website that resolves its own name to 127.0.0.1.
 */
function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false;
  const hostname = hostHeader
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function sendJSON(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Access-Control-Allow-Private-Network': 'true',
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJSONBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 }));
      }
    });

    req.on('error', reject);
  });
}

function readBytesBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function accountOrigin() {
  const raw = (process.env.LAZYDEPLOY_ACCOUNT_ORIGIN ?? '').trim();
  if (!raw) return DEFAULT_ACCOUNT_ORIGIN;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      return DEFAULT_ACCOUNT_ORIGIN;
    }
    const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase());
    if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.origin;
  } catch {
    // Fall back to the official hosted account service.
  }
  return DEFAULT_ACCOUNT_ORIGIN;
}

function requestSessionCookie(req) {
  const header = req.headers.cookie;
  if (!header) return '';
  for (const part of header.split(';')) {
    const item = part.trim();
    if (item.startsWith('lazydeploy_session=')) return item;
  }
  return '';
}

function rewriteSessionCookie(setCookie) {
  if (typeof setCookie !== 'string') return '';
  const first = setCookie.split(';', 1)[0].trim();
  if (!first.startsWith('lazydeploy_session=')) return '';
  const maxAge = /;\s*max-age=(\d+)/i.exec(setCookie);
  const value = first.slice('lazydeploy_session='.length);
  return `lazydeploy_session=${value}; ${maxAge ? `Max-Age=${maxAge[1]}; ` : ''}Path=/; HttpOnly; SameSite=Lax`;
}

function localOriginError(req) {
  const origin = req.headers.origin;
  if (!origin) return null;
  if (origin === `http://${req.headers.host ?? ''}`) return null;
  return 'This request must come from this LazyDeploy page.';
}

/**
 * Local account routes use the hosted LazyDeploy account service without
 * exposing its session cookie to scripts. The session token is forwarded
 * server-side and the cookie is re-issued for loopback over plain HTTP.
 */
async function proxyAccountRequest(req, res, corsHeaders, { upstreamPath, method, body }) {
  const upstreamOrigin = accountOrigin();
  const headers = { accept: 'application/json' };
  const cookie = requestSessionCookie(req);
  if (cookie) headers.cookie = cookie;
  let bodyText;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    bodyText = JSON.stringify(body);
  }
  if (method !== 'GET' && method !== 'HEAD') headers.origin = upstreamOrigin;

  let response;
  try {
    response = await fetch(`${upstreamOrigin}${upstreamPath}`, {
      method,
      headers,
      body: bodyText,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return sendJSON(
      res,
      502,
      { error: 'Could not reach the LazyDeploy account service. Check your connection and try again.' },
      corsHeaders,
    );
  }

  if (response.status >= 300 && response.status < 400) {
    return sendJSON(
      res,
      502,
      { error: 'LazyDeploy account service returned an unexpected redirect.' },
      corsHeaders,
    );
  }

  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    return sendJSON(
      res,
      502,
      { error: 'LazyDeploy account service returned an unexpected response.' },
      corsHeaders,
    );
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    payload = { error: 'LazyDeploy account service returned an unexpected response.' };
  }

  const responseHeaders = {};
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  for (const setCookie of setCookies) {
    const localCookie = rewriteSessionCookie(setCookie);
    if (localCookie) responseHeaders['Set-Cookie'] = localCookie;
  }
  return sendJSON(res, response.status, payload, { ...corsHeaders, ...responseHeaders });
}

function isAllowedDeployerOrigin(value) {
  if (typeof value !== 'string' || value.length > 512) return false;
  let origin;
  try {
    const url = new URL(value);
    if (url.origin !== value || url.username || url.password) return false;
    origin = url.origin;
    const hostname = url.hostname.toLowerCase();
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    if (
      url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname) &&
      (port === '4322' || port === String(activePort))
    ) return true;
    if (
      url.protocol === 'https:' &&
      /^(?:[a-z0-9-]+\.)?lazydeploy\.pages\.dev$/.test(hostname)
    ) return true;
  } catch {
    return false;
  }

  const configuredOrigins = (process.env.LAZYDEPLOY_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return configuredOrigins.some((configured) => {
    try {
      const url = new URL(configured);
      return url.protocol === 'https:' && url.origin === origin;
    } catch {
      return false;
    }
  });
}

function deployerCorsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin) {
    return {
      'Access-Control-Allow-Private-Network': 'true',
      Vary: 'Origin, Access-Control-Request-Private-Network',
    };
  }
  if (!isAllowedDeployerOrigin(origin)) {
    throw Object.assign(new Error('This website is not allowed to use the local deployer.'), { statusCode: 403 });
  }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Authorization, Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin, Access-Control-Request-Private-Network',
  };
}

function expandHome(input) {
  if (!input) return os.homedir();
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(os.homedir(), input.slice(2));
  return input;
}

async function serveStatic(res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJSON(res, 400, { error: 'Malformed URL.' });
    return;
  }

  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const shared = SHARED_MODULES.get(`/${relative.replace(/\\/g, '/')}`);
  const absolute = shared ?? path.resolve(PUBLIC_DIR, relative);

  if (!shared && absolute !== PUBLIC_DIR && !absolute.startsWith(PUBLIC_DIR + path.sep)) {
    sendJSON(res, 403, { error: 'Forbidden.' });
    return;
  }

  let data;
  try {
    const info = await stat(absolute);
    if (!info.isFile()) throw new Error('not a file');
    data = await readFile(absolute);
  } catch {
    sendJSON(res, 404, { error: 'Not found.' });
    return;
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[path.extname(absolute).toLowerCase()] ?? 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Content-Length': data.length,
  });
  res.end(data);
}

/* ------------------------------------------------------------------ */
/* folder browsing                                                     */
/* ------------------------------------------------------------------ */

async function listDirectory(rawPath) {
  const target = path.resolve(expandHome(rawPath));

  let info;
  try {
    info = await stat(target);
  } catch {
    throw Object.assign(new Error(`Folder not found: ${target}`), { statusCode: 404 });
  }
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`Not a folder: ${target}`), { statusCode: 400 });
  }

  const entries = await readdir(target, { withFileTypes: true });
  const dirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !shouldIgnoreDir(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))
    .slice(0, 400)
    .map((entry) => ({ name: entry.name, path: path.join(target, entry.name) }));

  const parent = path.dirname(target);

  return {
    path: target,
    parent: parent === target ? null : parent,
    home: os.homedir(),
    dirs,
  };
}

/** The user's project working directory, or the path passed to the CLI. */
function userWorkingDirectory() {
  return launchCwdState ?? process.cwd();
}

/**
 * Places to look for a project folder the browser only knows by name. These
 * are user-project locations, never locations of LazyDeploy package files.
 */
function projectSearchRoots() {
  return [
    userWorkingDirectory(),
    path.join(os.homedir(), 'Documents'),
    path.join(os.homedir(), 'Desktop'),
    path.join(os.homedir(), 'Downloads'),
    path.join(os.homedir(), 'Projects'),
    path.join(os.homedir(), 'projects'),
    path.join(os.homedir(), 'dev'),
    path.join(os.homedir(), 'code'),
    path.join(os.homedir(), 'repos'),
    path.join(os.homedir(), 'workspace'),
    os.homedir(),
  ];
}

const RECENT_PATHS = [];
const MAX_RECENT_PATHS = 50;

function recordRecentPath(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath) return;
  const idx = RECENT_PATHS.indexOf(dirPath);
  if (idx >= 0) RECENT_PATHS.splice(idx, 1);
  RECENT_PATHS.unshift(dirPath);
  if (RECENT_PATHS.length > MAX_RECENT_PATHS) RECENT_PATHS.length = MAX_RECENT_PATHS;
}

/**
 * Browsers never reveal a dropped folder's absolute path. We search the usual
 * project locations up to 3 levels deep for a directory with that name instead.
 */
async function resolveDroppedName(name) {
  const wanted = String(name ?? '').trim().toLowerCase();
  if (!wanted) return [];
  const matches = [];
  const seen = new Set();

  const addMatch = async (candidate) => {
    let key = candidate;
    try {
      key = await realpath(candidate);
    } catch {
      return;
    }
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({ name: path.basename(candidate), path: key });
  };

  for (const recent of RECENT_PATHS) {
    if (path.basename(recent).toLowerCase() === wanted && existsSync(recent)) {
      await addMatch(recent);
    }
  }

  async function walk(dir, depth, maxDepth, budget) {
    if (budget.left <= 0 || depth > maxDepth) return;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (
        entry.name.startsWith('.') ||
        entry.name === 'node_modules' ||
        entry.name === '.venv' ||
        shouldIgnoreDir(entry.name)
      ) continue;

      budget.left -= 1;
      if (budget.left <= 0) return;

      const full = path.join(dir, entry.name);
      if (entry.name.toLowerCase() === wanted) {
        await addMatch(full);
      }
      if (depth < maxDepth) await walk(full, depth + 1, maxDepth, budget);
    }
  }

  for (const root of projectSearchRoots()) {
    let info;
    try {
      info = await stat(root);
      if (!info.isDirectory()) continue;
    } catch {
      continue;
    }

    if (path.basename(root).toLowerCase() === wanted) await addMatch(root);
    await walk(root, 1, 3, { left: 4000 });
    if (matches.length >= 10) break;
  }

  return matches.slice(0, 10);
}

/**
 * Smart path resolver: returns a verified absolute directory path if `inputPath`
 * exists directly, in cwd, in recent paths, or as a unique folder name match under $HOME.
 */
async function resolveLocalFolderPath(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) return null;
  const expanded = expandHome(inputPath.trim());

  if (path.isAbsolute(expanded) && existsSync(expanded)) {
    try {
      if ((await stat(expanded)).isDirectory()) {
        const resolved = await realpath(expanded);
        recordRecentPath(resolved);
        return resolved;
      }
    } catch {
      // Fall through to search.
    }
  }

  const fromCwd = path.resolve(userWorkingDirectory(), expanded);
  if (existsSync(fromCwd)) {
    try {
      if ((await stat(fromCwd)).isDirectory()) {
        const resolved = await realpath(fromCwd);
        recordRecentPath(resolved);
        return resolved;
      }
    } catch {
      // Fall through to search.
    }
  }

  // If input has no separators (or didn't exist literally), search by basename.
  const baseName = path.basename(expanded);
  const targetPath = launchCwdState;
  if (targetPath && path.basename(targetPath).toLowerCase() === baseName.toLowerCase() && existsSync(targetPath)) {
    try {
      if ((await stat(targetPath)).isDirectory()) {
        const resolved = await realpath(targetPath);
        recordRecentPath(resolved);
        return resolved;
      }
    } catch {
      // Fall through.
    }
  }

  for (const recent of RECENT_PATHS) {
    if (path.basename(recent).toLowerCase() === baseName.toLowerCase() && existsSync(recent)) {
      try {
        if ((await stat(recent)).isDirectory()) return recent;
      } catch {
        // Ignore stale recent path.
      }
    }
  }

  const matches = await resolveDroppedName(baseName);
  if (matches.length === 1) {
    recordRecentPath(matches[0].path);
    return matches[0].path;
  }
  return null;
}

function createCompanionDeployer() {
  return createDeployer({
    pairingCode: deployerPairingCode,
    resolveProjectName: async (name) => {
      const targetPath = launchCwdState;
      if (targetPath && path.basename(targetPath).toLowerCase() === name.toLowerCase()) {
        return [{ path: targetPath }];
      }
      return resolveDroppedName(name);
    },
  });
}

/**
 * Resolve the folder the CLI was started from. LazyDeploy's own package tree
 * is not a user project, so it is never advertised as launchCwd.
 */
function resolveLaunchCwd(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const resolved = path.resolve(expandHome(candidate.trim()));
  let packageRoot = HERE;
  let target = resolved;
  try {
    packageRoot = realpathSync(HERE);
  } catch {
    // Keep the lexical package root.
  }
  try {
    target = realpathSync(resolved);
  } catch {
    // The folder may not exist yet; compare the lexical path.
  }
  if (target === packageRoot || target.startsWith(packageRoot + path.sep)) return null;
  return resolved;
}

/* ------------------------------------------------------------------ */
/* inspection endpoints                                                */
/* ------------------------------------------------------------------ */

async function handleInspect(req, res, corsHeaders = {}) {
  const body = await readJSONBody(req);
  const resolved = await resolveLocalFolderPath(body.path);
  const report = await inspectProject(resolved ?? body.path);
  if (report?.rootPath) recordRecentPath(report.rootPath);
  sendJSON(res, 200, report, corsHeaders);
}

/**
 * Stateless host match: POST { report } (or the report itself) → scores for
 * every host in the registry plus the single winner.
 */
async function handleMatch(req, res) {
  const body = await readJSONBody(req);
  const report = body?.report && typeof body.report === 'object' ? body.report : body;
  if (!report || typeof report !== 'object' || !Array.isArray(report.manifests)) {
    return sendJSON(res, 400, { error: 'Send a project report with a manifests array.', code: 'INVALID_REPORT' });
  }
  return sendJSON(res, 200, evaluateHosts(report));
}

/**
 * Questionnaire + live web search → the host that fits this project.
 * Tavily is optional: without TAVILY_API_KEY the curated catalogue is used.
 */
async function handleSearchHosts(req, res) {
  const body = await readJSONBody(req);
  const queries = body?.queries;
  if (
    !Array.isArray(queries) ||
    queries.length < 1 ||
    queries.length > 2 ||
    queries.some((query) => typeof query !== 'string' || query.length > 240)
  ) {
    return sendJSON(res, 400, { error: 'Send one or two short host-search phrases.', code: 'INVALID_QUERIES' });
  }
  const web = await searchWeb(queries, process.env.TAVILY_API_KEY ?? '');
  return sendJSON(res, 200, {
    queries,
    web,
    webSearched: web.mode === 'tavily',
    notice: web.notice,
  });
}

async function handleStream(req, res, url, corsHeaders = {}) {
  const rawTarget = url.searchParams.get('path') ?? '';
  const target = (await resolveLocalFolderPath(rawTarget)) ?? rawTarget;

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    ...corsHeaders,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  req.on('close', () => {
    closed = true;
  });

  const send = (event, payload) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  send('ready', { at: Date.now() });

  try {
    const report = await inspectProject(target, {
      onProgress: (event) => send('progress', event),
    });
    if (report?.rootPath) recordRecentPath(report.rootPath);
    send('result', { data: report });
  } catch (error) {
    const code = error instanceof InspectorError ? error.code : 'SCAN_FAILED';
    send('failure', { message: error.message, code });
  } finally {
    if (!closed && !res.writableEnded) res.end();
  }
}

function deployerHttpStatus(error) {
  if (Number.isInteger(error?.statusCode)) return error.statusCode;
  const statuses = {
    UNAUTHORIZED: 401,
    PAIRING_FAILED: 401,
    PAIRING_UNAVAILABLE: 409,
    CONSENT_REQUIRED: 400,
    PAID_CONFIRMATION_REQUIRED: 400,
    INVALID_PROVIDER: 400,
    INVALID_ENV: 400,
    INVALID_CREDENTIALS: 400,
    CREDENTIALS_REQUIRED: 400,
    INVALID_BUILD_OPTIONS: 400,
    INVALID_DEPLOYMENT_OPTIONS: 400,
    INVALID_CANDIDATE: 400,
    INVALID_PROJECT_NAME: 400,
    CANDIDATE_EXPIRED: 410,
    JOB_NOT_FOUND: 404,
  };
  if (error instanceof DeployerError) return statuses[error.code] ?? 400;
  return 500;
}

function getBearerToken(req) {
  const value = req.headers.authorization;
  const match = typeof value === 'string' ? value.match(/^Bearer ([A-Za-z0-9._~+/-]+=*)$/) : null;
  return match?.[1] ?? '';
}

async function handleCloudflareStaticDeploy(req, res, url) {
  if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' });
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) {
    return sendJSON(res, 403, { error: 'This request must come from this LazyDeploy page.' });
  }
  const action = url.searchParams.get('action');
  try {
    if (action === 'upload') {
      const length = Number(req.headers['content-length'] ?? 0);
      if (length > MAX_STATIC_ASSET_BYTES) {
        return sendJSON(res, 413, { error: 'A static file exceeds Cloudflare Pages’ 25 MiB file limit.' });
      }
      const bytes = await readBytesBody(req, MAX_STATIC_ASSET_BYTES);
      const authorization = req.headers.authorization ?? '';
      const uploadToken = /^Bearer [A-Za-z0-9._~+/-]+=*$/.test(authorization)
        ? authorization.slice(7)
        : '';
      const result = await handleCloudflarePagesAction(
        {
          action,
          hash: req.headers['x-pages-hash'],
          contentType: req.headers['content-type'] || 'application/octet-stream',
        },
        { bytes, uploadToken },
      );
      return sendJSON(res, 200, result);
    }

    const body = await readJSONBody(req, MAX_STATIC_JSON_BYTES);
    if (body?.action !== action) return sendJSON(res, 400, { error: 'The Cloudflare deployment action is invalid.' });
    return sendJSON(res, 200, await handleCloudflarePagesAction(body));
  } catch (error) {
    const status = error instanceof CloudflareDeployError
      ? error.status
      : error?.statusCode ?? 502;
    return sendJSON(res, status, { error: error.message || 'Cloudflare deployment failed.' });
  }
}

const DEPLOYMENT_URL_HOSTS = {
  'cloudflare-pages': ['pages.dev'],
  netlify: ['netlify.app'],
  vercel: ['vercel.app'],
  railway: ['up.railway.app', 'railway.app'],
  render: ['onrender.com'],
  fly: ['fly.dev'],
  'firebase-hosting': ['web.app', 'firebaseapp.com'],
  'github-pages': ['github.io'],
};

function isProviderDeploymentUrl(provider, value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    return (DEPLOYMENT_URL_HOSTS[provider] ?? []).some(
      (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
}

async function writeJobEvent(res, token, jobId, event) {
  if (event.type !== 'complete') {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    return false;
  }

  const job = deployer.getJob(token, jobId);
  let health = null;
  if (job.status === 'succeeded' && job.result?.url) {
    if (isProviderDeploymentUrl(job.provider, job.result.url)) {
      try {
        health = await checkDeploymentHealth(job.result.url);
        health.message = health.healthy
          ? 'The live site responded successfully.'
          : `The deployment was accepted, but the site did not respond successfully yet${health.status ? ` (HTTP ${health.status})` : ''}.`;
      } catch (error) {
        health = { healthy: false, message: error.message };
      }
    } else {
      health = {
        healthy: false,
        message: 'Deployment finished, but no recognized provider URL was available for an automatic health check.',
      };
    }
  }
  res.write(`event: complete\ndata: ${JSON.stringify({ ...event, job, health })}\n\n`);
  return true;
}

async function handleJobEvents(req, res, token, jobId, url, corsHeaders) {
  const initialJob = deployer.getJob(token, jobId);
  const after = Number(url.searchParams.get('after') ?? 0);
  let lastSequence = Number.isInteger(after) && after >= 0 ? after : 0;
  const pending = [];
  let ready = false;
  let closed = false;
  let finished = false;
  let heartbeat;
  let unsubscribe = () => {};

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    ...corsHeaders,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    cleanup();
    if (!res.writableEnded) res.end();
  };
  res.on('close', () => {
    closed = true;
    cleanup();
  });

  const deliver = async (event) => {
    if (closed || finished || event.sequence <= lastSequence) return;
    lastSequence = event.sequence;
    try {
      if (await writeJobEvent(res, token, jobId, event)) finish();
    } catch (error) {
      if (!res.writableEnded) {
        res.write(`event: failure\ndata: ${JSON.stringify({ message: error.message, code: error.code ?? 'JOB_STREAM_FAILED' })}\n\n`);
      }
      finish();
    }
  };
  unsubscribe = deployer.subscribeJob(token, jobId, (event) => {
    if (!ready) pending.push(event);
    else void deliver(event);
  });

  res.write('retry: 2000\n\n');
  heartbeat = setInterval(() => {
    if (!closed && !finished) res.write(': keep-alive\n\n');
  }, 15_000);

  const events = deployer.getJobEvents(token, jobId, lastSequence);
  for (const event of events) {
    await deliver(event);
    if (finished) return;
  }
  ready = true;
  for (const event of pending) {
    await deliver(event);
    if (finished) return;
  }
  if (initialJob.status === 'succeeded' || initialJob.status === 'failed') {
    const latest = deployer.getJobEvents(token, jobId, lastSequence);
    for (const event of latest) {
      await deliver(event);
      if (finished) return;
    }
    if (!finished) finish();
  }
}

async function handleDeployerRoute(req, res, url, corsHeaders) {
  const parts = url.pathname.split('/').filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      throw Object.assign(new Error('Malformed deployer URL.'), { statusCode: 400 });
    }
  });
  const token = getBearerToken(req);

  if (parts.length === 3 && parts[2] === 'status' && req.method === 'GET') {
    return sendJSON(res, 200, { ok: true, name: 'LazyDeploy local companion', version: PACKAGE.version }, corsHeaders);
  }
  if (parts.length === 3 && parts[2] === 'pair' && req.method === 'POST') {
    const body = await readJSONBody(req);
    const pairedToken = deployer.pair(body.code);
    return sendJSON(res, 200, { token: pairedToken }, corsHeaders);
  }
  if (!deployer.authorize(token)) {
    return sendJSON(res, 401, { error: 'Pair this browser with the local companion first.', code: 'UNAUTHORIZED' }, corsHeaders);
  }

  if (parts.length === 3 && parts[2] === 'providers' && req.method === 'GET') {
    return sendJSON(res, 200, { providers: deployer.getProviders(token) }, corsHeaders);
  }
  if (parts.length === 4 && parts[2] === 'projects' && parts[3] === 'resolve' && req.method === 'POST') {
    const body = await readJSONBody(req);
    const candidates = await deployer.resolveProject(token, body.projectName);
    return sendJSON(res, 200, { candidates }, corsHeaders);
  }
  if (parts.length === 3 && parts[2] === 'build-plan' && req.method === 'GET') {
    const plan = await deployer.getBuildPlan(token, url.searchParams.get('candidateId'));
    return sendJSON(res, 200, plan, corsHeaders);
  }
  if (parts.length === 5 && parts[2] === 'providers' && parts[4] === 'auth' && req.method === 'POST') {
    const body = await readJSONBody(req);
    const result = await deployer.checkProviderAuth(token, parts[3], body.credentials ?? {});
    return sendJSON(res, 200, result, corsHeaders);
  }
  if (parts.length === 5 && parts[2] === 'providers' && parts[4] === 'login' && req.method === 'POST') {
    const result = await deployer.startProviderLogin(token, parts[3]);
    return sendJSON(res, 202, result, corsHeaders);
  }
  if (parts.length === 3 && parts[2] === 'build' && req.method === 'POST') {
    const body = await readJSONBody(req);
    const job = await deployer.startBuild(token, body);
    return sendJSON(res, 202, job, corsHeaders);
  }
  if (parts.length === 3 && parts[2] === 'start' && req.method === 'POST') {
    const body = await readJSONBody(req);
    const job = await deployer.startDeployment(token, body);
    return sendJSON(res, 202, job, corsHeaders);
  }
  if (parts.length === 5 && parts[2] === 'jobs' && parts[4] === 'events' && req.method === 'GET') {
    return handleJobEvents(req, res, token, parts[3], url, corsHeaders);
  }
  if (parts.length === 4 && parts[2] === 'jobs' && req.method === 'GET') {
    return sendJSON(res, 200, deployer.getJob(token, parts[3]), corsHeaders);
  }
  return sendJSON(res, 404, { error: 'Unknown deployer endpoint.' }, corsHeaders);
}

/* ------------------------------------------------------------------ */
/* Module 3 direct CLI auth & deploy SSE endpoints                     */
/* ------------------------------------------------------------------ */

async function resolveProjectCandidates(name) {
  const unique = await resolveLocalFolderPath(name);
  if (unique) return [{ name: path.basename(unique), path: unique }];
  return resolveDroppedName(name);
}

function runPickerCommand(cmd, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ enoent: error?.code === 'ENOENT', code: 1, stdout: '' });
      return;
    }
    let stdout = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      resolve({ enoent: error?.code === 'ENOENT', code: 1, stdout: '' });
    });
    child.once('close', (code) => {
      resolve({ enoent: false, code: Number.isInteger(code) ? code : 1, stdout });
    });
  });
}

async function pickFolderNative() {
  let result;
  if (process.platform === 'linux') {
    result = await runPickerCommand('zenity', ['--file-selection', '--directory', '--title=Select your project folder']);
    if (result.enoent) {
      result = await runPickerCommand('kdialog', ['--getexistingdirectory', os.homedir()]);
    }
  } else if (process.platform === 'darwin') {
    result = await runPickerCommand('osascript', ['-e', 'POSIX path of (choose folder with prompt "Select your project folder")']);
  } else if (process.platform === 'win32') {
    result = await runPickerCommand('powershell', [
      '-NoProfile',
      '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select your project folder'; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.SelectedPath }",
    ]);
  } else {
    return { ok: false, unavailable: true, cancelled: false, folderPath: null };
  }

  if (result.enoent) {
    return { ok: false, unavailable: true, cancelled: false, folderPath: null };
  }
  const picked = result.stdout.trim();
  if (result.code !== 0 || !picked) {
    return { ok: false, unavailable: false, cancelled: true, folderPath: null };
  }

  let resolved = picked;
  try {
    resolved = await realpath(picked);
  } catch {
    // Keep trimmed path.
  }
  recordRecentPath(resolved);
  return { ok: true, unavailable: false, cancelled: false, folderPath: resolved };
}

function isStageIgnoredPath(relPath) {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  const dirs = parts.slice(0, -1).map((p) => p.toLowerCase());
  if (dirs.some((d) => ['node_modules', '.git', '.venv', 'venv', 'dist'].includes(d))) {
    return true;
  }
  const base = parts.at(-1).toLowerCase();
  if (base === '.env' || (base.startsWith('.env.') && !['.env.example', '.env.sample'].includes(base))) {
    return true;
  }
  return false;
}

async function handleStage(req, res, corsHeaders) {
  const body = await readJSONBody(req, MAX_STAGE_JSON_BYTES);
  const rawName = typeof body?.projectName === 'string' ? body.projectName : 'project';
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'project';
  const files = Array.isArray(body?.files) ? body.files : null;
  if (!files || files.length === 0) {
    return sendJSON(res, 400, { error: 'Send a non-empty files array to stage.', code: 'INVALID_STAGE_PAYLOAD' }, corsHeaders);
  }

  const workspaceRoot = path.join(os.tmpdir(), 'lazydeploy-workspaces');
  const workspaceDir = path.join(workspaceRoot, `${slug}-${Date.now()}-${randomBytes(3).toString('hex')}`);
  await mkdir(workspaceDir, { recursive: true });
  const realWorkspace = await realpath(workspaceDir);

  let fileCount = 0;
  for (const item of files.slice(0, 10_000)) {
    const rawRel = typeof item?.path === 'string' ? item.path.replace(/\\/g, '/') : '';
    if (
      !rawRel ||
      rawRel.startsWith('/') ||
      rawRel.includes('\0') ||
      rawRel.split('/').some((seg) => !seg || seg === '.' || seg === '..') ||
      isStageIgnoredPath(rawRel)
    ) {
      continue;
    }

    const dest = path.resolve(realWorkspace, rawRel);
    if (!dest.startsWith(realWorkspace + path.sep)) continue;

    await mkdir(path.dirname(dest), { recursive: true });
    if (typeof item.contentBase64 === 'string') {
      await writeFile(dest, Buffer.from(item.contentBase64, 'base64'));
    } else if (typeof item.content === 'string') {
      await writeFile(dest, item.content, 'utf8');
    } else {
      continue;
    }
    fileCount += 1;
  }

  recordRecentPath(realWorkspace);
  return sendJSON(res, 200, { ok: true, folderPath: realWorkspace, fileCount }, corsHeaders);
}

function openSseStream(req, res, corsHeaders) {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    ...corsHeaders,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': keep-alive\n\n');
  }, 15_000);

  req.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
  });

  const emit = (event) => {
    if (closed || res.writableEnded) return;
    const type = event?.type || 'log';
    res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.flush?.();
  };

  const end = () => {
    clearInterval(heartbeat);
    if (!closed && !res.writableEnded) res.end();
  };

  return { emit, end, isClosed: () => closed };
}

async function handleAuthStatus(req, res, url, corsHeaders) {
  const provider = url.searchParams.get('provider') ?? '';
  if (!provider) {
    return sendJSON(res, 400, { error: 'Query parameter "provider" is required.', code: 'INVALID_PROVIDER' }, corsHeaders);
  }
  try {
    const status = await checkAuthStatus(provider);
    return sendJSON(res, 200, { ok: true, ...status }, corsHeaders);
  } catch (error) {
    return sendJSON(
      res,
      error?.code === 'INVALID_PROVIDER' ? 400 : 500,
      { error: error.message || 'Auth status check failed.', code: error.code ?? 'AUTH_STATUS_FAILED' },
      corsHeaders,
    );
  }
}

async function handleAuthLoginStream(req, res, url, corsHeaders) {
  let provider = url.searchParams.get('provider') ?? '';
  let loginCode = url.searchParams.get('code') ?? url.searchParams.get('loginCode') ?? '';
  if (req.method === 'POST') {
    try {
      const body = await readJSONBody(req, 16_384);
      if (typeof body?.provider === 'string' && body.provider.trim()) provider = body.provider.trim();
      if (typeof body?.code === 'string') loginCode = body.code;
      else if (typeof body?.loginCode === 'string') loginCode = body.loginCode;
    } catch (error) {
      return sendJSON(
        res,
        Number(error?.statusCode) || 400,
        { error: error.message || 'Invalid login request body.' },
        corsHeaders,
      );
    }
  }
  const { emit, end } = openSseStream(req, res, corsHeaders);
  if (!provider) {
    emit({ type: 'error', message: 'Query parameter "provider" is required.' });
    end();
    return;
  }
  try {
    await startCliLogin(provider, emit, loginCode ? { loginCode } : {});
  } catch (error) {
    emit({ type: 'error', message: error.message || 'CLI login failed.', code: error.code ?? 'LOGIN_FAILED' });
  } finally {
    end();
  }
}

async function handleDeployStream(req, res, corsHeaders, { resume = false } = {}) {
  const body = await readJSONBody(req);
  const { emit, end } = openSseStream(req, res, corsHeaders);
  try {
    await executeDeploy(
      {
        ...body,
        billingConfirmed: resume ? true : body?.billingConfirmed,
      },
      emit,
      {
        resolveProjectName: async (name) => {
          const unique = await resolveLocalFolderPath(name);
          if (unique) return [{ path: unique }];
          return resolveDroppedName(name);
        },
      },
    );
  } catch (error) {
    emit({ type: 'error', message: error.message || 'Deployment failed.', code: error.code ?? 'DEPLOY_FAILED' });
  } finally {
    end();
  }
}

/* ------------------------------------------------------------------ */
/* routing                                                             */
/* ------------------------------------------------------------------ */

async function route(req, res) {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? HOST}`);
  const { pathname } = url;

  if (!isLoopbackHost(req.headers.host ?? '')) {
    return sendJSON(res, 403, { error: 'LazyDeploy only answers requests addressed to localhost.' });
  }

  let corsHeaders = {};
  if (pathname.startsWith('/api/') && pathname !== '/api/static-deploy/cloudflare') {
    try {
      corsHeaders = deployerCorsHeaders(req);
    } catch (error) {
      return sendJSON(res, deployerHttpStatus(error), { error: error.message, code: 'ORIGIN_NOT_ALLOWED' });
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...SECURITY_HEADERS, ...corsHeaders });
      return res.end();
    }
  } else if (req.method === 'OPTIONS') {
    try {
      corsHeaders = deployerCorsHeaders(req);
    } catch (error) {
      return sendJSON(res, deployerHttpStatus(error), { error: error.message, code: 'ORIGIN_NOT_ALLOWED' });
    }
    res.writeHead(204, { ...SECURITY_HEADERS, ...corsHeaders });
    return res.end();
  }

  if (pathname === '/api/deployer' || pathname.startsWith('/api/deployer/')) {
    try {
      return await handleDeployerRoute(req, res, url, corsHeaders);
    } catch (error) {
      return sendJSON(
        res,
        deployerHttpStatus(error),
        { error: error.message || 'Local deployment request failed.', code: error.code ?? 'DEPLOYER_ERROR' },
        corsHeaders,
      );
    }
  }

  if (pathname === '/api/health') {
    return sendJSON(res, 200, {
      ok: true,
      mode: 'local-companion',
      name: PACKAGE.name,
      version: PACKAGE.version,
      provider: 'local',
      platform: process.platform,
      node: process.version,
      ...(launchCwdState ? { launchCwd: launchCwdState } : {}),
    }, corsHeaders);
  }

  if (pathname === '/api/auth/session') {
    if (req.method !== 'GET') return sendJSON(res, 405, { error: 'Use GET.' }, corsHeaders);
    return proxyAccountRequest(req, res, corsHeaders, { upstreamPath: pathname, method: 'GET' });
  }

  if (pathname === '/api/auth/firebase/config') {
    if (req.method !== 'GET') return sendJSON(res, 405, { error: 'Use GET.' }, corsHeaders);
    return proxyAccountRequest(req, res, corsHeaders, { upstreamPath: pathname, method: 'GET' });
  }

  if (pathname === '/api/auth/firebase/session') {
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' }, corsHeaders);
    const originError = localOriginError(req);
    if (originError) return sendJSON(res, 403, { error: originError }, corsHeaders);
    try {
      const body = await readJSONBody(req, 32_768);
      return await proxyAccountRequest(req, res, corsHeaders, { upstreamPath: pathname, method: 'POST', body });
    } catch (error) {
      return sendJSON(res, Number(error.statusCode) || 400, { error: error.message }, corsHeaders);
    }
  }

  if (pathname === '/api/auth/logout') {
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' }, corsHeaders);
    const originError = localOriginError(req);
    if (originError) return sendJSON(res, 403, { error: originError }, corsHeaders);
    return proxyAccountRequest(req, res, corsHeaders, { upstreamPath: pathname, method: 'POST' });
  }

  if (pathname === '/api/auth/google/start') {
    if (req.method !== 'GET') return sendJSON(res, 405, { error: 'Use GET.' }, corsHeaders);
    // The Google OAuth client's callback is registered on the hosted site, so
    // start the same flow there. Email sign-in and saved scans stay local-first
    // through the account proxy above.
    res.writeHead(302, {
      ...SECURITY_HEADERS,
      Location: `${accountOrigin()}/api/auth/google/start`,
      'Cache-Control': 'no-store',
      'Content-Length': '0',
    });
    return res.end();
  }

  if (pathname === '/api/reports') {
    if (req.method === 'GET') {
      return proxyAccountRequest(req, res, corsHeaders, { upstreamPath: pathname, method: 'GET' });
    }
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use GET or POST.' }, corsHeaders);
    const originError = localOriginError(req);
    if (originError) return sendJSON(res, 403, { error: originError }, corsHeaders);
    try {
      const body = await readJSONBody(req, 32_768);
      return await proxyAccountRequest(req, res, corsHeaders, { upstreamPath: pathname, method: 'POST', body });
    } catch (error) {
      return sendJSON(res, Number(error.statusCode) || 400, { error: error.message }, corsHeaders);
    }
  }

  if (/^\/api\/reports\/[0-9a-f-]{36}$/i.test(pathname)) {
    if (req.method !== 'DELETE') return sendJSON(res, 405, { error: 'Use DELETE.' }, corsHeaders);
    const originError = localOriginError(req);
    if (originError) return sendJSON(res, 403, { error: originError }, corsHeaders);
    return proxyAccountRequest(req, res, corsHeaders, { upstreamPath: pathname, method: 'DELETE' });
  }

  if (pathname === '/api/auth/status') {
    if (req.method !== 'GET') return sendJSON(res, 405, { error: 'Use GET.' }, corsHeaders);
    return handleAuthStatus(req, res, url, corsHeaders);
  }

  if (pathname === '/api/auth/login') {
    if (req.method !== 'GET' && req.method !== 'POST') return sendJSON(res, 405, { error: 'Use GET or POST.' }, corsHeaders);
    return handleAuthLoginStream(req, res, url, corsHeaders);
  }

  if (pathname === '/api/providers') {
    if (req.method !== 'GET') return sendJSON(res, 405, { error: 'Use GET.' }, corsHeaders);
    return sendJSON(res, 200, { providers: listProviderMetadata() }, corsHeaders);
  }

  if (pathname === '/api/deploy/resume') {
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' }, corsHeaders);
    return handleDeployStream(req, res, corsHeaders, { resume: true });
  }

  if (pathname === '/api/deploy') {
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' }, corsHeaders);
    return handleDeployStream(req, res, corsHeaders, { resume: false });
  }

  if (pathname === '/api/static-deploy/cloudflare') {
    return handleCloudflareStaticDeploy(req, res, url);
  }

  if (pathname === '/api/pick-folder') {
    if (req.method !== 'GET') return sendJSON(res, 405, { error: 'Use GET.' }, corsHeaders);
    const picked = await pickFolderNative();
    return sendJSON(res, 200, picked, corsHeaders);
  }

  if (pathname === '/api/stage') {
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' }, corsHeaders);
    return handleStage(req, res, corsHeaders);
  }

  if (pathname === '/api/browse') {
    const listing = await listDirectory(url.searchParams.get('path') ?? '');
    return sendJSON(res, 200, listing, corsHeaders);
  }

  if (pathname === '/api/resolve') {
    const name = (url.searchParams.get('name') ?? '').trim();
    if (!name) return sendJSON(res, 400, { error: 'A folder name is required.' }, corsHeaders);
    const candidates = await resolveProjectCandidates(name);
    return sendJSON(res, 200, { name, candidates }, corsHeaders);
  }

  if (pathname === '/api/inspect/stream') {
    return handleStream(req, res, url, corsHeaders);
  }

  if (pathname === '/api/inspect') {
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' }, corsHeaders);
    return handleInspect(req, res, corsHeaders);
  }

  if (pathname === '/api/match') {
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' }, corsHeaders);
    return handleMatch(req, res);
  }

  if (pathname === '/api/search-hosts') {
    if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Use POST.' }, corsHeaders);
    return handleSearchHosts(req, res);
  }

  if (pathname.startsWith('/api/')) {
    return sendJSON(res, 404, { error: 'Unknown endpoint.' }, corsHeaders);
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(res, pathname);
  }

  return sendJSON(res, 405, { error: 'Method not allowed.' });
}

function createHttpServer() {
  return http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      let corsHeaders = {};
      try {
        corsHeaders = deployerCorsHeaders(req);
      } catch {
        corsHeaders = {};
      }
      const status = Number(error.statusCode) || (error instanceof InspectorError ? 400 : 500);
      sendJSON(res, status, {
        error: error.message || 'Unexpected server error.',
        code: error.code ?? 'SERVER_ERROR',
      }, corsHeaders);
    });
  });
}

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const options = { port: Number(process.env.PORT) || DEFAULT_PORT, open: false, target: '' };

  for (const arg of argv) {
    if (arg === '--open' || arg === '-o') options.open = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--port=')) options.port = Number(arg.slice('--port='.length)) || DEFAULT_PORT;
    else if (arg === '--port' || arg === '-p') options.expectPort = true;
    else if (options.expectPort) {
      options.port = Number(arg) || DEFAULT_PORT;
      options.expectPort = false;
    } else if (!arg.startsWith('-')) options.target = arg;
  }

  return options;
}

/** Open a URL with the operating system's built-in browser launcher. */
export function openInBrowser(url) {
  const target = String(url);
  const commands =
    process.platform === 'darwin'
      ? [['open', [target]]]
      : process.platform === 'win32'
        ? [['cmd', ['/c', 'start', '', target]]]
        : [['xdg-open', [target]], ['gio', ['open', target]]];

  for (const [command, args] of commands) {
    try {
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', () => {});
      child.unref();
      return true;
    } catch {
      /* try the next opener */
    }
  }
  return false;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

/**
 * Start the loopback companion.
 *
 * All package assets are resolved from HERE, so callers can start this from
 * inside any user project. `launchCwd` is the folder the CLI was invoked in;
 * it is exposed on /api/health only when it is outside LazyDeploy's own tree.
 */
export async function startServer({ port = DEFAULT_PORT, launchCwd = null } = {}) {
  const requestedPort = Number(port);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw Object.assign(new Error('Port must be an integer between 0 and 65535.'), { code: 'INVALID_PORT' });
  }

  launchCwdState = resolveLaunchCwd(launchCwd);
  deployerPairingCode = randomBytes(4).toString('hex').toUpperCase();
  deployer = createCompanionDeployer();

  const server = createHttpServer();
  const actualPort = await listen(server, requestedPort);
  activePort = actualPort;

  let closing = null;
  const close = () => {
    if (closing) return closing;
    closing = new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
    return closing;
  };

  return {
    server,
    port: actualPort,
    url: `http://${HOST}:${actualPort}`,
    pairingCode: deployerPairingCode,
    launchCwd: launchCwdState,
    close,
  };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(modulePath);
  } catch {
    return path.resolve(entry) === modulePath;
  }
}

async function startDirect() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    process.stdout.write(
      [
        'LazyDeploy — local companion',
        '',
        'Usage: node server.js [project-path] [options]',
        '',
        'Options:',
        '  -p, --port <n>   port to listen on (default 4322)',
        '  -o, --open       open the wizard in your browser',
        '  -h, --help       show this help',
        '',
      ].join('\n'),
    );
    return;
  }

  const candidateLaunchCwd = options.target
    ? path.resolve(expandHome(options.target))
    : process.cwd();

  let started = null;
  let port = options.port;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      started = await startServer({ port, launchCwd: candidateLaunchCwd });
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt === 11) throw error;
      port += 1;
    }
  }

  const dim = process.stdout.isTTY ? '\u001b[2m' : '';
  const cyan = process.stdout.isTTY ? '\u001b[36m' : '';
  const bold = process.stdout.isTTY ? '\u001b[1m' : '';
  const reset = process.stdout.isTTY ? '\u001b[0m' : '';

  process.stdout.write(
    [
      '',
      `  ${cyan}${bold}LAZYDEPLOY${reset} ${dim}// local companion${reset}`,
      '',
      `  ${dim}→${reset} ${bold}${started.url}${reset}`,
      `  ${dim}bound to ${HOST} · nothing leaves this machine${reset}`,
      `  ${dim}one-time companion code: ${reset}${bold}${started.pairingCode}${reset}`,
      '',
    ].join('\n'),
  );

  if (options.open) openInBrowser(started.url);

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    started.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isDirectRun()) {
  startDirect().catch((error) => {
    process.stderr.write(`LazyDeploy could not start: ${error.message}\n`);
    process.exitCode = 1;
  });
}
