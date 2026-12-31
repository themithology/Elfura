import assert from 'node:assert/strict';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';
import { createVidriftAdapter, vidriftCandidates } from '../../dist/backend/sources/vidrift.js';

assert.deepEqual(approvedSourceIds(), ['source-3', 'source-9']);
assert.deepEqual(APPROVED_SOURCES.map(source => source.website.name), ['Nxsha', 'VidRift']);
assert.equal(APPROVED_SOURCES.find(source => source.id === 'source-9')?.envFlag, 'ELFURA_VIDRIFT_ENABLED');

const parsed = vidriftCandidates({ meta: {
  evionUrl: 'https://media.example.test/episode/master.m3u8',
  orionStreams: [
    { url: 'https://media.example.test/hindi.mp4?sig=ok', type: 'mp4', name: 'Orion · Hindi' },
    { url: 'https://media.example.test/hindi.mp4?sig=ok', type: 'mp4', name: 'duplicate' },
    { url: 'https://media.example.test/page', type: 'html', name: 'not media' },
    { url: 'http://media.example.test/plain.m3u8', type: 'hls', name: 'insecure' },
    { url: 'http://127.0.0.1/master.m3u8', type: 'hls', name: 'loopback' },
    { url: 'https://media.example.test/no-type', type: 'unknown', name: 'unknown' },
  ],
} });
assert.equal(parsed.length, 2, 'only unique public HTTPS HLS/MP4 rows survive');
assert.equal(parsed[0].type, 'hls');
assert.equal(parsed[1].type, 'mp4');
assert.equal(parsed[1].claimedAudioLang, 'hi', 'provider label is recorded only as a claim');
assert.equal(parsed[1].audioLabel, 'Hindi');
assert.equal(parsed.every(candidate => candidate.headers.Referer === 'https://embed.vidrift.net/'), true);

let seenUrl = '';
const movieAdapter = createVidriftAdapter({
  enabled: () => true,
  fetchImpl: async (url, init) => {
    seenUrl = String(url);
    assert.equal(init.method, 'GET');
    assert.equal(new Headers(init.headers).get('referer'), 'https://vidrift.net/');
    return new Response(JSON.stringify({ meta: {
      orionStreams: [{ url: 'https://cdn.example.test/movie/master.m3u8', type: 'hls', name: 'Orion · English' }],
    } }), { status: 200, headers: { 'content-type': 'application/json' } });
  },
});
const movie = await movieAdapter.resolve({ type: 'movie', tmdbId: '27205' });
assert.equal(seenUrl, 'https://embed.vidrift.net/api/boot/movie/27205');
assert.equal(movie.candidates.length, 1);
assert.equal(movie.candidates[0].claimedAudioLang, 'en');

let tvUrl = '';
const tvAdapter = createVidriftAdapter({
  enabled: () => true,
  fetchImpl: async url => {
    tvUrl = String(url);
    return new Response(JSON.stringify({ meta: { evionUrl: 'https://cdn.example.test/tv/master.m3u8' } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  },
});
const tv = await tvAdapter.resolve({ type: 'tv', tmdbId: '84773', season: 1, episode: 1 });
assert.equal(tvUrl, 'https://embed.vidrift.net/api/boot/tv/84773/1/1');
assert.equal(tv.candidates[0].type, 'hls');

let calls429 = 0;
const rejectedAdapter = createVidriftAdapter({
  enabled: () => true,
  fetchImpl: async () => { calls429++; return new Response('rate limited', { status: 429 }); },
});
const rejectedDiag = [];
const rejected = await rejectedAdapter.resolve({ type: 'movie', tmdbId: '550', diag: rejectedDiag });
assert.deepEqual(rejected.candidates, []);
assert.equal(calls429, 1, '429 is not retried');
assert.equal(rejectedDiag[0].status, 'rate-limited');

const disabled = createVidriftAdapter({ enabled: () => false, fetchImpl: async () => { throw new Error('must not fetch'); } });
assert.deepEqual((await disabled.resolve({ type: 'movie', tmdbId: '550' })).candidates, []);

console.log('VidRift source contract: TMDB boot routes, safe direct-media parsing, language claims, kill switch, and no retry on 429');
