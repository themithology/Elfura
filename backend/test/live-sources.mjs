/**
 * Live active-source acceptance audit (GitHub Actions/manual only).
 *
 * Runs against real upstreams through the real uniform backend and relay.
 * Never prints upstream URLs, headers, signed tickets, or provider identifiers.
 * Every requested source must yield at least one recognizable media option;
 * all candidates are checked and denied alternatives are reported. Set
 * AUDIT_REQUIRE_ALL_OPTIONS=1 to make every candidate failure fatal. Language
 * metadata is not audible-language verification.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import { createBackendServer } from '../../dist/backend/index.js';
import { createMultimoviesAdapter, multimoviesCandidates } from '../../dist/backend/sources/multimovies.js';
import { getStreams as getProviderStreams } from '../../dist/backend/sources/multimovies-provider.js';
import { approvedSourceIds } from '../../dist/backend/sources/index.js';
import { exactServerIdentity } from './multimovies-research-utils.mjs';
import { openStreamTicket, sealStreamTicket } from '../../dist/backend/security.js';

const AUDIT_LANG = process.env.AUDIT_LANG || '';
const EXPECT_LANG = process.env.AUDIT_EXPECT_LANG || '';
const TMDB_ID = process.env.AUDIT_TMDB || '65942';
const ANILIST_ID = process.env.AUDIT_ANILIST || '';
if (ANILIST_ID && !/^\d{1,12}$/.test(ANILIST_ID)) throw new Error('AUDIT_ANILIST must be a numeric AniList ID');
const TYPE = (process.env.AUDIT_TYPE || 'tv').trim().toLowerCase() === 'movie' ? 'movie' : 'tv';
const SEASON = process.env.AUDIT_SEASON || '1';
const EPISODE = process.env.AUDIT_EPISODE || '1';
const TITLE_LABEL = process.env.AUDIT_TITLE || 'Re:Zero S1E1';
const EXPECT_TITLE = process.env.AUDIT_EXPECT_TITLE || '';
// Default live checks cover only the two registered production sources.
const QUALIFIED_SOURCE_IDS = ['source-3', 'source-9'];
const AUDIT_SOURCES = (process.env.AUDIT_SOURCES || QUALIFIED_SOURCE_IDS.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const allowedAuditIds = new Set([...approvedSourceIds(), 'combined']);
const unapprovedAuditIds = AUDIT_SOURCES.filter((id) => !allowedAuditIds.has(id));
if (unapprovedAuditIds.length) {
  throw new Error(`AUDIT_SOURCES contains IDs outside the active source manifest: ${unapprovedAuditIds.join(', ')}`);
}
/** Hard speed budget for one /api/v1/playback resolution (0 = disabled). */
const MAX_RESOLVE_MS = Math.max(0, Number(process.env.AUDIT_MAX_RESOLVE_MS || 0));
/** Fail unless at least one advertised option carries real multi-language evidence. */
const REQUIRE_MULTI_LANG = process.env.AUDIT_REQUIRE_MULTI_LANG === '1';
const REQUIRE_ALL_OPTIONS = process.env.AUDIT_REQUIRE_ALL_OPTIONS === '1';
const REQUIRE_EXACT_SOURCE2_IDENTITY = process.env.AUDIT_REQUIRE_EXACT_SOURCE2_IDENTITY === '1';
if (REQUIRE_EXACT_SOURCE2_IDENTITY &&
    !AUDIT_SOURCES.includes('source-2') && !AUDIT_SOURCES.includes('combined')) {
  throw new Error('exact Source 2 identity qualification requires AUDIT_SOURCES=source-2 or combined');
}
if (REQUIRE_EXACT_SOURCE2_IDENTITY && !EXPECT_TITLE.trim()) {
  throw new Error('exact Source 2 identity qualification requires AUDIT_EXPECT_TITLE');
}
const REQUEST_TIMEOUT_MS = 20_000;
const browserHeaders = {
  Origin: 'https://audit.elfura.invalid',
  'Sec-Fetch-Site': 'same-origin',
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
};

const auditSecret = crypto.createHash('sha256').update('rezero-live-audit-only').digest();
let source2ExactIdentityAttempts = 0;
let source2ExactIdentityResponses = 0;
let source2ExactIdentityObservations = [];
let source2ExactTitleSearchResults = 0;
let source2TitleIdentityVerified = false;
let source2ReturnedTitle = '';
const source2Trace = {
  requestsByEndpoint: {},
  responsesByEndpointStatus: {},
  providerMeta: null,
  providerStreamCount: null,
  normalizedCandidateCount: null,
  rejectedCandidates: {},
  searchResponses: [],
  vidboltResponses: [],
  providerError: null,
};
const source2LateHydration = {
  initialSourceIds: [],
  initialPendingSources: [],
  polls: [],
  foundOnPoll: null,
  finalPendingSources: [],
  waitMs: 0,
};
const resolutionSummaries = [];
const source2IdentityCase = {
  type: TYPE,
  tmdbId: TMDB_ID,
  season: Number(SEASON),
  episode: Number(EPISODE),
};

function source2EndpointCategory(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes('multimovies')) return 'catalogue';
    if (host.includes('moviesnexus')) return 'nexus';
    if (host.includes('vidrift')) return 'vidrift';
    if (host.includes('vidout')) return 'vidout';
    if (host.includes('filmu') || host.includes('vidly')) return 'filmu';
    if (host.includes('vidbolt')) return 'vidbolt';
    return 'other';
  } catch {
    return 'invalid';
  }
}

function incrementCounter(bucket, key) {
  bucket[key] = (bucket[key] || 0) + 1;
}

function source2TraceSnapshot() {
  return {
    requestsByEndpoint: { ...source2Trace.requestsByEndpoint },
    responsesByEndpointStatus: { ...source2Trace.responsesByEndpointStatus },
    providerMeta: source2Trace.providerMeta,
    providerStreamCount: source2Trace.providerStreamCount,
    normalizedCandidateCount: source2Trace.normalizedCandidateCount,
    rejectedCandidates: { ...source2Trace.rejectedCandidates },
    searchResponses: source2Trace.searchResponses.map((entry) => ({ ...entry })),
    vidboltResponses: source2Trace.vidboltResponses.map((entry) => ({ ...entry })),
    providerError: source2Trace.providerError,
    exactIdAttempts: source2ExactIdentityAttempts,
    exactIdResponses: source2ExactIdentityResponses,
    exactIdObservations: source2ExactIdentityObservations.map(entry => ({ ...entry })),
    exactTitleSearchResults: source2ExactTitleSearchResults,
  };
}

