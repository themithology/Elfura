import assert from 'node:assert/strict';
import http from 'node:http';
import {
  bindPlaybackStreamTickets,
  createStreamTicketBinding,
  openStreamTicket,
  sealStreamTicket,
  verifyStreamTicketBinding,
} from '../../dist/backend/security.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { handleStreamRelay, rewriteDashManifest, rewriteHlsManifest } from '../../dist/backend/relay.js';

const previousNodeEnv = process.env.NODE_ENV;
const previousLoopback = process.env.ELFURA_ALLOW_LOOPBACK_TEST;
process.env.NODE_ENV = 'test';
process.env.ELFURA_ALLOW_LOOPBACK_TEST = '1';

const secret = Buffer.alloc(32, 0x5a);
const configSecret = 'stream-ticket-binding-regression-secret';
assert.equal(loadBackendConfig({ NODE_ENV: 'production', ELFURA_SECRET: configSecret }).bindStreamTickets, true,
  'production enables server-side ticket binding by default');
assert.equal(loadBackendConfig({ NODE_ENV: 'production', ELFURA_SECRET: configSecret, BIND_STREAM_TICKETS: '0' }).bindStreamTickets, false,
  'operators can explicitly disable viewer binding for a controlled rollback');
assert.equal(loadBackendConfig({ NODE_ENV: 'development', ELFURA_SECRET: configSecret }).bindStreamTickets, false,
  'development remains opt-in unless explicitly enabled');
const viewerIp = '198.51.100.10';
const viewerUa = 'ElfuraStreamTicketBindingTest/1.0';
const requestFor = (ip = viewerIp, ua = viewerUa) => ({
  headers: { 'cf-connecting-ip': ip, 'user-agent': ua },
  socket: { remoteAddress: '127.0.0.1' },
});
const ticketFromUrl = (raw, base = 'https://embed.example') => new URL(raw, base).searchParams.get('t');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function close(server) {
  if (!server?.listening) return;
  const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server.closeAllConnections?.();
  await closed;
}

let upstream;
let relay;
let upstreamRequests = 0;
const upstreamRanges = [];

