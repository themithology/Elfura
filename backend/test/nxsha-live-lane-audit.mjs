import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createNxshaAdapter, nxCandidatesDetailed, rowLanguages } from '../../dist/backend/sources/nxsha.js';
import { isPublicMediaUrl } from '../../dist/backend/security.js';
import {
  candidateEvidence,
  diagnoseCandidatePlayback,
  verifyAndFilterCandidatesDetailed,
} from '../../dist/backend/sources/liveness.js';
import { selectPlaybackCandidates } from '../../dist/backend/sources/selection.js';

// A title-spread audit: one anime sample plus Indian films and TV titles that
// exercised lanes the earlier Hollywood/anime-only surveys never queried.
const CASES = [
  { key: 'naruto-s1e1', type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
  // The API has rotated this filename row across live surveys; repeat Naruto
  // once so an absent marker in one response is not mistaken for no marker.
  { key: 'naruto-s1e1-marker-recheck', type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
  { key: 'rrr', type: 'movie', tmdbId: '579974' },
  { key: 'kalki-2898-ad', type: 'movie', tmdbId: '801688' },
  { key: 'jawan', type: 'movie', tmdbId: '872906' },
  { key: 'baahubali-2', type: 'movie', tmdbId: '350312' },
  { key: 'pathaan', type: 'movie', tmdbId: '864692' },
  { key: 'mirzapur-s1e1', type: 'tv', tmdbId: '84105', season: 1, episode: 1 },
  { key: 'sacred-games-s1e1', type: 'tv', tmdbId: '79352', season: 1, episode: 1 },
  // Popular catalog masters with widely available UHD editions. These cases
  // make real 2160p advertisements/manifest ladders visible to the audit.
  { key: 'oppenheimer', type: 'movie', tmdbId: '872585' },
  { key: 'dune-part-two', type: 'movie', tmdbId: '693134' },
  { key: 'avatar-way-of-water', type: 'movie', tmdbId: '76600' },
  { key: 'the-batman', type: 'movie', tmdbId: '414906' },
  { key: 'top-gun-maverick', type: 'movie', tmdbId: '361743' },
  { key: 'avengers-endgame', type: 'movie', tmdbId: '299534' },
  { key: 'interstellar', type: 'movie', tmdbId: '157336' },
  { key: 'inception', type: 'movie', tmdbId: '27205' },
  { key: 'john-wick-chapter-four', type: 'movie', tmdbId: '603692' },
  { key: 'spider-man-across-the-spider-verse', type: 'movie', tmdbId: '569094' },
  { key: 'mission-impossible-dead-reckoning', type: 'movie', tmdbId: '575264' },
  { key: 'dune', type: 'movie', tmdbId: '438631' },
  { key: 'blade-runner-2049', type: 'movie', tmdbId: '335984' },
];
const HASH_SECRET = process.env.ELFURA_SECRET || 'nxsha-live-lane-audit-only';
const PROBE_BATCH_SIZE = 16;
const PLAYBACK_CONCURRENCY = 4;
const MARKER_URL_PROBE_LIMIT = 4;
const NXSHA_AUDIT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const langPreference = process.env.NXSHA_AUDIT_PREFERRED_LANG || 'hi';

const auditOrigin = (process.env.ELFURA_NXSHA_ORIGIN?.trim() || 'https://nxsha.space').replace(/\/+$/, '');
function fingerprintUrl(value) {
  try {
    const normalized = new URL(value, auditOrigin).href;
    return crypto.createHmac('sha256', HASH_SECRET).update(normalized).digest('hex').slice(0, 12);
  } catch {
    return undefined;
  }
}
function fingerprint(candidate) {
  return fingerprintUrl(candidate.url);
}
function laneFingerprint(lane) {
  return crypto.createHmac('sha256', HASH_SECRET).update(`lane:${lane}`).digest('hex').slice(0, 8);
}
function markerUrlShape(rawUrl) {
  try {
    const url = new URL(rawUrl, auditOrigin);
    const extension = path.posix.extname(url.pathname).toLowerCase().slice(1);
    return {
      scheme: url.protocol.slice(0, -1),
      pathExtension: /^[a-z0-9]{1,10}$/.test(extension) ? extension : null,
      hasQuery: !!url.search,
      hasCredentials: !!(url.username || url.password),
      safePublicHttps: isPublicMediaUrl(url.href),
    };
  } catch {
    return { safePublicHttps: false, invalidUrl: true };
  }
}

function markerBytesKind(bytes) {
  if (!bytes?.length) return 'empty';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'matroska-ebml-signature';
  }
  if (bytes.length >= 8 && Buffer.from(bytes.subarray(4, 8)).toString('ascii') === 'ftyp') return 'mp4-ftyp-signature';
  const prefix = Buffer.from(bytes.subarray(0, 32)).toString('utf8').trimStart().toLowerCase();
  if (prefix.startsWith('#extm3u')) return 'hls-playlist';
  if (prefix.startsWith('<?xml') || prefix.startsWith('<mpd')) return 'dash-xml';
  if (prefix.startsWith('<!doctype html') || prefix.startsWith('<html')) return 'html';
  if (prefix.startsWith('{') || prefix.startsWith('[')) return 'json';
  return 'unknown-bytes';
}

function markerRequestHeaders(row, includeRowHeaders = true) {
  const headers = {
    'User-Agent': NXSHA_AUDIT_UA,
    Accept: '*/*',
    Range: 'bytes=0-63',
  };
  if (!includeRowHeaders || !row?.headers || typeof row.headers !== 'object') return headers;
  for (const [key, value] of Object.entries(row.headers)) {
    if (typeof value !== 'string' || !value || value.length > 2048 || value.includes('\r') || value.includes('\n')) continue;
    if (/^referer$/i.test(key)) headers.Referer = value;
    else if (/^origin$/i.test(key)) headers.Origin = value;
    else if (/^user-agent$/i.test(key)) headers['User-Agent'] = value;
  }
  return headers;
}

function validatedSiteReferer() {
  try {
    const url = new URL(auditOrigin);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !isPublicMediaUrl(url.origin)) return null;
    return `${url.origin}/`;
  } catch {
    return null;
  }
}

