/**
 * Bounded MovieBox pre-integration qualification probe (GitHub Actions only).
 *
 * This deliberately does NOT edit APPROVED_SOURCES. A short-lived `source-2`
 * adapter is appended to one in-memory SourceRegistry instance only, so the
 * existing resolver, sealed relay, embed player, and Chromium can be exercised
 * without registering MovieBox in production. The upstream API and media probes
 * are capped, use anonymous guest access, and never save/log raw media URLs or
 * tokens. Media-body reads stop after 1 KiB.
 *
 * Protocol research references: mesamirh/MovieBox-Tui at b93f4fc25f1beff202f46aa26c5f7900a4cac756
 * (MIT OR Apache-2.0) documents signed mobile BFF requests, resource detectors, and
 * exact-episode resource recovery; Zenda-Cross/vega-providers at d7426e3084372dac992fdffd9141e7e1d598d1e9
 * documents officialmoviebox.com play headers; iamsherman1234/WebStreamrMBG at
 * 89dae089ed2ad2bee6ca69eef1a22070b42ac74e documents the H5 /subject/download response
 * shape and signed /bt/ URLs. Zenda-Cross/vega-providers at
 * d7426e3084372dac992fdffd9141e7e1d598d1e9 documents the VidStuck Orion handshake,
 * encrypted link envelope, and vidstuck.cc stream headers. This probe adapts those
 * findings for diagnosis; it intentionally does not spoof X-Forwarded-For or use credentials.
 */
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import dns from 'node:dns/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { fetchTmdbMetadata } from '../../dist/backend/tmdb.js';
import { isPublicMediaAddress, restrictedFetchWithRedirects } from '../../dist/backend/restricted-fetch.js';
import { isPublicMediaUrl, sealStreamTicket } from '../../dist/backend/security.js';
import { approvedSourceIds } from '../../dist/backend/sources/index.js';
import {
  buildVidstuckEmbedUrl,
  buildVidstuckOrionUrl,
  buildVidstuckRequestHeaders,
  buildVidstuckStreamHeaders,
  buildVidstuckTokenBody,
  decryptVidstuckLink,
  getVidstuckRateLimitEvidence,
  VIDSTUCK_ORIGIN,
} from './vidstuck-orion-protocol.mjs';

const API_BASE = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const API_SITE = 'https://moviebox.ph';
const WEB_PLAYER_ORIGIN = 'https://officialmoviebox.com';
const MOBILE_API_HOSTS = [
  'https://api6.aoneroom.com',
  'https://api5.aoneroom.com',
  'https://api4.aoneroom.com',
  'https://api4sg.aoneroom.com',
  'https://api3.aoneroom.com',
  'https://api6sg.aoneroom.com',
  'https://api.inmoviebox.com',
];
const MOBILE_USER_AGENT = 'com.community.oneroom/50020121 (Linux; U; Android 13; en_US; 23078RKD5C; Build/TQ2A.230405.003; Cronet/135.0.7012.3)';
const MOBILE_SIGNING_KEY = Buffer.from('efa891974eecd3148df63aa611602defd101259ba521022c57ae0566bd8e', 'hex');
const MOBILE_CERT_SHA256 = '03d4b741632d136bc23e2de4c6adcdb7712f1980b619c183221801730bbd0410';
const DOWNLOAD_REFERER = 'https://videodownloader.site/';
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const API_TIMEOUT_MS = 8_000;
const MEDIA_TIMEOUT_MS = 10_000;
const PLAYBACK_TIMEOUT_MS = 18_000;
const BROWSER_TIMEOUT_MS = 45_000;
const MAX_API_JSON_BYTES = 1_500_000;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_MEDIA_SAMPLE_BYTES = 1_024;
const MAX_ROWS_PER_ROUTE = 2;
const MAX_DOWNLOAD_ROWS = 4;
const MAX_MEDIA_PROBE_CONCURRENCY = 4;
const MAX_RESOURCE_POSITION_RECOVERIES = 2;
const MAX_ORION_CANDIDATES = 2;
const TEST_SOURCE_ID = 'source-2';

const samples = [
  { type: 'movie', tmdbId: '27205', season: 0, episode: 0 }, // Inception
  { type: 'tv', tmdbId: '1399', season: 1, episode: 1 }, // Game of Thrones S1E1
];
const expectedProductionSourceIds = ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7', 'source-8'];
const report = {
  kind: 'moviebox-pre-integration-qualification',
  generatedAt: new Date().toISOString(),
  productionManifestIds: [],
  productionManifestUnchanged: false,
  testOnlyAdapterId: TEST_SOURCE_ID,
  testOnlyAdapterInjected: false,
  runtimeSourceIds: [],
  guestTokenStatus: 0,
  guestTokenIssued: false,
  mobileVisitorStatus: 0,
  mobileVisitorTokenIssued: false,
  mobileVisitorApiCode: null,
  mobileVisitorApiMessage: '',
  mobileApiHostIndex: null,
  playerDomainStatus: 0,
  playerDomainApiCode: null,
  playerDomainApiMessage: '',
  playerDomainUsable: false,
  vidstuckOrionRequestCount: 0,
  vidstuckOrionRateLimitCount: 0,
  cases: [],
  gates: {
    movieDiscovery: false,
    tvEpisodeDiscovery: false,
    signedCdnUrls: false,
    directMediaBytes: false,
    elfuraRegistry: false,
    elfuraRelay: false,
    browserPlayback: false,
    runtimeWithinTolerance: false,
    passed: false,
  },
};

function safeErrorName(error) {
  const name = error instanceof Error ? error.name : 'Error';
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : 'Error';
}

async function attemptRequest(work) {
  try { return { ...(await work()), error: '' }; }
  catch (error) { return { status: 0, json: null, error: safeErrorName(error) }; }
}

async function mapConcurrent(items, concurrency, work) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Math.min(items.length, Math.max(1, Math.floor(concurrency)));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await work(items[index], index);
    }
  }));
  return results;
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function apiUrl(endpoint, params = {}) {
  const url = new URL(`${API_BASE.replace(/\/+$/, '')}/${String(endpoint).replace(/^\/+/, '')}`);
  url.searchParams.set('host', 'moviebox.ph');
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url;
}

