import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { createCastleAdapter } from '../../dist/backend/sources/castle.js';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';

const KEY_B64 = Buffer.from('ABCDEFGHIJKLMNOP').toString('base64');
const key = Buffer.from('ABCDEFGHIJKLMNOP');
function encryptedJson(value) {
  const cipher = createCipheriv('aes-128-cbc', key, key);
  return Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]).toString('base64');
}
const hls = (name) => `https://cdn.cloudflare.com/castle/${name}.m3u8`;
const requests = [];
const fetchImpl = async (input, init = {}) => {
  const url = new URL(String(input));
  requests.push({ url, init });
  if (url.pathname === '/v0.1/system/getSecurityKey/1') {
    return Response.json({ code: 200, data: KEY_B64 });
  }
  if (url.pathname === '/film-api/v1.1.0/movie/searchByKeyword') {
    assert.equal(url.searchParams.get('keyword'), 'The Example 1999');
    return new Response(encryptedJson({ data: { rows: [
      { id: 'wrong-year', title: 'The Example', year: 2001, mediaType: 'movie' },
      { id: 'movie-42', title: 'The Example', year: 1999, mediaType: 'movie' },
      { id: 'wrong-type', title: 'The Example', year: 1999, mediaType: 'tv' },
    ] } }), { status: 200 });
  }
  if (url.pathname === '/film-api/v1.9.9/movie') {
    assert.equal(url.searchParams.get('movieId'), 'movie-42');
    return new Response(encryptedJson({ data: { episodes: [
      { id: 'episode-42', number: 1, tracks: [
        { languageId: 'hi-id', languageName: 'Hindi', existIndividualVideo: true },
        { languageId: 'ta-id', languageName: 'Tamil', existIndividualVideo: true },
        { languageId: 'ml-id', languageName: 'Malayalam', existIndividualVideo: false },
      ] },
    ] } }), { status: 200 });
  }
  if (url.pathname === '/film-api/v2.0.1/movie/getVideo2') {
    const body = JSON.parse(init.body);
    assert.equal(body.movieId, 'movie-42');
    assert.equal(body.episodeId, 'episode-42');
    const lang = body.languageId;
    assert(lang === 'hi-id' || lang === 'ta-id');
    return new Response(encryptedJson({ data: {
      videoUrl: hls(lang),
      videos: [{ url: hls(lang), resolutionDescription: 'FHD 1080p' }],
    } }), { status: 200 });
  }
  throw new Error(`unexpected Castle request ${url.pathname}`);
};

const source8 = APPROVED_SOURCES.find(source => source.id === 'source-8');
assert(source8, 'Castle is registered as Source 8');
assert.deepEqual(approvedSourceIds(), [
  'source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7', 'source-8',
]);
assert.equal(source8.envFlag, 'ELFURA_CASTLE_ENABLED');
assert.equal(source8.healthVersion, 'castle-tmdb-hls-v1');

const adapter = createCastleAdapter({ fetchImpl, enabled: () => true });
const diagnostics = [];
const result = await adapter.resolve({
  type: 'movie', tmdbId: '12345', title: 'The Example', year: '1999', diag: diagnostics,
});
assert.equal(result.candidates.length, 2);
assert.deepEqual(result.candidates.map(candidate => candidate.claimedAudioLang), ['hi', 'ta']);
assert.deepEqual(result.candidates.map(candidate => candidate.quality), ['1080p', '1080p']);
assert(result.candidates.every(candidate => candidate.type === 'hls'));
assert(result.candidates.every(candidate => candidate.headers.Referer === 'https://api.hlowb.com/'));
assert(result.candidates.every(candidate => !candidate.availableAudioLangs && !candidate.multiAudio),
  'Castle track labels remain unverified hints, never measured language evidence');
assert.equal(requests.filter(request => request.url.pathname === '/film-api/v2.0.1/movie/getVideo2').length, 2);
assert.equal(diagnostics.at(-1).status, 'candidates');

