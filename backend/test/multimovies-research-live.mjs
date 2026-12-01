/**
 * Bounded, research-only MultiMovies qualification for GitHub Actions.
 *
 * NAMA is checked out at a pinned upstream commit into RUNNER_TEMP and loaded
 * only in this ephemeral test process. No NAMA code is copied into Elfura or
 * registered in APPROVED_SOURCES. The repository had no discovered license at
 * the time of review, so this script is a temporary compatibility probe, not a
 * permission to port or distribute that implementation.
 *
 * Two public TMDB identities are used: one movie and one TV episode. TMDB
 * metadata is fixture-backed; all other requests use a direct, IPv4-public-only
 * HTTPS transport with bounded redirects, request count, concurrency, time,
 * and response size. Artifacts contain hostnames and sanitized observations,
 * never request URLs, cookies, tokens, signatures, or media paths.
 */
import assert from 'node:assert/strict';
import dns from 'node:dns';
import https from 'node:https';
import os from 'node:os';
import { Readable, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { access, appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { approvedSourceIds } from '../../dist/backend/sources/index.js';
import { isPublicMediaUrl } from '../../dist/backend/security.js';
import { isPublicMediaAddress } from '../../dist/backend/restricted-fetch.js';
import { normalizeLang } from '../../dist/backend/sources/lang.js';
import { sniffMediaBytes } from '../../dist/backend/sources/media-sniff.js';
import { decodeDataHlsUrl, hostOnly, parseHlsManifest } from './multimovies-research-utils.mjs';

const EXPECTED_PRODUCTION_IDS = ['source-1', 'source-3', 'source-4', 'source-5'];
const TEST_SOURCE_ID = 'source-2';
const CASES = [
  { label: 'Your Name (movie)', type: 'movie', tmdbId: '372058' },
  { label: 'Dead-End Job S01E01 (TV)', type: 'tv', tmdbId: '289517', season: 1, episode: 1 },
];
const MAX_HTTP_REQUESTS = 100;
const MAX_REDIRECTS = 3;
const MAX_CONCURRENT_REQUESTS = 5;
const REQUEST_TIMEOUT_MS = 9_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REQUEST_BODY_BYTES = 128 * 1024;
const MAX_STREAMS_TO_INSPECT = 2;
const MAX_TRACKS_TO_BYTE_PROBE = 2;
const MAX_RELAY_REQUESTS_PER_CASE = 13;
const OUTPUT_PATH = path.join(
  process.env.RUNNER_TEMP || process.env.TMPDIR || '/tmp',
  `multimovies-qualification-${process.env.GITHUB_RUN_ID || 'local'}.json`,
);
const originalFetch = globalThis.fetch;
const originalConsole = globalThis.console;
const requestStats = new Map();
const blockedRequests = [];
const caseEvidence = new Map(CASES.map(testCase => [caseKey(testCase), {
  exactServerRequestCount: 0,
  exactServerHosts: new Set(),
  watchConfigPageCount: 0,
  watchConfigServerCount: 0,
  watchConfigHosts: new Set(),
  networkHosts: new Map(),
  observedTitleLine: false,
  relayRequests: 0,
}]));
let activeCaseKey = '';
let requestCount = 0;
let activeRequests = 0;
let peakConcurrency = 0;
const waiters = [];

function caseKey(testCase) {
  return `${testCase.type}:${testCase.tmdbId}:${testCase.season || 0}:${testCase.episode || 0}`;
}

function currentCaseEvidence() {
  return caseEvidence.get(activeCaseKey);
}

function isKnownExtractorHost(host) {
  const value = String(host || '').toLowerCase();
  return value === 'moviesnexus.fun' || value.endsWith('.moviesnexus.fun') ||
    value === 'vidrift.net' || value.endsWith('.vidrift.net') ||
    value === 'vidout.pages.dev' ||
    value === 'filmu.in' || value.endsWith('.filmu.in') ||
    value === 'vidbolt.xyz' || value.endsWith('.vidbolt.xyz');
}

function exactServerPath(url, testCase) {
  const segments = url.pathname.split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part).toLowerCase(); } catch { return part.toLowerCase(); }
  });
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] !== testCase.tmdbId) continue;
    if (testCase.type === 'movie') {
      if (['movie', 'movies'].includes(segments[index - 1])) return true;
      if (segments[index - 2] === 'embed' && ['movie', 'movies'].includes(segments[index - 1])) return true;
      continue;
    }
    const season = String(testCase.season);
    const episode = String(testCase.episode);
    if (segments[index + 1] === season && segments[index + 2] === episode) return true;
    if (segments[index + 1] === `s${season}` && segments[index + 2] === `e${episode}`) return true;
    if (segments[index + 1] === 'season' && segments[index + 2] === season &&
        segments[index + 3] === 'episode' && segments[index + 4] === episode) return true;
  }
  return false;
}

function exactServerIdentity(url, testCase) {
  if (!isKnownExtractorHost(url.hostname)) return false;
  if (exactServerPath(url, testCase)) return true;
  if (url.hostname.toLowerCase() !== 'vidbolt.xyz' || url.pathname !== '/api/resolve') return false;
  const query = url.searchParams;
  if (query.get('type') !== testCase.type || query.get('id') !== testCase.tmdbId) return false;
  return testCase.type !== 'tv' ||
    (query.get('season') === String(testCase.season) && query.get('episode') === String(testCase.episode));
}

function isExactServerRequest(url) {
  const testCase = CASES.find(item => caseKey(item) === activeCaseKey);
  return Boolean(testCase && exactServerIdentity(url, testCase));
}

function noteExactServerRequest(url) {
  const evidence = currentCaseEvidence();
  if (!evidence || !isExactServerRequest(url)) return;
  evidence.exactServerRequestCount += 1;
  evidence.exactServerHosts.add(url.hostname.toLowerCase());
}

function isMultiMoviesSiteHost(host) {
  const value = String(host || '').toLowerCase();
  return value === 'multimovies.wtf' || value.endsWith('.multimovies.wtf') ||
    value === 'multimovies.courses' || value.endsWith('.multimovies.courses');
}

function jsonObjectAfter(text, marker) {
  const start = text.indexOf(marker);
  if (start < 0) return null;
  let index = start + marker.length;
  while (/\s/.test(text[index] || '')) index += 1;
  if (text[index] !== '{') return null;
  let depth = 0;
  let inString = false;
  for (let cursor = index; cursor < text.length; cursor += 1) {
    const character = text[cursor];
    if (inString) {
      if (character === '\\') cursor += 1;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(index, cursor + 1)); } catch { return null; }
    }
  }
  return null;
}

function observeWatchConfig(text, pageUrl) {
  const testCase = CASES.find(item => caseKey(item) === activeCaseKey);
  const evidence = currentCaseEvidence();
  if (!testCase || !evidence) return;
  const config = jsonObjectAfter(text, 'const watchConfig =');
  const servers = Array.isArray(config?.initialServers) ? config.initialServers : [];
  if (!servers.length) return;
  evidence.watchConfigPageCount += 1;
  for (const server of servers) {
    const raw = typeof server?.url === 'string' ? server.url : '';
    try {
      const url = new URL(raw, pageUrl);
      if (!isKnownExtractorHost(url.hostname) || !exactServerPath(url, testCase)) continue;
      evidence.watchConfigServerCount += 1;
      evidence.watchConfigHosts.add(url.hostname.toLowerCase());
    } catch { /* ignore malformed server advertisements */ }
  }
}

function expectedTitleLabel(testCase) {
  return testCase.type === 'movie' ? /your\s+name/i : /dead[\s-]+end\s+job/i;
}

function titleLabelMatches(stream, testCase) {
  const label = `${String(stream?.title || '')}\n${String(stream?.name || '')}`;
  if (!expectedTitleLabel(testCase).test(label)) return false;
  return testCase.type === 'movie' || new RegExp(`S0?${testCase.season}\\s*E0?${testCase.episode}`, 'i').test(label);
}

function safeName(error) {
  const name = error instanceof Error ? error.name : 'Error';
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : 'Error';
}

function recordBlocked(host, method, reason) {
  if (blockedRequests.length < 30) {
    blockedRequests.push({ host: String(host || 'invalid').slice(0, 120), method, reason });
  }
}

