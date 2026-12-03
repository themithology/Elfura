import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { handleStreamRelay } from '../../dist/backend/relay.js';
import { openStreamTicket, sealStreamTicket } from '../../dist/backend/security.js';

const secret = crypto.randomBytes(32);
const siteReferer = 'https://nxsha.fixture/';
const masterUrl = 'https://cdn.fixture/master.m3u8';
const childUrl = 'https://cdn-variant.fixture/variant.m3u8';
const segmentUrl = 'https://cdn-segment.fixture/segment.ts';
const bareUrl = 'https://cdn.fixture/bare.m3u8';
const unmarkedUrl = 'https://cdn.fixture/unmarked.m3u8';
const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=320x180\nhttps://cdn-variant.fixture/variant.m3u8\n';
const leaf = `#EXTM3U\n#EXTINF:5,\n${segmentUrl}\n#EXT-X-ENDLIST\n`;
const calls = [];
const originalFetch = globalThis.fetch;
let server;

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const referer = new Headers(init.headers).get('referer');
  calls.push({ url, referer });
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
  const get = (ticket) => originalFetch(`${base}/api/v1/stream?t=${encodeURIComponent(ticket)}`);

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

  console.log('✓ Nxsha 403-only site Referer fallback, manifest cache, child playlists and segments');
} finally {
  globalThis.fetch = originalFetch;
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
}
