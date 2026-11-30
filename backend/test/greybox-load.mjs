import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GreyboxLookupGate, createGreyboxAdapter } from '../../dist/backend/sources/greybox.js';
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

// A distinct-title burst is bounded at the provider boundary, but each request
// gets every safe row from the Greybox response (including unlabeled rows).
const gate = new GreyboxLookupGate(4, 64);
let active = 0;
let peak = 0;
let apiCalls = 0;
const adapter = createGreyboxAdapter({
  origin,
  lookupGate: gate,
  fetchImpl: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    apiCalls++;
    active++;
    peak = Math.max(peak, active);
    try {
      await wait(12);
      if (init.signal.aborted) throw init.signal.reason;
      return Response.json(payloadFor(url.searchParams.get('id')));
    } finally {
      active--;
    }
  },
});

const titles = Array.from({ length: 48 }, (_, index) => String(700000 + index));
const burst = await Promise.all(titles.map(id => adapter.resolve({
  type: 'tv', tmdbId: id, season: 1, episode: 1, signal: AbortSignal.timeout(2_000),
})));
assert.equal(apiCalls, titles.length, 'each distinct title is requested exactly once');
assert.equal(peak, 4, 'Source 2 never exceeds its configured upstream concurrency');
assert(burst.every(result => result.candidates.length === 16), 'all 16 advertised rows per title are retained');
assert.equal(burst[0].candidates[1].claimedAudioLang, undefined, 'unlabeled rows stay unknown, never guessed');
assert.deepEqual(gate.snapshot(), { active: 0, waiting: 0, limit: 4, maxQueued: 64 });

// Verify the production default too, not only the injectable test gate.
let defaultActive = 0;
let defaultPeak = 0;
let defaultCalls = 0;
const defaultAdapter = createGreyboxAdapter({
  origin,
  fetchImpl: async input => {
    const url = new URL(String(input));
    defaultCalls++;
    defaultActive++;
    defaultPeak = Math.max(defaultPeak, defaultActive);
    try {
      await wait(8);
      return Response.json(payloadFor(url.searchParams.get('id')));
    } finally {
      defaultActive--;
    }
  },
});
const defaultBurst = await Promise.all(Array.from({ length: 24 }, (_, index) => defaultAdapter.resolve({
  type: 'movie', tmdbId: String(720000 + index), signal: AbortSignal.timeout(2_000),
})));
assert.equal(defaultCalls, 24);
assert.equal(defaultPeak, 8, 'the real process-wide default caps Greybox at eight upstream requests');
assert(defaultBurst.every(result => result.candidates.length === 16));

// The registry's real adapter cache coalesces a same-title burst into one
// Greybox request, then serves subsequent viewers from the short positive cache.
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
    lookupGate: new GreyboxLookupGate(2, 8),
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

// Queue saturation sheds only excess distinct work and remains bounded; it
// does not turn an upstream 429 into a local cooldown.
const boundedGate = new GreyboxLookupGate(2, 3);
let releaseFetches;
const barrier = new Promise(resolve => { releaseFetches = resolve; });
let saturatedCalls = 0;
const saturatedAdapter = createGreyboxAdapter({
  origin,
  lookupGate: boundedGate,
  fetchImpl: async (_input, init) => {
    saturatedCalls++;
    await barrier;
    if (init.signal.aborted) throw init.signal.reason;
    return Response.json({ sources: [{ url: '/api/media?overflow=ok', type: 'hls' }] });
  },
});
const saturatedTasks = Array.from({ length: 9 }, (_, index) => saturatedAdapter.resolve({
  type: 'movie', tmdbId: String(800000 + index), signal: AbortSignal.timeout(2_000),
}));
for (let tries = 0; tries < 100 && saturatedCalls < 2; tries++) await wait(1);
assert.equal(saturatedCalls, 2, 'only the configured active slots start upstream work');
assert.deepEqual(boundedGate.snapshot(), { active: 2, waiting: 3, limit: 2, maxQueued: 3 });
releaseFetches();
const saturated = await Promise.all(saturatedTasks);
assert.equal(saturatedCalls, 5, 'active plus bounded queued work is the only work admitted');
assert.equal(saturated.filter(result => result.candidates.length === 1).length, 5);
assert.equal(saturated.filter(result => result.candidates.length === 0).length, 4);
assert.deepEqual(boundedGate.snapshot(), { active: 0, waiting: 0, limit: 2, maxQueued: 3 });

// A viewer whose bounded discovery signal expires while queued is removed
// immediately; it cannot retain a slot or poison the next request.
const cancelGate = new GreyboxLookupGate(1, 2);
let releaseBlocked;
const blockedResponse = new Promise(resolve => { releaseBlocked = resolve; });
let blockedCalls = 0;
const cancelAdapter = createGreyboxAdapter({
  origin,
  lookupGate: cancelGate,
  fetchImpl: async (_input, init) => {
    blockedCalls++;
    await blockedResponse;
    if (init.signal.aborted) throw init.signal.reason;
    return Response.json({ sources: [{ url: '/api/media?cancel=healthy', type: 'hls' }] });
  },
});
const blocker = cancelAdapter.resolve({ type: 'movie', tmdbId: '810000', signal: AbortSignal.timeout(1_000) });
for (let tries = 0; tries < 100 && blockedCalls < 1; tries++) await wait(1);
assert.equal(blockedCalls, 1);
const cancelController = new AbortController();
const cancelTimer = setTimeout(() => cancelController.abort(), 20);
const cancelled = await cancelAdapter.resolve({ type: 'movie', tmdbId: '810001', signal: cancelController.signal });
clearTimeout(cancelTimer);
assert.equal(cancelled.candidates.length, 0);
assert.deepEqual(cancelGate.snapshot(), { active: 1, waiting: 0, limit: 1, maxQueued: 2 });
releaseBlocked();
assert.equal((await blocker).candidates.length, 1);
assert.deepEqual(cancelGate.snapshot(), { active: 0, waiting: 0, limit: 1, maxQueued: 2 });

// A 429 ends one lookup. The gate releases immediately and the next lookup is
// still eligible; no Retry-After/local hold is installed.
let after429Calls = 0;
const after429Adapter = createGreyboxAdapter({
  origin,
  lookupGate: new GreyboxLookupGate(1, 0),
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

console.log(`Greybox load: ${titles.length} distinct titles, injected peak ${peak}/4 and production peak ${defaultPeak}/8, 80 same-title viewers coalesced, all advertised rows retained, bounded overload and 429 recovery passed`);
