// Late-wave polls must not re-seal every HMAC ticket on every viewer poll.
// With wave state unchanged, the registry reuses the memoized response object;
// the moment the wave records new results, the memo invalidates.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SourceRegistry} from '../../dist/backend/sources/registry.js';
import {loadBackendConfig} from '../../dist/backend/config.js';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'elfura-late-memo-'));
const original = globalThis.fetch;
const wait = ms => new Promise(r => setTimeout(r, ms));
process.env.ROXY_DATA_DIR = tmp;
process.env.ELFURA_RAM_CACHE = 'off';
globalThis.fetch = async input => String(input).startsWith('https://memo.example/')
 ? new Response(new Uint8Array(2048), {status: 206, headers: {'content-type': 'video/mp4'}})
 : Promise.resolve(new Response('', {status: 404}));
try {
  const cfg = loadBackendConfig({ELFURA_SECRET: 'late-memo-secret-0123456789', TMDB_API_KEY: '', OPENSUBTITLES_ENABLED: '0'});
  const registry = new SourceRegistry(cfg);
  const calls = {fast: 0, slow: 0};
  registry.adapters = [
    {id: 'fixture-fast-1', label: 'fixture-fast-1', enabled: () => true, async resolve() {
      calls.fast++;
      return {candidates: [{key: `fixture-fast-1:88123`, url: 'https://memo.example/fast-1.mp4', type: 'mp4', quality: 'auto', rank: 0}]};
    }},
    {id: 'fixture-slow-1', label: 'fixture-slow-1', enabled: () => true, async resolve() {
      calls.slow++;
      await wait(2600);
      return {candidates: [{key: 'fixture-slow-1:88123', url: 'https://memo.example/slow-1.mp4', type: 'mp4', quality: 'auto', rank: 0}]};
    }},
  ];

  const first = await registry.resolvePlayback({type: 'movie', tmdbId: '88123'});
  assert(first, 'initial resolution returns sources');
  assert(first.pendingSources.includes('fixture-slow-1'));

  const before = registry.lateResponseCacheSnapshot();
  const late1 = await registry.resolvePlayback({type: 'movie', tmdbId: '88123', late: true});
  assert(late1, 'late poll answers');
  const afterFirst = registry.lateResponseCacheSnapshot();

  const late2 = await registry.resolvePlayback({type: 'movie', tmdbId: '88123', late: true});
  const late3 = await registry.resolvePlayback({type: 'movie', tmdbId: '88123', late: true, preferredLang: 'en'});
  const afterPolls = registry.lateResponseCacheSnapshot();

  assert.strictEqual(late1, late2, 'an unchanged wave serves the memoized payload instead of re-sealing every ticket');
  assert.notStrictEqual(late1, late3, 'a different language preference builds its own payload');
  assert.ok(afterPolls.hits >= afterFirst.misses, 'repeated polls are served from the memo');
  assert.ok(afterPolls.hits > before.hits, 'at least one memo hit was recorded');
  assert.equal(calls.fast, 1, 'adapters are never re-discovered by late polls');

  // A new wave result must invalidate the memo for this title.
  const [waveKey, wave] = registry.finishedLate.entries().next().value;
  const fastAdapter = registry.adapters[0];
  registry.recordWaveResult(waveKey, wave, fastAdapter, {candidates: [{key: 'fixture-fast-1:88123', url: 'https://memo.example/fast-1b.mp4', type: 'mp4', quality: 'auto', rank: 0}]});
  const late4 = await registry.resolvePlayback({type: 'movie', tmdbId: '88123', late: true});
  assert.notStrictEqual(late1, late4, 'a recorded wave result invalidates the memo');
  assert(late4, 'the refreshed wave still answers');

  // retryMissing must never be served from the memo; it owns a one-shot retry.
  const late5 = await registry.resolvePlayback({type: 'movie', tmdbId: '88123', late: true, retryMissing: true});
  assert(late5, 'retryMissing poll answers');
  const late6 = await registry.resolvePlayback({type: 'movie', tmdbId: '88123', late: true, retryMissing: true});
  assert.notStrictEqual(late5, late6, 'retryMissing polls always rebuild');

  console.log('✓ late-wave poll memo: unchanged waves reuse the response, wave updates invalidate, retryMissing always rebuilds');
} finally {
  globalThis.fetch = original;
  rmSync(tmp, {recursive: true, force: true});
}
