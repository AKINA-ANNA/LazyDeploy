import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { PROVIDER_CLI_MAP, lastMeaningfulLine, runCli, runFirebaseCli, runFlyCli, sensitiveEnvValues, stripAnsi } from './cliRunner.js';
import {
  checkGitHubSession,
  DEFAULT_GITHUB_CLIENT_ID,
  startGitHubDeviceLogin,
} from './githubApi.js';
import { normalizeProviderKey } from './providers/registry.js';

export function normalizeProviderId(provider) {
  return normalizeProviderKey(provider);
}

function parseCloudflareAccount(output) {
  const clean = stripAnsi(output);
  if (/not authenticated|not logged in|please run\s+`?wrangler login|no api token/i.test(clean)) {
    return null;
  }
  const emailMatch = clean.match(/associated with the email\s+([^\s!│|]+)/i);
  if (emailMatch?.[1]) return emailMatch[1].trim();
  const tableMatch = clean.match(/│\s*([^│\n]+?)\s*│\s*([a-f0-9]{32})\s*│/i);
  if (tableMatch?.[1] && !/account name/i.test(tableMatch[1])) return tableMatch[1].trim();
  const accountMatch = clean.match(/Account Name[:\s]+([^\n]+)/i);
  if (accountMatch?.[1]) return accountMatch[1].trim();
  return null;
}

function parseVercelAccount(output) {
  const clean = stripAnsi(output);
  if (/no existing credentials|not logged in|specified token is not valid|error:/i.test(clean)) {
    return null;
  }
  const lines = clean
    .split('\n')
    .map((line) => line.trim())
    .filter((line) =>
      line.length > 0 &&
      !/^Vercel CLI\s+\d/i.test(line) &&
      !/^>?\s*(?:Retrieving|Updating|Warning|Notice|To update)/i.test(line),
    );
  const candidate = lines.at(-1) ?? '';
  if (!candidate || candidate.includes(' ')) {
    const emailOrUser = clean.match(/\b([A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
    if (emailOrUser?.[1]) return emailOrUser[1];
    return candidate && candidate.length <= 64 ? candidate : null;
  }
  return candidate;
}

function parseNetlifyAccount(output) {
  const clean = stripAnsi(output);
  if (/don't appear to be logged in|not logged in|please run\s+netlify login|no auth token/i.test(clean)) {
    return null;
  }
  const emailMatch = clean.match(/^\s*Email:\s*(.+)$/im);
  if (emailMatch?.[1]) return emailMatch[1].trim();
  const nameMatch = clean.match(/^\s*Name:\s*(.+)$/im);
  if (nameMatch?.[1]) return nameMatch[1].trim();
  const userMatch = clean.match(/Current Netlify User:\s*([^\n]+)/i);
  if (userMatch?.[1] && !userMatch[1].includes('─')) return userMatch[1].trim();
  try {
    const parsed = JSON.parse(clean);
    const user = parsed?.user ?? parsed?.currentUser ?? parsed;
    if (user?.email) return String(user.email);
    if (user?.full_name) return String(user.full_name);
    if (user?.slug) return String(user.slug);
  } catch {
    // Plain text output, not JSON.
  }
  return null;
}

async function readNetlifyCliConfig(options = {}) {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const configDirs = [
    env.XDG_CONFIG_HOME,
    path.join(homeDir, '.config'),
  ].filter((dir, index, all) => typeof dir === 'string' && dir && all.indexOf(dir) === index);

  for (const configDir of configDirs) {
    try {
      const config = JSON.parse(await readFile(path.join(configDir, 'netlify', 'config.json'), 'utf8'));
      const userId = config?.userId ?? config?.user_id;
      const identity = [config?.email, config?.full_name, userId]
        .find((value) => typeof value === 'string' && value.trim());
      const hasToken = typeof config?.token === 'string' && config.token.trim().length > 0;
      if (identity || hasToken) return identity?.trim() ?? 'Netlify account';
    } catch {
      // Try the next supported Netlify CLI config location.
    }
  }
  return null;
}

function parseRailwayAccount(output) {
  const clean = stripAnsi(output);
  if (/unauthorized|not logged in|please login|run `railway login`/i.test(clean)) {
    return null;
  }
  const loggedInAs = clean.match(/Logged in as\s+([^\n]+)/i);
  if (loggedInAs?.[1]) return loggedInAs[1].trim();
  const email = clean.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  if (email?.[1]) return email[1];
  const lines = clean.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? null;
}

function parseLooseJson(text) {
  const clean = stripAnsi(text).trim();
  if (!clean) return null;
  const objectStart = clean.indexOf('{');
  const arrayStart = clean.indexOf('[');
  const starts = [objectStart, arrayStart].filter((index) => index >= 0);
  if (starts.length === 0) return null;
  const start = Math.min(...starts);
  const endChar = clean[start] === '{' ? '}' : ']';
  const end = clean.lastIndexOf(endChar);
  if (end <= start) return null;
  try {
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    return null;
  }
}

function parseFirebaseAccount(projects) {
  const first = projects[0];
  if (!first) return null;
  return String(first.projectId ?? first.project_id ?? first.displayName ?? first.name ?? '').trim() || null;
}

function parseFlyAccount(output) {
  const clean = stripAnsi(output);
  if (!clean.trim() || /not logged in|not authenticated|no access token|please run\s+`?flyctl auth login|run flyctl auth login/i.test(clean)) {
    return null;
  }
  const email = clean.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  if (email?.[1]) return email[1];
  const loggedIn = clean.match(/logged in as\s+([^\n]+)/i);
  if (loggedIn?.[1]) return loggedIn[1].trim();
  const lines = clean.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? null;
}

