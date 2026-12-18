import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import test from 'node:test';

import { checkAuthStatus, extractAuthPrompts, startCliLogin } from './authManager.js';
import { runLocalBuild } from './buildRunner.js';
import { runCli, runFirebaseCli } from './cliRunner.js';
import { executeDeploy } from './engine.js';
import { PaywallError } from './paywall.js';
import { deployCloudflare } from './providers/cloudflare.js';
import { deployFirebase } from './providers/firebase.js';
import { deployNetlify } from './providers/netlify.js';
import { deployRailway } from './providers/railway.js';
import { deployRender } from './providers/render.js';
import { deployVercel } from './providers/vercel.js';
import { verifyLiveUrl } from './verifier.js';

function createMockSpawn(handler) {
  const calls = [];
  const spawnImpl = (executable, args, options) => {
    const call = { executable, args, options, stdinData: '' };
    calls.push(call);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = options?.stdio?.[0] === 'pipe' ? new PassThrough() : null;
    if (child.stdin) {
      child.stdin.on('data', (chunk) => {
        call.stdinData += chunk.toString('utf8');
      });
    }
    child.kill = () => true;

    setImmediate(async () => {
      try {
        const res = await handler(call, child);
        if (res?.enoent) {
          child.stdout.end();
          child.stderr.end();
          child.emit('error', Object.assign(new Error(`${executable} ENOENT`), { code: 'ENOENT' }));
          return;
        }
        const outChunks = Array.isArray(res?.stdout) ? res.stdout : res?.stdout ? [res.stdout] : [];
        const errChunks = Array.isArray(res?.stderr) ? res.stderr : res?.stderr ? [res.stderr] : [];
        for (const chunk of outChunks) child.stdout.write(chunk);
        for (const chunk of errChunks) child.stderr.write(chunk);
        child.stdout.end();
        child.stderr.end();
        setImmediate(() => child.emit('close', res?.code ?? 0));
      } catch (error) {
        child.emit('error', error);
      }
    });
    return child;
  };
  return { spawnImpl, calls };
}

test('runCli uses ignore stdin by default, falls back to npx -y, and scrubs secrets across chunks', async () => {
  const { spawnImpl, calls } = createMockSpawn((call) => {
    if (call.executable === 'vercel' || call.executable.endsWith('/vercel')) {
      return { enoent: true };
    }
    return {
      code: 0,
      stdout: ['Deploying token super-', 'secret-123 to https://demo.vercel.app\n'],
    };
  });

  const streamed = [];
  const res = await runCli('vercel', ['whoami'], {
    packageName: 'vercel',
    secrets: ['super-secret-123'],
    skipLocalBin: true,
    spawnImpl,
    onOutput: (chunk) => streamed.push(chunk),
  });

  assert.equal(res.code, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].executable, 'npx');
  assert.deepEqual(calls[1].args, ['-y', 'vercel', 'whoami']);
  assert.deepEqual(calls[1].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(res.output.includes('super-secret-123'), false);
  assert.ok(streamed.join('').includes('[REDACTED]'));
});

test('runCli streams stdout and stderr separately and returns stderr on command failure', async () => {
  const { spawnImpl } = createMockSpawn(() => ({
    code: 1,
    stdout: 'Starting deployment\n',
    stderr: 'Error: Project names must be lowercase\n',
  }));
  const streamed = [];
  const result = await runCli('vercel', ['deploy'], {
    packageName: 'vercel',
    skipLocalBin: true,
    spawnImpl,
    onLine: (line) => streamed.push(line),
  });

  assert.equal(result.code, 1);
  assert.equal(result.stdout, 'Starting deployment\n');
  assert.equal(result.stderr, 'Error: Project names must be lowercase\n');
  assert.deepEqual(streamed, ['Starting deployment', 'Error: Project names must be lowercase']);
});

test('runFirebaseCli retries a broken cached package with a fresh temporary npm cache', async () => {
  let npxCalls = 0;
  let freshCache;
  const { spawnImpl, calls } = createMockSpawn((call) => {
    if (call.executable === 'firebase-tools') return { enoent: true };
    npxCalls += 1;
    if (npxCalls === 1) {
      return {
        code: 1,
        stderr: "Error: Cannot find module '../async/eachOfLimit.js'\ncode: 'MODULE_NOT_FOUND'\nrequireStack: ['/home/user/.npm/_npx/firebase-tools/lib/logger.js']\n",
      };
    }
    freshCache = call.options.env.npm_config_cache;
    return { code: 0, stdout: 'Firebase login completed\n' };
  });

  const result = await runFirebaseCli(['login'], {
    env: { PATH: process.env.PATH ?? '' },
    spawnImpl,
  });

  assert.equal(result.code, 0);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].executable, 'npx');
  assert.equal(calls[2].options.env.NPM_CONFIG_CACHE, freshCache);
  assert.ok(freshCache);
  assert.equal(existsSync(freshCache), false);
});

test('runFirebaseCli bypasses a broken global executable during its fresh-cache retry', async () => {
  const { spawnImpl, calls } = createMockSpawn((call) => {
    if (call.executable === 'firebase-tools') {
      return {
        code: 1,
        stderr: "Error: Cannot find module './once.js'\ncode: 'MODULE_NOT_FOUND'\nrequireStack: ['/home/user/.npm/_npx/firebase-tools/lib/logger.js']\n",
      };
    }
    return { code: 0, stdout: 'Firebase login completed\n' };
  });

  const result = await runFirebaseCli(['login'], { spawnImpl });

  assert.equal(result.code, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].executable, 'firebase-tools');
  assert.equal(calls[1].executable, 'npx');
  assert.deepEqual(calls[1].args, ['-y', 'firebase-tools', 'login']);
  assert.notEqual(calls[1].options.env.npm_config_cache, process.env.npm_config_cache);
});

