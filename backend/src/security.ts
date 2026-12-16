/**
 * Elfura Backend — Anti-Scraper Security & Stateless Stream Tickets
 * =================================================================
 * 1. HMAC-SHA256 Playback Tokens (`pltoken` + `nonce`) gate `/api/v1/playback`.
 * 2. AES-256-GCM Encrypted Stream Tickets (`?t=`) gate `/api/v1/stream`:
 *    - Raw upstream URLs, domains, cookies, and Referer/Origin headers are
 *      encrypted server-side so scrapers/DevTools cannot decode or tamper them.
 *    - In production, the media edge re-seals them with a server-keyed viewer
 *      IP/UA fingerprint; the relay checks it and forces every segment through
 *      the server. This is replay friction, not DRM.
 *    - Completely stateless: zero disk writes, zero per-ticket RAM usage.
 * 3. SSRF guard blocks loopback, private RFC1918, link-local, and metadata IPs.
 * 4. Bounded in-memory sliding-window rate limiter keyed by CF-Connecting-IP.
 */

import crypto from 'node:crypto';
import net from 'node:net';
import zlib from 'node:zlib';
import { lookup as dnsLookup } from 'node:dns';
import type { IncomingMessage, ServerResponse } from 'node:http';

/* ------------------------------------------------------------------ */
/* Client identity & Origin checks                                     */
/* ------------------------------------------------------------------ */

/**
 * Client identity trust policy.
 *
 * `CF-Connecting-IP` / `X-Forwarded-For` are only meaningful when a trusted
 * reverse proxy (Cloudflare) sets them. When Elfura is exposed directly, any
 * client can forge them and rotate the identity that rate limiters and
 * playback-token IP binding key on. Operators running without a trusted proxy
 * MUST set `ELFURA_TRUST_PROXY_HEADERS=0` so identity falls back to the real
 * socket address. The default keeps the historical trusting behaviour for
 * proxied deployments (the documented production topology).
 */
const trustProxyHeaders = process.env.ELFURA_TRUST_PROXY_HEADERS !== '0';

export function getClientIp(req: IncomingMessage): string {
  if (!trustProxyHeaders) return req.socket.remoteAddress || '0.0.0.0';
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || '0.0.0.0';
}

function uaFingerprint(req: IncomingMessage): string {
  const ua = String(req.headers['user-agent'] || '');
  return crypto.createHash('sha256').update(ua).digest('base64url').slice(0, 12);
}

const BOT_UA_RE =
  /\b(curl|wget|python-requests|python-urllib|aiohttp|httpx|scrapy|go-http-client|libwww-perl|yt-dlp|youtube-dl|ffmpeg|lavf|libavformat|aria2|okhttp|dalvik|exoplayer|axios|postman|powershell|faraday|winhttp|wininet)\b/i;

export function isLikelyAutomatedScraper(req: IncomingMessage, isProd: boolean): boolean {
  if (!isProd) return false;
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || BOT_UA_RE.test(ua)) return true;
  return false;
}


/**
 * Replies with the calling origin, always.
 *
 * There is deliberately no origin allowlist. The API is public: the player is
 * embedded on partner sites, and an allowlist means every new embedding site is
 * a support ticket and every existing one breaks the moment it changes host. It
 * also produced a genuinely baffling failure - an embed served by us, framed by
 * a third-party site, being refused for not being that third party.
 *
 * What actually protects this endpoint is elsewhere and stays:
 *   - `isLikelyAutomatedScraper` rejects downloader/CLI user agents
 *   - per-IP sliding-window rate limits on playback, catalog and diagnostics
 *   - playback tokens (signature, nonce, media scope, UA fingerprint)
 *   - stream tickets for every media URL
 *
 * The one thing that matters here is CORS correctness: a browser only accepts a
 * response whose `Access-Control-Allow-Origin` is either `*` or the exact
 * calling origin. Echoing the origin keeps credentialed and plain requests
 * working, so it is echoed whenever it is present; `*` covers callers that send
 * no Origin at all (curl, server-side fetches, direct navigation).
 */
