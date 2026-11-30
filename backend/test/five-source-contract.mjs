import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';
import { citadelCandidates } from '../../dist/backend/sources/citadel.js';
import { createGreyboxAdapter, greyboxCandidates } from '../../dist/backend/sources/greybox.js';
import { advertisedLanes, createNxshaAdapter, nxCandidates, openAny, seal } from '../../dist/backend/sources/nxsha.js';
import { vidlyCandidates, createVidlyAdapter } from '../../dist/backend/sources/vidly.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { openStreamTicket } from '../../dist/backend/security.js';
import { rewriteHlsManifest } from '../../dist/backend/relay.js';

assert.deepEqual(approvedSourceIds(), ['source-1', 'source-2', 'source-3', 'source-4', 'source-5']);
assert.deepEqual(APPROVED_SOURCES.map(source => source.website.name), ['RiveStream', 'Greybox', 'Nxsha', 'Vidly', 'AnimeSalt']);
assert.equal(new Set(APPROVED_SOURCES.map(source => source.id)).size, 5);
const playerSource = fs.readFileSync(new URL('../../src/core/player.ts', import.meta.url), 'utf8');
assert.match(playerSource, /private sourceGroups: string\[\] = \['source-1', 'source-2', 'source-3', 'source-4', 'source-5'\]/);
assert.match(playerSource, /this\.sourceGroups = \['source-1', 'source-2', 'source-3', 'source-4', 'source-5'\]/);
const landingPage = fs.readFileSync(new URL('../../landing.html', import.meta.url), 'utf8');
assert.match(landingPage, /data-service="source-5"/);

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

const source2 = greyboxCandidates({ sources: [
  { url: '/api/media?fixture=hindi', type: 'hls', language: 'hin', quality: '1080p' },
  { url: '/api/media?fixture=unlabelled', type: 'hls', quality: '720p' },
] });
assert.equal(source2.candidates.length, 2, 'Source 2 keeps safe rows even when the provider omits a language label');
assert.equal(source2.candidates[0].claimedAudioLang, 'hi');
assert.equal(source2.candidates[1].claimedAudioLang, undefined, 'missing language stays unknown instead of being guessed');
assert.equal(source2.candidates[1].quality, '720p');

// A 429 ends that one lookup, but it must not suppress later Source 2 requests.
const greyboxAdapter = createGreyboxAdapter({ origin: 'https://greybox.fixture' });
assert.deepEqual(greyboxAdapter.traits, ['aggregator', 'hevcFirst'], 'Source 2 HLS manifests receive the MSE HEVC preflight');
assert.equal(greyboxAdapter.discoveryTimeoutMs, 15_000, 'the measured 10.6s cold Source 2 response gets its own bounded headroom');
const originalFetch = globalThis.fetch;
let greyboxFetches = 0;
globalThis.fetch = async () => {
  greyboxFetches += 1;
  if (greyboxFetches === 1) {
    return new Response('throttled', { status: 429, headers: { 'retry-after': '900' } });
  }
  return new Response(JSON.stringify({ sources: [
    { url: '/api/media?fixture=hindi', type: 'hls', language: 'hin', quality: '1080p' },
  ] }), { headers: { 'content-type': 'application/json' } });
};
try {
  const title = { type: 'movie', tmdbId: '550' };
  const firstGreyboxResolve = await greyboxAdapter.resolve(title);
  assert.equal(firstGreyboxResolve.candidates.length, 0, 'a 429 is not offered as an empty-title result');
  assert.equal(greyboxFetches, 1, 'Source 2 does not retry a 429 inside the same call');

  const repeatedTitleResolve = await greyboxAdapter.resolve(title);
  assert.equal(repeatedTitleResolve.candidates.length, 1, 'the next lookup can recover the same title');
  assert.equal(greyboxFetches, 2, 'a Retry-After header does not create a local request hold');

  const otherTitleResolve = await greyboxAdapter.resolve({ type: 'movie', tmdbId: '551' });
  assert.equal(otherTitleResolve.candidates.length, 1, 'other titles continue to use Source 2 after a 429');
  assert.equal(greyboxFetches, 3);
} finally {
  globalThis.fetch = originalFetch;
}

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
  'https://evil.example/film/master.m3u8',
  'https://dash-hls-bridge.john1mc.workers.dev/film/master.m3u8',
  'http://img.rousav.tech/hls/film/insecure/master.m3u8',
].join('\n');
const vidlyRows = vidlyCandidates(page, pageUrl);
assert.equal(vidlyRows.length, 2, 'Vidly keeps only the two measured HTTPS media hosts');
assert.deepEqual(vidlyRows.map(row => row.restrictedOrigin), [
  'https://img.rousav.tech',
  'https://gzip.rousav.tech',
]);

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
assert.equal(fetched.candidates.length, 2);

const cfg = loadBackendConfig({ ELFURA_SECRET: 'five-source-contract-secret', OPENSUBTITLES_ENABLED: '0' });
const registry = new SourceRegistry(cfg);
const nxshaAdapter = { id: 'source-3', label: 'Source 3', traits: ['aggregator'] };
const sealedNxsha = registry.sealCandidate(nxshaAdapter, customOriginSource3[0], 1, new Map(), '/api/v1/stream');
const nxshaTicket = openStreamTicket(cfg.secret, new URL(sealedNxsha.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(nxshaTicket?.rf, 'https://nxsha.fixture/', 'the Source 3 fallback remains encrypted in its relay ticket');
assert.equal(sealedNxsha.fallbackReferer, undefined, 'the private fallback hint never crosses into the player response');
const sealedNxshaDash = registry.sealCandidate(nxshaAdapter, customOriginNxDash[0], 2, new Map(), '/api/v1/stream');
const nxshaDashTicket = openStreamTicket(cfg.secret, new URL(sealedNxshaDash.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(nxshaDashTicket?.k, 'm');
assert.equal(nxshaDashTicket?.rf, undefined, 'the one-time fallback is scoped to HLS, not DASH manifests');
const sealed = registry.sealCandidate(vidly, fetched.candidates[0], 1, new Map(), '/api/v1/stream');
const token = new URL(sealed.url, 'https://elfura.test').searchParams.get('t');
const ticket = openStreamTicket(cfg.secret, token);
assert.equal(ticket?.ro, 'https://img.rousav.tech', 'Vidly origin scope must survive ticket minting');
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

console.log('✓ five-source manifest, adapter parsing, Vidly origin-scoped tickets, and playback relay policy');
