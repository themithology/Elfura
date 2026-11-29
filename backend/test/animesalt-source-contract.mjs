// Deterministic, offline tests for production Source 5. Real-origin requests run
// only in the GitHub Actions verification workflow, never in the agent sandbox.
import assert from 'node:assert/strict';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';
import {
  ANIMESALT_SITE_ORIGIN,
  ANIMESALT_SOURCE_ID,
  animesaltFindPlayer,
  animesaltMatchesEpisodeTitle,
  animesaltTitleSlug,
  createAnimesaltAdapter,
} from '../../dist/backend/sources/animesalt.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { fetchTmdbMetadata } from '../../dist/backend/tmdb.js';

const EXPECTED_SOURCE_IDS = ['source-1', 'source-2', 'source-3', 'source-4', 'source-5'];
assert.deepEqual(approvedSourceIds(), EXPECTED_SOURCE_IDS);
assert.equal(APPROVED_SOURCES.length, 5);
assert.equal(APPROVED_SOURCES.at(-1).id, ANIMESALT_SOURCE_ID);
assert.equal(APPROVED_SOURCES.at(-1).envFlag, 'ELFURA_ANIMESALT_ENABLED');
assert.equal(APPROVED_SOURCES.at(-1).website.name, 'AnimeSalt', 'the name is operator-only website metadata');

const originalFlag = process.env.ELFURA_ANIMESALT_ENABLED;
try {
  delete process.env.ELFURA_ANIMESALT_ENABLED;
  assert.equal(createAnimesaltAdapter().enabled(), true, 'Source 5 is enabled by default');
  process.env.ELFURA_ANIMESALT_ENABLED = '0';
  assert.equal(createAnimesaltAdapter().enabled(), false, 'the source-specific kill switch works');
} finally {
  if (originalFlag === undefined) delete process.env.ELFURA_ANIMESALT_ENABLED;
  else process.env.ELFURA_ANIMESALT_ENABLED = originalFlag;
}

assert.equal(animesaltTitleSlug('Jujutsu Kaisen'), 'jujutsu-kaisen');
assert.equal(animesaltTitleSlug('Jujutsu &amp; Kaisen'), 'jujutsu-kaisen');
assert.equal(animesaltTitleSlug(''), null);
assert.equal(animesaltMatchesEpisodeTitle('<title>Enter: Naruto Uzumaki! - Anime Salt</title>', 'Enter: Naruto Uzumaki!'), true);
assert.equal(animesaltMatchesEpisodeTitle('<title>My Name is Konohamaru - Anime Salt</title>', 'Enter: Naruto Uzumaki!'), false);
assert.equal(animesaltMatchesEpisodeTitle('<title>Episode 1 - Anime Salt</title>', 'Episode 1'), false);

const playerId = '0123456789abcdef0123456789abcdef';
const validPlayer = `<iframe src="https://ravok.buzz/video/${playerId}"></iframe>`;
assert.equal(new URL(animesaltFindPlayer(validPlayer)).origin, 'https://ravok.buzz');
for (const unsafe of [
  `<iframe src="https://ravok.buzz.evil.example/video/${playerId}"></iframe>`,
  `<iframe src="http://127.0.0.1/video/${playerId}"></iframe>`,
  `<iframe src="https://ravok.buzz/video/${playerId}?next=1"></iframe>`,
  `<iframe src="https://user@ravok.buzz/video/${playerId}"></iframe>`,
  `<iframe src="https://ravok.buzz/video/not-a-player-id"></iframe>`,
]) {
  assert.equal(animesaltFindPlayer(unsafe), null, 'only the exact HTTPS player origin and path are accepted');
}

const pageHtml = `<html><head><title>Enter: Naruto Uzumaki! - Anime Salt</title></head><body>${validPlayer}</body></html>`;
const meta = {
  rawTitle: 'Naruto',
  episodeName: 'Enter: Naruto Uzumaki!',
  originalLanguage: 'ja',
  genres: ['Animation'],
};

