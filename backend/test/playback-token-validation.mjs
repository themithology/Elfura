// Regression coverage for /api/v1/playback authorization.
//
// A present token is not automatically a valid token: malformed, forged,
// expired, wrong-scope, and nonce-mismatched credentials must not reach the
// resolver. A local fixture resolver makes the authorization boundary
// observable without calling any provider or relying on external services.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { build } from 'esbuild';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { mintPlaybackToken, verifyPlaybackToken } from '../../dist/backend/security.js';

const TEST_SECRET = 'playback-token-regression-secret';
const TEST_UA = 'ElfuraPlaybackTokenRegression/1.0';
const ENV_KEYS = [
  'NODE_ENV', 'ELFURA_SECRET', 'ELFURA_RESOLVER_URL', 'ELFURA_RESOLVER_TOKEN',
  'ELFURA_RESOLVER_BACKUP_URL', 'ELFURA_RESOLVER_THIRD_URL', 'ELFURA_RESOLVER_FOURTH_URL',
  'ELFURA_RESOLVER_AUTOSTART', 'ELFURA_RESOLVER_ALLOW_LOCAL', 'ELFURA_RESOLVER_MODE',
  'ELFURA_CLUSTER_WORKER', 'ELFURA_SELF_TEST', 'ELFURA_QUIET_ENV', 'ROXY_DATA_DIR',
  'REQUIRE_PLAYBACK_TOKEN', 'BIND_TOKEN_IP', 'RATE_LIMIT_PER_MIN',
  'ELFURA_ART_RATE_LIMIT', 'ELFURA_PLAYBACK_RATE_LIMIT',
];
const previousEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elfura-playback-token-'));
let resolverServer;
let app;
let resolverCalls = 0;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function close(server) {
  if (!server?.listening) return;
  const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server.closeAllConnections?.();
  await closed;
}

