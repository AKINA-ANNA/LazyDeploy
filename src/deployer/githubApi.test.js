import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  clearGitHubSession,
  DEFAULT_GITHUB_CLIENT_ID,
  getGitHubAccessToken,
} from './githubApi.js';
import { startCliLogin } from './authManager.js';
import { createDeployer } from './index.js';
import { deployGitHubPages } from './providers/githubPages.js';
import { verifyLiveUrl } from './verifier.js';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('GitHub login uses device authorization and never invokes the gh CLI', async () => {
  clearGitHubSession();
  const events = [];
  let tokenPolls = 0;
  const fetchImpl = async (url, init) => {
    const requestUrl = new URL(url);
    if (requestUrl.pathname === '/login/device/code') {
      assert.equal(new URLSearchParams(init.body).get('client_id'), DEFAULT_GITHUB_CLIENT_ID);
      return jsonResponse({
        device_code: 'device-code',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 1,
      });
    }
    if (requestUrl.pathname === '/login/oauth/access_token') {
      tokenPolls += 1;
      return jsonResponse(tokenPolls === 1
        ? { error: 'authorization_pending' }
        : { access_token: 'device-flow-token' });
    }
    if (requestUrl.pathname === '/user') {
      assert.equal(init.headers.Authorization, 'Bearer device-flow-token');
      return jsonResponse({ login: 'octocat' });
    }
    assert.fail(`Unexpected GitHub request: ${url}`);
  };

  try {
    const result = await startCliLogin(
      'github-pages',
      (event) => events.push(event),
      {
        env: { GITHUB_CLIENT_ID: '' },
        fetchImpl,
        sleep: async () => {},
        spawnImpl: () => assert.fail('GitHub login must not spawn a CLI'),
      },
    );

    assert.deepEqual(result, { loggedIn: true, account: 'octocat' });
    assert.equal(getGitHubAccessToken(), 'device-flow-token');
    assert.equal(events.find((event) => event.type === 'login_prompt')?.code, 'ABCD-EFGH');
    assert.equal(events.at(-1)?.type, 'authenticated');
  } finally {
    clearGitHubSession();
  }
});