function parseRenderAccount(output) {
  const clean = stripAnsi(output);
  if (!clean.trim() || /not logged in|not authenticated|unauthorized|no credentials|please (?:run )?render login/i.test(clean)) {
    return null;
  }
  const email = clean.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  if (email?.[1]) return email[1];
  const labeled = clean.match(/(?:logged in as|authenticated as|account|user|email)\s*[:=]\s*([^\n]+)/i);
  if (labeled?.[1]) return labeled[1].trim();
  const lines = clean.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? null;
}

/** Parse Firebase `projects:list --json` output for reuse by the deployer. */
export function parseFirebaseProjects(output) {
  const parsed = parseLooseJson(output);
  const candidates =
    (Array.isArray(parsed) && parsed) ||
    (Array.isArray(parsed?.result) && parsed.result) ||
    (Array.isArray(parsed?.projects) && parsed.projects) ||
    (Array.isArray(parsed?.result?.projects) && parsed.result.projects) ||
    [];
  return candidates.filter((project) => project && typeof project === 'object');
}

function firebaseConfigPathCandidates(options = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const roots = [];
  if (typeof env.XDG_CONFIG_HOME === 'string' && path.isAbsolute(env.XDG_CONFIG_HOME)) {
    roots.push(env.XDG_CONFIG_HOME);
  }
  if (typeof env.APPDATA === 'string' && path.isAbsolute(env.APPDATA)) {
    roots.push(env.APPDATA);
  }
  if (homeDir) {
    roots.push(path.join(homeDir, '.config'));
    roots.push(path.join(homeDir, 'Library', 'Preferences'));
  }
  const files = roots.map((root) => path.join(root, 'configstore', 'firebase-tools.json'));
  if (typeof options.firebaseConfigPath === 'string' && options.firebaseConfigPath.trim()) {
    files.unshift(options.firebaseConfigPath);
  }
  return [...new Set(files)];
}

/**
 * Read the Firebase CLI's local configstore without running npx. The CLI stores
 * both the signed-in Google profile and OAuth tokens here as soon as login
 * completes, even when the account has no Firebase projects yet.
 */
export async function readFirebaseCliSession(options = {}) {
  for (const configPath of firebaseConfigPathCandidates(options)) {
    try {
      const config = JSON.parse(await readFile(configPath, 'utf8'));
      const user = config?.user;
      const tokens = config?.tokens;
      const email = typeof user === 'string' ? user : user?.email;
      const hasTokens = Boolean(
        tokens &&
        typeof tokens === 'object' &&
        (typeof tokens.refresh_token === 'string' && tokens.refresh_token.trim() ||
          typeof tokens.access_token === 'string' && tokens.access_token.trim()),
      );
      if (typeof email === 'string' && email.trim() && hasTokens) {
        return { account: email.trim(), configPath };
      }
    } catch {
      // Try the next standard configstore location.
    }
  }
  return null;
}