async function probeMarkerUrl(rawUrl, row) {
  let current;
  try {
    current = new URL(rawUrl, auditOrigin);
  } catch {
    return { status: 'invalid-url' };
  }
  if (current.protocol !== 'https:' || current.username || current.password || !isPublicMediaUrl(current.href)) {
    return { status: 'blocked-unsafe-url' };
  }

  const signal = AbortSignal.timeout(5000);
  let headers = markerRequestHeaders(row);
  const siteReferer = validatedSiteReferer();
  let refererFallbackAttempted = false;
  let refererFallbackSucceeded = false;
  let redirects = 0;
  let crossOriginRedirects = 0;
  try {
    for (let depth = 0; depth <= 3; depth++) {
      let response = await fetch(current.href, { method: 'GET', headers, redirect: 'manual', signal });
      const currentReferer = Object.entries(headers).find(([name]) => name.toLowerCase() === 'referer')?.[1];
      if (depth === 0 && response.status === 403 && siteReferer && currentReferer !== siteReferer) {
        refererFallbackAttempted = true;
        await response.body?.cancel().catch(() => {});
        const retryHeaders = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'referer'));
        retryHeaders.Referer = siteReferer;
        response = await fetch(current.href, { method: 'GET', headers: retryHeaders, redirect: 'manual', signal });
        if (response.status >= 200 && response.status < 400) headers = retryHeaders;
        refererFallbackSucceeded = response.ok;
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) return { status: 'redirect-without-location', httpStatus: response.status, redirects };
        if (depth === 3) return { status: 'redirect-limit', httpStatus: response.status, redirects };
        let next;
        try {
          next = new URL(location, current);
        } catch {
          return { status: 'invalid-redirect', httpStatus: response.status, redirects };
        }
        if (next.protocol !== 'https:' || next.username || next.password || !isPublicMediaUrl(next.href)) {
          return { status: 'blocked-unsafe-redirect', httpStatus: response.status, redirects };
        }
        if (next.origin !== current.origin) {
          crossOriginRedirects++;
          // Row-supplied headers are not forwarded to another host.
          headers = markerRequestHeaders(row, false);
        }
        redirects++;
        current = next;
        continue;
      }

      const contentTypeValue = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
      const contentTypeParts = contentTypeValue.split('/');
      const contentType = contentTypeParts.length === 2 &&
        contentTypeParts.every(part => /^[a-z0-9!#$&^_.+-]+$/.test(part))
        ? contentTypeValue.slice(0, 80) : null;
      const contentRange = response.headers.get('content-range') ?? '';
      const rangeParts = contentRange.toLowerCase().startsWith('bytes 0-') ? contentRange.slice(6).split('/') : [];
      const rangeSpan = rangeParts[0]?.split('-') ?? [];
      const rangeStartsAtZero = rangeParts.length === 2 && rangeSpan.length === 2 && rangeSpan[0] === '0' &&
        /^[0-9]+$/.test(rangeSpan[1]) && (rangeParts[1] === '*' || /^[0-9]+$/.test(rangeParts[1]));
      if (!(response.status === 200 || response.status === 206)) {
        await response.body?.cancel().catch(() => {});
        return {
          status: 'http-error', httpStatus: response.status, contentType,
          rangeHonored: false, redirects, crossOriginRedirects,
          refererFallbackAttempted, refererFallbackSucceeded,
        };
      }
      let bytes = new Uint8Array(0);
      if (response.body) {
        const reader = response.body.getReader();
        try {
          const chunk = await reader.read();
          if (chunk.value) bytes = chunk.value.subarray(0, 64);
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
      return {
        status: 'response',
        httpStatus: response.status,
        contentType,
        rangeHonored: response.status === 206 && rangeStartsAtZero,
        signature: markerBytesKind(bytes),
        signatureBytes: bytes.length,
        redirects,
        crossOriginRedirects,
        refererFallbackAttempted,
        refererFallbackSucceeded,
      };
    }
  } catch (error) {
    return {
      status: error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'network-error',
      error: error instanceof Error ? error.name.replace(/[^a-zA-Z]/g, '').slice(0, 40) : 'Error',
      redirects,
      crossOriginRedirects,
      refererFallbackAttempted,
      refererFallbackSucceeded,
    };
  }
  return { status: 'not-probed', redirects, crossOriginRedirects, refererFallbackAttempted, refererFallbackSucceeded };
}

async function testMarkerUrlProbe() {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const siteReferer = validatedSiteReferer();
  try {
    globalThis.fetch = async (_input, init = {}) => {
      requests.push(new Headers(init.headers).get('referer'));
      if (requests.length === 1) return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/html' } });
      assert.equal(new Headers(init.headers).get('referer'), siteReferer,
        'a validated provider-site Referer is used only for the initial raw-row 403 retry');
      return new Response(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3), {
        status: 206,
        headers: { 'content-type': 'video/x-matroska', 'content-range': 'bytes 0-3/100' },
      });
    };
    const probe = await probeMarkerUrl('https://cdn.fixture.example/video.mkv?token=not-a-real-token', { headers: {} });
    if (siteReferer) {
      assert.equal(requests.length, 2);
      assert.equal(requests[0], null);
      assert.equal(probe.signature, 'matroska-ebml-signature');
      assert.equal(probe.rangeHonored, true);
      assert.equal(probe.refererFallbackAttempted, true);
      assert.equal(probe.refererFallbackSucceeded, true);
    } else {
      assert.equal(requests.length, 1);
      assert.equal(probe.status, 'http-error');
    }
    assert(!JSON.stringify(probe).includes('not-a-real-token'), 'raw URL credentials never enter marker probe output');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function safeMetadataText(value) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (!text) return undefined;
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/(signature|token|api[_-]?key|expires)=([^&\s"'<>]+)/gi, '$1=[redacted]')
    .replace(/[A-Za-z0-9+/_=-]{64,}/g, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 120);
}
function unknownMetadata(row) {
  const metadata = {};
  for (const [key, value] of Object.entries(row ?? {})) {
    if (!/(?:lang|audio|label|quality|dub|sub|track)/i.test(key)) continue;
    const safe = safeMetadataText(value);
    if (safe !== undefined) metadata[key.slice(0, 40)] = safe;
    if (Object.keys(metadata).length >= 6) break;
  }
  return metadata;
}
function unknownModeClaims(row) {
  // Inspect only explicit audio/label/quality-related fields. A title, lane
  // name, or other unrelated text must never be used to infer Dub/Sub mode.
  const entries = Object.entries(row ?? {});
  const values = entries
    .filter(([key]) => /(?:lang|audio|label|quality|dub|sub|track)/i.test(key))
    .map(([, value]) => safeMetadataText(value))
    .filter(Boolean)
    .join(' ')
    .normalize('NFKC');
  const dub = /\bdub(?:bed)?\b/i.test(values) || entries.some(([key, value]) =>
    /dub/i.test(key) && value === true);
  const sub = /\b(?:sub|subbed|subtitled)\b/i.test(values) || entries.some(([key, value]) =>
    /sub/i.test(key) && value === true);
  return { dub, sub };
}
assert.deepEqual(unknownModeClaims({ label: '1080p | Dub' }), { dub: true, sub: false });
assert.deepEqual(unknownModeClaims({ audioMode: 'Sub' }), { dub: false, sub: true });
assert.deepEqual(unknownModeClaims({ dub: true, sub: false }), { dub: true, sub: false });
assert.deepEqual(unknownModeClaims({ title: 'English Dub', scraper: 'dub-lane' }), { dub: false, sub: false },
  'the audit never infers audio mode from a title or lane name');
function chunks(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
function safeProbe(evidence, status) {
  return {
    status,
    alive: evidence?.alive ?? null,
    confirmedDead: evidence?.confirmedDead ?? null,
    languages: evidence?.discoveredAudioLangs ?? [],
    manifestKind: evidence?.manifestKind ?? null,
    audioRenditions: evidence?.manifestAudioRenditions ?? null,
    videoVariants: evidence?.manifestVideoVariants ?? null,
    qualityHeights: evidence?.qualityLadder ?? [],
    durationSec: evidence?.durationSec ?? null,
    rttMs: evidence?.rttMs ?? null,
  };
}
function summarizePlayback(result) {
  const manifestStatus = result.manifest?.status ?? 'unknown';
  const mediaStatus = result.media?.status ?? 'unknown';
  const confirmed = ['ok', 'not-applicable'].includes(manifestStatus) &&
    ['ok', 'not-applicable'].includes(mediaStatus);
  return {
    status: confirmed ? 'bytes-confirmed' : 'not-confirmed',
    manifest: manifestStatus,
    media: mediaStatus,
    failureStage: result.failureStage ?? null,
    manifestLanguages: result.manifestLanguages ?? [],
    checks: (result.checks ?? []).map(check => ({
      stage: check.stage,
      status: check.status,
      ...(check.httpStatus !== undefined ? { httpStatus: check.httpStatus } : {}),
      ...(check.bytes !== undefined ? { bytes: check.bytes } : {}),
      ...(check.error ? { error: check.error } : {}),
    })),
    browserPlaybackChecked: false,
    refererFallbackUsed: result.refererFallbackUsed ?? false,
    delivery: result.delivery ?? null,
  };
}

const COMPACT_MARKER_SCAN = /\[[^\]]*[+&][^\]]*\]/g;
assert.equal(markerUrlShape('https://cdn.fixture.example/video.mkv?token=not-a-real-token').pathExtension, 'mkv');
assert.equal(markerUrlShape('https://cdn.fixture.example/video.mkv?token=not-a-real-token').hasQuery, true);
assert.equal(markerBytesKind(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])), 'matroska-ebml-signature');