async function collectSource2ResolverDiagnostic() {
  const originalAdapters = app.registry.adapters;
  const source2Adapter = originalAdapters.find((adapter) => adapter.id === 'source-2');
  if (!source2Adapter) return { error: 'Source 2 adapter missing' };
  try {
    // The diagnostics API accepts all configured sources, so isolate this
    // failure probe to Source 2 while preserving the exact production adapter.
    app.registry.adapters = [source2Adapter];
    const diagnosis = await app.registry.diagnosePlayback(source2IdentityCase);
    const adapter = diagnosis.adapters.find((row) => row.id === 'source-2');
    return {
      adapter: adapter ? {
        ms: adapter.ms,
        raw: adapter.raw,
        retained: adapter.retained,
        manifestReachable: adapter.manifestReachable,
        manifestMultiAudio: adapter.manifestMultiAudio,
        types: adapter.types,
        error: adapter.error,
        options: adapter.options?.slice(0, 5),
      } : null,
      lanes: diagnosis.lanes.filter((lane) => lane.adapter === 'source-2').map((lane) => ({
        lane: lane.lane,
        ok: lane.ok,
        ms: lane.ms,
        status: lane.status,
        candidateCount: lane.candidateCount,
        rejected: lane.rejected,
      })).slice(0, 5),
      playbackChecks: diagnosis.playbackChecks.filter((check) => check.sourceId === 'source-2').map((check) => ({
        type: check.type,
        claimedAudio: check.claimedAudio,
        check: check.check,
      })).slice(0, 5),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.name : 'Error' };
  } finally {
    app.registry.adapters = originalAdapters;
  }
}
const app = createBackendServer({
  host: '127.0.0.1',
  port: 0,
  isProd: true,
  secret: auditSecret,
  allowedOrigins: ['https://audit.elfura.invalid'],
  requireToken: false,
  bindTokenIp: false,
  resolveTimeoutMs: 20_000,
  rateLimitPerMin: 1000,
});
if (AUDIT_SOURCES.includes('source-2') || AUDIT_SOURCES.includes('combined')) {
  const adapterIndex = app.registry.adapters.findIndex((adapter) => adapter.id === 'source-2');
  if (adapterIndex < 0) throw new Error('Source 2 is missing from the production registry');
  // Replace only instrumentation hooks. Transport remains the production
  // guarded egress; diagnostics retain endpoint classes/statuses and counts,
  // never full URLs, headers, tickets, or response bodies.
  app.registry.adapters[adapterIndex] = createMultimoviesAdapter({
    getStreams: async (meta, options) => {
      source2Trace.providerMeta = {
        type: meta.type,
        tmdbId: meta.tmdbId,
        title: String(meta.title || '').slice(0, 100),
        original: String(meta.original || '').slice(0, 100),
        year: meta.year,
        ...(meta.type === 'tv' ? { season: meta.season, episode: meta.episode, absEpisode: meta.absEpisode } : {}),
      };
      try {
        const observedFetch = async (input, init) => {
          const rawUrl = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
          // The production fetch follows public redirects. Attribute a successful
          // final response to the exact-ID extractor URL that initiated that chain;
          // matching only the final URL misses extractors that redirect to media URLs.
          const exactIdentityRequest = exactServerIdentity(rawUrl, source2IdentityCase);
          const exactIdentityEndpoint = exactIdentityRequest ? source2EndpointCategory(rawUrl) : '';
          if (exactIdentityRequest) source2ExactIdentityAttempts += 1;
          let response;
          try {
            response = await options.fetchImpl(input, init);
          } catch (error) {
            if (exactIdentityRequest && source2ExactIdentityObservations.length < 24) {
              source2ExactIdentityObservations.push({
                endpoint: exactIdentityEndpoint,
                method: String(init?.method || 'GET').toUpperCase(),
                status: null,
                error: error instanceof Error ? error.name : 'Error',
              });
            }
            throw error;
          }
          if (exactIdentityRequest) {
            const success = response.status >= 200 && response.status < 300;
            if (success) source2ExactIdentityResponses += 1;
            source2ExactIdentityObservations.push({
              endpoint: exactIdentityEndpoint,
              method: String(init?.method || 'GET').toUpperCase(),
              status: response.status,
              finalEndpoint: source2EndpointCategory(response.url || rawUrl),
              redirected: (() => {
                try { return new URL(response.url || rawUrl).origin !== new URL(rawUrl).origin; }
                catch { return false; }
              })(),
            });
            if (source2ExactIdentityObservations.length > 24) {
              source2ExactIdentityObservations = source2ExactIdentityObservations.slice(-24);
            }
          }
          if (response.status >= 200 && response.status < 300) {
            try {
              const url = new URL(rawUrl);
              const endpoint = source2EndpointCategory(rawUrl);
              if (endpoint === 'catalogue' && url.pathname.endsWith('/api/search')) {
                const data = await response.clone().json();
                const movies = Array.isArray(data.movies) ? data.movies : [];
                const tvShows = Array.isArray(data.tv_shows) ? data.tv_shows : [];
                const results = Array.isArray(data.results) ? data.results : [];
                const rows = [...movies, ...tvShows, ...results];
                const expectedTitle = normalizedTitle(source2Trace.providerMeta?.title);
                const expectedType = String(source2Trace.providerMeta?.type || '').toLowerCase();
                const expectedYear = String(source2Trace.providerMeta?.year || '').slice(0, 4);
                const exactTitleMatchCount = rows.filter(row => {
                  const titleMatches = expectedTitle && normalizedTitle(row?.title || row?.name) === expectedTitle;
                  const typeMatches = String(row?.type || '').toLowerCase() === expectedType;
                  const year = String(row?.year || row?.releaseDate || '').slice(0, 4);
                  return titleMatches && typeMatches && (!expectedYear || year === expectedYear);
                }).length;
                if (exactTitleMatchCount) source2ExactTitleSearchResults += 1;
                if (source2Trace.searchResponses.length < 4) source2Trace.searchResponses.push({
                  query: String(url.searchParams.get('q') || '').slice(0, 80),
                  status: response.status,
                  responseKeys: Object.keys(data).sort().slice(0, 12),
                  counts: { movies: movies.length, tvShows: tvShows.length, results: results.length },
                  exactTitleMatchCount,
                  samples: rows.slice(0, 5).map((row) => ({
                    keys: Object.keys(row || {}).sort().slice(0, 12),
                    title: String(row?.title || row?.name || '').slice(0, 80),
                    type: String(row?.type || '').slice(0, 24),
                    year: String(row?.year || '').slice(0, 8),
                    hasUrl: typeof row?.url === 'string',
                  })),
                });
              } else if (endpoint === 'vidbolt' && /\/api\/resolve\b/.test(url.pathname) && source2Trace.vidboltResponses.length < 3) {
                const data = await response.clone().json();
                const sources = Array.isArray(data?.stream?.sources) ? data.stream.sources : [];
                source2Trace.vidboltResponses.push({
                  responseKeys: Object.keys(data || {}).sort().slice(0, 12),
                  streamKeys: Object.keys(data?.stream || {}).sort().slice(0, 12),
                  sourceCount: sources.length,
                  sources: sources.slice(0, 5).map((row) => ({
                    keys: Object.keys(row || {}).sort().slice(0, 12),
                    kind: String(row?.kind || '').slice(0, 24),
                    type: String(row?.type || '').slice(0, 24),
                    hasUrl: typeof row?.url === 'string',
                    language: String(row?.language || '').slice(0, 32),
                  })),
                });
              }
            } catch {
              // The live report stores only bounded schema/identity hints, never raw bodies.
            }
          }
          return response;
        };
        const streams = await getProviderStreams(meta, { ...options, fetchImpl: observedFetch });
        source2Trace.providerStreamCount = Array.isArray(streams) ? streams.length : 0;
        const parsed = multimoviesCandidates(streams);
        source2Trace.normalizedCandidateCount = parsed.candidates.length;
        source2Trace.rejectedCandidates = parsed.rejected;
        return streams;
      } catch (error) {
        source2Trace.providerError = error instanceof Error ? error.name : 'Error';
        throw error;
      }
    },
    onRequest: (url) => {
      incrementCounter(source2Trace.requestsByEndpoint, source2EndpointCategory(url));
    },
    onResponse: (url, _method, status) => {
      const endpoint = source2EndpointCategory(url);
      incrementCounter(source2Trace.responsesByEndpointStatus, `${endpoint}:${status}`);
    },
  });
}
const { server } = app;

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert(address && typeof address === 'object');
const apiBase = `http://127.0.0.1:${address.port}`;

