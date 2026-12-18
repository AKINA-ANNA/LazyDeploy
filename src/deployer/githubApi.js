const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API_ROOT = 'https://api.github.com';
const API_VERSION = '2022-11-28';
export const DEFAULT_GITHUB_CLIENT_ID = 'Ov23li3evvEBweGbnkCY';

let session = null;

function authError(message, code = 'GITHUB_AUTH_FAILED') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function abortError(signal) {
  if (!signal?.aborted) return;
  const error = new Error('GitHub device login was cancelled.');
  error.code = 'LOGIN_CANCELLED';
  throw error;
}

function wait(ms, signal) {
  abortError(signal);
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      try {
        abortError(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readJson(response, fallbackMessage) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message = typeof payload?.message === 'string' ? payload.message : fallbackMessage;
    const error = new Error(message);
    error.status = response.status;
    error.code = response.status === 401 ? 'GITHUB_AUTH_INVALID' : 'GITHUB_API_FAILED';
    throw error;
  }
  if (!payload || typeof payload !== 'object') {
    throw authError(fallbackMessage, 'GITHUB_API_INVALID_RESPONSE');
  }
  return payload;
}

async function postForm(fetchImpl, url, values, signal) {
  abortError(signal);
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(values),
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  return readJson(response, 'GitHub authorization returned an invalid response.');
}

export async function githubApiRequest(token, pathname, {
  fetchImpl = globalThis.fetch,
  method = 'GET',
  body,
  signal,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw authError('Connect a GitHub account before deploying.', 'GITHUB_AUTH_REQUIRED');
  }
  if (typeof pathname !== 'string' || !pathname.startsWith('/') || pathname.startsWith('//')) {
    throw authError('The GitHub API path is invalid.', 'GITHUB_API_INVALID_PATH');
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': API_VERSION,
  };
  const init = {
    method,
    headers,
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(30_000),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const response = await fetchImpl(`${API_ROOT}${pathname}`, init);
  if (response.status === 204) return {};
  return readJson(response, `GitHub API request failed (HTTP ${response.status}).`);
}

export async function checkGitHubSession({ fetchImpl = globalThis.fetch, signal } = {}) {
  if (!session?.accessToken) {
    return {
      provider: 'github-pages',
      loggedIn: false,
      authenticated: false,
      account: null,
      message: 'Not signed in to GitHub.',
    };
  }

  try {
    const user = await githubApiRequest(session.accessToken, '/user', { fetchImpl, signal });
    const account = typeof user.login === 'string' ? user.login : null;
    if (!account) throw authError('GitHub did not return an account name.', 'GITHUB_API_INVALID_RESPONSE');
    session.account = account;
    return {
      provider: 'github-pages',
      loggedIn: true,
      authenticated: true,
      account,
      message: `Connected as ${account}`,
    };
  } catch (error) {
    if (error?.code === 'GITHUB_AUTH_INVALID') session = null;
    return {
      provider: 'github-pages',
      loggedIn: false,
      authenticated: false,
      account: null,
      message: error.message || 'GitHub authentication could not be verified.',
    };
  }
}

export function getGitHubAccessToken() {
  return session?.accessToken ?? null;
}

export function clearGitHubSession() {
  session = null;
}

export async function startGitHubDeviceLogin({
  clientId = process.env.GITHUB_CLIENT_ID || DEFAULT_GITHUB_CLIENT_ID,
  fetchImpl = globalThis.fetch,
  emitEvent = () => {},
  signal,
  sleep = wait,
  now = Date.now,
} = {}) {
  const existing = await checkGitHubSession({ fetchImpl, signal });
  if (existing.loggedIn) {
    emitEvent({
      type: 'authenticated',
      provider: 'github-pages',
      account: existing.account,
      message: `Already connected as ${existing.account}.`,
    });
    return { loggedIn: true, account: existing.account };
  }

  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw authError(
      'GitHub Device Login needs GITHUB_CLIENT_ID. Configure a GitHub OAuth App with Device Flow enabled, then restart LazyDeploy.',
      'GITHUB_OAUTH_CONFIG_MISSING',
    );
  }

  const device = await postForm(fetchImpl, DEVICE_CODE_URL, {
    client_id: clientId.trim(),
    scope: 'public_repo',
  }, signal);
  const deviceCode = device.device_code;
  const userCode = device.user_code;
  const verificationUri = device.verification_uri;
  const expiresIn = Number(device.expires_in);
  let intervalSeconds = Math.max(1, Number(device.interval) || 5);
  if (
    typeof deviceCode !== 'string' ||
    typeof userCode !== 'string' ||
    typeof verificationUri !== 'string' ||
    !verificationUri.startsWith('https://github.com/') ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw authError('GitHub did not return a valid device authorization code.', 'GITHUB_API_INVALID_RESPONSE');
  }

  emitEvent({
    type: 'login_prompt',
    provider: 'github-pages',
    url: verificationUri,
    code: userCode,
    message: 'Open GitHub and enter the one-time code to authorize LazyDeploy.',
  });

  const expiresAt = now() + expiresIn * 1000;
  while (now() < expiresAt) {
    await sleep(intervalSeconds * 1000, signal);
    const tokenResponse = await postForm(fetchImpl, ACCESS_TOKEN_URL, {
      client_id: clientId.trim(),
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }, signal);

    if (typeof tokenResponse.access_token === 'string' && tokenResponse.access_token) {
      const user = await githubApiRequest(tokenResponse.access_token, '/user', { fetchImpl, signal });
      if (typeof user.login !== 'string' || !user.login) {
        throw authError('GitHub did not return an account name.', 'GITHUB_API_INVALID_RESPONSE');
      }
      session = { accessToken: tokenResponse.access_token, account: user.login };
      emitEvent({
        type: 'authenticated',
        provider: 'github-pages',
        account: user.login,
        message: `Connected as ${user.login}.`,
      });
      return { loggedIn: true, account: user.login };
    }

    if (tokenResponse.error === 'authorization_pending') continue;
    if (tokenResponse.error === 'slow_down') {
      intervalSeconds += 5;
      continue;
    }
    if (tokenResponse.error === 'access_denied') {
      throw authError('GitHub login was denied.', 'LOGIN_DENIED');
    }
    if (tokenResponse.error === 'expired_token') {
      throw authError('The GitHub device code expired. Start the login again.', 'LOGIN_EXPIRED');
    }
    throw authError(
      typeof tokenResponse.error_description === 'string'
        ? tokenResponse.error_description
        : 'GitHub device login failed.',
      'GITHUB_AUTH_FAILED',
    );
  }

  throw authError('The GitHub device code expired. Start the login again.', 'LOGIN_EXPIRED');
}
