import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile, realpath, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { checkAuthStatus } from './authManager.js';
import { startGitHubDeviceLogin } from './githubApi.js';
import { deployNetlify } from './providers/netlify.js';
import { deployVercel } from './providers/vercel.js';
import { deployFly } from './providers/fly.js';
import { deployFirebase } from './providers/firebase.js';
import { deployGitHubPages } from './providers/githubPages.js';

const TOKEN_TTL_MS = 30 * 60 * 1000;
const CANDIDATE_TTL_MS = 5 * 60 * 1000;
const JOB_TTL_MS = 60 * 60 * 1000;
const PROVIDER_IDS = ['cloudflare-pages', 'netlify', 'vercel', 'railway', 'render', 'fly', 'firebase-hosting', 'github-pages'];
const PUBLIC_ENV_PREFIXES = ['VITE_', 'NEXT_PUBLIC_', 'REACT_APP_'];
const PROVIDER_CLI_TOOLS = {
  'cloudflare-pages': { executable: 'wrangler', packageName: 'wrangler' },
  netlify: { executable: 'netlify', packageName: 'netlify-cli' },
  vercel: { executable: 'vercel', packageName: 'vercel' },
  railway: { executable: 'railway', packageName: '@railway/cli' },
  fly: { executable: 'flyctl', packageName: 'flyctl' },
  firebase: { executable: 'firebase-tools', packageName: 'firebase-tools' },
};
const NON_NODE_BUILD_FILES = [
  { names: ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'], label: 'Python' },
  { names: ['go.mod'], label: 'Go' },
  { names: ['Dockerfile', 'docker-compose.yml', 'compose.yaml', 'compose.yml'], label: 'Docker' },
  { names: ['Cargo.toml'], label: 'Rust' },
  { names: ['Gemfile'], label: 'Ruby' },
  { names: ['pom.xml', 'build.gradle', 'build.gradle.kts'], label: 'Java' },
];

const PROVIDERS = Object.freeze({
  'cloudflare-pages': {
    id: 'cloudflare-pages',
    name: 'Cloudflare Pages',
    billingUrl: 'https://dash.cloudflare.com/?to=/:account/billing',
    tierSignal: 'A free tier is available; usage and account billing are not verified.',
    paidConfirmationRequired: true,
    deployment: 'Uploads a local static output directory using the Wrangler CLI.',
    login: ['wrangler', ['login']],
    status: ['wrangler', ['whoami']],
  },
  netlify: {
    id: 'netlify',
    name: 'Netlify',
    billingUrl: 'https://app.netlify.com/billing',
    tierSignal: 'A free tier is available; usage and account billing are not verified.',
    paidConfirmationRequired: true,
    deployment: 'Uploads a local static output directory using the Netlify CLI.',
    login: ['netlify', ['login']],
    status: ['netlify', ['api', 'getCurrentUser']],
  },
  vercel: {
    id: 'vercel',
    name: 'Vercel',
    billingUrl: 'https://vercel.com/account/billing',
    tierSignal: 'A free tier is available; usage and account billing are not verified.',
    paidConfirmationRequired: true,
    deployment: 'Uploads a local static output directory using the Vercel CLI.',
    login: ['vercel', ['login']],
    status: ['vercel', ['whoami']],
  },
  railway: {
    id: 'railway',
    name: 'Railway',
    billingUrl: 'https://railway.com/account/billing',
    tierSignal: 'Usage-based billing may apply; billing status is not verified.',
    paidConfirmationRequired: true,
    deployment: 'Uploads the selected local project using the Railway CLI; potentially billable.',
    login: ['railway', ['login']],
    status: ['railway', ['whoami']],
  },
  render: {
    id: 'render',
    name: 'Render',
    billingUrl: 'https://dashboard.render.com/billing',
    tierSignal: 'Service plan and billing status cannot be reliably verified here.',
    paidConfirmationRequired: true,
    deployment:
      'Triggers a deploy for an existing Git-connected service. Render deploy API cannot receive a local source folder.',
    login: null,
    status: null,
  },
  fly: {
    id: 'fly',
    name: 'Fly.io',
    billingUrl: 'https://fly.io/dashboard/personal/billing',
    tierSignal: 'Fly.io billing is not verified here; a paid plan or billing method may be required before deploying.',
    paidConfirmationRequired: true,
    deployment: 'Builds and deploys a local folder using the Fly.io CLI (flyctl); creates a fly.toml app when needed.',
    login: ['flyctl', ['auth', 'login']],
    status: ['flyctl', ['auth', 'whoami']],
  },
  'firebase-hosting': {
    id: 'firebase-hosting',
    name: 'Firebase Hosting',
    billingUrl: 'https://console.firebase.google.com/',
    tierSignal: 'A generous free tier is available; usage and billing are not verified here.',
    paidConfirmationRequired: false,
    deployment: 'Deploys a static build directory to Firebase Hosting using the Firebase CLI (npx -y firebase-tools).',
    login: ['firebase-tools', ['login']],
    status: ['firebase-tools', ['projects:list', '--json']],
  },
  'github-pages': {
    id: 'github-pages',
    name: 'GitHub Pages',
    billingUrl: 'https://github.com/settings/billing',
    tierSignal: 'GitHub Pages billing is not verified here; free for public repositories, no billing method required.',
    paidConfirmationRequired: false,
    deployment: 'Publishes static build output to a GitHub Pages repository using GitHub Device Flow and the REST API.',
    login: null,
    status: null,
  },
});

export class DeployerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DeployerError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new DeployerError(code, message);
}

function isNonEmptyString(value, maxLength = 200) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validBearerToken(value) {
  return typeof value === 'string' && value.length <= 4096 &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}