function recordRequest(host, method, status, elapsedMs, bytes = 0) {
  const key = String(host || 'invalid').toLowerCase().slice(0, 120);
  const row = requestStats.get(key) || { host: key, requests: 0, statuses: {}, methods: {}, bytes: 0, elapsedMs: 0 };
  row.requests += 1;
  row.statuses[String(status)] = (row.statuses[String(status)] || 0) + 1;
  row.methods[method] = (row.methods[method] || 0) + 1;
  row.bytes += Math.max(0, Number(bytes) || 0);
  row.elapsedMs += Math.max(0, Number(elapsedMs) || 0);
  requestStats.set(key, row);
  const evidence = currentCaseEvidence();
  if (evidence) {
    const caseRow = evidence.networkHosts.get(key) || { host: key, requests: 0, statuses: {} };
    caseRow.requests += 1;
    caseRow.statuses[String(status)] = (caseRow.statuses[String(status)] || 0) + 1;
    evidence.networkHosts.set(key, caseRow);
  }
}

async function acquireSlot() {
  if (activeRequests < MAX_CONCURRENT_REQUESTS) {
    activeRequests += 1;
  } else {
    await new Promise(resolve => waiters.push(resolve));
    // The permit is transferred by releaseSlot; activeRequests is unchanged.
  }
  peakConcurrency = Math.max(peakConcurrency, activeRequests);
}

function releaseSlot() {
  const next = waiters.shift();
  if (next) next();
  else activeRequests = Math.max(0, activeRequests - 1);
}

function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.lookup(hostname, { family: 4, all: true, verbatim: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(({ address }) => !isPublicMediaAddress(address))) {
      return callback(Object.assign(new Error('blocked public DNS target'), { code: 'EACCES' }));
    }
    const wantsAll = typeof options === 'object' && options !== null && Boolean(options.all);
    callback(null, wantsAll ? addresses : addresses[0].address, wantsAll ? undefined : 4);
  });
}

function nodeHeaders(input) {
  const headers = new Headers(input || {});
  for (const name of [
    'authorization', 'cookie', 'host', 'proxy-authorization', 'proxy-connection',
    'content-length', 'transfer-encoding', 'x-api-key', 'x-forwarded-for',
    'x-real-ip', 'forwarded',
  ]) headers.delete(name);
  if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br');
  return headers;
}

function responseHeaders(raw) {
  const headers = new Headers();
  const hopByHop = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
    'trailer', 'transfer-encoding', 'upgrade',
  ]);
  for (const [name, value] of Object.entries(raw || {})) {
    if (value === undefined || hopByHop.has(name.toLowerCase())) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, String(item));
  }
  return headers;
}

function boundedBody(source, headers, onBytes, onOverflow) {
  const encoding = (headers.get('content-encoding') || '').trim().toLowerCase();
  let decoded = source;
  if (encoding === 'gzip' || encoding === 'x-gzip') decoded = source.pipe(createGunzip());
  else if (encoding === 'deflate') decoded = source.pipe(createInflate());
  else if (encoding === 'br') decoded = source.pipe(createBrotliDecompress());
  if (decoded !== source) {
    headers.delete('content-encoding');
    headers.delete('content-length');
  }

  let total = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.byteLength;
      onBytes(chunk.byteLength);
      if (total > MAX_RESPONSE_BYTES) {
        const error = Object.assign(new Error('response size cap'), { name: 'ResponseSizeError' });
        onOverflow(error);
        callback(error);
      } else callback(null, chunk);
    },
  });
  decoded.pipe(limiter);
  return limiter;
}

function oneRequest(url, method, headers, body, signal, release) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const host = url.hostname.toLowerCase();
    let promiseSettled = false;
    let bodySettled = false;
    let responseStatus = 0;
    let byteCount = 0;
    const settleBody = (error) => {
      if (bodySettled) return;
      bodySettled = true;
      recordRequest(host, method, responseStatus, Date.now() - started, byteCount);
      release();
      if (error && !promiseSettled) {
        promiseSettled = true;
        reject(error);
      }
    };
    const settleFailure = (error) => {
      if (!promiseSettled) {
        promiseSettled = true;
        if (!bodySettled) {
          bodySettled = true;
          recordRequest(host, method, responseStatus, Date.now() - started, byteCount);
          release();
        }
        reject(error);
      }
    };

    const requestHeaders = Object.fromEntries(headers.entries());
    if (body !== undefined && body !== null && !Object.keys(requestHeaders).some(key => key.toLowerCase() === 'content-length')) {
      requestHeaders['content-length'] = String(Buffer.byteLength(body));
    }
    const request = https.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method,
      headers: requestHeaders,
      lookup: guardedLookup,
      servername: url.hostname,
      signal,
    }, response => {
      responseStatus = response.statusCode || 502;
      const headersBag = responseHeaders(response.headers);
      const declaredBytes = Number(headersBag.get('content-length') || 0);
      if (declaredBytes > MAX_RESPONSE_BYTES) {
        response.destroy();
        settleFailure(Object.assign(new Error('response size cap'), { name: 'ResponseSizeError' }));
        return;
      }

      const noBody = method === 'HEAD' || responseStatus === 204 || responseStatus === 205 || responseStatus === 304;
      if (noBody) {
        response.once('end', () => settleBody());
        response.once('error', error => settleBody(error));
        response.once('close', () => settleBody());
        response.resume();
        const output = new Response(null, { status: responseStatus, statusText: response.statusMessage || '', headers: headersBag });
        Object.defineProperty(output, 'url', { value: url.href, configurable: true });
        promiseSettled = true;
        resolve(output);
        return;
      }

      const source = boundedBody(
        response,
        headersBag,
        size => { byteCount += size; },
        () => response.destroy(),
      );
      response.once('error', error => source.destroy(error));
      source.once('end', () => settleBody());
      source.once('error', error => settleBody(error));
      source.once('close', () => {
        if (!response.destroyed) response.destroy();
        settleBody();
      });
      const output = new Response(Readable.toWeb(source), { status: responseStatus, statusText: response.statusMessage || '', headers: headersBag });
      Object.defineProperty(output, 'url', { value: url.href, configurable: true });
      promiseSettled = true;
      resolve(output);
    });

    request.once('error', error => {
      const safe = Object.assign(new Error(error?.code || error?.name || 'network-error'), { name: error?.name || 'NetworkError' });
      settleFailure(safe);
    });
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(Object.assign(new Error('request timeout'), { name: 'TimeoutError' })));
    if (signal?.aborted) request.destroy(Object.assign(new Error('request aborted'), { name: 'AbortError' }));
    if (body !== undefined && body !== null) request.write(body);
    request.end();
  });
}

async function publicHttpsFetch(input, init = {}) {
  const inputUrl = input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
  let current;
  try { current = new URL(inputUrl); } catch { recordBlocked('invalid', 'GET', 'invalid-url'); throw new Error('blocked upstream URL'); }
  let method = String(init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (!['GET', 'HEAD', 'POST'].includes(method)) {
    recordBlocked(current.hostname, method, 'method-not-allowed');
    throw new Error('blocked upstream method');
  }
  if (!isPublicMediaUrl(current.href)) {
    recordBlocked(current.hostname, method, 'unsafe-url');
    throw new Error('blocked upstream URL');
  }
  let headers = nodeHeaders(init.headers || (input instanceof Request ? input.headers : undefined));
  let body = init.body;
  if (body === undefined && input instanceof Request && method !== 'GET' && method !== 'HEAD') {
    body = Buffer.from(await input.clone().arrayBuffer());
  }
  if (body instanceof ArrayBuffer) body = Buffer.from(body);
  else if (ArrayBuffer.isView(body) && !Buffer.isBuffer(body)) body = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    recordBlocked(current.hostname, method, 'request-body-type');
    throw new Error('blocked upstream body');
  }
  if (body !== undefined && body !== null && Buffer.byteLength(body) > MAX_REQUEST_BODY_BYTES) {
    recordBlocked(current.hostname, method, 'request-body-cap');
    throw new Error('blocked upstream body');
  }

  const callerSignal = init.signal || (input instanceof Request ? input.signal : undefined);
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    : AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isPublicMediaUrl(current.href)) {
      recordBlocked(current.hostname, method, 'unsafe-redirect');
      throw new Error('blocked upstream redirect');
    }
    if (requestCount >= MAX_HTTP_REQUESTS) {
      recordBlocked(current.hostname, method, 'total-request-cap');
      throw new Error('research request cap reached');
    }
    requestCount += 1;
    await acquireSlot();
    let slotReleased = false;
    const release = () => {
      if (slotReleased) return;
      slotReleased = true;
      releaseSlot();
    };
    let response;
    try {
      response = await oneRequest(current, method, headers, body, signal, release);
    } catch (error) {
      release();
      recordBlocked(current.hostname, method, safeName(error));
      throw error;
    }

    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get('location');
    if (init.redirect === 'manual') return response;
    await response.body?.cancel().catch(() => {});
    if (!location || hop === MAX_REDIRECTS || init.redirect === 'error') {
      recordBlocked(current.hostname, method, 'redirect-limit-or-error-policy');
      throw new Error('upstream redirect rejected');
    }
    let next;
    try { next = new URL(location, current); } catch {
      recordBlocked(current.hostname, method, 'invalid-redirect');
      throw new Error('upstream redirect rejected');
    }
    if (!isPublicMediaUrl(next.href)) {
      recordBlocked(next.hostname, method, 'unsafe-redirect');
      throw new Error('upstream redirect rejected');
    }
    if (next.origin !== current.origin) {
      for (const header of ['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'origin']) headers.delete(header);
      if (body !== undefined && body !== null && response.status !== 301 && response.status !== 302 && response.status !== 303) {
        recordBlocked(next.hostname, method, 'cross-origin-body-redirect');
        throw new Error('cross-origin body redirect rejected');
      }
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      headers.delete('content-type');
      headers.delete('content-length');
    }
    current = next;
  }
  throw new Error('upstream redirect limit');
}