function assertLocalRelayUrl(rawUrl) {
  const url = new URL(rawUrl, apiBase);
  if (REQUIRE_EXACT_SOURCE2_IDENTITY &&
      (url.origin !== apiBase || url.pathname !== '/api/v1/stream' || !url.searchParams.has('t'))) {
    throw new Error('Source 2 media reference escaped the sealed local relay');
  }
  return url.toString();
}

function xmlUnescape(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function normalizedTitle(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function fetchWithTimeout(url, init = {}) {
  return fetch(url, {
    ...init,
    headers: { ...browserHeaders, ...(init.headers || {}) },
    redirect: REQUIRE_EXACT_SOURCE2_IDENTITY ? 'error' : 'follow',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

const TRANSIENT_HTTP = new Set([429, 502, 503, 504]);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchManifest(url, attempt = 0) {
  url = assertLocalRelayUrl(url);
  const res = await fetchWithTimeout(url);
  const text = await res.text();
  if (!res.ok && TRANSIENT_HTTP.has(res.status) && attempt < 1) {
    await delay(1500);
    return fetchManifest(url, attempt + 1);
  }
  if (!res.ok) {
    let relayError = '';
    try { relayError = String(JSON.parse(text)?.error ?? ''); } catch { /* upstream bodies are never logged */ }
    const message = relayError === `upstream responded ${res.status}`
      ? `upstream manifest HTTP ${res.status}`
      : relayError === 'invalid or expired stream ticket'
        ? `relay ticket rejected HTTP ${res.status}`
        : relayError === 'blocked unsafe redirect'
          ? `relay blocked upstream redirect HTTP ${res.status}`
          : `manifest HTTP ${res.status}`;
    const error = new Error(message);
    error.relayUrl = url;
    throw error;
  }
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) throw new Error('manifest returned HTML');
  return text;
}

async function fetchMediaBytes(url, attempt = 0) {
  url = assertLocalRelayUrl(url);
  const res = await fetchWithTimeout(url, { headers: { Range: 'bytes=0-1023' } });
  if (!(res.status === 200 || res.status === 206) && TRANSIENT_HTTP.has(res.status) && attempt < 1) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    await delay(1500);
    return fetchMediaBytes(url, attempt + 1);
  }
  if (!(res.status === 200 || res.status === 206)) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw new Error(`media HTTP ${res.status}`);
  }
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  if (
    contentType.includes('text/html') ||
    contentType.includes('application/json') ||
    contentType.includes('application/xml') ||
    contentType.includes('text/xml')
  ) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw new Error(`media returned ${contentType || 'text'} instead of bytes`);
  }
  if (!res.body) throw new Error('media body was empty');
  const reader = res.body.getReader();
  const first = await reader.read();
  try { await reader.cancel(); } catch { /* ignore */ }
  if (first.done || !first.value?.byteLength) throw new Error('media body was empty');
  const prefix = Buffer.from(first.value).subarray(0, 256).toString('utf8');
  if (/NoSuchKey|AccessDenied|<!doctype\s+html|<html\b/i.test(prefix)) {
    throw new Error('media returned an upstream error document');
  }
  const bytes = Buffer.from(first.value);
  const box = bytes.subarray(4, 8).toString('ascii');
  const recognizable = bytes[0] === 0x47 || ['ftyp', 'styp', 'moof', 'mdat', 'sidx'].includes(box) || bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (!recognizable) throw new Error('unrecognized media bytes');
  return { status: res.status, bytes: first.value.byteLength };
}

function hlsAudioRefs(text) {
  const refs = [];
  for (const line of text.split(/\r?\n/)) {
    if (!/^#EXT-X-MEDIA:/i.test(line.trim()) || !/TYPE=AUDIO\b/i.test(line)) continue;
    const uri = line.match(/\bURI="([^"]+)"/i)?.[1];
    if (uri) refs.push(uri);
  }
  return [...new Set(refs)];
}

function hlsFirstVariantRef(text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^#EXT-X-STREAM-INF\b/i.test(lines[i].trim())) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (!candidate.startsWith('#')) return candidate;
      break;
    }
  }
  return null;
}

function hlsFirstSegmentRef(text) {
  const lines = text.split(/\r?\n/);
  let sawSegment = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#EXTINF\b/i.test(line)) {
      sawSegment = true;
      continue;
    }
    if (sawSegment && line && !line.startsWith('#')) return line;
  }
  return null;
}

function recordMediaEvidence(stats, response) {
  stats.mediaBytes += response.bytes;
  stats.mediaResponses += 1;
  stats.mediaStatuses.push(response.status);
}

async function auditHls(url, checks, depth = 0, stats = { audioTracks: 0, mediaBytes: 0, mediaResponses: 0, mediaStatuses: [], audioPlaylistSuccesses: 0, audioPlaylistFailures: 0 }) {
  if (depth > 3) throw new Error('HLS playlist nesting exceeded safe depth');
  const text = await fetchManifest(url);
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('invalid HLS manifest');

  const variant = hlsFirstVariantRef(text);
  const audioRefs = hlsAudioRefs(text);
  if (depth === 0) stats.audioTracks = Math.max(stats.audioTracks, audioRefs.length);
  if (variant || audioRefs.length) {
    const childRefs = [...new Set([variant, ...audioRefs].filter(Boolean))];
    for (const ref of childRefs) {
      const childUrl = new URL(ref, url).toString();
      const isAudio = depth === 0 && audioRefs.includes(ref);
      try {
        await auditHls(childUrl, checks, depth + 1, stats);
        if (isAudio) stats.audioPlaylistSuccesses += 1;
      } catch (error) {
        if (isAudio && REQUIRE_EXACT_SOURCE2_IDENTITY) {
          stats.audioPlaylistFailures += 1;
          checks.push('audio-playlist-failed');
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        const wrapped = new Error(`${isAudio ? 'audio playlist' : 'variant playlist'}: ${message}`);
        if (error && typeof error === 'object' && 'relayUrl' in error) wrapped.relayUrl = error.relayUrl;
        throw wrapped;
      }
      checks.push(isAudio ? 'audio-playlist+segment' : 'variant+segment');
    }
    if (depth === 0 && audioRefs.length > 0 && REQUIRE_EXACT_SOURCE2_IDENTITY &&
        stats.audioPlaylistSuccesses === 0) {
      throw new Error('all HLS audio renditions failed through the relay');
    }
    return;
  }

  if (!/#EXTINF\b|#EXT-X-MAP\b/i.test(text)) throw new Error('HLS leaf has no media');
  const map = text.match(/^#EXT-X-MAP:[^\n]*URI="([^"]+)"/im)?.[1];
  if (map) {
    recordMediaEvidence(stats, await fetchMediaBytes(new URL(map, url).toString()));
    checks.push('init-segment');
  }
  const segment = hlsFirstSegmentRef(text);
  if (!segment) throw new Error('HLS leaf has no segment URI');
  recordMediaEvidence(stats, await fetchMediaBytes(new URL(segment, url).toString()));
  checks.push('media-segment');
}

function firstDashRepresentationId(mpd) {
  return mpd.match(/<Representation\b[^>]*\bid="([^"]+)"/i)?.[1] || '';
}

function expandDashTemplate(template, mpd) {
  const representationId = firstDashRepresentationId(mpd);
  const bandwidth = mpd.match(/<Representation\b[^>]*\bbandwidth="(\d+)"/i)?.[1] || '0';
  const startNumber = Number(
    mpd.match(/<SegmentTemplate\b[^>]*\bstartNumber="(\d+)"/i)?.[1] || 1,
  );
  return xmlUnescape(template)
    .replace(/\$\$/g, '\u0000')
    .replace(/\$RepresentationID\$/g, representationId)
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_m, width) =>
      width ? String(startNumber).padStart(Number(width), '0') : String(startNumber),
    )
    .replace(/\$Time\$/g, '0')
    .replace(/\$Bandwidth\$/g, bandwidth)
    .replace(/\u0000/g, '$');
}

