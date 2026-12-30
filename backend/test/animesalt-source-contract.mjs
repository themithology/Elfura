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
  createAnimesaltAdapter,
} from '../../dist/backend/sources/animesalt.js';
import {
  ANIME_ID_MAPPING_ORIGIN,
  ANIME_ID_MAPPING_PATH,
  animeApiAniListCandidates,
  animeSaltEpisodeRouteFromAniList,
  createAnimeSaltAniListResolver,
  parseAnimeApiTsvCrosswalk,
  uniqueAnimeApiAniListId,
} from '../../dist/backend/sources/animesalt-identity.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { fetchTmdbMetadata } from '../../dist/backend/tmdb.js';

const EXPECTED_SOURCE_IDS = ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7', 'source-8'];
assert.deepEqual(approvedSourceIds(), EXPECTED_SOURCE_IDS);
assert.equal(APPROVED_SOURCES.length, 8);
const animeSaltEntry = APPROVED_SOURCES.find((source) => source.id === ANIMESALT_SOURCE_ID);
assert.equal(animeSaltEntry.envFlag, 'ELFURA_ANIMESALT_ENABLED');
assert.equal(animeSaltEntry.website.name, 'AnimeSalt', 'the name is operator-only website metadata');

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

assert.equal(ANIME_ID_MAPPING_ORIGIN, 'https://animeapi.my.id');
assert.equal(ANIME_ID_MAPPING_PATH, '/animeapi.tsv');
const crosswalkTsv = [
  'title\tanilist\tthemoviedb\tthemoviedb_season_id\tthemoviedb_type',
  '\"Naruto\tTV\"\t20\t46260\t54573\ttv',
  'Naruto duplicate row\t20\t46260\t54573\ttv',
  'Jujutsu Kaisen\t113415\t95479\t135856\ttv',
  'Jujutsu Kaisen later arc\t209895\t95479\t135856\ttv',
  'Jujutsu Kaisen season two\t145064\t95479\t\ttv',
  'Naruto movie\t20\t46260\t99999\tmovie',
].join('\r\n') + '\r\n';
const crosswalk = parseAnimeApiTsvCrosswalk(crosswalkTsv);
assert(crosswalk, 'the complete TSV fixture should produce a crosswalk index');
assert.equal(uniqueAnimeApiAniListId(crosswalk, '46260', 54573), '20');
assert.equal(uniqueAnimeApiAniListId(crosswalk, '46260'), '20');
assert.deepEqual(animeApiAniListCandidates(crosswalk, '95479', 135856), ['113415', '209895']);
assert.equal(uniqueAnimeApiAniListId(crosswalk, '95479', 135856), null,
  'all exact TMDB-season matches must be considered; never accept the API first row');
assert.equal(uniqueAnimeApiAniListId(crosswalk, '95479', 135857), null,
  'an unlisted season falls back only to the still-ambiguous series identity');
assert.deepEqual(animeApiAniListCandidates(crosswalk, '99999'), []);
assert.equal(parseAnimeApiTsvCrosswalk('title\tanilist\tthemoviedb\tthemoviedb_season_id\tthemoviedb_type'), null,
  'a header-only or malformed feed is not a usable mapping');

let mappingFetchCalls = 0;
const offlineAniListResolver = createAnimeSaltAniListResolver(async (input, init) => {
  mappingFetchCalls++;
  const url = new URL(String(input));
  assert.equal(url.origin, ANIME_ID_MAPPING_ORIGIN);
  assert.equal(url.pathname, ANIME_ID_MAPPING_PATH);
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'error');
  assert(init.signal instanceof AbortSignal);
  assert.match(init.headers['User-Agent'], /^Elfura\//);
  return new Response(crosswalkTsv, { headers: { 'content-type': 'text/tab-separated-values' } });
});
assert.equal(await offlineAniListResolver('46260', 54573), '20');
assert.equal(await offlineAniListResolver('95479', 135856), null,
  'the runtime resolver fails closed on the ambiguous Jujutsu Kaisen TMDB season');
