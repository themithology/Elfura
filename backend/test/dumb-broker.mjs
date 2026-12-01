#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {
  createDumbBrokerFetch,
  createResolverDiscoveryFetch,
  DumbBrokerFetchError,
} = await import('../../dist/backend/sources/dumb-broker.js');
const { tapRequests } = await import('../../dist/backend/sources/net-tap.js');
const { SourceRegistry } = await import('../../dist/backend/sources/registry.js');
const { loadBackendConfig } = await import('../../dist/backend/config.js');
const { seal } = await import('../../dist/backend/sources/nxsha.js');

const SECRET = 'dumb-broker-test-key-do-not-log';
const BROKER_URL = 'https://middlegay.lovable.app';
const calls = [];
const replies = [];

function brokerReply({ status = 200, headers = { 'content-type': 'application/json' }, body = '', error } = {}) {
  return new Response(JSON.stringify({ status, headers, body, ...(error ? { error } : {}) }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const fakeTransport = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  calls.push({ url, init });
  const next = replies.shift();
  if (next instanceof Error) throw next;
  if (!next) throw new Error('test transport received an unexpected request');
  return next;
};

const brokerFetch = createDumbBrokerFetch({ brokerUrl: `${BROKER_URL}/`, fetchKey: SECRET, fetchImpl: fakeTransport });

// The published broker gets the URL in JSON and the shared key only in x-key.
replies.push(brokerReply({ status: 404, headers: { 'content-type': 'text/plain', 'x-upstream': 'fixture' }, body: 'missing' }));
const notFound = await brokerFetch('https://api.github.com/zen', {
  headers: { Accept: 'text/plain', 'x-key': 'must-not-be-forwarded', Host: 'forged.example' },
});
assert.equal(notFound.status, 404, 'upstream HTTP errors stay normal Response statuses');
assert.equal(await notFound.text(), 'missing');
assert.equal(notFound.headers.get('x-upstream'), 'fixture');
assert.equal(calls[0].url, `${BROKER_URL}/fetch`);
assert.equal(new URL(calls[0].url).search, '', 'FETCH_KEY is never added to the broker URL');
assert.equal(new Headers(calls[0].init.headers).get('x-key'), SECRET);
const getPayload = JSON.parse(calls[0].init.body);
assert.equal(getPayload.url, 'https://api.github.com/zen');
assert.equal(getPayload.method, 'GET');
assert.equal(getPayload.timeoutMs, 15_000);
assert.equal(getPayload.headers.accept, 'text/plain');
assert.equal(Object.hasOwn(getPayload.headers, 'x-key'), false);
assert.equal(Object.hasOwn(getPayload.headers, 'host'), false);
assert.equal(JSON.stringify(getPayload).includes(SECRET), false, 'the shared key is not in the JSON body');
assert.equal(calls[0].init.redirect, 'error', 'the broker control request itself never follows redirects');

// POST form bodies are forwarded as raw UTF-8 strings with their content type.
replies.push(brokerReply({ status: 201, headers: { 'content-type': 'application/json' }, body: '{"created":true}' }));
const post = await brokerFetch('https://api.github.com/echo', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ message: 'hello world' }),
});
assert.equal(post.status, 201);
assert.equal(JSON.parse(calls[1].init.body).body, 'message=hello+world');
assert.equal(JSON.parse(calls[1].init.body).method, 'POST');
const callsBeforeLargeBody = calls.length;
await assert.rejects(
  brokerFetch('https://api.github.com/echo', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) }),
  (error) => error instanceof DumbBrokerFetchError && error.code === 'BROKER_REQUEST_TOO_LARGE',
);
assert.equal(calls.length, callsBeforeLargeBody, 'oversized request bodies never reach the broker');

// Binary payloads are reconstructed from the service's x-encoding marker.
const binary = Buffer.from([0, 1, 2, 127, 128, 255]);
replies.push(brokerReply({
  status: 200,
  headers: { 'content-type': 'application/octet-stream', 'x-encoding': 'base64' },
  body: binary.toString('base64'),
}));
const binaryResponse = await brokerFetch('https://cdn.example/file.bin');
assert.deepEqual(Buffer.from(await binaryResponse.arrayBuffer()), binary);
assert.equal(binaryResponse.headers.get('x-encoding'), null, 'the envelope marker is not exposed as an upstream header');

// The proxy contract reports network failures in its envelope. The client turns
// that into one rejected fetch and does not retry it.
replies.push(brokerReply({ status: 0, headers: {}, body: '', error: 'ENOTFOUND' }));
await assert.rejects(
  brokerFetch('https://provider.example/catalog'),
  (error) => error instanceof DumbBrokerFetchError && error.code === 'ENOTFOUND',
);
assert.equal(calls.length, 4, 'one broker call per fetch; no client retry');

