import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';
import { citadelCandidates } from '../../dist/backend/sources/citadel.js';
import { advertisedLanes, createNxshaAdapter, nxCandidates, openAny, seal } from '../../dist/backend/sources/nxsha.js';
import { vidlyCandidates, createVidlyAdapter } from '../../dist/backend/sources/vidly.js';
import { vidsyncProCandidates } from '../../dist/backend/sources/vidsyncpro.js';
import { anixoXorDecode, createAnixoAdapter } from '../../dist/backend/sources/anixo.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { openStreamTicket } from '../../dist/backend/security.js';
import { isAnonymousSegmentUrl, rewriteHlsManifest } from '../../dist/backend/relay.js';

const ACTIVE_SOURCE_IDS = ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7'];
assert.deepEqual(approvedSourceIds(), ACTIVE_SOURCE_IDS);
assert.deepEqual(APPROVED_SOURCES.map(source => source.website.name), ['RiveStream', 'MultiMovies (NAMA)', 'Nxsha', 'Vidly', 'AnimeSalt', 'VidSync', 'AniXo']);
assert.equal(APPROVED_SOURCES.find(source => source.id === 'source-2')?.healthVersion, 'multimovies-nama-v1',
  'a provider replacement behind a stable source ID must have a health-state migration identity');
assert.equal(new Set(APPROVED_SOURCES.map(source => source.id)).size, 7);
const playerSource = fs.readFileSync(new URL('../../src/core/player.ts', import.meta.url), 'utf8');
assert.match(playerSource, /private sourceGroups: string\[\] = \['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7'\]/);
assert.match(playerSource, /this\.sourceGroups = \['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7'\]/);
const landingPage = fs.readFileSync(new URL('../../landing.html', import.meta.url), 'utf8');
assert.match(landingPage, /data-service="source-5"/);
assert.match(landingPage, /data-service="source-2"/);
assert.match(landingPage, /Qualified on live movie\/TV identity and full-relay media bytes/);
assert.match(landingPage, /data-service="source-2">QUALIFIED/);
const landingScript = fs.readFileSync(new URL('../../src/landing.ts', import.meta.url), 'utf8');
assert.match(landingScript, /isQualifiedSource2 = id === 'source-2'/,
  'the public status panel must distinguish Source 2 qualification from a raw adapter count');
for (const auditPath of ['../../backend/test/live-sources.mjs', '../../backend/test/live-site-probe.mjs']) {
  const auditSource = fs.readFileSync(new URL(auditPath, import.meta.url), 'utf8');
  assert.match(auditSource,
    /const QUALIFIED_SOURCE_IDS = \['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7'\]/,
    `${auditPath} must include every qualified source in its default coverage`);
}

// Removing a source must not relax provider-name filtering for the adapters
// that remain active.
for (const activeProviderHost of [
  'https://cdn.citadel.example/segment.ts',
  'https://cdn.rivestream.example/segment.ts',
  'https://cdn.nxsha.example/segment.ts',
  'https://cdn.vidly.example/segment.ts',
  'https://cdn.multimovies.example/segment.ts',
]) {
  assert.equal(isAnonymousSegmentUrl(activeProviderHost), false, `${activeProviderHost} must stay on the relay`);
}

const expires = Math.floor(Date.now() / 1000) + 3600;
const signedManifest = new URL('https://img1.fcxmb.com/hls_mps/movie/index_266.m3u8');
signedManifest.searchParams.set('Expires', String(expires));
signedManifest.searchParams.set('KeyName', 'Signature');
signedManifest.searchParams.set('Signature', 'signed_fixture_signature_1234567890==');
const source1 = citadelCandidates({ data: { sources: [
  { format: 'hls', quality: '720p Hindi', url: signedManifest.href },
] } });
assert.equal(source1.length, 1);
assert.equal(source1[0].claimedAudioLang, 'hi');