const tvRequests = [];
let seasonDetailRequests = 0;
const tvFetch = async (input, init = {}) => {
  const url = new URL(String(input));
  tvRequests.push({ url, init });
  if (url.pathname === '/v0.1/system/getSecurityKey/1') return Response.json({ code: 200, data: KEY_B64 });
  if (url.pathname === '/film-api/v1.1.0/movie/searchByKeyword') {
    assert.equal(url.searchParams.get('keyword'), 'The Example Show 2020');
    return new Response(encryptedJson({ data: { rows: [
      { id: 'show-1', title: 'The Example Show', year: 2020, mediaType: 'tv' },
    ] } }), { status: 200 });
  }
  if (url.pathname === '/film-api/v1.9.9/movie') {
    if (url.searchParams.get('movieId') === 'show-1') {
      return new Response(encryptedJson({ data: { seasons: [
        { number: 1, movieId: 'season-1' }, { number: 2, movieId: 'season-2' },
      ] } }), { status: 200 });
    }
    assert.equal(url.searchParams.get('movieId'), 'season-2');
    seasonDetailRequests++;
    if (seasonDetailRequests === 1) {
      return new Response(encryptedJson({ code: 500, msg: 'temporary failure' }), { status: 200 });
    }
    return new Response(encryptedJson({ data: { episodes: [
      { id: 's2e3', number: 3, tracks: [
        { languageId: 'te-id', languageName: 'Telugu', existIndividualVideo: true },
      ] },
      { id: 's2e4', number: 4, tracks: [
        { languageId: 'ml-id', languageName: 'Malayalam', existIndividualVideo: true },
      ] },
    ] } }), { status: 200 });
  }
  if (url.pathname === '/film-api/v2.0.1/movie/getVideo2') {
    const body = JSON.parse(init.body);
    assert.equal(body.movieId, 'season-2', 'TV playback uses the selected Castle season id');
    assert.equal(body.episodeId, 's2e4', 'TV playback uses the requested episode id');
    assert.equal(body.languageId, 'ml-id');
    return new Response(encryptedJson({ data: { videoUrl: hls('tv-ml') } }), { status: 200 });
  }
  throw new Error(`unexpected Castle TV request ${url.pathname}`);
};
const tvAdapter = createCastleAdapter({ fetchImpl: tvFetch, enabled: () => true });
const tvResult = await tvAdapter.resolve({
  type: 'tv', tmdbId: '5678', title: 'The Example Show', year: '2020', season: 2, episode: 4,
});
assert.equal(tvResult.candidates.length, 1);
assert.equal(tvResult.candidates[0].claimedAudioLang, 'ml');
assert.equal(tvRequests.filter(request => request.url.pathname === '/film-api/v1.9.9/movie').length, 3,
  'a transient error on a selected season detail request is retried once');

let transientDetailRequests = 0;
const transientDetails = createCastleAdapter({
  enabled: () => true,
  fetchImpl: async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/v0.1/system/getSecurityKey/1') return Response.json({ code: 200, data: KEY_B64 });
    if (url.pathname === '/film-api/v1.1.0/movie/searchByKeyword') {
      return new Response(encryptedJson({ data: { rows: [
        { id: 'one-piece', title: 'One Piece', year: 1999, mediaType: 'tv' },
      ] } }), { status: 200 });
    }
    if (url.pathname === '/film-api/v1.9.9/movie') {
      transientDetailRequests++;
      if (transientDetailRequests === 1) return new Response(encryptedJson({ code: 500, msg: 'temporary failure' }), { status: 200 });
      return new Response(encryptedJson({ data: { episodes: [
        { id: 'one-piece-s1e1', number: 1, tracks: [
          { languageId: 'en-id', languageName: 'English', existIndividualVideo: true },
        ] },
      ] } }), { status: 200 });
    }
    if (url.pathname === '/film-api/v2.0.1/movie/getVideo2') {
      return new Response(encryptedJson({ data: { videoUrl: hls('one-piece-s1e1') } }), { status: 200 });
    }
    throw new Error(`unexpected Castle transient retry request ${url.pathname}`);
  },
});
const transientResult = await transientDetails.resolve({ type: 'tv', tmdbId: '37854', title: 'One Piece', year: '1999', season: 1, episode: 1 });
assert.equal(transientDetailRequests, 2, 'a transient Castle detail API error is retried once');
assert.equal(transientResult.candidates.length, 1, 'the successful retry may resolve its episode');

