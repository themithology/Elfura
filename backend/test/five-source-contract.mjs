import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { APPROVED_SOURCES, approvedSourceIds } from '../../dist/backend/sources/index.js';
import { citadelCandidates } from '../../dist/backend/sources/citadel.js';
import { createGreyboxAdapter, greyboxCandidates } from '../../dist/backend/sources/greybox.js';
import { nxCandidates } from '../../dist/backend/sources/nxsha.js';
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

// One in-call retry handles a transient 429. If the provider still refuses
// the title, suppress only that title briefly; other titles remain usable and
// the expired title is tried again after the cooldown.
const greyboxAdapter = createGreyboxAdapter({ origin: 'https://greybox.fixture' });
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
let fakeNow = originalNow();
let greyboxFetches = 0;
Date.now = () => fakeNow;
globalThis.fetch = async () => {
  greyboxFetches += 1;
  if (greyboxFetches <= 2) return new Response('throttled', { status: 429 });
  return new Response(JSON.stringify({ sources: [
    { url: '/api/media?fixture=hindi', type: 'hls', language: 'hin', quality: '1080p' },
  ] }), { headers: { 'content-type': 'application/json' } });
};
try {
  const title = { type: 'movie', tmdbId: '550' };
  const firstGreyboxResolve = await greyboxAdapter.resolve(title);
  assert.equal(firstGreyboxResolve.candidates.length, 0, 'a repeated 429 is not offered as a stream');
  assert.equal(greyboxFetches, 2, 'Source 2 retries one 429 once inside the call');

  const cooledTitleResolve = await greyboxAdapter.resolve(title);
  assert.equal(cooledTitleResolve.candidates.length, 0, 'a throttled title stays empty during cooldown');
  assert.equal(greyboxFetches, 2, 'the cooldown prevents repeat requests for the same title');

  const otherTitleResolve = await greyboxAdapter.resolve({ type: 'movie', tmdbId: '551' });
  assert.equal(otherTitleResolve.candidates.length, 1, 'the cooldown is per-title, not source-wide');
  assert.equal(greyboxFetches, 3);

  fakeNow += 45_001;
  const recoveredTitleResolve = await greyboxAdapter.resolve(title);
  assert.equal(recoveredTitleResolve.candidates.length, 1, 'Source 2 is retried after the title cooldown expires');
  assert.equal(greyboxFetches, 4);
} finally {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
}

const source3 = nxCandidates({ sources: [
  { url: 'https://catflix.nxstreamhub.workers.dev/hls/fixture/master.m3u8', type: 'hls', label: '1080p | Hindi' },
] });
assert.equal(source3.length, 1);
assert.equal(source3[0].claimedAudioLang, 'hi');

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
