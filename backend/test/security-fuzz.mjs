// HTTP-surface security fuzz: every attack below must fail closed.
//
// Complements the unit-level suites (playback-token-validation,
// stream-ticket-binding, upstream-ssrf-guard) by driving the real HTTP server
// the way an attacker would: tampered tokens, forged tickets, path traversal,
// method abuse, oversized bodies, admin-cookie forgery, login brute force,
// and scraper user agents against the production gate.
//
// The rule asserted everywhere: an attack never yields 2xx with content it
// should not see, and the server never crashes (a later health probe proves
// the process survived the whole battery).
import assert from 'node:assert/strict';
import http from 'node:http';
import { mintPlaybackToken, sealStreamTicket } from '../../dist/backend/security.js';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';

const previousNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'test';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const secret = Buffer.alloc(32, 0x33);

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

// One retry absorbs keep-alive poisoning from the oversized-body case: the
// server drops that socket mid-upload, and the pool may hand it to the next
// request. A genuinely dead server fails both attempts, so the final health
// probe still proves survival.
const callOnce = (base, path, { method = 'GET', headers = {}, body } = {}) => fetch(`${base}${path}`, {
  method,
  // sec-fetch-site mirrors the real player: production refuses stream
  // requests that carry no Sec-Fetch-Site at all (downloader apps).
  headers: { 'User-Agent': BROWSER_UA, 'sec-fetch-site': 'same-origin', ...headers },
  body,
  redirect: 'manual',
});
const call = async (base, path, options = {}) => {
  try {
    return await callOnce(base, path, options);
  } catch {
    return await callOnce(base, path, options);
  }
};

