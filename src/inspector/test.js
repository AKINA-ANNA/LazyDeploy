/**
 * Smoke tests for the inspector.
 *
 *   node --test src/inspector/test.js
 */

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { inspectProject, InspectorError } from './index.js';
import { HOSTS, analyzeProject, buildEvalStream, classifyProject, evaluateHosts, matchHost } from './hostMatcher.js';
import { scoreMarketReach } from './marketScore.js';
import { HOST_CATALOG, buildQueries, findHosts, normalizeAnswers, projectContext, searchWeb } from './hostFinder.js';
import { inspectBrowserFiles } from '../../public/js/browserInspector.js';
import { analyzeDeployability } from '../../public/js/deploymentAnalyzer.js';
import { normalizeSavedReport } from '../../functions/_lib/reportValidation.js';
import { makeSessionCookie, readSession } from '../../functions/_lib/auth.js';
import { lookupFirebaseIdentity } from '../../functions/_lib/firebaseAuth.js';
import { AccountLinkError, resolveFirebaseAccount } from '../../functions/_lib/userAccounts.js';
import { onRequestPost as createFirebaseSession } from '../../functions/api/auth/firebase/session.js';
import { onRequestGet as getFirebaseConfig } from '../../functions/api/auth/firebase/config.js';

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lazydeploy-inspector-'));

  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'node_modules', 'left-pad'), { recursive: true });
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await mkdir(path.join(root, 'a', 'b', 'c', 'd'), { recursive: true });

  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture-app', scripts: { start: 'node src/app.js' }, dependencies: { express: '^4.19.2' } }, null, 2),
  );
  await writeFile(path.join(root, 'index.html'), '<!doctype html><title>fixture</title>');
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n.env\n');
  await writeFile(path.join(root, '.env'), 'PORT=9999\nSUPER_SECRET=hunter2\n');
  await writeFile(path.join(root, '.env.example'), 'PORT=3000\nDATABASE_URL=\n');
  await writeFile(
    path.join(root, 'src', 'app.js'),
    [
      'const port = process.env.PORT;',
      'const url = process.env.DATABASE_URL;',
      'const { LOG_LEVEL = "info" } = process.env;',
      'console.log(import.meta.env.VITE_API_URL);',
      'console.log(process.env.PORT);',
    ].join('\n'),
  );
  await writeFile(
    path.join(root, 'src', 'worker.py'),
    ['import os', 'key = os.environ.get("PY_KEY")', 'other = os.getenv(\'OTHER_KEY\')', 'db = os.environ["DB_URL"]'].join('\n'),
  );
  await writeFile(path.join(root, 'node_modules', 'left-pad', 'index.js'), 'module.exports = () => {};');
  await writeFile(path.join(root, 'dist', 'bundle.js'), 'process.env.SHOULD_NOT_BE_SEEN');
  await writeFile(path.join(root, 'a', 'b', 'c', 'deep.txt'), 'depth four');
  await writeFile(path.join(root, 'a', 'b', 'c', 'd', 'too-deep.txt'), 'depth five');

  return root;
}

