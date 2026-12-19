import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';
import {
  createMultimoviesAdapter,
  multimoviesCandidates,
  MULTIMOVIES_SOURCE_ID,
} from '../../dist/backend/sources/multimovies.js';
import {
  getStreams as getMultimoviesProviderStreams,
  mergeMissingKnownExtractors,
} from '../../dist/backend/sources/multimovies-provider.js';

const expectedIds = ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7', 'source-8'];
assert.deepEqual(approvedSourceIds(), expectedIds);
assert.deepEqual(APPROVED_SOURCES.map(source => source.id), expectedIds);
assert.equal(MULTIMOVIES_SOURCE_ID, 'source-2');
assert.equal(APPROVED_SOURCES[1].envFlag, 'ELFURA_MULTIMOVIES_ENABLED');
assert.equal(APPROVED_SOURCES[1].website.name, 'MultiMovies (NAMA)');
assert.equal(APPROVED_SOURCES[1].website.url, 'https://multimovies.wtf');
assert.deepEqual(APPROVED_SOURCES.slice(2).map(source => source.id), ['source-3', 'source-4', 'source-5', 'source-6', 'source-7', 'source-8']);

const partialExactServerList = [
  { name: 'Nexus', url: 'https://www.moviesnexus.fun/movie/27205' },
  { name: 'VidBolt', url: 'https://vidbolt.xyz/movie/27205' },
];
const exactIdFallbacks = [
  { name: 'Nexus direct', url: 'https://www.moviesnexus.fun/movie/27205?sv=multi-audio' },
  { name: 'Vidrift', url: 'https://embed.vidrift.net/embed/movie/27205' },
  { name: 'VIDOUT', url: 'https://vidout.pages.dev/movie/27205' },
  { name: 'Filmu', url: 'https://embed.filmu.in/movie/27205' },
  { name: 'VidBolt direct', url: 'https://vidbolt.xyz/movie/27205' },
];
const interstellarIdentity = { type: 'movie', tmdbId: '27205', season: 1, episode: 1 };
assert.deepEqual(
  mergeMissingKnownExtractors(partialExactServerList, exactIdFallbacks, interstellarIdentity).map(server => server.name),
  ['Nexus', 'VidBolt', 'Vidrift', 'VIDOUT', 'Filmu'],
  'a confirmed exact-ID page may advertise a partial server set; fill missing known extractors without duplicating hosts',
);
const nonExactVidoutPage = [
  ...partialExactServerList,
  { name: 'VIDOUT search link', url: 'https://vidout.pages.dev/watch/interstellar' },
];
assert.deepEqual(
  mergeMissingKnownExtractors(nonExactVidoutPage, exactIdFallbacks, interstellarIdentity).map(server => server.name),
  ['Nexus', 'VidBolt', 'VIDOUT search link', 'Vidrift', 'VIDOUT', 'Filmu'],
  'a same-host title/search link does not suppress the provider’s direct TMDB-ID extractor route',
);
const wrongMovieIdServer = [{ name: 'VidBolt other movie', url: 'https://vidbolt.xyz/movie/550' }];
assert.deepEqual(
  mergeMissingKnownExtractors(
    wrongMovieIdServer,
    [{ name: 'VidBolt Interstellar', url: 'https://vidbolt.xyz/movie/27205' }],
    interstellarIdentity,
  ).map(server => server.name),
  ['VidBolt other movie', 'VidBolt Interstellar'],
  'a same-extractor route for another movie ID does not suppress the requested movie route',
);
const narutoEpisodeIdentity = { type: 'tv', tmdbId: '46260', season: 1, episode: 1 };
const wrongEpisodeServer = [{ name: 'VidBolt S1E2', url: 'https://vidbolt.xyz/tv/46260/1/2' }];
const narutoEpisodeFallbacks = [
  { name: 'Nexus S1E1', url: 'https://www.moviesnexus.fun/tv/46260/1/1' },
  { name: 'VidBolt S1E1', url: 'https://vidbolt.xyz/tv/46260/1/1' },
];
assert.deepEqual(
  mergeMissingKnownExtractors(wrongEpisodeServer, narutoEpisodeFallbacks, narutoEpisodeIdentity).map(server => server.name),
  ['VidBolt S1E2', 'Nexus S1E1', 'VidBolt S1E1'],
  'an extractor link for another episode does not suppress the exact requested episode route',
);

const providerSource = await fs.readFile(new URL('../src/sources/multimovies-provider.ts', import.meta.url), 'utf8');
const notice = await fs.readFile(new URL('../../THIRD-PARTY-NOTICES.md', import.meta.url), 'utf8');
assert.match(providerSource, /mayurgj\/nama\/tree\/63298475847880dcc675b98e094212173c7b7a45/);
assert.match(providerSource, /This permission is not represented as an open-source license/);
assert.match(providerSource, /getStreams\(meta, options\)/);
assert.doesNotMatch(providerSource, /TMDB_API_KEY|module\.exports/,
  'the production provider must use Elfura metadata and the compiled ES module export');
