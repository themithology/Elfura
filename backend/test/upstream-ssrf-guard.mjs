// SSRF guard regression: IPv4-mapped IPv6 literals and redirect hops must be
// validated *before* the socket is dialed.
//
// Two real gaps are locked down here:
//   1. The URL parser canonicalizes https://[::ffff:127.0.0.1]/ to the hex form
//      ::ffff:7f00:1, which the dotted-quad private-IP check never saw — mapped
//      loopback and cloud-metadata targets passed the gate.
//   2. Native redirect:'follow' dialed the redirect target before any check
//      ran; only the final res.url was inspected afterwards, so a public
//      upstream could bounce the relay into internal addresses (blind SSRF).
//
// The relay e2e cases use two loopback listeners: a "safe" hop that must still
// be followed (no playback regression), and a mapped-IPv6 hop that must be
// rejected before the second listener records a single hit.
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createStreamTicketBinding,
  isSafeUpstreamUrl,
  sealStreamTicket,
} from '../../dist/backend/security.js';
import { fetchWithSafeUpstreamRedirects } from '../../dist/backend/restricted-fetch.js';
import { handleStreamRelay } from '../../dist/backend/relay.js';
import { cachedCandidateEvidence } from '../../dist/backend/sources/liveness.js';

const previousNodeEnv = process.env.NODE_ENV;
const previousLoopback = process.env.ELFURA_ALLOW_LOOPBACK_TEST;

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