test('the paired deployer API also uses GitHub Device Flow instead of a provider CLI', async () => {
  clearGitHubSession();
  let tokenPolls = 0;
  const fetchImpl = async (url, init) => {
    const requestUrl = new URL(url);
    if (requestUrl.pathname === '/login/device/code') {
      assert.equal(new URLSearchParams(init.body).get('client_id'), DEFAULT_GITHUB_CLIENT_ID);
      return jsonResponse({
        device_code: 'device-code',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 1,
      });
    }
    if (requestUrl.pathname === '/login/oauth/access_token') {
      tokenPolls += 1;
      return jsonResponse({ access_token: 'paired-flow-token' });
    }
    if (requestUrl.pathname === '/user') return jsonResponse({ login: 'octocat' });
    assert.fail(`Unexpected GitHub request: ${url}`);
  };
  const deployer = createDeployer({
    pairingCode: 'pair-once',
    resolveProjectName: async () => [],
    fetchImpl,
    spawnImpl: () => assert.fail('GitHub login must not spawn a provider CLI'),
  });
  const token = deployer.pair('pair-once');

  try {
    assert.equal((await deployer.checkProviderAuth(token, 'github-pages')).authenticated, false);
    const started = await deployer.startProviderLogin(token, 'github-pages');
    let job;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      job = deployer.getJob(token, started.id);
      if (job.status === 'succeeded' || job.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(job.status, 'succeeded');
    assert.deepEqual(job.result, { authenticated: true, account: 'octocat' });
    assert.ok(deployer.getJobEvents(token, started.id).some((event) => (
      event.type === 'login_prompt' && event.code === 'ABCD-EFGH'
    )));
    assert.equal((await deployer.checkProviderAuth(token, 'github-pages')).authenticated, true);
    assert.equal(tokenPolls, 1);
  } finally {
    clearGitHubSession();
  }
});

test('GitHub Pages publishes only safe static files through the REST API', async () => {
  const projectPath = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-github-pages-'));
  const outputPath = path.join(projectPath, 'dist');
  await mkdir(path.join(outputPath, 'node_modules', 'private-package'), { recursive: true });
  await writeFile(path.join(outputPath, 'index.html'), '<h1>Live</h1>');
  await writeFile(path.join(outputPath, '.env'), 'API_SECRET=must-not-upload');
  await writeFile(path.join(outputPath, '.env.example'), 'API_SECRET=');
  await writeFile(path.join(outputPath, 'node_modules', 'private-package', 'index.js'), 'private');

  const calls = [];
  let createdTree;
  const fetchImpl = async (url, init = {}) => {
    const requestUrl = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ pathname: requestUrl.pathname, method, body, headers: init.headers });
    assert.equal(init.headers.Authorization, 'Bearer test-access-token');

    if (requestUrl.pathname === '/user') return jsonResponse({ login: 'octocat' });
    if (requestUrl.pathname === '/repos/octocat/static-demo' && method === 'GET') {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    if (requestUrl.pathname === '/user/repos' && method === 'POST') {
      assert.equal(body.private, false);
      return jsonResponse({ name: 'static-demo', default_branch: 'main' });
    }
    if (requestUrl.pathname.endsWith('/git/ref/heads/gh-pages')) {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    if (requestUrl.pathname.endsWith('/git/ref/heads/main')) {
      return jsonResponse({ object: { sha: 'base-commit' } });
    }
    if (requestUrl.pathname.endsWith('/git/commits/base-commit')) {
      return jsonResponse({ tree: { sha: 'base-tree' } });
    }
    if (requestUrl.pathname.endsWith('/git/trees/base-tree')) {
      return jsonResponse({
        truncated: false,
        tree: [{ path: 'old.txt', type: 'blob', sha: 'old-sha' }],
      });
    }
    if (requestUrl.pathname.endsWith('/git/blobs') && method === 'POST') {
      return jsonResponse({ sha: `blob-${Buffer.from(body.content, 'base64').toString('hex').slice(0, 8)}` });
    }
    if (requestUrl.pathname.endsWith('/git/trees') && method === 'POST') {
      createdTree = body;
      return jsonResponse({ sha: 'new-tree' });
    }
    if (requestUrl.pathname.endsWith('/git/commits') && method === 'POST') {
      assert.deepEqual(body.parents, ['base-commit']);
      return jsonResponse({ sha: 'new-commit' });
    }
    if (requestUrl.pathname.endsWith('/git/refs') && method === 'POST') {
      assert.equal(body.ref, 'refs/heads/gh-pages');
      return jsonResponse({ ref: body.ref });
    }
    if (requestUrl.pathname === '/repos/octocat/static-demo/pages' && method === 'GET') {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    if (requestUrl.pathname === '/repos/octocat/static-demo/pages' && method === 'POST') {
      assert.deepEqual(body.source, { branch: 'gh-pages', path: '/' });
      return jsonResponse({ html_url: 'https://octocat.github.io/static-demo/' });
    }
    assert.fail(`Unexpected GitHub API request: ${method} ${requestUrl.pathname}`);
  };

  try {
    const result = await deployGitHubPages(
      projectPath,
      { projectName: 'Static Demo', outputDirectory: 'dist' },
      {},
      () => {},
      { accessToken: 'test-access-token', fetchImpl },
    );

    assert.equal(result.liveUrl, 'https://octocat.github.io/static-demo/');
    assert.ok(calls.every((call) => call.pathname.startsWith('/')));
    const paths = createdTree.tree.map((entry) => entry.path);
    assert.deepEqual(new Set(paths), new Set(['.env.example', '.nojekyll', 'index.html', 'old.txt']));
    assert.equal(createdTree.tree.find((entry) => entry.path === 'old.txt').sha, null);
    assert.equal(JSON.stringify(calls).includes('must-not-upload'), false);
    assert.equal(calls.some((call) => call.pathname.includes('node_modules')), false);
  } finally {
    await rm(projectPath, { recursive: true, force: true });
  }
});

test('GitHub Pages health checks preserve repository paths', async () => {
  let requestedUrl;
  const result = await verifyLiveUrl('https://octocat.github.io/static-demo/', {
    attempts: 1,
    delayMs: 0,
    preservePath: true,
    lookup: async () => [{ address: '185.199.108.153' }],
    fetchImpl: async (url) => {
      requestedUrl = url;
      return { status: 200 };
    },
  });

  assert.equal(result.verified, true);
  assert.equal(requestedUrl, 'https://octocat.github.io/static-demo/');
});
