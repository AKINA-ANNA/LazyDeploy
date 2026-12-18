import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';

import {
  CloudflareDeployError,
  handleCloudflarePagesAction,
} from '../../functions/_lib/cloudflarePagesDeploy.js';
import { onRequestPost } from '../../functions/api/static-deploy/cloudflare.js';
import {
  deployStaticProject,
  getStaticSiteFiles,
  md5Hex,
} from '../../public/js/staticDeploy.js';

globalThis.crypto ??= webcrypto;

function browserFile(path, content, type = 'text/plain') {
  const bytes = new TextEncoder().encode(content);
  return {
    name: path.split('/').at(-1),
    webkitRelativePath: `demo/${path}`,
    size: bytes.byteLength,
    type,
    async arrayBuffer() {
      return bytes.slice().buffer;
    },
    bytes,
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function sha1(file) {
  const bytes = await file.arrayBuffer();
  return [...new Uint8Array(await crypto.subtle.digest('SHA-1', bytes))]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
}

test('MD5 hashes match the content hash used by Cloudflare Pages uploads', () => {
  assert.equal(md5Hex(new Uint8Array()), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex(new TextEncoder().encode('abc')), '900150983cd24fb0d6963f7d28e17f72');
});

test('static project detection includes public assets and excludes secrets and dependencies', () => {
  const selected = [
    browserFile('index.html', '<h1>Hello</h1>', 'text/html'),
    browserFile('assets/logo.svg', '<svg/>', 'image/svg+xml'),
    browserFile('.env', 'PRIVATE=value'),
    browserFile('node_modules/pkg/index.js', 'not shipped'),
    browserFile('.git/config', 'not shipped'),
    browserFile('.aws/credentials', 'not shipped'),
    browserFile('credentials.json', 'not shipped'),
    browserFile('.well-known/security.txt', 'Contact: security@example.com'),
  ];
  const result = getStaticSiteFiles(selected);
  assert.deepEqual(result.files.map(({ path }) => path), [
    'index.html',
    'assets/logo.svg',
    '.well-known/security.txt',
  ]);
  assert.equal(getStaticSiteFiles([...selected, browserFile('package.json', '{}')]), null);
  assert.equal(getStaticSiteFiles([...selected, browserFile('requirements.txt', '')]), null);
  assert.equal(getStaticSiteFiles([browserFile('assets/page.html', 'no root index')]), null);
});

test('Netlify static deployment creates a site, uploads required files, and waits for ready', async () => {
  const index = browserFile('index.html', '<h1>Hello</h1>', 'text/html');
  const logo = browserFile('images/logo.svg', '<svg/>', 'image/svg+xml');
  const files = [{ file: index, path: 'index.html' }, { file: logo, path: 'images/logo.svg' }];
  const requiredHash = await sha1(index);
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (url === 'https://api.netlify.com/api/v1/sites') return jsonResponse({ id: 'site-1' });
    if (String(url).endsWith('/sites/site-1/deploys')) {
      return jsonResponse({ id: 'deploy-1', state: 'prepared', required: [requiredHash] });
    }
    if (String(url).endsWith('/deploys/deploy-1/files/index.html')) return jsonResponse({});
    if (String(url).endsWith('/deploys/deploy-1')) {
      return jsonResponse({ state: 'ready', ssl_url: 'https://demo.netlify.app' });
    }
    assert.fail(`Unexpected Netlify request: ${url}`);
  };

  const result = await deployStaticProject({
    provider: 'netlify',
    files,
    fields: { apiToken: 'netlify-test-token', siteName: 'demo-site' },
    fetchImpl,
  });
  assert.equal(result.url, 'https://demo.netlify.app/');
  assert.equal(result.siteId, 'site-1');
  assert.equal(calls.length, 4);
  assert.equal(calls[0].options.headers.authorization, 'Bearer netlify-test-token');
  assert.equal(calls[2].options.method, 'PUT');
});

test('Vercel static deployment uploads digests and creates a no-build deployment', async () => {
  const index = browserFile('index.html', '<h1>Hello</h1>', 'text/html');
  const files = [{ file: index, path: 'index.html' }];
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/v2/files')) return jsonResponse({});
    if (String(url).includes('/v13/deployments')) {
      return jsonResponse({ id: 'deployment-1', readyState: 'READY', url: 'demo.vercel.app' });
    }
    assert.fail(`Unexpected Vercel request: ${url}`);
  };

  const result = await deployStaticProject({
    provider: 'vercel',
    files,
    fields: { apiToken: 'vercel-test-token', projectName: 'demo-site' },
    fetchImpl,
  });
  assert.equal(result.url, 'https://demo.vercel.app/');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers['x-vercel-digest'], await sha1(index));
  const deployment = JSON.parse(calls[1].options.body);
  assert.equal(deployment.name, 'demo-site');
  assert.equal(deployment.files[0].file, 'index.html');
  assert.equal(deployment.projectSettings.buildCommand, null);
});