// TMDB's localized display name can differ from the title used in a catalogue
// route. Keep the original title as a second, provider-neutral lookup alias.
const tmdbConfig = loadBackendConfig({
  ELFURA_SECRET: 'source-5-metadata-contract-secret',
  TMDB_API_BASE: 'https://tmdb-fixture.invalid/3',
  TMDB_API_KEY: 'fixture-key',
}).tmdb;
const originalFetch = globalThis.fetch;
const previousDisableFallback = process.env.TMDB_DISABLE_FALLBACK;
let tmdbMeta;
try {
  process.env.TMDB_DISABLE_FALLBACK = '1';
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/3/tv/990000001') {
      return Response.json({
        name: 'TMDB Display Title',
        original_name: 'Naruto',
        original_language: 'ja',
        genres: [{ name: 'Animation' }],
        first_air_date: '2002-10-03',
        images: { logos: [] },
      });
    }
    if (url.pathname === '/3/tv/990000001/season/1/episode/1') {
      return Response.json({ name: 'Enter: Naruto Uzumaki!' });
    }
    throw new Error(`unexpected TMDB fixture request ${url.pathname}`);
  };
  tmdbMeta = await fetchTmdbMetadata(tmdbConfig, {
    type: 'tv', tmdbId: '990000001', season: 1, episode: 1,
  });
  assert.equal(tmdbMeta.rawTitle, 'TMDB Display Title');
  assert.equal(tmdbMeta.originalTitle, 'Naruto');
} finally {
  globalThis.fetch = originalFetch;
  if (previousDisableFallback === undefined) delete process.env.TMDB_DISABLE_FALLBACK;
  else process.env.TMDB_DISABLE_FALLBACK = previousDisableFallback;
}

let pageCalls = 0;
let playerCalls = 0;
const adapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async (url, signal) => {
    pageCalls++;
    assert.equal(url, `${ANIMESALT_SITE_ORIGIN}/episode/naruto-1x1/`);
    assert(signal instanceof AbortSignal);
    return { status: 200, text: pageHtml };
  },
  fetchImpl: async (input, init) => {
    playerCalls++;
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://ravok.buzz');
    assert.equal(url.pathname, '/player/index.php');
    assert.equal(url.searchParams.get('data'), playerId);
    assert.equal(url.searchParams.get('do'), 'getVideo');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    return Response.json({ videoSource: 'https://media.example/master.m3u8' });
  },
});
assert.equal(adapter.id, 'source-5');
assert.equal(adapter.label, 'Source 5');
assert.deepEqual(adapter.traits, ['animeEpisode']);
assert.equal(adapter.discoveryTimeoutMs, 12_000, 'the metadata → catalogue → player lookup receives a bounded discovery window');
const valid = await adapter.resolve({
  type: 'tv',
  tmdbId: '46260',
  season: 1,
  episode: 1,
  resolveMetaFallback: async () => meta,
});
assert.equal(valid.candidates.length, 1);
assert.equal(valid.candidates[0].type, 'hls');
assert.equal(valid.candidates[0].quality, 'auto');
assert.equal(valid.candidates[0].audioLang, undefined, 'languages must come from live manifest evidence');
assert.equal(pageCalls, 1);
assert.equal(playerCalls, 1);

const aliasPaths = [];
let aliasPlayerCalls = 0;
const aliasAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async (url) => {
    const path = new URL(url).pathname;
    aliasPaths.push(path);
    if (path === '/episode/tmdb-display-title-1x1/') return { status: 404, text: '' };
    assert.equal(path, '/episode/naruto-1x1/');
    return { status: 200, text: pageHtml };
  },
  fetchImpl: async () => {
    aliasPlayerCalls++;
    return Response.json({ videoSource: 'https://media.example/master.m3u8' });
  },
});
const aliasResult = await aliasAdapter.resolve({
  type: 'tv', tmdbId: '990000001', season: 1, episode: 1,
  resolveMetaFallback: async () => tmdbMeta,
});
assert.equal(aliasResult.candidates.length, 1, 'the original-title route recovers a miss on TMDB’s display-title slug');
assert.deepEqual(aliasPaths, ['/episode/tmdb-display-title-1x1/', '/episode/naruto-1x1/']);
assert.equal(aliasPlayerCalls, 1, 'the fallback page still passes exact episode-title validation before player lookup');