const nxRow = {
  url: 'https://catflix.nxstreamhub.workers.dev/hls/fixture/master.m3u8',
  type: 'hls',
  label: '1080p | Hindi',
};
const source3 = nxCandidates({ sources: [nxRow] });
assert.equal(source3.length, 1);
assert.equal(source3[0].claimedAudioLang, 'hi');
assert.equal(source3[0].headers.Referer, 'https://nxsha.space/');
assert.equal(source3[0].fallbackReferer, 'https://nxsha.space/', 'Nxsha keeps the site Referer as a 403-only fallback');
const customOriginSource3 = nxCandidates({ sources: [nxRow] }, 'https://nxsha.fixture');
assert.equal(customOriginSource3[0].headers.Referer, 'https://nxsha.fixture/', 'source-3 forwards its configured origin, not a hard-coded production origin');
assert.equal(customOriginSource3[0].fallbackReferer, 'https://nxsha.fixture/', 'the fallback follows a configured Source 3 origin');
const customOriginNxDash = nxCandidates({
  sources: [{ ...nxRow, url: 'https://cdn.fixture/master.mpd', type: 'dash' }],
}, 'https://nxsha.fixture');
assert.equal(customOriginNxDash.length, 1);
assert.equal(customOriginNxDash[0].fallbackReferer, 'https://nxsha.fixture/');
const customOriginNxMp4 = nxCandidates({
  sources: [{ url: 'https://cdn.example.com/uhd.mp4', type: 'mp4', label: '4K UHD' }],
}, 'https://nxsha.fixture');
assert.equal(customOriginNxMp4.length, 1);
assert.equal(customOriginNxMp4[0].quality, '2160p');
assert.equal(customOriginNxMp4[0].fallbackReferer, 'https://nxsha.fixture/');
assert.deepEqual(advertisedLanes([
  { scraper: 'rive-citadel' }, { scraper: 'nitro' }, { scraper: 'nitro' }, {}, { scraper: '' },
]), {
  lanes: ['rive-citadel', 'nitro'],
  invalid: [
    { index: 3, reason: 'invalid-lane-identifier' },
    { index: 4, reason: 'invalid-lane-identifier' },
  ],
  duplicates: [{ lane: 'nitro', count: 2 }],
}, 'all valid advertised lanes remain eligible, including Rive-family entries; only exact duplicates are coalesced and reported');

const nxAdapter = createNxshaAdapter({
  origin: 'https://nxsha.fixture',
  requestTimeoutMs: 500,
  fetchImpl: async (input, init) => {
    const requestUrl = new URL(String(input));
    assert.equal(requestUrl.origin, 'https://nxsha.fixture');
    assert.equal(init.headers.Referer, 'https://nxsha.fixture/');
    const encoded = requestUrl.searchParams.get('q');
    const opened = openAny(encoded);
    assert(opened, 'the adapter seals request bodies with a supported envelope');
    if (requestUrl.pathname === '/api/servers') {
      assert.equal(opened.payload.tmdbId, '550');
      return Response.json({ _hash: seal({ servers: [
        { scraper: 'rive-citadel' },
        { scraper: 'nitro' },
        { scraper: 'castle' },
        { scraper: 'not-allowlisted' },
      ] }) });
    }
    assert.equal(requestUrl.pathname, '/api/sources');
    const provider = opened.payload.provider;
    assert(['rive-citadel', 'nitro', 'castle', 'not-allowlisted'].includes(provider));
    nxRequested.push(provider);
    const row = provider === 'castle' || provider === 'rive-citadel'
      ? nxRow
      : provider === 'nitro'
        ? { url: 'https://cdn.nitro.example/master.m3u8', type: 'hls', label: '1080p | Hindi' }
        : { url: 'https://cdn.unlisted.example/master.m3u8', type: 'hls', label: 'English' };
    return Response.json({ _hash: seal({ sources: [row] }) });
  },
});
const nxRequested = [];
const nxDiag = [];
assert.deepEqual(nxAdapter.traits, ['aggregator']);
assert.equal(nxAdapter.discoveryTimeoutMs, 12_000);
const nxResolved = await nxAdapter.resolve({ type: 'movie', tmdbId: '550', diag: nxDiag, signal: AbortSignal.timeout(1000) });
assert.deepEqual(nxRequested, ['rive-citadel', 'nitro', 'castle', 'not-allowlisted'], 'Nxsha queries every distinct advertised lane without a legacy allowlist');
assert.equal(nxResolved.candidates.length, 3, 'an identical URL is retained once across lanes');
assert.deepEqual(nxResolved.candidates.find(candidate => candidate.url === nxRow.url).diagnosticLanes, ['rive-citadel', 'castle']);
assert.equal(nxResolved.candidates.find(candidate => candidate.url === nxRow.url).headers.Referer, 'https://nxsha.fixture/');
assert.equal(nxResolved.candidates.find(candidate => candidate.url === nxRow.url).fallbackReferer, 'https://nxsha.fixture/');
assert.equal(nxDiag.find(entry => entry.lane === 'castle').crossLaneDuplicateRows, 1, 'cross-lane URL deduplication is accounted against the later lane');
assert.equal(nxDiag.find(entry => entry.lane === 'not-allowlisted').candidateCount, 1, 'a lane absent from historical allowlists is still parsed');