assert.match(notice, /mayurgj\/nama/);
assert.match(notice, /63298475847880dcc675b98e094212173c7b7a45/);
assert.match(notice, /not an open-source license/i);

const oldFlag = process.env.ELFURA_MULTIMOVIES_ENABLED;
try {
  delete process.env.ELFURA_MULTIMOVIES_ENABLED;
  assert.equal(createMultimoviesAdapter().enabled(), true, 'Source 2 follows the existing enabled-by-default source convention');
  process.env.ELFURA_MULTIMOVIES_ENABLED = '0';
  assert.equal(createMultimoviesAdapter().enabled(), false, 'the source kill switch works');
} finally {
  if (oldFlag === undefined) delete process.env.ELFURA_MULTIMOVIES_ENABLED;
  else process.env.ELFURA_MULTIMOVIES_ENABLED = oldFlag;
}
assert.equal(createMultimoviesAdapter().discoveryTimeoutMs, 20_000,
  'single-source discovery allows one bounded provider playlist retry to complete');

const rows = [
  {
    type: 'hls',
    url: 'https://cdn.fixture.example/hls/master.m3u8?signature=private',
    name: '1080p | Hindi',
    headers: {
      Referer: 'https://embed.fixture.example/watch/film?token=private',
      Origin: 'https://embed.fixture.example',
      Cookie: 'sid=private',
      Authorization: 'Bearer private',
      'X-Api-Key': 'private',
    },
  },
  {
    type: 'hls',
    url: 'https://cdn.fixture.example/hls/master.m3u8?signature=private',
    name: '720p | English',
  },
  { type: 'hls', url: 'data:application/vnd.apple.mpegurl;base64,SGVsbG8=', name: '1080p | Hindi' },
  { type: 'hls', url: 'http://cdn.fixture.example/master.m3u8', name: '1080p | Hindi' },
  { type: 'hls', url: 'https://user:pass@cdn.fixture.example/master.m3u8', name: '1080p | Hindi' },
  { type: 'hls', url: 'https://127.0.0.1/master.m3u8', name: '1080p | Hindi' },
  { type: 'hls', url: 'https://cdn.fixture.example:8443/master.m3u8', name: '1080p | Hindi' },
  { type: 'dash', url: 'https://cdn.fixture.example/master.mpd', name: '1080p | English' },
  null,
  {
    type: 'hls',
    url: 'https://cdn.fixture.example/hls/multi.m3u8',
    name: '720p | Multi Audio',
  },
  { type: 'mp4', url: 'https://cdn.fixture.example/video.mp4', name: '720p | Tamil' },
];
const parsed = multimoviesCandidates(rows);
assert.equal(parsed.candidates.length, 3, 'only distinct public HTTPS HLS/MP4 references survive');
assert.equal(parsed.candidates[0].type, 'hls');
assert.equal(parsed.candidates[0].quality, '1080p');
assert.equal(parsed.candidates[0].claimedAudioLang, 'hi');
assert.equal(parsed.candidates[0].headers.Referer, 'https://embed.fixture.example/');
assert.doesNotMatch(parsed.candidates[0].headers.Referer, /token|watch/);
assert.equal(parsed.candidates[0].headers.Origin, 'https://embed.fixture.example');
for (const header of ['Cookie', 'Authorization', 'X-Api-Key']) {
  assert.equal(Object.keys(parsed.candidates[0].headers).some(name => name.toLowerCase() === header.toLowerCase()), false,
    `${header} is never copied from provider output`);
}
assert.equal(parsed.candidates[1].claimedAudioLang, undefined, 'multi-audio is not asserted from a provider label');
assert.equal(parsed.candidates[1].audioLayoutHint, 'multi',
  'a provider Multi-Audio label only prioritizes manifest inspection');
assert.equal(parsed.candidates[1].multiAudio, undefined,
  'the source still needs manifest evidence before it is exposed as measured multilingual audio');
const reportedLanguageList = multimoviesCandidates([{
  type: 'hls', url: 'https://cdn.fixture.example/hls/reported-languages.m3u8',
  name: '720p | Hindi, English',
}]).candidates[0];
assert.deepEqual(reportedLanguageList.claimedAudioLangs, ['hi', 'en'],
  'provider-reported language lists remain available for explicitly marked source-row hints');
assert.equal(reportedLanguageList.availableAudioLangs, undefined);
assert.equal(reportedLanguageList.multiAudio, undefined,
  'multiple provider claims do not become measured/native tracks; the report list feeds source-level choices');