test('Cloudflare static deployment relays files and uses an ephemeral upload token', async () => {
  const index = browserFile('index.html', '<h1>Hello</h1>', 'text/html');
  const files = [{ file: index, path: 'index.html' }];
  const hash = md5Hex(index.bytes);
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('action=prepare')) return jsonResponse({ uploadToken: 'ephemeral-upload-jwt' });
    if (String(url).includes('action=check-missing')) return jsonResponse({ missing: [hash] });
    if (String(url).includes('action=upload')) return jsonResponse({ uploaded: true });
    if (String(url).includes('action=deploy')) return jsonResponse({ url: 'https://demo.pages.dev' });
    assert.fail(`Unexpected Cloudflare relay request: ${url}`);
  };

  const result = await deployStaticProject({
    provider: 'cloudflare-pages',
    files,
    fields: {
      apiToken: 'cloudflare-test-token',
      accountId: '0123456789abcdef0123456789abcdef',
      projectName: 'demo-site',
    },
    fetchImpl,
  });
  assert.equal(result.url, 'https://demo.pages.dev');
  assert.equal(calls.length, 4);
  assert.equal(calls[2].options.headers.authorization, 'Bearer ephemeral-upload-jwt');
  assert.equal(calls[2].options.body, index);
  assert.equal(JSON.parse(calls[3].options.body).manifest['/index.html'], hash);
});

test('Cloudflare Pages relay creates direct-upload projects and rejects Git projects', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/pages/projects/demo-site') && options.method !== 'POST') {
      return jsonResponse({ success: false, errors: [{ message: 'not found' }] }, 404);
    }
    if (String(url).endsWith('/pages/projects') && options.method === 'POST') {
      return jsonResponse({ success: true, result: { source: { type: 'direct_upload' } } });
    }
    if (String(url).endsWith('/upload-token')) {
      return jsonResponse({ success: true, result: { jwt: 'ephemeral-jwt' } });
    }
    assert.fail(`Unexpected Cloudflare API request: ${url}`);
  };
  const result = await handleCloudflarePagesAction({
    action: 'prepare',
    apiToken: 'cloudflare-test-token',
    accountId: '0123456789abcdef0123456789abcdef',
    projectName: 'demo-site',
  }, { fetchImpl });
  assert.equal(result.uploadToken, 'ephemeral-jwt');
  assert.equal(calls.length, 3);

  await assert.rejects(
    handleCloudflarePagesAction({
      action: 'prepare',
      apiToken: 'cloudflare-test-token',
      accountId: '0123456789abcdef0123456789abcdef',
      projectName: 'demo-site',
    }, {
      fetchImpl: async () => jsonResponse({ success: true, result: { source: { type: 'github' } } }),
    }),
    (error) => error instanceof CloudflareDeployError && error.status === 409,
  );
});

test('Cloudflare Pages relay rejects requests from other origins', async () => {
  const request = new Request('https://lazydeploy.pages.dev/api/static-deploy/cloudflare?action=prepare', {
    method: 'POST',
    headers: {
      origin: 'https://attacker.example',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ action: 'prepare' }),
  });
  const response = await onRequestPost({ request });
  assert.equal(response.status, 403);
});