let nxTimeoutSignalSeen = false;
let nxTimeoutAbortObserved = false;
const nxTimeoutAdapter = createNxshaAdapter({
  origin: 'https://nxsha.timeout-fixture',
  requestTimeoutMs: 25,
  fetchImpl: async (_input, init) => {
    nxTimeoutSignalSeen = init.signal instanceof AbortSignal;
    // Hold the event loop briefly because AbortSignal.timeout uses an unref'ed
    // timer; a real fetch socket would otherwise be the referenced handle.
    await new Promise(resolve => setTimeout(resolve, 60));
    nxTimeoutAbortObserved = init.signal.aborted;
    if (init.signal.aborted) throw init.signal.reason;
    return Response.json({ _hash: seal({ servers: [] }) });
  },
});
const nxTimeoutStarted = Date.now();
const nxTimedOut = await nxTimeoutAdapter.resolve({
  type: 'movie', tmdbId: '550', signal: AbortSignal.timeout(1000),
});
assert.deepEqual(nxTimedOut.candidates, []);
assert(nxTimeoutSignalSeen, 'Nxsha composes the provider timeout with the caller signal');
assert(nxTimeoutAbortObserved, 'the shorter provider deadline aborts even when the caller signal is longer');
assert(Date.now() - nxTimeoutStarted < 500, 'a supplied caller signal does not disable Nxsha’s per-request timeout');

const pageUrl = 'https://vidly.pro/watch/movie/550';
const page = [
  'https://img.rousav.tech/hls/film/1080p/master.m3u8',
  'https://gzip.rousav.tech/hls/film/720p/master.m3u8',
  'https://api.rousav.tech/hls/film/1080p/master.m3u8',
  'https://evil.example/film/master.m3u8',
  'https://dash-hls-bridge.john1mc.workers.dev/film/master.m3u8',
  'http://img.rousav.tech/hls/film/insecure/master.m3u8',
].join('\n');
const vidlyRows = vidlyCandidates(page, pageUrl);
assert.equal(vidlyRows.length, 3, 'Vidly keeps the measured HTTPS media hosts, including the api.* host the pages rotated to');
assert.deepEqual(vidlyRows.map(row => row.restrictedOrigin), [
  'https://rousav.tech',
  'https://rousav.tech',
  'https://rousav.tech',
], 'confinement is apex-scoped: masters api/img/gzip, segments simp, one apex');

let requestedPage = '';
const vidly = createVidlyAdapter({
  fetchImpl: async (input, init) => {
    requestedPage = String(input);
    assert.equal(init.redirect, 'follow');
    return new Response(page, { headers: { 'content-type': 'text/html' } });
  },
});
const fetched = await vidly.resolve({ type: 'tv', tmdbId: '1399', season: 2, episode: 3 });
assert.equal(requestedPage, 'https://vidly.pro/watch/tv/1399/2/3');
assert.equal(fetched.candidates.length, 3);

