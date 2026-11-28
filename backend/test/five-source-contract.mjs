import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';
import { citadelCandidates } from '../../dist/backend/sources/citadel.js';
import { createGreyboxAdapter, greyboxCandidates } from '../../dist/backend/sources/greybox.js';
import { createNxshaAdapter, nxCandidates, openAny, ownLanes, seal } from '../../dist/backend/sources/nxsha.js';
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
] });
assert.equal(source2.candidates.length, 1);
assert.equal(source2.candidates[0].claimedAudioLang, 'hi');

// A 429 is final for that request. Respect Retry-After and apply a shared
// source cooldown so concurrent titles cannot amplify the provider's refusal.
const greyboxAdapter = createGreyboxAdapter({ origin: 'https://greybox.fixture' });
assert.equal(greyboxAdapter.discoveryTimeoutMs, 12_000, 'the measured cold aggregator response gets a bounded longer window');
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
let fakeNow = originalNow();
let greyboxFetches = 0;
Date.now = () => fakeNow;
globalThis.fetch = async () => {
  greyboxFetches += 1;
  if (greyboxFetches === 1) {
    return new Response('throttled', { status: 429, headers: { 'retry-after': '5' } });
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

  const cooledTitleResolve = await greyboxAdapter.resolve(title);
  assert.equal(cooledTitleResolve.candidates.length, 0, 'Retry-After is observed for the throttled title');
  const otherTitleResolve = await greyboxAdapter.resolve({ type: 'movie', tmdbId: '551' });
  assert.equal(otherTitleResolve.candidates.length, 0, 'the provider cooldown also covers other titles');
  assert.equal(greyboxFetches, 1, 'no title re-asks Greybox during its shared cooldown');

  fakeNow += 5_001;
  const recoveredTitleResolve = await greyboxAdapter.resolve(title);
  assert.equal(recoveredTitleResolve.candidates.length, 1, 'Source 2 resumes after Retry-After');
  assert.equal(greyboxFetches, 2);

  const fallbackAdapter = createGreyboxAdapter({ origin: 'https://greybox.fallback-fixture' });
  let fallbackFetches = 0;
  globalThis.fetch = async () => {
    fallbackFetches += 1;
    return fallbackFetches === 1
      ? new Response('throttled', { status: 429 })
      : new Response(JSON.stringify({ sources: [
        { url: '/api/media?fixture=hindi', type: 'hls', language: 'hin', quality: '1080p' },
      ] }), { headers: { 'content-type': 'application/json' } });
  };
  await fallbackAdapter.resolve(title);
  fakeNow += 44_999;
  await fallbackAdapter.resolve({ type: 'movie', tmdbId: '552' });
  assert.equal(fallbackFetches, 1, 'a missing Retry-After falls back to the bounded default cooldown');
  fakeNow += 2;
  const fallbackRecovered = await fallbackAdapter.resolve(title);
  assert.equal(fallbackRecovered.candidates.length, 1);
  assert.equal(fallbackFetches, 2, 'the source is usable again after the fallback cooldown');
} finally {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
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
const customOriginSource3 = nxCandidates({ sources: [nxRow] }, 'https://nxsha.fixture');
assert.equal(customOriginSource3[0].headers.Referer, 'https://nxsha.fixture/', 'source-3 forwards its configured origin, not a hard-coded production origin');
assert.deepEqual(ownLanes(['rive-citadel', 'nitro', 'RIVE-shadow']), ['nitro']);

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
    assert(['nitro', 'castle'].includes(provider));
    nxRequested.push(provider);
    const row = provider === 'castle'
      ? nxRow
      : { url: 'https://cdn.nitro.example/master.m3u8', type: 'hls', label: '1080p | Hindi' };
    return Response.json({ _hash: seal({ sources: [row] }) });
  },
});
const nxRequested = [];
assert.deepEqual(nxAdapter.traits, ['aggregator']);
assert.equal(nxAdapter.discoveryTimeoutMs, 12_000);
const nxResolved = await nxAdapter.resolve({ type: 'movie', tmdbId: '550', signal: AbortSignal.timeout(1000) });
assert.deepEqual(nxRequested, ['nitro', 'castle'], 'Nxsha asks only available, allowlisted lanes and never its duplicate Rive lanes');
assert.equal(nxResolved.candidates.length, 2);
assert.equal(nxResolved.candidates.find(candidate => candidate.url === nxRow.url).headers.Referer, 'https://nxsha.fixture/');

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