assert.equal(mappingFetchCalls, 1, 'the full crosswalk feed is cached across lookup requests');
assert.deepEqual(animeSaltEpisodeRouteFromAniList('20', 1), {
  anilistId: '20', saltId: 'naruto', season: 1, episode: 1, slug: 'naruto-1x1',
});
assert.deepEqual(animeSaltEpisodeRouteFromAniList('20', 58), {
  anilistId: '20', saltId: 'naruto', season: 2, episode: 58, slug: 'naruto-2x58',
}, 'AniList media ID 20 and its episode number map to the matching AnimeSalt route');
assert.deepEqual(animeSaltEpisodeRouteFromAniList('145064', 1), {
  anilistId: '145064', saltId: 'jujutsu-kaisen', season: 2, episode: 1, slug: 'jujutsu-kaisen-2x1',
}, 'AniList media ID 145064 episode one maps to AnimeSalt season two episode one');
assert.deepEqual(animeSaltEpisodeRouteFromAniList('145064', 2), {
  anilistId: '145064', saltId: 'jujutsu-kaisen', season: 2, episode: 2, slug: 'jujutsu-kaisen-2x2',
}, 'the AniList media episode selects the mapped AnimeSalt episode');
assert.deepEqual(animeSaltEpisodeRouteFromAniList('145064', 7), {
  anilistId: '145064', saltId: 'jujutsu-kaisen', season: 2, episode: 7, slug: 'jujutsu-kaisen-2x7',
}, 'route search depends only on the AniList ID and AniList episode');
assert.equal(animeSaltEpisodeRouteFromAniList('11359', 1), null,
  'an episode before a mapping start threshold is unsupported, not routed to the latest mapped season');
assert.deepEqual(animeSaltEpisodeRouteFromAniList('11359', 98), {
  anilistId: '11359', saltId: 'dragon-ball-z-kai', season: 4, episode: 98, slug: 'dragon-ball-z-kai-4x98',
});
assert.deepEqual(animeSaltEpisodeRouteFromAniList('966', 53), {
  anilistId: '966', saltId: 'shinchan', season: 2, episode: 1, slug: 'shinchan-2x1',
}, 'episode offsets translate the AniList episode to a local AnimeSalt episode');
assert.equal(animeSaltEpisodeRouteFromAniList('145064', 0), null, 'invalid AniList episode numbers do not form routes');
assert.equal(animeSaltEpisodeRouteFromAniList('999999999', 1), null, 'unknown AniList identities do not become guessed slugs');
assert.equal(animeSaltEpisodeRouteFromAniList('1119', 1), null,
  'the bundled AnimeSalt map also fails closed when one AniList identity has ambiguous movie routes');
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
  rawTitle: 'Display title that does not match the AnimeSalt route',
  originalTitle: 'Original title that does not match the AnimeSalt route',
  episodeName: 'Enter: Naruto Uzumaki!',
  originalLanguage: 'ja',
  genres: ['Animation'],
  seasons: [{ seasonNumber: 1, episodeCount: 220, tmdbSeasonId: 54573 }],
};

// TMDB's stable internal season ID is retained for an exact season-scoped
// identity crosswalk. Display titles never construct an AnimeSalt route.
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
        seasons: [{ id: 54573, season_number: 1, name: 'Season 1', episode_count: 220 }],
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
  assert.equal(tmdbMeta.seasons?.[0].tmdbSeasonId, 54573, 'the TMDB season ID survives metadata parsing');
} finally {
  globalThis.fetch = originalFetch;
  if (previousDisableFallback === undefined) delete process.env.TMDB_DISABLE_FALLBACK;
  else process.env.TMDB_DISABLE_FALLBACK = previousDisableFallback;
}