export function resolveAllowedOrigin(req: IncomingMessage, _allowedOrigins?: string[]): string {
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/+$/, '') : '';
  if (originHeader) return originHeader;
  // No Origin header: a top-level navigation, a same-origin fetch, or a
  // non-browser client. Nothing to echo, so allow anything.
  return '*';
}

/* ------------------------------------------------------------------ */
/* Bounded in-memory rate limiter (zero disk)                          */
/* ------------------------------------------------------------------ */

export class SlidingWindowLimiter {
  private buckets = new Map<string, { count: number; resetAt: number }>();
  private readonly maxKeys: number;
  private readonly windowMs: number;
  private readonly limit: number;

  constructor(limitPerMinute: number, maxKeys = 4096, windowMs = 60_000) {
    this.limit = limitPerMinute;
    this.maxKeys = maxKeys;
    this.windowMs = windowMs;
  }

  allow(key: string): boolean {
    const now = Date.now();
    const existing = this.buckets.get(key);
    if (!existing || now >= existing.resetAt) {
      if (this.buckets.size >= this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    existing.count += 1;
    return existing.count <= this.limit;
  }
}

/* ------------------------------------------------------------------ */
/* Playback Session Tokens (`pltoken` + `nonce`)                       */
/* ------------------------------------------------------------------ */

export interface PlaybackTokenClaims {
  /** 'movie' | 'tv' | '*' */
  m: string;
  /** tmdbId or '*' */
  id: string;
  /** nonce */
  n: string;
  /** ua hash */
  u: string;
  /** optional ip hash */
  ip?: string;
  /** unix seconds expiry */
  exp: number;
}

export function mintPlaybackToken(
  secret: Buffer,
  req: IncomingMessage,
  scope: { mediaType?: string; tmdbId?: string; bindIp?: boolean; ttlSec?: number } = {},
): { pltoken: string; nonce: string; exp: number } {
  const nonce = crypto.randomBytes(9).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + (scope.ttlSec ?? 7200);
  const claims: PlaybackTokenClaims = {
    m: scope.mediaType || '*',
    id: scope.tmdbId || '*',
    n: nonce,
    u: uaFingerprint(req),
    ...(scope.bindIp
      ? { ip: crypto.createHash('sha256').update(getClientIp(req)).digest('base64url').slice(0, 12) }
      : {}),
    exp,
  };
  const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return { pltoken: `${body}.${sig}`, nonce, exp };
}

export function verifyPlaybackToken(
  secret: Buffer,
  req: IncomingMessage,
  pltoken: string | undefined,
  nonce: string | undefined,
  expected: { mediaType: string; tmdbId: string; bindIp?: boolean },
): { ok: true } | { ok: false; reason: string } {
  if (!pltoken) return { ok: false, reason: 'missing playback token' };
  const dot = pltoken.indexOf('.');
  if (dot < 1) return { ok: false, reason: 'malformed playback token' };

  const body = pltoken.slice(0, dot);
  const sig = pltoken.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', secret).update(body).digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, reason: 'invalid token signature' };
  }

  let claims: PlaybackTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PlaybackTokenClaims;
  } catch {
    return { ok: false, reason: 'corrupt token claims' };
  }