async function runCase(sample) {
  const compactLanguageMarkerRows = [];
  const markerProbeCandidatesByFingerprint = new Map();
  const markerRawRowsByFingerprint = new Map();
  const markerUrlProbesByFingerprint = new Map();
  const seenCompactMarkerRows = new Set();
  const unknownMetadataSamples = [];
  const fourKProviderLabelSamples = [];
  const unknownRowFieldKeys = new Set();
  const unknownDubSamples = [];
  const unknownDubFingerprints = new Set();
  const seenUnknownMetadata = new Set();
  const unknownModeCounts = { rows: 0, dub: 0, sub: 0, both: 0, neither: 0 };
  const adapter = createNxshaAdapter({
    requestTimeoutMs: 8000,
    onAuditRow: (lane, row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      const parsedRowLanguages = rowLanguages(row);
      const rawUrl = typeof row.url === 'string' ? row.url : row.org_uri;
      const candidateFingerprint = typeof rawUrl === 'string' ? fingerprintUrl(rawUrl) : undefined;
      const providerFields = Object.fromEntries(['label', 'language', 'quality']
        .filter(key => typeof row[key] === 'string')
        .map(key => [key, safeMetadataText(row[key])]));
      const providerQualityText = [providerFields.label, providerFields.quality].filter(Boolean).join(' ');
      if (fourKProviderLabelSamples.length < 8 &&
        /(?:\b(?:4\s*k|uhd|ultra[\s._-]*hd)\b|\b(?:2160|4320)p?\b|\b\d{3,5}\s*[x×]\s*(?:2160|4320)\b)/i.test(providerQualityText)) {
        const parsed = nxCandidatesDetailed({ sources: [row] }, auditOrigin);
        fourKProviderLabelSamples.push({
          lane: laneFingerprint(lane),
          fields: providerFields,
          mediaType: safeMetadataText(row.type ?? row.format) ?? null,
          candidateMatched: !!parsed.candidates[0],
          candidateQuality: parsed.candidates[0]?.quality ?? null,
          parseRejections: Object.keys(parsed.rejected).slice(0, 4),
        });
      }
      let oneRowParse;
      for (const value of Object.values(providerFields)) {
        if (typeof value !== 'string') continue;
        for (const marker of value.match(COMPACT_MARKER_SCAN) ?? []) {
          const markerLanguages = rowLanguages({ label: marker });
          if (markerLanguages.length < 2) continue;
          const signature = `${candidateFingerprint ?? 'unmatched'}:${marker}`;
          if (seenCompactMarkerRows.has(signature) || compactLanguageMarkerRows.length >= 6) continue;
          seenCompactMarkerRows.add(signature);
          if (candidateFingerprint && typeof rawUrl === 'string' && !markerRawRowsByFingerprint.has(candidateFingerprint)) {
            markerRawRowsByFingerprint.set(candidateFingerprint, { rawUrl, row });
          }
          oneRowParse ??= nxCandidatesDetailed({ sources: [row] }, auditOrigin);
          const parsedCandidate = oneRowParse.candidates[0];
          const parsedCandidateFingerprint = parsedCandidate ? fingerprint(parsedCandidate) : undefined;
          if (parsedCandidate && parsedCandidateFingerprint) {
            markerProbeCandidatesByFingerprint.set(parsedCandidateFingerprint, parsedCandidate);
          }
          compactLanguageMarkerRows.push({
            ...(candidateFingerprint ? { fingerprint: candidateFingerprint } : {}),
            ...(parsedCandidateFingerprint ? { parsedCandidateFingerprint } : {}),
            lane: laneFingerprint(lane),
            marker,
            providerFields,
            providerMediaType: safeMetadataText(row.type ?? row.format) ?? null,
            providerUrlShape: typeof rawUrl === 'string' ? markerUrlShape(rawUrl) : { invalidUrl: true },
            parsedMarkerLanguages: markerLanguages,
            parseAccepted: !!parsedCandidate,
            parseRejections: Object.keys(oneRowParse.rejected),
          });
        }
      }
      if (parsedRowLanguages.length) return;
      for (const key of Object.keys(row).slice(0, 32)) unknownRowFieldKeys.add(key.slice(0, 40));
      const { dub, sub } = unknownModeClaims(row);
      unknownModeCounts.rows++;
      if (dub && sub) unknownModeCounts.both++;
      else if (dub) unknownModeCounts.dub++;
      else if (sub) unknownModeCounts.sub++;
      else unknownModeCounts.neither++;
      const fields = unknownMetadata(row);
      if (dub && candidateFingerprint) unknownDubFingerprints.add(candidateFingerprint);
      if (Object.keys(fields).length) {
        const signature = JSON.stringify(fields);
        if (!seenUnknownMetadata.has(signature) && unknownMetadataSamples.length < 4) {
          seenUnknownMetadata.add(signature);
          unknownMetadataSamples.push({ lane: laneFingerprint(lane), fields });
        }
        if (dub && unknownDubSamples.length < 4) {
          unknownDubSamples.push({
            ...(candidateFingerprint ? { fingerprint: candidateFingerprint } : {}),
            lane: laneFingerprint(lane),
            fields,
          });
        }
      }
    },
  });
  const laneDiag = [];
  const started = Date.now();
  const resolved = await adapter.resolve({ ...sample, diag: laneDiag, signal: AbortSignal.timeout(30_000) });
  const markerUrlProbeEntries = [...markerRawRowsByFingerprint.entries()];
  await Promise.all(markerUrlProbeEntries.slice(0, MARKER_URL_PROBE_LIMIT).map(async ([fingerprint, source]) => {
    markerUrlProbesByFingerprint.set(fingerprint, await probeMarkerUrl(source.rawUrl, source.row));
  }));
  for (const [fingerprint] of markerUrlProbeEntries.slice(MARKER_URL_PROBE_LIMIT)) {
    markerUrlProbesByFingerprint.set(fingerprint, { status: 'skipped-probe-budget' });
  }
  const serverList = laneDiag.find(entry => entry.lane === 'server-list');
  const laneEntries = laneDiag.filter(entry => entry.advertised === true && entry.lane !== 'server-list');
  const advertisedLaneEntries = laneDiag.filter(entry => entry.advertised === true && entry.status !== 'excluded-invalid-advertisement');

  // Internal invariant: every valid advertised lane has one structured outcome,
  // and every returned candidate is attributable to at least one such lane.
  const distinctLaneCount = serverList?.distinctLaneCount ?? 0;
  assert.equal(advertisedLaneEntries.length, distinctLaneCount,
    `${sample.key}: every valid advertised lane must have a request/result record`);
  assert.equal(laneDiag.filter(entry => entry.status === 'excluded-invalid-advertisement').length,
    serverList?.invalidAdvertisementCount ?? 0,
    `${sample.key}: every malformed server-list entry must have an explicit exclusion`);
  assert.equal(laneDiag.reduce((sum, entry) => sum + (entry.duplicateAdvertisements ?? 0), 0),
    serverList?.duplicateAdvertisementCount ?? 0,
    `${sample.key}: duplicate server advertisements must be accounted for`);
  for (const entry of advertisedLaneEntries) {
    const attributed = resolved.candidates.filter(candidate =>
      candidate.diagnosticLane === entry.lane || candidate.diagnosticLanes?.includes(entry.lane));
    assert.equal(attributed.length, entry.candidateCount ?? 0,
      `${sample.key}/${entry.lane}: candidates survive lane merge with attribution intact`);
    assert(entry.status, `${sample.key}/${entry.lane}: every lane has a result status`);
  }
  for (const candidate of resolved.candidates) {
    assert(candidate.diagnosticLanes?.length, `${sample.key}: candidate ${fingerprint(candidate)} has lane attribution`);
    for (const lane of candidate.diagnosticLanes) {
      assert(laneEntries.some(entry => entry.lane === lane), `${sample.key}: ${lane} has a per-lane outcome`);
    }
  }

  const candidateByUrl = new Map(resolved.candidates.map(candidate => [candidate.url, candidate]));
  const probeState = new Map();
  const verifiedByUrl = new Map();
  for (const batch of chunks(resolved.candidates, PROBE_BATCH_SIZE)) {
    const result = await verifyAndFilterCandidatesDetailed(batch, AbortSignal.timeout(6000));
    for (const candidate of result.candidates) verifiedByUrl.set(candidate.url, candidate);
    for (const url of result.probedAlive) probeState.set(url, { status: 'manifest-reachable' });
    for (const url of result.probedDead) probeState.set(url, { status: 'manifest-confirmed-dead', reason: 'manifest-probe-confirmed-dead' });
    for (const original of batch) {
      if (probeState.has(original.url)) continue;
      const checked = result.candidates.find(candidate => candidate.url === original.url);
      const evidence = checked ? candidateEvidence(checked) : candidateEvidence(original);
      probeState.set(original.url, evidence
        ? { status: evidence.alive ? 'manifest-reachable' : evidence.confirmedDead ? 'manifest-confirmed-dead' : 'manifest-inconclusive' }
        : { status: 'not-probed-in-window', reason: 'liveness-probe-window-expired-or-not-started' });
    }
  }

  const selectable = [...verifiedByUrl.values()];
  const adapterEntry = { id: 'source-3', label: 'Source 3' };
  const selectedEntries = selectPlaybackCandidates(
    selectable.map(candidate => ({ adapter: adapterEntry, candidate })),
    langPreference,
  );
  const selectedUrls = new Set(selectedEntries.map(({ candidate }) => candidate.url));

  const playbackByUrl = new Map();
  const toCheck = resolved.candidates.filter(candidate =>
    probeState.get(candidate.url)?.status !== 'manifest-confirmed-dead');
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(PLAYBACK_CONCURRENCY, toCheck.length) }, async () => {
    while (cursor < toCheck.length) {
      const candidate = toCheck[cursor++];
      try {
        const result = await diagnoseCandidatePlayback(verifiedByUrl.get(candidate.url) ?? candidate);
        playbackByUrl.set(candidate.url, summarizePlayback(result));
      } catch (error) {
        playbackByUrl.set(candidate.url, {
          status: 'diagnostic-threw',
          reason: error instanceof Error ? error.name : 'Error',
          browserPlaybackChecked: false,
        });
      }
    }
  }));

  const candidateReports = resolved.candidates.map(candidate => {
    const probe = probeState.get(candidate.url) ?? { status: 'not-probed', reason: 'no-probe-result' };
    const checked = verifiedByUrl.get(candidate.url);
    const evidence = checked ? candidateEvidence(checked) : candidateEvidence(candidate);
    const selected = selectedUrls.has(candidate.url);
    const playback = playbackByUrl.get(candidate.url) ?? {
      status: 'skipped-confirmed-dead', reason: probe.reason ?? 'manifest-confirmed-dead',
      browserPlaybackChecked: false,
    };
    return {
      fingerprint: fingerprint(candidate),
      lanes: candidate.diagnosticLanes ?? [candidate.diagnosticLane].filter(Boolean),
      type: candidate.type,
      quality: candidate.quality,
      claimedAudio: candidate.claimedAudioLang ?? null,
      claimedLanguages: candidate.claimedAudioLangs ?? candidate.availableAudioLangs ?? [],
      audioLabel: candidate.audioLabel ?? null,
      claimedMultiAudio: candidate.audioLayoutHint === 'multi' || candidate.multiAudio === true ||
        candidate.audioLabel === 'Multi-Audio' || (candidate.claimedAudioLangs?.length ?? 0) > 1,
      probe: safeProbe(evidence, probe.status),
      selectedForPlayback: selected,
      exclusionReason: selected ? null : probe.status === 'manifest-confirmed-dead'
        ? 'manifest-confirmed-dead'
        : 'not-selected-by-playback-policy',
      playback,
    };
  });
  const candidateReportsByFingerprint = new Map(candidateReports.map(candidate => [candidate.fingerprint, candidate]));
  const markerTargetedEvidenceByFingerprint = new Map();
  const unresolvedMarkerProbes = [...markerProbeCandidatesByFingerprint.entries()]
    .filter(([fingerprint]) => !candidateReportsByFingerprint.has(fingerprint));
  await Promise.all(unresolvedMarkerProbes.map(async ([fingerprint, candidate]) => {
    try {
      const result = await verifyAndFilterCandidatesDetailed(
        [candidate],
        AbortSignal.timeout(6000),
        new Set([candidate.url]),
      );
      const checked = result.candidates.find(item => item.url === candidate.url);
      const evidence = checked ? candidateEvidence(checked) : candidateEvidence(candidate);
      const probeStatus = result.probedAlive.has(candidate.url) ? 'manifest-reachable'
        : result.probedDead.has(candidate.url) ? 'manifest-confirmed-dead'
        : evidence ? evidence.alive ? 'manifest-reachable' : evidence.confirmedDead ? 'manifest-confirmed-dead' : 'manifest-inconclusive'
        : 'not-probed-in-window';
      let playback = { status: 'not-run', browserPlaybackChecked: false };
      if (probeStatus !== 'manifest-confirmed-dead') {
        try {
          playback = summarizePlayback(await diagnoseCandidatePlayback(checked ?? candidate));
        } catch (error) {
          playback = {
            status: 'diagnostic-threw',
            reason: error instanceof Error ? error.name : 'Error',
            browserPlaybackChecked: false,
          };
        }
      }
      markerTargetedEvidenceByFingerprint.set(fingerprint, {
        type: candidate.type,
        quality: candidate.quality,
        probe: safeProbe(evidence, probeStatus),
        playback,
      });
    } catch (error) {
      markerTargetedEvidenceByFingerprint.set(fingerprint, {
        type: candidate.type,
        quality: candidate.quality,
        probe: safeProbe(null, 'targeted-probe-threw'),
        playback: { status: 'diagnostic-not-run', reason: error instanceof Error ? error.name : 'Error', browserPlaybackChecked: false },
      });
    }
  }));

  const lanes = laneDiag.map(entry => {
    const laneCandidates = resolved.candidates.filter(candidate =>
      candidate.diagnosticLane === entry.lane || candidate.diagnosticLanes?.includes(entry.lane));
    const laneCandidateReports = candidateReports.filter(candidate => candidate.lanes.includes(entry.lane));
    const selectedCount = laneCandidateReports.filter(candidate => candidate.selectedForPlayback).length;
    const failedCount = laneCandidateReports.filter(candidate => candidate.probe.status === 'manifest-confirmed-dead').length;
    const unknownCount = laneCandidateReports.filter(candidate =>
      ['not-probed-in-window', 'manifest-inconclusive'].includes(candidate.probe.status)).length;
    const playbackFailedCount = laneCandidateReports.filter(candidate => candidate.playback.status === 'not-confirmed').length;
    const { lane, ...rest } = entry;
    return {
      lane,
      ...rest,
      uniqueCandidateCount: laneCandidates.length,
      selectedCandidateCount: selectedCount,
      manifestConfirmedDeadCount: failedCount,
      manifestUnknownCount: unknownCount,
      playbackNotConfirmedCount: playbackFailedCount,
      candidates: laneCandidateReports,
    };
  });

  const unknownClaimCandidates = candidateReports.filter(candidate =>
    !candidate.claimedAudio && !(candidate.claimedLanguages ?? []).length);
  const manifestRecoveredUnknownCandidates = unknownClaimCandidates.filter(candidate =>
    (candidate.probe.languages ?? []).length > 0);
  const stillUnknownCandidates = unknownClaimCandidates.filter(candidate =>
    !(candidate.probe.languages ?? []).length);
  // `verifyAndFilterCandidatesDetailed` is budgeted and may leave a row
  // unprobed in its window. The separate direct playback diagnostic checks the
  // remaining candidates too; report its manifest language evidence separately
  // so a probe-budget omission is not mistaken for a language-free stream.
  const directManifestRecoveredUnknownCandidates = unknownClaimCandidates.filter(candidate =>
    (candidate.playback?.manifestLanguages ?? []).length > 0);
  const compactLanguageMarkerSamples = compactLanguageMarkerRows.map(row => {
    const candidate = row.fingerprint ? candidateReportsByFingerprint.get(row.fingerprint) : undefined;
    const targeted = row.parsedCandidateFingerprint
      ? markerTargetedEvidenceByFingerprint.get(row.parsedCandidateFingerprint)
      : undefined;
    const type = candidate?.type ?? targeted?.type ?? null;
    const probe = candidate?.probe ?? targeted?.probe;
    return {
      ...row,
      rawUrlProbe: row.fingerprint ? markerUrlProbesByFingerprint.get(row.fingerprint) ?? { status: 'not-probed' } : { status: 'no-fingerprint' },
      candidateMatched: !!candidate,
      targetedProbeUsed: !!targeted,
      candidateType: type,
      candidateQuality: candidate?.quality ?? targeted?.quality ?? null,
      selectedForPlayback: candidate?.selectedForPlayback ?? false,
      providerClaimedAudio: candidate?.claimedAudio ?? null,
      providerClaimedLanguages: candidate?.claimedLanguages ?? row.parsedMarkerLanguages,
      measuredAudioLanguages: probe?.languages ?? [],
      measuredEvidenceKind: !probe ? 'none'
        : type === 'mp4' ? 'mp4-audio-track-metadata-probe'
        : probe.manifestKind ?? 'hls-or-dash-manifest-probe',
      measuredProbeStatus: probe?.status ?? (!row.parseAccepted ? 'not-probed-parser-rejected' : 'candidate-not-returned'),
      playback: candidate?.playback ?? targeted?.playback ?? null,
    };
  });
  const unknownDubCandidates = candidateReports.filter(candidate => unknownDubFingerprints.has(candidate.fingerprint));
  const unknownDubWithoutProviderLanguage = unknownDubCandidates.filter(candidate =>
    !candidate.claimedAudio && !(candidate.claimedLanguages ?? []).length);
  const unknownDubManifestRecovered = unknownDubWithoutProviderLanguage.filter(candidate =>
    (candidate.probe.languages ?? []).length > 0);
  const unknownDubStillUnknown = unknownDubWithoutProviderLanguage.filter(candidate =>
    !(candidate.probe.languages ?? []).length);
  const unknownDubSamplesWithEvidence = unknownDubSamples.map(sample => {
    const candidate = candidateReportsByFingerprint.get(sample.fingerprint);
    return {
      ...sample,
      providerClaimedAudio: candidate?.claimedAudio ?? null,
      providerClaimedLanguages: candidate?.claimedLanguages ?? [],
      preservedAudioLabel: candidate?.audioLabel ?? null,
      manifestLanguages: candidate?.probe.languages ?? [],
      manifestStatus: candidate?.probe.status ?? 'candidate-not-returned',
    };
  });
  const qualityCounts = {};
  for (const candidate of candidateReports) {
    const quality = candidate.quality || 'auto';
    qualityCounts[quality] = (qualityCounts[quality] ?? 0) + 1;
  }
  const fourKCandidateSamples = candidateReports
    .filter(candidate => candidate.quality === '2160p' || candidate.quality === '4320p' ||
      (candidate.probe.qualityHeights ?? []).some(height => height >= 2160))
    .slice(0, 12)
    .map(candidate => ({
      fingerprint: candidate.fingerprint,
      lanes: candidate.lanes.map(laneFingerprint),
      type: candidate.type,
      quality: candidate.quality,
      qualityHeights: candidate.probe.qualityHeights ?? [],
      manifestStatus: candidate.probe.status,
      selectedForPlayback: candidate.selectedForPlayback,
      playbackStatus: candidate.playback.status,
      playbackFailureStage: candidate.playback.failureStage ?? null,
    }));
  const unknownCandidateAudioLabelCounts = {};
  for (const candidate of unknownClaimCandidates) {
    const label = candidate.audioLabel ?? 'none';
    unknownCandidateAudioLabelCounts[label] = (unknownCandidateAudioLabelCounts[label] ?? 0) + 1;
  }
  const unknownCandidateSamples = unknownClaimCandidates.slice(0, 4).map(candidate => ({
    fingerprint: candidate.fingerprint,
    lanes: candidate.lanes.map(laneFingerprint),
    type: candidate.type,
    quality: candidate.quality,
    preservedAudioLabel: candidate.audioLabel ?? null,
    manifestStatus: candidate.probe.status,
    manifestLanguages: candidate.probe.languages,
    directManifestStatus: candidate.playback?.manifest ?? 'unknown',
    directManifestLanguages: candidate.playback?.manifestLanguages ?? [],
    directPlaybackStatus: candidate.playback?.status ?? 'unknown',
    selectedForPlayback: candidate.selectedForPlayback,
  }));
  const languageSummary = {
    title: sample.key,
    serverListStatus: serverList?.status ?? 'missing',
    serverListReason: serverList?.reason ?? serverList?.detail ?? null,
    advertised: distinctLaneCount,
    recorded: advertisedLaneEntries.length,
    rawRows: laneEntries.reduce((sum, entry) => sum + (entry.rawRows ?? 0), 0),
    candidates: resolved.candidates.length,
    providerLanguageKnown: resolved.candidates.length - unknownClaimCandidates.length,
    unknownLanguageCandidates: unknownClaimCandidates.length,
    manifestRecoveredUnknown: manifestRecoveredUnknownCandidates.length,
    unknownAfterManifestProbe: stillUnknownCandidates.length,
    directManifestRecoveredUnknown: directManifestRecoveredUnknownCandidates.length,
    unknownAfterDirectManifestProbe: unknownClaimCandidates.length - directManifestRecoveredUnknownCandidates.length,
    unlabelledRows: laneEntries.reduce((sum, entry) => sum + (entry.unlabelledRows ?? 0), 0),
    rejectedRows: laneEntries.reduce((sum, entry) => sum + (entry.rejectedRows ?? 0), 0),
    multiAudioClaims: laneEntries.reduce((sum, entry) => sum + (entry.multiAudioClaims ?? 0), 0),
    unknownModeRows: unknownModeCounts.rows,
    unknownDubRows: unknownModeCounts.dub + unknownModeCounts.both,
    unknownSubRows: unknownModeCounts.sub + unknownModeCounts.both,
    unknownNeitherRows: unknownModeCounts.neither,
    unknownModeCounts,
    unknownRowFieldKeys: [...unknownRowFieldKeys].sort(),
    qualityCounts,
    fourKCandidateCount: candidateReports.filter(candidate => candidate.quality === '2160p' || candidate.quality === '4320p' ||
      (candidate.probe.qualityHeights ?? []).some(height => height >= 2160)).length,
    fourKCandidateSamples,
    fourKProviderLabelSamples,
    compactLanguageMarkerCount: compactLanguageMarkerRows.length,
    compactLanguageMarkerSamples,
    unknownCandidateAudioLabelCounts,
    unknownCandidateSamples,
    unknownDubCandidateFingerprints: unknownDubFingerprints.size,
    unknownDubCandidatesMatched: unknownDubCandidates.length,
    unknownDubCandidatesWithProviderLanguage: unknownDubCandidates.length - unknownDubWithoutProviderLanguage.length,
    unknownDubManifestRecovered: unknownDubManifestRecovered.length,
    unknownDubStillUnknownAfterManifest: unknownDubStillUnknown.length,
    unknownDubSamples: unknownDubSamplesWithEvidence,
    unknownMetadataSamples,
  };
  const report = {
    key: sample.key,
    request: { type: sample.type, tmdbId: sample.tmdbId, season: sample.season ?? null, episode: sample.episode ?? null },
    preferredLanguage: langPreference,
    elapsedMs: Date.now() - started,
    serverList: serverList ?? null,
    languageSummary,
    laneCountAdvertised: distinctLaneCount,
    laneCountRecorded: advertisedLaneEntries.length,
    rawCandidateCount: resolved.candidates.length,
    selectedCandidateCount: selectedEntries.length,
    candidates: candidateReports,
    lanes,
    complete: !!serverList && serverList.status !== 'server-list-failed' &&
      serverList.status !== 'server-list-invalid' && advertisedLaneEntries.length === distinctLaneCount,
    note: 'The parser accepts HLS/DASH/MP4 only. Candidate manifest/media-byte checks run directly; rejected marker rows get a safe, bounded Range bytes=0-63 signature probe with URLs and response bodies omitted. Initial 403s may retry once with the validated Nxsha site Referer; successful manifest headers propagate to child requests. MP4 audio labels come from measured container metadata. This does not claim browser playback or promote provider language claims to measured tracks.',
  };
  console.log(`::notice title=NxshaAudit::${JSON.stringify({ ...languageSummary, selected: selectedEntries.length })}`);
  return report;
}