function validGitRepository(value) {
  if (!isNonEmptyString(value, 2048)) return false;
  try {
    const url = new URL(value);
    return ['https:', 'ssh:'].includes(url.protocol) && !url.username && !url.password &&
      url.hostname.includes('.') && !url.hostname.endsWith('.local') && url.hostname !== 'localhost';
  } catch {
    return false;
  }
}

function safeProjectName(name) {
  return isNonEmptyString(name, 100) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

function validateProvider(provider) {
  if (!PROVIDER_IDS.includes(provider)) fail('INVALID_PROVIDER', 'Unsupported deployment provider.');
  return PROVIDERS[provider];
}

function providerList() {
  return PROVIDER_IDS.map((id) => {
    const { login, status, ...metadata } = PROVIDERS[id];
    return {
      ...metadata,
      loginCommand: login ? { executable: login[0], args: [...login[1]] } : null,
      statusCommand: status ? { executable: status[0], args: [...status[1]] } : null,
    };
  });
}

function constantTimeStringEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (left.length > 256 || right.length > 256) return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  const sameLength = a.length === b.length;
  const compareA = sameLength ? a : Buffer.alloc(b.length);
  const compareB = b;
  const equal = timingSafeEqual(compareA, compareB);
  return sameLength && equal;
}

function makeErrorRecord(error, fallback = 'Operation failed.', secrets = []) {
  if (error instanceof DeployerError) {
    return { code: error.code, message: scrubText(error.message, secrets) };
  }
  if (error?.code === 'ENOENT') {
    return { code: 'COMMAND_NOT_FOUND', message: 'The required provider CLI is not installed or is unavailable.' };
  }
  if (typeof error?.code === 'string' && typeof error?.message === 'string') {
    return { code: error.code, message: scrubText(error.message, secrets) };
  }
  return { code: 'OPERATION_FAILED', message: fallback };
}

function scrubText(text, secrets = []) {
  let value = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      value = value.split(secret).join('[REDACTED]');
    }
  }
  return value
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g, '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:token|access[_ -]?token|api[_ -]?key|password)\s*[:=]\s*["']?[^"' \t,;]+/gi, 'credential=[REDACTED]')
    .slice(0, 4000);
}

function lastMeaningfulLine(text) {
  const lines = String(text ?? '')
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1)?.slice(-500) ?? null;
}

function commandFailureMessage(fallback, result) {
  const detail = lastMeaningfulLine(result?.stderr) ?? lastMeaningfulLine(result?.output);
  return detail ? `${fallback} ${detail}` : fallback;
}

function sensitiveEnvironmentValues(env) {
  return Object.entries(env ?? {})
    .filter(([key, value]) => /(TOKEN|SECRET|PASSWORD|API_KEY|AUTH|CREDENTIAL)/i.test(key) &&
      typeof value === 'string' && value.length > 0)
    .map(([, value]) => value);
}

function validEnv(env, secretKeys) {
  if (env === undefined) env = {};
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    fail('INVALID_ENV', 'Environment values must be an object of string values.');
  }
  const keys = Object.keys(env);
  if (keys.length > 100) fail('INVALID_ENV', 'Too many environment values were supplied.');
  const secrets = [];
  for (const key of keys) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof env[key] !== 'string' || env[key].length > 8192) {
      fail('INVALID_ENV', 'Environment variable names or values are invalid.');
    }
    secrets.push(env[key]);
  }
  if (secretKeys !== undefined && (!Array.isArray(secretKeys) || secretKeys.some((key) => !keys.includes(key)))) {
    fail('INVALID_ENV', 'Secret environment keys must name supplied environment values.');
  }
  const explicitlySecret = new Set(secretKeys ?? []);
  const publicNames = keys.filter((key) => PUBLIC_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)));
  const falselySecret = publicNames.filter((key) => explicitlySecret.has(key));
  if (falselySecret.length) {
    fail(
      'PUBLIC_ENV_NOT_SECRET',
      'VITE_, NEXT_PUBLIC_, and REACT_APP_ values are exposed to browser code and cannot be treated as secrets.',
    );
  }
  return { values: { ...env }, secrets, publicNames };
}

function parsePackageManager(packageJson, projectPath) {
  const managerFromField = typeof packageJson.packageManager === 'string'
    ? packageJson.packageManager.split('@')[0]
    : null;
  const files = {
    npm: 'package-lock.json',
    pnpm: 'pnpm-lock.yaml',
    yarn: 'yarn.lock',
    bun: 'bun.lock',
  };
  if (managerFromField && Object.hasOwn(files, managerFromField)) {
    return { name: managerFromField, lockfile: files[managerFromField] };
  }
  for (const [name, lockfile] of Object.entries(files)) {
    try {
      if (existsSync(path.join(projectPath, lockfile)) ||
          (name === 'bun' && existsSync(path.join(projectPath, 'bun.lockb')))) return { name, lockfile };
    } catch {
      // Ignore inaccessible lockfiles and fall through to npm's safe default.
    }
  }
  return { name: 'npm', lockfile: null };
}

function buildCommands(manager, hasBuildScript) {
  const installArgs = {
    npm: ['install', '--no-audit', '--no-fund'],
    pnpm: ['install', '--no-frozen-lockfile'],
    yarn: ['install', '--non-interactive'],
    bun: ['install'],
  }[manager];
  const buildArgs = {
    npm: ['run', 'build'],
    pnpm: ['run', 'build'],
    yarn: ['run', 'build'],
    bun: ['run', 'build'],
  }[manager];
  const executables = { npm: 'npm', pnpm: 'pnpm', yarn: 'yarn', bun: 'bun' };
  return {
    install: { executable: executables[manager], args: installArgs },
    build: hasBuildScript ? { executable: executables[manager], args: buildArgs } : null,
  };
}