let pageCalls = 0;
let playerCalls = 0;
let identityCalls = 0;
const adapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async (url, signal) => {
    pageCalls++;
    assert.equal(url, `${ANIMESALT_SITE_ORIGIN}/episode/naruto-1x1/`);
    assert(signal instanceof AbortSignal);
    return { status: 200, text: pageHtml };
  },
  fetchImpl: async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === ANIME_ID_MAPPING_ORIGIN) {
      identityCalls++;
      assert.equal(url.pathname, ANIME_ID_MAPPING_PATH);
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.match(init.headers['User-Agent'], /^Elfura\//);
      return new Response(crosswalkTsv, { headers: { 'content-type': 'text/tab-separated-values' } });
    }
    playerCalls++;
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
assert.equal(identityCalls, 1, 'the adapter reads one complete crosswalk and resolves the exact TMDB season ID');

let ambiguousPageCalls = 0;
let ambiguousPlayerCalls = 0;
const ambiguousAdapter = createAnimesaltAdapter({
  enabled: () => true,
  resolveAniListIdentity: async () => null,
  fetchPage: async () => { ambiguousPageCalls++; throw new Error('ambiguous identity must not reach catalogue'); },
  fetchImpl: async () => { ambiguousPlayerCalls++; throw new Error('ambiguous identity must not reach player API'); },
});
const ambiguousResult = await ambiguousAdapter.resolve({
  type: 'tv', tmdbId: '95479', season: 2, episode: 1,
  resolveMetaFallback: async () => ({
    ...meta,
    episodeName: 'Season Two Episode Fixture',
    seasons: [
      { seasonNumber: 1, episodeCount: 24, tmdbSeasonId: 135856 },
      { seasonNumber: 2, episodeCount: 23, tmdbSeasonId: 135857 },
    ],
  }),
});
assert.deepEqual(ambiguousResult.candidates, []);
assert.equal(ambiguousPageCalls, 0, 'ambiguous TMDB mappings fail before catalogue lookup');
assert.equal(ambiguousPlayerCalls, 0, 'ambiguous TMDB mappings fail before player lookup');

const jjkPageHtml = `<html><head><title>Ryomen Sukuna - Anime Salt</title></head><body>${validPlayer}</body></html>`;
let explicitIdentityLookupCalls = 0;
let explicitPlayerCalls = 0;
const explicitAniListAdapter = createAnimesaltAdapter({
  enabled: () => true,
  resolveAniListIdentity: async () => { explicitIdentityLookupCalls++; return null; },
  fetchPage: async (url) => {
    assert.equal(url, `${ANIMESALT_SITE_ORIGIN}/episode/jujutsu-kaisen-1x1/`);
    return { status: 200, text: jjkPageHtml };
  },
  fetchImpl: async () => {
    explicitPlayerCalls++;
    return Response.json({ videoSource: 'https://media.example/master.m3u8' });
  },
});
const explicitAniList = await explicitAniListAdapter.resolve({
  type: 'tv', tmdbId: '95479', season: 1, episode: 1, anilistId: '113415',
  resolveMetaFallback: async () => ({
    ...meta,
    episodeName: 'Ryomen Sukuna',
    seasons: [{ seasonNumber: 1, episodeCount: 24, tmdbSeasonId: 135856 }],
  }),
});
assert.equal(explicitAniList.candidates.length, 1, 'an explicit AniList identity supports a known ambiguous TMDB series');
assert.equal(explicitIdentityLookupCalls, 0, 'an explicit AniList identity does not invoke the ambiguous fallback resolver');
assert.equal(explicitPlayerCalls, 1);

// The TMDB episode title can be absent from an AnimeSalt page title. Permit a
// weaker, explicit route proof only when page series + SxE match the bundled
// AniList mapping and TMDB's canonical series identity corroborates the slug.
const mappedRouteDiagnostics = [];
const mappedRouteAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async (url) => {
    assert.equal(url, `${ANIMESALT_SITE_ORIGIN}/episode/jujutsu-kaisen-2x7/`);
    return { status: 200, text: `<title>Jujutsu Kaisen 2x7 - Anime Salt</title>${validPlayer}` };
  },
  fetchImpl: async () => Response.json({ videoSource: 'https://media.example/master.m3u8' }),
});
const mappedRouteResult = await mappedRouteAdapter.resolve({
  type: 'tv', tmdbId: '95479', season: 2, episode: 1, anilistId: '145064', anilistEpisode: 7,
  diag: mappedRouteDiagnostics,
  resolveMetaFallback: async () => ({
    ...meta,
    rawTitle: 'Jujutsu Kaisen',
    originalTitle: '呪術廻戦',
    episodeName: 'TMDB Season Two Episode One Fixture',
  }),
});
assert.equal(mappedRouteResult.candidates.length, 1,
  'a generic page title is usable when its exact mapped AniList route and TMDB series identity agree');