test('runFirebaseCli does not retry ordinary Firebase CLI failures', async () => {
  const { spawnImpl, calls } = createMockSpawn((call) => {
    if (call.executable === 'firebase-tools') return { enoent: true };
    return { code: 1, stderr: 'Authentication failed\n' };
  });

  const result = await runFirebaseCli(['login'], { spawnImpl });

  assert.equal(result.code, 1);
  assert.equal(calls.length, 2);
});

test('extractAuthPrompts parses OAuth URLs and device codes cleanly', () => {
  const cf = extractAuthPrompts(
    'Open https://dash.cloudflare.com/oauth2/device?user_code=WXYZ-1234 and enter code WXYZ-1234',
  );
  assert.equal(cf.url, 'https://dash.cloudflare.com/oauth2/device?user_code=WXYZ-1234');
  assert.equal(cf.code, 'WXYZ-1234');

  const vc = extractAuthPrompts(
    'Visit https://vercel.com/oauth/device\nEnter the code: ABCD-EFGH\n',
  );
  assert.equal(vc.url, 'https://vercel.com/oauth/device');
  assert.equal(vc.code, 'ABCD-EFGH');
});

test('checkAuthStatus handles all 4 CLI providers accurately', async () => {
  const cfLoggedOut = createMockSpawn(() => ({
    code: 0,
    stdout: 'You are not authenticated. Please run `wrangler login`.\n',
  }));
  const cfOut = await checkAuthStatus('cloudflare', { spawnImpl: cfLoggedOut.spawnImpl });
  assert.equal(cfOut.loggedIn, false);
  assert.equal(cfOut.account, null);

  const cfLoggedIn = createMockSpawn(() => ({
    code: 0,
    stdout: 'You are logged in with an OAuth Token, associated with the email dev@example.com!\n',
  }));
  const cfIn = await checkAuthStatus('cloudflare', { spawnImpl: cfLoggedIn.spawnImpl });
  assert.equal(cfIn.loggedIn, true);
  assert.equal(cfIn.account, 'dev@example.com');

  const vcLoggedIn = createMockSpawn(() => ({
    code: 0,
    stdout: 'Vercel CLI 41.0.0\nakina-dev\n',
  }));
  const vcIn = await checkAuthStatus('vercel', { spawnImpl: vcLoggedIn.spawnImpl });
  assert.equal(vcIn.loggedIn, true);
  assert.equal(vcIn.account, 'akina-dev');

  const nlLoggedIn = createMockSpawn(() => ({
    code: 0,
    stdout: '──────────────────────\n Current Netlify User:\n──────────────────────\nEmail: hello@netlify.test\n',
  }));
  const nlIn = await checkAuthStatus('netlify', { spawnImpl: nlLoggedIn.spawnImpl });
  assert.equal(nlIn.loggedIn, true);
  assert.equal(nlIn.account, 'hello@netlify.test');

  const rwLoggedIn = createMockSpawn(() => ({
    code: 0,
    stdout: 'Logged in as Akina (akina@railway.test)\n',
  }));
  const rwIn = await checkAuthStatus('railway', { spawnImpl: rwLoggedIn.spawnImpl });
  assert.equal(rwIn.loggedIn, true);
  assert.equal(rwIn.account, 'Akina (akina@railway.test)');
});

test('Netlify auth checks the user API and falls back to the local CLI config', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-netlify-auth-'));
  try {
    const apiMock = createMockSpawn((call) => {
      assert.deepEqual(call.args, ['api', 'getCurrentUser']);
      return { code: 0, stdout: '{"email":"hello@netlify.test"}\n' };
    });
    const apiAuth = await checkAuthStatus('netlify', { spawnImpl: apiMock.spawnImpl });
    assert.deepEqual(
      { loggedIn: apiAuth.loggedIn, account: apiAuth.account },
      { loggedIn: true, account: 'hello@netlify.test' },
    );
    assert.equal(apiMock.calls.some((call) => call.args[0] === 'status'), false);

    const configHome = path.join(homeDir, 'xdg');
    const configDir = path.join(configHome, 'netlify');
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, 'config.json'), JSON.stringify({ userId: 'netlify-user-123' }));
    const configMock = createMockSpawn(() => ({
      code: 1,
      stderr: 'API request failed',
    }));
    const configAuth = await checkAuthStatus('netlify', {
      homeDir,
      env: { ...process.env, XDG_CONFIG_HOME: configHome },
      spawnImpl: configMock.spawnImpl,
    });
    assert.equal(configAuth.loggedIn, true);
    assert.equal(configAuth.account, 'netlify-user-123');
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('extractAuthPrompts ignores package manager docs and parses the new Firebase login prompt', () => {
  const noisy = [
    'npm WARN deprecated old-pkg@1.0.0: see https://www.npmjs.com/support',
    'npm WARN see https://github.com/npm/cli/issues for help',
    'See https://docs.npmjs.com/cli for documentation',
  ].join('\n');
  assert.deepEqual(extractAuthPrompts(noisy), { url: null, code: null });

  const firebaseUrl = 'https://auth.firebase.tools/login?code_challenge=sCWdRPccWeoHD_A8exCjRGNuyP_0Iin-HQ1wQkcIf0A&session=371ca95b-cabf-4e04-a516-0c72820d230f&attest=kkGrHrf5u4PR_n2a-LMbZZp6YUI8TZB_XVh5EVh-rkE';
  const prompt = extractAuthPrompts(`npm WARN deprecated foo: https://www.npmjs.com/support
To sign in to the Firebase CLI:
1. Take note of your session ID:
   371CA
2. Visit the URL below on any device and follow the instructions to get your code:
   ${firebaseUrl}
3. Complete the login by running:
   firebase login <authorizationCode>`);
  assert.equal(prompt.url, firebaseUrl);
  assert.equal(prompt.code, null);
  assert.equal(prompt.sessionId, '371CA');
});