function tmdbFixture(url) {
  const pathname = url.pathname;
  if (pathname === '/3/movie/372058') {
    return {
      id: 372058,
      original_language: 'ja',
      title: 'Your Name.',
      original_title: '君の名は。',
      release_date: '2016-08-26',
      poster_path: '/q719jXXEzOoYaps6babgKnONONX.jpg',
    };
  }
  if (pathname === '/3/movie/372058/alternative_titles') return { titles: [] };
  if (pathname === '/3/tv/289517') {
    return {
      id: 289517,
      original_language: 'ko',
      name: 'Dead-End Job',
      original_name: '꿀알바',
      first_air_date: '2026-01-01',
      poster_path: '/vrDDqk9PAkIs0PQAbW5G0yhPVS3.jpg',
      seasons: [{ season_number: 1, episode_count: 12 }],
    };
  }
  if (pathname === '/3/tv/289517/alternative_titles') return { results: [] };
  if (pathname === '/3/tv/289517/season/1/episode/1') return { name: 'Episode 1' };
  return { success: false, status_message: 'fixture-not-found' };
}

async function providerFetch(input, init = {}) {
  let parsed;
  try { parsed = new URL(input instanceof URL ? input.href : input instanceof Request ? input.url : String(input)); }
  catch { return new Response('', { status: 400 }); }
  if (/^(?:api\.tmdb\.org|api\.themoviedb\.org)$/i.test(parsed.hostname)) {
    const payload = tmdbFixture(parsed);
    const exists = payload && payload.success !== false;
    return Response.json(payload, { status: exists ? 200 : 404 });
  }
  const exactServer = isExactServerRequest(parsed);
  const response = await publicHttpsFetch(input, init);
  if (exactServer && response.ok) noteExactServerRequest(parsed);
  if (response.ok && isMultiMoviesSiteHost(parsed.hostname) &&
      /text\/html/i.test(response.headers.get('content-type') || '')) {
    try { observeWatchConfig(await response.clone().text(), response.url || parsed.href); }
    catch { /* oversized or unreadable page; normal provider parsing remains authoritative */ }
  }
  return response;
}

function quietProviderConsole() {
  globalThis.console = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
}

function restoreProviderGlobals() {
  globalThis.fetch = originalFetch;
  globalThis.console = originalConsole;
}

function normalizeType(stream) {
  const value = String(stream?.type || stream?.format || '').toLowerCase();
  if (/mp4/.test(value)) return 'mp4';
  if (/hls|m3u8/.test(value) || String(stream?.url || '').includes('.m3u8')) return 'hls';
  return 'unknown';
}

function safeQuality(stream) {
  const height = Number(stream?._height);
  if (Number.isSafeInteger(height) && height >= 144 && height <= 4320) return `${height}p`;
  const reported = String(stream?.quality || '').trim().toLowerCase();
  return /^(?:auto|144p|240p|360p|480p|540p|720p|1080p|1440p|2160p|4320p)$/.test(reported) ? reported : 'unknown';
}