function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function assertSafeHttpsUrl(input) {
  if (!isNonEmptyString(input, 2048)) return null;
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname.includes('.') || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    return null;
  }
  if (net.isIP(hostname) && !isPublicAddress(hostname)) return null;
  return parsed.href;
}

function isPublicAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const octets = address.split('.').map(Number);
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 192 && b === 88 && c === 99) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized === '::' || normalized === '::1' || normalized.startsWith('fc') ||
        normalized.startsWith('fd') || normalized.startsWith('ff') || /^fe[89ab]/.test(normalized)) return false;
    const mapped = normalized.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicAddress(mapped[1]);
    const mappedHex = normalized.match(/::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const high = Number.parseInt(mappedHex[1], 16);
      const low = Number.parseInt(mappedHex[2], 16);
      return isPublicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    const firstHextet = Number.parseInt(normalized.split(':')[0], 16);
    return firstHextet >= 0x2000 && firstHextet <= 0x3fff &&
      !normalized.startsWith('2001:db8:') && !normalized.startsWith('2001:0:') &&
      !normalized.startsWith('2002:');
  }
  return false;
}

export function extractDeploymentUrl(output) {
  if (typeof output !== 'string') return null;
  const matches = output.match(/https:\/\/[^\s"'<>`]+/gi) ?? [];
  for (const candidate of matches) {
    const clean = candidate.replace(/[),.;\]}]+$/g, '');
    const safe = assertSafeHttpsUrl(clean);
    if (safe) return new URL(safe).origin;
  }
  return null;
}

export async function checkDeploymentHealth(input, options = {}) {
  const url = assertSafeHttpsUrl(input);
  if (!url) fail('INVALID_HEALTH_URL', 'Health checks require a public HTTPS URL.');
  const attempts = Number.isInteger(options.attempts) ? Math.min(5, Math.max(1, options.attempts)) : 3;
  const delayMs = Number.isFinite(options.delayMs) ? Math.min(5000, Math.max(0, options.delayMs)) : 500;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.min(10000, Math.max(100, options.timeoutMs)) : 3000;
  const lookup = options.lookup ?? dnsLookup;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '');
  let addresses;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    fail('HEALTH_LOOKUP_FAILED', 'The health-check hostname could not be resolved.');
  }
  if (!Array.isArray(addresses) || addresses.length === 0 ||
      addresses.some((entry) => !entry || typeof entry.address !== 'string' || !isPublicAddress(entry.address))) {
    fail('INVALID_HEALTH_URL', 'Health checks cannot target private or non-public network addresses.');
  }
  if (typeof fetchImpl !== 'function') fail('HEALTH_CHECK_UNAVAILABLE', 'HTTPS health checks are unavailable.');

  let lastStatus = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = response.status;
      if (response.status >= 200 && response.status < 300) {
        return { healthy: true, attempts: attempt, status: response.status, url };
      }
    } catch {
      lastStatus = null;
    }
    if (attempt < attempts) await wait(delayMs);
  }
  return { healthy: false, attempts, status: lastStatus, url };
}

export class Deployer {
  #pairingCode;
  #pairingConsumed = false;
  #pairAttempts = 0;
  #tokens = new Map();
  #candidates = new Map();
  #jobs = new Map();
  #resolveProjectName;
  #spawn;
  #fetch;
  #clock;
  #tokenTtlMs;
  #candidateTtlMs;
  #jobTtlMs;
  #maxPairAttempts;
  #commandTimeoutMs;
  #events = new EventEmitter();

  constructor({
    pairingCode,
    resolveProjectName,
    spawnImpl = nodeSpawn,
    fetchImpl = globalThis.fetch,
    clock = Date.now,
    tokenTtlMs = TOKEN_TTL_MS,
    candidateTtlMs = CANDIDATE_TTL_MS,
    jobTtlMs = JOB_TTL_MS,
    maxPairAttempts = 5,
    commandTimeoutMs = 20 * 60 * 1000,
  } = {}) {
    if (!isNonEmptyString(pairingCode, 256) || typeof resolveProjectName !== 'function') {
      fail('INVALID_CONFIGURATION', 'A pairing code and project-name resolver are required.');
    }
    this.#pairingCode = pairingCode;
    this.#resolveProjectName = resolveProjectName;
    this.#spawn = spawnImpl;
    this.#fetch = fetchImpl;
    this.#clock = clock;
    this.#tokenTtlMs = Math.max(1000, tokenTtlMs);
    this.#candidateTtlMs = Math.max(1000, candidateTtlMs);
    this.#jobTtlMs = Math.max(1000, jobTtlMs);
    this.#maxPairAttempts = Math.max(1, maxPairAttempts);
    this.#commandTimeoutMs = Math.min(60 * 60 * 1000, Math.max(1000, commandTimeoutMs));
  }