assert.equal(mappedRouteDiagnostics.at(-1).episodeVerification, 'mapped-series-season-episode');
assert.equal(mappedRouteDiagnostics.at(-1).mappedSeason, 2);
assert.equal(mappedRouteDiagnostics.at(-1).mappedEpisode, 7,
  'mapped-route verification uses AniList episode 7, not TMDB season 2 episode 1');

const wrongEpisodeDiagnostics = [];
const wrongEpisodeAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async () => ({
    status: 200,
    text: `<title>Jujutsu Kaisen 2x8 - Anime Salt</title>${validPlayer}`,
  }),
  fetchImpl: async () => { throw new Error('wrong mapped episode must fail before player lookup'); },
});
const wrongEpisodeResult = await wrongEpisodeAdapter.resolve({
  type: 'tv', tmdbId: '95479', season: 2, episode: 1, anilistId: '145064', anilistEpisode: 7,
  diag: wrongEpisodeDiagnostics,
  resolveMetaFallback: async () => ({
    ...meta, rawTitle: 'Jujutsu Kaisen', originalTitle: '呪術廻戦',
    episodeName: 'TMDB Season Two Episode One Fixture',
  }),
});
assert.deepEqual(wrongEpisodeResult.candidates, []);
assert.equal(wrongEpisodeDiagnostics.at(-1).detail, 'episode-title-unconfirmed',
  'a neighboring AnimeSalt episode must not pass mapped-route verification');

const subtitleRouteAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async (url) => {
    assert.equal(url, `${ANIMESALT_SITE_ORIGIN}/episode/demon-slayer-1x1/`);
    return { status: 200, text: `<title>Demon Slayer 1x1 - Anime Salt</title>${validPlayer}` };
  },
  fetchImpl: async () => Response.json({ videoSource: 'https://media.example/master.m3u8' }),
});
const subtitleRouteResult = await subtitleRouteAdapter.resolve({
  type: 'tv', tmdbId: '85937', season: 1, episode: 1, anilistId: '101922', anilistEpisode: 1,
  resolveMetaFallback: async () => ({
    ...meta,
    rawTitle: 'Demon Slayer: Kimetsu no Yaiba',
    originalTitle: '鬼滅の刃',
    episodeName: 'Cruelty',
  }),
});
assert.equal(subtitleRouteResult.candidates.length, 1,
  'the mapped short series name may match a canonical TMDB title with a subtitle');

const apostropheRouteAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async (url) => {
    assert.equal(url, `${ANIMESALT_SITE_ORIGIN}/episode/frieren-beyond-journeys-end-1x1/`);
    return { status: 200, text: `<title>Frieren: Beyond Journey’s End 1x1 - Anime Salt</title>${validPlayer}` };
  },
  fetchImpl: async () => Response.json({ videoSource: 'https://media.example/master.m3u8' }),
});
const apostropheRouteResult = await apostropheRouteAdapter.resolve({
  type: 'tv', tmdbId: '209867', season: 1, episode: 1, anilistId: '154587', anilistEpisode: 1,
  resolveMetaFallback: async () => ({
    ...meta,
    rawTitle: "Frieren: Beyond Journey's End",
    originalTitle: '葬送のフリーレン',
    episodeName: "The Journey's End",
  }),
});
assert.equal(apostropheRouteResult.candidates.length, 1,
  'apostrophe differences between TMDB and the mapped AnimeSalt slug must normalize consistently');

const wrongSeriesAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async () => ({
    status: 200,
    text: `<title>Naruto 1x1 - Anime Salt</title>${validPlayer}`,
  }),
  fetchImpl: async () => { throw new Error('mismatched series must fail before player lookup'); },
});
const wrongSeriesResult = await wrongSeriesAdapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1, anilistId: '20', anilistEpisode: 1,
  diag: [],
  resolveMetaFallback: async () => ({
    ...meta, rawTitle: 'One Piece', originalTitle: 'ワンピース', episodeName: 'Gold Roger Fixture',
  }),
});
assert.deepEqual(wrongSeriesResult.candidates, [],
  'the route fallback must not pass when AniList route and TMDB series identity disagree');