  // Check nonce, scope and client bindings before expiry. A token that is both
  // expired and mismatched must not be mistaken for a refreshable stale token.
  if (nonce && claims.n && nonce !== claims.n) return { ok: false, reason: 'nonce mismatch' };
  if (claims.m !== '*' && claims.m !== expected.mediaType) return { ok: false, reason: 'media type scope mismatch' };
  if (claims.id !== '*' && claims.id !== expected.tmdbId) return { ok: false, reason: 'media id scope mismatch' };
  if (claims.u && claims.u !== uaFingerprint(req)) return { ok: false, reason: 'client fingerprint mismatch' };
  if (expected.bindIp && claims.ip) {
    const ipHash = crypto.createHash('sha256').update(getClientIp(req)).digest('base64url').slice(0, 12);
    if (claims.ip !== ipHash) return { ok: false, reason: 'client ip mismatch' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (!claims.exp || now > claims.exp) return { ok: false, reason: 'playback token expired' };
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* AES-256-GCM Stateless Stream Tickets                                */
/* ------------------------------------------------------------------ */

export interface StreamTicketPayload {
  /** Raw upstream URL (or 'inline' when carrying inline manifest). */
  u: string;
  /** Upstream request headers to attach server-side (Referer, Origin, UA, Cookie). */
  h?: Record<string, string>;
  /** Retry an HLS manifest or direct MP4 asset with this Referer only after an upstream 403. */
  rf?: string;
  /** Hint: 'm' = manifest, 's' = subtitle, 'a' = asset/segment, 'k' = encryption key */
  k?: 'm' | 's' | 'a' | 'k';
  /** Optional canonical BCP-47 language hint for single-dub manifests lacking LANGUAGE tags. */
  l?: string;
  /** Force 100% backend segment relay (bypasses hybrid CDN offload, e.g. on ISP block fallback). */
  fp?: 1;
  /** HMAC fingerprint of the viewer IP + User-Agent; checked on every relay request. */
  vb?: string;
  /** If present, every fetch and HLS reference must stay on this HTTPS origin. */
  ro?: string;
  /** Unix seconds expiration. */
  exp: number;
}

const COMP_FLAG_RAW = 0x00;
const COMP_FLAG_DEFLATE = 0x01;

/**
 * Seal a stream ticket. Identical unbound payloads share a URL within the same
 * expiry bucket for edge caching; a viewer-bound payload is naturally unique
 * to that viewer fingerprint while remaining deterministic for that viewer.
 *
 * The AES-GCM nonce is derived from the plaintext via HMAC, so distinct
 * payloads never share a (key, nonce) pair (same plaintext -> same nonce).
 */
const EXP_BUCKET_SEC = 300;

export function sealStreamTicket(secret: Buffer, payload: Omit<StreamTicketPayload, 'exp'> & { exp?: number }, ttlSec = 14_400): string {
  const bucket = Math.floor(Date.now() / 1000 / EXP_BUCKET_SEC) * EXP_BUCKET_SEC;
  const full: StreamTicketPayload = {
    ...payload,
    exp: payload.exp ?? bucket + ttlSec,
  };
  const jsonBytes = Buffer.from(JSON.stringify(full), 'utf8');
  const useDeflate = jsonBytes.length > 140;
  const body = useDeflate ? zlib.deflateRawSync(jsonBytes) : jsonBytes;
  const plain = Buffer.concat([Buffer.from([useDeflate ? COMP_FLAG_DEFLATE : COMP_FLAG_RAW]), body]);

  const iv = crypto.createHmac('sha256', secret).update(plain).digest().subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64url');
}

export function openStreamTicket(secret: Buffer, ticket: string): StreamTicketPayload | null {
  if (!ticket || ticket.length < 40) return null;
  try {
    const buf = Buffer.from(ticket, 'base64url');
    if (buf.length < 29) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);

    const decipher = crypto.createDecipheriv('aes-256-gcm', secret, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
    if (!plain.length) return null;

    const flag = plain[0];
    const raw = flag === COMP_FLAG_DEFLATE ? zlib.inflateRawSync(plain.subarray(1)) : plain.subarray(1);
    const parsed = JSON.parse(raw.toString('utf8')) as StreamTicketPayload;
    if (!parsed || typeof parsed.u !== 'string' || typeof parsed.exp !== 'number') return null;
    if (Math.floor(Date.now() / 1000) > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** A server-only, keyed fingerprint of the viewer network address and browser UA. */
export function createStreamTicketBinding(secret: Buffer, req: IncomingMessage): string {
  const ip = getClientIp(req).trim();
  const ua = String(req.headers['user-agent'] || '');
  const uaDigest = crypto.createHash('sha256').update(ua, 'utf8').digest('base64url');
  return crypto
    .createHmac('sha256', secret)
    .update(`elfura-stream-viewer-v1\n${ip}\n${uaDigest}`, 'utf8')
    .digest('base64url');
}

export function verifyStreamTicketBinding(
  secret: Buffer,
  req: IncomingMessage,
  expectedBinding: string | undefined,
): boolean {
  if (!expectedBinding || !/^[A-Za-z0-9_-]{43}$/.test(expectedBinding)) return false;
  const actual = Buffer.from(createStreamTicketBinding(secret, req), 'ascii');
  const expected = Buffer.from(expectedBinding, 'ascii');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/**
 * Copy a playback response while re-sealing every relay ticket for the viewer
 * who requested it. The HMAC stays inside the AES-GCM ticket; no client code or
 * client-generated hash is trusted. `fp: 1` ensures its manifests cannot
 * offload unauthenticated media segments around the relay.
 */
export function bindPlaybackStreamTickets<T>(payload: T, secret: Buffer, req: IncomingMessage): T {
  const binding = createStreamTicketBinding(secret, req);
  const bindValue = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const absolute = /^[a-z][a-z\d+.-]*:\/\//i.test(value);
      const protocolRelative = value.startsWith('//');
      let url: URL;
      try {
        url = new URL(value, 'https://elfura.invalid');
      } catch {
        return value;
      }
      if (url.pathname.replace(/\/+$/, '') !== '/api/v1/stream') return value;
      const ticketValue = url.searchParams.get('t');
      if (!ticketValue) return value;
      const ticket = openStreamTicket(secret, ticketValue);
      if (!ticket) return value; // Relay rejects an unbound/invalid ticket fail-closed.
      if (ticket.vb === binding && ticket.fp === 1) return value;
      url.searchParams.set('t', sealStreamTicket(secret, { ...ticket, vb: binding, fp: 1 }));
      if (absolute) return url.toString();
      if (protocolRelative) return `//${url.host}${url.pathname}${url.search}${url.hash}`;
      return `${url.pathname}${url.search}${url.hash}`;
    }
    if (Array.isArray(value)) return value.map(bindValue);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, bindValue(child)]),
      );
    }
    return value;
  };
  return bindValue(payload) as T;
}

/* ------------------------------------------------------------------ */
/* AES-256-GCM Sealed Playback Envelope (`X-Elfura-Envelope: 1`)       */
/* ------------------------------------------------------------------ */

export interface SealedPlaybackEnvelope {
  ok: true;
  /** Envelope schema version */
  s: 1;
  /** Base64url(12-byte IV || AES-256-GCM ciphertext || 16-byte authTag) */
  p: string;
}

export function sealPlaybackEnvelope(
  payload: unknown,
  pltoken: string,
  nonce: string,
): SealedPlaybackEnvelope {
  const key = crypto
    .createHash('sha256')
    .update(`${pltoken}:${nonce}:elfura-pb-v1`, 'utf8')
    .digest();
  const iv = crypto.randomBytes(12);
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ok: true,
    s: 1,
    p: Buffer.concat([iv, ct, tag]).toString('base64url'),
  };
}