  pair(code) {
    if (this.#pairingConsumed || this.#pairAttempts >= this.#maxPairAttempts) {
      fail('PAIRING_UNAVAILABLE', 'Pairing is unavailable; restart the local companion to try again.');
    }
    this.#pairAttempts += 1;
    if (!constantTimeStringEqual(code, this.#pairingCode)) fail('PAIRING_FAILED', 'Pairing code is invalid.');
    this.#pairingConsumed = true;
    this.#pairingCode = null;
    const token = randomBytes(32).toString('base64url');
    this.#tokens.set(token, this.#clock() + this.#tokenTtlMs);
    return token;
  }

  authorize(token) {
    if (typeof token !== 'string' || !this.#tokens.has(token)) return false;
    const expiresAt = this.#tokens.get(token);
    if (expiresAt <= this.#clock()) {
      this.#tokens.delete(token);
      this.#dropTokenState(token);
      return false;
    }
    return true;
  }

  getProviders(token) {
    this.#requireAuth(token);
    return providerList();
  }

  async resolveProject(token, projectName) {
    this.#requireAuth(token);
    if (!safeProjectName(projectName)) fail('INVALID_PROJECT_NAME', 'Project name is invalid.');
    let rawCandidates;
    try {
      rawCandidates = await this.#resolveProjectName(projectName);
    } catch {
      fail('PROJECT_RESOLUTION_FAILED', 'The selected project could not be resolved.');
    }
    if (!Array.isArray(rawCandidates)) fail('PROJECT_RESOLUTION_FAILED', 'Project resolver returned no candidate list.');
    const results = [];
    for (const entry of rawCandidates.slice(0, 20)) {
      const suppliedPath = typeof entry === 'string' ? entry : entry?.path;
      if (typeof suppliedPath !== 'string' || !path.isAbsolute(suppliedPath)) continue;
      try {
        const absolutePath = await realpath(suppliedPath);
        if (!(await stat(absolutePath)).isDirectory()) continue;
        const id = randomBytes(18).toString('base64url');
          const proposedName = typeof entry === 'object' && isNonEmptyString(entry.displayName, 100)
            ? entry.displayName
            : path.basename(absolutePath);
          const displayName = /[\\/]/.test(proposedName) ? path.basename(proposedName) : proposedName;
          this.#candidates.set(id, {
          absolutePath,
          displayName: displayName.replace(/[\r\n]/g, '').slice(0, 100),
          token,
          expiresAt: this.#clock() + this.#candidateTtlMs,
        });
        results.push({ id, displayName: displayName.replace(/[\r\n]/g, '').slice(0, 100) });
      } catch {
        // Invalid, missing, or inaccessible paths are not exposed as candidates.
      }
    }
    return results;
  }

  async getBuildPlan(token, candidateId) {
    this.#requireAuth(token);
    const candidate = this.#getCandidate(token, candidateId);
    const remoteBuildRuntime = NON_NODE_BUILD_FILES.find(({ names }) =>
      names.some((name) => existsSync(path.join(candidate.absolutePath, name))),
    );
    if (remoteBuildRuntime) {
      return {
        supported: false,
        kind: 'remote-backend',
        runtime: remoteBuildRuntime.label,
        hasBuildScript: false,
        packageManager: null,
        commands: null,
        reason: `This looks like a ${remoteBuildRuntime.label} backend. LazyDeploy will not run npm here; use Railway or an existing Git-connected Render service so the provider can build it remotely.`,
      };
    }

    const packagePath = path.join(candidate.absolutePath, 'package.json');
    if (!existsSync(packagePath)) {
      if (existsSync(path.join(candidate.absolutePath, 'index.html'))) {
        return {
          supported: true,
          kind: 'static',
          hasBuildScript: false,
          packageManager: null,
          commands: null,
          outputDir: '.',
          reason: 'Static HTML/CSS/JS site detected. No package.json or build command is needed; the project root will be deployed directly.',
        };
      }
      return {
        supported: false,
        kind: 'unknown',
        hasBuildScript: false,
        packageManager: null,
        commands: null,
        reason: 'No package.json or root index.html was found. No local install or build command will run.',
      };
    }

    let packageJson;
    try {
      if ((await stat(packagePath)).size > 1024 * 1024) {
        return {
          supported: false,
          kind: 'unknown',
          hasBuildScript: false,
          reason: 'package.json is too large to inspect safely. No local command will run.',
          packageManager: null,
          commands: null,
        };
      }
      packageJson = JSON.parse(await readFile(packagePath, 'utf8'));
    } catch {
      return {
        supported: false,
        kind: existsSync(path.join(candidate.absolutePath, 'index.html')) ? 'static' : 'unknown',
        hasBuildScript: false,
        reason: 'No valid package.json was found. No local package command will run.',
        packageManager: null,
        commands: null,
      };
    }
    if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
      return {
        supported: false,
        kind: existsSync(path.join(candidate.absolutePath, 'index.html')) ? 'static' : 'unknown',
        hasBuildScript: false,
        reason: 'No valid package.json was found. No local package command will run.',
        packageManager: null,
        commands: null,
      };
    }
    const manager = parsePackageManager(packageJson, candidate.absolutePath);
    const hasBuildScript = Boolean(
      packageJson.scripts && typeof packageJson.scripts.build === 'string' && packageJson.scripts.build.trim(),
    );
    return {
      supported: true,
      kind: 'node',
      packageManager: manager.name,
      lockfile: manager.lockfile,
      hasBuildScript,
      commands: buildCommands(manager.name, hasBuildScript),
      warning: 'Project scripts and package lifecycle hooks execute project code; review and trust this project before running them.',
    };
  }