const mismatchDiagnostics = [];
const mismatchAdapter = createAnimesaltAdapter({
  enabled: () => true,
  fetchPage: async () => ({ status: 200, text: '<title>Different Episode - Anime Salt</title>' }),
  fetchImpl: async () => { throw new Error('title mismatch must fail before player lookup'); },
});
const mismatchResult = await mismatchAdapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1, anilistId: '20',
  diag: mismatchDiagnostics,
  resolveMetaFallback: async () => meta,
});
assert.deepEqual(mismatchResult.candidates, []);
assert.equal(mismatchDiagnostics.at(-1).detail, 'episode-title-unconfirmed');
assert.equal(mismatchDiagnostics.at(-1).actualEpisodeTitle, 'different episode');
assert.equal(mismatchDiagnostics.at(-1).expectedEpisodeTitle, 'enter naruto uzumaki');

// When AniList already gives an unambiguous route, the catalogue request should
// overlap the TMDB metadata wait; metadata still gates the player API and exact
// episode-title proof.
let parallelMetadataResolved = false;
let pageStartedBeforeMetadataResolved = false;
const parallelPageTitle = 'Parallel Metadata Fixture';
const parallelAdapter = createAnimesaltAdapter({
  enabled: () => true,
  resolveAniListIdentity: async () => { throw new Error('explicit route must bypass identity mapping'); },
  fetchPage: async (url) => {
    assert.equal(url, `${ANIMESALT_SITE_ORIGIN}/episode/jujutsu-kaisen-1x1/`);
    pageStartedBeforeMetadataResolved = !parallelMetadataResolved;
    return { status: 200, text: `<title>${parallelPageTitle} - Anime Salt</title>${validPlayer}` };
  },
  fetchImpl: async () => Response.json({ videoSource: 'https://media.example/master.m3u8' }),
});
const parallelResult = await parallelAdapter.resolve({
  type: 'tv', tmdbId: '95479', season: 1, episode: 1, anilistId: '113415', anilistEpisode: 1,
  resolveMetaFallback: async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    parallelMetadataResolved = true;
    return { ...meta, episodeName: parallelPageTitle };
  },
});
assert.equal(parallelResult.candidates.length, 1);
assert.equal(pageStartedBeforeMetadataResolved, true,
  'the route page fetch starts during metadata lookup instead of adding a serial network round trip');

// One lookup keeps the TMDB and AniList identities/episode numbers separate:
// TMDB S2E1 supplies the exact title to verify, while AniList ID 145064 episode
// 7 selects the AnimeSalt route. AniList has no season value to infer here.
const seasonTwoEpisodeName = 'TMDB Season Two Episode One Fixture';
const seasonTwoPageHtml = `<html><head><title>${seasonTwoEpisodeName} - Anime Salt</title></head><body>${validPlayer}</body></html>`;
let seasonTwoPageUrl = '';
let seasonTwoIdentityLookupCalls = 0;
let seasonTwoPlayerCalls = 0;
const seasonTwoAdapter = createAnimesaltAdapter({
  enabled: () => true,
  resolveAniListIdentity: async () => { seasonTwoIdentityLookupCalls++; return null; },
  fetchPage: async (url) => {
    seasonTwoPageUrl = url;
    return { status: 200, text: seasonTwoPageHtml };
  },
  fetchImpl: async () => {
    seasonTwoPlayerCalls++;
    return Response.json({ videoSource: 'https://media.example/master.m3u8' });
  },
});
const seasonTwoResult = await seasonTwoAdapter.resolve({
  type: 'tv', tmdbId: '95479', season: 2, episode: 1, anilistId: '145064', anilistEpisode: 7,
  resolveMetaFallback: async () => ({
    ...meta,
    episodeName: seasonTwoEpisodeName,
    seasons: [
      { seasonNumber: 1, episodeCount: 24, tmdbSeasonId: 135856 },
      { seasonNumber: 2, episodeCount: 23, tmdbSeasonId: 135857 },
    ],
  }),
});
assert.equal(seasonTwoResult.candidates.length, 1, 'Source 5 resolves TMDB S2E1 and the separate AniList ID/episode in one request');
assert.equal(seasonTwoPageUrl, `${ANIMESALT_SITE_ORIGIN}/episode/jujutsu-kaisen-2x7/`,
  'the AniList episode, not TMDB S2E1, selects the AnimeSalt route');
