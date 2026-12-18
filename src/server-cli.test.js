import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startServer } from '../server.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'bin', 'cli.js');

async function getFreePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function spawnCli(args, cwd) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const state = { child, stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { state.stdout += chunk; });
  child.stderr.on('data', (chunk) => { state.stderr += chunk; });
  return state;
}

async function waitForOutput(state, text, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!state.stdout.includes(text)) {
    if (state.child.exitCode !== null) {
      throw new Error(`CLI exited early (${state.child.exitCode}): ${state.stderr || state.stdout}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for "${text}". Output: ${state.stderr || state.stdout}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return state.stdout;
}

function waitForExit(child) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)));
}

test('startServer exposes launchCwd outside the package root and resolves package assets', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-launch-'));
  try {
    const outside = await startServer({ port: 0, launchCwd: project });
    try {
      assert.ok(outside.port > 0);
      const healthResponse = await fetch(`${outside.url}/api/health`);
      assert.equal(healthResponse.status, 200);
      const health = await healthResponse.json();
      assert.equal(health.ok, true);
      assert.equal(health.mode, 'local-companion');
      assert.equal(health.version, '1.0.0');
      assert.equal(health.launchCwd, project);

      const page = await fetch(`${outside.url}/`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /LazyDeploy/);

      const browserRegistry = await fetch(`${outside.url}/deployer/providers/registry.js`);
      assert.equal(browserRegistry.status, 200);
      assert.match(browserRegistry.headers.get('content-type'), /javascript/);
      assert.match(await browserRegistry.text(), /export function isDeployableHostId/);
    } finally {
      await outside.close();
    }

    const inside = await startServer({ port: 0, launchCwd: ROOT });
    try {
      const health = await (await fetch(`${inside.url}/api/health`)).json();
      assert.equal('launchCwd' in health, false, 'package root is never advertised as a user project');
    } finally {
      await inside.close();
    }
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test('bin/cli.js --local opens the local wizard and accepts a positional project path', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-local-'));
  const port = await getFreePort();
  const child = spawnCli(['--local', '--no-open', '--port', String(port), project], os.tmpdir());

  try {
    const output = await waitForOutput(child, 'Press Ctrl+C to stop the companion.');
    assert.ok(
      output.split('\n').some((line) => /Web Console:\s+http:\/\/127\.0\.0\.1:/.test(line) && line.trimEnd().endsWith(`http://127.0.0.1:${port}`)),
      `expected the local wizard URL without extra query parameters:\n${output}`,
    );
    assert.ok(output.includes(project));

    const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    assert.equal(health.launchCwd, project);
  } finally {
    const exited = waitForExit(child.child);
    child.child.kill('SIGTERM');
    await exited;
    await rm(project, { recursive: true, force: true });
  }
});

test('bin/cli.js boots from the user project folder and handles an already running companion', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-cli-'));
  const port = await getFreePort();
  const first = spawnCli(['--no-open', '--port', String(port)], project);

  try {
    const output = await waitForOutput(first, 'Press Ctrl+C to stop the companion.');
    assert.match(output, /Web Console:\s+https:\/\/lazydeploy\.pages\.dev\/\?app=1/);
    assert.match(output, new RegExp(`Local Companion:\\s+http://127\\.0\\.0\\.1:${port}`));
    assert.ok(output.includes(project));
    assert.match(output, /Companion code:/);

    const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    assert.equal(health.mode, 'local-companion');
    assert.equal(health.launchCwd, project);

    const second = spawnCli(['--no-open', '--port', String(port)], project);
    const secondOutput = await waitForOutput(second, 'LazyDeploy companion is already running');
    const exitCode = await waitForExit(second.child);
    assert.equal(exitCode, 0);
    assert.ok(secondOutput.split('\n').includes('LazyDeploy companion is already running'));
    assert.ok(secondOutput.includes(project));
  } finally {
    const exited = waitForExit(first.child);
    first.child.kill('SIGTERM');
    await exited;
    await rm(project, { recursive: true, force: true });
  }
});