try {
  // Production-shaped gate: token required, IP-bound tokens, prod scraper
  // block, default-off viewer rate limits (so the battery itself is not
  // rate-limited into false confidence).
  const { server } = createBackendServer({
    host: '127.0.0.1',
    port: 0,
    isProd: true,
    secret,
    allowedOrigins: ['*'],
    requireToken: true,
    bindTokenIp: true,
    resolveTimeoutMs: 1500,
    rateLimitPerMin: 0,
  });
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  /* ------------------------------------------------------------------ */
  /* Positive controls: the server is healthy and minting works          */
  /* ------------------------------------------------------------------ */
  const health = await call(base, '/api/v1/health');
  assert.equal(health.status, 200, 'health stays reachable during the audit');
  await health.json();

  const sessionRes = await call(base, '/api/v1/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.7' },
    body: '{}',
  });
  assert.equal(sessionRes.status, 200, 'session minting works for a browser client');
  const session = await sessionRes.json();
  assert.ok(session.pltoken && session.nonce, 'the session returns a token/nonce pair');
  const validToken = String(session.pltoken);
  const validNonce = String(session.nonce);

  /* ------------------------------------------------------------------ */
  /* 1. Playback token attacks (requireToken + bindIp)                   */
  /* ------------------------------------------------------------------ */
  const playbackPath = (token, nonce, extra = '') =>
    `/api/v1/playback?type=movie&tmdb=550&pltoken=${encodeURIComponent(token)}&nonce=${encodeURIComponent(nonce)}${extra}`;

  const noToken = await call(base, '/api/v1/playback?type=movie&tmdb=550');
  assert.equal(noToken.status, 401, 'missing token is refused');

  const flipped = validToken.slice(0, -1) + (validToken.endsWith('A') ? 'B' : 'A');
  const tampered = await call(base, playbackPath(flipped, validNonce));
  assert.equal(tampered.status, 401, 'a flipped signature is refused');

  const unsigned = await call(base, playbackPath('AAAA.BBBB', validNonce));
  assert.equal(unsigned.status, 401, 'a forged token body is refused');

  const wrongNonce = await call(base, playbackPath(validToken, 'forged-nonce-value'));
  assert.equal(wrongNonce.status, 401, 'a nonce that is not the token pair is refused');

  const expired = mintPlaybackToken(secret, { headers: { 'user-agent': BROWSER_UA }, socket: {} },
    { mediaType: 'movie', tmdbId: '550', ttlSec: -30 });
  const expiredRes = await call(base, playbackPath(expired.pltoken, expired.nonce));
  assert.equal(expiredRes.status, 401, 'an expired token is refused');

  const wrongScope = mintPlaybackToken(secret, { headers: { 'user-agent': BROWSER_UA }, socket: {} },
    { mediaType: 'movie', tmdbId: '27205' });
  const scopeRes = await call(base, playbackPath(wrongScope.pltoken, wrongScope.nonce));
  assert.equal(scopeRes.status, 401, 'a token scoped to another title is refused');

  const wrongUa = await fetch(`${base}${playbackPath(validToken, validNonce)}`, {
    headers: { 'User-Agent': 'OtherBrowser/1.0', 'cf-connecting-ip': '198.51.100.7' },
    redirect: 'manual',
  });
  assert.equal(wrongUa.status, 401, 'a token replayed from another UA is refused');

  const wrongIp = await fetch(`${base}${playbackPath(validToken, validNonce)}`, {
    headers: { 'User-Agent': BROWSER_UA, 'cf-connecting-ip': '203.0.113.9' },
    redirect: 'manual',
  });
  assert.equal(wrongIp.status, 401, 'an IP-bound token replayed from another IP is refused');

  // Legitimate replay: same UA + same IP passes the token gate (the resolver
  // then runs against a sandbox with no egress, so any non-401 is success).
  const honest = await fetch(`${base}${playbackPath(validToken, validNonce)}`, {
    headers: { 'User-Agent': BROWSER_UA, 'cf-connecting-ip': '198.51.100.7' },
    redirect: 'manual',
  });
  assert.notEqual(honest.status, 401, 'the honest client passes the token gate');
  await honest.body?.cancel();

  /* ------------------------------------------------------------------ */
  /* 2. Production scraper gate                                          */
  /* ------------------------------------------------------------------ */
  const bot = await call(base, '/api/v1/catalog', { headers: { 'User-Agent': 'curl/8.4.0' } });
  assert.equal(bot.status, 403, 'CLI user agents are blocked in production');
  const yt = await call(base, '/api/v1/playback?type=movie&tmdb=550', { headers: { 'User-Agent': 'yt-dlp/2024.04' } });
  assert.equal(yt.status, 403, 'downloader user agents are blocked before token checks');

  /* ------------------------------------------------------------------ */
  /* 3. Stream ticket attacks                                            */
  /* ------------------------------------------------------------------ */
  const stream = (ticket) => `/api/v1/stream?t=${encodeURIComponent(ticket)}`;

  const garbage = await call(base, stream('not-a-real-ticket-at-all-0000000000000000000000'));
  assert.equal(garbage.status, 403, 'a garbage ticket is refused');

  const wellFormed = sealStreamTicket(secret, { u: 'https://cdn.example.com/master.m3u8', k: 'm' });
  const flipAt = wellFormed.length - 3;
  const tamperedTicket = wellFormed.slice(0, flipAt) + (wellFormed[flipAt] === 'A' ? 'B' : 'A') + wellFormed.slice(flipAt + 1);
  const tamperedRes = await call(base, stream(tamperedTicket));
  assert.equal(tamperedRes.status, 403, 'a byte-flipped ticket fails GCM authentication');

  const wrongSecret = sealStreamTicket(Buffer.alloc(32, 0x99), { u: 'https://cdn.example.com/master.m3u8', k: 'm' });
  const foreignRes = await call(base, stream(wrongSecret));
  assert.equal(foreignRes.status, 403, 'a ticket sealed with another key is refused');

  const fileTicket = sealStreamTicket(secret, { u: 'file:///etc/passwd', k: 'm' });
  const fileRes = await call(base, stream(fileTicket));
  assert.equal(fileRes.status, 400, 'non-HTTP upstream targets are refused at ticket open');
  const fileBody = await fileRes.json();
  assert.equal(fileBody.error, 'disallowed upstream target');

  const loopTicket = sealStreamTicket(secret, { u: 'http://127.0.0.1:22/', k: 'm' });
  const loopRes = await call(base, stream(loopTicket));
  assert.equal(loopRes.status, 400, 'loopback upstream targets are refused at ticket open');

  // Private-property notice: a browser on another site announces
  // `Sec-Fetch-Site: cross-site`, so even a valid ticket scraped from our
  // player is turned away — with the meme as the entire response body, word
  // for word (not wrapped in warning-style JSON). Neutral clients (our
  // player, server-side audits, node fetch) never send the header and are
  // untouched.
  const MEME =
    "State? This? State? Hit the road, dude. This ain't no state property, this is private property";
  const hotlinkRes = await call(base, stream(wellFormed), { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(hotlinkRes.status, 403, 'cross-site browser requests are refused even with a valid ticket');
  const hotlinkBody = await hotlinkRes.text();
  assert.equal(hotlinkBody, MEME, 'the response body is the meme, word for word');
  assert.match(hotlinkRes.headers.get('content-type') || '', /text\/plain/, 'the meme is plain text, not JSON');

  // In production, a stream request with NO Sec-Fetch-Site at all is not a
  // browser — downloader apps (OkHttp/ExoPlayer) and other impersonators
  // never send it, even with a valid ticket and a copied Referer.
  const appLike = await call(base, stream(wellFormed), { headers: { 'sec-fetch-site': '' } });
  assert.equal(appLike.status, 403, 'production stream requests without Sec-Fetch-Site are refused');
  assert.equal(await appLike.text(), MEME, 'the app-like request gets the meme verbatim');
  assert.equal(appLike.headers.get('x-elfura-guard'), 'no-sec-fetch', 'the guard names its rule for operators');
  assert.equal(hotlinkRes.headers.get('x-elfura-guard'), 'cross-site', 'cross-site blocks are labelled too');

  // A client that predates or strips Sec-Fetch-* but carries OUR Referer is
  // a (possibly old) browser, not an app: it falls through to the ticket
  // logic instead of the meme.
  const oldBrowser = await call(base, stream('not-a-real-ticket-at-all-0000000000000000000001'), {
    headers: { 'sec-fetch-site': '', referer: `${base}/` },
  });
  assert.equal(oldBrowser.status, 403, 'our-referer clients still fail closed on a bad ticket');
  assert.match(await oldBrowser.text(), /invalid or expired stream ticket/, 'they reach the ticket gate, not the meme');

  // Operator kill-switch: the meme rules can be turned off without a rebuild
  // (bot gate reverts to its original JSON) so a player regression is a one-
  // line env fix, never an outage.
  process.env.ELFURA_PRIVATE_PROPERTY_GATE = '0';
  try {
    const switched = await call(base, stream('not-a-real-ticket-at-all-0000000000000000000002'), {
      headers: { 'sec-fetch-site': '' },
    });
    assert.equal(switched.status, 403, 'tickets still fail closed with the gate off');
    const switchedBody = await switched.text();
    assert.ok(!switchedBody.includes('Hit the road'), 'gate off serves no meme');
    assert.match(switchedBody, /invalid or expired stream ticket/, 'gate off falls through to ticket logic');
  } finally {
    delete process.env.ELFURA_PRIVATE_PROPERTY_GATE;
  }

  // The bot-UA gate on the stream path serves the same plain meme.
  const streamBot = await call(base, stream('not-a-real-ticket-at-all-0000000000000000000000'), {
    headers: { 'User-Agent': 'curl/8.4.0' },
  });
  assert.equal(streamBot.status, 403, 'CLI user agents are blocked on the stream path');
  const streamBotBody = await streamBot.text();
  assert.equal(streamBotBody, MEME, 'CLI scrapers get the meme verbatim too');

  /* ------------------------------------------------------------------ */
  /* 4. Path traversal against the static file surface                   */
  /* ------------------------------------------------------------------ */
  const traversals = [
    '/assets/../../etc/passwd',
    '/assets/..%2f..%2fetc%2fpasswd',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/lib/../../../etc/passwd',
    '/assets/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    '/....//....//etc/passwd',
  ];
  for (const path of traversals) {
    const res = await call(base, path);
    const text = await res.text();
    assert.notEqual(res.status, 200, `${path} must not serve a file`);
    assert.ok(!text.includes('root:'), `${path} must not leak /etc/passwd`);
  }

  /* ------------------------------------------------------------------ */
  /* 5. Method & body abuse                                              */
  /* ------------------------------------------------------------------ */
  const methods = ['DELETE', 'PUT', 'PATCH'];
  for (const method of methods) {
    const res = await call(base, '/api/v1/catalog', { method });
    assert.ok(res.status >= 400, `${method} /api/v1/catalog must not succeed (got ${res.status})`);
    await res.body?.cancel();
  }
  // A mid-body connection reset counts as refused: the bounded reader drops
  // the socket instead of buffering the payload.
  let hugeStatus = 0;
  try {
    const hugeBody = await call(base, '/api/v1/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(1024 * 1024) }),
    });
    hugeStatus = hugeBody.status;
    await hugeBody.body?.cancel();
  } catch {
    hugeStatus = 499;
  }
  assert.ok(hugeStatus >= 400, `oversized session bodies are refused (got ${hugeStatus})`);

  const hugeUrl = await call(base, `/api/v1/catalog?tmdb=${'1'.repeat(9000)}`);
  const hugeUrlText = await hugeUrl.text();
  assert.ok(!hugeUrlText.includes('root:'), 'an oversized query never leaks file content');

  /* ------------------------------------------------------------------ */
  /* 6. Admin panel (Roxy): auth, cookie forgery, login brute force      */
  /* ------------------------------------------------------------------ */
  const noAuth = await call(base, '/roxy/api/overview');
  assert.equal(noAuth.status, 401, 'the admin overview requires a session');

  const forgedCookie = await call(base, '/roxy/api/overview', {
    headers: { Cookie: `roxy_session=${Date.now() + 3600_000}.forgedsignaturevalue` },
  });
  assert.equal(forgedCookie.status, 401, 'a forged admin cookie is refused');

  const malformedCookie = await call(base, '/roxy/api/overview', {
    headers: { Cookie: 'roxy_session=not-a-cookie' },
  });
  assert.equal(malformedCookie.status, 401, 'a malformed admin cookie is refused');

  const crossOrigin = await call(base, '/roxy/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: 'x=1' },
    body: JSON.stringify({ password: 'guess' }),
  });
  assert.equal(crossOrigin.status, 403, 'cross-origin admin login posts are refused');

  let bruteResult = 0;
  for (let i = 0; i < 6; i += 1) {
    const attempt = await call(base, '/roxy/api/login', {
      method: 'POST',
      // Browsers send Origin on same-origin POSTs; without it the same-origin
      // gate answers 403 before the login limiter is ever consulted.
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ password: `wrong-guess-${i}` }),
    });
    bruteResult = attempt.status;
    await attempt.body?.cancel();
  }
  assert.equal(bruteResult, 429, 'the login limiter trips after five attempts');

  /* ------------------------------------------------------------------ */
  /* 7. Diagnostics parameter validation                                 */
  /* ------------------------------------------------------------------ */
  const badAnilist = await call(base, '/diagnose?anilist=abc');
  assert.equal(badAnilist.status, 400, 'non-numeric anilist ids are refused');
  await badAnilist.body?.cancel();
  const badEpisode = await call(base, '/diagnose?anilistEpisode=99999');
  assert.equal(badEpisode.status, 400, 'out-of-range episode numbers are refused');
  await badEpisode.body?.cancel();

  /* ------------------------------------------------------------------ */
  /* 8. The server survived the whole battery                            */
  /* ------------------------------------------------------------------ */
  const after = await call(base, '/api/v1/health');
  assert.equal(after.status, 200, 'the server is still healthy after every attack');
  await after.json();

  await close(server);
  console.log('✓ security fuzz: tokens, tickets, traversal, methods, admin auth, and diagnostics all fail closed');
} finally {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
}
