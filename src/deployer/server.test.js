import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';

const allowedOrigin = 'https://preview.lazydeploy.pages.dev';

test('local companion pairs only through approved origins and protects deployer routes', async () => {
  const child = spawn(process.execPath, ['server.js', '--port', '4328'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  try {
    const deadline = Date.now() + 10_000;
    while (!output.includes('one-time companion code:')) {
      if (Date.now() > deadline) throw new Error(`Local companion did not start: ${stderr}`);
      if (child.exitCode !== null) throw new Error(`Local companion exited: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const address = output.match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[0];
    const pairingCode = output.match(/one-time companion code: ([A-F0-9]{8})/)?.[1];
    assert.ok(address);
    assert.ok(pairingCode);

    const preflight = await fetch(`${address}/api/deployer/pair`, {
      method: 'OPTIONS',
      headers: {
        Origin: allowedOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), allowedOrigin);
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

    const blocked = await fetch(`${address}/api/deployer/status`, {
      headers: { Origin: 'https://attacker.example' },
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);

    const status = await fetch(`${address}/api/deployer/status`, {
      headers: { Origin: allowedOrigin },
    });
    assert.equal(status.status, 200);
    assert.equal(status.headers.get('access-control-allow-origin'), allowedOrigin);

    const pair = await fetch(`${address}/api/deployer/pair`, {
      method: 'POST',
      headers: { Origin: allowedOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairingCode }),
    });
    assert.equal(pair.status, 200);
    const { token } = await pair.json();
    assert.equal(typeof token, 'string');

    const providers = await fetch(`${address}/api/deployer/providers`, {
      headers: { Origin: allowedOrigin, Authorization: `Bearer ${token}` },
    });
    assert.equal(providers.status, 200);
    assert.deepEqual(
      (await providers.json()).providers.map(({ id }) => id),
      ['cloudflare-pages', 'netlify', 'vercel', 'railway', 'render', 'fly', 'firebase-hosting', 'github-pages'],
    );

    const resolveResponse = await fetch(`${address}/api/deployer/projects/resolve`, {
      method: 'POST',
      headers: {
        Origin: allowedOrigin,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ projectName: path.basename(process.cwd()) }),
    });
    assert.equal(resolveResponse.status, 200);
    const { candidates } = await resolveResponse.json();
    assert.ok(candidates.length > 0);
    assert.equal(JSON.stringify(candidates).includes(process.cwd()), false);

    const plan = await fetch(
      `${address}/api/deployer/build-plan?candidateId=${encodeURIComponent(candidates[0].id)}`,
      { headers: { Origin: allowedOrigin, Authorization: `Bearer ${token}` } },
    );
    assert.equal(plan.status, 200);
    assert.equal((await plan.json()).supported, true);

    const secondPair = await fetch(`${address}/api/deployer/pair`, {
      method: 'POST',
      headers: { Origin: allowedOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairingCode }),
    });
    assert.equal(secondPair.status, 409);
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
  }
});