assert.equal(parsed.candidates[2].type, 'mp4');
assert.equal(parsed.candidates[2].probeMp4Audio, true);
assert.equal(parsed.rejected.duplicate, 1);
assert(parsed.rejected.invalid >= 7, 'unsafe protocols, hosts, ports, types, and rows are rejected');
assert.doesNotMatch(parsed.candidates[0].key, /signature|cdn\.fixture/);
assert.doesNotMatch(parsed.candidates[0].fingerprint, /signature/);

const movieMeta = {
  rawTitle: 'Your Name',
  originalTitle: 'Kimi no Na wa.',
  year: '2016',
  originalLanguage: 'ja',
  releaseDate: '2016-08-26',
  seasons: [],
};
let capturedMeta;
let liveFetchCalls = 0;
const observedUpstreamResponses = [];
const productionShapeAdapter = createMultimoviesAdapter({
  enabled: () => true,
  onResponse: (url, method, status) => observedUpstreamResponses.push({ url, method, status }),
  fetchImpl: async (input, init) => {
    liveFetchCalls += 1;
    assert.equal(String(input), 'https://catalog.fixture.example/search');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    return Response.json({ ok: true });
  },
  getStreams: async (meta, options) => {
    capturedMeta = meta;
    assert.equal(typeof options.fetchImpl, 'function', 'provider traffic is routed through the bounded fetch wrapper');
    const response = await options.fetchImpl('https://catalog.fixture.example/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tmdbId: meta.tmdbId }),
    });
    assert.deepEqual(await response.json(), { ok: true });
    return [rows[0]];
  },
});
const movieResult = await productionShapeAdapter.resolve({
  type: 'movie',
  tmdbId: '372058',
  resolveMetaFallback: async () => movieMeta,
  diag: [],
});
assert.equal(capturedMeta.type, 'movie');
assert.equal(capturedMeta.tmdbId, '372058');
assert.equal(capturedMeta.title, 'Your Name');
assert.equal(capturedMeta.original, 'Kimi no Na wa.');
assert.equal(capturedMeta.year, '2016');
assert.equal(movieResult.candidates.length, 1);
assert.equal(movieResult.metaHint.title, 'Your Name');
assert.equal(liveFetchCalls, 1);
assert.deepEqual(observedUpstreamResponses, [{
  url: 'https://catalog.fixture.example/search', method: 'POST', status: 200,
}], 'the live qualification hook observes real response statuses without capturing bodies');

async function qualifyVidboltMp4Fixture({ type, tmdbId, title, year, season, episode, searchResult, sources }) {
  const resolvedIdentities = [];
  const watchUrl = type === 'movie'
    ? `https://vidbolt.xyz/movie/${tmdbId}`
    : `https://vidbolt.xyz/tv/${tmdbId}/${season}/${episode}`;
  const watchConfig = `const watchConfig = ${JSON.stringify({ initialServers: [{ name: 'VidBolt', url: watchUrl }] })};`;
  const fetchFixture = async input => {
    const url = new URL(String(input));
    if (url.href === 'https://multimovies.wtf/') {
      return new Response('<a href="https://m1.multimovies.courses" class="cta-primary">Watch</a>');
    }
    if (url.origin === 'https://m1.multimovies.courses' && url.pathname === '/api/search') {
      return Response.json(searchResult);
    }
    if (url.origin === 'https://m1.multimovies.courses') {
      if (type === 'tv' && url.pathname === `/tv/${tmdbId}`) return new Response('');
      if (url.pathname === (type === 'movie'
        ? `/movie/${tmdbId}`
        : `/tv/${tmdbId}/season/${season}/episode/${episode}`)) {
        return new Response(watchConfig);
      }
    }
    if (url.origin === 'https://vidbolt.xyz' && url.pathname === '/api/resolve') {
      resolvedIdentities.push({
        type: url.searchParams.get('type'),
        id: url.searchParams.get('id'),
        season: url.searchParams.get('season'),
        episode: url.searchParams.get('episode'),
      });
      return Response.json({ stream: { sources } });
    }
    throw new Error(`Unexpected Source 2 fixture request: ${url.origin}${url.pathname}`);
  };
  const adapter = createMultimoviesAdapter({
    enabled: () => true,
    fetchImpl: fetchFixture,
    // Keep optional wreq-js browser traffic behind the fixture's injected fetch;
    // otherwise network-enabled CI runners can leak live Vidrift streams into this offline test.
    getStreams: (meta, options) => getMultimoviesProviderStreams(meta, { ...options, browserFetch: null }),
  });
  const result = await adapter.resolve({
    type,
    tmdbId,
    ...(type === 'tv' ? { season, episode } : {}),
    resolveMetaFallback: async () => ({
      rawTitle: title,
      originalTitle: title,
      year,
      originalLanguage: 'ja',
      seasons: [],
    }),
  });
  assert.deepEqual(resolvedIdentities, [{
    type,
    id: tmdbId,
    season: type === 'tv' ? String(season) : null,
    episode: type === 'tv' ? String(episode) : null,
  }], `${title}: the provider requests the exact movie or episode from VidBolt`);
  assert(result.candidates.length > 0, `${title}: VidBolt MP4-only payloads must produce Source 2 candidates`);
  assert(result.candidates.every(candidate => candidate.type === 'mp4'), `${title}: MP4 fallback retains direct-stream type`);
  assert.deepEqual(
    result.candidates.map(candidate => candidate.headers?.Referer ?? null),
    result.candidates.map(() => 'https://vidbolt.xyz/'),
    `${title}: MP4 fallback keeps only the sanitized VidBolt referer`,
  );
  return result;
}