async function readBoundedBytes(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const part = value.subarray(0, maxBytes - size);
      chunks.push(Buffer.from(part));
      size += part.byteLength;
      if (size >= maxBytes) break;
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function readBoundedText(response, maxBytes) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size).toString('utf8');
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function boundedJson(response) {
  const text = await readBoundedText(response, MAX_API_JSON_BYTES);
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function apiRequest(endpoint, { method = 'GET', params = {}, headers = {}, body, signal } = {}) {
  const response = await fetch(apiUrl(endpoint, params), {
    method,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      Origin: API_SITE,
      Referer: `${API_SITE}/`,
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
    signal: signal ?? AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const json = await boundedJson(response);
  if (!response.ok && !json) await response.body?.cancel().catch(() => {});
  return { status: response.status, json };
}

async function obtainGuestToken() {
  const response = await fetch(apiUrl('/home'), {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      Origin: API_SITE,
      Referer: `${API_SITE}/`,
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const status = response.status;
  const rawHeader = response.headers.get('x-user') || '';
  let token = '';
  if (response.ok && rawHeader.length <= 16_384) {
    try {
      const parsed = JSON.parse(rawHeader);
      const value = typeof parsed?.token === 'string'
        ? parsed.token
        : typeof parsed?.data?.token === 'string' ? parsed.data.token : '';
      if (/^[A-Za-z0-9._~-]{16,8192}$/.test(value)) token = value;
    } catch {
      // Never print or persist an unrecognized x-user header.
    }
  }
  await response.body?.cancel().catch(() => {});
  return { status, token };
}

function apiHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Origin: API_SITE,
    Referer: `${API_SITE}/`,
    'X-Client-Info': '{"timezone":"UTC"}',
    'X-Request-Lang': 'en',
    'Content-Type': 'application/json',
  };
}

function md5Hex(value) {
  return createHash('md5').update(value).digest('hex');
}

function randomUuid() {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function mobileBuildTag(timestampMs) {
  const stamp = `${Math.floor(timestampMs / 1000)}${String(timestampMs % 1000).padStart(3, '0')}000${randomInt(0, 1000)}`;
  return `${stamp}.${md5Hex(`${MOBILE_CERT_SHA256}oneroom${stamp}`)}`;
}

function mobileSortedQuery(url) {
  const grouped = new Map();
  for (const [key, value] of url.searchParams) {
    const values = grouped.get(key) || [];
    values.push(value);
    grouped.set(key, values);
  }
  return [...grouped.keys()].sort().flatMap((key) => grouped.get(key).map((value) => `${key}=${value}`)).join('&');
}

function mobileSignature(method, url, body, timestampMs) {
  const query = mobileSortedQuery(url);
  const canonicalUrl = query ? `${url.pathname}?${query}` : url.pathname;
  const bodyBytes = body === null ? null : Buffer.from(body);
  const bodyLength = bodyBytes ? String(bodyBytes.length) : '';
  const bodyHash = bodyBytes ? md5Hex(bodyBytes.subarray(0, 102_400)) : '';
  const canonical = [method.toUpperCase(), 'application/json', 'application/json', bodyLength,
    String(timestampMs), bodyHash, canonicalUrl].join('\n');
  const signature = createHmac('md5', MOBILE_SIGNING_KEY).update(canonical).digest('base64');
  return `${timestampMs}|2|${signature}`;
}

function mobileClientInfo(timestampMs, build) {
  return JSON.stringify({
    package_name: 'com.community.oneroom',
    version_name: '4.0.01.0813.03',
    version_code: 50020121,
    os: 'android',
    os_version: '13',
    install_ch: 'ps',
    device_id: randomBytes(16).toString('hex'),
    install_store: 'ps',
    gaid: randomUuid(),
    brand: 'Redmi',
    model: '23078RKD5C',
    system_language: 'en',
    net: 'NETWORK_WIFI',
    region: 'IN',
    timezone: 'Asia/Kolkata',
    sp_code: '40401',
    'X-Play-Mode': '2',
    'X-Client-Build': build,
  });
}

function mobileSignedHeaders(method, url, body, token) {
  const timestampMs = Date.now();
  const timestamp = String(timestampMs);
  const reversedTimestamp = [...timestamp].reverse().join('');
  const clientToken = `${timestamp},${md5Hex(reversedTimestamp)}`;
  const build = mobileBuildTag(timestampMs);
  const headers = {
    'User-Agent': MOBILE_USER_AGENT,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Client-Token': clientToken,
    'X-TR-Signature': mobileSignature(method, url, body, timestampMs),
    'X-Client-Build': build,
    'X-Client-Info': mobileClientInfo(timestampMs, build),
    'X-Client-Status': '0',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

let mobileHostCursor = 0;
async function mobileRequest(endpoint, { method = 'GET', body, token = '', signal } = {}) {
  const serializedBody = body === undefined ? null : JSON.stringify(body);
  const retryableStatuses = new Set([403, 406, 407, 429, 500, 502, 503, 504]);
  let last = { status: 0, json: null, hostIndex: null, attempts: 0, error: '' };
  const attempts = Math.min(4, MOBILE_API_HOSTS.length);
  for (let offset = 0; offset < attempts; offset++) {
    const hostIndex = (mobileHostCursor + offset) % MOBILE_API_HOSTS.length;
    const url = new URL(`/wefeed-mobile-bff/${String(endpoint).replace(/^\/+/, '')}`, MOBILE_API_HOSTS[hostIndex]);
    try {
      const response = await fetch(url, {
        method,
        headers: mobileSignedHeaders(method, url, serializedBody, token),
        ...(serializedBody === null ? {} : { body: serializedBody }),
        redirect: 'manual',
        signal: signal ?? AbortSignal.timeout(API_TIMEOUT_MS),
      });
      const json = await boundedJson(response);
      if (!response.ok && !json) await response.body?.cancel().catch(() => {});
      let xUserToken = '';
      const rawXUser = response.headers.get('x-user') || '';
      if (rawXUser.length <= 16_384) {
        try {
          const parsed = JSON.parse(rawXUser);
          xUserToken = typeof parsed?.token === 'string' ? parsed.token : '';
        } catch { /* never log upstream auth headers */ }
      }
      last = { status: response.status, json, xUserToken, hostIndex, attempts: offset + 1, error: '' };
      if (retryableStatuses.has(response.status)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      mobileHostCursor = hostIndex;
      return last;
    } catch (error) {
      last = { status: 0, json: null, xUserToken: '', hostIndex, attempts: offset + 1, error: safeErrorName(error) };
    }
  }
  mobileHostCursor = (mobileHostCursor + 1) % MOBILE_API_HOSTS.length;
  return last;
}

async function obtainMobileGuestToken() {
  const response = await mobileRequest('/user-api/visitor-login', { method: 'POST', body: {} });
  const data = unwrapData(response.json);
  const candidate = typeof data.token === 'string' ? data.token
    : typeof response.json?.token === 'string' ? response.json.token
      : response.xUserToken || '';
  const token = /^[A-Za-z0-9._~-]{16,8192}$/.test(candidate) ? candidate : '';
  return { ...response, token };
}

function unwrapData(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const data = payload.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) return data.data;
    return data;
  }
  return payload;
}

function searchItems(payload) {
  const data = unwrapData(payload);
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.list)) return data.list;
  if (Array.isArray(data.subjects)) return data.subjects;
  if (Array.isArray(data.results)) {
    const grouped = data.results.flatMap((group) => Array.isArray(group?.subjects) ? group.subjects : []);
    return grouped.length ? grouped : data.results.filter((item) => item && typeof item === 'object');
  }
  return [];
}

function normalizeTitle(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function baseSeriesTitle(value) {
  return String(value ?? '')
    .replace(/\s+(?:S\d{1,3}|Season\s+\d{1,3}|Series\s+\d{1,3})$/i, '')
    .replace(/\s*[-–:]\s*(?:Season|Series)\s+\d{1,3}$/i, '')
    .trim();
}

function rowYear(item) {
  const raw = item?.releaseDate ?? item?.release_date ?? item?.year ?? item?.releaseInfo;
  const match = String(raw ?? '').match(/(?:19|20|21)\d{2}/);
  return match?.[0] ?? '';
}

function identityMatchPassed(match) {
  return new Set([
    'exact-title-type-and-year',
    'exact-title-and-type-year-unavailable',
    'exact-title-and-type-unique-year-missing',
  ]).has(match);
}

function chooseExactItem(items, meta, sample) {
  const expectedTitle = normalizeTitle(meta.rawTitle || meta.title);
  const expectedYear = String(meta.year || meta.releaseDate || '').slice(0, 4).match(/(?:19|20|21)\d{2}/)?.[0] ?? '';
  const expectedType = sample.type === 'movie' ? 1 : 2;
  const exact = items.filter((item) => {
    const itemType = Number(item?.subjectType ?? item?.stype);
    const rawTitle = item?.title ?? item?.name;
    const itemTitle = sample.type === 'tv' ? baseSeriesTitle(rawTitle) : rawTitle;
    return itemType === expectedType && normalizeTitle(itemTitle) === expectedTitle;
  });
  if (!exact.length) return { item: null, match: 'no-exact-title-and-type' };

  const matchingYear = expectedYear ? exact.filter((item) => rowYear(item) === expectedYear) : [];
  if (expectedYear && matchingYear.length === 1) return { item: matchingYear[0], match: 'exact-title-type-and-year' };
  if (expectedYear && matchingYear.length > 1) return { item: null, match: 'ambiguous-exact-title-year' };
  if (!expectedYear && exact.length === 1) return { item: exact[0], match: 'exact-title-and-type-year-unavailable' };
  if (expectedYear && exact.length === 1 && !rowYear(exact[0])) {
    return { item: exact[0], match: 'exact-title-and-type-unique-year-missing' };
  }
  return { item: null, match: exact.length > 1 ? 'ambiguous-exact-title' : 'exact-title-year-mismatch' };
}

function searchResultPreview(items) {
  return items.slice(0, 8).map((item) => {
    const rawType = item?.subjectType ?? item?.stype ?? null;
    return {
      title: String(item?.title ?? item?.name ?? '').slice(0, 100),
      type: rawType === null ? '' : String(rawType).slice(0, 20),
      year: rowYear(item),
    };
  });
}

function apiMessageKind(payload) {
  const data = unwrapData(payload);
  const message = String(payload?.message ?? data.message ?? '').toLowerCase();
  if (!message) return '';
  if (/^(?:ok|success)$/.test(message)) return 'ok';
  if (/no content|not found/.test(message)) return 'no-content-or-not-found';
  if (/limit|restrict|blocked/.test(message)) return 'limited-or-restricted';
  if (/resource|stream/.test(message)) return 'resource-or-stream-message';
  return 'other-message';
}

function normalizePlayerDomain(payload) {
  const data = unwrapData(payload);
  const raw = typeof data === 'string'
    ? data
    : typeof data.domain === 'string' ? data.domain
      : typeof data.url === 'string' ? data.url : '';
  try {
    const candidate = raw.startsWith('//') ? `https:${raw}`
      : /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return '';
    return url.origin;
  } catch {
    return '';
  }
}

function playerPageReferer(origin, item, sample) {
  const page = new URL(`/spa/videoPlayPage/movies/${encodeURIComponent(String(item.detailPath))}`, origin);
  page.searchParams.set('id', String(item.subjectId));
  page.searchParams.set('type', '/movie/detail');
  page.searchParams.set('detailSe', String(sample.season));
  page.searchParams.set('detailEp', String(sample.episode));
  page.searchParams.set('lang', 'en');
  return page.href;
}

function officialWebPlayReferer(item, sample) {
  const page = new URL(`/movies/${String(item.detailPath).replace(/^\/+/, '')}`, WEB_PLAYER_ORIGIN);
  page.searchParams.set('id', String(item.subjectId));
  page.searchParams.set('type', '/movie/detail');
  page.searchParams.set('detailSe', sample.type === 'tv' ? String(sample.season) : '');
  page.searchParams.set('detailEp', sample.type === 'tv' ? String(sample.episode) : '');
  page.searchParams.set('lang', 'en');
  return page.href;
}

async function officialWebPlayRequest(item, sample) {
  const url = new URL('/wefeed-h5api-bff/subject/play', WEB_PLAYER_ORIGIN);
  url.searchParams.set('subjectId', String(item.subjectId));
  url.searchParams.set('detailPath', String(item.detailPath));
  if (sample.type === 'tv') {
    url.searchParams.set('se', String(sample.season));
    url.searchParams.set('ep', String(sample.episode));
  }
  const referer = officialWebPlayReferer(item, sample);
  const response = await fetch(url, {
    headers: {
      Cookie: 'token=',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      'x-client-info': '{"timezone":"Asia/Colombo"}',
      'x-source': '',
      Referer: referer,
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const json = await boundedJson(response);
  if (!response.ok && !json) await response.body?.cancel().catch(() => {});
  return { status: response.status, json, referer };
}

function mediaUrlEvidence(url) {
  const pathClass = /^\/bt\/[^/]+\.mp4$/i.test(url.pathname) ? 'bt'
    : /^\/resource\/[^/]+\.mp4$/i.test(url.pathname) ? 'resource'
      : /\.m3u8(?:$)/i.test(url.pathname) ? 'hls'
        : /\.mpd(?:$)/i.test(url.pathname) ? 'dash' : 'other';
  const signatures = url.searchParams.getAll('sign');
  const timestamps = url.searchParams.getAll('t');
  const signPresent = signatures.length === 1 && signatures[0].length > 0 && signatures[0].length <= 512 && !/\s/.test(signatures[0]);
  const timestampPresent = timestamps.length === 1 && /^\d{9,13}$/.test(timestamps[0]);
  const signedQueryValid = signPresent && timestampPresent;
  const hakunaymatataCdnHost = url.hostname.toLowerCase().endsWith('.hakunaymatata.com');
  return {
    pathClass,
    signPresent,
    timestampPresent,
    signedQueryValid,
    signedBtUrl: pathClass === 'bt' && signedQueryValid && hakunaymatataCdnHost,
  };
}

function mediaRows(payload, route) {
  const data = unwrapData(payload);
  const values = route === 'play'
    ? [
        ...(Array.isArray(data.streams) ? data.streams : []),
        ...(Array.isArray(data.hls) ? data.hls : []),
        ...(Array.isArray(data.dash) ? data.dash : []),
      ]
    : [...(Array.isArray(data.downloads) ? data.downloads : [])];
  const seen = new Set();
  return values.flatMap((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.vipLocked === true) return [];
    const rawUrl = typeof row.url === 'string' ? row.url : '';
    let url;
    try { url = new URL(rawUrl); } catch { return []; }
    if (!isPublicMediaUrl(url.href) || seen.has(url.href) || isDeprecationUrl(url.href)) return [];
    seen.add(url.href);
    const format = [row.format, row.type, row.fileType, row.extension, row.fileName, row.name]
      .filter((value) => value !== undefined && value !== null)
      .map((value) => String(value))
      .join(' ')
      .trim()
      .toLowerCase();
    const type = /\.m3u8(?:[?#]|$)/i.test(url.href) || /\b(?:hls|m3u8)\b/i.test(format) ? 'hls'
      : /\.mpd(?:[?#]|$)/i.test(url.href) || /\b(?:dash|mpd)\b/i.test(format) ? 'dash'
        : /\.mp4(?:[?#]|$)/i.test(url.href) || /\b(?:mp4|video)\b/i.test(format) ? 'mp4' : 'unknown';
    const resolutionRaw = row.resolutions ?? row.resolution ?? row.quality;
    const resolutionMatch = String(resolutionRaw ?? '').match(/(?:^|\D)(2160|1440|1080|720|576|480|360|240)p?(?:\D|$)/i);
    const resolution = Number(resolutionMatch?.[1] ?? resolutionRaw);
    const duration = Number(row.duration);
    return [{
      url: url.href,
      type,
      resolution: Number.isSafeInteger(resolution) && resolution > 0 ? resolution : null,
      durationSec: Number.isFinite(duration) && duration > 0 ? duration : null,
      ...mediaUrlEvidence(url),
    }];
  });
}

function mobileCandidateRows(payload, route, sample) {
  const data = unwrapData(payload);
  let rows = [];
  if (route === 'mobile-detector') {
    for (const detector of Array.isArray(data.resourceDetectors) ? data.resourceDetectors : []) {
      const resolutions = Array.isArray(detector?.resolutionList) ? detector.resolutionList : [];
      if (resolutions.length) {
        rows.push(...resolutions);
      } else if (typeof detector?.downloadUrl === 'string') {
        rows.push({
          ...detector,
          resourceLink: detector.downloadUrl,
          se: 0,
          ep: 0,
        });
      }
    }
  } else if (route === 'mobile-play-info') {
    rows = [
      ...(Array.isArray(data.streams) ? data.streams : []),
      ...(Array.isArray(data.hls) ? data.hls : []),
      ...(Array.isArray(data.dash) ? data.dash : []),
    ];
  } else if (route === 'mobile-resource') {
    rows = Array.isArray(data.list) ? data.list : Array.isArray(payload) ? payload : [];
  }

  const seen = new Set();
  return rows.flatMap((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.vipLocked === true) return [];
    const hasSeason = row.se !== undefined || row.season !== undefined;
    const hasEpisode = row.ep !== undefined || row.episode !== undefined;
    const season = Number(row.se ?? row.season ?? 0);
    const episode = Number(row.ep ?? row.episode ?? 0);
    const routeRequiresEpisodeIdentity = route === 'mobile-detector' || route === 'mobile-resource';
    if (sample.type === 'tv') {
      if ((hasSeason && season !== sample.season) || (hasEpisode && episode !== sample.episode)) return [];
      if (routeRequiresEpisodeIdentity && (!hasSeason || !hasEpisode || season !== sample.season || episode !== sample.episode)) return [];
    } else if (routeRequiresEpisodeIdentity && (season !== 0 || episode !== 0)) return [];
    const rawUrl = typeof row.url === 'string' ? row.url
      : typeof row.resourceLink === 'string' ? row.resourceLink
        : typeof row.downloadUrl === 'string' ? row.downloadUrl : '';
    let url;
    try { url = new URL(rawUrl); } catch { return []; }
    if (!isPublicMediaUrl(url.href) || seen.has(url.href) || isDeprecationUrl(url.href)) return [];
    seen.add(url.href);
    const format = [row.format, row.type, row.fileType, row.extension, row.fileName, row.name]
      .filter((value) => value !== undefined && value !== null)
      .map((value) => String(value)).join(' ').toLowerCase();
    const type = /\.m3u8(?:[?#]|$)/i.test(url.href) || /\b(?:hls|m3u8)\b/i.test(format) ? 'hls'
      : /\.mpd(?:[?#]|$)/i.test(url.href) || /\b(?:dash|mpd)\b/i.test(format) ? 'dash'
        : /\.mp4(?:[?#]|$)/i.test(url.href) || /\b(?:mp4|video)\b/i.test(format) ? 'mp4' : 'unknown';
    const resolutionRaw = row.resolutions ?? row.resolution ?? row.quality;
    const resolutionMatch = String(resolutionRaw ?? '').match(/(?:^|\D)(2160|1440|1080|720|576|480|360|240)p?(?:\D|$)/i);
    const resolution = Number(resolutionMatch?.[1] ?? resolutionRaw);
    const requestHeaders = { 'User-Agent': MOBILE_USER_AGENT };
    const signCookie = typeof row.signCookie === 'string' && row.signCookie.length <= 4096 ? row.signCookie : '';
    if (signCookie && type !== 'mp4') {
      requestHeaders.Cookie = signCookie;
      requestHeaders.Referer = 'https://sportslive.wine/';
    }
    const duration = Number(row.duration);
    return [{
      url: url.href,
      type,
      resolution: Number.isSafeInteger(resolution) && resolution > 0 ? resolution : null,
      durationSec: Number.isFinite(duration) && duration > 0 ? duration : null,
      ...mediaUrlEvidence(url),
      route,
      requestHeaders,
      signCookie,
    }];
  });
}

function isDeprecationUrl(rawUrl) {
  return /(?:\/notice\.mp4|1c7de0bd3393702d9191801f15f88f8d|9a0461bc39da389663bf3dbb17091d3f|b164fbfb4347792950bdfbfb563d39d9)/i.test(rawUrl);
}

function contentKind(contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mpegurl') || ct.includes('x-mpegurl')) return 'hls';
  if (ct.includes('dash+xml')) return 'dash';
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct.includes('octet-stream')) return 'octet-stream';
  if (ct.startsWith('text/') || /html|json|xml/.test(ct)) return 'text-or-document';
  return 'other';
}

function recognizableMedia(bytes) {
  if (!bytes.length) return false;
  const prefix = bytes.subarray(0, Math.min(128, bytes.length));
  const text = prefix.toString('utf8');
  if (/^\s*(?:<!doctype\s+html|<html\b|\{)/i.test(text)) return false;
  if (prefix[0] === 0x47) return true; // MPEG-TS sync byte
  const box = prefix.subarray(4, 8).toString('ascii');
  return ['ftyp', 'styp', 'moov', 'mdat', 'moof', 'sidx', 'free'].includes(box) ||
    prefix.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
}

function looksLikeHtml(bytes, contentType) {
  if (/^(?:text\/|application\/(?:xhtml|json|xml|dash\+xml|vnd\.apple\.mpegurl|x-mpegurl))/i.test(String(contentType || '').trim())) return true;
  return /^\s*(?:<!doctype\s+html|<html\b|\{)/i.test(bytes.subarray(0, 128).toString('utf8'));
}

function safeHostFamily(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host === 'hakunaymatata.com' || host.endsWith('.hakunaymatata.com')) return 'hakunaymatata-family';
    if (host === 'aoneroom.com' || host.endsWith('.aoneroom.com')) return 'aoneroom-family';
    return 'other-public-host';
  } catch {
    return 'unknown-host';
  }
}

async function hasPublicIpv4(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!isPublicMediaUrl(url.href)) return false;
    const addresses = await dns.lookup(url.hostname, { family: 4, all: true, verbatim: true });
    return addresses.length > 0 && addresses.every(({ address }) => isPublicMediaAddress(address));
  } catch {
    return false;
  }
}

async function restrictedGet(rawUrl, headers, range) {
  const requestHeaders = { ...headers };
  if (range) requestHeaders.Range = range;
  return restrictedFetchWithRedirects(rawUrl, {
    method: 'GET',
    headers: requestHeaders,
    signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
  }, '*public*');
}

function resolveHlsReference(rawReference, baseUrl) {
  if (!rawReference) return '';
  try { return new URL(rawReference, baseUrl).href; } catch { return ''; }
}

function hlsIsMaster(text) {
  return /#EXT-X-STREAM-INF\b/i.test(text);
}

function firstHlsVariant(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let afterVariant = false;
  for (const line of lines) {
    if (/^#EXT-X-STREAM-INF:/i.test(line)) { afterVariant = true; continue; }
    if (line.startsWith('#')) continue;
    if (afterVariant) return resolveHlsReference(line, baseUrl);
  }
  return '';
}

function firstHlsMediaUri(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let afterSegment = false;
  let mapUri = '';
  for (const line of lines) {
    if (/^#EXT-X-MAP:/i.test(line)) mapUri ||= line.match(/\bURI="([^"]+)"/i)?.[1] ?? '';
    if (/^#EXTINF:/i.test(line)) { afterSegment = true; continue; }
    if (line.startsWith('#')) continue;
    if (afterSegment) return resolveHlsReference(line, baseUrl);
  }
  return mapUri ? resolveHlsReference(mapUri, baseUrl) : '';
}

async function sampleHlsCandidate(candidate, headers) {
  const result = {
    manifestStatus: 0,
    manifestValid: false,
    childPlaylistStatus: 0,
    mediaStatus: 0,
    mediaBytes: 0,
    mediaBytesAccessible: false,
    mediaKind: 'unknown',
    hostFamily: safeHostFamily(candidate.url),
    finalUrl: candidate.url,
    result: 'manifest-not-tested',
  };
  try {
    const manifestResponse = await restrictedGet(candidate.url, {
      ...headers,
      Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*',
    });
    result.manifestStatus = manifestResponse.status;
    const finalManifestUrl = manifestResponse.url || candidate.url;
    result.finalUrl = finalManifestUrl;
    result.hostFamily = safeHostFamily(finalManifestUrl);
    if (!manifestResponse.ok && manifestResponse.status !== 206) {
      await manifestResponse.body?.cancel().catch(() => {});
      result.result = 'manifest-http-error';
      return result;
    }
    const manifest = await readBoundedText(manifestResponse, MAX_MANIFEST_BYTES);
    if (!manifest?.trimStart().startsWith('#EXTM3U')) {
      result.result = manifest ? 'not-an-hls-manifest' : 'manifest-empty-or-over-limit';
      return result;
    }
    result.manifestValid = true;

    let mediaPlaylist = manifest;
    let playlistBaseUrl = finalManifestUrl;
    if (hlsIsMaster(manifest)) {
      const variantUrl = firstHlsVariant(manifest, finalManifestUrl);
      if (!variantUrl || !isPublicMediaUrl(variantUrl)) {
        result.result = 'master-valid-no-public-variant';
        return result;
      }
      const variantResponse = await restrictedGet(variantUrl, {
        ...headers,
        Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*',
      });
      result.childPlaylistStatus = variantResponse.status;
      if (!variantResponse.ok && variantResponse.status !== 206) {
        await variantResponse.body?.cancel().catch(() => {});
        result.result = 'variant-playlist-http-error';
        return result;
      }
      mediaPlaylist = await readBoundedText(variantResponse, MAX_MANIFEST_BYTES) || '';
      playlistBaseUrl = variantResponse.url || variantUrl;
      if (!mediaPlaylist.trimStart().startsWith('#EXTM3U')) {
        result.result = 'variant-not-an-hls-playlist';
        return result;
      }
    }

    const mediaUrl = firstHlsMediaUri(mediaPlaylist, playlistBaseUrl);
    if (!mediaUrl || !isPublicMediaUrl(mediaUrl)) {
      result.result = 'valid-playlist-no-public-media-uri';
      return result;
    }
    const mediaResponse = await restrictedGet(mediaUrl, {
      ...headers,
      Accept: '*/*',
    }, `bytes=0-${MAX_MEDIA_SAMPLE_BYTES - 1}`);
    result.mediaStatus = mediaResponse.status;
    result.mediaKind = contentKind(mediaResponse.headers.get('content-type'));
    if (!mediaResponse.ok && mediaResponse.status !== 206) {
      await mediaResponse.body?.cancel().catch(() => {});
      result.result = 'media-http-error';
      return result;
    }
    const bytes = await readBoundedBytes(mediaResponse, MAX_MEDIA_SAMPLE_BYTES);
    result.mediaBytes = bytes.length;
    result.mediaBytesAccessible = bytes.length > 0 && !looksLikeHtml(bytes, mediaResponse.headers.get('content-type'));
    result.result = result.mediaBytesAccessible
      ? recognizableMedia(bytes) ? 'manifest-and-media-bytes' : 'manifest-and-opaque-media-bytes'
      : bytes.length ? 'media-not-recognized-as-binary' : 'media-empty-body';
    return result;
  } catch (error) {
    result.result = `network-${safeErrorName(error)}`;
    return result;
  }
}

function xmlUnescape(value) {
  return String(value).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function xmlAttribute(tag, name) {
  const match = String(tag).match(new RegExp(`\\b${name}=["']([^"']*)["']`, 'i'));
  return match ? xmlUnescape(match[1]) : '';
}

function firstDashMediaUrl(manifest, manifestUrl) {
  const segmentUrl = manifest.match(/<SegmentURL\b[^>]*>/i)?.[0] || '';
  const segmentReference = xmlAttribute(segmentUrl, 'media');
  if (segmentReference) return resolveHlsReference(segmentReference, manifestUrl);

  const template = manifest.match(/<SegmentTemplate\b[^>]*>/i)?.[0] || '';
  const templateReference = xmlAttribute(template, 'media');
  if (templateReference) {
    const representation = manifest.match(/<Representation\b[^>]*>/i)?.[0] || '';
    const representationId = xmlAttribute(representation, 'id');
    const startNumber = Number(xmlAttribute(template, 'startNumber')) || 1;
    const firstTimelineTime = Number(manifest.match(/<S\b[^>]*\bt=["'](\d+)["']/i)?.[1] || 0);
    const resolved = templateReference
      .replace(/\$RepresentationID\$/g, representationId)
      .replace(/\$Number(?:%0\d+d)?\$/g, String(startNumber))
      .replace(/\$Time\$/g, String(firstTimelineTime))
      .replace(/\$\$/g, '$');
    if (!/\$[A-Za-z]/.test(resolved)) return resolveHlsReference(resolved, manifestUrl);
  }

  const baseReference = xmlUnescape(manifest.match(/<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i)?.[1]?.trim() || '');
  if (baseReference) return resolveHlsReference(baseReference, manifestUrl);
  const initialization = manifest.match(/<Initialization\b[^>]*>/i)?.[0] || '';
  const initializationReference = xmlAttribute(initialization, 'sourceURL');
  return initializationReference ? resolveHlsReference(initializationReference, manifestUrl) : '';
}

async function sampleDashCandidate(candidate, headers) {
  const result = {
    manifestStatus: 0,
    manifestValid: false,
    mediaStatus: 0,
    mediaBytes: 0,
    mediaBytesAccessible: false,
    mediaKind: 'unknown',
    hostFamily: safeHostFamily(candidate.url),
    finalUrl: candidate.url,
    result: 'manifest-not-tested',
  };
  try {
    const response = await restrictedGet(candidate.url, {
      ...headers,
      Accept: 'application/dash+xml, application/xml, text/xml, */*',
    });
    result.manifestStatus = response.status;
    result.finalUrl = response.url || candidate.url;
    result.hostFamily = safeHostFamily(result.finalUrl);
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      result.result = 'manifest-http-error';
      return result;
    }
    const manifest = await readBoundedText(response, MAX_MANIFEST_BYTES);
    result.manifestValid = !!manifest && /<MPD\b/i.test(manifest);
    if (!result.manifestValid) {
      result.result = 'invalid-dash-manifest';
      return result;
    }
    const mediaUrl = firstDashMediaUrl(manifest, result.finalUrl);
    if (!mediaUrl || !isPublicMediaUrl(mediaUrl)) {
      result.result = 'valid-dash-manifest-no-public-media-reference';
      return result;
    }
    const mediaResponse = await restrictedGet(mediaUrl, { ...headers, Accept: '*/*' }, `bytes=0-${MAX_MEDIA_SAMPLE_BYTES - 1}`);
    result.mediaStatus = mediaResponse.status;
    result.mediaKind = contentKind(mediaResponse.headers.get('content-type'));
    if (!mediaResponse.ok && mediaResponse.status !== 206) {
      await mediaResponse.body?.cancel().catch(() => {});
      result.result = 'dash-media-http-error';
      return result;
    }
    const bytes = await readBoundedBytes(mediaResponse, MAX_MEDIA_SAMPLE_BYTES);
    result.mediaBytes = bytes.length;
    result.mediaBytesAccessible = bytes.length > 0 && !looksLikeHtml(bytes, mediaResponse.headers.get('content-type'));
    result.result = result.mediaBytesAccessible ? 'dash-manifest-and-media-bytes' : 'dash-media-not-binary';
    return result;
  } catch (error) {
    result.result = `network-${safeErrorName(error)}`;
    return result;
  }
}

async function sampleMp4Candidate(candidate, headers) {
  const result = {
    rangeStatus: 0,
    noRangeStatus: 0,
    bytes: 0,
    recognizable: false,
    mediaBytesAccessible: false,
    mediaKind: 'unknown',
    hostFamily: safeHostFamily(candidate.url),
    finalUrl: candidate.url,
    result: 'range-not-tested',
  };
  const inspectResponse = async (response, isRange) => {
    const status = response.status;
    const finalUrl = response.url || candidate.url;
    if (isRange) result.rangeStatus = status;
    else result.noRangeStatus = status;
    result.finalUrl = finalUrl;
    result.hostFamily = safeHostFamily(finalUrl);
    result.mediaKind = contentKind(response.headers.get('content-type'));
    if (!response.ok && status !== 206) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const bytes = await readBoundedBytes(response, MAX_MEDIA_SAMPLE_BYTES);
    result.bytes = bytes.length;
    result.recognizable = recognizableMedia(bytes);
    result.mediaBytesAccessible = bytes.length > 0 && !looksLikeHtml(bytes, response.headers.get('content-type'));
    return result.mediaBytesAccessible;
  };
  try {
    const ranged = await restrictedGet(candidate.url, { ...headers, Accept: '*/*' }, `bytes=0-${MAX_MEDIA_SAMPLE_BYTES - 1}`);
    const rangeAccepted = await inspectResponse(ranged, true);
    if (rangeAccepted) {
      result.result = result.recognizable ? 'recognizable-media-bytes' : 'opaque-media-bytes';
      return result;
    }
    // Some file hosts reject Range while still allowing a normal playback GET.
    // Make one bounded, no-Range check only for that exact response; body reads
    // still stop at 1 KiB and the response is immediately cancelled.
    if (result.rangeStatus === 426) {
      const ordinary = await restrictedGet(result.finalUrl, { ...headers, Accept: '*/*' }, '');
      const noRangeAccepted = await inspectResponse(ordinary, false);
      result.result = noRangeAccepted
        ? result.recognizable ? 'recognizable-media-bytes-no-range' : 'opaque-media-bytes-no-range'
        : 'range-and-no-range-refused';
      return result;
    }
    result.result = `range-http-${result.rangeStatus}`;
    return result;
  } catch (error) {
    result.result = `network-${safeErrorName(error)}`;
    return result;
  }
}

async function sniffUnknownCandidate(candidate, headers) {
  const result = {
    inferredType: 'unknown',
    rangeStatus: 0,
    bytes: 0,
    mediaKind: 'unknown',
    mediaBytesAccessible: false,
    manifestValid: false,
    hostFamily: safeHostFamily(candidate.url),
    finalUrl: candidate.url,
    result: 'unknown-format-not-inferred',
  };
  try {
    const response = await restrictedGet(candidate.url, { ...headers, Accept: '*/*' }, `bytes=0-${MAX_MEDIA_SAMPLE_BYTES - 1}`);
    result.rangeStatus = response.status;
    result.finalUrl = response.url || candidate.url;
    result.hostFamily = safeHostFamily(result.finalUrl);
    result.mediaKind = contentKind(response.headers.get('content-type'));
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      result.result = `range-http-${response.status}`;
      return result;
    }
    const bytes = await readBoundedBytes(response, MAX_MEDIA_SAMPLE_BYTES);
    result.bytes = bytes.length;
    result.mediaBytesAccessible = bytes.length > 0 && !looksLikeHtml(bytes, response.headers.get('content-type'));
    const prefix = bytes.subarray(0, 128).toString('utf8').trimStart();
    if (/^#EXTM3U/i.test(prefix) || result.mediaKind === 'hls') {
      result.inferredType = 'hls';
      result.manifestValid = /^#EXTM3U/i.test(prefix);
      result.result = result.manifestValid ? 'hls-format-inferred' : 'hls-content-type-only';
    } else if (/<MPD\b/i.test(prefix) || result.mediaKind === 'dash') {
      result.inferredType = 'dash';
      result.manifestValid = /<MPD\b/i.test(prefix);
      result.result = result.manifestValid ? 'dash-format-inferred' : 'dash-content-type-only';
    } else if (result.mediaBytesAccessible && (recognizableMedia(bytes) || result.mediaKind === 'video' || result.mediaKind === 'octet-stream')) {
      result.inferredType = 'mp4';
      result.result = recognizableMedia(bytes) ? 'mp4-format-inferred-from-bytes' : 'mp4-format-inferred-from-content-type';
    }
    return result;
  } catch (error) {
    result.result = `network-${safeErrorName(error)}`;
    return result;
  }
}

async function inspectCandidate(candidate) {
  const origin = new URL(candidate.url).origin;
  const mediaReferer = candidate.route === 'download' ? DOWNLOAD_REFERER : candidate.pageReferer;
  const headers = {
    'User-Agent': candidate.requestHeaders?.['User-Agent'] || USER_AGENT,
    Accept: '*/*',
    ...(candidate.requestHeaders || {}),
  };
  if (!candidate.requestHeaders && mediaReferer) {
    headers.Referer = mediaReferer;
    if (candidate.route !== 'download') headers.Origin = new URL(mediaReferer).origin || origin;
  }
  if (!await hasPublicIpv4(candidate.url)) {
    return {
      report: {
        route: candidate.route,
        type: candidate.type,
        resolution: candidate.resolution,
        pathClass: candidate.pathClass || 'other',
        signPresent: !!candidate.signPresent,
        timestampPresent: !!candidate.timestampPresent,
        signedQueryValid: !!candidate.signedQueryValid,
        signedBtUrl: !!candidate.signedBtUrl,
        status: 0,
        result: 'public-ipv4-dns-check-failed',
        bytes: 0,
        hostFamily: safeHostFamily(candidate.url),
        mediaBytesAccessible: false,
        manifestValid: false,
      },
      candidate: null,
    };
  }
  let type = candidate.type;
  let sampled;
  if (type === 'unknown') {
    sampled = await sniffUnknownCandidate(candidate, headers);
    type = sampled.inferredType;
    if (type === 'mp4') sampled = await sampleMp4Candidate({ ...candidate, type }, headers);
    else if (type === 'hls') sampled = await sampleHlsCandidate({ ...candidate, type }, headers);
    else if (type === 'dash') sampled = await sampleDashCandidate({ ...candidate, type }, headers);
  } else if (type === 'mp4') sampled = await sampleMp4Candidate(candidate, headers);
  else if (type === 'hls') sampled = await sampleHlsCandidate(candidate, headers);
  else if (type === 'dash') sampled = await sampleDashCandidate(candidate, headers);
  else sampled = {
    result: 'unsupported-media-format', status: 0, bytes: 0, mediaBytesAccessible: false,
    manifestValid: false, hostFamily: safeHostFamily(candidate.url), finalUrl: candidate.url,
  };
  const relayHeaders = {
    ...headers,
    Accept: type === 'mp4' ? '*/*' : 'application/vnd.apple.mpegurl, application/x-mpegURL, application/dash+xml, */*;q=0.8',
  };
  const testedCandidate = ['mp4', 'hls', 'dash'].includes(type) && sampled.finalUrl && isPublicMediaUrl(sampled.finalUrl)
    ? {
        ...candidate,
        type,
        url: sampled.finalUrl,
        headers: relayHeaders,
        quality: candidate.resolution ? `${candidate.resolution}p` : 'auto',
      }
    : null;
  const status = [sampled.noRangeStatus, sampled.rangeStatus, sampled.mediaStatus, sampled.manifestStatus]
    .find((value) => Number.isFinite(value) && value > 0) ?? 0;
  return {
    report: {
      route: candidate.route,
      type,
      resolution: candidate.resolution,
      durationSec: candidate.durationSec ?? null,
      pathClass: candidate.pathClass || 'other',
      signPresent: !!candidate.signPresent,
      timestampPresent: !!candidate.timestampPresent,
      signedQueryValid: !!candidate.signedQueryValid,
      signedBtUrl: !!candidate.signedBtUrl,
      status,
      rangeStatus: sampled.rangeStatus ?? null,
      noRangeStatus: sampled.noRangeStatus ?? null,
      manifestStatus: sampled.manifestStatus ?? null,
      childPlaylistStatus: sampled.childPlaylistStatus ?? null,
      mediaStatus: sampled.mediaStatus ?? null,
      result: sampled.result,
      bytes: sampled.bytes ?? sampled.mediaBytes ?? 0,
      mediaKind: sampled.mediaKind ?? 'unknown',
      hostFamily: sampled.hostFamily ?? safeHostFamily(candidate.url),
      mediaBytesAccessible: !!sampled.mediaBytesAccessible,
      manifestValid: !!sampled.manifestValid,
      recognizable: !!sampled.recognizable,
    },
    candidate: testedCandidate,
  };
}

function parseSampleKey(query) {
  return `${query.type}:${query.tmdbId}:${query.season ?? 0}:${query.episode ?? 0}`;
}

function makeResearchAdapter(candidateCases) {
  return {
    id: TEST_SOURCE_ID,
    label: 'Source 2',
    enabled: () => true,
    async resolve(query) {
      const entry = candidateCases.get(parseSampleKey(query));
      return { candidates: entry?.candidates ?? [], ...(entry?.metaHint ? { metaHint: entry.metaHint } : {}) };
    },
  };
}

function buildManualTestOption(secret, candidate, seq = 1) {
  const ticket = sealStreamTicket(secret, {
    u: candidate.url,
    ...(candidate.headers && Object.keys(candidate.headers).length ? { h: candidate.headers } : {}),
    k: candidate.type === 'mp4' ? 'a' : 'm',
  });
  return {
    id: `${TEST_SOURCE_ID}:${seq}`,
    sourceId: TEST_SOURCE_ID,
    label: 'Source 2',
    type: candidate.type,
    url: `/api/v1/stream?t=${encodeURIComponent(ticket)}`,
    quality: candidate.quality || 'auto',
    audioTracks: [],
    subtitles: [],
  };
}

function responseBodyForBrowser(option, meta, sample) {
  return {
    ok: true,
    media: {
      type: sample.type,
      tmdbId: sample.tmdbId,
      ...(sample.type === 'tv' ? { season: sample.season, episode: sample.episode } : {}),
      title: meta.rawTitle || meta.title,
      year: meta.year,
      runtime: meta.runtime,
    },
    primary: option,
    sources: [option],
    sourceGroups: [TEST_SOURCE_ID],
    pendingSources: [],
    waveUpdates: false,
  };
}

async function resolveThroughElfura(base, sample) {
  const url = new URL('/api/v1/playback', base);
  url.searchParams.set('type', sample.type);
  url.searchParams.set('tmdb', sample.tmdbId);
  url.searchParams.set('source', TEST_SOURCE_ID);
  if (sample.type === 'tv') {
    url.searchParams.set('s', String(sample.season));
    url.searchParams.set('e', String(sample.episode));
  }
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(PLAYBACK_TIMEOUT_MS),
  });
  const body = response.ok ? await boundedJson(response) : null;
  const sources = Array.isArray(body?.sources) ? body.sources : [];
  const option = sources.find((row) => row?.sourceId === TEST_SOURCE_ID) ?? null;
  let optionSealed = false;
  if (option && typeof option.url === 'string') {
    try {
      const resolved = new URL(option.url, base);
      optionSealed = resolved.origin === new URL(base).origin && resolved.pathname === '/api/v1/stream' &&
        resolved.searchParams.has('t') && !/aoneroom|moviebox|hakunaymatata/i.test(option.url);
    } catch { /* unsealed option is not a pass */ }
  }
  return {
    report: {
      httpStatus: response.status,
      ok: !!body?.ok,
      returnedOptions: sources.length,
      testSourceOption: !!option,
      optionSealedBehindLocalRelay: optionSealed,
      sourceGroupsIncludeTestId: Array.isArray(body?.sourceGroups) && body.sourceGroups.includes(TEST_SOURCE_ID),
      optionTypes: [...new Set(sources.map((row) => String(row?.type || 'unknown')))],
    },
    option: optionSealed ? option : null,
  };
}

async function inspectElfuraRelay(base, option) {
  const result = {
    status: 0,
    kind: option.type,
    sameOrigin: false,
    manifestValid: false,
    rewrittenChildren: false,
    childStatus: 0,
    mediaStatus: 0,
    mediaBytes: 0,
    mediaBytesAccessible: false,
    recognizable: false,
    result: 'not-tested',
  };
  try {
    const relayUrl = new URL(option.url, base);
    if (relayUrl.origin !== new URL(base).origin || relayUrl.pathname !== '/api/v1/stream' || !relayUrl.searchParams.has('t')) {
      result.result = 'option-not-a-local-sealed-relay-ticket';
      return result;
    }
    const headers = { Accept: option.type === 'hls'
      ? 'application/vnd.apple.mpegurl, application/x-mpegURL, */*'
      : option.type === 'dash' ? 'application/dash+xml, application/xml, */*' : '*/*' };
    if (option.type === 'mp4') headers.Range = `bytes=0-${MAX_MEDIA_SAMPLE_BYTES - 1}`;
    const response = await fetch(relayUrl, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS + 5_000),
    });
    result.status = response.status;
    result.sameOrigin = response.url ? new URL(response.url).origin === new URL(base).origin : true;
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      result.result = `relay-http-${response.status}`;
      return result;
    }

    if (option.type === 'mp4') {
      const bytes = await readBoundedBytes(response, MAX_MEDIA_SAMPLE_BYTES);
      result.mediaBytes = bytes.length;
      result.recognizable = recognizableMedia(bytes);
      result.mediaBytesAccessible = bytes.length > 0 && !looksLikeHtml(bytes, contentType);
      result.result = result.mediaBytesAccessible
        ? result.recognizable ? 'relayed-recognizable-media-bytes' : 'relayed-opaque-media-bytes'
        : 'relay-returned-non-media';
      return result;
    }

    const body = await readBoundedText(response, MAX_MANIFEST_BYTES);
    if (option.type === 'hls') {
      result.manifestValid = !!body?.trimStart().startsWith('#EXTM3U');
      if (!result.manifestValid) {
        result.result = 'relay-invalid-hls-manifest';
        return result;
      }
      let mediaPlaylist = body;
      let mediaPlaylistBase = `${base}/`;
      if (hlsIsMaster(body)) {
        const variantUrl = firstHlsVariant(body, `${base}/`);
        if (!variantUrl) {
          result.result = 'relay-master-has-no-variant';
          return result;
        }
        try {
          const parsedVariant = new URL(variantUrl, base);
          result.rewrittenChildren = parsedVariant.origin === new URL(base).origin &&
            parsedVariant.pathname === '/api/v1/stream' && parsedVariant.searchParams.has('t');
        } catch { result.rewrittenChildren = false; }
        if (!result.rewrittenChildren) {
          result.result = 'relay-variant-was-not-rewritten-to-local-ticket';
          return result;
        }
        const childResponse = await fetch(variantUrl, {
          headers: { Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*' },
          redirect: 'error',
          signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS + 5_000),
        });
        result.childStatus = childResponse.status;
        if (!childResponse.ok && childResponse.status !== 206) {
          await childResponse.body?.cancel().catch(() => {});
          result.result = `relay-variant-http-${childResponse.status}`;
          return result;
        }
        mediaPlaylist = await readBoundedText(childResponse, MAX_MANIFEST_BYTES) || '';
        mediaPlaylistBase = childResponse.url || `${base}/`;
        if (!mediaPlaylist.trimStart().startsWith('#EXTM3U')) {
          result.result = 'relay-child-invalid-hls-playlist';
          return result;
        }
      }
      const mediaUrl = firstHlsMediaUri(mediaPlaylist, mediaPlaylistBase);
      if (!mediaUrl) {
        result.result = 'relay-playlist-has-no-media-uri';
        return result;
      }
      try {
        const parsedMedia = new URL(mediaUrl, base);
        result.rewrittenChildren = parsedMedia.origin === new URL(base).origin &&
          parsedMedia.pathname === '/api/v1/stream' && parsedMedia.searchParams.has('t');
      } catch { result.rewrittenChildren = false; }
      if (!result.rewrittenChildren) {
        result.result = 'relay-media-uri-was-not-rewritten-to-local-ticket';
        return result;
      }
      const mediaResponse = await fetch(mediaUrl, {
        headers: { Accept: '*/*', Range: `bytes=0-${MAX_MEDIA_SAMPLE_BYTES - 1}` },
        redirect: 'error',
        signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS + 5_000),
      });
      result.mediaStatus = mediaResponse.status;
      if (!mediaResponse.ok && mediaResponse.status !== 206) {
        await mediaResponse.body?.cancel().catch(() => {});
        result.result = `relay-media-http-${mediaResponse.status}`;
        return result;
      }
      const mediaBytes = await readBoundedBytes(mediaResponse, MAX_MEDIA_SAMPLE_BYTES);
      result.mediaBytes = mediaBytes.length;
      result.mediaBytesAccessible = mediaBytes.length > 0 && !looksLikeHtml(mediaBytes, mediaResponse.headers.get('content-type'));
      result.recognizable = recognizableMedia(mediaBytes);
      result.result = result.mediaBytesAccessible ? 'relayed-hls-playlist-and-media-bytes' : 'relay-hls-media-not-binary';
      return result;
    }

    result.manifestValid = /<MPD\b/i.test(body || '');
    result.rewrittenChildren = /\/api\/v1\/stream\?t=/i.test(body || '');
    result.result = result.manifestValid && result.rewrittenChildren
      ? 'relayed-rewritten-dash-manifest'
      : 'relay-invalid-or-unrewritten-dash-manifest';
    return result;
  } catch (error) {
    result.result = `relay-${safeErrorName(error)}`;
    return result;
  }
}

function installRelayObserver(server, relayTraffic, activeCaseKey) {
  server.on('request', (request, response) => {
    if (request.url?.split('?')[0] !== '/api/v1/stream') return;
    const row = {
      caseKey: activeCaseKey.value,
      status: 0,
      contentType: 'unknown',
      rangeRequested: typeof request.headers.range === 'string',
    };
    relayTraffic.push(row);
    response.on('finish', () => {
      row.status = response.statusCode || 0;
      row.contentType = contentKind(String(response.getHeader('content-type') || ''));
    });
  });
}

async function runBrowserPlayback({ browser, base, option, meta, sample, caseKey, usePlaybackFixture, browserTraffic }) {
  const result = {
    attempted: true,
    decoded: false,
    currentSourceId: '',
    currentSourceType: '',
    currentSourceIsLocalRelay: false,
    width: 0,
    height: 0,
    currentTime: 0,
    durationSec: null,
    expectedRuntimeSec: Number(meta.runtime) > 0 ? Number(meta.runtime) * 60 : null,
    runtimeWithinTolerance: false,
    videoFrames: 0,
    audioTrackCount: 0,
    audioRms: null,
    audioDecoded: false,
    seekTargetSec: null,
    seekReached: false,
    playbackApiStatuses: [],
    relayResponses: 0,
    error: '',
  };
  let page;
  try {
    page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
      userAgent: USER_AGENT,
      acceptDownloads: false,
    });await page.route('**qz.eringosanfract.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
    page.setDefaultTimeout(BROWSER_TIMEOUT_MS);
    page.on('response', (response) => {
      try {
        const url = new URL(response.url());
        if (url.pathname === '/api/v1/playback') result.playbackApiStatuses.push(response.status());
        if (url.pathname === '/api/v1/stream') result.relayResponses++;
      } catch { /* omit */ }
    });
    page.on('pageerror', (error) => {
      if (!result.error) result.error = safeErrorName(error);
    });
    page.on('requestfailed', (request) => {
      try {
        const url = new URL(request.url());
        if (url.pathname === '/api/v1/stream' && !result.error) result.error = 'RelayRequestFailed';
      } catch { /* omit */ }
    });

    if (usePlaybackFixture) {
      await page.route('**/api/v1/playback**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(responseBodyForBrowser(option, meta, sample)),
        });
      });
    }

    const embed = new URL(sample.type === 'movie'
      ? `/embed/movie/${sample.tmdbId}`
      : `/embed/tv/${sample.tmdbId}/${sample.season}/${sample.episode}`, base);
    embed.searchParams.set('source', TEST_SOURCE_ID);
    embed.searchParams.set('autoplay', '1');
    await page.goto(embed.href, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => !!window.__elfura?.player?.video, null, { timeout: 20_000 });
    await page.evaluate(() => {
      const video = window.__elfura.player.video;
      video.muted = true;
      video.volume = 0;
      void video.play().catch(() => {});
    });
    await page.waitForFunction(() => {
      const player = window.__elfura?.player;
      const video = player?.video;
      if (!player || !video || player.currentSource?.sourceId !== 'source-2') return false;
      const frames = typeof video.getVideoPlaybackQuality === 'function'
        ? video.getVideoPlaybackQuality().totalVideoFrames
        : 0;
      return video.videoWidth > 0 && video.videoHeight > 0 && video.currentTime >= 2 && frames > 0;
    }, null, { timeout: BROWSER_TIMEOUT_MS });

    const snapshot = await page.evaluate(() => {
      const player = window.__elfura.player;
      const video = player.video;
      const source = player.currentSource || null;
      let localRelay = false;
      try {
        const url = new URL(source?.url || '', window.location.href);
        localRelay = url.origin === window.location.origin && url.pathname === '/api/v1/stream';
      } catch { /* absent source */ }
      return {
        sourceId: source?.sourceId || '',
        sourceType: source?.type || '',
        localRelay,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        duration: Number.isFinite(video.duration) ? video.duration : null,
        frames: typeof video.getVideoPlaybackQuality === 'function'
          ? video.getVideoPlaybackQuality().totalVideoFrames
          : 0,
        audioTracks: typeof player.getAudioTracks === 'function' ? player.getAudioTracks().length : 0,
      };
    });
    result.decoded = snapshot.width > 0 && snapshot.height > 0 && snapshot.currentTime >= 2 && snapshot.frames > 0;
    result.currentSourceId = snapshot.sourceId;
    result.currentSourceType = snapshot.sourceType;
    result.currentSourceIsLocalRelay = snapshot.localRelay;
    result.width = snapshot.width;
    result.height = snapshot.height;
    result.currentTime = Math.round(snapshot.currentTime * 100) / 100;
    result.durationSec = snapshot.duration === null ? null : Math.round(snapshot.duration);
    result.videoFrames = snapshot.frames;
    result.audioTrackCount = snapshot.audioTracks;
    if (result.expectedRuntimeSec && result.durationSec) {
      const toleranceSec = Math.max(180, result.expectedRuntimeSec * 0.15);
      result.runtimeWithinTolerance = Math.abs(result.durationSec - result.expectedRuntimeSec) <= toleranceSec;
    }

    const seekTarget = snapshot.duration && snapshot.duration > 15
      ? Math.min(sample.type === 'movie' ? 60 : 30, snapshot.duration - 10)
      : 0;
    if (seekTarget > 0) {
      result.seekTargetSec = Math.round(seekTarget);
      try {
        await page.evaluate((target) => { window.__elfura.player.video.currentTime = target; }, seekTarget);
        await page.waitForFunction((target) => {
          const video = window.__elfura?.player?.video;
          return !!video && !video.seeking && video.readyState >= 2 && video.currentTime >= target - 2;
        }, seekTarget, { timeout: 25_000 });
        result.seekReached = true;
      } catch (error) {
        result.seekError = safeErrorName(error);
      }
    }

    const audio = await page.evaluate(async () => {
      const video = window.__elfura?.player?.video;
      if (!video || typeof video.captureStream !== 'function') return { trackCount: 0, rms: 0 };
      let stream;
      let audioContext;
      try {
        video.muted = false;
        video.volume = 1;
        await video.play().catch(() => {});
        stream = video.captureStream();
        const deadline = Date.now() + 8_000;
        while (!stream.getAudioTracks().length && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const trackCount = stream.getAudioTracks().length;
        if (!trackCount) return { trackCount, rms: 0 };
        audioContext = new AudioContext();
        await audioContext.resume().catch(() => {});
        const input = audioContext.createMediaStreamSource(stream);
        const analyser = audioContext.createAnalyser();
        input.connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        let peakRms = 0;
        const until = Date.now() + 3_500;
        while (Date.now() < until) {
          analyser.getFloatTimeDomainData(samples);
          let energy = 0;
          for (const value of samples) energy += value * value;
          peakRms = Math.max(peakRms, Math.sqrt(energy / samples.length));
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        input.disconnect();
        return { trackCount, rms: peakRms };
      } catch {
        return { trackCount: stream?.getAudioTracks().length || 0, rms: 0 };
      } finally {
        await audioContext?.close().catch(() => {});
        for (const track of stream?.getTracks() || []) track.stop();
      }
    });
    result.audioTrackCount = Math.max(result.audioTrackCount, audio.trackCount);
    result.audioRms = Math.round(audio.rms * 1_000_000) / 1_000_000;
    result.audioDecoded = audio.trackCount > 0 && audio.rms > 0.00001;
    browserTraffic.push({ caseKey, apiStatuses: [...result.playbackApiStatuses], relayResponses: result.relayResponses });
    return result;
  } catch (error) {
    result.error = safeErrorName(error);
    browserTraffic.push({ caseKey, apiStatuses: [...result.playbackApiStatuses], relayResponses: result.relayResponses });
    return result;
  } finally {
    await page?.close().catch(() => {});
  }
}

async function writeReport() {
  const directory = process.env.RUNNER_TEMP || os.tmpdir();
  const filename = `moviebox-qualification-${process.env.GITHUB_RUN_ID || 'local'}.json`;
  const outputPath = path.join(directory, filename);
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return filename;
}

function makeCase(sample) {
  return {
    type: sample.type,
    tmdbId: sample.tmdbId,
    season: sample.type === 'tv' ? sample.season : null,
    episode: sample.type === 'tv' ? sample.episode : null,
    expectedTitle: '',
    expectedYear: '',
    expectedRuntimeMinutes: null,
    tmdbMetadata: 'not-run',
    searchStatus: 0,
    searchResultCount: 0,
    searchResultPreview: [],
    searchApiCode: null,
    searchApiMessage: '',
    webIdentityMatch: 'not-run',
    identityMatch: 'not-run',
    identitySource: 'not-run',
    playStatus: 0,
    playApiCode: null,
    playApiMessage: '',
    playCandidateCount: 0,
    downloadStatus: 0,
    downloadApiCode: null,
    downloadApiMessage: '',
    downloadCandidateCount: 0,
    downloadSignedCandidateCount: 0,
    downloadSignedBtCandidateCount: 0,
    officialWebPlay: { status: 0, apiCode: null, apiMessage: '', candidateCount: 0 },
    signedBtCandidateCount: 0,
    vidstuckOrion: {
      requestCount: 0,
      tokenStatus: 0,
      tokenIssued: false,
      tokenApiCode: null,
      tokenApiMessage: '',
      tokenRateLimit: null,
      serverStatus: 0,
      serverApiCode: null,
      serverApiMessage: '',
      serverRateLimit: null,
      linkCount: 0,
      encryptedLinkCount: 0,
      decryptedLinkCount: 0,
      candidateCount: 0,
      signedCandidateCount: 0,
      signedBtCandidateCount: 0,
      directCandidateProbeCount: 0,
      directCandidateProbes: [],
      mediaBytesAccessible: false,
      error: '',
    },
    mobile: {
      searchStatus: 0,
      searchResultCount: 0,
      identityMatch: 'not-run',
      resultPreview: [],
      detailsStatus: 0,
      resourceDetectorCount: 0,
      detectorCandidateCount: 0,
      playInfoStatus: 0,
      playInfoCandidateCount: 0,
      resourceStatus: 0,
      resourceItemCount: 0,
      resourceCandidateCount: 0,
      resourcePositionStatus: 0,
      resourcePositionAttemptCount: 0,
      resourcePositionStatuses: [],
      recoveredCandidateCount: 0,
      signedCandidateCount: 0,
      signedBtCandidateCount: 0,
      candidateCount: 0,
      error: '',
    },
    directCandidates: [],
    resolver: {
      httpStatus: 0,
      ok: false,
      returnedOptions: 0,
      testSourceOption: false,
      optionSealedBehindLocalRelay: false,
      sourceGroupsIncludeTestId: false,
      optionTypes: [],
      manualTicketUsed: false,
    },
    relay: null,
    browser: null,
    gates: {
      discovery: false,
      signedCdnUrl: false,
      mediaBytes: false,
      registry: false,
      relay: false,
      browser: false,
      runtime: false,
      passed: false,
    },
    elapsedMs: 0,
  };
}

function mobileResourceEndpoint(subjectId, sample) {
  const params = new URLSearchParams({
    subjectId,
    page: '1',
    perPage: '20',
    all: '0',
    startPosition: '1',
    endPosition: '1',
    pagerMode: '2',
    resolution: '0',
    se: String(sample.type === 'tv' ? sample.season : 0),
    epFrom: String(sample.type === 'tv' ? sample.episode : 0),
    epTo: String(sample.type === 'tv' ? sample.episode : 0),
    isVip: 'true',
  });
  return `/subject-api/resource/v2?${params}`;
}

function mobilePlayInfoEndpoint(subjectId, sample) {
  const params = new URLSearchParams({ subjectId });
  if (sample.type === 'tv') {
    params.set('se', String(sample.season));
    params.set('ep', String(sample.episode));
  }
  return `/subject-api/play-info/v2?${params}`;
}

function mobileResourcePositionEndpoint(subjectId, resourceId, failUrl) {
  const params = new URLSearchParams({
    subjectId,
    resourceId,
    failUrl,
    failCode: '404',
    resourceNum: '0',
    isVip: 'true',
  });
  return `/subject-api/resource-position/v2?${params}`;
}

function appendCandidateInputs(target, seenUrls, rows, route, sample, extras = {}, maxRows = MAX_ROWS_PER_ROUTE) {
  let accepted = 0;
  for (const media of rows) {
    if (accepted >= maxRows || seenUrls.has(media.url)) continue;
    seenUrls.add(media.url);
    target.push({
      ...media,
      route,
      ...extras,
      key: `moviebox-${sample.type}-${sha256(`${route}:${media.url}`).slice(0, 20)}`,
      rank: target.length,
    });
    accepted++;
  }
  return accepted;
}

function exactMobileResourcePositionRows(payload, original, sample) {
  const data = unwrapData(payload);
  const items = Array.isArray(data.list) ? data.list : [];
  const resourceId = String(original?.resourceId ?? '');
  if (!resourceId) return [];
  const matching = items.filter((item) => {
    if (String(item?.resourceId ?? item?.id ?? '') !== resourceId) return false;
    const season = Number(item?.se ?? item?.season ?? 0);
    const episode = Number(item?.ep ?? item?.episode ?? 0);
    if (sample.type === 'tv' && (season !== sample.season || episode !== sample.episode)) return false;
    if (sample.type === 'movie' && (season !== 0 || episode !== 0)) return false;
    const url = String(item?.resourceLink ?? item?.url ?? '');
    return url && !isDeprecationUrl(url);
  });
  return mobileCandidateRows({ list: matching }, 'mobile-resource', sample);
}

function safeMovieBoxId(value) {
  if (typeof value === 'string' && /^\d{1,32}$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return '';
}

async function findMobileExactItem(metadata, sample, context, row) {
  if (!context.mobileToken) {
    row.mobile.identityMatch = 'mobile-visitor-token-unavailable';
    return null;
  }
  const response = await mobileRequest('/subject-api/search/v2', {
    method: 'POST',
    body: { keyword: metadata.rawTitle || metadata.title, page: 1, perPage: 15, subjectType: 0 },
    token: context.mobileToken,
  });
  row.mobile.searchStatus = response.status;
  const items = searchItems(response.json);
  row.mobile.searchResultCount = items.length;
  row.mobile.resultPreview = searchResultPreview(items);
  const chosen = chooseExactItem(items, metadata, sample);
  row.mobile.identityMatch = chosen.match;
  if (response.error && !row.mobile.error) row.mobile.error = response.error;
  return chosen.item;
}

async function inspectMobileRoutes(subjectId, sample, context, row) {
  if (!context.mobileToken || !subjectId) return { candidateRows: [], items: [] };
  const detailsEndpoint = `/subject-api/get?subjectId=${encodeURIComponent(subjectId)}`;
  const requests = await Promise.all([
    mobileRequest(detailsEndpoint, { token: context.mobileToken }),
    mobileRequest(mobilePlayInfoEndpoint(subjectId, sample), { token: context.mobileToken }),
    mobileRequest(mobileResourceEndpoint(subjectId, sample), { token: context.mobileToken }),
  ]);
  const [details, playInfo, resources] = requests;
  row.mobile.detailsStatus = details.status;
  row.mobile.playInfoStatus = playInfo.status;
  row.mobile.resourceStatus = resources.status;
  for (const response of requests) {
    if (response.error && !row.mobile.error) row.mobile.error = response.error;
  }

  const detailsData = unwrapData(details.json);
  const detectors = Array.isArray(detailsData.resourceDetectors) ? detailsData.resourceDetectors : [];
  row.mobile.resourceDetectorCount = detectors.length;
  const detectorRows = mobileCandidateRows(details.json, 'mobile-detector', sample);
  row.mobile.detectorCandidateCount = detectorRows.length;
  const playInfoRows = mobileCandidateRows(playInfo.json, 'mobile-play-info', sample);
  row.mobile.playInfoCandidateCount = playInfoRows.length;

  const resourceData = unwrapData(resources.json);
  const items = Array.isArray(resourceData.list) ? resourceData.list : [];
  row.mobile.resourceItemCount = items.length;
  const resourceRows = mobileCandidateRows(resources.json, 'mobile-resource', sample);
  row.mobile.resourceCandidateCount = resourceRows.length;
  const recoveredRows = [];
  const seenRecoveries = new Set();
  const failedItems = items.filter((item) => {
    const resourceId = safeMovieBoxId(item?.resourceId ?? item?.id);
    const failUrl = String(item?.resourceLink ?? item?.url ?? '');
    let parsed;
    try { parsed = new URL(failUrl); } catch { return false; }
    const season = Number(item?.se ?? item?.season ?? 0);
    const episode = Number(item?.ep ?? item?.episode ?? 0);
    const exactEpisode = sample.type === 'tv'
      ? season === sample.season && episode === sample.episode
      : season === 0 && episode === 0;
    const key = `${resourceId}:${failUrl}`;
    if (!resourceId || !exactEpisode || !isDeprecationUrl(failUrl) || !isPublicMediaUrl(parsed.href) || seenRecoveries.has(key)) return false;
    seenRecoveries.add(key);
    return true;
  }).slice(0, MAX_RESOURCE_POSITION_RECOVERIES);

  for (const original of failedItems) {
    const resourceId = safeMovieBoxId(original?.resourceId ?? original?.id);
    const failUrl = String(original?.resourceLink ?? original?.url ?? '');
    const response = await mobileRequest(
      mobileResourcePositionEndpoint(subjectId, resourceId, failUrl),
      { token: context.mobileToken },
    );
    row.mobile.resourcePositionAttemptCount++;
    row.mobile.resourcePositionStatus = response.status;
    row.mobile.resourcePositionStatuses.push(response.status);
    if (response.error && !row.mobile.error) row.mobile.error = response.error;
    const recovered = exactMobileResourcePositionRows(response.json, { ...original, resourceId }, sample);
    row.mobile.recoveredCandidateCount += recovered.length;
    recoveredRows.push(...recovered);
  }

  const candidateRows = [...detectorRows, ...playInfoRows, ...resourceRows, ...recoveredRows];
  row.mobile.candidateCount = candidateRows.length;
  row.mobile.signedCandidateCount = candidateRows.filter((candidate) => candidate.signedQueryValid).length;
  row.mobile.signedBtCandidateCount = candidateRows.filter((candidate) => candidate.signedBtUrl).length;
  return { candidateRows, items };
}

async function inspectVidstuckOrion(sample, metadata, row) {
  // Keep VidStuck evidence isolated: these candidates never enter MovieBox identity,
  // signed-URL, registry, relay, or browser qualification gates.
  const candidateRows = [];
  const evidence = row.vidstuckOrion;
  try {
    const embedUrl = buildVidstuckEmbedUrl({
      tmdbId: sample.tmdbId,
      type: sample.type,
      season: sample.season,
      episode: sample.episode,
    });
    const headers = buildVidstuckRequestHeaders(embedUrl);
    const tokenBody = buildVidstuckTokenBody({
      tmdbId: sample.tmdbId,
      type: sample.type,
      path: 'orion',
      season: sample.season,
      episode: sample.episode,
    });
    evidence.requestCount++;
    report.vidstuckOrionRequestCount++;
    const tokenResponse = await fetch(`${VIDSTUCK_ORIGIN}/backend/andromeda`, {
      method: 'POST',
      headers,
      body: JSON.stringify(tokenBody),
      redirect: 'manual',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const tokenJson = await boundedJson(tokenResponse);
    if (!tokenResponse.ok && !tokenJson) await tokenResponse.body?.cancel().catch(() => {});
    evidence.tokenStatus = tokenResponse.status;
    evidence.tokenApiCode = Number.isFinite(Number(tokenJson?.code)) ? Number(tokenJson.code) : null;
    evidence.tokenApiMessage = apiMessageKind(tokenJson);
    evidence.tokenRateLimit = getVidstuckRateLimitEvidence(tokenResponse.headers, tokenResponse.status, apiMessageKind(tokenJson));
    const tokenData = unwrapData(tokenJson);
    const token = typeof tokenData.token === 'string' && tokenData.token.length <= 4096 ? tokenData.token : '';
    const ts = String(tokenData.ts ?? '');
    evidence.tokenIssued = Boolean(token && /^\d{1,13}$/.test(ts));
    if (!tokenResponse.ok || !evidence.tokenIssued) return;

    const title = metadata.rawTitle || metadata.title || '';
    const year = String(metadata.year || metadata.releaseDate || '').slice(0, 4).match(/(?:19|20|21)\d{2}/)?.[0] ?? '';
    const date = year ? `${year}-01-01` : '';
    const serverUrl = buildVidstuckOrionUrl({
      tmdbId: sample.tmdbId,
      type: sample.type,
      season: sample.season,
      episode: sample.episode,
      title,
      year,
      date,
      token,
      ts,
    });
    evidence.requestCount++;
    report.vidstuckOrionRequestCount++;
    const serverResponse = await fetch(serverUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const serverJson = await boundedJson(serverResponse);
    if (!serverResponse.ok && !serverJson) await serverResponse.body?.cancel().catch(() => {});
    evidence.serverStatus = serverResponse.status;
    evidence.serverApiCode = Number.isFinite(Number(serverJson?.code)) ? Number(serverJson.code) : null;
    evidence.serverApiMessage = apiMessageKind(serverJson);
    evidence.serverRateLimit = getVidstuckRateLimitEvidence(serverResponse.headers, serverResponse.status, apiMessageKind(serverJson));
    if (!serverResponse.ok) return;
    const data = unwrapData(serverJson);
    const links = Array.isArray(data.links) ? data.links : [];
    evidence.linkCount = links.length;
    for (const item of links.slice(0, 8)) {
      if (!item || typeof item.link !== 'string' || !item.link || item.link.length > 16_384) continue;
      evidence.encryptedLinkCount++;
      const decrypted = decryptVidstuckLink(item.link);
      if (!decrypted) continue;
      evidence.decryptedLinkCount++;
      let url;
      try { url = new URL(decrypted, VIDSTUCK_ORIGIN); } catch { continue; }
      if (!isPublicMediaUrl(url.href) || isDeprecationUrl(url.href)) continue;
      const format = String(item.type ?? '').toLowerCase();
      const pathType = /\.m3u8(?:[?#]|$)/i.test(url.href) ? 'hls'
        : /\.mpd(?:[?#]|$)/i.test(url.href) ? 'dash' : '';
      const type = format === 'dash' || pathType === 'dash' ? 'dash'
        : format === 'hls' || format === 'm3u8' || pathType === 'hls' ? 'hls' : 'mp4';
      const resolutionMatch = String(item.resolution ?? item.quality ?? '').match(/(?:^|\D)(2160|1440|1080|720|576|480|360|240)p?(?:\D|$)/i);
      const resolution = Number(resolutionMatch?.[1] ?? item.resolution ?? item.quality);
      candidateRows.push({
        url: url.href,
        type,
        resolution: Number.isSafeInteger(resolution) && resolution > 0 ? resolution : null,
        durationSec: Number(item.duration) > 0 ? Number(item.duration) : null,
        ...mediaUrlEvidence(url),
        route: 'vidstuck-orion',
        requestHeaders: buildVidstuckStreamHeaders(),
        key: `vidstuck-orion-${sample.type}-${sha256(url.href).slice(0, 20)}`,
        rank: candidateRows.length,
      });
      if (candidateRows.length >= MAX_ORION_CANDIDATES) break;
    }
    evidence.candidateCount = candidateRows.length;
    evidence.signedCandidateCount = candidateRows.filter((candidate) => candidate.signedQueryValid).length;
    evidence.signedBtCandidateCount = candidateRows.filter((candidate) => candidate.signedBtUrl).length;
    const direct = await mapConcurrent(candidateRows, MAX_ORION_CANDIDATES, inspectCandidate);
    evidence.directCandidateProbeCount = direct.length;
    evidence.directCandidateProbes = direct.map((result) => result.report);
    evidence.mediaBytesAccessible = evidence.directCandidateProbes.some((probe) => probe.mediaBytesAccessible);
  } catch (error) {
    evidence.error = safeErrorName(error);
  }
}

async function inspectSample(sample, context) {
  const started = Date.now();
  const row = makeCase(sample);
  const key = parseSampleKey(sample);
  try {
    const metadata = await fetchTmdbMetadata(context.tmdbConfig, {
      type: sample.type,
      tmdbId: sample.tmdbId,
      ...(sample.type === 'tv' ? { season: sample.season, episode: sample.episode } : {}),
    });
    const expectedTitle = metadata.rawTitle || metadata.title || '';
    const expectedYear = String(metadata.year || metadata.releaseDate || '').slice(0, 4).match(/(?:19|20|21)\d{2}/)?.[0] ?? '';
    row.expectedTitle = expectedTitle.slice(0, 100);
    row.expectedYear = expectedYear;
    row.expectedRuntimeMinutes = Number(metadata.runtime) > 0 ? Number(metadata.runtime) : null;
    row.tmdbMetadata = expectedTitle && expectedYear ? 'ok' : 'missing-title-or-year';
    if (!expectedTitle || !expectedYear) return row;

    // One token request and one Orion resource request per sample; no retry or burst loop.
    await inspectVidstuckOrion(sample, metadata, row);
    const subjectType = sample.type === 'movie' ? 1 : 2;
    const search = await attemptRequest(() => apiRequest('/subject/search', {
      method: 'POST',
      headers: apiHeaders(context.guestToken),
      body: { keyword: expectedTitle, page: 1, perPage: 24, subjectType },
    }));
    row.searchStatus = search.status;
    row.searchError = search.error || '';
    const items = searchItems(search.json);
    row.searchResultCount = items.length;
    row.searchResultPreview = searchResultPreview(items);
    row.searchApiCode = Number.isFinite(Number(search.json?.code)) ? Number(search.json.code) : null;
    row.searchApiMessage = apiMessageKind(search.json);
    const chosen = chooseExactItem(items, metadata, sample);
    row.webIdentityMatch = chosen.match;

    let item = chosen.item;
    let identitySource = item ? 'h5-web' : 'not-found';
    let mobileItem = null;
    try {
      mobileItem = await findMobileExactItem(metadata, sample, context, row);
    } catch (error) {
      if (!row.mobile.error) row.mobile.error = safeErrorName(error);
    }
    if (!item && mobileItem) {
      item = mobileItem;
      identitySource = 'mobile-bff';
    }
    row.identitySource = identitySource;
    row.identityMatch = item ? (identitySource === 'h5-web' ? chosen.match : row.mobile.identityMatch)
      : identityMatchPassed(chosen.match) ? chosen.match : row.mobile.identityMatch;
    if (!item) return row;

    const subjectId = safeMovieBoxId(item.subjectId);
    if (!subjectId || typeof item.detailPath !== 'string' || !item.detailPath.trim() ||
        item.detailPath.length > 512 || /[\u0000-\u001f\u007f]/.test(item.detailPath)) {
      row.identityMatch = 'unsafe-or-incomplete-subject-metadata';
      return row;
    }
    const selectedItem = { ...item, subjectId };
    const pageReferer = playerPageReferer(context.playerOrigin, selectedItem, sample);
    const commonParams = {
      subjectId,
      se: sample.season,
      ep: sample.episode,
      detailPath: item.detailPath,
    };
    const [play, download, officialWebPlay, mobileResult] = await Promise.all([
      attemptRequest(() => apiRequest('/subject/play', {
        params: { ...commonParams, streamSignType: 1 },
        headers: { ...apiHeaders(context.guestToken), Referer: pageReferer },
      })),
      attemptRequest(() => apiRequest('/subject/download', {
        params: commonParams,
        headers: { ...apiHeaders(context.guestToken), Referer: DOWNLOAD_REFERER },
      })),
      attemptRequest(() => officialWebPlayRequest(selectedItem, sample)),
      inspectMobileRoutes(subjectId, sample, context, row).catch((error) => {
        if (!row.mobile.error) row.mobile.error = safeErrorName(error);
        return { candidateRows: [], items: [] };
      }),
    ]);

    row.playStatus = play.status;
    row.playApiCode = Number.isFinite(Number(play.json?.code)) ? Number(play.json.code) : null;
    row.playApiMessage = apiMessageKind(play.json);
    const playRows = mediaRows(play.json, 'play');
    row.playCandidateCount = playRows.length;
    row.downloadStatus = download.status;
    row.downloadApiCode = Number.isFinite(Number(download.json?.code)) ? Number(download.json.code) : null;
    row.downloadApiMessage = apiMessageKind(download.json);
    const downloadRows = mediaRows(download.json, 'download');
    row.downloadCandidateCount = downloadRows.length;
    row.downloadSignedCandidateCount = downloadRows.filter((candidate) => candidate.signedQueryValid).length;
    row.downloadSignedBtCandidateCount = downloadRows.filter((candidate) => candidate.signedBtUrl).length;

    const officialRows = mediaRows(officialWebPlay.json, 'play');
    row.officialWebPlay = {
      status: officialWebPlay.status,
      apiCode: Number.isFinite(Number(officialWebPlay.json?.code)) ? Number(officialWebPlay.json.code) : null,
      apiMessage: apiMessageKind(officialWebPlay.json),
      candidateCount: officialRows.length,
      error: officialWebPlay.error || '',
    };

    const allUpstreamRows = [
      ...downloadRows,
      ...playRows,
      ...officialRows,
      ...mobileResult.candidateRows,
    ];
    row.signedBtCandidateCount = allUpstreamRows.filter((candidate) => candidate.signedBtUrl).length;
    row.gates.signedCdnUrl = row.signedBtCandidateCount > 0;
    const candidateInputs = [];
    const seenUrls = new Set();
    appendCandidateInputs(candidateInputs, seenUrls, downloadRows, 'download', sample, {}, MAX_DOWNLOAD_ROWS);
    appendCandidateInputs(candidateInputs, seenUrls, playRows, 'play', sample, { pageReferer });
    appendCandidateInputs(candidateInputs, seenUrls, officialRows, 'official-web-play', sample, {
      pageReferer: officialWebPlay.referer || officialWebPlayReferer(selectedItem, sample),
    });
    for (const route of ['mobile-detector', 'mobile-play-info', 'mobile-resource']) {
      appendCandidateInputs(candidateInputs, seenUrls,
        mobileResult.candidateRows.filter((candidate) => candidate.route === route), route, sample);
    }
    const inspected = await mapConcurrent(candidateInputs, MAX_MEDIA_PROBE_CONCURRENCY,
      (candidate) => inspectCandidate(candidate));
    row.directCandidates = inspected.map((itemResult) => itemResult.report);
    const testedCandidates = [];
    const selectedUrls = new Set();
    const orderedCandidates = inspected
      .filter((itemResult) => itemResult.candidate)
      .sort((left, right) => Number(right.report.mediaBytesAccessible) - Number(left.report.mediaBytesAccessible) ||
        Number(right.report.signedBtUrl) - Number(left.report.signedBtUrl) ||
        (right.candidate.resolution || 0) - (left.candidate.resolution || 0));
    for (const itemResult of orderedCandidates) {
      if (selectedUrls.has(itemResult.candidate.url)) continue;
      selectedUrls.add(itemResult.candidate.url);
      testedCandidates.push({ ...itemResult.candidate, rank: testedCandidates.length });
    }
    row.gates.discovery = row.tmdbMetadata === 'ok' &&
      ((row.searchStatus === 200 && identityMatchPassed(row.webIdentityMatch)) ||
        (row.mobile.searchStatus === 200 && identityMatchPassed(row.mobile.identityMatch))) &&
      allUpstreamRows.length > 0;
    row.gates.mediaBytes = row.directCandidates.some((candidate) =>
      candidate.signedBtUrl && candidate.mediaBytesAccessible);
    if (!testedCandidates.length) return row;

    context.candidateCases.set(key, {
      candidates: testedCandidates,
      metaHint: { title: metadata.rawTitle || metadata.title, year: metadata.year },
    });
    context.activeCaseKey.value = key;
    const resolved = await resolveThroughElfura(context.base, sample);
    row.resolver = { ...row.resolver, ...resolved.report };
    let playbackOption = resolved.option;
    if (playbackOption) {
      row.gates.registry = true;
    } else {
      // If the registry refuses a range-only / not-yet-verified row, still test
      // the same backend's sealed relay and real player with a one-case ticket.
      // This diagnostic fallback never enters the registry or production files,
      // and it cannot turn the qualification gate green without registry pass.
      playbackOption = buildManualTestOption(context.cfg.secret, testedCandidates[0]);
      row.resolver.manualTicketUsed = true;
    }
    row.relay = await inspectElfuraRelay(context.base, playbackOption);
    row.gates.relay = row.relay.sameOrigin && (
      playbackOption.type === 'mp4'
        ? row.relay.mediaBytesAccessible
        : playbackOption.type === 'hls'
          ? row.relay.manifestValid && row.relay.rewrittenChildren && row.relay.mediaBytesAccessible
          : row.relay.manifestValid && row.relay.rewrittenChildren
    );

    row.browser = await runBrowserPlayback({
      browser: context.browser,
      base: context.base,
      option: playbackOption,
      meta: metadata,
      sample,
      caseKey: key,
      usePlaybackFixture: row.resolver.manualTicketUsed,
      browserTraffic: context.browserTraffic,
    });
    row.gates.browser = row.browser.decoded && row.browser.currentSourceId === TEST_SOURCE_ID &&
      row.browser.currentSourceIsLocalRelay && row.browser.relayResponses > 0 &&
      row.browser.seekReached && row.browser.audioDecoded;
    row.gates.runtime = row.browser.runtimeWithinTolerance;
    row.gates.passed = row.gates.discovery && row.gates.signedCdnUrl && row.gates.mediaBytes &&
      row.gates.registry && row.gates.relay && row.gates.browser && row.gates.runtime;
    return row;
  } catch (error) {
    row.error = safeErrorName(error);
    return row;
  } finally {
    row.elapsedMs = Date.now() - started;
  }
}

let tempDirectory = '';
let app;
let browser;
let fatalError = null;
try {
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('github-actions-runner-required');

  report.productionManifestIds = approvedSourceIds();
  report.productionManifestUnchanged = JSON.stringify(report.productionManifestIds) === JSON.stringify(expectedProductionSourceIds);
  assert(report.productionManifestUnchanged, 'unexpected production source IDs; MovieBox must remain unregistered');

  for (const flag of [
    'ELFURA_CITADEL_ENABLED',
    'ELFURA_MULTIMOVIES_ENABLED',
    'ELFURA_NXSHA_ENABLED',
    'ELFURA_VIDLY_ENABLED',
    'ELFURA_ANIMESALT_ENABLED',
    'ELFURA_PROVIDER_POOL_ENABLED',
    'ELFURA_ANIXO_ENABLED',
  ]) process.env[flag] = '0';
  process.env.ELFURA_RESOLVE_BUDGET_MS = '12000';
  process.env.ELFURA_RESOLVER_URL = '';
  process.env.ELFURA_RESOLVER_ALLOW_LOCAL = '1';
  process.env.OPENSUBTITLES_ENABLED = '0';
  process.env.RELAY_MODE = 'full';
  process.env.RESOLVE_TIMEOUT_MS = '10000';
  process.env.TMDB_TIMEOUT_MS = '7000';
  process.env.ELFURA_SECRET = 'moviebox-research-only-not-a-production-secret';

  tempDirectory = await import('node:fs/promises').then(({ mkdtemp }) => mkdtemp(path.join(os.tmpdir(), 'elfura-moviebox-research-')));
  process.env.ROXY_DATA_DIR = tempDirectory;
  const cfg = loadBackendConfig();
  const tmdbConfig = cfg.tmdb;
  app = createBackendServer({
    ...cfg,
    isProd: false,
    requireToken: false,
    bindTokenIp: false,
    rateLimitPerMin: 1000,
    relayMode: 'full',
  });
  const candidateCases = new Map();
  const researchAdapter = makeResearchAdapter(candidateCases);
  app.registry.adapters.push(researchAdapter);
  report.testOnlyAdapterInjected = true;
  report.runtimeSourceIds = app.registry.listPublicSources().map((source) => source.id);
  assert.deepEqual(approvedSourceIds(), expectedProductionSourceIds, 'temporary test adapter changed the production manifest');

  const relayTraffic = [];
  const browserTraffic = [];
  const activeCaseKey = { value: 'setup' };
  installRelayObserver(app.server, relayTraffic, activeCaseKey);
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const address = app.server.address();
  assert(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;

  const { chromium } = await import('playwright-core');
  const chromiumModule = await import('@sparticuz/chromium');
  const chromiumBinary = chromiumModule.default ?? chromiumModule;
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
    headless: true,
  });

  const [guestResult, mobileGuestResult] = await Promise.all([
    attemptRequest(obtainGuestToken),
    attemptRequest(obtainMobileGuestToken),
  ]);
  const guestToken = guestResult.token || '';
  const mobileToken = mobileGuestResult.token || '';
  report.guestTokenStatus = guestResult.status;
  report.guestTokenIssued = Boolean(guestToken);
  report.mobileVisitorStatus = mobileGuestResult.status;
  report.mobileVisitorTokenIssued = Boolean(mobileToken);
  report.mobileVisitorApiCode = Number.isFinite(Number(mobileGuestResult.json?.code)) ? Number(mobileGuestResult.json.code) : null;
  report.mobileVisitorApiMessage = apiMessageKind(mobileGuestResult.json);
  report.mobileApiHostIndex = Number.isInteger(mobileGuestResult.hostIndex) ? mobileGuestResult.hostIndex : null;
  report.mobileVisitorError = mobileGuestResult.error || '';
  const domain = guestToken
    ? await attemptRequest(() => apiRequest('/media-player/get-domain', { headers: apiHeaders(guestToken) }))
    : { status: 0, json: null, error: '' };
  const discoveredOrigin = normalizePlayerDomain(domain.json);
  report.playerDomainStatus = domain.status;
  report.playerDomainApiCode = Number.isFinite(Number(domain.json?.code)) ? Number(domain.json.code) : null;
  report.playerDomainApiMessage = apiMessageKind(domain.json);
  report.playerDomainUsable = Boolean(discoveredOrigin);
  const playerOrigin = discoveredOrigin || API_SITE;

  const context = {
    cfg: app.cfg,
    tmdbConfig,
    guestToken,
    mobileToken,
    playerOrigin,
    candidateCases,
    activeCaseKey,
    base,
    browser,
    relayTraffic,
    browserTraffic,
  };
  for (const sample of samples) {
    const row = await inspectSample(sample, context);
    report.cases.push(row);
    const directBytes = row.directCandidates.filter((candidate) => candidate.mediaBytesAccessible).length;
    const directSignedBt = row.directCandidates.filter((candidate) => candidate.signedBtUrl && candidate.mediaBytesAccessible).length;
    const orionRateLimited = Number(Boolean(row.vidstuckOrion.tokenRateLimit?.limited)) + Number(Boolean(row.vidstuckOrion.serverRateLimit?.limited));
    console.log(
      `[vidstuck-orion-research] ${row.type}/${row.tmdbId}` +
      `${row.type === 'tv' ? `/${row.season}/${row.episode}` : ''}: ` +
      `requests=${row.vidstuckOrion.requestCount} token=${row.vidstuckOrion.tokenStatus} ` +
      `orion=${row.vidstuckOrion.serverStatus} links=${row.vidstuckOrion.linkCount} ` +
      `candidates=${row.vidstuckOrion.candidateCount} candidate-probes=${row.vidstuckOrion.directCandidateProbeCount} ` +
      `bytes=${row.vidstuckOrion.mediaBytesAccessible} rate-limited=${orionRateLimited} ` +
      `error=${row.vidstuckOrion.error || 'none'}`,
    );
    console.log(
      `[moviebox-research] ${row.type}/${row.tmdbId}` +
      `${row.type === 'tv' ? `/${row.season}/${row.episode}` : ''}: ` +
      `tmdb=${row.tmdbMetadata} search=${row.searchStatus}/${row.searchResultCount} ` +
      `match=${row.identityMatch}@${row.identitySource} mobile=${row.mobile.searchStatus}/${row.mobile.identityMatch} ` +
      `play=${row.playStatus}/${row.playCandidateCount} download=${row.downloadStatus}/${row.downloadCandidateCount} ` +
      `signed-bt=${row.signedBtCandidateCount}/${directSignedBt} direct-bytes=${directBytes}/${row.directCandidates.length} ` +
      `registry=${row.resolver.httpStatus}/${row.resolver.testSourceOption} ` +
      `relay=${row.relay?.status ?? 0}/${row.gates.relay} ` +
      `browser=${row.browser?.decoded ?? false}/seek:${row.browser?.seekReached ?? false}/audio:${row.browser?.audioRms ?? 'na'} ` +
      `${row.elapsedMs}ms`,
    );
  }

  const movie = report.cases.find((row) => row.type === 'movie');
  const tv = report.cases.find((row) => row.type === 'tv');
  report.gates.movieDiscovery = !!movie?.gates.discovery;
  report.gates.tvEpisodeDiscovery = !!tv?.gates.discovery;
  report.gates.signedCdnUrls = report.cases.length === 2 && report.cases.every((row) => row.gates.signedCdnUrl);
  report.gates.directMediaBytes = report.cases.length === 2 && report.cases.every((row) => row.gates.mediaBytes);
  report.gates.elfuraRegistry = report.cases.length === 2 && report.cases.every((row) => row.gates.registry);
  report.gates.elfuraRelay = report.cases.length === 2 && report.cases.every((row) => row.gates.relay);
  report.gates.browserPlayback = report.cases.length === 2 && report.cases.every((row) => row.gates.browser);
  report.gates.runtimeWithinTolerance = report.cases.length === 2 && report.cases.every((row) => row.gates.runtime);
  report.vidstuckOrionRateLimitCount = report.cases.reduce((sum, row) =>
    sum + Number(Boolean(row.vidstuckOrion.tokenRateLimit?.limited)) + Number(Boolean(row.vidstuckOrion.serverRateLimit?.limited)), 0);
  report.gates.passed = report.cases.length === 2 && report.cases.every((row) => row.gates.passed) &&
    report.productionManifestUnchanged;
  report.relayTrafficCounts = {
    requests: relayTraffic.length,
    successful: relayTraffic.filter((row) => row.status >= 200 && row.status < 300).length,
    failures: relayTraffic.filter((row) => row.status < 200 || row.status >= 300).length,
  };
  report.browserTrafficCounts = {
    playbackRequests: browserTraffic.reduce((sum, row) => sum + row.apiStatuses.length, 0),
    relayResponses: browserTraffic.reduce((sum, row) => sum + row.relayResponses, 0),
  };
  if (!report.gates.passed) throw new Error('movie-and-tv-full-qualification-gate-not-met');
} catch (error) {
  fatalError = error;
  report.failure = safeErrorName(error);
  console.error(`[moviebox-research] qualification failed: ${report.failure}`);
} finally {
  await browser?.close().catch(() => {});
  if (app?.server?.listening) {
    app.server.closeAllConnections?.();
    await new Promise((resolve) => app.server.close(() => resolve()));
  }
  if (tempDirectory) {
    await import('node:fs/promises').then(({ rm }) => rm(tempDirectory, { recursive: true, force: true })).catch(() => {});
  }
  try {
    const filename = await writeReport();
    console.log(`[moviebox-research] sanitized report saved: ${filename}`);
  } catch (error) {
    console.error(`[moviebox-research] report-write-failed: ${safeErrorName(error)}`);
    if (!fatalError) fatalError = error;
  }
}

if (fatalError) process.exitCode = 1;