async function auditDash(url, checks, stats = { audioTracks: 0, mediaBytes: 0, mediaResponses: 0, mediaStatuses: [], audioPlaylistSuccesses: 0, audioPlaylistFailures: 0 }) {
  const mpd = await fetchManifest(url);
  if (!mpd.trimStart().includes('<MPD')) throw new Error('invalid DASH manifest');
  const audioSets = mpd.match(/<AdaptationSet\b[^>]*?(?:contentType|mimeType)="[^"]*audio[^"]*"[^>]*>/gi) || [];
  stats.audioTracks = Math.max(stats.audioTracks, audioSets.length);

  const template = mpd.match(/<SegmentTemplate\b[^>]*\bmedia="([^"]+)"/i)?.[1];
  if (template) {
    const expanded = expandDashTemplate(template, mpd);
    if (expanded.includes('$')) throw new Error('unsupported DASH template placeholder');
    recordMediaEvidence(stats, await fetchMediaBytes(new URL(expanded, url).toString()));
    checks.push('dash-template-segment');
    return;
  }

  const segmentUrl = mpd.match(/<SegmentURL\b[^>]*\bmedia="([^"]+)"/i)?.[1];
  if (segmentUrl) {
    recordMediaEvidence(stats, await fetchMediaBytes(new URL(xmlUnescape(segmentUrl), url).toString()));
    checks.push('dash-segment-list');
    return;
  }

  // A BaseURL is only a base directory when templates/lists are present. Fetch it
  // directly only for single-file DASH representations.
  const baseUrl = mpd.match(/<BaseURL>([^<]+)<\/BaseURL>/i)?.[1];
  if (baseUrl?.trim()) {
    recordMediaEvidence(stats, await fetchMediaBytes(new URL(xmlUnescape(baseUrl.trim()), url).toString()));
    checks.push('dash-base-url');
    return;
  }

  throw new Error('DASH manifest has no testable media reference');
}

async function auditOption(option) {
  const checks = [];
  const stats = { audioTracks: 0, mediaBytes: 0, mediaResponses: 0, mediaStatuses: [], audioPlaylistSuccesses: 0, audioPlaylistFailures: 0 };
  if (option.type === 'hls') {
    await auditHls(new URL(option.url, apiBase).toString(), checks, 0, stats);
  } else if (option.type === 'dash') {
    await auditDash(new URL(option.url, apiBase).toString(), checks, stats);
  } else {
    recordMediaEvidence(stats, await fetchMediaBytes(new URL(option.url, apiBase).toString()));
    checks.push('mp4-bytes');
  }
  return { checks, ...stats };
}

const RELAY_MEDIA_BYTE_CHECKS = new Set([
  'media-segment', 'mp4-bytes', 'dash-template-segment', 'dash-segment-list', 'dash-base-url',
]);
function hasVerifiedRelayMediaBytes(checks) {
  return Array.isArray(checks) && checks.some((check) => RELAY_MEDIA_BYTE_CHECKS.has(check));
}

/**
 * If Nxsha's media host returns 403 through the real relay, compare only a few
 * non-secret Referer/Origin shapes. The report contains statuses and a playlist
 * bit only; it never emits the upstream host, URL, headers, or ticket.
 */
const nxshaHeaderProbes = new Map();
async function diagnoseNxsha403(option, optionIndex, failingRelayUrl) {
  const key = String(option.fingerprint || option.id || optionIndex);
  if (nxshaHeaderProbes.has(key)) return nxshaHeaderProbes.get(key);
  const promise = (async () => {
    try {
      const streamUrl = new URL(failingRelayUrl || option.url, apiBase);
      if (streamUrl.origin !== apiBase || streamUrl.pathname !== '/api/v1/stream') return;
      const sealed = streamUrl.searchParams.get('t') || '';
      const ticket = openStreamTicket(auditSecret, sealed);
      if (!ticket || !ticket.u) return;
      const mediaOrigin = new URL(ticket.u).origin;
      const variants = [
        ['site-referer', { Referer: 'https://nxsha.space/' }],
        ['media-referer', { Referer: `${mediaOrigin}/` }],
        ['site-origin', { Origin: 'https://nxsha.space' }],
        ['media-origin', { Origin: mediaOrigin }],
        ['site-referer+origin', { Referer: 'https://nxsha.space/', Origin: 'https://nxsha.space' }],
        ['media-referer+origin', { Referer: `${mediaOrigin}/`, Origin: mediaOrigin }],
      ];
      const outcomes = [];
      const { exp: _exp, ...unsignedTicket } = ticket;
      for (const [name, extraHeaders] of variants) {
        try {
          const probe = sealStreamTicket(auditSecret, {
            ...unsignedTicket,
            h: { ...(ticket.h || {}), ...extraHeaders },
          });
          const response = await fetchWithTimeout(`${apiBase}/api/v1/stream?t=${encodeURIComponent(probe)}`);
          const body = await response.text();
          outcomes.push(`${name}=${response.status}${body.trimStart().startsWith('#EXTM3U') ? '-playlist' : ''}`);
        } catch (error) {
          outcomes.push(`${name}=error-${error instanceof Error ? error.name : 'Error'}`);
        }
      }
      annotate('notice', 'Source3HeaderProbe', `${TITLE_LABEL} option#${optionIndex}: ${outcomes.join(', ')}`);
    } catch (error) {
      annotate('notice', 'Source3HeaderProbe', `${TITLE_LABEL} option#${optionIndex}: diagnostic failed (${error instanceof Error ? error.name : 'Error'})`);
    }
  })();
  nxshaHeaderProbes.set(key, promise);
  return promise;
}

