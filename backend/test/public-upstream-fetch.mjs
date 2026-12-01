import assert from 'node:assert/strict';
import { publicUpstreamFetchWithRedirects } from '../../dist/backend/restricted-fetch.js';

const calls = [];
const requests = [];
const fakeFetch = async (input, init = {}) => {
  const url = new URL(String(input));
  calls.push(url.href);
  requests.push({ url, init });
  if (url.pathname === '/start') {
    return new Response(null, {
      status: 302,
      headers: { location: 'https://cdn.fixture.example/final' },
    });
  }
  return new Response('ok');
};
let onRequestCount = 0;
const observedResponses = [];
const response = await publicUpstreamFetchWithRedirects(
  'https://api.fixture.example/start',
  {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer must-not-cross-origin',
      Cookie: 'sid=must-not-cross-origin',
      'X-Api-Key': 'must-not-be-sent',
      'X-Forwarded-For': '127.0.0.1',
      Host: '127.0.0.1',
      Origin: 'https://elfura.fixture.example',
      Referer: 'https://elfura.fixture.example/watch/private',
    },
    body: JSON.stringify({ title: 'Fixture' }),
  },
  {
    fetchImpl: fakeFetch,
    onRequest: () => { onRequestCount += 1; },
    onResponse: (url, method, status) => observedResponses.push({ url, method, status }),
  },
);
assert.deepEqual(calls, [
  'https://api.fixture.example/start',
  'https://cdn.fixture.example/final',
]);
assert.equal(onRequestCount, 2, 'every validated redirect hop is counted');
assert.deepEqual(observedResponses, [
  { url: 'https://api.fixture.example/start', method: 'POST', status: 302 },
  { url: 'https://cdn.fixture.example/final', method: 'GET', status: 200 },
], 'each upstream response status is observed at its validated URL');
assert.equal(requests[0].init.method, 'POST');
assert.equal(requests[0].init.redirect, 'manual');
assert.equal(requests[0].init.body, JSON.stringify({ title: 'Fixture' }));
const firstHopHeaders = new Headers(requests[0].init.headers);
for (const name of ['authorization', 'cookie', 'x-api-key', 'x-forwarded-for', 'host']) {
  assert.equal(firstHopHeaders.has(name), false, `${name} must not be sent to public upstreams`);
}
assert.equal(firstHopHeaders.get('origin'), 'https://elfura.fixture.example');
assert.equal(firstHopHeaders.get('referer'), 'https://elfura.fixture.example/watch/private');
assert.equal(requests[1].init.method, 'GET', 'a 302 after POST switches to GET');
assert.equal(requests[1].init.body, undefined);
for (const name of ['authorization', 'cookie', 'origin', 'referer', 'content-type']) {
  assert.equal(new Headers(requests[1].init.headers).has(name), false, `${name} must not cross an origin redirect`);
}
assert.equal(await response.text(), 'ok');
assert.equal(response.url, 'https://cdn.fixture.example/final');

let preservedBody;
const preserved = await publicUpstreamFetchWithRedirects(
  'https://api.fixture.example/307',
  { method: 'POST', body: 'same-body', headers: { 'Content-Type': 'text/plain' } },
  {
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/307') return new Response(null, { status: 307, headers: { location: '/next' } });
      preservedBody = { method: init.method, body: init.body };
      return new Response('done');
    },
  },
);
assert.deepEqual(preservedBody, { method: 'POST', body: 'same-body' }, '307 preserves the bounded request body on the same origin');
assert.equal(await preserved.text(), 'done');
let crossOriginBodyHopCount = 0;
await assert.rejects(publicUpstreamFetchWithRedirects(
  'https://api.fixture.example/307-cross-origin',
  { method: 'POST', body: 'must-not-cross-origin' },
  {
    fetchImpl: async (input) => {
      crossOriginBodyHopCount += 1;
      assert.equal(new URL(String(input)).pathname, '/307-cross-origin');
      return new Response(null, { status: 307, headers: { location: 'https://cdn.fixture.example/next' } });
    },
  },
), /cross-origin public upstream body redirect rejected/);
assert.equal(crossOriginBodyHopCount, 1, 'a 307 never forwards a POST body to a different origin');

let forbiddenCalls = 0;
const mustNotFetch = async () => { forbiddenCalls += 1; return new Response('unexpected'); };
for (const url of [
  'http://public.fixture.example/path',
  'https://127.0.0.1/private',
  'https://localhost/private',
  'https://public.fixture.example:8443/path',
]) {
  await assert.rejects(publicUpstreamFetchWithRedirects(url, {}, { fetchImpl: mustNotFetch }));
}
await assert.rejects(publicUpstreamFetchWithRedirects('https://api.fixture.example/put', {
  method: 'PUT',
}, { fetchImpl: mustNotFetch }));
await assert.rejects(publicUpstreamFetchWithRedirects('https://api.fixture.example/large', {
  method: 'POST',
  body: 'x'.repeat(128 * 1024 + 1),
}, { fetchImpl: mustNotFetch }));
assert.equal(forbiddenCalls, 0, 'unsafe target, method, and body are refused before transport');

await assert.rejects(publicUpstreamFetchWithRedirects('https://api.fixture.example/redirect', {}, {
  fetchImpl: async () => new Response(null, {
    status: 302,
    headers: { location: 'http://127.0.0.1/private' },
  }),
}));

console.log('✓ public upstream HTTPS, body, redirect, header-scope, and SSRF contracts');