test('checkAuthStatus reads the Firebase local session without spawning npx, even with zero projects', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-firebase-auth-'));
  try {
    const configDir = path.join(homeDir, '.config', 'configstore');
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, 'firebase-tools.json'),
      JSON.stringify({
        user: { email: 'zero-projects@firebase.test' },
        tokens: { refresh_token: 'refresh-token', access_token: 'access-token' },
      }),
    );
    const { spawnImpl, calls } = createMockSpawn(() => ({ code: 1 }));
    const status = await checkAuthStatus('firebase-hosting', {
      homeDir,
      env: { PATH: process.env.PATH ?? '' },
      spawnImpl,
    });
    assert.equal(status.loggedIn, true);
    assert.equal(status.authenticated, true);
    assert.equal(status.account, 'zero-projects@firebase.test');
    assert.deepEqual(status.projects, []);
    assert.equal(calls.length, 0);

    const emptyHome = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-firebase-empty-'));
    try {
      const pendingDir = path.join(emptyHome, '.config', 'configstore');
      await mkdir(pendingDir, { recursive: true });
      await writeFile(
        path.join(pendingDir, 'firebase-tools.json'),
        JSON.stringify({ tempLoginState: { sessionId: '371ca95b', codeVerifier: 'verifier' } }),
      );
      const loggedOut = await checkAuthStatus('firebase', {
        homeDir: emptyHome,
        env: { PATH: process.env.PATH ?? '' },
        spawnImpl,
      });
      assert.equal(loggedOut.loggedIn, false);
      assert.equal(loggedOut.account, null);
      assert.equal(calls.length, 0);
    } finally {
      await rm(emptyHome, { recursive: true, force: true });
    }
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('startCliLogin starts Firebase remote sign-in and returns a paste-code prompt without verification failure', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-firebase-start-'));
  try {
    const firebaseUrl = 'https://auth.firebase.tools/login?code_challenge=abc&session=371ca95b-cabf-4e04-a516-0c72820d230f&attest=xyz';
    const newFlow = `npm WARN deprecated foo: see https://www.npmjs.com/support
To sign in to the Firebase CLI:
1. Take note of your session ID:
   371CA
2. Visit the URL below on any device and follow the instructions to get your code:
   ${firebaseUrl}
3. Complete the login by running:
   firebase login <authorizationCode>`;
    const { spawnImpl } = createMockSpawn((call) => {
      if (call.args[0] === 'login') return { code: 0, stdout: newFlow };
      return { code: 1 };
    });
    const events = [];
    const result = await startCliLogin('firebase-hosting', (event) => events.push(event), {
      homeDir,
      env: { PATH: process.env.PATH ?? '' },
      spawnImpl,
    });

    assert.equal(result.loggedIn, false);
    assert.equal(result.needsCode, true);
    assert.equal(result.url, firebaseUrl);
    assert.equal(result.sessionId, '371CA');
    assert.ok(events.some((event) =>
      event.type === 'login_prompt' &&
      event.needsCode === true &&
      event.url === firebaseUrl &&
      event.sessionId === '371CA'));
    assert.equal(events.some((event) => event.type === 'error'), false);
    assert.equal(events.some((event) => typeof event.url === 'string' && event.url.includes('npmjs.com')), false);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('startCliLogin completes Firebase sign-in with a pasted authorization code without logging the code', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-firebase-complete-'));
  try {
    const configDir = path.join(homeDir, '.config', 'configstore');
    const code = '4/0Aexample-authorization-code';
    const { spawnImpl, calls } = createMockSpawn(async () => {
      await mkdir(configDir, { recursive: true });
      await writeFile(
        path.join(configDir, 'firebase-tools.json'),
        JSON.stringify({
          user: { email: 'firebase-user@example.test' },
          tokens: { refresh_token: 'fresh-refresh-token' },
        }),
      );
      return { code: 0, stdout: 'Success! Logged in as firebase-user@example.test\n' };
    });
    const events = [];
    const result = await startCliLogin('firebase', (event) => events.push(event), {
      homeDir,
      env: { PATH: process.env.PATH ?? '' },
      spawnImpl,
      loginCode: code,
    });

    assert.equal(result.loggedIn, true);
    assert.equal(result.account, 'firebase-user@example.test');
    assert.deepEqual(calls.at(-1).args.slice(-2), ['login', code]);
    assert.equal(events.some((event) => JSON.stringify(event).includes(code)), false);
    assert.ok(events.some((event) => event.type === 'authenticated' && event.account === 'firebase-user@example.test'));

    const invalidHome = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-firebase-invalid-'));
    try {
      await assert.rejects(
        startCliLogin('firebase', () => {}, { homeDir: invalidHome, loginCode: 'bad code with spaces' }),
        { code: 'INVALID_LOGIN_CODE' },
      );
    } finally {
      await rm(invalidHome, { recursive: true, force: true });
    }
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('deployFirebase creates a project and Hosting site when the account has none, then writes SPA config', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-firebase-deploy-'));
  try {
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    await writeFile(path.join(dir, 'dist', 'index.html'), '<h1>Firebase app</h1>');
    let deployCalls = 0;
    const { spawnImpl, calls } = createMockSpawn((call) => {
      if (call.args[0] === 'projects:list') {
        return { code: 0, stdout: JSON.stringify({ status: 'success', result: [] }) };
      }
      if (call.args[0] === 'projects:create') {
        assert.equal(call.args[1], 'my-site');
        assert.ok(call.args.includes('--non-interactive'));
        return { code: 0, stdout: 'Created Firebase project my-site\n' };
      }
      if (call.args[0] === 'deploy') {
        deployCalls += 1;
        if (deployCalls === 1) {
          return {
            code: 1,
            stderr: 'Error: Unable to deploy to Hosting as there is no Hosting site. Use firebase hosting:sites:create to create a site.',
          };
        }
        assert.deepEqual(call.args, ['deploy', '--only', 'hosting', '--project=my-site', '--non-interactive']);
        return { code: 0, stdout: 'Hosting URL: https://my-site.web.app\n' };
      }
      if (call.args[0] === 'hosting:sites:create') {
        assert.equal(call.args[1], 'my-site');
        return { code: 0, stdout: 'Site created\n' };
      }
      return { code: 1, stderr: `Unexpected command: ${call.args.join(' ')}` };
    });

    const deployed = await deployFirebase(
      dir,
      { projectName: 'My Site', projectType: 'spa', framework: 'vite', outputDirectory: 'dist' },
      {},
      () => {},
      { spawnImpl },
    );

    assert.equal(deployed.liveUrl, 'https://my-site.web.app');
    assert.deepEqual(
      calls.map((call) => call.args[0]),
      ['projects:list', 'projects:create', 'deploy', 'hosting:sites:create', 'deploy'],
    );
    const config = JSON.parse(await readFile(path.join(dir, 'firebase.json'), 'utf8'));
    assert.equal(config.hosting.public, 'dist');
    assert.deepEqual(config.hosting.rewrites, [{ source: '**', destination: '/index.html' }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('startCliLogin skips login when already authenticated and emits login_prompt + authenticated for device flow', async () => {
  const already = createMockSpawn(() => ({
    code: 0,
    stdout: 'You are logged in with an OAuth Token, associated with the email user@cf.dev!\n',
  }));
  const events1 = [];
  const res1 = await startCliLogin('cloudflare', (e) => events1.push(e), { spawnImpl: already.spawnImpl });
  assert.equal(res1.loggedIn, true);
  assert.equal(already.calls.length, 1);
  assert.ok(events1.some((e) => e.type === 'authenticated' && e.account === 'user@cf.dev'));

  let callCount = 0;
  const deviceFlow = createMockSpawn((call) => {
    callCount += 1;
    if (call.args[0] === 'whoami' && callCount === 1) {
      return { code: 1, stderr: 'Not authenticated' };
    }
    if (call.args[0] === 'login') {
      assert.deepEqual(call.args, ['login', '--device']);
      return {
        code: 0,
        stdout: 'Visit https://dash.cloudflare.com/oauth2/device and enter code QWER-TYUI\n',
      };
    }
    return {
      code: 0,
      stdout: 'You are logged in with an OAuth Token, associated with the email new@cf.dev!\n',
    };
  });
  const events2 = [];
  const res2 = await startCliLogin('cloudflare', (e) => events2.push(e), { spawnImpl: deviceFlow.spawnImpl });
  assert.equal(res2.loggedIn, true);
  assert.equal(res2.account, 'new@cf.dev');
  assert.ok(events2.some((e) =>
    e.type === 'login_prompt' &&
    e.url === 'https://dash.cloudflare.com/oauth2/device' &&
    e.code === 'QWER-TYUI'));
  assert.ok(events2.some((e) => e.type === 'authenticated' && e.account === 'new@cf.dev'));
});

test('runLocalBuild skips non-Node/static/backend projects cleanly and builds Node projects', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-m3-build-'));
  try {
    await writeFile(path.join(dir, 'index.html'), '<h1>Static</h1>');
    const logsStatic = [];
    const { spawnImpl: noCallsSpawn, calls: noCalls } = createMockSpawn(() => ({ code: 0 }));
    const staticRes = await runLocalBuild(
      dir,
      { projectType: 'static', installCommand: null, buildCommand: null, outputDirectory: '.' },
      (l) => logsStatic.push(l),
      { spawnImpl: noCallsSpawn },
    );
    assert.equal(staticRes.skipped, true);
    assert.equal(noCalls.length, 0);
    assert.ok(logsStatic.some((l) => l.includes('Skipping local build')));

    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'vite build' } }));
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    const { spawnImpl: nodeSpawn, calls: nodeCalls } = createMockSpawn(() => ({
      code: 0,
      stdout: 'Built dist/\n',
    }));
    const buildLogs = [];
    const nodeRes = await runLocalBuild(
      dir,
      { projectType: 'frontend', installCommand: 'npm install', buildCommand: 'npm run build', outputDirectory: 'dist' },
      (l) => buildLogs.push(l),
      { spawnImpl: nodeSpawn },
    );
    assert.equal(nodeRes.skipped, false);
    assert.deepEqual(nodeCalls.map((c) => [c.executable, c.args]), [
      ['npm', ['install']],
      ['npm', ['run', 'build']],
    ]);

    const failedBuildLogs = [];
    const { spawnImpl: failedBuildSpawn } = createMockSpawn(() => ({
      code: 1,
      stdout: 'Building project\n',
      stderr: 'Error: Missing VITE_API_URL\n',
    }));
    await assert.rejects(
      runLocalBuild(
        dir,
        { projectType: 'frontend', installCommand: null, buildCommand: 'npm run build', outputDirectory: 'dist' },
        (line) => failedBuildLogs.push(line),
        { spawnImpl: failedBuildSpawn },
      ),
      /Build command failed with exit code 1\. Error: Missing VITE_API_URL/,
    );
    assert.ok(failedBuildLogs.includes('Building project'));
    assert.ok(failedBuildLogs.includes('Error: Missing VITE_API_URL'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('provider deployers run non-interactively and parse live URLs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-m3-providers-'));
  try {
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    await writeFile(path.join(dir, 'dist', 'index.html'), '<h1>Hi</h1>');

    // Cloudflare
    const cfMock = createMockSpawn((call) => {
      if (call.args.slice(0, 3).join(' ') === 'pages project create') {
        return { code: 1, stderr: 'Project already exists' };
      }
      if (call.args.slice(0, 3).join(' ') === 'pages secret put') {
        assert.equal(call.stdinData, 'secret-val');
        return { code: 0, stdout: 'Success' };
      }
      if (call.args.slice(0, 2).join(' ') === 'pages deploy') {
        assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
        return { code: 0, stdout: 'Deployment complete! https://abc123.my-site.pages.dev\n' };
      }
      return { code: 0 };
    });
    const cfOut = await deployCloudflare(
      dir,
      { projectName: 'My Site!', outputDirectory: 'dist' },
      { API_SECRET: 'secret-val' },
      () => {},
      { spawnImpl: cfMock.spawnImpl },
    );
    assert.equal(cfOut.liveUrl, 'https://abc123.my-site.pages.dev');

    // Vercel
    const uppercaseDir = path.join(dir, 'WORLD-CLOCK');
    await mkdir(uppercaseDir, { recursive: true });
    const vcMock = createMockSpawn((call) => {
      assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
      assert.equal(call.options.cwd, uppercaseDir);
      if (call.args[0] === 'link') {
        assert.deepEqual(call.args, ['link', '--yes', '--project', 'world-clock']);
        return { code: 0, stdout: 'Linked to project\n' };
      }
      assert.deepEqual(call.args.slice(0, 6), [
        'deploy',
        '--prod',
        '--yes',
        '--project',
        'world-clock',
        '--create-if-missing',
      ]);
      assert.ok(call.args.includes('FOO=bar'));
      return { code: 0, stdout: 'Production: https://my-site-xyz.vercel.app [2s]\n' };
    });
    const vcOut = await deployVercel(
      uppercaseDir,
      { outputDirectory: '.', projectName: 'WORLD-CLOCK', buildCommand: 'npm run build' },
      { FOO: 'bar' },
      () => {},
      { spawnImpl: vcMock.spawnImpl },
    );
    assert.equal(vcOut.liveUrl, 'https://my-site-xyz.vercel.app');
    assert.deepEqual(vcMock.calls.map((call) => call.args[0]), ['link', 'deploy']);
    assert.equal(vcMock.calls.some((call) => call.args.includes('WORLD-CLOCK')), false);

    await mkdir(path.join(uppercaseDir, '.vercel'), { recursive: true });
    await writeFile(path.join(uppercaseDir, '.vercel', 'project.json'), '{}');
    const vcErrorMock = createMockSpawn((call) => ({
      code: 1,
      stderr: 'Error: The project name must contain only lowercase letters\n',
    }));
    await assert.rejects(
      deployVercel(uppercaseDir, { outputDirectory: '.', projectName: 'WORLD-CLOCK' }, {}, () => {}, {
        spawnImpl: vcErrorMock.spawnImpl,
      }),
      /Vercel CLI deployment failed\. Error: The project name must contain only lowercase letters/,
    );

    // Netlify (creates site non-interactively + writes .netlify/state.json + sets env + deploys --no-build)
    const nlMock = createMockSpawn((call) => {
      assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
      if (call.args[0] === 'api' && call.args[1] === 'createSite') {
        const data = JSON.parse(call.args[3]);
        assert.match(data.name, /^my-site-[a-f0-9]{5}$/);
        return { code: 0, stdout: '{"id":"netlify-site-999"}\n' };
      }
      if (call.args[0] === 'env:set') {
        assert.deepEqual(call.args, ['env:set', 'PUBLIC_URL', 'https://x.test']);
        return { code: 0, stdout: 'Set' };
      }
      if (call.args[0] === 'deploy') {
        assert.ok(call.args.includes('--prod'));
        assert.ok(call.args.includes('--no-build'));
        assert.ok(call.args.includes('--site=netlify-site-999'));
        return { code: 0, stdout: 'Website URL: https://my-site.netlify.app\n' };
      }
      return { code: 0 };
    });
    const nlOut = await deployNetlify(
      dir,
      { projectName: 'my-site', outputDirectory: 'dist' },
      { PUBLIC_URL: 'https://x.test' },
      () => {},
      { spawnImpl: nlMock.spawnImpl },
    );
    assert.equal(nlOut.liveUrl, 'https://my-site.netlify.app');
    assert.equal(existsSync(path.join(dir, '.netlify', 'state.json')), true);
    const savedState = JSON.parse(await readFile(path.join(dir, '.netlify', 'state.json'), 'utf8'));
    assert.equal(savedState.siteId, 'netlify-site-999');

    // Railway (happy path + paywall error path)
    const rwMock = createMockSpawn((call) => {
      assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
      if (call.args[0] === 'status') return { code: 1, stderr: 'No linked project' };
      if (call.args[0] === 'init') return { code: 0, stdout: 'Created project' };
      if (call.args[0] === 'variables') {
        assert.deepEqual(call.args, ['variables', '--set', 'PORT=8080', '--skip-deploys']);
        return { code: 0, stdout: 'Saved' };
      }
      if (call.args[0] === 'up') {
        assert.deepEqual(call.args, ['up', '--ci', '--yes']);
        return { code: 0, stdout: 'Deployed!' };
      }
      if (call.args[0] === 'domain') {
        return { code: 0, stdout: 'https://api-prod.up.railway.app\n' };
      }
      return { code: 0 };
    });
    const rwOut = await deployRailway(
      dir,
      { projectName: 'api-prod' },
      { PORT: '8080' },
      () => {},
      { spawnImpl: rwMock.spawnImpl },
    );
    assert.equal(rwOut.liveUrl, 'https://api-prod.up.railway.app');

    const rwPaywall = createMockSpawn((call) => {
      if (call.args[0] === 'status') return { code: 0, stdout: '{"project":"p"}' };
      if (call.args[0] === 'up') return { code: 1, stderr: 'Error: Trial expired. Please add a credit card (HTTP 402).' };
      return { code: 0 };
    });
    await assert.rejects(
      deployRailway(dir, { projectName: 'api-prod' }, {}, () => {}, { spawnImpl: rwPaywall.spawnImpl }),
      (err) => err instanceof PaywallError && err.billingUrl === 'https://railway.app/account/billing',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('executeDeploy streams failing Vercel stderr and returns its last line as the error', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-vercel-error-'));
  try {
    await writeFile(path.join(dir, 'index.html'), '<h1>World Clock</h1>');
    const { spawnImpl } = createMockSpawn((call) => {
      if (call.args[0] === 'link') return { code: 0, stdout: 'Linked Vercel project\n' };
      return {
        code: 1,
        stdout: 'Starting production deployment\n',
        stderr: 'Error: Vercel rejected the project slug\n',
      };
    });
    const events = [];
    const result = await executeDeploy(
      {
        folderPath: dir,
        provider: 'vercel',
        blueprint: { projectName: 'WORLD-CLOCK', projectType: 'static', buildCommand: null, outputDirectory: '.' },
        billingConfirmed: true,
      },
      (event) => events.push(event),
      { spawnImpl },
    );

    assert.equal(result.ok, false);
    assert.ok(events.some((event) => event.type === 'log' && event.message === 'Starting production deployment'));
    assert.ok(events.some((event) => event.type === 'log' && event.message === 'Error: Vercel rejected the project slug'));
    assert.ok(events.some((event) => event.type === 'error' && event.message.includes('Error: Vercel rejected the project slug')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('executeDeploy handles Railway paywall pause & resume without losing state', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-m3-engine-'));
  try {
    await writeFile(path.join(dir, 'main.py'), 'print("hello")\n');
    await writeFile(path.join(dir, 'requirements.txt'), 'flask==3.0.0\n');

    const pauseEvents = [];
    const paused = await executeDeploy(
      {
        folderPath: dir,
        provider: 'railway',
        blueprint: { projectType: 'backend', framework: 'python', installCommand: null, buildCommand: null, outputDirectory: '.' },
        envVars: { FLASK_ENV: 'production' },
      },
      (event) => pauseEvents.push(event),
    );
    assert.equal(paused.paused, true);
    assert.ok(paused.deployId);
    const paywallEvent = pauseEvents.find((e) => e.type === 'paywall');
    assert.equal(paywallEvent.billingUrl, 'https://railway.app/account/billing');

    const rwMock = createMockSpawn((call) => {
      if (call.args[0] === 'status') return { code: 0, stdout: '{"project":"py"}' };
      if (call.args[0] === 'variables') return { code: 0, stdout: 'Set' };
      if (call.args[0] === 'up') return { code: 0, stdout: 'Build logs...' };
      if (call.args[0] === 'domain') return { code: 0, stdout: 'https://py-api.up.railway.app\n' };
      return { code: 0 };
    });

    const resumeEvents = [];
    const resumed = await executeDeploy(
      { deployId: paused.deployId, billingConfirmed: true },
      (event) => resumeEvents.push(event),
      {
        spawnImpl: rwMock.spawnImpl,
        verifyOptions: {
          attempts: 2,
          delayMs: 0,
          lookup: async () => [{ address: '93.184.216.34' }],
          fetchImpl: async () => ({ status: 200 }),
          wait: async () => {},
        },
      },
    );
    assert.equal(resumed.ok, true);
    assert.equal(resumed.liveUrl, 'https://py-api.up.railway.app');
    assert.ok(resumeEvents.some((e) => e.type === 'success' && e.liveUrl === 'https://py-api.up.railway.app' && e.verified === true));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verifyLiveUrl polls up to 5 times until status < 400', async () => {
  let hits = 0;
  const result = await verifyLiveUrl('https://demo.pages.dev', {
    attempts: 5,
    delayMs: 0,
    lookup: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async () => {
      hits += 1;
      return { status: hits < 3 ? 503 : 200 };
    },
    wait: async () => {},
  });
  assert.equal(result.verified, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.status, 200);
});

test('server exposes /api/health, /api/auth/status, /api/auth/login, /api/deploy, /api/deploy/resume with PNA & strict CORS', async () => {
  const child = spawn(process.execPath, ['server.js', '--port', '4329'], {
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
      if (Date.now() > deadline) throw new Error(`Server did not start: ${stderr}`);
      if (child.exitCode !== null) throw new Error(`Server exited early: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const base = 'http://127.0.0.1:4329';

    // Strict CORS + PNA check for https://lazydeploy.pages.dev
    const preflight = await fetch(`${base}/api/deploy`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://lazydeploy.pages.dev',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://lazydeploy.pages.dev');
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

    // Port 4322 origins allowed
    const preflightLocal = await fetch(`${base}/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:4322' },
    });
    assert.equal(preflightLocal.status, 204);
    assert.equal(preflightLocal.headers.get('access-control-allow-origin'), 'http://localhost:4322');
    assert.equal(preflightLocal.headers.get('access-control-allow-private-network'), 'true');

    // Attacker origin blocked
    const attacker = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(attacker.status, 403);
    assert.equal(attacker.headers.get('access-control-allow-origin'), null);

    // Health shape
    const healthRes = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://lazydeploy.pages.dev' },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('access-control-allow-private-network'), 'true');
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'local-companion');
    assert.equal(health.node, process.version);

    // Auth status invalid provider -> 400
    const badAuth = await fetch(`${base}/api/auth/status?provider=unknown`, {
      headers: { Origin: 'http://127.0.0.1:4322' },
    });
    assert.equal(badAuth.status, 400);

    // Deploy SSE paywall pause -> resume
    const tempProj = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-m3-sse-'));
    try {
      await writeFile(path.join(tempProj, 'main.py'), 'print("ok")\n');
      const deployRes = await fetch(`${base}/api/deploy`, {
        method: 'POST',
        headers: { Origin: 'https://lazydeploy.pages.dev', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderPath: tempProj,
          provider: 'railway',
          blueprint: { projectType: 'backend', buildCommand: null, outputDirectory: '.' },
          envVars: {},
        }),
      });
      assert.equal(deployRes.status, 200);
      assert.match(deployRes.headers.get('content-type'), /text\/event-stream/);
      const sseText = await deployRes.text();
      assert.ok(sseText.includes('event: paywall'));
      assert.ok(sseText.includes('https://railway.app/account/billing'));
    } finally {
      await rm(tempProj, { recursive: true, force: true });
    }

    // POST /api/stage writes clean workspace files and skips .env, .git, node_modules, .venv, dist
    const stageRes = await fetch(`${base}/api/stage`, {
      method: 'POST',
      headers: { Origin: 'https://lazydeploy.pages.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectName: 'WORLD-CLOCK',
        files: [
          { path: 'index.html', contentBase64: Buffer.from('<h1>World Clock</h1>').toString('base64') },
          { path: 'src/app.js', contentBase64: Buffer.from('console.log(1);').toString('base64') },
          { path: '.env', contentBase64: Buffer.from('SECRET=1').toString('base64') },
          { path: '.git/config', contentBase64: Buffer.from('x').toString('base64') },
          { path: 'node_modules/pkg/index.js', contentBase64: Buffer.from('x').toString('base64') },
          { path: '.venv/bin/python', contentBase64: Buffer.from('x').toString('base64') },
          { path: 'dist/bundle.js', contentBase64: Buffer.from('x').toString('base64') },
        ],
      }),
    });
    assert.equal(stageRes.status, 200);
    assert.equal(stageRes.headers.get('access-control-allow-private-network'), 'true');
    const staged = await stageRes.json();
    assert.equal(staged.ok, true);
    assert.equal(staged.fileCount, 2);
    assert.ok(staged.folderPath.includes('lazydeploy-workspaces'));
    try {
      assert.equal(existsSync(path.join(staged.folderPath, 'index.html')), true);
      assert.equal(existsSync(path.join(staged.folderPath, 'src/app.js')), true);
      assert.equal(existsSync(path.join(staged.folderPath, '.env')), false);
      assert.equal(existsSync(path.join(staged.folderPath, '.git/config')), false);
      assert.equal(existsSync(path.join(staged.folderPath, 'node_modules/pkg/index.js')), false);
      assert.equal(existsSync(path.join(staged.folderPath, '.venv/bin/python')), false);
      assert.equal(existsSync(path.join(staged.folderPath, 'dist/bundle.js')), false);

      // Deploying with staged path works cleanly
      const stagedDeploy = await fetch(`${base}/api/deploy`, {
        method: 'POST',
        headers: { Origin: 'https://lazydeploy.pages.dev', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderPath: staged.folderPath,
          provider: 'railway',
          blueprint: { projectType: 'static', buildCommand: null, outputDirectory: '.' },
          envVars: {},
        }),
      });
      const stagedSse = await stagedDeploy.text();
      assert.ok(stagedSse.includes('event: paywall'));
    } finally {
      await rm(staged.folderPath, { recursive: true, force: true });
    }

    // Smart path resolver finds 3-level deep short folder name automatically on /api/resolve and /api/deploy
    const depthRoot = await mkdtemp(path.join(process.cwd(), 'tmp-m3-depth-'));
    const deepProjectName = `WORLD-CLOCK-${Date.now()}`;
    const deepProjectDir = path.join(depthRoot, 'sub', deepProjectName);
    try {
      await mkdir(deepProjectDir, { recursive: true });
      await writeFile(path.join(deepProjectDir, 'index.html'), '<h1>Clock</h1>');

      const resolveRes = await fetch(`${base}/api/resolve?name=${encodeURIComponent(deepProjectName)}`, {
        headers: { Origin: 'https://lazydeploy.pages.dev' },
      });
      assert.equal(resolveRes.status, 200);
      const resolvedJson = await resolveRes.json();
      assert.equal(resolvedJson.candidates.length, 1);
      assert.equal(resolvedJson.candidates[0].path, deepProjectDir);

      // Now pass ONLY the short folder name to /api/deploy (reproducing the original bug!)
      const shortDeploy = await fetch(`${base}/api/deploy`, {
        method: 'POST',
        headers: { Origin: 'https://lazydeploy.pages.dev', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderPath: deepProjectName,
          provider: 'railway',
          blueprint: { projectType: 'static', buildCommand: null, outputDirectory: '.' },
          envVars: {},
        }),
      });
      const shortSse = await shortDeploy.text();
      assert.equal(shortSse.includes('Could not resolve local folder path'), false);
      assert.ok(shortSse.includes('event: paywall'));
    } finally {
      await rm(depthRoot, { recursive: true, force: true });
    }
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
  }
});

function renderGitHubFetchMock(events, { render = null } = {}) {
  return async (url, init = {}) => {
    const requestUrl = new URL(String(url));
    const method = init.method ?? 'GET';
    const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null;
    events.push({ host: requestUrl.hostname, path: requestUrl.pathname, method, body });
    const json = (payload, status = 200) => new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

    if (requestUrl.hostname === 'api.github.com') {
      if (requestUrl.pathname === '/user') return json({ login: 'render-user' });
      if (requestUrl.pathname === '/repos/render-user/my-render-project') {
        return json({ name: 'my-render-project', default_branch: 'main' });
      }
      if (requestUrl.pathname.endsWith('/git/ref/heads/main')) {
        return json({ object: { sha: 'base-commit' } });
      }
      if (requestUrl.pathname.endsWith('/git/commits/base-commit')) {
        return json({ tree: { sha: 'base-tree' } });
      }
      if (requestUrl.pathname.endsWith('/git/trees/base-tree')) {
        return json({ tree: [], truncated: false });
      }
      if (requestUrl.pathname.endsWith('/git/blobs')) {
        return json({ sha: `blob-${events.length}` });
      }
      if (requestUrl.pathname.endsWith('/git/trees') && method === 'POST') {
        return json({ sha: 'new-tree' });
      }
      if (requestUrl.pathname.endsWith('/git/commits') && method === 'POST') {
        return json({ sha: 'new-commit' });
      }
      if (requestUrl.pathname.endsWith('/git/refs/heads/main') && method === 'PATCH') {
        return json({ object: { sha: body?.sha } });
      }
      return json({ message: `Unexpected GitHub path ${requestUrl.pathname}` }, 500);
    }

    if (requestUrl.hostname === 'api.render.com') {
      if (requestUrl.pathname === '/v1/owners') {
        return json([{ owner: { id: 'owner-123', name: 'Render User' } }]);
      }
      if (requestUrl.pathname === '/v1/services' && method === 'POST') {
        if (render?.rejectPayment) {
          return json({ message: 'Payment required' }, 402);
        }
        return json({
          service: { id: 'srv-123', name: body.name, slug: body.name },
          deployId: 'dep-123',
        }, 201);
      }
      return json({ message: `Unexpected Render path ${requestUrl.pathname}` }, 500);
    }

    return json({ message: `Unexpected host ${requestUrl.hostname}` }, 500);
  };
}

test('deployRender pushes source, writes render.yaml and creates a Render service through the API', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-render-api-'));
  try {
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'My Render Project', scripts: { build: 'vite build' } }),
    );
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'src', 'main.js'), 'console.log("render");');
    await writeFile(path.join(dir, '.env'), 'RENDER_SECRET=do-not-push');

    const events = [];
    const logs = [];
    const result = await deployRender(
      dir,
      {
        projectName: 'My Render Project',
        projectType: 'frontend',
        framework: 'vite',
        buildCommand: 'npm run build',
        outputDirectory: 'dist',
      },
      { VITE_PUBLIC: 'hello', PRIVATE_KEY: 'hidden-value' },
      (line) => logs.push(line),
      {
        fetchImpl: renderGitHubFetchMock(events),
        accessToken: 'github-token',
        renderApiKey: 'rnd-test-api-key',
      },
    );

    assert.equal(result.liveUrl, 'https://my-render-project.onrender.com');
    assert.equal(result.serviceId, 'srv-123');
    assert.equal(result.deployId, 'dep-123');

    const yaml = await readFile(path.join(dir, 'render.yaml'), 'utf8');
    assert.match(yaml, /services:/);
    assert.match(yaml, /name: "my-render-project"/);
    assert.match(yaml, /runtime: "static"/);
    assert.match(yaml, /staticPublishPath: "dist"/);
    assert.match(yaml, /key: "VITE_PUBLIC"/);
    assert.match(yaml, /key: "PRIVATE_KEY"/);
    assert.equal(yaml.includes('hidden-value'), false);

    const blobs = events
      .filter((event) => event.host === 'api.github.com' && event.path.endsWith('/git/blobs'))
      .map((event) => Buffer.from(event.body.content, 'base64').toString('utf8'));
    assert.ok(blobs.some((content) => content.includes('"render.yaml"') || content.includes('services:\n  - type: web')));
    assert.ok(blobs.some((content) => content.includes('console.log("render")')));
    assert.equal(blobs.some((content) => content.includes('do-not-push')), false);

    const createCall = events.find((event) => event.host === 'api.render.com' && event.path === '/v1/services');
    assert.equal(createCall.method, 'POST');
    assert.equal(createCall.body.type, 'static_site');
    assert.equal(createCall.body.ownerId, 'owner-123');
    assert.equal(createCall.body.repo, 'https://github.com/render-user/my-render-project');
    assert.equal(createCall.body.branch, 'main');
    assert.deepEqual(createCall.body.envVars, [
      { key: 'PRIVATE_KEY', value: 'hidden-value' },
      { key: 'VITE_PUBLIC', value: 'hello' },
    ]);
    assert.equal(logs.some((line) => line.includes('rnd-test-api-key') || line.includes('hidden-value')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deployRender falls back to a Render Blueprint URL when no API key is available', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-render-blueprint-'));
  const home = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-render-home-'));
  const previousKey = process.env.RENDER_API_KEY;
  delete process.env.RENDER_API_KEY;
  try {
    await writeFile(path.join(dir, 'index.html'), '<h1>Render blueprint</h1>');
    const events = [];
    const result = await deployRender(
      dir,
      { projectName: 'My Render Project', projectType: 'static', outputDirectory: '.' },
      {},
      () => {},
      {
        fetchImpl: renderGitHubFetchMock(events),
        accessToken: 'github-token',
        homeDir: home,
        env: {},
      },
    );

    assert.equal(result.manual, true);
    assert.match(
      result.blueprintUrl,
      /^https:\/\/dashboard\.render\.com\/blueprint\/new\?repo=https%3A%2F%2Fgithub\.com%2Frender-user%2Fmy-render-project$/,
    );
    assert.equal(events.some((event) => event.host === 'api.render.com'), false);
    assert.ok(existsSync(path.join(dir, 'render.yaml')));
  } finally {
    if (previousKey === undefined) delete process.env.RENDER_API_KEY;
    else process.env.RENDER_API_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('executeDeploy reports Render Blueprint completion without health-checking the dashboard URL', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-render-engine-'));
  const home = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-render-engine-home-'));
  const previousKey = process.env.RENDER_API_KEY;
  delete process.env.RENDER_API_KEY;
  try {
    await writeFile(path.join(dir, 'index.html'), '<h1>Engine blueprint</h1>');
    const events = [];
    const result = await executeDeploy(
      {
        folderPath: dir,
        provider: 'render',
        blueprint: { projectName: 'My Render Project', projectType: 'static', outputDirectory: '.' },
        envVars: {},
        billingConfirmed: true,
      },
      (event) => events.push(event),
      {
        fetchImpl: renderGitHubFetchMock([]),
        accessToken: 'github-token',
        homeDir: home,
        env: {},
        verifyOptions: { attempts: 1, intervalMs: 1, timeoutMs: 100 },
      },
    );

    assert.equal(result.ok, true);
    const success = events.find((event) => event.type === 'success');
    assert.ok(success);
    assert.equal(success.manual, true);
    assert.equal(success.verified, false);
    assert.match(success.liveUrl, /dashboard\.render\.com\/blueprint\/new/);
  } finally {
    if (previousKey === undefined) delete process.env.RENDER_API_KEY;
    else process.env.RENDER_API_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('checkAuthStatus accepts RENDER_API_KEY before falling back to the Render CLI', async () => {
  const { spawnImpl, calls } = createMockSpawn(() => {
    throw new Error('Render CLI unavailable');
  });
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://api.render.com/v1/owners?limit=1');
    assert.equal(init.headers.Authorization, 'Bearer rnd-auth-test');
    return new Response(JSON.stringify([{ owner: { id: 'own-1', name: 'Render User' } }]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const status = await checkAuthStatus('render', {
    env: { PATH: process.env.PATH ?? '', RENDER_API_KEY: 'rnd-auth-test' },
    spawnImpl,
    fetchImpl,
  });
  assert.equal(status.loggedIn, true);
  assert.equal(status.account, 'Render User');
  assert.equal(calls.length, 0);
});
