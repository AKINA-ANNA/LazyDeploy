import assert from 'node:assert/strict';
import test from 'node:test';

import { streamAuthLogin } from '../../public/js/deployerApi.js';

function sseResponse(events) {
  const body = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

test('streamAuthLogin sends the provider on the initial login request', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return sseResponse([
      { type: 'login_prompt', needsCode: true, url: 'https://accounts.google.com/o/oauth2/auth', sessionId: 'session-1' },
    ]);
  };

  try {
    const events = [];
    const result = await streamAuthLogin('http://127.0.0.1:4323', 'firebase', (type, data) => {
      events.push({ type, data });
    });

    assert.equal(requests.length, 1);
    const requestUrl = new URL(requests[0].url);
    assert.equal(requestUrl.pathname, '/api/auth/login');
    assert.equal(requestUrl.searchParams.get('provider'), 'firebase');
    assert.equal(requests[0].init.method, 'GET');
    assert.equal(requests[0].init.body, undefined);
    assert.equal(result.needsCode, true);
    assert.equal(events[0].type, 'login_prompt');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('streamAuthLogin posts the authorization code without putting it in the URL', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return sseResponse([
      { type: 'authenticated', account: 'pilot@example.com' },
    ]);
  };

  try {
    const result = await streamAuthLogin(
      'http://127.0.0.1:4323',
      'firebase',
      () => {},
      { code: '  secret-auth-code  ' },
    );

    assert.equal(requests.length, 1);
    const requestUrl = new URL(requests[0].url);
    assert.equal(requestUrl.pathname, '/api/auth/login');
    assert.equal(requestUrl.searchParams.get('provider'), 'firebase');
    assert.equal(requestUrl.searchParams.has('code'), false);
    assert.equal(requests[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(requests[0].init.body), {
      provider: 'firebase',
      code: 'secret-auth-code',
    });
    assert.equal(result.authenticated, true);
    assert.equal(result.needsCode, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