// Broker authentication/validation errors are distinct from upstream HTTP status.
replies.push(new Response(JSON.stringify({ error: 'unauthorized' }), {
  status: 401,
  headers: { 'content-type': 'application/json' },
}));
await assert.rejects(
  brokerFetch('https://provider.example/catalog'),
  (error) => error instanceof DumbBrokerFetchError && error.code === 'BROKER_UNAUTHORIZED',
);

// Private targets are refused before they can be sent to the external broker.
const callsBeforeBlocked = calls.length;
await assert.rejects(
  brokerFetch('https://metadata.internal/latest'),
  (error) => error instanceof DumbBrokerFetchError && error.code === 'BROKER_BLOCKED',
);
assert.equal(calls.length, callsBeforeBlocked);

// Dumb Broker follows redirects by contract. Preserve adapters that explicitly
// require redirect:error/manual by keeping those few requests direct.
replies.push(new Response('redirect', { status: 302, headers: { location: 'https://provider.example/new' } }));
const manual = await brokerFetch('https://provider.example/manual', { redirect: 'manual' });
assert.equal(manual.status, 302);
assert.equal(calls.at(-1).url, 'https://provider.example/manual', 'manual redirect did not call Lovable');
assert.equal(new Headers(calls.at(-1).init?.headers).get('x-key'), null, 'FETCH_KEY is not sent to direct upstreams');

// Partial configuration fails closed for requests that would use the broker.
const configWarnings = [];
const incomplete = createResolverDiscoveryFetch({ BROKER_URL }, fakeTransport, (message) => configWarnings.push(message));
assert.equal(typeof incomplete, 'function');
assert.equal(configWarnings.length, 1);
await assert.rejects(
  incomplete('https://provider.example/catalog'),
  (error) => error instanceof DumbBrokerFetchError && error.code === 'BROKER_CONFIG',
);
replies.push(new Response('direct redirect', { status: 302 }));
assert.equal((await incomplete('https://provider.example/manual', { redirect: 'error' })).status, 302);
assert.equal(createResolverDiscoveryFetch({}, fakeTransport, () => {}), undefined, 'unset broker settings keep native fetch');
const invalidWarnings = [];
const invalidBroker = createResolverDiscoveryFetch(
  { BROKER_URL: 'http://not-local.example', FETCH_KEY: SECRET },
  fakeTransport,
  (message) => invalidWarnings.push(message),
);
assert.equal(invalidWarnings.length, 1, 'an insecure remote broker URL is reported without echoing configuration');
await assert.rejects(
  invalidBroker('https://provider.example/catalog'),
  (error) => error instanceof DumbBrokerFetchError && error.code === 'BROKER_CONFIG',
);

// SourceRegistry injects the broker only into adapters. The network tap reports
// the target provider host/status, not the Lovable transport host or secret.
const originalFetch = globalThis.fetch;
const originalEnv = {
  BROKER_URL: process.env.BROKER_URL,
  FETCH_KEY: process.env.FETCH_KEY,
  ROXY_DATA_DIR: process.env.ROXY_DATA_DIR,
  ELFURA_NXSHA_ORIGIN: process.env.ELFURA_NXSHA_ORIGIN,
  ELFURA_NXSHA_ENABLED: process.env.ELFURA_NXSHA_ENABLED,
};
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elfura-broker-test-'));
try {
  process.env.BROKER_URL = BROKER_URL;
  process.env.FETCH_KEY = SECRET;
  process.env.ROXY_DATA_DIR = dataDir;
  process.env.ELFURA_NXSHA_ORIGIN = 'https://nxsha.fixture';
  process.env.ELFURA_NXSHA_ENABLED = '1';
  globalThis.fetch = fakeTransport;
  replies.push(brokerReply({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ _hash: seal({ servers: [] }) }),
  }));
  const registry = new SourceRegistry(loadBackendConfig({ NODE_ENV: 'test', ELFURA_SECRET: 'test-secret' }));
  const nxsha = registry.adapters.find((adapter) => adapter.id === 'source-3');
  assert.ok(nxsha);
  const tapped = await tapRequests(() => nxsha.resolve({ type: 'movie', tmdbId: '550' }));
  assert.equal(tapped.value.candidates.length, 0);
  assert.equal(calls.at(-1).url, `${BROKER_URL}/fetch`);
  assert.match(JSON.parse(calls.at(-1).init.body).url, /^https:\/\/nxsha\.fixture\/api\/servers\?/);
  assert.deepEqual(tapped.net.map((row) => [row.host, row.status]), [['nxsha.fixture', 200]]);
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log('✓ Dumb Broker client: keyed contract, status/body decoding, failures, redirect boundaries, and resolver-only injection');
