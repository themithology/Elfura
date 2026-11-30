import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGreyboxAdapter } from '../../dist/backend/sources/greybox.js';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { loadBackendConfig } from '../../dist/backend/config.js';

const origin = 'https://greybox-load.fixture';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const payloadFor = id => ({
  sources: Array.from({ length: 16 }, (_, index) => ({
    url: `/api/media?title=${id}&row=${index}`,
    type: 'hls',
    quality: index % 2 ? '720p' : '1080p',
    ...(index % 3 === 0 ? { language: 'en-2' } : {}),
  })),
});

// Source 2 uses the same request-admission behavior as the other adapters: the
// common resolver deadline/cache applies, but there is no Greybox-only cap or
// wait queue. Distinct titles should all reach fetch under a concurrent burst.
const titles = Array.from({ length: 48 }, (_, index) => String(700000 + index));
let active = 0;
let peak = 0;
let apiCalls = 0;
const adapter = createGreyboxAdapter({
  origin,
  fetchImpl: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    apiCalls++;
    active++;
    peak = Math.max(peak, active);
    try {
      await wait(20);
      if (init.signal.aborted) throw init.signal.reason;
      return Response.json(payloadFor(url.searchParams.get('id')));
    } finally {
      active--;
    }
  },
});

const burst = await Promise.all(titles.map(id => adapter.resolve({
  type: 'tv', tmdbId: id, season: 1, episode: 1, signal: AbortSignal.timeout(2_000),
})));
assert.equal(apiCalls, titles.length, 'every distinct title reaches the upstream exactly once');
assert(peak > 8, 'Source 2 is not held to its old source-specific eight-request cap');
assert(burst.every(result => result.candidates.length === 16), 'all 16 advertised rows per title are retained');
assert.equal(burst[0].candidates[1].claimedAudioLang, undefined, 'unlabeled rows stay unknown, never guessed');

// The registry's ordinary same-title coalescing still shares a cold request
// between viewers. This is the same cache/in-flight behavior used for every lane.
const temp = mkdtempSync(path.join(os.tmpdir(), 'elfura-greybox-load-'));
const previousDataDir = process.env.ROXY_DATA_DIR;
process.env.ROXY_DATA_DIR = temp;
try {
  const cfg = loadBackendConfig({
    ELFURA_SECRET: 'greybox-load-test-secret-0123456789',
    TMDB_API_KEY: '',
    OPENSUBTITLES_ENABLED: '0',
  });
  const registry = new SourceRegistry(cfg);
  let sameTitleCalls = 0;
  const cachedAdapter = createGreyboxAdapter({
    origin,
    fetchImpl: async () => {
      sameTitleCalls++;
      await wait(20);
      return Response.json(payloadFor('1396'));
    },
  });
  const cacheKey = 'source-2:tv:1396::0:0:1:1';
  const query = { type: 'tv', tmdbId: '1396', season: 1, episode: 1, signal: AbortSignal.timeout(1_000) };
  const sameTitle = await Promise.all(Array.from({ length: 80 }, () =>
    registry.resolveAdapterWithCache(cachedAdapter, cacheKey, query)));
  assert.equal(sameTitleCalls, 1, '80 concurrent viewers share one cold Source 2 lookup');
  assert(sameTitle.every(result => result.candidates.length === 16));
  const cached = await registry.resolveAdapterWithCache(cachedAdapter, cacheKey, query);
  assert.equal(cached.candidates.length, 16);
  assert.equal(sameTitleCalls, 1, 'the positive response cache shields repeat viewers');
} finally {
  if (previousDataDir === undefined) delete process.env.ROXY_DATA_DIR;
  else process.env.ROXY_DATA_DIR = previousDataDir;
  rmSync(temp, { recursive: true, force: true });
}

// Caller cancellation is passed straight to the upstream request; removing the
// local gate must not detach requests from their existing discovery deadline.
const cancelController = new AbortController();
let cancelStarted;
const cancelStartedPromise = new Promise(resolve => { cancelStarted = resolve; });
const cancelAdapter = createGreyboxAdapter({
  origin,
  fetchImpl: async (_input, init) => {
    cancelStarted();
    await new Promise((resolve, reject) => {
      if (init.signal.aborted) return reject(init.signal.reason);
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  },
});
const cancelledTask = cancelAdapter.resolve({ type: 'movie', tmdbId: '810001', signal: cancelController.signal });
await cancelStartedPromise;
cancelController.abort(new DOMException('test cancellation', 'AbortError'));
const cancelled = await cancelledTask;
assert.equal(cancelled.candidates.length, 0, 'the caller signal still aborts its direct fetch');

// A 429 ends one lookup, but never installs a local cooldown that suppresses
// the next request for the same title.
let after429Calls = 0;
const after429Adapter = createGreyboxAdapter({
  origin,
  fetchImpl: async () => {
    after429Calls++;
    if (after429Calls === 1) return new Response('throttled', { status: 429, headers: { 'retry-after': '900' } });
    return Response.json({ sources: [{ url: '/api/media?recovered=yes', type: 'hls' }] });
  },
});
const first429 = await after429Adapter.resolve({ type: 'tv', tmdbId: '1396', signal: AbortSignal.timeout(1_000) });
assert.equal(first429.candidates.length, 0);
const recovered = await after429Adapter.resolve({ type: 'tv', tmdbId: '1396', signal: AbortSignal.timeout(1_000) });
assert.equal(recovered.candidates.length, 1);
assert.equal(after429Calls, 2, 'a 429 creates no local cooldown and does not suppress the next request');

console.log(`Greybox load: ${titles.length} distinct concurrent requests reached upstream (peak ${peak}), 80 same-title viewers coalesced, all rows retained, cancellation and 429 recovery passed`);