try {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    ELFURA_SECRET: TEST_SECRET,
    ELFURA_RESOLVER_TOKEN: TEST_SECRET,
    ELFURA_RESOLVER_AUTOSTART: '0',
    ELFURA_RESOLVER_ALLOW_LOCAL: '0',
    ELFURA_RESOLVER_MODE: '0',
    ELFURA_CLUSTER_WORKER: '0',
    ELFURA_SELF_TEST: '0',
    ELFURA_QUIET_ENV: '1',
    ROXY_DATA_DIR: tempDir,
    REQUIRE_PLAYBACK_TOKEN: '1',
    BIND_TOKEN_IP: '0',
    RATE_LIMIT_PER_MIN: '0',
    ELFURA_ART_RATE_LIMIT: '0',
    ELFURA_PLAYBACK_RATE_LIMIT: '0',
    ELFURA_RESOLVER_BACKUP_URL: '',
    ELFURA_RESOLVER_THIRD_URL: '',
    ELFURA_RESOLVER_FOURTH_URL: '',
  });

  resolverServer = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/resolver/api/playback') {
      resolverCalls += 1;
      for await (const _chunk of req) { /* consume the JSON body */ }
      const body = Buffer.from(JSON.stringify({ ok: true, sources: [], sourceGroups: [] }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
      res.end(body);
      return;
    }
    const body = Buffer.from(JSON.stringify({ ok: true, sources: [] }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
    res.end(body);
  });
  await listen(resolverServer);
  process.env.ELFURA_RESOLVER_URL = `http://127.0.0.1:${resolverServer.address().port}`;

  const config = loadBackendConfig(process.env);
  app = createBackendServer({
    ...config,
    host: '127.0.0.1',
    port: 0,
    isProd: false,
    requireToken: true,
    bindTokenIp: false,
    rateLimitPerMin: 0,
    allowedOrigins: ['*'],
  });
  await listen(app.server);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const fakeRequest = {
    headers: { 'user-agent': TEST_UA },
    socket: { remoteAddress: '127.0.0.1' },
  };
  const mint = (scope = {}) => mintPlaybackToken(app.cfg.secret, fakeRequest, {
    mediaType: 'movie',
    tmdbId: '550',
    ...scope,
  });
  const requestPlayback = (pltoken, nonce, tmdb = '550') => {
    const url = new URL('/api/v1/playback', base);
    url.searchParams.set('type', 'movie');
    url.searchParams.set('tmdb', tmdb);
    url.searchParams.set('source', '__offline_fixture__');
    if (nonce) url.searchParams.set('nonce', nonce);
    return fetch(url, {
      headers: {
        'user-agent': TEST_UA,
        ...(pltoken === undefined ? {} : { 'X-Playback-Token': pltoken }),
      },
    });
  };

  const noToken = await requestPlayback(undefined, 'no-token-nonce');
  assert.equal(noToken.status, 401, 'REQUIRE_PLAYBACK_TOKEN rejects a missing token');
  assert.equal(resolverCalls, 0, 'a missing token never reaches the resolver');

  const valid = mint();
  const accepted = await requestPlayback(valid.pltoken, valid.nonce);
  assert.equal(accepted.status, 200, 'a correctly signed, scoped token reaches the fixture resolver');
  assert.equal(resolverCalls, 1, 'the valid control request reaches the resolver exactly once');

  const [body, signature] = valid.pltoken.split('.');
  const forgedSignature = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  const wrongScope = mint({ tmdbId: '551' });
  const expired = mint({ ttlSec: -30 });
  const expiredWrongScope = mint({ tmdbId: '551', ttlSec: -30 });
  const invalidCases = [
    ['malformed token', 'not-a-signed-token', valid.nonce, '550', 'malformed playback token'],
    ['wrong signature', `${body}.${forgedSignature}`, valid.nonce, '550', 'invalid token signature'],
    ['wrong media scope', wrongScope.pltoken, wrongScope.nonce, '550', 'media id scope mismatch'],
    ['wrong nonce', valid.pltoken, 'a-different-nonce', '550', 'nonce mismatch'],
    ['expired token', expired.pltoken, expired.nonce, '550', 'playback token expired'],
    ['expired wrong-scope token', expiredWrongScope.pltoken, expiredWrongScope.nonce, '550', 'media id scope mismatch'],
  ];

  for (const [label, token, nonce, tmdb, expectedError] of invalidCases) {
    const before = resolverCalls;
    const response = await requestPlayback(token, nonce, tmdb);
    const payload = await response.json();
    assert.equal(response.status, 401, `${label} must be rejected, not treated as stale provenance`);
    assert.equal(payload.ok, false, `${label} should return an authorization failure`);
    assert.equal(payload.error, expectedError, `${label} should report the precise validation failure`);
    assert.equal(resolverCalls, before, `${label} must not reach the resolver`);
  }
  const expiredBoundToken = mint({ bindIp: true, ttlSec: -30 });
  const otherIpRequest = {
    headers: { 'user-agent': TEST_UA, 'cf-connecting-ip': '198.51.100.12' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.deepEqual(
    verifyPlaybackToken(app.cfg.secret, otherIpRequest, expiredBoundToken.pltoken, expiredBoundToken.nonce, {
      mediaType: 'movie', tmdbId: '550', bindIp: true,
    }),
    { ok: false, reason: 'client ip mismatch' },
    'an expired token with a binding mismatch must not be classified as refreshable expiry',
  );

  // An embed token is minted when the document is served, so it can expire in
  // a cached tab. The player must exchange it for a fresh session and retry
  // with BOTH the new token and its paired nonce.
  const bundledPlayer = await build({
    entryPoints: ['src/core/player.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    external: ['hls.js', 'dashjs'],
  });
  const { ElfuraPlayer } = await import(
    `data:text/javascript;base64,${Buffer.from(bundledPlayer.outputFiles[0].text).toString('base64')}`,
  );
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const playbackRequests = [];
  let refreshCalls = 0;
  globalThis.window = { location: { href: `${base}/embed/movie/550` }, setTimeout, clearTimeout };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), base);
    const headers = new Headers(init.headers);
    headers.set('user-agent', TEST_UA);
    if (url.pathname === '/api/v1/session') refreshCalls += 1;
    const response = await originalFetch(url, { ...init, headers });
    if (url.pathname === '/api/v1/playback') {
      playbackRequests.push({
        url,
        status: response.status,
        token: headers.get('x-playback-token'),
      });
    }
    return response;
  };

  try {
    const staleEmbedToken = mint({ ttlSec: -30 });
    const playerErrors = [];
    const player = Object.create(ElfuraPlayer.prototype);
    Object.assign(player, {
      input: {
        config: {
          api: `${base}/api/v1/playback`,
          tmdb: '550',
          mediaType: 'movie',
          lang: 'en',
          pltoken: staleEmbedToken.pltoken,
          nonce: staleEmbedToken.nonce,
        },
      },
      destroyed: false,
      resolveGeneration: 0,
      shell: { dataset: {} },
      emit: (event, payload) => { if (event === 'error') playerErrors.push(payload); },
      clearLateSourceUpgradeProbe() {},
      prefetchArtwork() {},
    });

    await player.resolveFromBackend();
    assert.equal(playbackRequests.length, 2, 'an expired embed token is refreshed and playback is retried once');
    assert.equal(playbackRequests[0].status, 401, 'the expired token must be rejected by the backend');
    assert.equal(playbackRequests[0].url.searchParams.get('nonce'), staleEmbedToken.nonce);
    assert.equal(refreshCalls, 1, 'one fresh session is minted for the expired embed token');
    assert.notEqual(player.input.config.pltoken, staleEmbedToken.pltoken, 'the player stores the fresh token');
    assert.notEqual(player.input.config.nonce, staleEmbedToken.nonce, 'the player stores the fresh nonce');
    assert.equal(playbackRequests[1].status, 200, 'the refreshed request is accepted');
    assert.equal(
      playbackRequests[1].url.searchParams.get('nonce'),
      player.input.config.nonce,
      'the retry URL carries the nonce paired with the fresh token',
    );
    assert.equal(
      playbackRequests[1].token,
      player.input.config.pltoken,
      'the retry header carries the fresh token',
    );
    assert.equal(resolverCalls, 2, 'only the valid control request and refreshed playback reach the resolver');
    assert(playerErrors.some((event) => event.code === 'no-sources'), 'the refreshed response reaches normal playback handling');
    assert(!playerErrors.some((event) => event.code === 'resolve-401'), 'a valid refreshed token must not end in a 401');

    const callsBeforeForgedToken = playbackRequests.length;
    const resolverCallsBeforeForgedToken = resolverCalls;
    const refreshCallsBeforeForgedToken = refreshCalls;
    const forgedPlayerErrors = [];
    const forgedPlayer = Object.create(ElfuraPlayer.prototype);
    Object.assign(forgedPlayer, {
      input: {
        config: {
          api: `${base}/api/v1/playback`,
          tmdb: '550',
          mediaType: 'movie',
          lang: 'en',
          pltoken: 'not-a-signed-token',
          nonce: 'forged-token-nonce',
        },
      },
      destroyed: false,
      resolveGeneration: 0,
      shell: { dataset: {} },
      emit: (event, payload) => { if (event === 'error') forgedPlayerErrors.push(payload); },
      clearLateSourceUpgradeProbe() {},
      prefetchArtwork() {},
    });
    await forgedPlayer.resolveFromBackend();
    assert.equal(playbackRequests.length, callsBeforeForgedToken + 1, 'a forged token gets one request, not a renewal loop');
    assert.equal(playbackRequests.at(-1).status, 401, 'the forged token remains rejected');
    assert.equal(refreshCalls, refreshCallsBeforeForgedToken, 'a forged token must not trigger public session renewal');
    assert.equal(resolverCalls, resolverCallsBeforeForgedToken, 'a forged token must not reach the resolver');
    assert(forgedPlayerErrors.some((event) => event.code === 'resolve-401'), 'the player surfaces the auth failure');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }

  console.log('✓ Playback rejects invalid tokens before resolution and refreshes expired embed tokens with their paired nonce.');
} finally {
  if (app) await close(app.server);
  if (resolverServer) await close(resolverServer);
  await fs.rm(tempDir, { recursive: true, force: true });
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