async function readResponseBytes(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const part = value.subarray(0, maxBytes - total);
      chunks.push(Buffer.from(part));
      total += part.byteLength;
      if (total >= maxBytes) break;
    }
    return Buffer.concat(chunks, total);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function fetchText(url, headers) {
  const response = await globalThis.fetch(url, {
    method: 'GET',
    headers: headers || {},
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  return { status: response.status, ok: response.ok, url: response.url || String(url), text };
}

function resolveHlsReference(reference, baseUrl) {
  if (!reference || /^data:/i.test(reference)) return null;
  try {
    if (baseUrl) return new URL(reference, baseUrl).href;
    return new URL(reference).href;
  } catch {
    return null;
  }
}

async function inspectMediaPlaylist(rawUrl, headers, depth = 0) {
  if (depth > 2) return { valid: false, status: 0, reason: 'playlist-depth-cap' };
  const response = await fetchText(rawUrl, headers);
  const parsed = parseHlsManifest(response.text);
  if (!response.ok || !parsed.valid) {
    return { valid: false, status: response.status, host: hostOnly(response.url || rawUrl), reason: response.ok ? 'not-hls' : 'http-error' };
  }
  if (parsed.variants.length > 0) {
    const ordered = [...parsed.variants].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    const child = resolveHlsReference(ordered[0].uri, response.url || rawUrl);
    if (!child) return { valid: false, status: response.status, host: hostOnly(response.url || rawUrl), reason: 'variant-uri-invalid' };
    return inspectMediaPlaylist(child, headers, depth + 1);
  }
  const segmentRef = parsed.firstSegment;
  if (!segmentRef) return { valid: true, status: response.status, host: hostOnly(response.url || rawUrl), hasSegment: false, reason: 'media-playlist-without-segment' };
  const segmentUrl = resolveHlsReference(segmentRef, response.url || rawUrl);
  if (!segmentUrl) return { valid: false, status: response.status, host: hostOnly(response.url || rawUrl), reason: 'segment-uri-invalid' };
  const segment = await globalThis.fetch(segmentUrl, {
    method: 'GET',
    headers: { ...(headers || {}), Range: 'bytes=0-4095' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const bytes = Buffer.from(await segment.arrayBuffer());
  return {
    valid: response.ok && segment.ok && bytes.length > 0,
    status: response.status,
    segmentStatus: segment.status,
    segmentBytes: bytes.length,
    segmentKind: sniffMediaBytes(bytes),
    host: hostOnly(response.url || rawUrl),
    segmentHost: hostOnly(segment.url || segmentUrl),
    hasSegment: true,
    reason: response.ok && segment.ok && bytes.length > 0 ? '' : 'segment-fetch-failed',
  };
}

function safeSourceHeaders(rawHeaders) {
  const output = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return output;
  const allowed = new Set(['user-agent', 'accept', 'accept-language', 'origin', 'referer']);
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    const name = String(rawName).toLowerCase();
    if (!allowed.has(name) || typeof rawValue !== 'string') continue;
    let value = rawValue.trim();
    if (!value || value.length > 2048 || /[\r\n]/.test(value)) continue;
    if (name === 'origin' || name === 'referer') {
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue;
        value = name === 'origin' ? parsed.origin : `${parsed.origin}/`;
      } catch { continue; }
    }
    output[name] = value;
  }
  return output;
}

function researchCandidates(streams, testCase) {
  const candidates = [];
  const rejected = { dataUri: 0, unsafeUrl: 0, unsupported: 0 };
  for (const stream of streams) {
    const type = normalizeType(stream);
    if (type !== 'hls' && type !== 'mp4') {
      rejected.unsupported += 1;
      continue;
    }
    const url = typeof stream?.url === 'string' ? stream.url : '';
    if (/^data:/i.test(url)) {
      rejected.dataUri += 1;
      continue;
    }
    if (!isPublicMediaUrl(url)) {
      rejected.unsafeUrl += 1;
      continue;
    }
    const headers = safeSourceHeaders(stream.headers);
    candidates.push({
      key: `multimovies-${caseKey(testCase)}-${candidates.length + 1}`,
      type,
      url,
      ...(Object.keys(headers).length ? { headers } : {}),
      quality: safeQuality(stream),
      rank: candidates.length,
    });
    if (candidates.length >= MAX_STREAMS_TO_INSPECT) break;
  }
  return { candidates, rejected };
}

function makeResearchAdapter(candidateCases) {
  return {
    id: TEST_SOURCE_ID,
    label: 'Source 2',
    traits: ['aggregator'],
    enabled: () => true,
    async resolve(query) {
      const entry = candidateCases.get(`${query.type}:${query.tmdbId}:${query.season || 0}:${query.episode || 0}`);
      return { candidates: entry || [] };
    },
  };
}

async function inspectStream(stream) {
  const type = normalizeType(stream);
  const testCase = CASES.find(item => caseKey(item) === activeCaseKey);
  const result = {
    type,
    quality: safeQuality(stream),
    provider: String(stream?.provider || '').replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 40) || 'unknown',
    titleLabelMatches: testCase ? titleLabelMatches(stream, testCase) : false,
    audioRenditionCount: 0,
    distinctAudioLanguageCount: 0,
    languages: [],
    audioSegmentLanguages: [],
    manifestValid: false,
    videoBytes: null,
    audioBytes: [],
    uriScheme: 'unknown',
  };
  const headers = safeSourceHeaders(stream?.headers);
  if (type === 'mp4') {
    let url;
    try { url = new URL(stream.url); } catch { return result; }
    result.uriScheme = url.protocol.replace(':', '');
    const response = await globalThis.fetch(url.href, {
      method: 'GET',
      headers: { ...headers, Range: 'bytes=0-4095' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    result.manifestValid = response.ok && bytes.length > 0;
    result.videoBytes = { status: response.status, bytes: bytes.length, kind: sniffMediaBytes(bytes), host: hostOnly(response.url || url.href) };
    return result;
  }
  if (type !== 'hls' || typeof stream?.url !== 'string') return result;

  let masterText;
  let masterBase = '';
  if (stream.url.startsWith('data:')) {
    result.uriScheme = 'data';
    masterText = decodeDataHlsUrl(stream.url);
  } else {
    let url;
    try { url = new URL(stream.url); } catch { return result; }
    result.uriScheme = url.protocol.replace(':', '');
    const fetched = await fetchText(url.href, headers);
    if (!fetched.ok) return result;
    masterText = fetched.text;
    masterBase = fetched.url || url.href;
  }
  if (!masterText) return result;

  const master = parseHlsManifest(masterText);
  result.manifestValid = master.valid && master.variants.length > 0;
  const audio = master.media.filter(track => track.type === 'audio');
  const languageRows = audio.map(track => {
    const normalized = normalizeLang(track.language, track.name);
    return {
      language: normalized.code === 'und' ? '' : normalized.code,
      label: String(normalized.label || track.name || 'Unknown').replace(/[^A-Za-z0-9 ._()/-]/g, '').slice(0, 48),
      uri: track.uri,
    };
  });
  result.audioRenditionCount = audio.length;
  result.languages = [...new Set(languageRows.map(track => track.language).filter(Boolean))];
  result.distinctAudioLanguageCount = result.languages.length;

  const variants = [...master.variants].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  const videoUrl = variants[0] ? resolveHlsReference(variants[0].uri, masterBase || undefined) : null;
  if (videoUrl) {
    result.videoBytes = await inspectMediaPlaylist(videoUrl, headers);
  }

  const tracksToProbe = [];
  const seenProbeLanguages = new Set();
  for (const track of languageRows) {
    if (!track.uri || !track.language || seenProbeLanguages.has(track.language)) continue;
    tracksToProbe.push(track);
    seenProbeLanguages.add(track.language);
    if (tracksToProbe.length >= MAX_TRACKS_TO_BYTE_PROBE) break;
  }
  for (const track of tracksToProbe) {
    const trackUrl = resolveHlsReference(track.uri, masterBase || undefined);
    if (!trackUrl) {
      result.audioBytes.push({ language: track.language || 'und', label: track.label, valid: false, reason: 'audio-uri-invalid' });
      continue;
    }
    const probed = await inspectMediaPlaylist(trackUrl, headers);
    result.audioBytes.push({
      language: track.language || 'und',
      label: track.label,
      valid: probed.valid,
      status: probed.status || 0,
      segmentStatus: probed.segmentStatus || 0,
      segmentBytes: probed.segmentBytes || 0,
      segmentKind: probed.segmentKind || 'unknown',
      host: probed.host || hostOnly(trackUrl),
      reason: probed.reason || '',
    });
  }
  result.audioSegmentLanguages = [...new Set(result.audioBytes
    .filter(track => track.valid && track.segmentBytes > 0 && track.language !== 'und')
    .map(track => track.language))];
  return result;
}

function summarizeCase(testCase, streams, streamResults, error) {
  const evidence = caseEvidence.get(caseKey(testCase));
  return {
    label: testCase.label,
    type: testCase.type,
    tmdbId: testCase.tmdbId,
    ...(testCase.type === 'tv' ? { season: testCase.season, episode: testCase.episode } : {}),
    candidateCount: streams.length,
    exactServerRequestCount: evidence?.exactServerRequestCount || 0,
    exactServerHosts: [...(evidence?.exactServerHosts || [])].sort(),
    watchConfigPageCount: evidence?.watchConfigPageCount || 0,
    watchConfigServerCount: evidence?.watchConfigServerCount || 0,
    watchConfigHosts: [...(evidence?.watchConfigHosts || [])].sort(),
    networkHosts: [...(evidence?.networkHosts?.values() || [])].sort((a, b) => b.requests - a.requests || a.host.localeCompare(b.host)),
    serverResolutionMode: evidence?.watchConfigServerCount > 0 ? 'watch-config' : 'direct-fallback-or-unconfirmed',
    titleLabelMatches: streams.filter(stream => titleLabelMatches(stream, testCase)).length,
    candidates: streamResults,
    error: error || '',
  };
}

function configureResearchEnvironment() {
  process.env.NODE_ENV = 'test';
  process.env.ELFURA_QUIET_ENV = '1';
  process.env.ELFURA_RESOLVER_URL = '';
  process.env.ELFURA_RESOLVER_ALLOW_LOCAL = '1';
  process.env.ELFURA_RESOLVE_BUDGET_MS = '12000';
  process.env.RESOLVE_TIMEOUT_MS = '12000';
  process.env.TMDB_TIMEOUT_MS = '7000';
  process.env.TMDB_API_BASE = 'https://api.themoviedb.org/3';
  process.env.TMDB_API_KEY = 'fixture-only';
  process.env.TMDB_BEARER_TOKEN = '';
  process.env.TMDB_DISABLE_FALLBACK = '1';
  process.env.OPENSUBTITLES_ENABLED = '0';
  process.env.RELAY_MODE = 'full';
  process.env.REQUIRE_PLAYBACK_TOKEN = '0';
  process.env.RATE_LIMIT_PER_MIN = '1000';
  process.env.ELFURA_SECRET = 'multimovies-research-only-not-a-production-secret';
  for (const name of [
    'ELFURA_CITADEL_ENABLED',
    'ELFURA_NXSHA_ENABLED',
    'ELFURA_VIDLY_ENABLED',
    'ELFURA_ANIMESALT_ENABLED',
  ]) process.env[name] = '0';
}

let researchApp = null;
let researchTempDirectory = '';

async function startResearchBackend(candidateCases) {
  configureResearchEnvironment();
  researchTempDirectory = await mkdtemp(path.join(os.tmpdir(), 'elfura-multimovies-research-'));
  process.env.ROXY_DATA_DIR = researchTempDirectory;
  const loaded = loadBackendConfig();
  const app = createBackendServer({
    ...loaded,
    isProd: false,
    requireToken: false,
    bindTokenIp: false,
    rateLimitPerMin: 1000,
    resolveTimeoutMs: 12_000,
    relayMode: 'full',
    tmdb: {
      ...loaded.tmdb,
      apiBase: 'https://api.themoviedb.org/3',
      apiKey: 'fixture-only',
      bearerToken: '',
      timeoutMs: 7_000,
    },
  });
  researchApp = app;
  app.registry.adapters.push(makeResearchAdapter(candidateCases));
  report.testOnlyAdapterInjected = true;
  report.runtimeSourceIds = app.registry.listPublicSources().map(source => source.id);
  assert.deepEqual(report.runtimeSourceIds, [TEST_SOURCE_ID], 'only the ephemeral research adapter may be enabled');
  assert.deepEqual(approvedSourceIds(), EXPECTED_PRODUCTION_IDS, 'test-only adapter injection must not modify the production manifest');
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const address = app.server.address();
  assert(address && typeof address === 'object');
  return { app, base: `http://127.0.0.1:${address.port}`, tempDirectory: researchTempDirectory };
}

function localRelayTicket(raw, base, relativeTo = base) {
  try {
    const target = new URL(raw, relativeTo);
    if (target.origin !== new URL(base).origin || target.pathname !== '/api/v1/stream' || !target.searchParams.has('t')) return null;
    return target.href;
  } catch {
    return null;
  }
}

async function fetchRelay(base, raw, relativeTo = base, headers = {}) {
  const evidence = currentCaseEvidence();
  if (!evidence || evidence.relayRequests >= MAX_RELAY_REQUESTS_PER_CASE) {
    throw Object.assign(new Error('relay request budget reached'), { name: 'RelayBudgetError' });
  }
  const url = localRelayTicket(raw, base, relativeTo);
  if (!url) throw Object.assign(new Error('relay child was not a local sealed ticket'), { name: 'RelayTicketError' });
  evidence.relayRequests += 1;
  return originalFetch(url, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS + 5_000),
  });
}

function manifestLanguages(manifest) {
  const rows = manifest.media.filter(track => track.type === 'audio').map(track => {
    const normalized = normalizeLang(track.language, track.name);
    return { language: normalized.code === 'und' ? '' : normalized.code, uri: track.uri };
  });
  return { rows, languages: [...new Set(rows.map(row => row.language).filter(Boolean))] };
}

function hasVideoSegmentBytes(candidate) {
  const result = candidate?.videoBytes;
  const bytes = Number(result?.segmentBytes ?? result?.bytes ?? 0);
  return candidate?.type === 'hls' && result?.valid === true && bytes > 0;
}

async function inspectRelayMediaPlaylist(base, raw, relativeTo, depth = 0) {
  if (depth > 2) return { valid: false, segmentBytes: 0, reason: 'playlist-depth-cap' };
  const response = await fetchRelay(base, raw, relativeTo, { Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*' });
  const status = response.status;
  const body = (await readResponseBytes(response)).toString('utf8');
  const manifest = parseHlsManifest(body);
  if (!response.ok || !manifest.valid) return { valid: false, status, segmentBytes: 0, reason: response.ok ? 'not-hls' : `http-${status}` };
  if (manifest.variants.length > 0) {
    const variant = [...manifest.variants].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
    const childUrl = localRelayTicket(variant.uri, base, response.url || relativeTo);
    if (!childUrl) return { valid: false, status, segmentBytes: 0, reason: 'variant-not-relayed' };
    return inspectRelayMediaPlaylist(base, childUrl, response.url || relativeTo, depth + 1);
  }
  if (!manifest.firstSegment) return { valid: false, status, segmentBytes: 0, reason: 'playlist-no-segment' };
  const segmentUrl = localRelayTicket(manifest.firstSegment, base, response.url || relativeTo);
  if (!segmentUrl) return { valid: false, status, segmentBytes: 0, reason: 'segment-not-relayed' };
  const segment = await fetchRelay(base, segmentUrl, base, { Accept: '*/*', Range: 'bytes=0-4095' });
  const bytes = await readResponseBytes(segment, 4096);
  return {
    valid: (segment.ok || segment.status === 206) && bytes.length > 0,
    status,
    segmentStatus: segment.status,
    segmentBytes: bytes.length,
    segmentKind: sniffMediaBytes(bytes),
    reason: (segment.ok || segment.status === 206) && bytes.length > 0 ? '' : `segment-http-${segment.status}`,
  };
}

async function inspectElfuraRelay(base, option) {
  const result = {
    requests: 0,
    localTicket: Boolean(localRelayTicket(option?.url || '', base)),
    mediaValid: false,
    mediaBytes: 0,
    mediaKind: 'unknown',
    masterValid: false,
    variantRewritten: false,
    audioRenditionCount: 0,
    languages: [],
    availableAudioLangs: [],
    languagesMatchOption: false,
    videoSegment: { valid: false, bytes: 0 },
    audioSegments: [],
    multiAudioSegments: false,
    error: '',
  };
  if (!option || !result.localTicket) return result;
  try {
    if (option.type === 'mp4') {
      const response = await fetchRelay(base, option.url, base, { Accept: '*/*', Range: 'bytes=0-4095' });
      result.requests += 1;
      const bytes = await readResponseBytes(response, 4096);
      result.mediaBytes = bytes.length;
      result.mediaKind = sniffMediaBytes(bytes);
      result.mediaValid = (response.ok || response.status === 206) && bytes.length > 0 &&
        !/text\/html|application\/json/i.test(response.headers.get('content-type') || '');
      result.videoSegment = { valid: result.mediaValid, bytes: bytes.length, kind: result.mediaKind, status: response.status };
      return result;
    }
    if (option.type !== 'hls') return result;
    const masterResponse = await fetchRelay(base, option.url, base, { Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*' });
    result.requests += 1;
    const masterText = (await readResponseBytes(masterResponse)).toString('utf8');
    const master = parseHlsManifest(masterText);
    result.masterValid = masterResponse.ok && master.valid && master.variants.length > 0;
    const audio = manifestLanguages(master);
    result.audioRenditionCount = audio.rows.length;
    result.languages = audio.languages;
    result.availableAudioLangs = [...new Set((Array.isArray(option.availableAudioLangs) ? option.availableAudioLangs : [])
      .map(language => normalizeLang(language).code)
      .filter(code => code && code !== 'und'))].sort();
    result.languagesMatchOption = JSON.stringify([...result.languages].sort()) === JSON.stringify(result.availableAudioLangs);

    const variant = [...master.variants].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
    const variantUrl = variant ? localRelayTicket(variant.uri, base, masterResponse.url || base) : null;
    result.variantRewritten = Boolean(variantUrl);
    if (variantUrl) {
      const video = await inspectRelayMediaPlaylist(base, variantUrl, masterResponse.url || base);
      result.videoSegment = {
        valid: video.valid && video.segmentBytes > 0,
        status: video.segmentStatus || video.status || 0,
        bytes: video.segmentBytes || 0,
        kind: video.segmentKind || 'unknown',
      };
    }

    const selectedAudio = [];
    const seen = new Set();
    for (const track of audio.rows) {
      if (!track.uri || !track.language || seen.has(track.language)) continue;
      selectedAudio.push(track);
      seen.add(track.language);
      if (selectedAudio.length >= MAX_TRACKS_TO_BYTE_PROBE) break;
    }
    for (const track of selectedAudio) {
      const audioUrl = localRelayTicket(track.uri, base, masterResponse.url || base);
      const checked = audioUrl
        ? await inspectRelayMediaPlaylist(base, audioUrl, masterResponse.url || base)
        : { valid: false, segmentBytes: 0, reason: 'audio-not-relayed' };
      result.audioSegments.push({
        language: track.language,
        valid: checked.valid && checked.segmentBytes > 0,
        status: checked.segmentStatus || checked.status || 0,
        bytes: checked.segmentBytes || 0,
        kind: checked.segmentKind || 'unknown',
      });
    }
    result.multiAudioSegments = result.audioSegments.filter(row => row.valid && row.bytes > 0)
      .map(row => row.language).filter((language, index, all) => all.indexOf(language) === index).length >= 2;
    result.mediaValid = result.masterValid && result.variantRewritten && result.videoSegment.valid;
  } catch (error) {
    result.error = safeName(error);
  }
  const evidence = currentCaseEvidence();
  result.requests = evidence?.relayRequests || result.requests;
  return result;
}

async function resolveThroughElfura(base, testCase) {
  const result = {
    status: 0,
    mediaIdentityMatches: false,
    optionCount: 0,
    sourceId: '',
    type: '',
    availableAudioLangs: [],
    multiAudio: false,
    localRelayTicket: false,
    error: '',
  };
  let option = null;
  try {
    const url = new URL('/api/v1/playback', base);
    url.searchParams.set('type', testCase.type);
    url.searchParams.set('tmdb', testCase.tmdbId);
    url.searchParams.set('source', TEST_SOURCE_ID);
    if (testCase.type === 'tv') {
      url.searchParams.set('s', String(testCase.season));
      url.searchParams.set('e', String(testCase.episode));
    }
    const response = await originalFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 Elfura MultiMovies research', Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS + 8_000),
    });
    result.status = response.status;
    const payload = await response.json();
    const media = payload?.media || {};
    result.mediaIdentityMatches = response.ok && payload?.ok === true && media.type === testCase.type &&
      media.tmdbId === testCase.tmdbId && (testCase.type !== 'tv' ||
        (Number(media.season) === testCase.season && Number(media.episode) === testCase.episode));
    const options = Array.isArray(payload?.sources) ? payload.sources : [];
    const matching = options.filter(row => row?.sourceId === TEST_SOURCE_ID);
    result.optionCount = matching.length;
    option = matching[0] || (payload?.primary?.sourceId === TEST_SOURCE_ID ? payload.primary : null);
    if (option) {
      result.sourceId = String(option.sourceId);
      result.type = ['hls', 'mp4', 'dash'].includes(option.type) ? option.type : 'unknown';
      result.availableAudioLangs = [...new Set((Array.isArray(option.availableAudioLangs) ? option.availableAudioLangs : [])
        .map(language => normalizeLang(language).code)
        .filter(code => code && code !== 'und'))].sort();
      result.multiAudio = option.multiAudio === true;
      result.localRelayTicket = Boolean(localRelayTicket(option.url, base));
    }
  } catch (error) {
    result.error = safeName(error);
  }
  return { result, option };
}

const report = {
  kind: 'multimovies-preintegration-research',
  generatedAt: new Date().toISOString(),
  upstream: {
    repository: 'mayurgj/nama',
    commit: process.env.MULTIMOVIES_NAMA_COMMIT || '',
    providerMode: process.env.MULTIMOVIES_PROVIDER_MODE || 'upstream-default',
  },
  productionSourceIds: [],
  productionManifestUnchanged: false,
  testOnlyAdapterId: TEST_SOURCE_ID,
  testOnlyAdapterInjected: false,
  runtimeSourceIds: [],
  requestBudget: {
    maxHttpRequests: MAX_HTTP_REQUESTS,
    maxConcurrency: MAX_CONCURRENT_REQUESTS,
    timeoutMs: REQUEST_TIMEOUT_MS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    maxRequestBodyBytes: MAX_REQUEST_BODY_BYTES,
    maxRelayRequestsPerCase: MAX_RELAY_REQUESTS_PER_CASE,
  },
  network: { totalRequests: 0, peakConcurrency: 0, hosts: [], blocked: [] },
  cases: [],
  gates: {
    movieCandidates: false,
    tvEpisodeCandidates: false,
    movieExactIdentity: false,
    tvEpisodeExactIdentity: false,
    serverDiscovery: false,
    safeAdapterCandidates: false,
    hlsManifest: false,
    videoSegments: false,
    multiAudioTracks: false,
    multiAudioSegments: false,
    audioLanguagesFromManifest: false,
    elfuraRegistry: false,
    elfuraRelay: false,
    elfuraRelayAudio: false,
    requestCapNotReached: false,
    passed: false,
  },
  failure: '',
};

function fakeResponse(url, body, contentType) {
  const response = new Response(body, { status: 200, headers: { 'content-type': contentType } });
  Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

async function fakeRelayFetch(input) {
  const raw = input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
  const url = new URL(raw);
  if (/^(?:api\.tmdb\.org|api\.themoviedb\.org)$/i.test(url.hostname)) return providerFetch(input);
  if (url.hostname !== 'media.example') throw new Error('self-test egress blocked');
  if (url.pathname === '/master.m3u8') {
    return fakeResponse(url.href, [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio-en.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hi",DEFAULT=NO,URI="audio-hi.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,AUDIO="audio"',
      'video.m3u8',
    ].join('\n'), 'application/vnd.apple.mpegurl');
  }
  if (url.pathname === '/video.m3u8') {
    return fakeResponse(url.href, '#EXTM3U\n#EXTINF:4.0,\nvideo.ts\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl');
  }
  if (url.pathname === '/audio-en.m3u8') {
    return fakeResponse(url.href, '#EXTM3U\n#EXTINF:4.0,\naudio-en.ts\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl');
  }
  if (url.pathname === '/audio-hi.m3u8') {
    return fakeResponse(url.href, '#EXTM3U\n#EXTINF:4.0,\naudio-hi.ts\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl');
  }
  if (/\.(?:ts|m4s)$/.test(url.pathname)) {
    const bytes = Buffer.alloc(564);
    bytes[0] = 0x47;
    bytes[188] = 0x47;
    bytes[376] = 0x47;
    return fakeResponse(url.href, bytes, 'video/mp2t');
  }
  throw new Error('self-test unknown media route');
}

async function runSelfTest() {
  const sample = CASES[1];
  const selected = researchCandidates([
    { type: 'hls', url: 'data:application/vnd.apple.mpegurl;base64,SGVsbG8=', headers: { Cookie: 'secret', Referer: 'https://embed.example/watch?token=secret' } },
    { type: 'hls', url: 'https://127.0.0.1/master.m3u8' },
    { type: 'hls', url: 'https://media.example/master.m3u8', headers: { Cookie: 'secret', Authorization: 'secret', Referer: 'https://embed.example/watch?token=secret' } },
  ], sample);
  assert.equal(selected.candidates.length, 1);
  assert.equal(selected.rejected.dataUri, 1);
  assert.equal(selected.rejected.unsafeUrl, 1);
  assert.equal(selected.candidates[0].headers.referer, 'https://embed.example/');
  assert.equal('cookie' in selected.candidates[0].headers, false);
  assert.equal('authorization' in selected.candidates[0].headers, false);
  const requestHeaders = nodeHeaders({ Cookie: 'secret', Authorization: 'secret', Host: '127.0.0.1', 'X-Forwarded-For': '127.0.0.1' });
  assert.equal(requestHeaders.has('cookie'), false);
  assert.equal(requestHeaders.has('authorization'), false);
  assert.equal(requestHeaders.has('host'), false);
  assert.equal(requestHeaders.has('x-forwarded-for'), false);
  assert.equal(titleLabelMatches({ title: 'Dead-End Job | S01 E01' }, sample), true);
  assert.equal(exactServerPath(new URL('https://embed.vidrift.net/embed/tv/289517/1/1'), sample), true);
  assert.equal(exactServerIdentity(new URL('https://vidbolt.xyz/api/resolve?type=tv&id=289517&season=1&episode=1'), sample), true);
  assert.equal(exactServerIdentity(new URL('https://vidbolt.xyz/api/resolve?type=tv&id=289517&season=1&episode=2'), sample), false);
  assert.equal(hasVideoSegmentBytes({ type: 'hls', videoBytes: { valid: true, segmentBytes: 564 } }), true);
  assert.equal(hasVideoSegmentBytes({ type: 'hls', videoBytes: { valid: true, bytes: 564 } }), true);
  assert.equal(hasVideoSegmentBytes({ type: 'hls', videoBytes: { valid: false, segmentBytes: 564 } }), false);
  assert.equal(hasVideoSegmentBytes({ type: 'mp4', videoBytes: { valid: true, bytes: 564 } }), false);

  const workers = Array.from({ length: 15 }, async (_, index) => {
    await acquireSlot();
    try { await new Promise(resolve => setTimeout(resolve, index % 3 + 1)); }
    finally { releaseSlot(); }
  });
  await Promise.all(workers);
  assert.equal(activeRequests, 0);
  assert.equal(waiters.length, 0);
  assert(peakConcurrency > 0 && peakConcurrency <= MAX_CONCURRENT_REQUESTS);

  const candidates = new Map();
  for (const testCase of CASES) {
    const title = testCase.type === 'movie' ? 'Your Name.' : 'Dead-End Job | S01 E01';
    const mapped = researchCandidates([{
      type: 'hls', url: 'https://media.example/master.m3u8', _height: 720,
      title: `🎬 ${title}`, name: '720p | Multi Audio', headers: { Referer: 'https://media.example/watch?secret=yes' },
    }], testCase);
    candidates.set(caseKey(testCase), mapped.candidates);
  }
  globalThis.fetch = fakeRelayFetch;
  quietProviderConsole();
  try {
    const backend = await startResearchBackend(candidates);
    for (const testCase of CASES) {
      activeCaseKey = caseKey(testCase);
      const playback = await resolveThroughElfura(backend.base, testCase);
      assert.equal(playback.result.mediaIdentityMatches, true);
      assert.equal(playback.result.sourceId, TEST_SOURCE_ID);
      assert.equal(playback.result.localRelayTicket, true);
      assert.deepEqual(playback.result.availableAudioLangs, ['en', 'hi']);
      assert.equal(playback.result.multiAudio, true);
      const relay = await inspectElfuraRelay(backend.base, playback.option);
      assert.equal(relay.mediaValid, true);
      assert.equal(relay.languagesMatchOption, true);
      assert.equal(relay.multiAudioSegments, true);
    }
  } finally {
    activeCaseKey = '';
    await cleanup();
    restoreProviderGlobals();
  }
  originalConsole.log('✓ MultiMovies bounded transport, exact episode matching, source injection, and Elfura HLS relay self-test');
}

function refreshNetworkReport() {
  report.network = {
    totalRequests: requestCount,
    peakConcurrency,
    hosts: [...requestStats.values()].sort((a, b) => b.requests - a.requests || a.host.localeCompare(b.host)),
    blocked: blockedRequests,
  };
}

async function writeReport() {
  refreshNetworkReport();
  const serialized = JSON.stringify(report);
  assert(!/https?:\/\/|data:application|(?:signature|token|expires)=/i.test(serialized), 'research artifact contains raw URL or signed query material');
  await writeFile(OUTPUT_PATH, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = report.cases.map(row => {
      const languages = [...new Set(row.candidates.flatMap(candidate => candidate.languages || []))].sort().join(', ') || '—';
      return `| ${row.label} | ${row.candidateCount} | ${row.exactServerRequestCount > 0 ? 'yes' : 'no'} | ${languages} | ${row.playback?.sourceId === TEST_SOURCE_ID ? 'yes' : 'no'} | ${row.relay?.mediaValid ? 'yes' : 'no'} |`;
    });
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      '## MultiMovies pre-integration qualification',
      '',
      `Pinned upstream revision: \`${report.upstream.commit.slice(0, 12)}\`; ephemeral provider mode: \`${report.upstream.providerMode}\` (temporary runner-only edit; no upstream code copied into Elfura).`,
      '',
      '| Sample | Provider candidates | Exact server path observed | Manifest audio codes | Test-only registry | Relay bytes |',
      '|---|---:|---|---|---|---|',
      ...rows,
      '',
      `Network requests: ${report.network.totalRequests}/${MAX_HTTP_REQUESTS}; peak concurrency: ${report.network.peakConcurrency}/${MAX_CONCURRENT_REQUESTS}.`,
      `Research gates: \`${JSON.stringify(report.gates)}\`.`,
      `Sanitized report artifact: \`${path.basename(OUTPUT_PATH)}\`.`,
    ].join('\n') + '\n');
  }
}

function summarizeRun() {
  originalConsole.log(`MultiMovies qualification: requests=${requestCount}/${MAX_HTTP_REQUESTS}, peak=${peakConcurrency}/${MAX_CONCURRENT_REQUESTS}, passed=${report.gates.passed}`);
  for (const row of report.cases) {
    const languages = [...new Set(row.candidates.flatMap(candidate => candidate.languages || []))].sort().join(', ') || 'none';
    originalConsole.log(
      `  ${row.label}: candidates=${row.candidateCount}, exact-server=${row.exactServerRequestCount > 0}, ` +
      `manifest-audio=${languages}, registry=${row.playback?.sourceId === TEST_SOURCE_ID}, ` +
      `relay=${Boolean(row.relay?.mediaValid)}, error=${row.error || 'none'}`,
    );
  }
  originalConsole.log(`  sanitized report: ${OUTPUT_PATH}`);
}

function emitWorkflowAnnotation() {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const atom = value => String(value ?? 'none').replace(/[^A-Za-z0-9_.:+-]/g, '_').slice(0, 96) || 'none';
  const gates = Object.entries(report.gates)
    .map(([name, passed]) => `${atom(name)}=${Boolean(passed)}`).join(',');
  const cases = report.cases.map(row => {
    const candidateDetails = row.candidates.map(candidate => {
      const languages = [...new Set(candidate.languages || [])].map(atom).sort().join('+') || 'none';
      const video = candidate.videoBytes
        ? `${Boolean(candidate.videoBytes.valid ?? candidate.manifestValid)}-${Number(candidate.videoBytes.status || 0)}` +
          `-${Number(candidate.videoBytes.segmentStatus || 0)}-${Number(candidate.videoBytes.segmentBytes || candidate.videoBytes.bytes || 0)}` +
          `-${atom(candidate.videoBytes.segmentKind || candidate.videoBytes.kind)}-${atom(candidate.videoBytes.reason)}`
        : 'none';
      const audio = (candidate.audioBytes || []).map(track =>
        `${atom(track.language)}:${Boolean(track.valid)}:${Number(track.segmentStatus || track.status || 0)}:${Number(track.segmentBytes || 0)}`,
      ).join('+') || 'none';
      return `${atom(candidate.type)}-${atom(candidate.quality)}-p${atom(candidate.provider)}-uri${atom(candidate.uriScheme)}` +
        `-m${Boolean(candidate.manifestValid)}` +
        `-a${Number(candidate.audioRenditionCount || 0)}/${Number(candidate.distinctAudioLanguageCount || 0)}[${languages}]` +
        `-v${video}-as[${audio}]-err${atom(candidate.error)}`;
    }).join(',') || 'none';
    const playback = row.playback || {};
    const relay = row.relay || {};
    const relayAudio = (relay.audioSegments || []).map(track =>
      `${atom(track.language)}:${Boolean(track.valid)}:${Number(track.status || 0)}:${Number(track.bytes || 0)}`,
    ).join('+') || 'none';
    const rejected = row.rejectedCandidates || {};
    const caseNetwork = (row.networkHosts || []).slice(0, 6).map(host => {
      const statuses = Object.entries(host.statuses || {}).map(([status, count]) => `${Number(status)}x${Number(count)}`).join('+') || 'none';
      return `${atom(host.host)}=${Number(host.requests || 0)}[${statuses}]`;
    }).join(',') || 'none';
    return `${atom(row.type)}:${Number(row.tmdbId || 0)}${row.type === 'tv' ? `:${Number(row.season || 0)}x${Number(row.episode || 0)}` : ''}` +
      `/raw${Number(row.candidateCount || 0)}/safe${Number(row.adapterCandidateCount || 0)}` +
      `/title${Number(row.titleLabelMatches || 0)}/server${atom(row.serverResolutionMode)}` +
      `/exact${Number(row.exactServerRequestCount || 0)}[${(row.exactServerHosts || []).map(atom).join('+') || 'none'}]` +
      `/watch${Number(row.watchConfigPageCount || 0)}:${Number(row.watchConfigServerCount || 0)}` +
      `[${(row.watchConfigHosts || []).map(atom).join('+') || 'none'}]` +
      `/reject${Number(rejected.dataUri || 0)}:${Number(rejected.unsafeUrl || 0)}:${Number(rejected.unsupported || 0)}` +
      `/net[${caseNetwork}]/streams[${candidateDetails}]` +
      `/play${Number(playback.status || 0)}:${Boolean(playback.mediaIdentityMatches)}:${atom(playback.sourceId)}:${atom(playback.type)}` +
      `:${Boolean(playback.localRelayTicket)}:${(playback.availableAudioLangs || []).map(atom).join('+') || 'none'}:${atom(playback.error)}` +
      `/relay${Boolean(relay.masterValid)}:${Boolean(relay.mediaValid)}:${Number(relay.mediaBytes || 0)}` +
      `:video${Boolean(relay.videoSegment?.valid)}:${Number(relay.videoSegment?.status || 0)}:${Number(relay.videoSegment?.bytes || 0)}:${atom(relay.videoSegment?.kind)}` +
      `:audio${Number(relay.audioRenditionCount || 0)}[${(relay.languages || []).map(atom).join('+') || 'none'}]` +
      `:segments[${relayAudio}]:${atom(relay.error)}/error${atom(row.error)}`;
  }).join(';') || 'none';
  const network = report.network.hosts.slice(0, 8).map(host => {
    const statuses = Object.entries(host.statuses || {}).map(([status, count]) => `${Number(status)}x${Number(count)}`).join('+') || 'none';
    return `${atom(host.host)}=${Number(host.requests || 0)}[${statuses}]`;
  }).join(',') || 'none';
  const blocked = report.network.blocked.slice(0, 8)
    .map(row => `${atom(row.host)}:${atom(row.method)}:${atom(row.reason)}`).join(',') || 'none';
  const raw = `passed=${Boolean(report.gates.passed)}; failure=${atom(report.failure)}; ` +
    `provider-mode=${atom(report.upstream.providerMode)}; requests=${requestCount}/${MAX_HTTP_REQUESTS}; ` +
    `peak=${peakConcurrency}/${MAX_CONCURRENT_REQUESTS}; production-unchanged=${Boolean(report.productionManifestUnchanged)}; gates=${gates}; ` +
    `cases=${cases}; network=${network}; blocked=${blocked}`;
  const message = raw.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  originalConsole.log(`::notice file=.github/workflows/multimovies-research-qualification.yml,line=1,title=Sanitized MultiMovies result::${message}`);
}

async function run() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'live MultiMovies requests are allowed only in GitHub Actions');
  assert.deepEqual(approvedSourceIds(), EXPECTED_PRODUCTION_IDS, 'the production source manifest must remain unchanged during research');
  report.productionSourceIds = approvedSourceIds();
  report.productionManifestUnchanged = true;

  const checkout = process.env.MULTIMOVIES_NAMA_CHECKOUT;
  const providerPath = process.env.MULTIMOVIES_PROVIDER_PATH;
  const commit = process.env.MULTIMOVIES_NAMA_COMMIT || '';
  assert(checkout && providerPath, 'the pinned NAMA checkout and provider path must be supplied by the workflow');
  assert(/^[0-9a-f]{40}$/i.test(commit), 'the pinned NAMA commit must be a full SHA');
  const actualCommit = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(actualCommit, commit, 'the research runner must use the exact reviewed NAMA commit');
  assert.equal(path.resolve(providerPath), path.join(path.resolve(checkout), 'providers', 'multimovies.js'));
  await access(providerPath);
  assert.equal(report.upstream.providerMode, 'per-source-url', 'the live qualification must use the ephemeral per-source URL-HLS experiment');
  const providerSource = await readFile(providerPath, 'utf8');
  assert.match(providerSource, /\bvar PER_RES_MODE\s*=\s*["']master["'];/, 'the ephemeral provider must select URL-based HLS masters');
  assert.match(providerSource, /function mmStreamsFromParsed\(parsed, ctx, sourceUrl\)/, 'the ephemeral provider must support per-source HLS URLs');
  assert.match(providerSource, /mmStreamsFromParsed\(item\.parsed, itemCtx, item\.src\.url\)/, 'synthetic merged playlists must be bypassed during the relay experiment');
  const require = createRequire(import.meta.url);
  const { getStreams } = require(providerPath);
  assert.equal(typeof getStreams, 'function', 'the pinned provider must export getStreams');

  globalThis.fetch = providerFetch;
  quietProviderConsole();
  const candidateCases = new Map();
  for (const testCase of CASES) {
    activeCaseKey = caseKey(testCase);
    const started = Date.now();
    let streams = [];
    let error = '';
    try {
      streams = await getStreams(testCase.tmdbId, testCase.type, testCase.season, testCase.episode);
      if (!Array.isArray(streams)) streams = [];
    } catch (caught) {
      error = safeName(caught);
    }

    const mapped = researchCandidates(streams, testCase);
    candidateCases.set(caseKey(testCase), mapped.candidates);
    const inspectable = streams.filter(stream => ['hls', 'mp4'].includes(normalizeType(stream))).slice(0, MAX_STREAMS_TO_INSPECT);
    const streamResults = [];
    for (const stream of inspectable) {
      try {
        streamResults.push(await inspectStream(stream));
      } catch (caught) {
        streamResults.push({
          type: normalizeType(stream),
          quality: safeQuality(stream),
          titleLabelMatches: titleLabelMatches(stream, testCase),
          error: safeName(caught),
          manifestValid: false,
          audioRenditionCount: 0,
          distinctAudioLanguageCount: 0,
          languages: [],
          audioSegmentLanguages: [],
          audioBytes: [],
        });
      }
    }
    const row = summarizeCase(testCase, streams, streamResults, error);
    row.adapterCandidateCount = mapped.candidates.length;
    row.rejectedCandidates = mapped.rejected;
    row.elapsedMs = Date.now() - started;
    report.cases.push(row);
    const evidence = currentCaseEvidence();
    if (evidence) evidence.observedTitleLine = row.titleLabelMatches > 0;
  }

  const backend = await startResearchBackend(candidateCases);
  for (const testCase of CASES) {
    activeCaseKey = caseKey(testCase);
    const row = report.cases.find(item => caseKey(item) === activeCaseKey);
    if (!row) continue;
    const playback = await resolveThroughElfura(backend.base, testCase);
    row.playback = playback.result;
    row.relay = await inspectElfuraRelay(backend.base, playback.option);
    const evidence = currentCaseEvidence();
    row.exactServerRequestCount = evidence?.exactServerRequestCount || 0;
    row.exactServerHosts = [...(evidence?.exactServerHosts || [])].sort();
    row.watchConfigPageCount = evidence?.watchConfigPageCount || 0;
    row.watchConfigServerCount = evidence?.watchConfigServerCount || 0;
    row.watchConfigHosts = [...(evidence?.watchConfigHosts || [])].sort();
    row.serverResolutionMode = row.watchConfigServerCount > 0
      ? 'watch-config'
      : row.exactServerRequestCount > 0 && row.candidateCount > 0 ? 'direct-fallback' : 'not-observed';
    row.titleLabelMatches = evidence?.observedTitleLine ? row.titleLabelMatches : 0;
    row.relayRequests = evidence?.relayRequests || 0;
  }
  activeCaseKey = '';

  const movie = report.cases.find(row => row.type === 'movie');
  const tv = report.cases.find(row => row.type === 'tv');
  const allCandidates = report.cases.flatMap(row => row.candidates);
  const exactIdentity = row => Boolean(row && row.exactServerRequestCount > 0 && row.titleLabelMatches > 0 && row.playback?.mediaIdentityMatches);
  report.gates.movieCandidates = Boolean(movie && movie.candidateCount > 0);
  report.gates.tvEpisodeCandidates = Boolean(tv && tv.candidateCount > 0);
  report.gates.movieExactIdentity = exactIdentity(movie);
  report.gates.tvEpisodeExactIdentity = exactIdentity(tv);
  report.gates.serverDiscovery = report.cases.length === CASES.length && report.cases.every(row =>
    row.candidateCount > 0 && (row.watchConfigServerCount > 0 || row.serverResolutionMode === 'direct-fallback'));
  report.gates.safeAdapterCandidates = report.cases.length === CASES.length && report.cases.every(row => row.adapterCandidateCount > 0);
  report.gates.hlsManifest = allCandidates.some(candidate => candidate.type === 'hls' && candidate.manifestValid);
  report.gates.videoSegments = allCandidates.some(hasVideoSegmentBytes);
  report.gates.multiAudioTracks = allCandidates.some(candidate => candidate.type === 'hls' && candidate.audioRenditionCount >= 2 && candidate.distinctAudioLanguageCount >= 2);
  report.gates.multiAudioSegments = allCandidates.some(candidate => candidate.type === 'hls' && (candidate.audioSegmentLanguages || []).length >= 2);
  report.gates.audioLanguagesFromManifest = allCandidates.some(candidate => candidate.type === 'hls' &&
    candidate.audioRenditionCount >= 2 && candidate.distinctAudioLanguageCount >= 2 && candidate.languages.length >= 2);
  report.gates.elfuraRegistry = report.cases.length === CASES.length && report.cases.every(row =>
    row.playback?.mediaIdentityMatches && row.playback?.sourceId === TEST_SOURCE_ID && row.playback?.localRelayTicket);
  report.gates.elfuraRelay = report.cases.length === CASES.length && report.cases.every(row =>
    row.relay?.localTicket && row.relay?.mediaValid);
  report.gates.elfuraRelayAudio = report.cases.some(row => row.relay?.masterValid &&
    row.relay?.languagesMatchOption && row.relay?.multiAudioSegments);
  report.gates.requestCapNotReached = !blockedRequests.some(row => row.reason === 'total-request-cap') && requestCount <= MAX_HTTP_REQUESTS;
  report.gates.passed = report.productionManifestUnchanged &&
    report.gates.movieCandidates && report.gates.tvEpisodeCandidates &&
    report.gates.movieExactIdentity && report.gates.tvEpisodeExactIdentity && report.gates.serverDiscovery &&
    report.gates.safeAdapterCandidates && report.gates.hlsManifest && report.gates.videoSegments &&
    report.gates.multiAudioTracks && report.gates.multiAudioSegments && report.gates.audioLanguagesFromManifest &&
    report.gates.elfuraRegistry && report.gates.elfuraRelay && report.gates.elfuraRelayAudio &&
    report.gates.requestCapNotReached;

  await writeReport();
  summarizeRun();
  if (!report.gates.passed) throw new Error('one or more bounded MultiMovies qualification gates did not pass');
  emitWorkflowAnnotation();
}

async function cleanup() {
  if (researchApp?.server?.listening) {
    researchApp.server.closeAllConnections?.();
    await new Promise(resolve => researchApp.server.close(() => resolve()));
  }
  if (researchTempDirectory) {
    await rm(researchTempDirectory, { recursive: true, force: true }).catch(() => {});
    researchTempDirectory = '';
  }
}

if (process.argv[2] === '--self-test') {
  await runSelfTest();
} else {
  try {
    await run();
  } catch (error) {
    report.failure = safeName(error);
    refreshNetworkReport();
    try { await writeReport(); } catch { /* preserve the original test failure */ }
    emitWorkflowAnnotation();
    originalConsole.error(`MultiMovies live qualification failed: ${safeName(error)}`);
    process.exitCode = 1;
  } finally {
    await cleanup();
    restoreProviderGlobals();
  }
}
