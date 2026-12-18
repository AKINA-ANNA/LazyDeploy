import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDeployer,
  DeployerError,
  checkDeploymentHealth,
  extractDeploymentUrl,
} from './index.js';

const projectPath = path.dirname(fileURLToPath(import.meta.url));

function fakeSpawn(calls, { code = 0, output = '', stderr = '', responses = [], missingExecutables = [] } = {}) {
  return (executable, args, options) => {
    calls.push({ executable, args, options });
    const response = responses[calls.length - 1] ?? { code, output, stderr };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      if (response.enoent || missingExecutables.includes(executable)) {
        child.stdout.end();
        child.stderr.end();
        child.emit('error', Object.assign(new Error(`${executable} not found`), { code: 'ENOENT' }));
        return;
      }
      const chunks = Array.isArray(response.output) ? response.output : [response.output ?? ''];
      for (const chunk of chunks) child.stdout.write(chunk);
      const errorChunks = Array.isArray(response.stderr) ? response.stderr : [response.stderr ?? ''];
      for (const chunk of errorChunks) child.stderr.write(chunk);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', response.code ?? code));
    });
    return child;
  };
}

function createHarness(options = {}) {
  const calls = [];
  const deployer = createDeployer({
    pairingCode: 'pair-me-once',
    resolveProjectName: async (name) => name === 'sample'
      ? [{ path: projectPath, displayName: 'Sample project' }]
      : [],
    spawnImpl: fakeSpawn(calls, options.spawn),
    fetchImpl: options.fetchImpl ?? (async () => ({ ok: true, status: 200, json: async () => ({}) })),
    ...options.deployerOptions,
  });
  const token = deployer.pair('pair-me-once');
  return { deployer, token, calls };
}

async function selectedProject(deployer, token) {
  const candidates = await deployer.resolveProject(token, 'sample');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].displayName, 'Sample project');
  assert.equal(JSON.stringify(candidates).includes(projectPath), false);
  return candidates[0].id;
}