/** Emit a GitHub Actions annotation so CI failure reasons are visible via API. */
function annotate(level, title, message) {
  const clean = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::${level} title=${title}::${clean}`);
}

function safeSourceOption(option) {
  if (!option || typeof option !== 'object') return null;
  return {
    ...(option.id ? { id: String(option.id).slice(0, 80) } : {}),
    sourceId: option.sourceId || null,
    label: String(option.label || '').slice(0, 80),
    type: option.type || null,
    quality: option.quality || 'auto',
    qualityOptions: Number.isFinite(option.qualityOptions) ? option.qualityOptions : null,
    qualityLadder: Array.isArray(option.qualityLadder) ? option.qualityLadder.slice(0, 12) : [],
    measuredAudio: option.audioLang || null,
    reportedAudio: Array.isArray(option.reportedAudioLangs) ? option.reportedAudioLangs.slice(0, 8) : [],
    availableAudio: Array.isArray(option.availableAudioLangs) ? option.availableAudioLangs.slice(0, 8) : [],
    multiAudio: option.multiAudio === true,
    livenessUnverified: option.livenessUnverified === true,
  };
}

/** Run the built-in lane/candidate diagnosis for one active adapter only.
 * Its response is intentionally URL-free: opaque keyed fingerprints, counts,
 * status/evidence, quality, and language are enough to compare all raw lanes.
 */
async function collectSourceDiagnostic(sourceId) {
  const adapters = app.registry.adapters;
  const adapter = adapters.find((row) => row.id === sourceId);
  if (!adapter) return { error: 'active-adapter-missing' };
  try {
    app.registry.adapters = [adapter];
    const result = await app.registry.diagnosePlayback({
      type: TYPE,
      tmdbId: TMDB_ID,
      season: Number(SEASON),
      episode: Number(EPISODE),
      anilistId: ANILIST_ID || undefined,
      preferredLang: AUDIT_LANG || undefined,
    });
    return {
      adapters: result.adapters,
      lanes: result.lanes,
      selected: result.selected,
      playbackChecks: result.playbackChecks,
      policy: result.policy,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.name : 'diagnostic-failed' };
  } finally {
    app.registry.adapters = adapters;
  }
}

annotate('notice', 'ElfuraAudit', `${TITLE_LABEL}: sources=${AUDIT_SOURCES.join(',')} lang=${AUDIT_LANG || '(none)'} requireAllOptions=${REQUIRE_ALL_OPTIONS}`);

async function resolveSource(sourceId) {
  const seasonQuery = TYPE === 'tv' ? `&s=${SEASON}&e=${EPISODE}` : '';
  // 'combined' = the real user path: no source filter, all enabled adapters race.
  const sourceQuery = sourceId === 'combined' ? '' : `&source=${sourceId}`;
  const anilistQuery = ANILIST_ID ? `&anilist=${encodeURIComponent(ANILIST_ID)}` : '';
  const playbackUrl = `${apiBase}/api/v1/playback?type=${TYPE}&tmdb=${TMDB_ID}${seasonQuery}${sourceQuery}${anilistQuery}${AUDIT_LANG ? `&lang=${encodeURIComponent(AUDIT_LANG)}` : ''}`;
  const t0 = performance.now();
  const res = await fetchWithTimeout(playbackUrl);
  const resolveMs = Math.round(performance.now() - t0);
  let payload = await res.json().catch(() => ({}));
  const payloadHasSources = (value) => Boolean(value?.ok && Array.isArray(value.sources));
  let usablePayload = res.ok && payloadHasSources(payload);
  let options = usablePayload ? [...payload.sources] : [];
  const initialOptionCount = options.length;
  const needsSource2Check = REQUIRE_EXACT_SOURCE2_IDENTITY && (sourceId === 'source-2' || sourceId === 'combined');
  const emptyInitialWave = sourceId === 'combined' && needsSource2Check && res.status === 404 &&
    payload?.error === 'no playable streams available for this title';
  source2LateHydration.initialSourceIds = options.map((option) => option.sourceId).filter(Boolean);
  source2LateHydration.initialPendingSources = Array.isArray(payload?.pendingSources) ? [...payload.pendingSources] : [];
  source2LateHydration.finalPendingSources = [...source2LateHydration.initialPendingSources];

  // Match the player: an empty first response checks the current wave at 700,
  // 1600, and 2200 ms; a usable response polls partial waves at the same bounded
  // intervals used by scheduleLateSourceHydration, including retryMissing.
  if (sourceId === 'combined' && needsSource2Check && !options.some((option) => option.sourceId === 'source-2') &&
      (emptyInitialWave || (usablePayload && (payload.waveUpdates || source2LateHydration.finalPendingSources.includes('source-2'))))) {
    const delays = emptyInitialWave ? [700, 1_600, 2_200] : [1_200, 2_600, 5_000, 4_500, 5_000];
    let lastLateStatus = 0;
    let ranPartialPlayerPolling = !emptyInitialWave;
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      const delayMs = delays[attempt];
      await delay(delayMs);
      source2LateHydration.waitMs += delayMs;
      const lateUrl = new URL(playbackUrl);
      lateUrl.searchParams.set('late', '1');
      if (!emptyInitialWave && attempt >= 2) lateUrl.searchParams.set('retryMissing', '1');
      let lateStatus = 0;
      let lateOptions = [];
      let pending = [];
      try {
        const lateResponse = await fetchWithTimeout(lateUrl.toString());
        lateStatus = lateResponse.status;
        lastLateStatus = lateStatus;
        const latePayload = await lateResponse.json().catch(() => ({}));
        if (lateResponse.ok && payloadHasSources(latePayload)) {
          usablePayload = true;
          payload = latePayload;
          lateOptions = latePayload.sources;
          const seen = new Set(options.map((option) => `${option.sourceId || ''}:${option.fingerprint || option.id}`));
          for (const option of lateOptions) {
            const key = `${option.sourceId || ''}:${option.fingerprint || option.id}`;
            if (!seen.has(key)) {
              options.push(option);
              seen.add(key);
            }
          }
          pending = Array.isArray(latePayload.pendingSources) ? latePayload.pendingSources : [];
          source2LateHydration.finalPendingSources = [...pending];
        }
      } catch {
        lastLateStatus = lateStatus || 599;
      }
      source2LateHydration.polls.push({
        attempt: attempt + 1,
        waitMs: delayMs,
        status: lateStatus || 599,
        sourceOptionsReturned: lateOptions.length,
        source2Present: options.some((option) => option.sourceId === 'source-2'),
        pendingSources: pending,
      });
      if (options.some((option) => option.sourceId === 'source-2')) {
        source2LateHydration.foundOnPoll = attempt + 1;
        break;
      }
      if (emptyInitialWave && usablePayload && options.length) break;
    }

    // If the empty-wave retry produced some other source first, the player then
    // switches to its regular partial-wave schedule. Reproduce those polls too.
    if (emptyInitialWave && usablePayload && options.length && !options.some((option) => option.sourceId === 'source-2')) {
      ranPartialPlayerPolling = true;
      const partialDelays = [1_200, 2_600, 5_000, 4_500, 5_000];
      for (let attempt = 0; attempt < partialDelays.length; attempt += 1) {
        const delayMs = partialDelays[attempt];
        await delay(delayMs);
        source2LateHydration.waitMs += delayMs;
        const lateUrl = new URL(playbackUrl);
        lateUrl.searchParams.set('late', '1');
        if (attempt >= 2) lateUrl.searchParams.set('retryMissing', '1');
        let lateStatus = 0;
        let lateOptions = [];
        let pending = [];
        try {
          const lateResponse = await fetchWithTimeout(lateUrl.toString());
          lateStatus = lateResponse.status;
          lastLateStatus = lateStatus;
          const latePayload = await lateResponse.json().catch(() => ({}));
          if (lateResponse.ok && payloadHasSources(latePayload)) {
            payload = latePayload;
            lateOptions = latePayload.sources;
            const seen = new Set(options.map((option) => `${option.sourceId || ''}:${option.fingerprint || option.id}`));
            for (const option of lateOptions) {
              const key = `${option.sourceId || ''}:${option.fingerprint || option.id}`;
              if (!seen.has(key)) {
                options.push(option);
                seen.add(key);
              }
            }
            pending = Array.isArray(latePayload.pendingSources) ? latePayload.pendingSources : [];
            source2LateHydration.finalPendingSources = [...pending];
          }
        } catch {
          lastLateStatus = lateStatus || 599;
        }
        source2LateHydration.polls.push({
          attempt: `partial-${attempt + 1}`,
          waitMs: delayMs,
          status: lateStatus || 599,
          sourceOptionsReturned: lateOptions.length,
          source2Present: options.some((option) => option.sourceId === 'source-2'),
          pendingSources: pending,
        });
        if (options.some((option) => option.sourceId === 'source-2')) {
          source2LateHydration.foundOnPoll = `partial-${attempt + 1}`;
          break;
        }
      }
    }

    // The browser performs one fresh full resolve only if its final late-wave
    // request failed. Keep this bounded recovery in the live qualification too.
    if (ranPartialPlayerPolling && !options.some((option) => option.sourceId === 'source-2') && lastLateStatus >= 400) {
      try {
        const fallbackResponse = await fetchWithTimeout(playbackUrl);
        const fallbackPayload = await fallbackResponse.json().catch(() => ({}));
        const fallbackOptions = fallbackResponse.ok && payloadHasSources(fallbackPayload) ? fallbackPayload.sources : [];
        const seen = new Set(options.map((option) => `${option.sourceId || ''}:${option.fingerprint || option.id}`));
        for (const option of fallbackOptions) {
          const key = `${option.sourceId || ''}:${option.fingerprint || option.id}`;
          if (!seen.has(key)) {
            options.push(option);
            seen.add(key);
          }
        }
        if (fallbackOptions.length) {
          usablePayload = true;
          payload = fallbackPayload;
        }
        source2LateHydration.polls.push({
          attempt: 'fresh-fallback',
          status: fallbackResponse.status,
          sourceOptionsReturned: fallbackOptions.length,
          source2Present: options.some((option) => option.sourceId === 'source-2'),
        });
      } catch {
        source2LateHydration.polls.push({ attempt: 'fresh-fallback', status: 599, sourceOptionsReturned: 0, source2Present: false });
      }
    }
  }

  if (!usablePayload || !options.length) {
    if (needsSource2Check) {
      const firstAttempt = source2TraceSnapshot();
      const diagnosis = await collectSource2ResolverDiagnostic();
      const details = JSON.stringify({ initialStatus: res.status, lateHydration: source2LateHydration, firstAttempt, diagnosis, afterDiagnosis: source2TraceSnapshot() });
      annotate('error', 'Source2Trace', `${TITLE_LABEL}: ${details}`);
      throw new Error(`${sourceId} resolution failed (${res.status}); sanitized Source 2 trace attached`);
    }
    throw new Error(`${sourceId} resolution failed (${res.status})`);
  }
  if (needsSource2Check) {
    const media = payload.media || {};
    if (media.type !== TYPE || String(media.tmdbId || '') !== TMDB_ID ||
        (TYPE === 'tv' && (Number(media.season) !== Number(SEASON) || Number(media.episode) !== Number(EPISODE)))) {
      throw new Error('Source 2 returned mismatched TMDB type, title ID, or episode identity');
    }
    source2ReturnedTitle = String(media.title || '').slice(0, 120);
    const expectedTitle = normalizedTitle(EXPECT_TITLE);
    const returnedTitle = normalizedTitle(source2ReturnedTitle);
    if (!expectedTitle || !returnedTitle.includes(expectedTitle)) {
      throw new Error('Source 2 metadata title did not match the expected title identity');
    }
    const hasSource2 = options.some((option) => option.sourceId === 'source-2');
    const hasExactIdentityEvidence = source2ExactIdentityResponses > 0 || source2ExactTitleSearchResults > 0;
    if (!hasSource2 || !hasExactIdentityEvidence) {
      const firstAttempt = source2TraceSnapshot();
      const diagnosis = await collectSource2ResolverDiagnostic();
      const details = JSON.stringify({
        exactIdResponses: source2ExactIdentityResponses,
        exactTitleSearchResults: source2ExactTitleSearchResults,
        source2Present: hasSource2,
        lateHydration: source2LateHydration,
        firstAttempt,
        diagnosis,
        afterDiagnosis: source2TraceSnapshot(),
      });
      annotate('error', 'Source2Trace', `${TITLE_LABEL}: ${details}`);
      throw new Error(!hasSource2
        ? 'Source 2 returned no playback option after player-equivalent late hydration'
        : 'no exact title/type/year search result or successful exact-ID extractor response was observed for Source 2');
    }
    source2TitleIdentityVerified = true;
  }
  const lateWaitMs = source2LateHydration.waitMs;
  console.log(`[resolve] ${sourceId}: ${options.length} option(s) in ${resolveMs}ms` +
    `${source2LateHydration.polls.length ? ` + late-wave wait ${lateWaitMs}ms (${source2LateHydration.polls.length} poll(s))` : ''}`);
  annotate('notice', 'ElfuraResolve', `${TITLE_LABEL} ${sourceId}: ${resolveMs}ms initial, ${options.length} option(s), latePolls=${source2LateHydration.polls.length}, lateWait=${lateWaitMs}ms, multiLang=${hasMultiLangEvidence(options)}`);
  const returnedSourceIds = [...new Set(options.map((option) => option.sourceId).filter(Boolean))];
  const auditedSourceIds = AUDIT_SOURCES.filter((id) => id !== 'combined');
  const missingSourceIds = sourceId === 'combined'
    ? auditedSourceIds.filter((id) => !returnedSourceIds.includes(id))
    : options.length ? [] : [sourceId];
  const selection = {
    request: sourceId,
    initialOptions: initialOptionCount,
    totalOptions: options.length,
    primary: safeSourceOption(payload?.primary),
    returnedSourceIds,
    notReturnedSourceIds: missingSourceIds,
    pendingSourceIds: Array.isArray(payload?.pendingSources) ? payload.pendingSources.filter((id) => typeof id === 'string') : [],
    options: options.slice(0, 60).map(safeSourceOption),
  };
  resolutionSummaries.push(selection);
  console.log(`[selection] ${sourceId}: primary=${selection.primary?.sourceId || 'none'} returned=${returnedSourceIds.join(',') || 'none'} notReturned=${missingSourceIds.join(',') || 'none'} pending=${selection.pendingSourceIds.join(',') || 'none'}`);
  annotate('notice', 'ElfuraSelection', `${TITLE_LABEL} ${sourceId}: ${JSON.stringify({ primary: selection.primary, returnedSourceIds, notReturnedSourceIds: missingSourceIds, pendingSourceIds: selection.pendingSourceIds })}`);
  if (MAX_RESOLVE_MS > 0 && resolveMs > MAX_RESOLVE_MS) {
    throw new Error(`${sourceId} initial resolution too slow: ${resolveMs}ms > ${MAX_RESOLVE_MS}ms budget`);
  }
  return options;
}

function hasMultiLangEvidence(options) {
  const distinctSingle = new Set();
  for (const o of options) {
    if (Array.isArray(o.availableAudioLangs) && o.availableAudioLangs.length > 1) return true;
    if (o.multiAudio && Array.isArray(o.availableAudioLangs) && o.availableAudioLangs.length) return true;
    if (o.audioLang && o.audioLang !== 'und') distinctSingle.add(o.audioLang.split('-')[0]);
    if (Array.isArray(o.audioTracks) && o.audioTracks.length > 1) return true;
  }
  return distinctSingle.size > 1;
}

const report = [];
let failed = 0;
let candidateFailures = 0;
/** Same physical stream reappears in per-source and combined responses; audit once. */
const auditCache = new Map();
function auditOptionCached(option) {
  const key = `${option.fingerprint || option.id}:${option.type}`;
  if (!auditCache.has(key)) auditCache.set(key, auditOption(option));
  return auditCache.get(key);
}
try {
  for (const sourceId of AUDIT_SOURCES) {
    try {
      const options = await resolveSource(sourceId);
      const diagnostic = await collectSourceDiagnostic(sourceId);
      const resolutionSummary = resolutionSummaries.find((row) => row.request === sourceId);
      if (resolutionSummary) resolutionSummary.diagnostic = diagnostic;
      annotate('notice', 'ElfuraRawDiagnostic', `${TITLE_LABEL} ${sourceId}: ${JSON.stringify({
        adapters: diagnostic.adapters?.map((row) => ({ id: row.id, raw: row.raw, retained: row.retained, manifestReachable: row.manifestReachable, types: row.types, error: row.error })),
        lanes: diagnostic.lanes?.map((row) => ({ lane: row.lane, ok: row.ok, ms: row.ms, status: row.status, candidateCount: row.candidateCount, manifestReachable: row.manifestReachable, manifestFailed: row.manifestFailed, manifestUnknown: row.manifestUnknown, retainedAfterManifestCheck: row.retainedAfterManifestCheck, exclusions: row.exclusions })),
        selected: diagnostic.selected,
        playbackChecks: diagnostic.playbackChecks,
        error: diagnostic.error,
      })}`);
      console.log(`[audit] ${sourceId}: ${options.length} advertised option(s)`);
      if (EXPECT_LANG && !options.some(o => o.audioLang === EXPECT_LANG || o.availableAudioLangs?.includes(EXPECT_LANG))) throw new Error(`expected ${EXPECT_LANG} option missing`);
      let manifestAudioTracks = 0;
      let playableOptions = 0;
      let candidateFailuresForSource = 0;
      for (const option of options) {
        try {
          if (REQUIRE_EXACT_SOURCE2_IDENTITY && option.sourceId === 'source-2') {
            assertLocalRelayUrl(option.url);
          }
          const { checks, audioTracks, mediaBytes, mediaResponses, mediaStatuses, audioPlaylistSuccesses, audioPlaylistFailures } = await auditOptionCached(option);
          if (REQUIRE_EXACT_SOURCE2_IDENTITY && option.sourceId === 'source-2' &&
              (!hasVerifiedRelayMediaBytes(checks) || mediaBytes < 1 || mediaResponses < 1)) {
            throw new Error('Source 2 relay response did not contain verified media bytes');
          }
          playableOptions++;
          manifestAudioTracks = Math.max(manifestAudioTracks, audioTracks);
          report.push({ id: option.id, sourceId: option.sourceId, label: option.label, type: option.type, ok: true, checks, audioTracks, audioPlaylistSuccesses, audioPlaylistFailures, mediaBytes, mediaResponses, mediaStatuses });
          console.log(`[pass] ${option.id} ${option.label}: ${checks.join(', ')}, ${mediaResponses} media response(s), ${mediaBytes} byte(s), audio playlists ${audioPlaylistSuccesses} ok/${audioPlaylistFailures} failed`);
          annotate('notice', 'ElfuraOption', `${TITLE_LABEL} ${option.id} "${option.label}" type=${option.type} quality=${option.quality || 'auto'} audioLang=${option.audioLang || '-'} langs=[${(option.availableAudioLangs || []).join(',')}] multi=${!!option.multiAudio} manifestAudio=${audioTracks} checks=${checks.join('+')}`);
        } catch (error) {
          candidateFailures++;
          candidateFailuresForSource++;
          if (REQUIRE_ALL_OPTIONS) failed++;
          const message = error instanceof Error ? error.message : String(error);
          if (option.sourceId === 'source-3' && message.includes('upstream manifest HTTP 403')) {
            await diagnoseNxsha403(option, options.indexOf(option) + 1, error?.relayUrl);
          }
          report.push({ id: option.id, sourceId: option.sourceId, label: option.label, type: option.type, ok: false, error: message });
          console.error(`[fail] ${option.id} ${option.label}: ${message}`);
          annotate(REQUIRE_ALL_OPTIONS ? 'error' : 'warning', 'ElfuraVerify', `${TITLE_LABEL} ${option.id} ${option.label}: ${message}`);
        }
      }
      if (options.length > 0 && playableOptions === 0) {
        failed++;
        const message = `${sourceId}: none of ${options.length} advertised options returned recognizable media bytes`;
        report.push({ id: sourceId, ok: false, error: message });
        console.error(`[fail] ${message}`);
        annotate('error', 'ElfuraSource', `${TITLE_LABEL} ${message}`);
      } else if (candidateFailuresForSource > 0 && !REQUIRE_ALL_OPTIONS) {
        annotate('warning', 'ElfuraPartial', `${TITLE_LABEL} ${sourceId}: ${playableOptions}/${options.length} option(s) yielded bytes; ${candidateFailuresForSource} alternative(s) were denied`);
      }
      if (REQUIRE_EXACT_SOURCE2_IDENTITY && (sourceId === 'source-2' || sourceId === 'combined') &&
          !report.some((row) => row.ok && row.sourceId === 'source-2' && hasVerifiedRelayMediaBytes(row.checks))) {
        failed++;
        report.push({ id: sourceId, sourceId, ok: false, error: 'Source 2 did not return verified media bytes through the sealed relay' });
        console.error('[fail] Source 2 did not return verified media bytes through the sealed relay');
        annotate('error', 'Source2RelayGate', `${TITLE_LABEL}: no real Source 2 media bytes were verified through the sealed relay`);
      }
      // Multi-language gate accepts manifest-proven evidence (real audio
      // tracks fetched above), not only provider-claimed metadata fields.
      // It is enforced on the combined (real user) response when present:
      // multi-language is a catalogue-level property of the full option set,
      // not a claim every individual adapter must satisfy for every title.
      const multiLangVerified = manifestAudioTracks > 1;
      annotate('notice', 'ElfuraMultiLang', `${TITLE_LABEL} ${sourceId}: manifestAudioTracks=${manifestAudioTracks}, metadataEvidence=${hasMultiLangEvidence(options)}`);
      const gateApplies = sourceId === 'combined' || !AUDIT_SOURCES.includes('combined');
      if (REQUIRE_MULTI_LANG && gateApplies && !multiLangVerified) {
        failed++;
        report.push({ id: sourceId, ok: false, error: 'no manifest evidence of multiple audio tracks' });
        console.error(`[fail] ${sourceId}: no manifest evidence of multiple audio tracks`);
      }
    } catch (error) {
      failed++;
      const message = error instanceof Error ? error.message : String(error);
      const diagnostic = await collectSourceDiagnostic(sourceId);
      report.push({ id: sourceId, ok: false, error: message });
      const priorSummary = resolutionSummaries.find((row) => row.request === sourceId);
      if (priorSummary) priorSummary.diagnostic = diagnostic;
      else resolutionSummaries.push({ request: sourceId, status: 'error', error: message, diagnostic });
      annotate('notice', 'ElfuraRawDiagnostic', `${TITLE_LABEL} ${sourceId}: ${JSON.stringify({
        adapters: diagnostic.adapters?.map((row) => ({ id: row.id, raw: row.raw, retained: row.retained, manifestReachable: row.manifestReachable, types: row.types, error: row.error })),
        lanes: diagnostic.lanes?.map((row) => ({ lane: row.lane, ok: row.ok, ms: row.ms, status: row.status, candidateCount: row.candidateCount, manifestReachable: row.manifestReachable, manifestFailed: row.manifestFailed, manifestUnknown: row.manifestUnknown, retainedAfterManifestCheck: row.retainedAfterManifestCheck, exclusions: row.exclusions })),
        selected: diagnostic.selected,
        playbackChecks: diagnostic.playbackChecks,
        error: diagnostic.error,
      })}`);
      console.error(`[fail] ${message}`);
      annotate('error', 'ElfuraVerify', `${TITLE_LABEL} ${sourceId}: ${message}`);
    }
  }
} finally {
  server.close();
}

const source2RelayMediaRows = report.filter((row) =>
  row.ok && row.sourceId === 'source-2' && hasVerifiedRelayMediaBytes(row.checks),
);
const source2RelayMediaByteOptions = source2RelayMediaRows.length;
const source2RelayMediaBytes = source2RelayMediaRows.reduce((sum, row) => sum + (Number(row.mediaBytes) || 0), 0);
const source2RelayMediaResponses = source2RelayMediaRows.reduce((sum, row) => sum + (Number(row.mediaResponses) || 0), 0);
const source2RelayHttpStatuses = [...new Set(source2RelayMediaRows.flatMap((row) => row.mediaStatuses || []))];
const source2QualificationPassed = REQUIRE_EXACT_SOURCE2_IDENTITY &&
  source2TitleIdentityVerified && source2RelayMediaByteOptions > 0 && failed === 0;
if (REQUIRE_EXACT_SOURCE2_IDENTITY) {
  annotate('notice', 'Source2Trace', `${TITLE_LABEL}: ${JSON.stringify({ provider: source2TraceSnapshot(), lateHydration: source2LateHydration })}`);
}
const auditSummary = {
  title: TITLE_LABEL,
  type: TYPE,
  tmdb: TMDB_ID,
  ...(TYPE === 'tv' ? { season: Number(SEASON), episode: Number(EPISODE) } : {}),
  preferredLanguage: AUDIT_LANG || null,
  sources: AUDIT_SOURCES,
  resolutionSummaries,
  playableOptions: report.filter((row) => row.ok).length,
  candidateFailures,
  failedSourcesOrGates: failed,
  requireAllOptions: REQUIRE_ALL_OPTIONS,
  ...(REQUIRE_EXACT_SOURCE2_IDENTITY ? {
    source2Qualification: {
      status: source2QualificationPassed ? 'PASS' : 'FAIL',
      expectedTitle: EXPECT_TITLE,
      returnedTitle: source2ReturnedTitle,
      exactIdExtractorResponses: source2ExactIdentityResponses,
      exactTitleSearchResults: source2ExactTitleSearchResults,
      tmdbTitleIdentityVerified: source2TitleIdentityVerified,
      relayMediaByteOptions: source2RelayMediaByteOptions,
      relayMediaResponses: source2RelayMediaResponses,
      relayMediaBytes: source2RelayMediaBytes,
      relayHttpStatuses: source2RelayHttpStatuses,
      trace: source2TraceSnapshot(),
      lateHydration: source2LateHydration,
    },
  } : {}),
  report,
};
console.log('[audit-summary] ' + JSON.stringify(auditSummary));
if (process.env.AUDIT_REPORT_PATH) {
  await writeFile(process.env.AUDIT_REPORT_PATH, `${JSON.stringify(auditSummary, null, 2)}\n`, 'utf8');
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const combinedSelection = resolutionSummaries.find((row) => row.request === 'combined');
  const markdown = [
    `## Live source audit — ${TITLE_LABEL}`,
    '',
    `- Requested language: ${AUDIT_LANG || '(none)'}`,
    `- Requested sources: \`${AUDIT_SOURCES.join(', ')}\``,
    `- Combined primary: ${combinedSelection?.primary?.sourceId || 'none'}`,
    `- Combined sources returned: ${combinedSelection?.returnedSourceIds?.join(', ') || 'none'}`,
    `- Combined sources not returned: ${combinedSelection?.notReturnedSourceIds?.join(', ') || 'none'}`,
    `- Combined sources still pending: ${combinedSelection?.pendingSourceIds?.join(', ') || 'none'}`,
    `- Playable options: ${auditSummary.playableOptions}`,
    `- Candidate-level failures: ${candidateFailures}`,
    `- Source/gate failures: ${failed}`,
    `- Require every option: ${REQUIRE_ALL_OPTIONS}`,
    `- Source 2 live qualification: ${REQUIRE_EXACT_SOURCE2_IDENTITY ? (source2QualificationPassed ? 'PASS' : 'FAIL') : 'not requested'}`,
    `- Expected / returned Source 2 title: ${REQUIRE_EXACT_SOURCE2_IDENTITY ? `${EXPECT_TITLE} / ${source2ReturnedTitle || 'not observed'}` : '—'}`,
    `- Successful exact-ID extractor responses: ${REQUIRE_EXACT_SOURCE2_IDENTITY ? source2ExactIdentityResponses : '—'}`,
    `- Exact title/type/year search responses: ${REQUIRE_EXACT_SOURCE2_IDENTITY ? source2ExactTitleSearchResults : '—'}`,
    `- Source 2 relay media evidence: ${REQUIRE_EXACT_SOURCE2_IDENTITY ? `${source2RelayMediaByteOptions} option(s), ${source2RelayMediaResponses} response(s), ${source2RelayMediaBytes} bytes, HTTP ${source2RelayHttpStatuses.join(',') || 'none'}` : '—'}`,
    '',

    '<details><summary>Sanitized audit report</summary>',
    '',
    '```json',
    JSON.stringify(report, null, 2),
    '```',
    '',
    '</details>',
    '',
  ].join('\n');
  await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown, 'utf8');
}

if (failed > 0 || !report.some((row) => row.ok)) process.exitCode = 1;