export function openPlaybackEnvelope<T = unknown>(
  envelope: SealedPlaybackEnvelope,
  pltoken: string,
  nonce: string,
): T | null {
  if (!envelope || envelope.s !== 1 || typeof envelope.p !== 'string') return null;
  try {
    const wire = Buffer.from(envelope.p, 'base64url');
    if (wire.length < 29) return null;
    const iv = wire.subarray(0, 12);
    const tag = wire.subarray(wire.length - 16);
    const ct = wire.subarray(12, wire.length - 16);
    const key = crypto
      .createHash('sha256')
      .update(`${pltoken}:${nonce}:elfura-pb-v1`, 'utf8')
      .digest();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    return JSON.parse(plain.toString('utf8')) as T;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* SSRF Guard                                                          */
/* ------------------------------------------------------------------ */

export function isPublicMediaUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
      !net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && isSafeUpstreamUrl(u.href);
  } catch { return false; }
}

export function matchesRestrictedOrigin(rawUrl: string, origin: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (!isPublicMediaUrl(url.href)) return false;
    if (origin === '*public*') return true;
    const allowed = new URL(origin);
    if (allowed.protocol !== 'https:' || allowed.origin !== origin || allowed.username || allowed.password) return false;
    if (url.origin === origin) return true;
    // Confinement is apex-scoped: a measured origin may serve manifests and
    // segments from sibling subdomains of one apex (the vidly rotation split
    // masters on api.* from segments on simp.*). Same host, subdomains of the
    // allowed host, nothing else — foreign apexes and suffix spoofs
    // (safe.example.evil.example) stay refused.
    return url.protocol === 'https:' && url.hostname.endsWith(`.${allowed.hostname}`);
  } catch { return false; }
}