  async startBuild(token, options = {}) {
    this.#requireAuth(token);
    if (!isRecord(options)) fail('INVALID_BUILD_OPTIONS', 'Build options must be an object.');
    if (options.trustProject !== true) {
      fail('CONSENT_REQUIRED', 'Build and install execution requires explicit trustProject: true consent.');
    }
    if (options.install !== undefined && typeof options.install !== 'boolean') {
      fail('INVALID_BUILD_OPTIONS', 'The install option must be a boolean.');
    }
    const candidate = this.#getCandidate(token, options.candidateId);
    const plan = await this.getBuildPlan(token, options.candidateId);
    if (!plan.supported || plan.kind !== 'node' || !plan.hasBuildScript) {
      fail('BUILD_UNAVAILABLE', 'A supported package.json build script was not found.');
    }
    const environment = validEnv(options.env, options.secretEnvKeys);
    return this.#startJob(token, 'local-build', 'build', async (job) => {
      job.secrets = environment.secrets;
      for (const key of environment.publicNames) {
        await this.#emit(job, 'warning', `${key} is embedded in public frontend output and is not private.`);
      }
      const commands = options.install === true
        ? [plan.commands.install, plan.commands.build]
        : [plan.commands.build];
      await this.#emit(job, 'warning', 'Build scripts and package lifecycle hooks execute project code.');
      for (const command of commands) {
        await this.#emit(job, 'info', `Running the allowlisted ${command.executable} ${command.args.join(' ')} command.`);
        const result = await this.#runCommand(command.executable, command.args, {
          cwd: candidate.absolutePath,
          env: { ...process.env, ...environment.values },
          secrets: [...sensitiveEnvironmentValues(process.env), ...environment.secrets],
          onOutput: (text) => this.#emit(job, 'info', text),
        });
        if (result.code !== 0) {
          fail('BUILD_COMMAND_FAILED', commandFailureMessage('Project build command failed.', result));
        }
      }
      return { built: true, packageManager: plan.packageManager };
    });
  }

  async checkProviderAuth(token, provider, credentials = {}) {
    this.#requireAuth(token);
    const metadata = validateProvider(provider);
    if (!isRecord(credentials)) fail('INVALID_CREDENTIALS', 'Provider credentials must be an object.');
    if (provider === 'github-pages') {
      const status = await checkAuthStatus(provider, { fetchImpl: this.#fetch });
      return { provider, authenticated: status.loggedIn, message: status.message };
    }
    if (provider === 'render') {
      const apiToken = credentials.apiToken;
      if (!validBearerToken(apiToken)) fail('CREDENTIALS_REQUIRED', 'A valid Render API token is required for this check.');
      const response = await this.#fetch('https://api.render.com/v1/owners?limit=1', {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiToken}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      return { provider, authenticated: response.ok, message: response.ok ? 'Render API token is valid.' : 'Render authentication failed.' };
    }
    if (provider === 'netlify') {
      const status = await checkAuthStatus('netlify', { spawnImpl: this.#spawn });
      return { provider, authenticated: status.loggedIn, message: status.message };
    }
    return new Promise((resolve) => {
      this.#runProviderCommand(provider, metadata.status[1], {
        cwd: process.cwd(),
        env: process.env,
        secrets: sensitiveEnvironmentValues(process.env),
      })
        .then((result) => resolve({
          provider,
          authenticated: result.code === 0,
          message: result.code === 0 ? 'Provider CLI reports an authenticated session.' : 'Provider CLI did not confirm authentication.',
        }))
        .catch(() => resolve({
          provider,
          authenticated: false,
          message: 'Provider authentication could not be confirmed.',
        }));
    });
  }

  async startProviderLogin(token, provider) {
    this.#requireAuth(token);
    const metadata = validateProvider(provider);
    if (provider === 'github-pages') {
      return this.#startJob(token, provider, 'login', async (job) => {
        const result = await startGitHubDeviceLogin({
          fetchImpl: this.#fetch,
          emitEvent: (event) => {
            if (event.type === 'login_prompt') {
              this.#appendEvent(job, 'login_prompt', event.message, {
                url: event.url,
                code: event.code,
              });
              return;
            }
            this.#appendEvent(
              job,
              event.type === 'authenticated' ? 'info' : 'error',
              event.message,
            );
          },
        });
        return { authenticated: result.loggedIn, account: result.account };
      });
    }
    if (!metadata.login) fail('LOGIN_UNAVAILABLE', 'This provider has no supported local CLI login operation.');
    return this.#startJob(token, provider, 'login', async (job) => {
      await this.#emit(job, 'info', `Starting ${metadata.name} CLI login. Complete authentication in the provider CLI or browser.`);
      const result = await this.#runProviderCommand(provider, metadata.login[1], {
        cwd: process.cwd(),
        env: process.env,
        secrets: sensitiveEnvironmentValues(process.env),
        onOutput: (text) => this.#emit(job, 'info', text),
      });
      if (result.code !== 0) {
        fail('LOGIN_FAILED', commandFailureMessage('Provider CLI login did not complete successfully.', result));
      }
      return { authenticated: true };
    });
  }

  async startDeployment(token, options = {}) {
    this.#requireAuth(token);
    if (!isRecord(options)) fail('INVALID_DEPLOYMENT_OPTIONS', 'Deployment options must be an object.');
    const provider = options.provider;
    const metadata = validateProvider(provider);
    if (options.trustProject !== true) fail('CONSENT_REQUIRED', 'Deployment requires explicit trustProject: true consent.');
    if (metadata.paidConfirmationRequired && options.allowPaid !== true) {
      fail('PAID_CONFIRMATION_REQUIRED', 'This deployment may incur charges; set allowPaid: true only after reviewing provider billing.');
    }
    const candidate = provider === 'render' ? null : this.#getCandidate(token, options.candidateId);
    if (candidate && ['cloudflare-pages', 'netlify', 'vercel'].includes(provider)) {
      const plan = await this.getBuildPlan(token, options.candidateId);
      if (plan.kind === 'remote-backend') {
        fail(
          'NON_NODE_BACKEND',
          'This project has a non-Node backend. Choose Railway or an existing Git-connected Render service so it can build remotely.',
        );
      }
    }
    const environment = validEnv(options.env, options.secretEnvKeys);
    if (provider === 'render' && Object.keys(environment.values).length) {
      fail('RENDER_ENV_UNSUPPORTED', 'Render deploy triggers do not upload local environment values; configure service environment in Render.');
    }
    const deploymentOptions = { ...options, candidate, environment };
    return this.#startJob(token, provider, 'deployment', (job) =>
      this.#deploy(job, provider, deploymentOptions));
  }

  getJob(token, jobId) {
    this.#requireAuth(token);
    const job = this.#getJobForToken(token, jobId);
    return this.#snapshot(job);
  }

  getJobEvents(token, jobId, afterSequence = 0) {
    this.#requireAuth(token);
    const job = this.#getJobForToken(token, jobId);
    const sequence = Number.isInteger(afterSequence) && afterSequence >= 0 ? afterSequence : 0;
    return job.events.filter((event) => event.sequence > sequence).map((event) => ({ ...event }));
  }

  subscribeJob(token, jobId, listener) {
    this.#requireAuth(token);
    const job = this.#getJobForToken(token, jobId);
    if (typeof listener !== 'function') fail('INVALID_LISTENER', 'A job event listener is required.');
    const eventName = `job:${job.id}`;
    this.#events.on(eventName, listener);
    return () => this.#events.off(eventName, listener);
  }

  #requireAuth(token) {
    if (!this.authorize(token)) fail('UNAUTHORIZED', 'A valid local pairing token is required.');
  }

  #getCandidate(token, candidateId) {
    if (typeof candidateId !== 'string') fail('INVALID_CANDIDATE', 'A selected project candidate is required.');
    const candidate = this.#candidates.get(candidateId);
    if (!candidate || candidate.token !== token || candidate.expiresAt <= this.#clock()) {
      this.#candidates.delete(candidateId);
      fail('CANDIDATE_EXPIRED', 'The selected project candidate is invalid or expired; resolve the project again.');
    }
    return candidate;
  }

  #getJobForToken(token, jobId) {
    const job = this.#jobs.get(jobId);
    if (!job || job.token !== token || job.expiresAt <= this.#clock()) {
      if (job?.expiresAt <= this.#clock()) this.#jobs.delete(jobId);
      fail('JOB_NOT_FOUND', 'Deployment job was not found or has expired.');
    }
    return job;
  }

  #dropTokenState(token) {
    for (const [id, candidate] of this.#candidates) if (candidate.token === token) this.#candidates.delete(id);
    for (const [id, job] of this.#jobs) {
      if (job.token === token) {
        this.#jobs.delete(id);
        this.#events.removeAllListeners(`job:${id}`);
      }
    }
  }

  #startJob(token, provider, type, work) {
    const job = {
      id: randomBytes(16).toString('base64url'),
      token,
      provider,
      type,
      status: 'queued',
      createdAt: this.#clock(),
      expiresAt: this.#clock() + this.#jobTtlMs,
      events: [],
      result: null,
      error: null,
      secrets: [],
    };
    this.#jobs.set(job.id, job);
    this.#appendEvent(job, 'info', `${type === 'login' ? 'Login' : 'Deployment'} job queued.`);
    queueMicrotask(async () => {
      job.status = 'running';
      this.#appendEvent(job, 'info', `${type === 'login' ? 'Login' : 'Deployment'} job started.`);
      try {
        job.result = await work(job);
        job.status = 'succeeded';
        this.#appendEvent(job, 'info', `${type === 'login' ? 'Login' : 'Deployment'} job completed.`);
      } catch (error) {
        job.status = 'failed';
        job.error = makeErrorRecord(error, `${type === 'login' ? 'Login' : 'Deployment'} failed.`, job.secrets);
        this.#appendEvent(job, 'error', job.error.message, { code: job.error.code });
      }
      this.#appendEvent(job, 'complete', `Job ${job.status}.`);
    });
    return Promise.resolve({ id: job.id, status: job.status });
  }

  #snapshot(job) {
    return {
      id: job.id,
      provider: job.provider,
      type: job.type,
      status: job.status,
      createdAt: job.createdAt,
      result: job.result ? { ...job.result } : null,
      error: job.error ? { ...job.error } : null,
      lastSequence: job.events.at(-1)?.sequence ?? 0,
    };
  }

  #appendEvent(job, type, message, extra = {}) {
    const event = {
      sequence: (job.events.at(-1)?.sequence ?? 0) + 1,
      timestamp: this.#clock(),
      type,
      message: scrubText(message, job.secrets),
      ...extra,
    };
    job.events.push(event);
    if (job.events.length > 500) job.events.shift();
    this.#events.emit(`job:${job.id}`, { ...event });
  }

  #emit(job, type, message) {
    this.#appendEvent(job, type, message);
    return Promise.resolve();
  }

  #runCommand(executable, args, { cwd, env, secrets = [], onOutput } = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.#spawn(executable, args, {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(error);
        return;
      }
      let output = '';
      const streams = {
        stdout: { output: '', pending: '' },
        stderr: { output: '', pending: '' },
      };
      let settled = false;
      let timeout;
      let forceKillTimeout;
      const clearTimers = () => {
        clearTimeout(timeout);
        clearTimeout(forceKillTimeout);
      };
      const writeOutput = (chunk, streamName) => {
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
          const text = scrubText(stream.pending.slice(0, safeEnd), secrets);
          output = `${output}${text}`.slice(-8000);
          stream.output = `${stream.output}${text}`.slice(-8000);
          onOutput?.(text);
          stream.pending = stream.pending.slice(safeEnd);
        }
      };
      const flushOutput = (stream) => {
        if (!stream.pending) return;
        const text = scrubText(stream.pending, secrets);
        output = `${output}${text}`.slice(-8000);
        stream.output = `${stream.output}${text}`.slice(-8000);
        onOutput?.(text);
        stream.pending = '';
      };
      child.stdout?.on('data', (chunk) => writeOutput(chunk, 'stdout'));
      child.stderr?.on('data', (chunk) => writeOutput(chunk, 'stderr'));
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (error.code === 'ENOENT' && ['npm', 'pnpm', 'yarn', 'bun'].includes(executable)) {
          reject(new DeployerError(
            'NODE_RUNTIME_REQUIRED',
            'A Node.js runtime and the project package manager are required for this local build.',
          ));
          return;
        }
        reject(error);
      });
      child.once('close', (code) => {
        if (settled) {
          clearTimers();
          return;
        }
        settled = true;
        clearTimers();
        flushOutput(streams.stdout);
        flushOutput(streams.stderr);
        resolve({
          code: Number.isInteger(code) ? code : 1,
          output,
          stdout: streams.stdout.output,
          stderr: streams.stderr.output,
        });
      });
      timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          forceKillTimeout = setTimeout(() => child.kill('SIGKILL'), 2000);
          child.kill('SIGTERM');
        } catch {
          // A failed termination still produces a bounded failed job.
        }
        reject(new DeployerError('COMMAND_TIMEOUT', 'Provider command exceeded its execution time limit.'));
      }, this.#commandTimeoutMs);
    });
  }

  async #runProviderCommand(provider, args, options = {}) {
    const tool = PROVIDER_CLI_TOOLS[provider];
    if (!tool) fail('INVALID_PROVIDER', 'No CLI adapter exists for this provider.');
    try {
      return await this.#runCommand(tool.executable, args, options);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    try {
      return await this.#runCommand(
        'npx',
        ['--yes', '--package', tool.packageName, tool.executable, ...args],
        options,
      );
    } catch (error) {
      if (error?.code === 'ENOENT') {
        fail(
          'NODE_RUNTIME_REQUIRED',
          `The ${tool.executable} command is missing, and npx is unavailable. Install Node.js with npm, then retry.`,
        );
      }
      throw error;
    }
  }

  async #deploy(job, provider, options) {
    const { candidate, environment } = options;
    job.secrets = environment.secrets;
    for (const key of environment.publicNames) {
      await this.#emit(job, 'warning', `${key} is embedded in public frontend output and is not private.`);
    }

    if (provider === 'render') {
      const serviceId = options.serviceId;
      const apiToken = options.apiToken;
      if (!/^srv-[A-Za-z0-9_-]{2,100}$/.test(serviceId ?? '') || !validBearerToken(apiToken)) {
        fail('RENDER_SERVICE_REQUIRED', 'Render requires an existing service ID and API token.');
      }
      await this.#emit(job, 'info', 'Triggering an existing Git-connected Render service; no local source folder will be uploaded.');
      const serviceResponse = await this.#fetch(
        `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiToken}`, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!serviceResponse.ok) fail('RENDER_SERVICE_NOT_FOUND', 'Render could not verify the existing service.');
      let servicePayload = {};
      try {
        servicePayload = await serviceResponse.json();
      } catch {
        fail('RENDER_SERVICE_NOT_FOUND', 'Render did not return valid service details.');
      }
      const service = servicePayload?.service ?? servicePayload;
      if (!validGitRepository(service?.repo ?? service?.repository)) {
        fail(
          'RENDER_GIT_SERVICE_REQUIRED',
          'Render deploy triggering requires an existing Git-connected service; the deploy API cannot receive a local source folder.',
        );
      }
      const response = await this.#fetch(`https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/deploys`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ clearCache: 'do_not_clear' }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) fail('RENDER_DEPLOY_FAILED', 'Render rejected the deploy request for the existing service.');
      let body = {};
      try {
        body = await response.json();
      } catch {
        // The API can acknowledge a deploy without returning a parseable body.
      }
      const url = assertSafeHttpsUrl(
        body?.service?.serviceDetails?.url ??
        body?.service?.url ??
        body?.url ??
        service?.serviceDetails?.url ??
        service?.url,
      );
      return { accepted: true, serviceId, url: url ? new URL(url).origin : null, source: 'existing-git-connected-service' };
    }

    if (provider === 'cloudflare-pages' || provider === 'netlify' || provider === 'vercel') {
      if (provider === 'netlify' || provider === 'vercel') {
        const deployer = provider === 'netlify' ? deployNetlify : deployVercel;
        const deployed = await deployer(
          candidate.absolutePath,
          {
            projectName: options.projectName,
            outputDirectory: options.outputDir ?? '.',
          },
          environment.values,
          (message) => this.#emit(job, 'info', message),
          {
            env: process.env,
            siteId: options.siteId,
            spawnImpl: this.#spawn,
          },
        );
        return { accepted: true, url: deployed.liveUrl };
      }

      const outputDir = provider === 'vercel'
        ? candidate.absolutePath
        : await this.#resolveOutputDir(candidate.absolutePath, options.outputDir);
      const args = this.#staticCommand(provider, outputDir, options);
      if (provider === 'cloudflare-pages') {
        await this.#emit(job, 'info', 'Checking for the Cloudflare Pages project; creating it if needed.');
        const projectResult = await this.#runProviderCommand(
          provider,
          ['pages', 'project', 'create', options.projectName, '--production-branch', 'main'],
          {
            cwd: candidate.absolutePath,
            env: { ...process.env, ...environment.values },
            secrets: [...sensitiveEnvironmentValues(process.env), ...environment.secrets],
            onOutput: (text) => this.#emit(job, 'info', text),
          },
        );
        if (projectResult.code !== 0 && !/already exists|already created/i.test(projectResult.output)) {
          fail(
            'CLOUDFLARE_PROJECT_CREATE_FAILED',
            commandFailureMessage('Cloudflare Pages project could not be created or verified.', projectResult),
          );
        }
      }
      await this.#emit(
        job,
        'info',
        provider === 'vercel'
          ? 'Starting a Vercel project deployment from the selected local project.'
          : `Uploading the selected static output directory with ${PROVIDERS[provider].name}.`,
      );
      const result = await this.#runProviderCommand(provider, args.args, {
        cwd: candidate.absolutePath,
        env: { ...process.env, ...environment.values },
        secrets: [...sensitiveEnvironmentValues(process.env), ...environment.secrets],
        onOutput: (text) => this.#emit(job, 'info', text),
      });
      if (result.code !== 0) {
        fail('DEPLOY_COMMAND_FAILED', commandFailureMessage('Provider CLI deployment failed.', result));
      }
      return { accepted: true, url: extractDeploymentUrl(scrubText(result.output, environment.secrets)) };
    }

    if (provider === 'railway') {
      const args = ['up', '--detach'];
      await this.#emit(job, 'warning', 'Railway deployment uploads local project files and may incur usage-based charges.');
      const result = await this.#runProviderCommand(provider, args, {
        cwd: candidate.absolutePath,
        env: { ...process.env, ...environment.values },
        secrets: [...sensitiveEnvironmentValues(process.env), ...environment.secrets],
        onOutput: (text) => this.#emit(job, 'info', text),
      });
      if (result.code !== 0) {
        fail('DEPLOY_COMMAND_FAILED', commandFailureMessage('Railway CLI deployment failed.', result));
      }
      await this.#emit(job, 'info', 'Requesting a public Railway domain for the selected service.');
      const domainResult = await this.#runProviderCommand(provider, ['domain'], {
        cwd: candidate.absolutePath,
        env: { ...process.env, ...environment.values },
        secrets: [...sensitiveEnvironmentValues(process.env), ...environment.secrets],
        onOutput: (text) => this.#emit(job, 'info', text),
      });
      if (domainResult.code !== 0) {
        return {
          accepted: true,
          url: extractDeploymentUrl(scrubText(`${result.output}\n${domainResult.output}`, environment.secrets)),
          warning: 'Deployment finished, but Railway did not confirm a public domain. Check its dashboard.',
        };
      }
      return {
        accepted: true,
        url: extractDeploymentUrl(scrubText(`${result.output}\n${domainResult.output}`, environment.secrets)),
      };
    }

    if (provider === 'fly') {
      const deployed = await deployFly(candidate.absolutePath, {
        projectName: options.projectName,
        outputDirectory: options.outputDir ?? '.',
      }, environment.values, (message) => this.#emit(job, 'info', message), {
        env: process.env,
        spawnImpl: this.#spawn,
      });
      return { accepted: true, url: deployed.liveUrl };
    }

    if (provider === 'firebase-hosting') {
      const deployed = await deployFirebase(candidate.absolutePath, {
        projectName: options.projectName,
        outputDirectory: options.outputDir ?? '.',
        projectId: options.firebaseProjectId,
      }, environment.values, (message) => this.#emit(job, 'info', message), {
        env: process.env,
        spawnImpl: this.#spawn,
      });
      return { accepted: true, url: deployed.liveUrl };
    }

    if (provider === 'github-pages') {
      const deployed = await deployGitHubPages(candidate.absolutePath, {
        projectName: options.projectName,
        outputDirectory: options.outputDir ?? '.',
      }, environment.values, (message) => this.#emit(job, 'info', message), {
        env: process.env,
        spawnImpl: this.#spawn,
        fetchImpl: this.#fetch,
      });
      return { accepted: true, url: deployed.liveUrl };
    }

    fail('INVALID_PROVIDER', 'Unsupported deployment provider.');
  }

  async #resolveOutputDir(projectPath, outputDir) {
    if (!isNonEmptyString(outputDir, 300) || outputDir.includes('\0') || path.isAbsolute(outputDir)) {
      fail('INVALID_OUTPUT_DIR', 'A relative static output directory is required.');
    }
    const lexicalPath = path.resolve(projectPath, outputDir);
    if (!within(projectPath, lexicalPath)) fail('INVALID_OUTPUT_DIR', 'Static output directory must remain inside the project.');
    let resolved;
    try {
      resolved = await realpath(lexicalPath);
    } catch {
      fail('INVALID_OUTPUT_DIR', 'Static output directory does not exist.');
    }
    if (!within(projectPath, resolved) || !(await stat(resolved)).isDirectory()) {
      fail('INVALID_OUTPUT_DIR', 'Static output directory must resolve to a directory inside the project.');
    }
    return resolved;
  }

  #staticCommand(provider, outputDir, options) {
    const name = options.projectName;
    if (provider === 'cloudflare-pages') {
      if (!safeProjectName(name)) fail('INVALID_PROJECT_NAME', 'A valid Cloudflare Pages project name is required.');
      return { executable: 'wrangler', args: ['pages', 'deploy', outputDir, '--project-name', name] };
    }
    if (provider === 'netlify') {
      if (!/^[A-Za-z0-9_-]{4,100}$/.test(options.siteId ?? '')) {
        fail('INVALID_SITE_ID', 'A valid Netlify site ID is required for a noninteractive deployment.');
      }
      const args = ['deploy', `--dir=${outputDir}`, '--prod', `--site=${options.siteId}`, '--json'];
      return { executable: 'netlify', args };
    }
    return { executable: 'vercel', args: ['deploy', options.candidate.absolutePath, '--prod', '--yes'] };
  }
}

export function createDeployer(options) {
  return new Deployer(options);
}

export const providers = providerList;
