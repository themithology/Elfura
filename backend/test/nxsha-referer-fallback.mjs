import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { handleStreamRelay } from '../../dist/backend/relay.js';
import { openStreamTicket, sealStreamTicket } from '../../dist/backend/security.js';
import { diagnoseCandidatePlayback, verifyAndFilterCandidatesDetailed } from '../../dist/backend/sources/liveness.js';
import { sniffMediaBytes } from '../../dist/backend/sources/media-sniff.js';

const secret = crypto.randomBytes(32);
const siteReferer = 'https://nxsha.fixture/';
const masterUrl = 'https://cdn.fixture/master.m3u8';
const childUrl = 'https://cdn-variant.fixture/variant.m3u8';
const segmentUrl = 'https://cdn-segment.fixture/segment.ts';
const cssAsSegmentUrl = 'https://cdn-segment.fixture/player.css';
const mislabeledTsSegmentUrl = 'https://cdn-segment.fixture/segment.js';
const bareUrl = 'https://cdn.fixture/bare.m3u8';
const unmarkedUrl = 'https://cdn.fixture/unmarked.m3u8';
const mp4Url = 'https://cdn.fixture/uhd-2160.mp4';
const transientMp4Url = 'https://cdn.fixture/transient-uhd-502.mp4';
const transientManifestUrl = 'https://cdn.fixture/transient-manifest-502.m3u8';
const mislabeledMatroskaUrl = 'https://cdn.fixture/claimed-mp4.mkv';
const mislabeledWebmUrl = 'https://cdn.fixture/claimed-mp4.webm';
const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=320x180\nhttps://cdn-variant.fixture/variant.m3u8\n';
const leaf = `#EXTM3U\n#EXTINF:5,\n${segmentUrl}\n#EXT-X-ENDLIST\n`;
const calls = [];
const originalFetch = globalThis.fetch;
let server;
assert.equal(sniffMediaBytes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x42, 0x82, 0x88, ...Buffer.from('matroska')])), 'matroska');
assert.equal(sniffMediaBytes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x42, 0x82, 0x84, ...Buffer.from('webm')])), 'webm');

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const headers = new Headers(init.headers);
  const referer = headers.get('referer');
  const range = headers.get('range');
  calls.push({ url, referer, range });
  if (url === masterUrl) {
    return referer === siteReferer
      ? new Response(master, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
      : new Response('forbidden', { status: 403 });
  }
  if (url === childUrl) {
    return referer === siteReferer
      ? new Response(leaf, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
      : new Response('forbidden', { status: 403 });
  }
  if (url === bareUrl) {
    return referer
      ? new Response('referer breaks this valid bare host', { status: 403 })
      : new Response(leaf, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  }
  if (url === unmarkedUrl) return new Response('forbidden', { status: 403 });
  if (url === mp4Url) {
    if (referer !== siteReferer) return new Response('{"error":"referer required"}', {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
    const media = Buffer.concat([
      Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
      Buffer.alloc(1012),
    ]);
    return new Response(media, {
      status: 206,
      headers: {
        'content-type': 'video/mkv',
        'content-range': `bytes 0-${media.length - 1}/${media.length}`,
        'accept-ranges': 'bytes',
      },
    });
  }
  if (url === transientMp4Url) {
    return new Response('{"error":"upstream unavailable"}', {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (url === transientManifestUrl) {
    const attempts = calls.filter((call) => call.url === transientManifestUrl).length;
    return attempts === 1
      ? new Response('temporary edge failure', { status: 502 })
      : new Response(master, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  }
  if (url === mislabeledMatroskaUrl || url === mislabeledWebmUrl) {
    const media = url === mislabeledWebmUrl
      ? Buffer.concat([
          Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x42, 0x82, 0x84]),
          Buffer.from('webm'),
          Buffer.alloc(1000),
        ])
      : Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(1004)]);
    return new Response(media, {
      status: 206,
      headers: {
        'content-type': url === mislabeledMatroskaUrl ? 'video/x-matroska' : 'video/mkv',
        'content-range': `bytes 0-${media.length - 1}/${media.length}`,
        'accept-ranges': 'bytes',
      },
    });
  }
  if (url === cssAsSegmentUrl) {
    return new Response('body { color: red }', { headers: { 'content-type': 'text/css; charset=utf-8' } });
  }
  if (url === mislabeledTsSegmentUrl) {
    const bytes = Buffer.alloc(188 * 3);
    for (let offset = 0; offset < bytes.length; offset += 188) bytes[offset] = 0x47;
    return new Response(bytes, { headers: { 'content-type': 'application/javascript' } });
  }
  if (url === segmentUrl) {
    const bytes = Buffer.alloc(188 * 3);
    for (let offset = 0; offset < bytes.length; offset += 188) bytes[offset] = 0x47;
    const headers = { 'content-type': 'video/mp2t' };
    if (new Headers(init.headers).has('origin')) headers['access-control-allow-origin'] = '*';
    return new Response(bytes, { headers });
  }
  return new Response('not found', { status: 404 });
};

try {
  server = createServer((req, res) => {
    const params = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
    void handleStreamRelay(req, res, {
      secret,
      allowOrigin: '*',
      ticketParam: params.get('t') || '',
      streamPath: '/api/v1/stream',
      relayMode: 'hybrid',
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (ticket, init) => originalFetch(`${base}/api/v1/stream?t=${encodeURIComponent(ticket)}`, init);

  const markedTicket = sealStreamTicket(secret, {
    u: masterUrl,
    h: { Referer: 'https://wrong.fixture/' },
    k: 'm',
    rf: siteReferer,
  });
  const first = await get(markedTicket);
  assert.equal(first.status, 200, 'a 403 manifest is retried with the Source 3 site Referer');
  const firstBody = await first.text();
  assert.match(firstBody, /^#EXTM3U/);
  assert.equal(calls.length, 2, 'fallback happens once after the initial request');
  assert.equal(calls[0].referer, 'https://wrong.fixture/', 'the existing row header is tried first');
  assert.equal(calls[1].referer, siteReferer, 'the fallback uses the Source 3 site Referer');

  const childLine = firstBody.split(/\r?\n/).find((line) => line.startsWith('/api/v1/stream?t='));
  assert(childLine, 'the master playlist child is relayed');
  const childTicket = openStreamTicket(secret, new URL(childLine, base).searchParams.get('t'));
  assert.equal(childTicket?.h?.Referer, siteReferer, 'the successful fallback header propagates to child playlists');
  assert.equal(childTicket?.rf, undefined, 'child requests use the learned header directly, without another fallback marker');
  assert.equal(childTicket?.fp, 1, 'fallback descendants stay relayed so CDN offload cannot drop the Referer');

  const afterMasterFetch = calls.length;
  const cached = await get(markedTicket);
  assert.equal(cached.status, 200);
  assert.equal(calls.length, afterMasterFetch, 'fallback manifests are cached under the headers that worked');
  const cachedBody = await cached.text();
  const cachedChildLine = cachedBody.split(/\r?\n/).find((line) => line.startsWith('/api/v1/stream?t='));
  assert(cachedChildLine, 'a cached fallback manifest still rewrites its child');
  const cachedChildTicket = openStreamTicket(secret, new URL(cachedChildLine, base).searchParams.get('t'));
  assert.equal(cachedChildTicket?.fp, 1, 'cached fallback manifests keep descendants relayed too');

  const childResponse = await get(new URL(childLine, base).searchParams.get('t'));
  assert.equal(childResponse.status, 200, 'the child manifest is fetched with the propagated Referer');
  const childBody = await childResponse.text();
  const segmentLine = childBody.split(/\r?\n/).find((line) => line.startsWith('/api/v1/stream?t='));
  assert(segmentLine, 'media segments remain relayed');
  const segmentTicket = openStreamTicket(secret, new URL(segmentLine, base).searchParams.get('t'));
  assert.equal(segmentTicket?.h?.Referer, siteReferer, 'the working Referer propagates to media segments too');
  const segmentResponse = await get(new URL(segmentLine, base).searchParams.get('t'));
  assert.equal(segmentResponse.status, 200);
  await segmentResponse.arrayBuffer();
  assert(calls.some((call) => call.url === segmentUrl && call.referer === siteReferer), 'the cross-origin media request keeps the working Referer');

  const beforeTransientManifest = calls.filter((call) => call.url === transientManifestUrl).length;
  const transientManifestTicket = sealStreamTicket(secret, { u: transientManifestUrl, k: 'm' });
  const recoveredManifest = await get(transientManifestTicket);
  assert.equal(recoveredManifest.status, 200,
    'a transient HLS manifest 502 is retried and can recover before player failover');
  assert.match(await recoveredManifest.text(), /^#EXTM3U/);
  const manifestRetries = calls.filter((call) => call.url === transientManifestUrl).slice(beforeTransientManifest);
  assert.equal(manifestRetries.length, 2, 'playlist retry is bounded to one retry before success');

  const cssAsSegmentTicket = sealStreamTicket(secret, { u: cssAsSegmentUrl, k: 'a' });
  const rejectedCssSegment = await get(cssAsSegmentTicket);
  assert.equal(rejectedCssSegment.status, 502,
    'a CSS player asset must not be returned as a successful HLS media fragment');
  assert.equal((await rejectedCssSegment.json()).error, 'upstream returned non-media segment content');

  const mislabeledTsTicket = sealStreamTicket(secret, { u: mislabeledTsSegmentUrl, k: 'a' });
  const normalizedTsSegment = await get(mislabeledTsTicket);
  assert.equal(normalizedTsSegment.status, 200,
    'a valid transport stream must survive even when its upstream MIME says JavaScript');
  assert.equal(normalizedTsSegment.headers.get('content-type'), 'video/mp2t',
    'recognized transport bytes are normalized to the correct media MIME');
  assert.equal((await normalizedTsSegment.arrayBuffer()).byteLength, 188 * 3);

  const beforeBareFetches = calls.filter((call) => call.url === bareUrl).length;
  const bareTicket = sealStreamTicket(secret, { u: bareUrl, k: 'm', rf: siteReferer });
  const bareResponse = await get(bareTicket);
  assert.equal(bareResponse.status, 200, 'a valid bare host still works');
  await bareResponse.text();
  const bareCalls = calls.filter((call) => call.url === bareUrl);
  assert.equal(bareCalls.length, beforeBareFetches + 1, 'a successful bare request does not incur a Referer retry');
  assert.equal(bareCalls.at(-1).referer, null, 'the fallback header is not added unless needed');

  const beforeUnmarked = calls.length;
  const unmarkedTicket = sealStreamTicket(secret, { u: unmarkedUrl, k: 'm' });
  const unmarkedResponse = await get(unmarkedTicket);
  assert.equal(unmarkedResponse.status, 403, 'other sources do not receive the Source 3 fallback behavior');
  await unmarkedResponse.text();
  assert.equal(calls.length, beforeUnmarked + 1, 'unmarked sources are not retried');

  const beforeMp4Relay = calls.filter((call) => call.url === mp4Url).length;
  const mp4Ticket = sealStreamTicket(secret, {
    u: mp4Url,
    h: { 'User-Agent': 'fixture' },
    k: 'a',
    rf: siteReferer,
  });
  const mp4Response = await get(mp4Ticket, { headers: { range: 'bytes=0-1023' } });
  assert.equal(mp4Response.status, 206, 'a direct MP4 media 403 is retried with the encrypted Source 3 site Referer');
  assert.equal(mp4Response.headers.get('content-type'), 'video/mp4',
    'a byte-sniffed ISO-BMFF payload is corrected when the Source 3 CDN labels it Matroska');
  await mp4Response.arrayBuffer();
  const mp4RelayCalls = calls.filter((call) => call.url === mp4Url).slice(beforeMp4Relay);
  assert.equal(mp4RelayCalls.length, 2, 'the direct media fallback is attempted exactly once');
  assert.equal(mp4RelayCalls[0].referer, null, 'the direct media first attempt keeps its original headers');
  assert.equal(mp4RelayCalls[1].referer, siteReferer, 'the direct media retry sends the provider site Referer');
  assert.deepEqual(mp4RelayCalls.map((call) => call.range), ['bytes=0-1023', 'bytes=0-1023'],
    'the byte range survives the 403-only retry');
  const beforeLearnedMp4Request = calls.filter((call) => call.url === mp4Url).length;
  const learnedMp4Response = await get(mp4Ticket, { headers: { range: 'bytes=0-1023' } });
  assert.equal(learnedMp4Response.status, 206);
  await learnedMp4Response.arrayBuffer();
  const learnedMp4Calls = calls.filter((call) => call.url === mp4Url).slice(beforeLearnedMp4Request);
  assert.equal(learnedMp4Calls.length, 1, 'a successful fallback is reused for later byte ranges');
  assert.equal(learnedMp4Calls[0].referer, siteReferer);

  const matroskaTicket = sealStreamTicket(secret, {
    u: mislabeledMatroskaUrl,
    k: 'a',
    rf: siteReferer,
  });
  const matroskaResponse = await get(matroskaTicket, { headers: { range: 'bytes=0-1023' } });
  assert.equal(matroskaResponse.status, 415,
    'the Source 3 MP4 relay rejects a genuine Matroska payload instead of sending an unsupported file');
  assert.equal(matroskaResponse.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.match(await matroskaResponse.text(), /not browser-playable/);

  const webmTicket = sealStreamTicket(secret, {
    u: mislabeledWebmUrl,
    k: 'a',
    rf: siteReferer,
  });
  const webmResponse = await get(webmTicket, { headers: { range: 'bytes=0-1023' } });
  assert.equal(webmResponse.headers.get('content-type'), 'video/webm',
    'a sniffed WebM payload receives a browser-supported MIME type');
  await webmResponse.arrayBuffer();

  const mp4Candidate = {
    url: mp4Url,
    type: 'mp4',
    quality: '2160p',
    headers: { 'User-Agent': 'fixture' },
    fallbackReferer: siteReferer,
  };
  const beforeDiagnostic = calls.filter((call) => call.url === mp4Url).length;
  const playbackDiagnostic = await diagnoseCandidatePlayback(mp4Candidate, 'full');
  assert.equal(playbackDiagnostic.media.status, 'ok', 'the playback-path diagnostic recognizes the retried MP4 range');
  assert.equal(playbackDiagnostic.refererFallbackUsed, true);
  assert.equal(playbackDiagnostic.browserPlaybackChecked, false, 'a server-side range probe is not browser decode proof');
  const diagnosticCalls = calls.filter((call) => call.url === mp4Url).slice(beforeDiagnostic);
  assert.equal(diagnosticCalls.length, 2, 'the playback-path probe retries one direct media 403');
  assert.equal(diagnosticCalls[0].referer, null);
  assert.equal(diagnosticCalls[1].referer, siteReferer);

  const beforeLiveness = calls.filter((call) => call.url === mp4Url).length;
  const liveness = await verifyAndFilterCandidatesDetailed([mp4Candidate]);
  assert.equal(liveness.verifiedAliveCount, 1, 'Source 3 MP4 liveness honors the same 403-only Referer fallback');
  assert.equal(liveness.probedAlive.has(mp4Url), true);
  const livenessCalls = calls.filter((call) => call.url === mp4Url).slice(beforeLiveness);
  assert.equal(livenessCalls.length, 2, 'the liveness probe retries one direct media 403');
  assert.equal(livenessCalls[0].referer, null);
  assert.equal(livenessCalls[1].referer, siteReferer);

  const mislabeledMatroskaCandidate = {
    url: mislabeledMatroskaUrl,
    type: 'mp4',
    quality: '2160p',
    fallbackReferer: siteReferer,
  };
  const matroskaLiveness = await verifyAndFilterCandidatesDetailed([mislabeledMatroskaCandidate]);
  assert.equal(matroskaLiveness.verifiedAliveCount, 0,
    'a reachable Matroska response cannot verify an advertised MP4 as browser-playable');
  assert.equal(matroskaLiveness.probedDead.has(mislabeledMatroskaUrl), true);
  assert.equal(matroskaLiveness.candidates.length, 0,
    'a genuine Matroska file is excluded from the player MP4 options');

  const transientUhdCandidate = {
    url: transientMp4Url,
    type: 'mp4',
    quality: '2160p',
    fallbackReferer: siteReferer,
  };
  const transientLiveness = await verifyAndFilterCandidatesDetailed([transientUhdCandidate]);
  assert.equal(transientLiveness.verifiedAliveCount, 0,
    'a 502 JSON response cannot verify the provider-declared UHD quality');
  assert.equal(transientLiveness.probedAlive.has(transientMp4Url), false);
  assert.equal(transientLiveness.probedDead.has(transientMp4Url), false,
    'a transient 502 remains unknown instead of permanently deleting a possibly recoverable lane');
  assert.equal(transientLiveness.candidates.length, 1,
    'the unverified lane remains a fallback, distinct from a confirmed playable source');
  assert.equal(transientLiveness.candidates[0].quality, '2160p',
    'the provider label remains a claim and is not converted into liveness evidence');
  assert.equal(transientLiveness.candidates[0].measuredThisRequest, undefined);

  console.log('✓ Nxsha 403-only Referer fallback, container rejection, and unverified 502 handling');
} finally {
  globalThis.fetch = originalFetch;
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
}