test('local account and saved-report routes proxy the hosted account service', async () => {
  const seen = [];
  const mock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    seen.push({
      method: req.method,
      url: req.url,
      cookie: req.headers.cookie ?? '',
      origin: req.headers.origin ?? '',
      body,
    });
    const send = (status, payload, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };
    const signedIn = (req.headers.cookie ?? '').includes('lazydeploy_session=local-token');
    if (req.url === '/api/auth/session') {
      return send(200, { user: signedIn ? { email: 'ada@example.com', name: 'Ada' } : null });
    }
    if (req.url === '/api/auth/firebase/config') {
      return send(200, {
        config: { apiKey: 'test-key', authDomain: 'example.firebaseapp.com', projectId: 'demo', appId: '1:2:web:3' },
      });
    }
    if (req.url === '/api/auth/firebase/session' && req.method === 'POST') {
      return send(200, { user: { email: 'ada@example.com', name: 'Ada' } }, {
        'set-cookie': 'lazydeploy_session=local-token; Path=/; Max-Age=604800; Secure; HttpOnly; SameSite=Lax',
      });
    }
    if (req.url === '/api/auth/logout' && req.method === 'POST') {
      return send(200, { ok: true }, {
        'set-cookie': 'lazydeploy_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
      });
    }
    if (req.url === '/api/reports' && req.method === 'GET') {
      return signedIn ? send(200, { reports: [] }) : send(401, { error: 'Sign in to view saved scans.' });
    }
    if (req.url === '/api/reports' && req.method === 'POST') {
      return signedIn
        ? send(201, { id: '11111111-1111-1111-1111-111111111111', createdAt: '2026-12-17T00:00:00.000Z' })
        : send(401, { error: 'Sign in to save a scan.' });
    }
    return send(404, { error: 'Unknown endpoint.' });
  });

  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const mockOrigin = `http://127.0.0.1:${mock.address().port}`;
  const previousOrigin = process.env.LAZYDEPLOY_ACCOUNT_ORIGIN;
  process.env.LAZYDEPLOY_ACCOUNT_ORIGIN = mockOrigin;
  const server = await startServer({ port: 0 });

  try {
    const session = await (await fetch(`${server.url}/api/auth/session`)).json();
    assert.deepEqual(session, { user: null });

    const config = await (await fetch(`${server.url}/api/auth/firebase/config`)).json();
    assert.equal(config.config.projectId, 'demo');

    const login = await fetch(`${server.url}/api/auth/firebase/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: server.url },
      body: JSON.stringify({ idToken: 'x'.repeat(120) }),
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie, /^lazydeploy_session=local-token;/);
    assert.match(setCookie, /HttpOnly/);
    assert.doesNotMatch(setCookie, /Secure/i);
    assert.equal(seen.at(-1).origin, mockOrigin);
    assert.match(seen.at(-1).body, /"idToken"/);

    const authedSession = await (await fetch(`${server.url}/api/auth/session`, {
      headers: { cookie: 'lazydeploy_session=local-token; unrelated=secret' },
    })).json();
    assert.equal(authedSession.user.email, 'ada@example.com');
    assert.equal(seen.at(-1).cookie, 'lazydeploy_session=local-token');

    const reports = await (await fetch(`${server.url}/api/reports`, {
      headers: { cookie: 'lazydeploy_session=local-token' },
    })).json();
    assert.deepEqual(reports, { reports: [] });

    const save = await fetch(`${server.url}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: server.url, cookie: 'lazydeploy_session=local-token' },
      body: JSON.stringify({ projectName: 'Demo', score: 84, grade: 'B', category: 'Static', summary: 'Ready', recommendations: [] }),
    });
    assert.equal(save.status, 201);
    assert.equal(seen.at(-1).origin, mockOrigin);
    assert.equal(seen.at(-1).cookie, 'lazydeploy_session=local-token');

    const logout = await fetch(`${server.url}/api/auth/logout`, {
      method: 'POST',
      headers: { origin: server.url, cookie: 'lazydeploy_session=local-token' },
    });
    assert.equal(logout.status, 200);
    const cleared = logout.headers.get('set-cookie');
    assert.match(cleared, /^lazydeploy_session=;/);
    assert.match(cleared, /Max-Age=0/);
    assert.doesNotMatch(cleared, /Secure/i);

    const google = await fetch(`${server.url}/api/auth/google/start`, { redirect: 'manual' });
    assert.equal(google.status, 302);
    assert.equal(google.headers.get('location'), `${mockOrigin}/api/auth/google/start`);
  } finally {
    await server.close();
    await new Promise((resolve) => mock.close(resolve));
    if (previousOrigin === undefined) delete process.env.LAZYDEPLOY_ACCOUNT_ORIGIN;
    else process.env.LAZYDEPLOY_ACCOUNT_ORIGIN = previousOrigin;
  }
});