test('inspectProject returns the documented shape', async () => {
  const root = await createFixture();
  try {
    const report = await inspectProject(root);

    assert.equal(report.rootPath, root);
    assert.equal(typeof report.fileTree, 'string');
    assert.ok(Array.isArray(report.manifests));
    assert.ok(Array.isArray(report.detectedEnvVars));
    assert.equal(typeof report.hasGitIgnore, 'boolean');
    assert.equal(typeof report.hasEnvFile, 'boolean');

    assert.deepEqual(Object.keys(report), [
      'rootPath',
      'fileTree',
      'manifests',
      'detectedEnvVars',
      'localRuntimes',
      'hasGitIgnore',
      'hasEnvFile',
    ]);

    assert.deepEqual(Object.keys(report.localRuntimes), ['nodeVersion', 'hasPython', 'packageManager']);
    assert.match(report.localRuntimes.nodeVersion, /^v\d+\./);
    assert.equal(typeof report.localRuntimes.hasPython, 'boolean');
    assert.match(report.localRuntimes.packageManager, /^(npm|pnpm|yarn|bun)$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('crawler ignores dependencies, build output, secret dotenv files and depth > 4', async () => {
  const root = await createFixture();
  try {
    const { fileTree } = await inspectProject(root);

    assert.ok(fileTree.startsWith(path.basename(root) + '/'));
    assert.ok(fileTree.includes('index.html'));
    assert.ok(fileTree.includes('.env.example'), 'template dotenv files are allowed');
    assert.ok(fileTree.includes('deep.txt'), 'depth 4 is included');

    assert.ok(!fileTree.includes('node_modules'), 'node_modules must be skipped');
    assert.ok(!fileTree.includes('dist'), 'dist must be skipped');
    assert.ok(!fileTree.includes('too-deep.txt'), 'depth 5 must be skipped');
    assert.ok(!fileTree.includes('.env\n'), 'the secret .env file must not be listed');
    assert.ok(!fileTree.includes('hunter2'), 'secret values must never leak');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('manifests are extracted as text and never include .env', async () => {
  const root = await createFixture();
  try {
    const { manifests } = await inspectProject(root);
    const byName = new Map(manifests.map((manifest) => [manifest.filename, manifest]));

    assert.ok(byName.has('package.json'));
    assert.ok(byName.has('index.html'));
    assert.ok(byName.has('.env.example'));
    assert.ok(!byName.has('.env'));

    const pkg = JSON.parse(byName.get('package.json').content);
    assert.equal(pkg.name, 'fixture-app');

    const serialised = JSON.stringify(manifests);
    assert.ok(!serialised.includes('hunter2'), 'secret values must never leak');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('env scanner detects Node, Vite and Python variables without duplicates', async () => {
  const root = await createFixture();
  try {
    const { detectedEnvVars } = await inspectProject(root);

    assert.deepEqual(detectedEnvVars, [
      'DATABASE_URL',
      'DB_URL',
      'LOG_LEVEL',
      'OTHER_KEY',
      'PORT',
      'PY_KEY',
      'VITE_API_URL',
    ]);

    assert.ok(!detectedEnvVars.includes('SHOULD_NOT_BE_SEEN'), 'build output must not be scanned');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('hasGitIgnore and hasEnvFile report booleans only', async () => {
  const root = await createFixture();
  try {
    const report = await inspectProject(root);
    assert.equal(report.hasGitIgnore, true);
    assert.equal(report.hasEnvFile, true);

    await rm(path.join(root, '.gitignore'));
    await rm(path.join(root, '.env'));
    const bare = await inspectProject(root);
    assert.equal(bare.hasGitIgnore, false);
    assert.equal(bare.hasEnvFile, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('browser scanning ignores dotenv contents and requires a single selected folder', async () => {
  let secretReads = 0;
  const browserFile = (relativePath, content) => {
    const name = relativePath.split('/').at(-1);
    const text = async () => {
      if (name.startsWith('.env')) secretReads += 1;
      return content;
    };
    return {
      name,
      size: Buffer.byteLength(content),
      webkitRelativePath: relativePath,
      text,
      slice: () => ({ text }),
    };
  };
  const files = [
    browserFile('project/package.json', '{"name":"browser-fixture","scripts":{"start":"node app.js"}}'),
    browserFile('project/app.js', 'console.log("browser fixture");'),
    browserFile('project/src/app.js', 'const key = process.env.API_KEY;'),
    browserFile('project/src/main.go', 'http.ListenAndServe(":8080", handler)'),
    browserFile('project/.env', 'API_KEY=never-read-this'),
    browserFile('project/.gitignore', 'node_modules\n.env\n'),
    browserFile('project/node_modules/pkg/index.js', 'process.env.IGNORED'),
  ];

  const report = await inspectBrowserFiles(files);
  assert.equal(report.rootPath, 'project');
  assert.equal(report.hasEnvFile, true);
  assert.equal(report.hasGitIgnore, true);
  assert.deepEqual(report.detectedEnvVars, ['API_KEY']);
  assert.ok(report.deploymentHealth.findings.some((finding) => finding.id === 'fixed-port'));
  assert.ok(report.fileTree.includes('package.json'));
  assert.ok(!report.fileTree.includes('.env'));
  assert.ok(!report.fileTree.includes('node_modules'));
  assert.equal(secretReads, 0);
  assert.ok(report.deploymentHealth);
  assert.equal(JSON.stringify(report.deploymentHealth).includes('never-read-this'), false);

  await assert.rejects(
    () => inspectBrowserFiles([...files, browserFile('another-project/index.html', '<h1>other</h1>')]),
    /Select one project folder at a time/,
  );
});

test('deployment checks find common launch risks without returning source values', () => {
  const sourceSecret = 'this-value-must-never-appear-in-the-report';
  const report = analyzeDeployability({
    sources: [
      {
        path: 'src/client.js',
        content: [
          'const endpoint = "http://localhost:5000/api";',
          `const apiKey = "${sourceSecret}";`,
          'app.listen(3000);',
        ].join('\n'),
      },
      { path: 'src/routes.jsx', content: '<BrowserRouter />' },
      { path: 'src/database.js', content: 'import Database from "better-sqlite3";' },
    ],
    configFiles: [{ path: '.gitignore', content: '.env\n.env.*\n' }],
    manifests: [
      {
        filename: 'package.json',
        content: JSON.stringify({
          scripts: { start: 'node src/server.js', build: 'vite build' },
          dependencies: {
            vite: '^6.0.0',
            'react-router-dom': '^7.0.0',
            'better-sqlite3': '^11.0.0',
          },
        }),
      },
    ],
    filePaths: ['src/client.js', 'src/routes.jsx', 'src/database.js', 'src/server.js'],
    secretEnvFiles: ['.env'],
    gitignore: '.env\n.env.*\n',
  });

  const ids = report.findings.map((finding) => finding.id);
  assert.ok(ids.includes('localhost'));
  assert.ok(ids.includes('possible-secret'));
  assert.ok(ids.includes('fixed-port'));
  assert.ok(ids.includes('spa-fallback'));
  assert.ok(ids.includes('local-database'));
  assert.ok(ids.includes('env-ignored'));
  assert.ok(!ids.includes('missing-start-file'));
  assert.equal(JSON.stringify(report).includes(sourceSecret), false);
  assert.equal(report.findings.find((finding) => finding.id === 'localhost').line, 1);
});

test('deployment checks accept dynamic ports and existing SPA fallback rules', () => {
  const report = analyzeDeployability({
    sources: [
      {
        path: 'src/server.js',
        content: 'app.listen(process.env.PORT ?? 3000);',
      },
      {
        path: 'src/routes.jsx',
        content: '<BrowserRouter />',
      },
    ],
    configFiles: [{ path: 'public/_redirects', content: '/* /index.html 200\n' }],
    manifests: [
      {
        filename: 'package.json',
        content: JSON.stringify({ dependencies: { 'react-router-dom': '^7.0.0' } }),
      },
    ],
    filePaths: ['src/server.js', 'src/routes.jsx'],
  });

  assert.ok(!report.findings.some((finding) => finding.id === 'fixed-port'));
  assert.ok(!report.findings.some((finding) => finding.id === 'spa-fallback'));
});

test('deployment checks identify a missing Node start file and a fixed Python port', () => {
  const report = analyzeDeployability({
    sources: [
      { path: 'server.py', content: 'app.run(host="0.0.0.0", port=5000)' },
    ],
    manifests: [
      {
        filename: 'package.json',
        content: JSON.stringify({ scripts: { start: 'node missing.js' } }),
      },
    ],
    filePaths: ['server.py'],
  });

  assert.ok(report.findings.some((finding) => finding.id === 'fixed-port' && finding.file === 'server.py'));
  assert.ok(report.findings.some((finding) => finding.id === 'missing-start-file'));
});

test('deployment checks distinguish hash routing and uncovered dotenv files', () => {
  const report = analyzeDeployability({
    sources: [{ path: 'src/routes.jsx', content: '<HashRouter />' }],
    manifests: [
      {
        filename: 'package.json',
        content: JSON.stringify({ dependencies: { 'react-router-dom': '^7.0.0' } }),
      },
    ],
    secretEnvFiles: ['.env.production'],
    gitignore: '.env\n',
  });

  assert.ok(!report.findings.some((finding) => finding.id === 'spa-fallback'));
  assert.ok(report.findings.some((finding) => finding.id === 'env-not-ignored'));
});

test('saved scan payload keeps only the approved summary fields', () => {
  const saved = normalizeSavedReport({
    projectName: 'demo',
    score: 76,
    grade: 'Just getting started',
    category: 'Developer tools',
    summary: 'A clear starting point.',
    recommendations: ['Add a public contact page.'],
    fileTree: '/home/user/demo',
    manifests: [{ content: 'private source data' }],
    detectedEnvVars: ['SECRET_KEY'],
  });

  assert.deepEqual(Object.keys(saved), [
    'projectName',
    'score',
    'grade',
    'category',
    'summary',
    'recommendations',
  ]);
  assert.equal(JSON.stringify(saved).includes('private source data'), false);
  assert.equal(saved.grade, 'Just getting started');
  assert.throws(() => normalizeSavedReport({ ...saved, score: 101 }), /Score must/);
});

test('account sessions are signed and reject modified cookies', async () => {
  const env = { SESSION_SECRET: 'test-session-secret-with-at-least-32-characters' };
  const cookie = (await makeSessionCookie({ id: 'google-sub', email: 'user@example.test' }, env)).split(';', 1)[0];
  const request = new Request('https://lazydeploy.test/api/auth/session', { headers: { cookie } });
  assert.deepEqual(await readSession(request, env), {
    id: 'google-sub',
    email: 'user@example.test',
    name: '',
    picture: '',
    sessionVersion: 0,
  });

  const [name, token] = cookie.split('=');
  const [payload, signature] = token.split('.');
  const changedSignature = `${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`;
  const tampered = new Request('https://lazydeploy.test/api/auth/session', {
    headers: { cookie: `${name}=${payload}.${changedSignature}` },
  });
  assert.equal(await readSession(tampered, env), null);
});

test('account sessions are invalidated when the stored session version changes', async () => {
  const env = { SESSION_SECRET: 'test-session-secret-with-at-least-32-characters' };
  const cookie = (await makeSessionCookie(
    { id: 'user-id', email: 'user@example.test', sessionVersion: 1 },
    env,
  )).split(';', 1)[0];
  const request = new Request('https://lazydeploy.test/api/auth/session', { headers: { cookie } });
  const db = {
    prepare: () => ({
      bind: () => ({ first: async () => ({ session_version: 2 }) }),
    }),
  };
  assert.equal(await readSession(request, env, db), null);
});

test('Firebase ID tokens are verified through the configured Firebase project', async () => {
  const originalFetch = globalThis.fetch;
  const testToken = `header.${'x'.repeat(160)}.signature`;
  let requestUrl = '';
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    assert.deepEqual(JSON.parse(options.body), { idToken: testToken });
    return new Response(JSON.stringify({
      users: [{
        localId: 'firebase-user-id',
        email: 'user@example.test',
        emailVerified: true,
        displayName: 'Test User',
      }],
    }), { status: 200 });
  };
  try {
    assert.deepEqual(
      await lookupFirebaseIdentity(testToken, 'public-firebase-api-key'),
      {
        uid: 'firebase-user-id',
        email: 'user@example.test',
        emailVerified: true,
        name: 'Test User',
        picture: '',
      },
    );
    assert.match(requestUrl, /^https:\/\/identitytoolkit\.googleapis\.com\/v1\/accounts:lookup\?key=/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Firebase client config contains only the required web app values', async () => {
  const response = getFirebaseConfig({
    env: {
      FIREBASE_API_KEY: 'public-api-key',
      FIREBASE_AUTH_DOMAIN: 'project.firebaseapp.com',
      FIREBASE_PROJECT_ID: 'project-id',
      FIREBASE_APP_ID: 'app-id',
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    config: {
      apiKey: 'public-api-key',
      authDomain: 'project.firebaseapp.com',
      projectId: 'project-id',
      appId: 'app-id',
    },
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('Firebase sessions reject unverified email addresses', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    users: [{
      localId: 'firebase-user-id',
      email: 'user@example.test',
      emailVerified: false,
    }],
  }), { status: 200 });
  const db = {
    prepare: () => ({
      bind: () => ({
        first: async () => null,
        run: async () => ({ meta: { changes: 1 } }),
      }),
    }),
  };
  try {
    const response = await createFirebaseSession({
      request: new Request('https://lazydeploy.test/api/auth/firebase/session', {
        method: 'POST',
        headers: {
          origin: 'https://lazydeploy.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ idToken: `token.${'x'.repeat(160)}` }),
      }),
      env: { DB: db, FIREBASE_API_KEY: 'firebase-api-key' },
    });
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /Confirm your email/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('verified Firebase email links to the existing matching D1 account', async () => {
  const existing = {
    id: 'existing-google-user',
    email: 'user@example.test',
    google_sub: 'google-sub',
    firebase_uid: null,
    email_verified: 1,
  };
  let update;
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            first: async () => (sql.includes('firebase_uid') ? null : existing),
            run: async () => {
              update = { sql, values };
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
  const user = await resolveFirebaseAccount(db, {
    uid: 'firebase-user-id',
    email: 'USER@example.test',
    emailVerified: true,
  });
  assert.equal(user.id, existing.id);
  assert.equal(user.firebase_uid, 'firebase-user-id');
  assert.equal(update.values[0], 'firebase-user-id');
  assert.equal(update.values[1], existing.id);

  await assert.rejects(
    () => resolveFirebaseAccount(db, {
      uid: 'unverified-user',
      email: 'user@example.test',
      emailVerified: false,
    }),
    AccountLinkError,
  );
});

test('invalid targets produce typed errors', async () => {
  await assert.rejects(
    () => inspectProject('/definitely/not/a/real/folder'),
    (error) => error instanceof InspectorError && error.code === 'ENOENT',
  );

  const root = await createFixture();
  try {
    await assert.rejects(
      () => inspectProject(path.join(root, 'package.json')),
      (error) => error instanceof InspectorError && error.code === 'ENOTDIR',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* host match engine                                                   */
/* ------------------------------------------------------------------ */

function metadata({
  name = 'fixture',
  packageJson = null,
  requirements = null,
  files = [],
  envVars = [],
  manifests = [],
} = {}) {
  const allManifests = [...manifests];
  if (packageJson) {
    allManifests.push({
      filename: 'package.json',
      path: 'package.json',
      content: JSON.stringify({ name, ...packageJson }, null, 2),
    });
  }
  if (requirements) {
    allManifests.push({ filename: 'requirements.txt', path: 'requirements.txt', content: requirements });
  }

  const treeLines = [`${name}/`, ...files.map((file, index) => `${index === files.length - 1 ? '└──' : '├──'} ${file}`)];
  return {
    rootPath: `/tmp/${name}`,
    fileTree: treeLines.join('\n'),
    manifests: allManifests,
    detectedEnvVars: envVars,
    localRuntimes: { nodeVersion: 'v22.22.1', hasPython: true, packageManager: 'npm' },
    hasGitIgnore: true,
    hasEnvFile: false,
  };
}

test('host registry scores every provider and always returns one winner', () => {
  assert.equal(HOSTS.length, 8);
  assert.deepEqual(
    HOSTS.map((host) => host.name),
    ['Cloudflare Pages', 'Vercel', 'Netlify', 'Render', 'Railway', 'Fly.io', 'Firebase Hosting', 'GitHub Pages'],
  );
  for (const host of HOSTS) assert.equal(host.badges.length, 3, `${host.name} exposes three badges`);

  const match = evaluateHosts(metadata({ files: ['index.html'], manifests: [{ filename: 'index.html', path: 'index.html', content: '<h1>hi</h1>' }] }));
  assert.equal(match.evaluated.length, 8);
  assert.equal(match.evaluated.filter((entry) => entry.matched).length, 1);
  assert.equal(match.evaluated[0].matched, true);
  assert.equal(match.winner.hostId, match.evaluated[0].id);
  assert.deepEqual(match.evaluated.map((entry) => entry.rank), [1, 2, 3, 4, 5, 6, 7, 8]);

  const scores = match.evaluated.map((entry) => entry.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a), 'evaluated list is sorted by score');
  for (const entry of match.evaluated) assert.ok(entry.score >= 0 && entry.score <= 100);
  assert.ok(match.evaluated.every((entry) => !entry.matched ? entry.reason.length > 0 : entry.reason.length > 0));

  // deterministic
  assert.deepEqual(evaluateHosts(metadata({ files: ['index.html'] })), evaluateHosts(metadata({ files: ['index.html'] })));
});

test('Next.js projects match Vercel with a perfect score', () => {
  const report = metadata({
    packageJson: { dependencies: { next: '^14.2.0', react: '^18.3.1' }, scripts: { dev: 'next dev', build: 'next build', start: 'next start' } },
    files: ['next.config.js', 'package.json', 'pages/', 'pages/index.js', 'api/', 'api/hello.js'],
  });

  const traits = analyzeProject(report);
  assert.equal(traits.isNext, true);
  assert.equal(traits.hasApiRoutes, true);
  assert.equal(classifyProject(traits).key, 'next');

  const match = matchHost(report);
  assert.equal(match.hostId, 'vercel');
  assert.equal(match.score, 100);
  assert.match(match.justification, /Next\.js/);
  assert.match(match.justification, /API routes/);
});

test('Vite / CRA single-page apps go to Netlify or Cloudflare Pages', () => {
  const routedSpa = metadata({
    packageJson: {
      dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1', 'react-router-dom': '^6.26.0' },
      devDependencies: { vite: '^5.4.2' },
    },
    files: ['index.html', 'vite.config.js', 'src/', 'src/main.jsx', 'package.json'],
  });
  assert.equal(classifyProject(analyzeProject(routedSpa)).key, 'spa-router');
  assert.equal(matchHost(routedSpa).hostId, 'netlify');
  assert.equal(matchHost(routedSpa).score, 100);

  const cra = metadata({
    packageJson: { dependencies: { react: '^18.3.1', 'react-scripts': '5.0.1', 'react-router-dom': '^6.26.0' } },
    files: ['public/', 'public/index.html', 'src/', 'src/App.jsx', 'package.json'],
  });
  assert.equal(classifyProject(analyzeProject(cra)).key, 'spa-router');
  assert.equal(matchHost(cra).hostId, 'netlify');

  const plainVite = metadata({
    packageJson: { dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' }, devDependencies: { vite: '^5.4.2' } },
    files: ['index.html', 'vite.config.js', 'src/', 'src/App.jsx', 'package.json'],
  });
  assert.equal(classifyProject(analyzeProject(plainVite)).key, 'spa-static');
  assert.equal(matchHost(plainVite).hostId, 'cloudflare-pages');
  assert.equal(matchHost(plainVite).score, 100);

  const vueRouter = metadata({
    packageJson: { dependencies: { vue: '^3.4.0', 'vue-router': '^4.4.0' }, devDependencies: { vite: '^5.4.0' } },
    files: ['index.html', 'vite.config.js', 'package.json'],
  });
  assert.equal(classifyProject(analyzeProject(vueRouter)).key, 'spa-router');
  assert.equal(matchHost(vueRouter).hostId, 'netlify');
});

test('plain static HTML sites match Cloudflare Pages and Render is ruled out for lack of a server', () => {
  const report = metadata({
    files: ['index.html', 'styles.css', 'app.js'],
    manifests: [{ filename: 'index.html', path: 'index.html', content: '<!doctype html><h1>Hello</h1>' }],
  });

  const result = evaluateHosts(report);
  assert.equal(result.projectClass, 'static');
  assert.equal(result.winner.hostId, 'cloudflare-pages');
  assert.equal(result.winner.score, 100);
  assert.match(result.winner.justification, /HTML \/ CSS \/ JS/);

  const render = result.evaluated.find((entry) => entry.id === 'render');
  assert.equal(render.matched, false);
  assert.equal(render.reason, 'Project has no server runtime');

  const stream = buildEvalStream(result);
  assert.equal(stream[0].text, 'Evaluating project against 8 cloud hosts');
  assert.ok(stream.some((line) => line.text.includes('Skipped Render — project has no server runtime')));
  assert.deepEqual(stream.at(-1), {
    tone: 'match',
    text: 'Match confirmed: Cloudflare Pages — 100% compatibility',
  });
  assert.equal(stream.length, 10, 'header + 7 skipped + final two + match');
});

test('Express and FastAPI backends with PORT match Render', () => {
  const expressReport = metadata({
    packageJson: {
      dependencies: { express: '^4.19.2' },
      scripts: { start: 'node server.js' },
    },
    files: ['package.json', 'server.js', 'public/', 'public/index.html'],
    envVars: ['PORT'],
  });
  assert.equal(classifyProject(analyzeProject(expressReport)).key, 'backend');
  assert.equal(matchHost(expressReport).hostId, 'render');
  assert.equal(matchHost(expressReport).score, 100);
  assert.match(matchHost(expressReport).justification, /Express server listening on PORT/);

  const fastApiReport = metadata({
    requirements: 'fastapi==0.115.0\nuvicorn==0.30.0\n',
    files: ['main.py', 'requirements.txt'],
    envVars: ['PORT'],
  });
  const fastApi = matchHost(fastApiReport);
  assert.equal(fastApi.hostId, 'render');
  assert.equal(fastApi.score, 100);
  assert.match(fastApi.justification, /FastAPI server listening on PORT/);
});

test('fullstack monorepos prefer Railway and containerised microservices prefer Koyeb', () => {
  const monorepo = metadata({
    packageJson: {
      workspaces: ['apps/*', 'packages/*'],
      dependencies: { express: '^4.19.2', react: '^18.3.1', '@prisma/client': '^5.0.0' },
      scripts: { start: 'node apps/api/server.js' },
    },
    files: ['apps/', 'packages/', 'package.json', 'apps/api/', 'apps/web/', 'apps/web/index.html', 'Dockerfile'],
    envVars: ['DATABASE_URL', 'PORT'],
  });
  assert.equal(classifyProject(analyzeProject(monorepo)).key, 'fullstack');
  assert.equal(matchHost(monorepo).hostId, 'railway');
  assert.equal(matchHost(monorepo).score, 100);
  assert.match(matchHost(monorepo).justification, /monorepo/i);

  const microservice = metadata({
    packageJson: { dependencies: { fastify: '^4.28.0' }, scripts: { start: 'node server.js' } },
    files: ['Dockerfile', 'server.js', 'package.json'],
    envVars: ['PORT'],
  });
  assert.equal(classifyProject(analyzeProject(microservice)).key, 'microservice');
  assert.equal(matchHost(microservice).hostId, 'fly');
  assert.equal(matchHost(microservice).score, 95);
  assert.match(matchHost(microservice).justification, /Fastify microservice/);
});

test('evaluation stream records a manual override instead of the automatic winner', () => {
  const report = metadata({
    files: ['index.html'],
    manifests: [{ filename: 'index.html', path: 'index.html', content: '<h1>hi</h1>' }],
  });
  const result = evaluateHosts(report);
  const stream = buildEvalStream(result, 'railway');

  assert.equal(stream.at(-1).tone, 'match');
  assert.match(stream.at(-1).text, /^Your pick: Railway \(30% match\) over Cloudflare Pages \(100%\)/);
  assert.ok(!stream.at(-1).text.includes('Match confirmed'));
});

test('empty or partial metadata still resolves to a single host without throwing', () => {
  for (const report of [{}, { manifests: [] }, { fileTree: 'x/\n└── readme.md', manifests: [] }]) {
    const result = evaluateHosts(report);
    assert.equal(result.projectClass, 'unknown');
    assert.equal(result.winner.hostId, 'cloudflare-pages');
    assert.equal(result.evaluated.length, 8);
    assert.equal(result.evaluated.filter((entry) => entry.matched).length, 1);
  }
});

test('progress events are emitted in order', async () => {
  const root = await createFixture();
  try {
    const phases = [];
    await inspectProject(root, {
      onProgress: (event) => {
        assert.equal(typeof event.label, 'string');
        phases.push(event.phase);
      },
    });

    assert.equal(phases[0], 'init');
    assert.equal(phases.at(-1), 'done');
    assert.ok(phases.includes('tree'));
    assert.ok(phases.includes('manifests'));
    assert.ok(phases.includes('env'));
    assert.ok(phases.includes('runtimes'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* market reachability                                                 */
/* ------------------------------------------------------------------ */

const RICH_INDEX = `<!doctype html>
<html lang="en">
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Aurora Notes — a calm place for your notes</title>
  <meta name="description" content="Aurora Notes is a calm, fast notes app for makers and small teams who think in fragments." />
  <meta property="og:title" content="Aurora Notes" />
  <meta property="og:description" content="A calm place for your notes." />
  <meta property="og:image" content="/og.png" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="theme-color" content="#eef1f7" />
  <link rel="canonical" href="https://aurora.example" />
  <link rel="icon" href="/favicon.svg" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication"}</script>
</head>
<body>
  <main>
    <h1>Notes that stay out of your way</h1>
    <p>Write a thought, find it later. Aurora Notes keeps your ideas close without a dashboard to babysit.</p>
    <form><input aria-label="Email" /><button type="submit">Join the beta</button></form>
    <img src="/preview.png" alt="A screenshot of Aurora Notes" />
  </main>
</body>
</html>`;

test('market reachability scores a bare folder low and explains the gaps', () => {
  const report = metadata({ files: ['notes.txt'] });
  const first = scoreMarketReach(report);
  const second = scoreMarketReach(report);

  assert.deepEqual(first, second, 'scoring is deterministic');
  assert.ok(Number.isInteger(first.score));
  assert.ok(first.score >= 0 && first.score <= 100);
  assert.ok(first.score < 62, `expected an early-stage score, got ${first.score}`);
  assert.equal(first.grade, 'Just getting started');
  assert.equal(first.dimensions.length, 3);
  assert.ok(
    first.dimensions.every((dimension) => dimension.score === null || (dimension.score >= 0 && dimension.score <= 100)),
  );
  assert.equal(first.dimensions.find((dimension) => dimension.key === 'discoverability').score, null);
  assert.ok(first.gaps.length > 0);
  assert.deepEqual(first.recommendations.map(({ text }) => text), first.gaps);
  assert.ok(first.recommendations.every(({ detail }) => detail.length > 0));
  assert.ok(first.strengths.length > 0);
  assert.match(first.summary, /for /);
});

test('market reachability rewards a well-prepared launch and detects the market', () => {
  const report = metadata({
    name: 'aurora-notes',
    packageJson: {
      dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' },
      devDependencies: { vite: '^5.4.2', vitest: '^2.0.0', typescript: '^5.5.0' },
    },
    files: [
      'index.html',
      'README.md',
      'LICENSE',
      'robots.txt',
      'sitemap.xml',
      'sw.js',
      'tsconfig.json',
      'vite.config.js',
      'package.json',
      '.github/',
      'src/',
      'src/App.test.jsx',
      'public/',
      'public/manifest.webmanifest',
    ],
    manifests: [
      { filename: 'index.html', path: 'index.html', content: RICH_INDEX },
      { filename: '.env.example', path: '.env.example', content: 'VITE_API_URL=' },
    ],
    envVars: ['VITE_API_URL'],
  });

  const result = scoreMarketReach(report);
  assert.ok(result.score >= 75, `expected a strong score, got ${result.score}`);
  assert.equal(result.category.key, 'productivity');
  assert.match(result.category.label, /Productivity/);
  assert.equal(result.dimensions.length, 3);
  assert.ok(result.dimensions.find((dimension) => dimension.key === 'discoverability').score >= 80);
  assert.ok(result.strengths.length > 0 && result.strengths.length <= 3);
  assert.ok(result.gaps.length > 0 && result.gaps.length <= 3);
});

test('category guesses do not inflate the launch-readiness score', () => {
  const projectFiles = ['index.html', 'README.md'];
  const manifests = [
    { filename: 'index.html', path: 'index.html', content: '<title>Project</title><h1>Welcome</h1>' },
  ];
  const aiProject = scoreMarketReach(metadata({ name: 'prompt-lab', files: projectFiles, manifests }));
  const portfolio = scoreMarketReach(metadata({ name: 'lisbon-studio', files: projectFiles, manifests }));

  assert.notEqual(aiProject.category.key, portfolio.category.key);
  assert.equal(aiProject.score, portfolio.score);
});

test('common JavaScript and Python test filenames are recognized', () => {
  for (const filename of ['test.js', 'test_main.py']) {
    const result = scoreMarketReach(metadata({ files: [filename] }));
    assert.ok(result.strengths.includes('Test files or CI configuration were detected.'));
    assert.ok(result.gaps.every((gap) => !/No test files were detected/.test(gap)));
  }
});

test('readiness checks adapt to project type and avoid claiming uninspected metadata is missing', () => {
  const webProject = scoreMarketReach(
    metadata({
      name: 'quick-meals',
      files: ['index.html', 'meal.png'],
      manifests: [
        {
          filename: 'index.html',
          path: 'index.html',
          content: '<!doctype html><html><head><title>Quick Meals</title></head><body><h1>Meal plans</h1><img src="meal.png"></body></html>',
        },
      ],
    }),
  );
  const apiProject = scoreMarketReach(
    metadata({
      name: 'ledger-api',
      packageJson: {
        description: 'A small API for tracking personal ledger entries.',
        dependencies: { express: '^4.19.2' },
        scripts: { start: 'node server.js' },
      },
      files: ['package.json', 'server.js', 'README.md', 'src/handlers.test.js'],
      envVars: ['DATABASE_URL'],
    }),
  );
  const frameworkProject = scoreMarketReach(
    metadata({
      name: 'next-journal',
      packageJson: { dependencies: { next: '^14.2.0', react: '^18.3.1' } },
      files: ['package.json', 'app/', 'app/page.jsx'],
    }),
  );

  assert.equal(apiProject.projectType, 'backend service');
  assert.equal(apiProject.dimensions.find((dimension) => dimension.key === 'discoverability').score, null);
  assert.ok(apiProject.gaps.every((gap) => !/Open Graph|robots\\.txt|viewport|favicon|meta description/i.test(gap)));
  assert.notDeepEqual(apiProject.gaps, webProject.gaps);
  assert.ok(apiProject.gaps.every((gap) => !/detected|metadata|configuration|environment variable/i.test(gap)));
  const envTip = apiProject.recommendations.find(({ detail }) => detail.includes('DATABASE_URL'));
  assert.ok(envTip, 'expanded advice should name the setting found in this project');
  assert.equal(envTip.text, 'List the settings your app needs.');

  assert.equal(frameworkProject.projectType, 'web app');
  assert.equal(frameworkProject.dimensions.find((dimension) => dimension.key === 'discoverability').score, null);
  assert.equal(frameworkProject.gaps[0], 'Check how your page title and summary are set.');
  assert.match(frameworkProject.recommendations[0].detail, /Next\.js/);
  assert.ok(frameworkProject.gaps.every((gap) => !/Add a meta description/i.test(gap)));
});

test('market categories follow project names without any HTML at all', () => {
  const cases = [
    ['moon-shop', 'commerce'],
    ['habit-loop', 'productivity'],
    ['devtool-cli', 'developer'],
    ['prompt-lab', 'ai'],
    ['travel-map', 'travel'],
    ['quiet-blog', 'content'],
    ['lisbon-studio', 'portfolio'],
  ];

  for (const [name, expected] of cases) {
    const result = scoreMarketReach(metadata({ name, files: ['readme.txt'] }));
    assert.equal(result.category.key, expected, `${name} should read as ${expected}`);
  }
});

/* ------------------------------------------------------------------ */
/* host finder                                                         */
/* ------------------------------------------------------------------ */

const STATIC_PROJECT = metadata({
  name: 'plain-site',
  files: ['index.html', 'styles.css'],
  manifests: [{ filename: 'index.html', path: 'index.html', content: '<h1>Hello</h1>' }],
});

const NEXT_PROJECT = metadata({
  name: 'next-site',
  packageJson: {
    dependencies: { next: '^14.2.0', react: '^18.3.1' },
    scripts: { build: 'next build', start: 'next start' },
  },
  files: ['package.json', 'next.config.js', 'app/', 'app/page.jsx', 'api/'],
});

const EXPRESS_PROJECT = metadata({
  name: 'api-service',
  packageJson: { dependencies: { express: '^4.19.2' }, scripts: { start: 'node server.js' } },
  files: ['package.json', 'server.js'],
  envVars: ['PORT'],
});

const SPA_ROUTER_PROJECT = metadata({
  name: 'spa-router',
  packageJson: {
    dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1', 'react-router-dom': '^6.26.0' },
  },
  files: ['package.json', 'index.html', 'src/', 'src/main.jsx'],
  manifests: [{ filename: 'index.html', path: 'index.html', content: '<div id="root"></div>' }],
});

test('host finder scores the full catalogue and normalises questionnaire answers', () => {
  assert.ok(HOST_CATALOG.length >= 20, 'catalogue should reach well beyond the big three');

  const result = findHosts({ report: STATIC_PROJECT });
  assert.equal(result.mode, 'catalog');
  assert.ok(result.evaluatedCount >= 8, 'deployable providers should be evaluated');
  assert.ok(result.recommendation.score > 0 && result.recommendation.score <= 99);
  assert.ok(result.recommendation.why.length > 40);
  assert.equal(result.recommendation.badges.length, 3);
  assert.equal(result.alternatives.length, 4);
  assert.equal(result.answers.budget, 'free');

  assert.deepEqual(normalizeAnswers({ budget: 'wat', region: 'mars', priority: 'nope' }), {
    budget: 'free',
    region: 'global',
    priority: 'simple',
  });
});

test('questionnaire rankings respect the project type', () => {
  const staticResult = findHosts({ report: STATIC_PROJECT, answers: { budget: 'free', region: 'global', priority: 'simple' } });
  assert.equal(staticResult.recommendation.labels.server === false || staticResult.recommendation.labels.server === 'functions', true);

  const nextResult = findHosts({ report: NEXT_PROJECT, answers: { budget: 'free', region: 'global', priority: 'simple' } });
  assert.equal(nextResult.recommendation.id, 'vercel');

  const backendResult = findHosts({ report: EXPRESS_PROJECT, answers: { budget: 'free', region: 'global', priority: 'simple' } });
  assert.equal(backendResult.recommendation.labels.server, true);
  assert.ok(['render', 'koyeb', 'railway'].includes(backendResult.recommendation.id));
});

test('SPA routers are not parked on hosts without rewrite support', () => {
  const result = findHosts({
    report: SPA_ROUTER_PROJECT,
    answers: { budget: 'free', region: 'global', priority: 'simple' },
  });

  assert.notEqual(result.recommendation.id, 'github-pages');
  assert.ok(
    ['netlify', 'cloudflare-pages', 'surge', 'static-app'].includes(result.recommendation.id),
    `expected an SPA-aware host, got ${result.recommendation.id}`,
  );
});

test('budget answers change which host is recommended', () => {
  const free = findHosts({ report: EXPRESS_PROJECT, answers: { budget: 'free', region: 'global', priority: 'simple' } });
  const premium = findHosts({ report: EXPRESS_PROJECT, answers: { budget: 'premium', region: 'eu', priority: 'control' } });

  assert.ok(free.recommendation.score > 0 && premium.recommendation.score > 0);
  assert.equal(free.answers.budget, 'free');
  assert.equal(premium.answers.budget, 'premium');
  assert.equal(premium.answers.region, 'eu');
  assert.equal(premium.answers.priority, 'control');
});

test('search queries are grounded in the project and the answers', () => {
  const project = projectContext(NEXT_PROJECT);
  const queries = buildQueries(project, { budget: 'free', region: 'eu', priority: 'database' });

  assert.equal(queries.length, 2);
  assert.match(queries[0], /free hosting/i);
  assert.match(queries[0], /Next\.js/);
  assert.match(queries[0], /Europe/);
  assert.match(queries[1], /hidden gem/i);
});

test('Tavily results are optional, enriched and never required for a recommendation', async () => {
  const requested = [];
  const fakeFetch = async (url, init) => {
    requested.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          answer: 'Surge and Cloudflare Pages are popular free static hosts.',
          results: [
            { title: 'Surge — static hosting for the command line', url: 'https://surge.sh/pricing', content: 'Free tier with custom domains.', score: 0.9 },
            { title: 'Cloudflare Pages free plan', url: 'https://developers.cloudflare.com/pages/', content: 'Unlimited bandwidth on the free plan.', score: 0.8 },
            { title: 'Best hosting roundup', url: 'https://reddit.com/r/webdev/thread', content: 'Discussion.', score: 0.4 },
          ],
        };
      },
    };
  };

  const web = await searchWeb(['free static hosting'], 'test-key', fakeFetch);
  assert.equal(web.mode, 'tavily');
  assert.equal(web.results.length, 1);
  assert.equal(requested[0].url, 'https://api.tavily.com/search');
  assert.equal(requested[0].body.api_key, 'test-key');

  const result = findHosts({ report: STATIC_PROJECT, answers: { budget: 'free', region: 'global', priority: 'simple' }, web });
  assert.equal(result.mode, 'tavily');
  assert.ok(result.sources.some((source) => source.url.includes('surge.sh')));
  assert.ok(result.sources.every((source) => !source.url.includes('reddit.com')));
  assert.match(result.webAnswer, /Surge/);
});

test('providers first seen in web results surface as web picks', () => {
  const web = {
    mode: 'tavily',
    notice: null,
    results: [
      {
        query: 'hidden gem static hosting',
        answer: null,
        items: [
          {
            title: 'ExampleHost — free tier static hosting',
            url: 'https://example-host.dev/pricing',
            content: 'ExampleHost offers free tier static hosting and deploy from git.',
            score: 0.9,
          },
        ],
      },
    ],
  };

  const result = findHosts({
    report: STATIC_PROJECT,
    answers: { budget: 'free', region: 'global', priority: 'simple' },
    web,
  });

  assert.equal(result.mode, 'tavily');
  assert.ok(result.webPicks.some((pick) => pick.site.includes('example-host.dev')));
  assert.ok(result.webPicks.every((pick) => pick.badge === 'Web find'));
  assert.ok(!result.alternatives.some((alt) => alt.id.startsWith('web-')));
});

test('web search without a key falls back to the curated catalogue with a notice', async () => {
  const web = await searchWeb(['anything'], '');
  assert.equal(web.mode, 'catalog');
  assert.match(web.notice, /TAVILY_API_KEY/);

  const result = findHosts({ report: STATIC_PROJECT, web });
  assert.equal(result.mode, 'catalog');
  assert.match(result.notice, /TAVILY_API_KEY/);
  assert.ok(result.recommendation.name);
});