try {
  /* ------------------------------------------------------------------ */
  /* 1. Production-mode allow-list (loopback escape disabled)            */
  /* ------------------------------------------------------------------ */
  process.env.NODE_ENV = 'production';
  delete process.env.ELFURA_ALLOW_LOOPBACK_TEST;

  const productionBlocked = [
    // The mapped-IPv6 gap: hex-canonical forms of private IPv4.
    'https://[::ffff:127.0.0.1]/x',
    'https://[::ffff:7f00:1]/x',
    'https://[::ffff:169.254.169.254]/x',
    'https://[::ffff:a9fe:a9fe]/x',
    'https://[::ffff:10.0.0.1]/x',
    'https://[::ffff:c0a8:1]/x',
    'https://[::ffff:ac10:1]/x',
    'https://[::ffff:6440:1]/x',
    // IPv4-embedding special-purpose ranges fail closed.
    'https://[64:ff9b::7f00:1]/x',
    'https://[2002:7f00:1::]/x',
    // Ordinary private/special literals.
    'https://127.0.0.1/x',
    'https://10.0.0.1/x',
    'https://169.254.169.254/x',
    'https://100.64.0.1/x',
    'https://0x7f000001/x',
    'https://2130706433/x',
    'https://[::1]/x',
    'https://[fd00::1]/x',
    'https://[fe80::1]/x',
    'https://[fc00::1]/x',
    'https://[ff02::1]/x',
    'https://localhost/x',
    'https://metadata.google.internal/x',
    'https://foo.local/x',
    'ftp://cdn.example.com/x',
  ];
  for (const url of productionBlocked) {
    assert.equal(isSafeUpstreamUrl(url), false, `production must refuse ${url}`);
  }
  const productionAllowed = [
    'https://cdn.example.com/master.m3u8',
    'http://media.example:8443/seg.ts',
    'https://[2606:4700::1111]/x',
    'https://[::ffff:808:808]/x', // public mapped (8.8.8.8) stays allowed
  ];
  for (const url of productionAllowed) {
    assert.equal(isSafeUpstreamUrl(url), true, `production must allow ${url}`);
  }

  /* ------------------------------------------------------------------ */
  /* 2. Test-mode: the loopback escape never opens for mapped forms      */
  /* ------------------------------------------------------------------ */
  process.env.NODE_ENV = 'test';
  process.env.ELFURA_ALLOW_LOOPBACK_TEST = '1';
  assert.equal(isSafeUpstreamUrl('http://127.0.0.1:9999/seg.ts'), true,
    'the test flag keeps dotted loopback fixtures working');
  assert.equal(isSafeUpstreamUrl('http://[::ffff:7f00:1]:9999/seg.ts'), false,
    'the test flag must not admit the mapped form of the same loopback address');
  assert.equal(isSafeUpstreamUrl('https://[::ffff:a9fe:a9fe]/x'), false,
    'cloud metadata stays blocked even under the test flag');

  /* ------------------------------------------------------------------ */
  /* 3. Redirect helper: validate every hop before dialing it            */
  /* ------------------------------------------------------------------ */
  let entryRedirectTo = '';
  let targetHits = 0;
  let transientSegmentAttempts = 0;
  const target = http.createServer((req, res) => {
    targetHits += 1;
    if (req.url === '/transient.ts') {
      transientSegmentAttempts += 1;
      if (transientSegmentAttempts === 1) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end('{"error":"edge temporarily unavailable"}');
        return;
      }
      const segment = Buffer.alloc(564);
      for (const offset of [0, 188, 376]) segment[offset] = 0x47;
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(segment.length) });
      res.end(segment);
      return;
    }
    if (req.url === '/matroska.mp4') {
      const container = Buffer.alloc(4096);
      container.set([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x88, ...Buffer.from('matroska')]);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(container.length) });
      res.end(container);
      return;
    }
    const body = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg.ts\n#EXT-X-ENDLIST\n';
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': String(Buffer.byteLength(body)) });
    res.end(body);
  });
  const entry = http.createServer((req, res) => {
    res.writeHead(302, { Location: entryRedirectTo });
    res.end();
  });
  await listen(target);
  await listen(entry);
  const targetBase = `http://127.0.0.1:${target.address().port}`;
  const entryBase = `http://127.0.0.1:${entry.address().port}`;

  // 3a. A safe loopback redirect still follows (playback must not regress).
  entryRedirectTo = `${targetBase}/leaf.m3u8`;
  const followed = await fetchWithSafeUpstreamRedirects(`${entryBase}/go.m3u8`, { method: 'GET' });
  assert.equal(followed.status, 200, 'a validated redirect hop is followed');
  assert.equal(followed.url, `${targetBase}/leaf.m3u8`, 'the final URL is exposed for manifest resolution');
  await followed.body?.cancel();
  assert.equal(targetHits, 1, 'the safe hop reached the target listener');

  // 3b. A mapped-loopback redirect is rejected before the target is dialed.
  const hitsBeforeBlocked = targetHits;
  entryRedirectTo = `http://[::ffff:7f00:1]:${target.address().port}/leaf.m3u8`;
  await assert.rejects(
    () => fetchWithSafeUpstreamRedirects(`${entryBase}/go.m3u8`, { method: 'GET' }),
    /blocked unsafe upstream redirect/,
    'the mapped loopback hop throws instead of being fetched',
  );
  assert.equal(targetHits, hitsBeforeBlocked, 'the rejected hop never touched the target listener');

  // 3c. A metadata-IP redirect is rejected before the socket is dialed.
  entryRedirectTo = 'http://169.254.169.254/latest/meta-data/';
  await assert.rejects(
    () => fetchWithSafeUpstreamRedirects(`${entryBase}/go.m3u8`, { method: 'GET' }),
    /blocked unsafe upstream redirect/,
    'cloud metadata is refused pre-dial',
  );

  /* ------------------------------------------------------------------ */
  /* 4. Relay e2e: the media byte path carries the same guard            */
  /* ------------------------------------------------------------------ */
  const secret = Buffer.alloc(32, 0x77);
  const viewerIp = '198.51.100.44';
  const viewerUa = 'ElfuraSsrfGuardTest/1.0';
  const requestFor = () => ({
    headers: { 'cf-connecting-ip': viewerIp, 'user-agent': viewerUa },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const expectedBinding = createStreamTicketBinding(secret, requestFor());
  const relay = http.createServer((req, res) => {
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
  const requestRelay = (ticket) => fetch(
    `${relayBase}/api/v1/stream?t=${encodeURIComponent(ticket)}`,
    { headers: { 'cf-connecting-ip': viewerIp, 'user-agent': viewerUa, 'sec-fetch-site': 'same-origin' } },
  );

  try {
    // 4a. Safe redirect through the full relay still serves the manifest.
    //     Each case uses its own entry path: manifest responses are cached
    //     per ticket URL, so sharing one would short-circuit 4b with a hit.
    entryRedirectTo = `${targetBase}/leaf.m3u8`;
    const safeTicket = sealStreamTicket(secret, { u: `${entryBase}/go-safe.m3u8`, k: 'm', vb: expectedBinding, fp: 1 });
    const safeResponse = await requestRelay(safeTicket);
    assert.equal(safeResponse.status, 200, 'the relay follows a validated redirect');
    const safeManifest = await safeResponse.text();
    assert.match(safeManifest, /#EXTM3U/, 'the redirected manifest body is served');
    const childLine = safeManifest.split(/\r?\n/).find((line) => line.startsWith('/api/v1/stream?'));
    assert.ok(childLine, 'children are rewritten through the relay');
    const childUrl = new URL(childLine, relayBase);
    const childTicket = childUrl.searchParams.get('t');
    assert.ok(childTicket, 'the child carries a sealed ticket');
    const { openStreamTicket } = await import('../../dist/backend/security.js');
    const childPayload = openStreamTicket(secret, childTicket);
    assert.ok(childPayload?.u.startsWith(targetBase),
      `child URLs resolve against the final hop (${targetBase}), got ${childPayload?.u}`);

    // 4a. A transient media-edge 502 retries once and returns the real segment;
    // manifests intentionally keep their fail-fast behavior.
    const transientTicket = sealStreamTicket(secret, {
      u: `${targetBase}/transient.ts`, k: 'a', vb: expectedBinding, fp: 1,
    });
    const transientResponse = await requestRelay(transientTicket);
    assert.equal(transientResponse.status, 200, 'a segment survives one transient upstream 502');
    assert.equal((await transientResponse.arrayBuffer()).byteLength, 564);
    assert.equal(transientSegmentAttempts, 2, 'retry is bounded to one extra upstream request');

    // 4a.1 An MP4 ticket that contains Matroska is rejected and quarantined as
    // definitive negative evidence for subsequent source resolution.
    const matroskaUrl = `${targetBase}/matroska.mp4`;
    const matroskaHeaders = { 'User-Agent': 'ElfuraSsrfGuardTest/1.0' };
    const matroskaFallback = 'https://nxsha.space/';
    const matroskaTicket = sealStreamTicket(secret, {
      u: matroskaUrl, h: matroskaHeaders, rf: matroskaFallback, k: 'a', vb: expectedBinding, fp: 1,
    });
    const matroskaResponse = await requestRelay(matroskaTicket);
    assert.equal(matroskaResponse.status, 415, 'the relay refuses an unsupported Matroska container');
    assert.equal((await matroskaResponse.json()).error, 'upstream container is not browser-playable');
    const rejectedEvidence = cachedCandidateEvidence({
      url: matroskaUrl, headers: matroskaHeaders, type: 'mp4', fallbackReferer: matroskaFallback,
    });
    assert.equal(rejectedEvidence?.confirmedDead, true,
      'a proven non-browser-playable source is not retried as an ordinary unknown candidate');

    // 4b. A mapped-loopback redirect from the upstream is refused: 502 and
    //     zero requests to the target listener.
    const hitsBeforeRelayBlock = targetHits;
    entryRedirectTo = `http://[::ffff:7f00:1]:${target.address().port}/leaf.m3u8`;
    const blockedTicket = sealStreamTicket(secret, { u: `${entryBase}/go-blocked.m3u8`, k: 'm', vb: expectedBinding, fp: 1 });
    const blockedResponse = await requestRelay(blockedTicket);
    assert.equal(blockedResponse.status, 502, 'the relay fails closed on the unsafe hop');
    assert.equal(targetHits, hitsBeforeRelayBlock, 'the refused redirect never dialed the mapped address');

    // 4c. A ticket that names a metadata address directly never leaves the gate.
    const metadataTicket = sealStreamTicket(secret, { u: 'https://[::ffff:169.254.169.254]/latest/meta-data/', k: 'm', vb: expectedBinding, fp: 1 });
    const metadataResponse = await requestRelay(metadataTicket);
    assert.equal(metadataResponse.status, 400, 'mapped metadata targets are refused at ticket open');
    const metadataBody = await metadataResponse.json();
    assert.equal(metadataBody.error, 'disallowed upstream target');
  } finally {
    await close(relay);
  }

  await close(entry);
  await close(target);
  console.log('✓ SSRF guard: mapped IPv6 literals, redirect hops, and the relay byte path all validate pre-dial');
} finally {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousLoopback === undefined) delete process.env.ELFURA_ALLOW_LOOPBACK_TEST;
  else process.env.ELFURA_ALLOW_LOOPBACK_TEST = previousLoopback;
}