const rejectedDetailsDiag = [];
const rejectedDetails = createCastleAdapter({
  enabled: () => true,
  fetchImpl: async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/v0.1/system/getSecurityKey/1') return Response.json({ code: 200, data: KEY_B64 });
    if (url.pathname === '/film-api/v1.1.0/movie/searchByKeyword') {
      return new Response(encryptedJson({ data: { rows: [
        { id: 'one-piece', title: 'One Piece', year: 1999, mediaType: 'tv' },
      ] } }), { status: 200 });
    }
    if (url.pathname === '/film-api/v1.9.9/movie') {
      return new Response(encryptedJson({ code: 404, msg: 'not found' }), { status: 200 });
    }
    throw new Error(`unexpected Castle rejection request ${url.pathname}`);
  },
});
const rejectedResult = await rejectedDetails.resolve({
  type: 'tv', tmdbId: '37854', title: 'One Piece', year: '1999', season: 1, episode: 1, diag: rejectedDetailsDiag,
});
assert.equal(rejectedResult.candidates.length, 0);
assert.equal(rejectedDetailsDiag.at(-1).status, 'api-rejected', 'provider detail errors are not mislabeled as missing episodes');
assert.equal(rejectedDetailsDiag.at(-1).detail, 'provider-code=404;message-class=not-found');

const noMatch = createCastleAdapter({
  enabled: () => true,
  fetchImpl: async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/v0.1/system/getSecurityKey/1') return Response.json({ code: 200, data: KEY_B64 });
    if (url.pathname === '/film-api/v1.1.0/movie/searchByKeyword') {
      return new Response(encryptedJson({ data: { rows: [{ id: 'wrong', title: 'The Example II', year: 1999 }] } }), { status: 200 });
    }
    throw new Error(`must not request details for a non-exact match: ${url.pathname}`);
  },
});
const mismatch = await noMatch.resolve({ type: 'movie', tmdbId: '12345', title: 'The Example', year: '1999' });
assert.equal(mismatch.candidates.length, 0);

const unsafeMedia = createCastleAdapter({
  enabled: () => true,
  fetchImpl: async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/v0.1/system/getSecurityKey/1') return Response.json({ code: 200, data: KEY_B64 });
    if (url.pathname === '/film-api/v1.1.0/movie/searchByKeyword') {
      return new Response(encryptedJson({ data: { rows: [
        { id: 'movie-42', title: 'The Example', year: 1999, mediaType: 'movie' },
      ] } }), { status: 200 });
    }
    if (url.pathname === '/film-api/v1.9.9/movie') {
      return new Response(encryptedJson({ data: { episodes: [
        { id: 'episode-42', tracks: [{ languageId: 'en-id', existIndividualVideo: true }] },
      ] } }), { status: 200 });
    }
    if (url.pathname === '/film-api/v2.0.1/movie/getVideo2') {
      return new Response(encryptedJson({ data: { videoUrl: 'https://127.0.0.1/private.m3u8' } }), { status: 200 });
    }
    throw new Error(`unexpected unsafe Castle request ${url.pathname}`);
  },
});
const unsafeResult = await unsafeMedia.resolve({ type: 'movie', tmdbId: '12345', title: 'The Example', year: '1999' });
assert.equal(unsafeResult.candidates.length, 0, 'private and loopback media origins are never returned');

const disabled = createCastleAdapter({ enabled: () => false, fetchImpl });
const disabledResult = await disabled.resolve({ type: 'movie', tmdbId: '12345', title: 'The Example', year: '1999' });
assert.equal(disabledResult.candidates.length, 0);
const originalFlag = process.env.ELFURA_CASTLE_ENABLED;
try {
  delete process.env.ELFURA_CASTLE_ENABLED;
  assert.equal(createCastleAdapter().enabled(), true, 'Source 8 is enabled unless its kill switch is set');
  process.env.ELFURA_CASTLE_ENABLED = '0';
  assert.equal(createCastleAdapter().enabled(), false, 'Source 8 has an operator kill switch');
} finally {
  if (originalFlag === undefined) delete process.env.ELFURA_CASTLE_ENABLED;
  else process.env.ELFURA_CASTLE_ENABLED = originalFlag;
}
console.log('Castle source contract passed');