const yourNameMp4Result = await qualifyVidboltMp4Fixture({
  type: 'movie',
  tmdbId: '372058',
  title: 'Your Name',
  year: '2016',
  searchResult: {
    movies: [{ type: 'movie', title: 'Your Name', year: '2016', url: '/movie/372058' }],
    tv_shows: [],
  },
  sources: [
    { kind: 'mp4', language: 'Japanese', quality: '1080p', url: 'https://cdn.fixture.example/your-name-ja-1080.mp4' },
    { kind: 'mp4', language: 'English', quality: '720p', url: 'https://cdn.fixture.example/your-name-en-720.mp4' },
  ],
});
assert.deepEqual(yourNameMp4Result.candidates.map(candidate => [candidate.quality, candidate.claimedAudioLang]), [
  ['1080p', 'ja'], ['720p', 'en'],
], 'Your Name fixture preserves VidBolt MP4 quality and language metadata');

const narutoMp4Result = await qualifyVidboltMp4Fixture({
  type: 'tv',
  tmdbId: '46260',
  title: 'Naruto',
  year: '2002',
  season: 1,
  episode: 1,
  searchResult: {
    movies: [],
    tv_shows: [{ type: 'tv', title: 'Naruto', year: '2002', url: '/tv/46260' }],
  },
  sources: [
    { kind: 'mp4', language: 'Japanese', quality: '1080p', url: 'https://cdn.fixture.example/naruto-ja-1080.mp4' },
    { kind: 'mp4', language: 'Tamil', quality: '720p', url: 'https://cdn.fixture.example/naruto-ta-720.mp4' },
  ],
});
assert.deepEqual(narutoMp4Result.candidates.map(candidate => [candidate.quality, candidate.claimedAudioLang]), [
  ['1080p', 'ja'], ['720p', 'ta'],
], 'Naruto episode fixture preserves VidBolt MP4 quality and language metadata');

let episodeMeta;
const tvAdapter = createMultimoviesAdapter({
  enabled: () => true,
  getStreams: async meta => {
    episodeMeta = meta;
    return [];
  },
});
const tvResult = await tvAdapter.resolve({
  type: 'tv',
  tmdbId: '289517',
  season: 2,
  episode: 3,
  resolveMetaFallback: async () => ({
    rawTitle: 'Dead-End Job',
    originalTitle: 'Dead-End Job',
    year: '2024',
    originalLanguage: 'en',
    episodeName: 'Pilot',
    seasons: [
      { seasonNumber: 1, episodeCount: 10 },
      { seasonNumber: 2, episodeCount: 8 },
    ],
  }),
});
assert.deepEqual({
  type: episodeMeta.type,
  tmdbId: episodeMeta.tmdbId,
  season: episodeMeta.season,
  episode: episodeMeta.episode,
  absEpisode: episodeMeta.absEpisode,
  episodeName: episodeMeta.episodeName,
}, {
  type: 'tv', tmdbId: '289517', season: 2, episode: 3, absEpisode: 13, episodeName: 'Pilot',
});
assert.deepEqual(tvResult.candidates, []);

let invalidQueryProviderCalls = 0;
const invalidAdapter = createMultimoviesAdapter({
  enabled: () => true,
  getStreams: async () => { invalidQueryProviderCalls += 1; return []; },
});
await invalidAdapter.resolve({ type: 'movie', tmdbId: 'https://invalid.example/' });
assert.equal(invalidQueryProviderCalls, 0, 'invalid identities never reach upstream code');

const originalTitle = await import('node:fs/promises').then(module => module.readFile(
  new URL('../../README.md', import.meta.url), 'utf8',
));
assert.match(originalTitle, /Source 2[\s\S]*passed the sampled live movie\/TV identity and full-relay media-byte gates/i);

console.log('✓ Source 2 manifest, attribution, metadata handoff, candidate safety, and default/kill-switch contracts');