/** True for IPv4 addresses the relay must never dial (loopback, RFC1918, link-local, CGNAT, multicast). */
function isPrivateIpv4Host(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

/**
 * True for IPv6 literals that are private or can embed a private IPv4 address.
 *
 * The URL parser canonicalizes IPv4-mapped literals to hex pairs
 * (`https://[::ffff:127.0.0.1]/` becomes `::ffff:7f00:1`), so a dotted-quad
 * check alone never sees the embedded address — that gap let mapped loopback
 * and cloud-metadata targets slip past the guard. NAT64 (`64:ff9b::/96`),
 * 6to4 (`2002::/16`) and Teredo (`2001:0::/32`) embed IPv4 the same way and
 * fail closed here; every other global-unicast literal stays allowed, matching
 * the case-study rule that public mapped addresses (e.g. `::ffff:808:808`) are
 * not private.
 */
function isPrivateIpv6Host(host: string): boolean {
  if (host === '::' || host === '::1') return true;
  // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast
  if (host.startsWith('fc') || host.startsWith('fd') || /^fe[89ab]/.test(host) || host.startsWith('ff')) {
    return true;
  }
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (net.isIP(mapped) === 4) {
      const [a, b] = mapped.split('.').map(Number);
      return isPrivateIpv4Host(a, b);
    }
    // Canonical hex-pair form, e.g. 7f00:1 -> 127.0.0.1, a9fe:a9fe -> 169.254.169.254.
    // Only the first two octets decide every private-range rule, so only the
    // high word is classified; a low word of 255.255 still lands in >=224 via it.
    const words = mapped.split(':');
    if (words.length === 2 && words.every((word) => /^[0-9a-f]{1,4}$/.test(word))) {
      const high = Number.parseInt(words[0], 16);
      return isPrivateIpv4Host(high >> 8, high & 255);
    }
    return true; // Unexpected mapped representation: fail closed.
  }
  // Special-purpose ranges that embed or alias IPv4: fail closed.
  if (host.startsWith('64:ff9b:') || host.startsWith('2002:') || host.startsWith('2001:0:') || host.startsWith('2001:db8')) {
    return true;
  }
  return false;
}