async function waitForJob(deployer, token, id) {
  for (let count = 0; count < 30; count += 1) {
    const job = deployer.getJob(token, id);
    if (job.status === 'succeeded' || job.status === 'failed') return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('job did not finish in time');
}

test('pairing code is constant-time checked, one-time, and bearer tokens expire', () => {
  let now = 100;
  const deployer = createDeployer({
    pairingCode: 'single-code',
    resolveProjectName: async () => [],
    clock: () => now,
    tokenTtlMs: 1000,
  });
  assert.throws(() => deployer.pair('wrong'), { code: 'PAIRING_FAILED' });
  const token = deployer.pair('single-code');
  assert.equal(deployer.authorize(token), true);
  assert.throws(() => deployer.pair('single-code'), { code: 'PAIRING_UNAVAILABLE' });
  now += 1001;
  assert.equal(deployer.authorize(token), false);
  assert.throws(() => deployer.getProviders(token), { code: 'UNAUTHORIZED' });
});

test('Netlify provider auth verifies the user API instead of relying on site status', async () => {
  const { deployer, token, calls } = createHarness({
    spawn: { output: '{"email":"hello@netlify.test"}\n' },
  });
  const result = await deployer.checkProviderAuth(token, 'netlify');
  assert.equal(result.authenticated, true);
  assert.equal(result.message, 'Connected as hello@netlify.test');
  assert.deepEqual(calls.map((call) => call.args), [['api', 'getCurrentUser']]);
});

test('Netlify companion deployment creates and persists a unique site when no link exists', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-netlify-project-'));
  try {
    await writeFile(path.join(project, 'index.html'), '<h1>Static</h1>');
    const { deployer, token, calls } = createHarness({
      spawn: {
        responses: [
          { output: '{"id":"netlify-site-123"}\n' },
          { output: 'Website URL: https://world-clock.netlify.app\n' },
        ],
      },
      deployerOptions: {
        resolveProjectName: async (name) => name === 'WORLD-CLOCK' ? [{ path: project }] : [],
      },
    });
    const [candidate] = await deployer.resolveProject(token, 'WORLD-CLOCK');
    const started = await deployer.startDeployment(token, {
      provider: 'netlify',
      candidateId: candidate.id,
      projectName: 'WORLD-CLOCK',
      outputDir: '.',
      trustProject: true,
      allowPaid: true,
    });
    const job = await waitForJob(deployer, token, started.id);
    const state = JSON.parse(await readFile(path.join(project, '.netlify', 'state.json'), 'utf8'));

    assert.equal(job.status, 'succeeded');
    assert.equal(job.result.url, 'https://world-clock.netlify.app');
    assert.equal(state.siteId, 'netlify-site-123');
    assert.deepEqual(calls.map((call) => call.args[0]), ['api', 'deploy']);
    const createdSite = JSON.parse(calls[0].args[3]);
    assert.match(createdSite.name, /^world-clock-[a-f0-9]{5}$/);
    assert.ok(calls[1].args.includes('--no-build'));
    assert.ok(calls[1].args.includes('--site=netlify-site-123'));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test('project candidates are opaque and expire', async () => {
  let now = 100;
  const { deployer, token } = createHarness({
    deployerOptions: { clock: () => now, candidateTtlMs: 1000 },
  });
  const candidateId = await selectedProject(deployer, token);
  assert.ok(candidateId.length >= 20);
  now += 1001;
  await assert.rejects(deployer.getBuildPlan(token, candidateId), { code: 'CANDIDATE_EXPIRED' });
});

test('deployment requires explicit trust and paid confirmation before any process starts', async () => {
  const { deployer, token, calls } = createHarness();
  const candidateId = await selectedProject(deployer, token);
  await assert.rejects(deployer.startDeployment(token, {
    provider: 'cloudflare-pages',
    candidateId,
    allowPaid: true,
    outputDir: '.',
    projectName: 'sample',
  }), { code: 'CONSENT_REQUIRED' });
  await assert.rejects(deployer.startDeployment(token, {
    provider: 'cloudflare-pages',
    candidateId,
    trustProject: true,
    outputDir: '.',
    projectName: 'sample',
  }), { code: 'PAID_CONFIRMATION_REQUIRED' });
  assert.equal(calls.length, 0);
});

test('build execution also requires explicit project trust', async () => {
  const { deployer, token, calls } = createHarness();
  await assert.rejects(deployer.startBuild(token, {
    candidateId: 'not-resolved',
    trustProject: false,
  }), { code: 'CONSENT_REQUIRED' });
  assert.equal(calls.length, 0);
});

test('build plan runs allowlisted install and build commands in the selected folder', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-build-test-'));
  try {
    await writeFile(
      path.join(project, 'package.json'),
      JSON.stringify({ name: 'build-sample', scripts: { build: 'node build.js' } }),
    );
    const { deployer, token, calls } = createHarness({
      deployerOptions: {
        resolveProjectName: async (name) => name === 'build-sample' ? [{ path: project }] : [],
      },
    });
    const [candidate] = await deployer.resolveProject(token, 'build-sample');
    const plan = await deployer.getBuildPlan(token, candidate.id);
    assert.equal(plan.supported, true);
    assert.equal(plan.hasBuildScript, true);

    const started = await deployer.startBuild(token, {
      candidateId: candidate.id,
      trustProject: true,
      install: true,
    });
    const job = await waitForJob(deployer, token, started.id);
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(calls.map(({ executable, args }) => [executable, args]), [
      ['npm', ['install', '--no-audit', '--no-fund']],
      ['npm', ['run', 'build']],
    ]);
    assert.ok(calls.every(({ options }) => options.cwd === project && options.shell === false));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test('static HTML without package.json deploys its root without running npm', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-static-test-'));
  try {
    await writeFile(path.join(project, 'index.html'), '<h1>Static</h1>');
    const { deployer, token, calls } = createHarness({
      deployerOptions: {
        resolveProjectName: async (name) => name === 'static-sample' ? [{ path: project }] : [],
      },
    });
    const [candidate] = await deployer.resolveProject(token, 'static-sample');
    const plan = await deployer.getBuildPlan(token, candidate.id);
    assert.equal(plan.kind, 'static');
    assert.equal(plan.hasBuildScript, false);
    assert.equal(plan.outputDir, '.');
    await assert.rejects(
      deployer.startBuild(token, { candidateId: candidate.id, trustProject: true, install: true }),
      { code: 'BUILD_UNAVAILABLE' },
    );

    const started = await deployer.startDeployment(token, {
      provider: 'cloudflare-pages',
      candidateId: candidate.id,
      projectName: 'static-sample',
      outputDir: '.',
      trustProject: true,
      allowPaid: true,
    });
    const job = await waitForJob(deployer, token, started.id);
    assert.equal(job.status, 'succeeded');
    assert.equal(calls.some(({ executable }) => ['npm', 'pnpm', 'yarn', 'bun'].includes(executable)), false);
    assert.equal(calls.at(-1).args[2], project);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test('non-Node backends skip local package commands and are blocked from static hosts', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-python-test-'));
  try {
    await writeFile(path.join(project, 'requirements.txt'), 'flask==3.0.0\n');
    await writeFile(path.join(project, 'main.py'), 'print("app")\n');
    const { deployer, token, calls } = createHarness({
      deployerOptions: {
        resolveProjectName: async (name) => name === 'python-sample' ? [{ path: project }] : [],
      },
    });
    const [candidate] = await deployer.resolveProject(token, 'python-sample');
    const plan = await deployer.getBuildPlan(token, candidate.id);
    assert.equal(plan.kind, 'remote-backend');
    assert.equal(plan.runtime, 'Python');
    await assert.rejects(
      deployer.startBuild(token, { candidateId: candidate.id, trustProject: true, install: true }),
      { code: 'BUILD_UNAVAILABLE' },
    );
    await assert.rejects(
      deployer.startDeployment(token, {
        provider: 'cloudflare-pages',
        candidateId: candidate.id,
        projectName: 'python-sample',
        outputDir: '.',
        trustProject: true,
        allowPaid: true,
      }),
      { code: 'NON_NODE_BACKEND' },
    );
    assert.equal(calls.length, 0);

    const started = await deployer.startDeployment(token, {
      provider: 'railway',
      candidateId: candidate.id,
      trustProject: true,
      allowPaid: true,
    });
    const job = await waitForJob(deployer, token, started.id);
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(calls.map(({ executable }) => executable), ['railway', 'railway']);
    assert.equal(calls.some(({ executable }) => executable === 'npm'), false);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test('missing provider CLIs fall back to their official npx package and report missing Node', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-vercel-test-'));
  try {
    await writeFile(path.join(project, 'index.html'), '<h1>Static</h1>');
    const options = {
      deployerOptions: {
        resolveProjectName: async (name) => name === 'vercel-sample' ? [{ path: project }] : [],
      },
      spawn: {
        output: 'Production: https://world-clock.vercel.app\n',
        missingExecutables: ['vercel'],
      },
    };
    const { deployer, token, calls } = createHarness(options);
    const [candidate] = await deployer.resolveProject(token, 'vercel-sample');
    const started = await deployer.startDeployment(token, {
      provider: 'vercel',
      candidateId: candidate.id,
      projectName: 'WORLD-CLOCK',
      trustProject: true,
      allowPaid: true,
    });
    assert.equal((await waitForJob(deployer, token, started.id)).status, 'succeeded');
    assert.deepEqual(calls.map(({ executable }) => executable), ['vercel', 'npx', 'vercel', 'npx']);
    assert.deepEqual(calls[1].args, ['-y', 'vercel', 'link', '--yes', '--project', 'world-clock']);
    assert.ok(calls[3].args.includes('--project'));
    assert.ok(calls[3].args.includes('world-clock'));
    assert.equal(calls.some(({ args }) => args.includes('WORLD-CLOCK')), false);

    const noNpx = createHarness({
      ...options,
      spawn: { missingExecutables: ['vercel', 'npx'] },
    });
    const [secondCandidate] = await noNpx.deployer.resolveProject(noNpx.token, 'vercel-sample');
    const second = await noNpx.deployer.startDeployment(noNpx.token, {
      provider: 'vercel',
      candidateId: secondCandidate.id,
      trustProject: true,
      allowPaid: true,
    });
    const failed = await waitForJob(noNpx.deployer, noNpx.token, second.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error.code, 'NODE_RUNTIME_REQUIRED');
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test('static output must resolve inside the selected project', async () => {
  const { deployer, token, calls } = createHarness();
  const candidateId = await selectedProject(deployer, token);
  const started = await deployer.startDeployment(token, {
    provider: 'cloudflare-pages',
    candidateId,
    trustProject: true,
    allowPaid: true,
    outputDir: '../inspector',
    projectName: 'sample',
  });
  const job = await waitForJob(deployer, token, started.id);
  assert.equal(job.status, 'failed');
  assert.equal(job.error.code, 'INVALID_OUTPUT_DIR');
  assert.equal(calls.length, 0);
});

test('commands use allowlisted argument arrays, shell false, and redact supplied secrets', async () => {
  const { deployer, token, calls } = createHarness({
    spawn: { output: 'Deploy output includes shh-secret https://example.net/app' },
  });
  const candidateId = await selectedProject(deployer, token);
  const started = await deployer.startDeployment(token, {
    provider: 'cloudflare-pages',
    candidateId,
    trustProject: true,
    allowPaid: true,
    outputDir: '.',
    projectName: 'sample',
    env: { API_SECRET: 'shh-secret' },
  });
  const job = await waitForJob(deployer, token, started.id);
  assert.equal(job.status, 'succeeded');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].executable, 'wrangler');
  assert.deepEqual(calls[0].args.slice(0, 3), ['pages', 'project', 'create']);
  assert.equal(calls[1].executable, 'wrangler');
  assert.deepEqual(calls[1].args.slice(0, 2), ['pages', 'deploy']);
  assert.ok(Array.isArray(calls[1].args));
  assert.equal(calls[1].options.shell, false);
  assert.equal(calls[1].options.cwd, projectPath);
  assert.equal(job.result.url, 'https://example.net');
  assert.equal(JSON.stringify(deployer.getJobEvents(token, started.id)).includes('shh-secret'), false);
  assert.equal(JSON.stringify(job).includes('shh-secret'), false);
});

test('live command output is streamed with credentials redacted across chunk boundaries', async () => {
  const { deployer, token } = createHarness({
    spawn: { output: ['starting shh-', 'secret now\nhttps://example.net/site\n'] },
  });
  const candidateId = await selectedProject(deployer, token);
  const started = await deployer.startDeployment(token, {
    provider: 'cloudflare-pages',
    candidateId,
    trustProject: true,
    allowPaid: true,
    outputDir: '.',
    projectName: 'sample',
    env: { API_SECRET: 'shh-secret' },
  });
  const job = await waitForJob(deployer, token, started.id);
  const events = deployer.getJobEvents(token, started.id);
  assert.equal(job.status, 'succeeded');
  assert.ok(events.some((event) => event.message.includes('[REDACTED]')));
  assert.equal(JSON.stringify(events).includes('shh-secret'), false);
});

test('failed provider jobs stream stderr and include its final line in the error', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-cli-error-test-'));
  try {
    await writeFile(path.join(project, 'index.html'), '<h1>Static</h1>');
    const { deployer, token } = createHarness({
      spawn: {
        responses: [
          { output: 'Linked Vercel project\n' },
          {
            code: 1,
            output: 'Starting Vercel deployment\n',
            stderr: 'Error: Vercel rejected this project name\n',
          },
        ],
      },
      deployerOptions: {
        resolveProjectName: async (name) => name === 'vercel-error' ? [{ path: project }] : [],
      },
    });
    const [candidate] = await deployer.resolveProject(token, 'vercel-error');
    const started = await deployer.startDeployment(token, {
      provider: 'vercel',
      candidateId: candidate.id,
      trustProject: true,
      allowPaid: true,
    });
    const job = await waitForJob(deployer, token, started.id);
    const events = deployer.getJobEvents(token, started.id);

    assert.equal(job.status, 'failed');
    assert.match(job.error.message, /Error: Vercel rejected this project name/);
    assert.ok(events.some((event) => event.message.includes('Starting Vercel deployment')));
    assert.ok(events.some((event) => event.message.includes('Error: Vercel rejected this project name')));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test('public frontend environment values cannot be declared secret and produce warnings otherwise', async () => {
  const { deployer, token, calls } = createHarness();
  const candidateId = await selectedProject(deployer, token);
  await assert.rejects(deployer.startDeployment(token, {
    provider: 'railway',
    candidateId,
    trustProject: true,
    allowPaid: true,
    env: { VITE_PUBLIC_KEY: 'visible-value' },
    secretEnvKeys: ['VITE_PUBLIC_KEY'],
  }), { code: 'PUBLIC_ENV_NOT_SECRET' });

  const started = await deployer.startDeployment(token, {
    provider: 'railway',
    candidateId,
    trustProject: true,
    allowPaid: true,
    env: { VITE_PUBLIC_KEY: 'visible-value' },
  });
  const job = await waitForJob(deployer, token, started.id);
  assert.equal(job.status, 'succeeded');
  assert.ok(deployer.getJobEvents(token, started.id).some((event) => event.type === 'warning'));
  assert.equal(calls[0].executable, 'railway');
  assert.deepEqual(calls[0].args, ['up', '--detach']);
});

test('Render only triggers an existing service and never uploads local files', async () => {
  const requests = [];
  const { deployer, token } = createHarness({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return {
        ok: true,
        status: options.method === 'POST' ? 202 : 200,
        json: async () => options.method === 'POST'
          ? { id: 'dep-1' }
          : { service: { repo: 'https://github.com/example/project' } },
      };
    },
  });
  const started = await deployer.startDeployment(token, {
    provider: 'render',
    trustProject: true,
    allowPaid: true,
    serviceId: 'srv-existing123',
    apiToken: 'render-secret',
  });
  const job = await waitForJob(deployer, token, started.id);
  assert.equal(job.status, 'succeeded');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://api.render.com/v1/services/srv-existing123');
  assert.equal(requests[1].url, 'https://api.render.com/v1/services/srv-existing123/deploys');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer render-secret');
  assert.equal(JSON.parse(requests[1].options.body).source, undefined);
  assert.equal(JSON.stringify(job).includes('render-secret'), false);
  assert.match(deployer.getProviders(token).find((provider) => provider.id === 'render').deployment, /cannot receive a local source folder/);

  const missing = await deployer.startDeployment(token, {
    provider: 'render',
    trustProject: true,
    allowPaid: true,
  });
  const failed = await waitForJob(deployer, token, missing.id);
  assert.equal(failed.error.code, 'RENDER_SERVICE_REQUIRED');
});

test('provider metadata is limited to the supported providers and avoids billing claims', () => {
  const { deployer, token } = createHarness();
  const metadata = deployer.getProviders(token);
  assert.deepEqual(metadata.map((provider) => provider.id), [
    'cloudflare-pages', 'netlify', 'vercel', 'railway', 'render', 'fly', 'firebase-hosting', 'github-pages',
  ]);
  assert.ok(metadata.every((provider) => provider.billingUrl.startsWith('https://')));
  assert.ok(metadata.every((provider) => /not verified|cannot be reliably verified/.test(provider.tierSignal)));
});

test('health checks validate public HTTPS URLs and retry without following redirects', async () => {
  assert.equal(extractDeploymentUrl('URL: http://example.com'), null);
  assert.equal(extractDeploymentUrl('https://localhost/app'), null);
  assert.equal(extractDeploymentUrl('https://127.0.0.1/app'), null);
  await assert.rejects(
    checkDeploymentHealth('https://localhost/', { lookup: async () => [{ address: '127.0.0.1' }] }),
    { code: 'INVALID_HEALTH_URL' },
  );

  let attempts = 0;
  const result = await checkDeploymentHealth('https://example.com/', {
    attempts: 3,
    delayMs: 0,
    lookup: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async (_url, options) => {
      attempts += 1;
      assert.equal(options.method, 'HEAD');
      assert.equal(options.redirect, 'manual');
      return { status: attempts === 1 ? 503 : 200 };
    },
    wait: async () => {},
  });
  assert.equal(result.healthy, true);
  assert.equal(result.attempts, 2);
  assert.equal(attempts, 2);
  const redirected = await checkDeploymentHealth('https://example.com/', {
    attempts: 1,
    lookup: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async () => ({ status: 302 }),
  });
  assert.equal(redirected.healthy, false);
});

test('service errors expose structured codes', () => {
  assert.throws(
    () => createDeployer({ pairingCode: '', resolveProjectName: async () => [] }),
    (error) => error instanceof DeployerError && error.code === 'INVALID_CONFIGURATION',
  );
});