try {
  const unboundRoot = sealStreamTicket(secret, {
    u: 'https://media.example/master.m3u8',
    k: 'm',
  });
  const sourceResponse = {
    ok: true,
    primary: { url: `/api/v1/stream?t=${encodeURIComponent(unboundRoot)}` },
    sources: [{
      url: `/api/v1/stream?t=${encodeURIComponent(unboundRoot)}`,
      audioTracks: [{ url: `/api/v1/stream?t=${encodeURIComponent(unboundRoot)}` }],
      subtitles: [{ url: 'https://captions.example/en.vtt' }],
    }],
  };
  const boundResponse = bindPlaybackStreamTickets(sourceResponse, secret, requestFor());
  assert.notEqual(boundResponse, sourceResponse, 'binding returns a viewer-specific copy instead of mutating shared resolver data');
  assert.equal(sourceResponse.primary.url, `/api/v1/stream?t=${encodeURIComponent(unboundRoot)}`,
    'the shared resolver response remains unchanged');
  assert.equal(boundResponse.sources[0].subtitles[0].url, sourceResponse.sources[0].subtitles[0].url,
    'non-relay URLs remain untouched');

  const expectedBinding = createStreamTicketBinding(secret, requestFor());
  assert.match(expectedBinding, /^[A-Za-z0-9_-]{43}$/);
  for (const url of [boundResponse.primary.url, boundResponse.sources[0].url, boundResponse.sources[0].audioTracks[0].url]) {
    const payload = openStreamTicket(secret, ticketFromUrl(url));
    assert.equal(payload?.vb, expectedBinding, 'all returned source and audio tickets carry the server binding');
    assert.equal(payload?.fp, 1, 'viewer-bound tickets force the full relay path');
  }
  assert.equal(verifyStreamTicketBinding(secret, requestFor(), expectedBinding), true);
  assert.equal(verifyStreamTicketBinding(secret, requestFor('198.51.100.11'), expectedBinding), false,
    'a different client IP cannot replay the ticket');
  assert.equal(verifyStreamTicketBinding(secret, requestFor(viewerIp, 'DifferentBrowser/1.0'), expectedBinding), false,
    'a different User-Agent cannot replay the ticket');
  assert.equal(createStreamTicketBinding(secret, {
    headers: { 'x-forwarded-for': `${viewerIp}, 10.0.0.2`, 'user-agent': viewerUa },
    socket: { remoteAddress: '192.0.2.5' },
  }), expectedBinding, 'the first X-Forwarded-For address is used behind a non-Cloudflare proxy');
  assert.equal(createStreamTicketBinding(secret, {
    headers: {
      'cf-connecting-ip': viewerIp,
      'x-forwarded-for': '198.51.100.99, 10.0.0.2',
      'user-agent': viewerUa,
    },
    socket: { remoteAddress: '192.0.2.5' },
  }), expectedBinding, 'CF-Connecting-IP takes precedence over forwarded chains');
  assert.equal(createStreamTicketBinding(secret, {
    headers: { 'user-agent': viewerUa },
    socket: { remoteAddress: viewerIp },
  }), expectedBinding, 'direct connections fall back to the socket peer address');

  const offloadCandidate = 'https://cdn.example.com/movie/70000/720/seg_0001.ts';
  const boundHlsManifest = rewriteHlsManifest(
    ['#EXTM3U', '#EXTINF:2,', 'seg_0001.ts'].join('\n'),
    'https://cdn.example.com/movie/70000/720/index.m3u8',
    undefined,
    secret,
    '/api/v1/stream',
    undefined,
    {
      viewerBinding: expectedBinding,
      allowedOffloadBuckets: ['https://cdn.example.com/movie'],
      offloadRequireHttps: true,
    },
  );
  assert.ok(!boundHlsManifest.includes(offloadCandidate),
    'viewer-bound HLS output cannot offload even an otherwise eligible CDN segment');
  const boundHlsChild = boundHlsManifest.split('\n').find((line) => line.startsWith('/api/v1/stream?'));
  assert.ok(boundHlsChild, 'the normally offloadable HLS segment stays behind the relay when bound');
  assert.equal(openStreamTicket(secret, ticketFromUrl(boundHlsChild))?.vb, expectedBinding,
    'the bound HLS segment ticket retains the viewer fingerprint');

  const dashManifest = rewriteDashManifest(
    '<MPD><Period><SegmentList><SegmentURL media="segment.m4s"/></SegmentList></Period></MPD>',
    'https://media.example/manifest.mpd',
    undefined,
    secret,
    '/api/v1/stream',
    { forceProxy: true, viewerBinding: expectedBinding },
  );
  const dashUrl = dashManifest.match(/media="([^"]+)"/)?.[1];
  assert.ok(dashUrl, 'DASH segment references are rewritten');
  assert.equal(openStreamTicket(secret, ticketFromUrl(dashUrl))?.vb, expectedBinding,
    'DASH child tickets carry the same server-side viewer binding');
  const dashTemplateManifest = rewriteDashManifest(
    '<MPD><Period><SegmentTemplate media="segment-$Number$.m4s"/></Period></MPD>',
    'https://media.example/manifest.mpd',
    undefined,
    secret,
    '/api/v1/stream',
    { forceProxy: true, viewerBinding: expectedBinding },
  );
  const dashTemplateUrl = dashTemplateManifest.match(/media="([^"]+)"/)?.[1];
  assert.ok(dashTemplateUrl, 'DASH template references are rewritten');
  assert.equal(openStreamTicket(secret, ticketFromUrl(dashTemplateUrl))?.vb, expectedBinding,
    'dynamic DASH template tickets preserve the viewer binding across segment substitutions');

  upstream = http.createServer((req, res) => {
    upstreamRequests += 1;
    if (req.url === '/master.m3u8') {
      const body = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nleaf.m3u8\n';
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': String(Buffer.byteLength(body)) });
      res.end(body);
      return;
    }
    if (req.url === '/leaf.m3u8') {
      const body = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST\n';
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': String(Buffer.byteLength(body)) });
      res.end(body);
      return;
    }
    if (req.url === '/segment.ts') {
      const body = Buffer.alloc(188 * 2);
      body[0] = 0x47;
      body[188] = 0x47;
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(body.byteLength) });
      res.end(body);
      return;
    }
    if (req.url === '/movie.mp4') {
      const full = Buffer.from('0123456789abcdef');
      const range = req.headers.range;
      upstreamRanges.push(range ?? null);
      const match = typeof range === 'string' ? range.match(/^bytes=(\d+)-(\d*)$/) : null;
      if (match) {
        const start = Number(match[1]);
        const end = Math.min(match[2] ? Number(match[2]) : full.length - 1, full.length - 1);
        const body = full.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(body.byteLength),
          'Content-Range': `bytes ${start}-${end}/${full.length}`,
          'Accept-Ranges': 'bytes',
        });
        res.end(body);
      } else {
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(full.byteLength),
          'Accept-Ranges': 'bytes',
        });
        res.end(full);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await listen(upstream);
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

  relay = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://relay.invalid');
    void handleStreamRelay(req, res, {
      secret,
      allowOrigin: '*',
      ticketParam: url.searchParams.get('t') || '',
      relayMode: 'hybrid',
      requireHttpsOffload: false,
      requireViewerBinding: true,
    }).catch((error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(error instanceof Error ? error.message : 'relay test error');
    });
  });
  await listen(relay);
  const relayBase = `http://127.0.0.1:${relay.address().port}`;
  const requestRelay = (ticket, ip = viewerIp, ua = viewerUa, extraHeaders = {}) => fetch(
    `${relayBase}/api/v1/stream?t=${encodeURIComponent(ticket)}`,
    { headers: { ...extraHeaders, 'cf-connecting-ip': ip, 'user-agent': ua, 'sec-fetch-site': 'same-origin' } },
  );

  const rootTicket = sealStreamTicket(secret, {
    u: `${upstreamBase}/master.m3u8`,
    k: 'm',
    vb: expectedBinding,
    fp: 1,
  });
  const rootResponse = await requestRelay(rootTicket);
  assert.equal(rootResponse.status, 200, 'the issuing viewer can fetch the root manifest');
  assert.equal(rootResponse.headers.get('cache-control'), 'private, no-store, max-age=0',
    'viewer-bound manifests cannot be served from a CDN cache before checking the current request');
  assert.equal(rootResponse.headers.get('cdn-cache-control'), 'no-store');
  const rootManifest = await rootResponse.text();
  assert.doesNotMatch(rootManifest, /leaf\.m3u8/, 'full-relay manifests do not expose the upstream child URL');
  const leafUrl = rootManifest.split(/\r?\n/).find((line) => line.startsWith('/api/v1/stream?'));
  assert.ok(leafUrl, 'the master manifest rewrites its child playlist through the relay');
  const leafTicket = ticketFromUrl(leafUrl, relayBase);
  const leafPayload = openStreamTicket(secret, leafTicket);
  assert.equal(leafPayload?.vb, expectedBinding, 'child playlist tickets inherit the viewer binding');
  assert.equal(leafPayload?.fp, 1, 'child playlists preserve forced relay mode');

  const requestsBeforeWrongIp = upstreamRequests;
  const wrongIpRoot = await requestRelay(rootTicket, '198.51.100.11');
  assert.equal(wrongIpRoot.status, 403, 'a copied root URL is rejected from another IP');
  assert.equal(upstreamRequests, requestsBeforeWrongIp, 'a rejected replay never reaches the upstream host');
  const wrongUaRoot = await requestRelay(rootTicket, viewerIp, 'OtherUA/1.0');
  assert.equal(wrongUaRoot.status, 403, 'a copied root URL is rejected from another User-Agent');
  assert.equal(upstreamRequests, requestsBeforeWrongIp, 'a rejected fingerprint never fetches upstream');

  const unboundTicket = sealStreamTicket(secret, { u: `${upstreamBase}/master.m3u8`, k: 'm' });
  const legacy = await requestRelay(unboundTicket);
  assert.equal(legacy.status, 403, 'strict production mode rejects legacy/unbound tickets');

  const leafResponse = await requestRelay(leafTicket);
  assert.equal(leafResponse.status, 200, 'the bound viewer can fetch the child playlist');
  const leafManifest = await leafResponse.text();
  const segmentUrl = leafManifest.split(/\r?\n/).find((line) => line.startsWith('/api/v1/stream?'));
  assert.ok(segmentUrl, 'the leaf playlist rewrites its media segment through the relay');
  const segmentTicket = ticketFromUrl(segmentUrl, relayBase);
  const segmentPayload = openStreamTicket(secret, segmentTicket);
  assert.equal(segmentPayload?.vb, expectedBinding, 'segment tickets inherit the viewer binding');

  const requestsBeforeWrongSegmentIp = upstreamRequests;
  const wrongIpSegment = await requestRelay(segmentTicket, '198.51.100.11');
  assert.equal(wrongIpSegment.status, 403, 'each child segment is checked, not only the first manifest');
  assert.equal(upstreamRequests, requestsBeforeWrongSegmentIp, 'rejected segment requests never reach upstream');
  const segmentResponse = await requestRelay(segmentTicket);
  assert.equal(segmentResponse.status, 200, 'the issuing viewer can fetch a bound binary segment');
  assert.equal(segmentResponse.headers.get('cache-control'), 'private, no-store, max-age=0',
    'bound media bytes are not CDN-cached, so another viewer cannot skip relay verification');
  assert.equal((await segmentResponse.arrayBuffer()).byteLength, 376);

  const mp4Ticket = sealStreamTicket(secret, {
    u: `${upstreamBase}/movie.mp4`,
    k: 'a',
    vb: expectedBinding,
  });
  const ranged = await requestRelay(mp4Ticket, viewerIp, viewerUa, { range: 'bytes=5-10' });
  assert.equal(ranged.status, 206, 'bound MP4 byte-range requests keep their partial-content response');
  assert.equal(ranged.headers.get('content-range'), 'bytes 5-10/16');
  assert.equal(ranged.headers.get('accept-ranges'), 'bytes');
  assert.equal(ranged.headers.get('cache-control'), 'private, no-store, max-age=0',
    'bound range responses are never shared through a CDN cache');
  assert.equal(await ranged.text(), '56789a', 'the requested MP4 byte window reaches the viewer intact');
  assert.equal(upstreamRanges.at(-1), 'bytes=5-10', 'the relay forwards the viewer Range header upstream');
  const requestsBeforeWrongRangeIp = upstreamRequests;
  const wrongIpRange = await requestRelay(mp4Ticket, '198.51.100.11', viewerUa, { range: 'bytes=5-10' });
  assert.equal(wrongIpRange.status, 403, 'MP4 ranges are also rejected for a mismatched viewer');
  assert.equal(upstreamRequests, requestsBeforeWrongRangeIp, 'rejected range replays do not reach the media origin');

  console.log('✓ Stream tickets are server-bound to viewer IP/UA, child manifests and segments inherit the check, bound responses are no-store, MP4 ranges survive, and CDN offload is disabled.');
} finally {
  await close(relay);
  await close(upstream);
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousLoopback === undefined) delete process.env.ELFURA_ALLOW_LOOPBACK_TEST;
  else process.env.ELFURA_ALLOW_LOOPBACK_TEST = previousLoopback;
}