export function isSafeUpstreamUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  const allowTestLoopback =
    process.env.NODE_ENV === 'test' && process.env.ELFURA_ALLOW_LOOPBACK_TEST === '1';
  const ipVersion = net.isIP(host);
  if (ipVersion === 6) {
    // IPv6 literals: fail closed except the explicit test-loopback escape.
    if (allowTestLoopback && host === '::1') return true;
    return !isPrivateIpv6Host(host);
  }
  if (ipVersion === 4) {
    const [a, b] = host.split('.').map(Number);
    if (allowTestLoopback && a === 127) return true;
    return !isPrivateIpv4Host(a, b);
  }
  if (!allowTestLoopback && (host === 'localhost' || host.endsWith('.localhost'))) {
    return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Cloudflare Edge Cache & CORS Helpers                                */
/* ------------------------------------------------------------------ */

export function applyCorsHeaders(res: ServerResponse, allowOrigin: string): void {
  res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  if (allowOrigin !== '*') res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Playback-Token, X-Elfura-Envelope, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
}

export function setCloudflareCache(
  res: ServerResponse,
  policy: 'no-store' | 'manifest' | 'segment' | 'subtitle' | 'immutable',
): void {
  switch (policy) {
    case 'no-store':
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.setHeader('CDN-Cache-Control', 'no-store');
      break;
    case 'manifest':
      // Short edge TTL so token/signature refreshes stay live while shielding bursts
      res.setHeader('Cache-Control', 'public, max-age=20, s-maxage=45, stale-while-revalidate=30');
      res.setHeader('CDN-Cache-Control', 'public, max-age=45');
      break;
    case 'subtitle':
      res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=3600');
      res.setHeader('CDN-Cache-Control', 'public, max-age=3600');
      break;
    case 'segment':
      res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=14400');
      res.setHeader('CDN-Cache-Control', 'public, max-age=14400');
      break;
    case 'immutable':
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('CDN-Cache-Control', 'public, max-age=31536000, immutable');
      break;
  }
}

/* ------------------------------------------------------------------ */
/* Dial-time public-only DNS for outbound liveness probes              */
/* ------------------------------------------------------------------ */

/**
 * `dns.lookup` wrapper used as the connect-time resolver for outbound probe
 * fetches. Every address is checked against the same private/loopback/
 * link-local policy as `isSafeUpstreamUrl`, at the moment the socket is
 * dialed: a hostname that rebinds to a private address between a pre-flight
 * check and the connection (classic DNS rebinding, e.g. TTL-0 answers) never
 * gets a socket. Fails closed — a name with no public answer is an error, so
 * the probe degrades exactly like an unreachable host.
 */
function publicOnlyLookup(
  hostname: string,
  options: { all?: boolean } | ((...args: never[]) => void),
  callback?: (err: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void,
): void {
  const cb = (typeof options === 'function' ? options : callback) as (
    err: NodeJS.ErrnoException | null,
    address?: unknown,
    family?: number,
  ) => void;
  const wantAll = typeof options === 'object' && !!options?.all;
  dnsLookup(hostname, { all: true, family: 0 }, (err, addresses) => {
    if (err) return cb(err);
    const kept = (addresses ?? []).filter((entry) => {
      if (entry.family === 6) return !isPrivateIpv6Host(entry.address);
      const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(entry.address);
      if (!quad) return false; // unexpected shape: fail closed
      return !isPrivateIpv4Host(Number(quad[1]), Number(quad[2]));
    });
    if (kept.length === 0) {
      const error: NodeJS.ErrnoException = new Error(`no public address for ${hostname}`);
      error.code = 'ENOTFOUND';
      return cb(error);
    }
    if (wantAll) return cb(null, kept);
    cb(null, kept[0].address, kept[0].family);
  });
}

/**
 * One shared keep-alive Agent whose connections resolve through
 * `publicOnlyLookup`. `safeProbeInit` adds it to a probe fetch's init; the
 * extra `dispatcher` key is ignored by the mocked `globalThis.fetch` that
 * fixture tests install, so test behaviour is unchanged.
 */
let probeDispatcher: unknown = null;
export function safeProbeInit(init: RequestInit = {}): RequestInit {
  if (!probeDispatcher && typeof require === 'function') {
    try {
      // Non-literal require: keeps esbuild-bundled test/browser bundles from
      // following this edge (their ESM output cannot `require` builtins), while
      // the compiled CJS backend loads the real Agent at runtime.
      const undiciPackage = 'undici';
      const { Agent } = require(undiciPackage) as typeof import('undici');
      probeDispatcher = new Agent({ connect: { lookup: publicOnlyLookup as never } });
    } catch {
      probeDispatcher = null;
    }
  }
  if (!probeDispatcher) return init;
  return { ...init, dispatcher: probeDispatcher } as RequestInit;
}