assert.equal(seasonTwoIdentityLookupCalls, 0, 'the supplied season-specific AniList ID is used directly');
assert.equal(seasonTwoPlayerCalls, 1);

// Keep both episode numbers in one request. The TMDB S1E1 metadata stays in
// place while AniList media ID 20 and its episode 58 select the mapped route.
let absoluteEpisodePageUrl = '';
const absoluteEpisodeAdapter = createAnimesaltAdapter({
  enabled: () => true,
  resolveAniListIdentity: async () => { throw new Error('explicit AniList ID should bypass the crosswalk'); },
  fetchPage: async (url) => {
    absoluteEpisodePageUrl = url;
    return {
      status: 200,
      text: `<html><head><title>Mapped Episode Fixture - Anime Salt</title></head><body>${validPlayer}</body></html>`,
    };
  },
  fetchImpl: async () => Response.json({ videoSource: 'https://media.example/master.m3u8' }),
});
const absoluteEpisodeResult = await absoluteEpisodeAdapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1, anilistId: '20', anilistEpisode: 58,
  resolveMetaFallback: async () => ({
    ...meta,
    episodeName: 'Mapped Episode Fixture',
    seasons: [{ seasonNumber: 1, episodeCount: 220, tmdbSeasonId: 54573 }],
  }),
});
assert.equal(absoluteEpisodeResult.candidates.length, 1);
assert.equal(absoluteEpisodePageUrl, `${ANIMESALT_SITE_ORIGIN}/episode/naruto-2x58/`,
  'Source 5 routes with the AniList episode number rather than TMDB S1E1');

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
  resolveMetaFallback: async () => ({
    ...meta, originalLanguage: 'en',
    // A season id that is absent from the crosswalk fixture — the adapter must
    // stop at the identity lookup, never the catalogue.
    seasons: [{ seasonNumber: 1, episodeCount: 7, tmdbSeasonId: 999001 }],
  }),
});
assert.deepEqual(nonAnime.candidates, []);
assert.equal(pageCalls, beforeNonAnime, 'a season absent from the identity crosswalk must stop before catalogue lookup');

for (const invalid of [
  { type: 'movie', tmdbId: '46260', season: 1, episode: 1 },
  { type: 'tv', tmdbId: '46260', season: 0, episode: 1 },
  { type: 'tv', tmdbId: '46260', season: 1000, episode: 1 },
  { type: 'tv', tmdbId: 'not-an-id', season: 1, episode: 1 },
  { type: 'tv', tmdbId: '46260', season: 1, episode: 0 },
  { type: 'tv', tmdbId: '46260', season: 1, episode: 5001 },
]) {
  const result = await adapter.resolve({ ...invalid, resolveMetaFallback: async () => meta });
  assert.deepEqual(result.candidates, []);
}

const evilPageAdapter = createAnimesaltAdapter({
  enabled: () => true,
  resolveAniListIdentity: async () => '20',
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
  resolveAniListIdentity: async () => '20',
  fetchPage: async () => ({ status: 200, text: pageHtml }),
  fetchImpl: async () => Response.json({ videoSource: 'http://127.0.0.1/private.m3u8' }),
});
const unsafeManifest = await unsafeManifestAdapter.resolve({
  type: 'tv', tmdbId: '46260', season: 1, episode: 1,
  resolveMetaFallback: async () => meta,
});
assert.deepEqual(unsafeManifest.candidates, [], 'private-network manifest targets must be rejected');

console.log('✓ Source 5 contract: active-source manifest, exact-title/mapped-route episode identity, strict player validation, SSRF rejection, and sealed generic playback output');