let rejectedAliasPlayerCalls = 0;
const rejectedAliasAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async (url) => new URL(url).pathname === '/episode/tmdb-display-title-1x1/'
    ? { status: 404, text: '' }
    : { status: 200, text: '<title>My Name is Konohamaru - Anime Salt</title>' },
  fetchImpl: async () => { rejectedAliasPlayerCalls++; throw new Error('wrong episode must not reach player API'); },
});
const rejectedAlias = await rejectedAliasAdapter.resolve({
  type: 'tv', tmdbId: '990000001', season: 1, episode: 1,
  resolveMetaFallback: async () => tmdbMeta,
});
assert.deepEqual(rejectedAlias.candidates, []);
assert.equal(rejectedAliasPlayerCalls, 0, 'title aliases must still prove the exact requested episode');

const cfg = loadBackendConfig({ ELFURA_SECRET: 'source-5-contract-secret', OPENSUBTITLES_ENABLED: '0' });
const registry = new SourceRegistry(cfg);
const sealed = registry.sealCandidate(adapter, valid.candidates[0], 1, new Map(), '/api/v1/stream');
assert.equal(sealed.sourceId, 'source-5');
assert.equal(sealed.label, 'Source 5');
assert.equal(new URL(sealed.url, 'https://elfura.test').pathname, '/api/v1/stream');
assert.doesNotMatch(JSON.stringify(sealed), /AnimeSalt|animesalt|ravok\.buzz|media\.example/i, 'provider identifiers and raw upstream URLs stay sealed');

const beforeRejected = { pageCalls, playerCalls };
const wrongIdentity = await adapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1,
  resolveMetaFallback: async () => ({ ...meta, episodeName: 'My Name is Konohamaru' }),
});
assert.deepEqual(wrongIdentity.candidates, []);
assert.equal(pageCalls, beforeRejected.pageCalls + 1);
assert.equal(playerCalls, beforeRejected.playerCalls, 'an unconfirmed episode must not contact the player API');

const beforeMissingMetadata = pageCalls;
const missingMetadata = await adapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1,
  resolveMetaFallback: async () => null,
});
assert.deepEqual(missingMetadata.candidates, []);
assert.equal(pageCalls, beforeMissingMetadata, 'missing TMDB metadata must stop before catalogue lookup');

const beforeNonAnime = pageCalls;
const nonAnime = await adapter.resolve({
  type: 'tv', tmdbId: '1399', season: 1, episode: 1,
  resolveMetaFallback: async () => ({ ...meta, originalLanguage: 'en' }),
});
assert.deepEqual(nonAnime.candidates, []);
assert.equal(pageCalls, beforeNonAnime, 'non-Japanese animation metadata must stop before catalogue lookup');

for (const invalid of [
  { type: 'movie', tmdbId: '46260', season: 1, episode: 1 },
  { type: 'tv', tmdbId: '46260', season: 2, episode: 1 },
  { type: 'tv', tmdbId: 'not-an-id', season: 1, episode: 1 },
  { type: 'tv', tmdbId: '46260', season: 1, episode: 0 },
  { type: 'tv', tmdbId: '46260', season: 1, episode: 5001 },
]) {
  const result = await adapter.resolve({ ...invalid, resolveMetaFallback: async () => meta });
  assert.deepEqual(result.candidates, []);
}

const evilPageAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async () => ({
    status: 200,
    text: '<title>Enter: Naruto Uzumaki! - Anime Salt</title><iframe src="https://ravok.buzz.evil.example/video/0123456789abcdef"></iframe>',
  }),
  fetchImpl: async () => { throw new Error('unsafe player must be rejected before API request'); },
});
const unsafePlayer = await evilPageAdapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1,
  resolveMetaFallback: async () => meta,
});
assert.deepEqual(unsafePlayer.candidates, []);

const unsafeManifestAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async () => ({ status: 200, text: pageHtml }),
  fetchImpl: async () => Response.json({ videoSource: 'http://127.0.0.1/private.m3u8' }),
});
const unsafeManifest = await unsafeManifestAdapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1,
  resolveMetaFallback: async () => meta,
});
assert.deepEqual(unsafeManifest.candidates, [], 'private-network manifest targets must be rejected');

console.log('✓ Source 5 contract: five-source manifest, exact anime episode identity, strict player validation, SSRF rejection, and sealed generic playback output');