await testMarkerUrlProbe();

const reports = [];
for (const sample of CASES) {
  try {
    reports.push(await runCase(sample));
  } catch (error) {
    reports.push({
      key: sample.key,
      request: { type: sample.type, tmdbId: sample.tmdbId, season: sample.season ?? null, episode: sample.episode ?? null },
      complete: false,
      error: error instanceof Error ? error.name : 'Error',
      reason: error instanceof Error ? error.message.slice(0, 240) : 'audit-failed',
      lanes: [],
      candidates: [],
    });
    console.log(`::error title=NxshaAudit::${sample.key}: ${error instanceof Error ? error.name : 'audit-failed'}`);
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  cases: reports,
  complete: reports.length === CASES.length && reports.every(sample => sample.complete),
  summary: {
    cases: reports.length,
    completeCases: reports.filter(sample => sample.complete).length,
    advertisedLaneRecords: reports.reduce((sum, sample) => sum + (sample.laneCountRecorded ?? 0), 0),
    candidates: reports.reduce((sum, sample) => sum + (sample.rawCandidateCount ?? 0), 0),
    selectedCandidates: reports.reduce((sum, sample) => sum + (sample.selectedCandidateCount ?? 0), 0),
  },
};
const output = process.env.NXSHA_AUDIT_OUTPUT;
if (output) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Nxsha live lane audit report written to ${output}`);
}
console.log(`NXSHA_AUDIT_SUMMARY ${JSON.stringify(report.summary)}`);
assert.equal(report.cases.length, CASES.length, 'the complete multilingual title set is always evaluated');
if (!report.complete) process.exitCode = 1;