const cfg = loadBackendConfig({ ELFURA_SECRET: 'approved-source-contract-secret', OPENSUBTITLES_ENABLED: '0' });
const registry = new SourceRegistry(cfg);
const nxshaAdapter = { id: 'source-3', label: 'Source 3', traits: ['aggregator'] };
const sealedNxsha = registry.sealCandidate(nxshaAdapter, customOriginSource3[0], 1, new Map(), '/api/v1/stream');
const nxshaTicket = openStreamTicket(cfg.secret, new URL(sealedNxsha.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(nxshaTicket?.rf, 'https://nxsha.fixture/', 'the Source 3 fallback remains encrypted in its relay ticket');
assert.equal(sealedNxsha.fallbackReferer, undefined, 'the private fallback hint never crosses into the player response');
const sealedNxshaDash = registry.sealCandidate(nxshaAdapter, customOriginNxDash[0], 2, new Map(), '/api/v1/stream');
const nxshaDashTicket = openStreamTicket(cfg.secret, new URL(sealedNxshaDash.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(nxshaDashTicket?.k, 'm');
assert.equal(nxshaDashTicket?.rf, undefined, 'DASH retains its existing no-fallback relay policy');
const sealedNxshaMp4 = registry.sealCandidate(nxshaAdapter, customOriginNxMp4[0], 3, new Map(), '/api/v1/stream');
const nxshaMp4Ticket = openStreamTicket(cfg.secret, new URL(sealedNxshaMp4.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(nxshaMp4Ticket?.k, 'a');
assert.equal(nxshaMp4Ticket?.rf, 'https://nxsha.fixture/', '4K MP4 tickets retain the encrypted 403-only site Referer fallback');
const sealedNonNxshaMp4 = registry.sealCandidate({ id: 'source-2', label: 'Source 2' }, customOriginNxMp4[0], 4, new Map(), '/api/v1/stream');
const nonNxshaMp4Ticket = openStreamTicket(cfg.secret, new URL(sealedNonNxshaMp4.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(nonNxshaMp4Ticket?.rf, undefined, 'only Source 3 direct MP4 tickets receive the new fallback marker');
const sealed = registry.sealCandidate(vidly, fetched.candidates[0], 1, new Map(), '/api/v1/stream');
const token = new URL(sealed.url, 'https://elfura.test').searchParams.get('t');
const ticket = openStreamTicket(cfg.secret, token);
assert.equal(ticket?.ro, 'https://rousav.tech', 'Vidly apex scope must survive ticket minting');
assert.equal(ticket?.k, 'm');

const restrictedManifest = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
  '/hls/film/1080p/child.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000',
  'https://evil.example/steal.m3u8',
].join('\n');
const rewritten = rewriteHlsManifest(
  restrictedManifest,
  'https://img.rousav.tech/hls/film/1080p/master.m3u8',
  fetched.candidates[0].headers,
  cfg.secret,
  '/api/v1/stream',
  undefined,
  { forceProxy: true, restrictedOrigin: ticket.ro, restrictedExpiry: ticket.exp },
);
assert.doesNotMatch(rewritten, /evil\.example/);
const childPath = rewritten.split('\n').find(line => line.startsWith('/api/v1/stream?'));
assert(childPath, 'same-origin HLS child is rewritten to a sealed stream ticket');
const childToken = new URL(childPath, 'https://elfura.test').searchParams.get('t');
const childTicket = openStreamTicket(cfg.secret, childToken);
assert.equal(childTicket?.u, 'https://img.rousav.tech/hls/film/1080p/child.m3u8');
assert.equal(childTicket?.ro, ticket.ro, 'restricted origin scope follows every child ticket');
assert.equal(childTicket?.fp, 1, 'restricted media stays on the backend relay');

const source6Adapter = { id: 'source-6', label: 'Source 6', traits: ['aggregator'] };
const source6Candidate = {
  key: 'source6-key',
  type: 'hls',
  url: 'https://cdn.fixture.example/source6-master.m3u8',
  quality: 'auto',
  rank: 0,
  subtitles: [{ lang: 'en', label: 'English', url: 'https://subs.fixture.example/en.vtt', format: 'vtt' }],
};
const sealedSource6 = registry.sealCandidate(source6Adapter, source6Candidate, 1, new Map(), '/api/v1/stream');
assert.equal(sealedSource6.subtitles.length, 1, 'source-6 opts into sealed source-specific subtitles');
const source6SubTicket = openStreamTicket(cfg.secret, new URL(sealedSource6.subtitles[0].url, 'https://elfura.test').searchParams.get('t'));
assert.equal(source6SubTicket?.k, 's');
assert.equal(source6SubTicket?.u, 'https://subs.fixture.example/en.vtt');
const sealedOtherAggregator = registry.sealCandidate(
  { id: 'source-2', label: 'Source 2', traits: ['aggregator'] },
  { ...source6Candidate, key: 'source2-key', url: 'https://cdn.fixture.example/source2-master.m3u8' },
  1,
  new Map(),
  '/api/v1/stream',
);
assert.equal(sealedOtherAggregator.subtitles.length, 0, 'other aggregators keep the default subtitle policy');

const brandedAudioManifest = rewriteHlsManifest(
  '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="MultiMovies NAMA",URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="audio"\nvideo.m3u8',
  'https://cdn.fixture.example/master.m3u8',
  {},
  cfg.secret,
  '/api/v1/stream',
);
assert.doesNotMatch(brandedAudioManifest, /multimovies|\bnama\b/i,
  'provider branding is stripped from relayed audio-track labels');

const r2Manifest = {
  schema: 'vidsync-r2-v5',
  version: 5,
  expiresAt: '2099-01-01T00:00:00.000Z',
  sources: [
    {
      type: 'hls',
      url: 'https://cdn-a.fixture.example/master.m3u8',
      directUrl: 'https://cdn-b.fixture.example/master.m3u8',
      quality: 'Auto',
      availableQualities: ['720p', '480p', 'Auto'],
      audio: 'hi',
      audioTracks: [{ language: 'hi', label: 'Hindi', trackIndex: 0 }, { language: 'en', label: 'English', trackIndex: 1 }],
      isHealthy: true,
      rank: 120,
      server: 'Server 4',
      headers: { 'User-Agent': 'fixture-hls-agent' },
      subtitles: [
        { id: 's1', url: 'https://subs-a.fixture.example/1.vtt', language: 'en', label: 'English', format: 'vtt', server: 'Server 4' },
      ],
    },
    {
      type: 'mp4',
      url: 'https://proxy-b.fixture.example/api/stream',
      quality: '720p',
      availableQualities: ['720p'],
      audio: 'esla',
      isHealthy: true,
      rank: 88,
      server: 'MovieBox',
      latencyMs: 45,
      provider: { id: 'moviebox', name: 'MovieBox' },
      movieboxMeta: { latencyMs: 45 },
      subtitles: [],
    },
    {
      type: 'hls',
      url: 'https://cdn-a.fixture.example/master.m3u8',
      quality: 'Auto',
      isHealthy: true,
      server: 'Server 4',
    },
    {
      type: 'mp4',
      url: 'ftp://nope.fixture.example/x.mp4',
      isHealthy: true,
      server: 'MovieBox',
    },
    {
      type: 'mp4',
      url: 'https://proxy-c.fixture.example/stream',
      isHealthy: false,
      server: 'MovieBox',
    },
    {
      type: 'mp4',
      url: 'https://proxy-d.fixture.example/stream',
      quality: '480p',
      availableQualities: ['480p', '360p'],
      audio: 'ptbr',
      isHealthy: true,
      server: 'MovieBox',
    },
  ],
  subtitles: [
    { id: 's9', url: 'https://subs-b.fixture.example/2.vtt', language: 'id', label: 'Indonesian', format: 'vtt', server: 'MovieBox' },
  ],
};
const r2 = vidsyncProCandidates(r2Manifest, 'https://embed.fixture.example/');
assert.equal(r2.candidates.length, 3, 'duplicates, non-HTTPS URLs and unhealthy rows are dropped');
assert.deepEqual(r2.rejected, { duplicate: 1, invalidUrl: 1, unhealthy: 1 });
assert.equal(r2.candidates[0].type, 'hls', 'ABR/HLS candidates sort ahead of fixed-quality MP4');
assert.deepEqual(r2.candidates[0].qualityLadder, [720, 480]);
assert.equal(r2.candidates[0].qualityOptions, 2);
assert.equal(r2.candidates[0].multiAudio, undefined,
  'VidSyncPro catalog track lists remain internal hints until the stream manifest is inspected');
assert.equal(r2.candidates[0].availableAudioLangs, undefined);
assert.deepEqual(r2.candidates[0].claimedAudioLangs, ['hi', 'en']);
assert.equal(r2.candidates[0].audioLayoutHint, 'multi');
assert.equal(r2.candidates[0].claimedAudioLang, 'hi');
assert.equal(r2.candidates[0].headers.Referer, 'https://embed.fixture.example/');
assert.equal(r2.candidates[0].headers['User-Agent'], 'fixture-hls-agent');
assert.equal(r2.candidates[0].subtitles.length, 1);
assert.equal(r2.candidates[0].subtitles[0].lang, 'en');
const mp4WithLatency = r2.candidates.find(c => c.url === 'https://proxy-b.fixture.example/api/stream');
assert.equal(mp4WithLatency.claimedAudioLang, 'es-419', 'compact manifest region tags are mapped to BCP-47');
assert.equal(mp4WithLatency.latencyMs, 45);
assert.equal(mp4WithLatency.subtitles.length, 1, 'server-matched manifest subtitles are attached when the entry carries none');
assert.equal(mp4WithLatency.subtitles[0].lang, 'id');
const ptCandidate = r2.candidates.find(c => c.url === 'https://proxy-d.fixture.example/stream');
assert.equal(ptCandidate.claimedAudioLang, 'pt-br');
assert.deepEqual(ptCandidate.qualityLadder, [480, 360]);
assert.equal(vidsyncProCandidates({ schema: 'something-else' }).candidates.length, 0);
assert.equal(vidsyncProCandidates({ schema: 'something-else' }).rejected.unsupportedSchema, 1);
assert.equal(vidsyncProCandidates(null).candidates.length, 0);

// ── Source 7 (AniXo): XOR payload parser + anime-only gating + multi-server fan-out ──
{
  const plaintext = JSON.stringify([
    { file: 'https://vidcloud.sbs/hls/anime/naruto/s1/ep1/sub/master.m3u8', type: 'hls' },
    { file: 'https://vidcloud.sbs/hls/anime/naruto/s1/ep1/sub/720.m3u8', type: 'hls' },
  ]);
  const bytes = Buffer.from(plaintext, 'utf8');
  const xored = Buffer.from(bytes.map((b, i) => b ^ ((0x4d + (i % 23)) & 0xff)));
  const ciphertext = xored.toString('base64url');
  const decoded = anixoXorDecode({ encrypted: true, data: ciphertext });
  assert.equal(decoded.length, 2, 'source-7 decodes the page parseSourcePayload XOR envelope');
  assert.equal(decoded[0].file, 'https://vidcloud.sbs/hls/anime/naruto/s1/ep1/sub/master.m3u8');
  assert.deepEqual(anixoXorDecode({ encrypted: true, data: 'not-even-close!!' }), [], 'garbage decrypts to no candidates, never a throw');
  assert.deepEqual(anixoXorDecode(null), [], 'null payload is empty, not a crash');

  const encrypt = (text) => Buffer.from(Buffer.from(text, 'utf8').map((b, i) => b ^ ((0x4d + (i % 23)) & 0xff))).toString('base64url');
  const seen = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    seen.push(href);
    if (href.startsWith('https://api.ani.zip/mappings')) {
      return new Response(JSON.stringify({ mappings: { anilist_id: 20 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const id = new URL(href).searchParams.get('id') || '';
    const [al, ep, srv, track] = id.split('-');
    const payload = JSON.stringify([{ file: `https://vidcloud.sbs/hls/al${al}/ep${ep}/${track}/s${srv}/master.m3u8`, type: 'hls' }]);
    return new Response(JSON.stringify({ encrypted: true, data: encrypt(payload) }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const adapter = createAnixoAdapter({ fetchImpl });
  assert.equal(adapter.id, 'source-7');
  assert.equal(adapter.label, 'Source 7');
  assert.deepEqual(adapter.traits, ['animeEpisode']);
  assert.equal(adapter.enabled(), true);

  const resolved = await adapter.resolve({ type: 'tv', tmdbId: '46260', season: 1, episode: 1 });
  assert.equal(resolved.candidates.length, 6, '3 servers x 2 tracks all resolve to candidates');
  assert.equal(new Set(resolved.candidates.map((c) => c.url)).size, 6, 'each server/track yields its own stream');
  assert.deepEqual([...new Set(resolved.candidates.map((c) => c.claimedAudioLang))].sort(), ['en', 'ja'], 'sub/dub tracks carry their claimed audio languages');
  for (const candidate of resolved.candidates) {
    assert.equal(candidate.type, 'hls');
    assert.equal(candidate.restrictedOrigin, 'https://vidcloud.sbs', 'media stays on the measured origin');
    assert.match(candidate.headers.Referer, /^https:\/\/vidcloud\.sbs\/embed\/ani\/20\/1\/(sub|dub)$/);
    assert.equal(candidate.headers.Origin, 'https://vidcloud.sbs');
  }
  assert.ok(seen.some((u) => u.startsWith('https://api.ani.zip/mappings?themoviedb_id=46260')), 'identity comes from the deterministic TMDB mapping');

  // Non-anime TMDB id: mapping misses, the upstream is never touched.
  seen.length = 0;
  const animeFree = createAnixoAdapter({
    fetchImpl: async (url) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ mappings: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const notAnime = await animeFree.resolve({ type: 'movie', tmdbId: '550' });
  assert.equal(notAnime.candidates.length, 0, 'a TMDB id with no AniList mapping is not anime and resolves nothing');
  assert.equal(seen.length, 1, 'only the mapping was consulted; no upstream call for non-anime');

  // Later seasons without an explicit AniList episode never guess numbering.
  const seasonTwo = await adapter.resolve({ type: 'tv', tmdbId: '46260', season: 2, episode: 3 });
  assert.equal(seasonTwo.candidates.length, 0, 'S2 without anilistEpisode refuses instead of mis-numbering');

  // Explicit AniList episode route is honored.
  const viaAnilist = await adapter.resolve({ type: 'tv', tmdbId: '46260', season: 1, episode: 1, anilistId: '20', anilistEpisode: 5 });
  assert.equal(viaAnilist.candidates.length, 6, 'anilistEpisode routes straight to the AniList numbering');
  assert.ok(viaAnilist.candidates.every((c) => c.url.includes('/ep5/')), 'the episode number reaches the upstream id');
}
assert.equal(vidsyncProCandidates({ schema: 'vidsync-r2-v5', sources: 'nonsense' }).rejected.missingSources, 1);
assert.deepEqual(r2.candidates.map(c => c.rank), [0, 1, 2], 'ranks are assigned after deterministic ordering');

console.log('✓ approved-source manifest, remaining adapter parsing, Vidly origin-scoped tickets, Source 6 manifest parsing, and playback relay policy');