function parseFirebaseLoginSuccess(output) {
  const clean = stripAnsi(output);
  if (/no authorized accounts|not signed in|please run\s+`?firebase login/i.test(clean)) return null;
  const success = clean.match(/(?:Success! Logged in as|Already logged in as|Connected as)\s+([^\s]+@[^\s]+)/i);
  return success?.[1]?.replace(/[.,;:]+$/g, '') ?? null;
}

function looksLikeAuthPromptUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || !parsed.hostname.includes('.')) return false;
    const host = parsed.hostname.toLowerCase();
    // Ignore package-manager docs and unrelated support links that npx/npm
    // may print before the real provider sign-in URL.
    if (/(^|\.)npmjs\.(?:com|org)$/.test(host)) return false;
    if (/(^|\.)githubusercontent\.com$/.test(host)) return false;
    if (/(^|\.)(?:docs?|support|issues)\./.test(host)) return false;
    if (host === 'github.com' || host.endsWith('.github.com')) {
      return /\/(?:login|device|oauth|authorize|sessions?)(?:\/|$)/i.test(parsed.pathname);
    }
    return /(?:auth\.firebase\.tools|accounts\.google\.com|oauth|device|login|auth|verify|authorize|dash\.cloudflare|vercel\.com|netlify\.(?:com|app)|railway\.(?:app|com)|fly\.io|render\.com|firebase)/i
      .test(`${host}${parsed.pathname}${parsed.search}`);
  } catch {
    return false;
  }
}

/**
 * Extracts clickable OAuth verification URLs and device codes (e.g. ABCD-EFGH)
 * from CLI stdout/stderr output. Newer Firebase CLI versions also print a short
 * session ID that users verify in the browser before pasting the final code.
 */
export function extractAuthPrompts(text) {
  const clean = stripAnsi(text);
  const urls = clean.match(/https:\/\/[^\s"'<>`)\]]+/gi) ?? [];
  const cleanedUrls = urls.map((u) => u.replace(/[.,;:!?)]+$/, ''));
  const preferredUrl = cleanedUrls.find(looksLikeAuthPromptUrl) ?? null;

  let code = null;
  if (preferredUrl) {
    try {
      const parsed = new URL(preferredUrl);
      const paramCode = parsed.searchParams.get('user_code') || parsed.searchParams.get('code');
      if (paramCode && /^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})?$/i.test(paramCode)) {
        code = paramCode.toUpperCase();
      }
    } catch {
      // Ignore invalid URL parse.
    }
  }

  if (!code) {
    const labeled = clean.match(/(?:user[_\s-]?code|device[_\s-]?code|one-time\s+code|enter(?:\s+the)?\s+code|confirmation\s+code|code)\s*[:=#]?\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6}|[A-Z0-9]{6,10})\b/i);
    if (labeled?.[1] && !/^(?:HTTP|UTF|EXIT|CODE|20\d{2})$/i.test(labeled[1])) {
      code = labeled[1].toUpperCase();
    }
  }

  if (!code) {
    const dashCode = clean.match(/\b([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})\b/);
    if (dashCode?.[1] && !/^\d{4}-\d{4}$/.test(dashCode[1])) {
      code = dashCode[1];
    }
  }

  let sessionId = null;
  if (preferredUrl) {
    try {
      const session = new URL(preferredUrl).searchParams.get('session');
      if (session && /^[a-f0-9-]{8,}$/i.test(session)) sessionId = session.slice(0, 5).toUpperCase();
    } catch {
      // Ignore invalid URL parse.
    }
  }
  if (!sessionId) {
    const labeledSession = clean.match(/session\s+ID\s*:?\s*([A-Z0-9]{4,10})\b/i);
    if (labeledSession?.[1]) sessionId = labeledSession[1].toUpperCase();
  }

  return { url: preferredUrl, code, ...(sessionId ? { sessionId } : {}) };
}

export async function checkAuthStatus(provider, options = {}) {
  const canonical = normalizeProviderId(provider);
  if (!canonical || (!PROVIDER_CLI_MAP[canonical] && canonical !== 'github-pages')) {
    const err = new Error(`Unsupported CLI auth provider: ${provider}`);
    err.code = 'INVALID_PROVIDER';
    throw err;
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (canonical === 'github-pages') {
    return checkGitHubSession({ fetchImpl, signal: options.signal });
  }

  const cli = PROVIDER_CLI_MAP[canonical];
  const runnerOpts = {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    secrets: sensitiveEnvValues(options.env ?? process.env),
    spawnImpl: options.spawnImpl,
    timeoutMs: options.timeoutMs ?? 30_000,
    packageName: cli.pkg,
    noNpxFallback: Boolean(cli.noNpxFallback),
  };

  if (canonical === 'cloudflare') {
    try {
      const res = await runCli(cli.cmd, ['whoami'], runnerOpts);
      const account = res.code === 0 ? parseCloudflareAccount(res.output) : null;
      const loggedIn = res.code === 0 && Boolean(account);
      return {
        provider: canonical,
        loggedIn,
        authenticated: loggedIn,
        account: loggedIn ? account : null,
        message: loggedIn ? `Connected as ${account}` : 'Not signed in to Cloudflare.',
      };
    } catch (error) {
      return {
        provider: canonical,
        loggedIn: false,
        authenticated: false,
        account: null,
        message: error.message || 'Cloudflare authentication check failed.',
      };
    }
  }

  if (canonical === 'vercel') {
    try {
      const res = await runCli(cli.cmd, ['whoami'], runnerOpts);
      const account = res.code === 0 ? parseVercelAccount(res.output) : null;
      const loggedIn = res.code === 0 && Boolean(account);
      return {
        provider: canonical,
        loggedIn,
        authenticated: loggedIn,
        account: loggedIn ? account : null,
        message: loggedIn ? `Connected as ${account}` : 'Not signed in to Vercel.',
      };
    } catch (error) {
      return {
        provider: canonical,
        loggedIn: false,
        authenticated: false,
        account: null,
        message: error.message || 'Vercel authentication check failed.',
      };
    }
  }

  if (canonical === 'netlify') {
    try {
      const apiRes = await runCli(cli.cmd, ['api', 'getCurrentUser'], runnerOpts);
      const apiAccount = apiRes.code === 0 ? parseNetlifyAccount(apiRes.output) : null;
      const account = apiAccount ?? await readNetlifyCliConfig(options);
      const loggedIn = Boolean(account);
      return {
        provider: canonical,
        loggedIn,
        authenticated: loggedIn,
        account: loggedIn ? account : null,
        message: loggedIn ? `Connected as ${account}` : 'Not signed in to Netlify.',
      };
    } catch (error) {
      return {
        provider: canonical,
        loggedIn: false,
        authenticated: false,
        account: null,
        message: error.message || 'Netlify authentication check failed.',
      };
    }
  }

  if (canonical === 'render') {
    const apiKey = options.env?.RENDER_API_KEY ?? process.env.RENDER_API_KEY;
    if (typeof apiKey === 'string' && apiKey.trim() && typeof fetchImpl === 'function') {
      try {
        const response = await fetchImpl('https://api.render.com/v1/owners?limit=1', {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey.trim()}`, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout?.(10_000),
        });
        if (response.ok) {
          let owner = null;
          try {
            const body = await response.json();
            const first = Array.isArray(body) ? body[0] : body;
            owner = first?.owner?.name ?? first?.owner?.email ?? first?.name ?? first?.email ?? null;
          } catch {
            owner = null;
          }
          const label = owner ? String(owner) : 'Render API key';
          return {
            provider: canonical,
            loggedIn: true,
            authenticated: true,
            account: label,
            message: `Connected as ${label}`,
          };
        }
      } catch {
        // Fall through to the Render CLI session check.
      }
    }
    try {
      const res = await runCli(cli.cmd, ['whoami'], runnerOpts);
      const account = res.code === 0 ? parseRenderAccount(res.output) : null;
      if (account) {
        return {
          provider: canonical,
          loggedIn: true,
          authenticated: true,
          account,
          message: `Connected as ${account}`,
        };
      }
      return {
        provider: canonical,
        loggedIn: false,
        authenticated: false,
        account: null,
        message: 'Not signed in to Render.',
      };
    } catch (error) {
      return {
        provider: canonical,
        loggedIn: false,
        authenticated: false,
        account: null,
        message: error.message || 'Render authentication check failed.',
      };
    }
  }

  if (canonical === 'fly') {
    try {
      const res = await runFlyCli(['auth', 'whoami'], runnerOpts);
      const account = res.code === 0 ? parseFlyAccount(res.output) : null;
      const loggedIn = res.code === 0 && Boolean(account);
      return {
        provider: canonical,
        loggedIn,
        authenticated: loggedIn,
        account: loggedIn ? account : null,
        message: loggedIn ? `Connected as ${account}` : 'Not signed in to Fly.io.',
      };
    } catch (error) {
      return {
        provider: canonical,
        loggedIn: false,
        authenticated: false,
        account: null,
        message: error.message || 'Fly.io authentication check failed.',
      };
    }
  }

  if (canonical === 'firebase') {
    try {
      const session = await readFirebaseCliSession(options);
      const account = session?.account ?? null;
      const loggedIn = Boolean(account);
      return {
        provider: canonical,
        loggedIn,
        authenticated: loggedIn,
        account,
        projects: [],
        message: loggedIn ? `Connected to Firebase (${account})` : 'Not signed in to Firebase.',
      };
    } catch (error) {
      return {
        provider: canonical,
        loggedIn: false,
        authenticated: false,
        account: null,
        message: error.message || 'Firebase authentication check failed.',
      };
    }
  }

  // railway
  try {
    const res = await runCli(cli.cmd, ['whoami'], runnerOpts);
    const account = res.code === 0 ? parseRailwayAccount(res.output) : null;
    const loggedIn = res.code === 0 && Boolean(account);
    return {
      provider: canonical,
      loggedIn,
      authenticated: loggedIn,
      account: loggedIn ? account : null,
      message: loggedIn ? `Connected as ${account}` : 'Not signed in to Railway.',
    };
  } catch (error) {
    return {
      provider: canonical,
      loggedIn: false,
      authenticated: false,
      account: null,
      message: error.message || 'Railway authentication check failed.',
    };
  }
}

export async function startCliLogin(provider, emitEvent = () => {}, options = {}) {
  const canonical = normalizeProviderId(provider);
  if (!canonical || (!PROVIDER_CLI_MAP[canonical] && canonical !== 'github-pages')) {
    const err = new Error(`Unsupported CLI login provider: ${provider}`);
    err.code = 'INVALID_PROVIDER';
    throw err;
  }

  emitEvent({ type: 'log', message: `> Checking existing ${canonical} session...` });
  const existing = await checkAuthStatus(canonical, options);
  if (existing.loggedIn) {
    emitEvent({
      type: 'authenticated',
      provider: canonical,
      account: existing.account,
      message: `Already connected as ${existing.account}.`,
    });
    return { loggedIn: true, account: existing.account };
  }

  if (canonical === 'github-pages') {
    emitEvent({ type: 'log', message: '> Starting GitHub Device Login...' });
    return startGitHubDeviceLogin({
      clientId: options.githubClientId ||
        (options.env ?? process.env).GITHUB_CLIENT_ID ||
        DEFAULT_GITHUB_CLIENT_ID,
      fetchImpl: options.fetchImpl,
      emitEvent,
      signal: options.signal,
      sleep: options.sleep,
      now: options.now,
    });
  }

  const cli = PROVIDER_CLI_MAP[canonical];
  const rawLoginCode = typeof options.loginCode === 'string'
    ? options.loginCode.trim()
    : typeof options.code === 'string' ? options.code.trim() : '';
  const completingFirebaseLogin = canonical === 'firebase' && Boolean(rawLoginCode);
  if (completingFirebaseLogin) {
    if (rawLoginCode.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(rawLoginCode)) {
      const err = new Error('Paste the authorization code shown on the Firebase sign-in page.');
      err.code = 'INVALID_LOGIN_CODE';
      emitEvent({ type: 'error', message: err.message });
      throw err;
    }
  }
  const loginArgs = completingFirebaseLogin
    ? ['login', rawLoginCode]
    : {
        cloudflare: ['login', '--device'],
        vercel: ['login'],
        netlify: ['login'],
        railway: ['login'],
        render: ['login'],
        fly: ['auth', 'login'],
        firebase: ['login'],
      }[canonical];

  emitEvent({
    type: 'log',
    message: completingFirebaseLogin
      ? '> Completing Firebase sign-in with the authorization code...'
      : `> Starting ${cli.cmd} ${loginArgs.join(' ')}...`,
  });

  let accumulated = '';
  let lastPromptKey = '';

  const loginRunnerOptions = {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    secrets: [
      ...sensitiveEnvValues(options.env ?? process.env),
      ...(completingFirebaseLogin ? [rawLoginCode] : []),
    ],
    spawnImpl: options.spawnImpl,
    timeoutMs: options.timeoutMs ?? 5 * 60 * 1000,
    packageName: cli.pkg,
    noNpxFallback: Boolean(cli.noNpxFallback),
    homeDir: options.homeDir,
    onOutput: (chunk) => {
      accumulated = `${accumulated}${chunk}`.slice(-8000);
      const lines = chunk.split('\n').map((l) => l.trimEnd()).filter(Boolean);
      for (const line of lines) {
        emitEvent({ type: 'log', message: line });
      }
      const prompt = extractAuthPrompts(accumulated);
      // New Firebase CLI prompts include a browser URL plus a later paste-back
      // code. Never emit a partial prompt or an unrelated npm URL as OAuth.
      if ((prompt.url || prompt.code) && (canonical !== 'firebase' || prompt.url)) {
        const needsCode = canonical === 'firebase' && !prompt.code;
        const key = `${prompt.url ?? ''}|${prompt.code ?? ''}|${prompt.sessionId ?? ''}|${needsCode ? 'code' : 'plain'}`;
        if (key !== lastPromptKey) {
          lastPromptKey = key;
          emitEvent({
            type: 'login_prompt',
            provider: canonical,
            url: prompt.url,
            code: prompt.code,
            ...(prompt.sessionId ? { sessionId: prompt.sessionId } : {}),
            ...(needsCode ? { needsCode: true } : {}),
          });
        }
      }
    },
  };
  const result = canonical === 'fly'
    ? await runFlyCli(loginArgs, loginRunnerOptions)
    : canonical === 'firebase'
      ? await runFirebaseCli(loginArgs, loginRunnerOptions)
      : await runCli(cli.cmd, loginArgs, loginRunnerOptions);

  if (result.code !== 0) {
    const detail = completingFirebaseLogin ? lastMeaningfulLine(result.output) : null;
    let message = `${canonical} login exited with code ${result.code}.`;
    if (completingFirebaseLogin && /no pending login session/i.test(detail ?? '')) {
      message = 'This Firebase sign-in code has expired. Start sign-in again to get a fresh code.';
    } else if (completingFirebaseLogin && /login failed/i.test(detail ?? '')) {
      message = 'Firebase rejected that authorization code. Start sign-in again to get a fresh code.';
    } else if (detail) {
      message = `${message} ${detail}`;
    }
    const err = new Error(message);
    err.code = completingFirebaseLogin ? 'FIREBASE_LOGIN_CODE_REJECTED' : 'LOGIN_FAILED';
    emitEvent({ type: 'error', message: err.message });
    throw err;
  }

  let verified = await checkAuthStatus(canonical, options);
  if (!verified.loggedIn && canonical === 'firebase') {
    const successAccount = parseFirebaseLoginSuccess(result.output);
    if (successAccount) {
      verified = {
        provider: canonical,
        loggedIn: true,
        authenticated: true,
        account: successAccount,
        message: `Connected as ${successAccount}`,
      };
    }
  }

  if (!verified.loggedIn) {
    if (canonical === 'firebase' && !completingFirebaseLogin) {
      const prompt = extractAuthPrompts(accumulated);
      if (prompt.url) {
        const key = `${prompt.url}|${prompt.code ?? ''}|${prompt.sessionId ?? ''}|code`;
        if (key !== lastPromptKey) {
          lastPromptKey = key;
          emitEvent({
            type: 'login_prompt',
            provider: canonical,
            url: prompt.url,
            code: prompt.code,
            ...(prompt.sessionId ? { sessionId: prompt.sessionId } : {}),
            needsCode: true,
          });
        }
        return {
          loggedIn: false,
          needsCode: true,
          url: prompt.url,
          ...(prompt.sessionId ? { sessionId: prompt.sessionId } : {}),
        };
      }
      const err = new Error('Firebase CLI did not return a sign-in URL. Start sign-in again for a fresh link.');
      err.code = 'LOGIN_PROMPT_MISSING';
      emitEvent({ type: 'error', message: err.message });
      throw err;
    }
    if (completingFirebaseLogin) {
      const err = new Error('Firebase sign-in code was not accepted. Start sign-in again to get a fresh code.');
      err.code = 'FIREBASE_LOGIN_CODE_REJECTED';
      emitEvent({ type: 'error', message: err.message });
      throw err;
    }
    const err = new Error(`${canonical} login finished, but account verification failed.`);
    err.code = 'LOGIN_FAILED';
    emitEvent({ type: 'error', message: err.message });
    throw err;
  }

  emitEvent({
    type: 'authenticated',
    provider: canonical,
    account: verified.account,
    message: `Connected as ${verified.account}.`,
  });
  return { loggedIn: true, account: verified.account };
}
