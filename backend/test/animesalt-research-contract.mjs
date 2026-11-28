// Deterministic, offline checks for the research-only AnimeSalt candidate.
// Real-origin requests are forbidden here and run only in the Actions workflow.
import assert from 'node:assert/strict';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';
import {
  ANIMESALT_RESEARCH_ID,
  ANIMESALT_SITE_ORIGIN,
  createAnimesaltResearchAdapter,
  findPlayer,
  matchesEpisodeTitle,
  titleSlug,
} from './animesalt-research-candidate.mjs';

assert.deepEqual(approvedSourceIds(), ['source-1', 'source-2', 'source-3', 'source-4']);
assert.equal(APPROVED_SOURCES.length, 4);
assert.equal(APPROVED_SOURCES.some((source) => source.id === ANIMESALT_RESEARCH_ID), false);
assert.deepEqual(APPROVED_SOURCES.map((source) => source.website.name), ['RiveStream', 'Greybox', 'Nxsha', 'Vidly']);

assert.equal(titleSlug('Jujutsu Kaisen'), 'jujutsu-kaisen');
assert.equal(titleSlug(''), null);
assert.equal(matchesEpisodeTitle('<title>Enter: Naruto Uzumaki! - Anime Salt</title>', 'Enter: Naruto Uzumaki!'), true);
assert.equal(matchesEpisodeTitle('<title>My Name is Konohamaru - Anime Salt</title>', 'Enter: Naruto Uzumaki!'), false);
assert.equal(matchesEpisodeTitle('<title>Episode 1 - Anime Salt</title>', 'Episode 1'), false);

const playerId = '0123456789abcdef0123456789abcdef';
const validPlayer = `<iframe src="https://ravok.buzz/video/${playerId}"></iframe>`;
assert.equal(new URL(findPlayer(validPlayer)).origin, 'https://ravok.buzz');
assert.equal(findPlayer(`<iframe src="https://ravok.buzz.evil.example/video/${playerId}"></iframe>`), null);
assert.equal(findPlayer(`<iframe src="http://127.0.0.1/video/${playerId}"></iframe>`), null);
assert.equal(findPlayer(`<iframe src="https://ravok.buzz/video/${playerId}?next=1"></iframe>`), null);
assert.equal(findPlayer(`<iframe src="https://user@ravok.buzz/video/${playerId}"></iframe>`), null);

const pageHtml = `<html><head><title>Enter: Naruto Uzumaki! - Anime Salt</title></head><body>${validPlayer}</body></html>`;
const meta = {
  rawTitle: 'Naruto',
  episodeName: 'Enter: Naruto Uzumaki!',
  originalLanguage: 'ja',
  genres: ['Animation'],
};
let pageCalls = 0;
let playerCalls = 0;
const adapter = createAnimesaltResearchAdapter({
  fetchPage: async (url) => {
    pageCalls++;
    assert.equal(url, `${ANIMESALT_SITE_ORIGIN}/episode/naruto-1x1/`);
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
assert.equal(valid.candidates[0].audioLang, undefined, 'languages must come from real manifest evidence');
assert.equal(pageCalls, 1);
assert.equal(playerCalls, 1);

const beforeRejected = { pageCalls, playerCalls };
const wrongIdentity = await adapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1,
  resolveMetaFallback: async () => ({ ...meta, episodeName: 'My Name is Konohamaru' }),
});
assert.deepEqual(wrongIdentity.candidates, []);
assert.equal(pageCalls, beforeRejected.pageCalls + 1);
assert.equal(playerCalls, beforeRejected.playerCalls, 'an unconfirmed episode must not contact the player API');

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
]) {
  const result = await adapter.resolve({ ...invalid, resolveMetaFallback: async () => meta });
  assert.deepEqual(result.candidates, []);
}

const unsafeAdapter = createAnimesaltResearchAdapter({
  fetchPage: async () => ({ status: 200, text: pageHtml }),
  fetchImpl: async () => Response.json({ videoSource: 'http://127.0.0.1/private.m3u8' }),
});
const unsafe = await unsafeAdapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1,
  resolveMetaFallback: async () => meta,
});
assert.deepEqual(unsafe.candidates, [], 'private-network manifest targets must be rejected');

console.log('✓ AnimeSalt research contract: exact identity, strict player origin, SSRF rejection, four-source manifest unchanged');
