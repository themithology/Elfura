/**
 * Source 2–6 live coverage audit, intended for GitHub Actions only.
 *
 * This records every important boundary without treating upstream availability
 * as a code invariant: provider rows -> adapter candidates -> focused registry
 * options -> actual browser playback through Elfura's relay. A combined pass
 * also follows the same initial/late-wave path used by the player and switches
 * the browser through each source that actually returned. No upstream URLs,
 * relay tickets, headers, or provider lane identifiers are written to output.
 */
import { appendFile, writeFile } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { createMultimoviesAdapter, multimoviesCandidates } from '../../dist/backend/sources/multimovies.js';
import { getStreams as getProviderStreams } from '../../dist/backend/sources/multimovies-provider.js';
import { createVidlyAdapter, embeddedManifests, vidlyCandidates } from '../../dist/backend/sources/vidly.js';
import { createAnimesaltAdapter } from '../../dist/backend/sources/animesalt.js';
import {
  animeApiAniListCandidates,
  createAnimeSaltAniListResolver,
  parseAnimeApiTsvCrosswalk,
} from '../../dist/backend/sources/animesalt-identity.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const SOURCE_IDS = ['source-2', 'source-3', 'source-4', 'source-5', 'source-6'];
const BROWSER_TIMEOUT_MS = 30_000;
const RESOLVE_TIMEOUT_MS = 45_000;
const MAX_MAPPING_BYTES = 12 * 1024 * 1024;
// Explicit AniList identities below are known route controls; they are not
// inferred from TMDB. The automatic Source 5 samples deliberately omit them.
const focusedCases = {
  'source-2': [
    { key: 'inception-movie', title: 'Inception', type: 'movie', tmdbId: '27205' },
    { key: 'game-of-thrones-s1e1', title: 'Game of Thrones S1E1', type: 'tv', tmdbId: '1399', season: 1, episode: 1 },
    { key: 'game-of-thrones-s1e2', title: 'Game of Thrones S1E2', type: 'tv', tmdbId: '1399', season: 1, episode: 2 },
  ],
  'source-3': [
    { key: 'naruto-s1e1', title: 'Naruto S1E1', type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
    { key: 'naruto-s1e2', title: 'Naruto S1E2', type: 'tv', tmdbId: '46260', season: 1, episode: 2 },
  ],
  'source-4': [
    { key: 'casablanca-movie', title: 'Casablanca', type: 'movie', tmdbId: '289' },
    { key: 'naruto-s1e1', title: 'Naruto S1E1', type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
    { key: 'naruto-s1e2', title: 'Naruto S1E2', type: 'tv', tmdbId: '46260', season: 1, episode: 2 },
    { key: 'game-of-thrones-s1e1', title: 'Game of Thrones S1E1', type: 'tv', tmdbId: '1399', season: 1, episode: 1 },
    { key: 'game-of-thrones-s1e2', title: 'Game of Thrones S1E2', type: 'tv', tmdbId: '1399', season: 1, episode: 2 },
  ],
  'source-5': [
    { key: 'naruto-auto-s1e1', title: 'Naruto S1E1 (automatic TMDB route)', type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
    { key: 'naruto-auto-s1e2', title: 'Naruto S1E2 (automatic TMDB route)', type: 'tv', tmdbId: '46260', season: 1, episode: 2 },
    { key: 'naruto-anilist-s1e1', title: 'Naruto S1E1 (explicit AniList route)', type: 'tv', tmdbId: '46260', season: 1, episode: 1, anilistId: '20', anilistEpisode: 1 },
    { key: 'naruto-anilist-s1e2', title: 'Naruto S1E2 (explicit AniList route)', type: 'tv', tmdbId: '46260', season: 1, episode: 2, anilistId: '20', anilistEpisode: 2 },
  ],
  'source-6': [
    { key: 'one-piece-s1e1', title: 'One Piece S1E1', type: 'tv', tmdbId: '37854', season: 1, episode: 1, anilistId: '21', anilistEpisode: 1 },
    { key: 'one-piece-s1e2', title: 'One Piece S1E2', type: 'tv', tmdbId: '37854', season: 1, episode: 2, anilistId: '21', anilistEpisode: 2 },
  ],
};

const combinedCases = [
  { key: 'inception-movie', title: 'Inception movie', type: 'movie', tmdbId: '27205' },
  { key: 'naruto-no-anilist', title: 'Naruto S1E1 (TMDB-only request)', type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
  { key: 'naruto-with-anilist', title: 'Naruto S1E1 (AniList route supplied)', type: 'tv', tmdbId: '46260', season: 1, episode: 1, anilistId: '20', anilistEpisode: 1 },
  { key: 'game-of-thrones-s1e1', title: 'Game of Thrones S1E1', type: 'tv', tmdbId: '1399', season: 1, episode: 1 },
];

function endpointClass(rawUrl) {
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

async function readBoundedText(response, maxBytes) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return { text: null, bytes: declared, withinLimit: false };
  }
  const reader = response.body?.getReader();
  if (!reader) return { text: null, bytes: 0, withinLimit: false };
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { text: null, bytes: size, withinLimit: false };
      }
      chunks.push(Buffer.from(part.value));
    }
    return { text: Buffer.concat(chunks).toString('utf8'), bytes: size, withinLimit: true };
  } catch {
    return { text: null, bytes: size, withinLimit: false };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function typeCounts(candidates) {
  const counts = {};
  for (const candidate of candidates) counts[candidate.type] = (counts[candidate.type] || 0) + 1;
  return counts;
}

function auditQueryKey(query) {
  return [
    query.type,
    query.tmdbId,
    query.season ?? 0,
    query.episode ?? 0,
    query.anilistId ?? '',
    query.anilistEpisode ?? '',
  ].join('/');
}

function withDeadline(promise, timeoutMs, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function safeOption(option) {
  return {
    sourceId: option.sourceId,
    label: String(option.label || '').slice(0, 80),
    fingerprint: option.fingerprint || null,
    type: option.type,
    quality: option.quality || 'auto',
    qualityOptions: option.qualityOptions ?? null,
    qualityLadder: Array.isArray(option.qualityLadder) ? option.qualityLadder.slice(0, 12) : [],
    measuredAudio: option.audioLang || null,
    reportedAudio: Array.isArray(option.reportedAudioLangs) ? option.reportedAudioLangs.slice(0, 8) : [],
    availableAudio: Array.isArray(option.availableAudioLangs) ? option.availableAudioLangs.slice(0, 8) : [],
    multiAudio: option.multiAudio === true,
    livenessUnverified: option.livenessUnverified === true,
  };
}

function sourceOptionSummary(sources) {
  const grouped = {};
  for (const option of sources || []) {
    if (!SOURCE_IDS.includes(option.sourceId)) continue;
    const group = grouped[option.sourceId] ||= {
      options: 0,
      distinctFingerprints: new Set(),
      live: 0,
      unverified: 0,
      samples: [],
    };
    group.options++;
    if (option.fingerprint) group.distinctFingerprints.add(option.fingerprint);
    if (option.livenessUnverified) group.unverified++;
    else group.live++;
    if (group.samples.length < 8) group.samples.push(safeOption(option));
  }
  return Object.fromEntries(Object.entries(grouped).map(([sourceId, group]) => [sourceId, {
    options: group.options,
    distinctFingerprints: group.distinctFingerprints.size,
    live: group.live,
    unverified: group.unverified,
    samples: group.samples,
  }]));
}

function sharedFingerprintSummary(sources) {
  const byFingerprint = new Map();
  for (const option of sources || []) {
    if (!SOURCE_IDS.includes(option.sourceId) || !option.fingerprint) continue;
    const rows = byFingerprint.get(option.fingerprint) || [];
    rows.push(option.sourceId);
    byFingerprint.set(option.fingerprint, rows);
  }
  const shared = [...byFingerprint.values()]
    .filter(ids => new Set(ids).size > 1)
    .map(ids => [...new Set(ids)].sort());
  return { sharedAcrossSources: shared.length, examples: shared.slice(0, 12) };
}

function rawSummary(result, diagnostics, extras = {}) {
  const candidates = Array.isArray(result?.candidates) ? result.candidates : [];
  const uniqueUrls = new Set(candidates.map(candidate => candidate.url)).size;
  const qualityCounts = {};
  const reportedLanguageCounts = {};
  for (const candidate of candidates) {
    const quality = String(candidate.quality || 'auto').slice(0, 24);
    qualityCounts[quality] = (qualityCounts[quality] || 0) + 1;
    const languages = [
      ...(candidate.claimedAudioLangs || []),
      ...(candidate.claimedAudioLang ? [candidate.claimedAudioLang] : []),
    ];
    for (const language of new Set(languages)) {
      const code = String(language).slice(0, 16);
      reportedLanguageCounts[code] = (reportedLanguageCounts[code] || 0) + 1;
    }
  }
  const nxshaLanes = diagnostics
    .filter(row => row.adapter === 'source-3')
    .map(row => ({
      ok: !!row.ok,
      ms: row.ms,
      status: row.status || null,
      rawRows: row.rawRows ?? null,
      candidateCount: row.candidateCount ?? null,
      advertisedCount: row.advertisedCount ?? null,
      distinctLaneCount: row.distinctLaneCount ?? null,
      invalidAdvertisementCount: row.invalidAdvertisementCount ?? null,
      duplicateAdvertisementCount: row.duplicateAdvertisementCount ?? null,
      unlabelledRows: row.unlabelledRows ?? null,
      duplicateRows: row.duplicateRows ?? null,
      crossLaneDuplicateRows: row.crossLaneDuplicateRows ?? null,
      languages: row.languages || [],
      reason: row.reason || null,
      rejected: row.rejected || {},
      rejectedRows: row.rejectedRows ?? null,
    }));
  const source2Stages = diagnostics
    .filter(row => row.adapter === 'source-2')
    .map(row => ({
      ok: !!row.ok,
      ms: row.ms,
      status: row.status || null,
      detail: row.detail || null,
      candidateCount: row.candidateCount ?? null,
      rejected: row.rejected || {},
    }));
  const source5Stages = diagnostics
    .filter(row => row.adapter === 'source-5')
    .map(row => ({
      ok: !!row.ok,
      ms: row.ms,
      stage: row.detail || row.status || null,
      episodeVerification: row.episodeVerification || null,
      actualEpisodeTitle: row.actualEpisodeTitle || null,
      expectedEpisodeTitle: row.expectedEpisodeTitle || null,
      mappedSeason: row.mappedSeason ?? null,
      mappedEpisode: row.mappedEpisode ?? null,
      rejectedRows: row.rejectedRows ?? null,
    }));
  const source6Stages = diagnostics
    .filter(row => row.adapter === 'source-6')
    .map(row => ({
      ok: !!row.ok,
      ms: row.ms,
      status: row.status || null,
      detail: row.detail || null,
      candidateCount: row.candidateCount ?? null,
      rejected: row.rejected || {},
    }));
  return {
    rawCandidates: candidates.length,
    uniqueUrls: uniqueUrls,
    duplicateUrls: Math.max(0, candidates.length - uniqueUrls),
    types: typeCounts(candidates),
    qualities: qualityCounts,
    reportedLanguageCounts,
    ...(source2Stages.length ? { source2Stages } : {}),
    ...(nxshaLanes.length ? { nxshaLanes } : {}),
    ...(source5Stages.length ? { source5Stages } : {}),
    ...(source6Stages.length ? { source6Stages } : {}),
    ...extras,
  };
}

const rawObservations = [];
let observationEpoch = 0;
const adapterAuditStorage = new AsyncLocalStorage();
// The production resolver coalesces one full TSV fetch and caches its parsed
// index for twelve hours. Keep the audit's feed and index as one shared snapshot;
// per-lookup AsyncLocalStorage captures the fetch that supplied that lookup.
let source5CrosswalkSnapshot = null;

const source2Adapter = createMultimoviesAdapter({
  getStreams: async (meta, options) => {
    const streams = await getProviderStreams(meta, options);
    const parsed = multimoviesCandidates(streams);
    const providerAudit = adapterAuditStorage.getStore()?.provider;
    if (providerAudit) {
      const input = Array.isArray(streams) ? streams : [];
      const qualities = {};
      const reportedLanguages = {};
      for (const candidate of parsed.candidates) {
        qualities[candidate.quality] = (qualities[candidate.quality] || 0) + 1;
        const langs = [candidate.claimedAudioLang, ...(candidate.claimedAudioLangs || [])].filter(Boolean);
        for (const lang of new Set(langs)) reportedLanguages[lang] = (reportedLanguages[lang] || 0) + 1;
      }
      providerAudit.calls.push({
        providerRows: input.length,
        providerCandidates: parsed.candidates.length,
        parserRejected: parsed.rejected,
        types: typeCounts(parsed.candidates),
        qualities,
        reportedLanguages,
      });
    }
    return streams;
  },
  onRequest: (url) => {
    const providerAudit = adapterAuditStorage.getStore()?.provider;
    if (!providerAudit) return;
    const category = endpointClass(url);
    providerAudit.requests[category] = (providerAudit.requests[category] || 0) + 1;
  },
  onResponse: (url, _method, status) => {
    const providerAudit = adapterAuditStorage.getStore()?.provider;
    if (!providerAudit) return;
    const category = endpointClass(url);
    const key = `${category}:${status}`;
    providerAudit.responses[key] = (providerAudit.responses[key] || 0) + 1;
  },
});

const source4Adapter = createVidlyAdapter({
  fetchImpl: async (input, init) => {
    let response;
    try {
      response = await globalThis.fetch(input, init);
    } catch (error) {
      const source4Audit = adapterAuditStorage.getStore()?.source4;
      source4Audit?.calls.push({
        httpStatus: null,
        networkError: error instanceof Error ? error.name : 'Error',
      });
      throw error;
    }
    const source4Audit = adapterAuditStorage.getStore()?.source4;
    if (source4Audit) {
      const rawUrl = input instanceof URL ? input.href : typeof input === 'string' ? input : input?.url || '';
      try {
        const bounded = await readBoundedText(response.clone(), 2_000_000);
        const manifests = bounded.text === null ? null : embeddedManifests(bounded.text);
        const candidates = bounded.text === null ? [] : vidlyCandidates(bounded.text, rawUrl);
        const qualities = {};
        for (const candidate of candidates) {
          qualities[candidate.quality] = (qualities[candidate.quality] || 0) + 1;
        }
        source4Audit.calls.push({
          httpStatus: response.status,
          pageBytes: bounded.bytes,
          withinLimit: bounded.withinLimit,
          embeddedManifestCount: manifests?.length ?? null,
          adapterCandidates: bounded.text === null ? null : candidates.length,
          unretainedEmbeddedManifests: manifests === null ? null : Math.max(0, manifests.length - candidates.length),
          types: typeCounts(candidates),
          qualities,
        });
      } catch (error) {
        source4Audit.calls.push({
          httpStatus: response.status,
          networkError: error instanceof Error ? error.name : 'AuditParseError',
        });
      }
    }
    return response;
  },
});

const source5IdentityResolver = createAnimeSaltAniListResolver(async (input, init) => {
  const auditContext = adapterAuditStorage.getStore();
  let response;
  try {
    response = await globalThis.fetch(input, init);
  } catch (error) {
    const feed = {
      httpStatus: null,
      bytes: null,
      withinLimit: false,
      parsed: false,
      parsedRows: null,
      fetchError: error instanceof Error ? error.name : 'Error',
    };
    const snapshot = { index: null, feed };
    source5CrosswalkSnapshot = snapshot;
    if (auditContext) {
      auditContext.source5CrosswalkSnapshot = snapshot;
      if (auditContext.identity) auditContext.identity.feed = feed;
    }
    throw error;
  }
  try {
    const bounded = await readBoundedText(response.clone(), MAX_MAPPING_BYTES);
    const parsedIndex = response.ok && bounded.withinLimit && bounded.text
      ? parseAnimeApiTsvCrosswalk(bounded.text)
      : null;
    const feed = {
      httpStatus: response.status,
      bytes: bounded.bytes,
      withinLimit: bounded.withinLimit,
      parsed: !!parsedIndex,
      parsedRows: parsedIndex?.rows ?? null,
    };
    const snapshot = { index: parsedIndex, feed };
    source5CrosswalkSnapshot = snapshot;
    if (auditContext) {
      auditContext.source5CrosswalkSnapshot = snapshot;
      if (auditContext.identity) auditContext.identity.feed = feed;
    }
  } catch {
    const feed = { httpStatus: response.status, bytes: null, withinLimit: false, parsed: false, parsedRows: null };
    const snapshot = { index: null, feed };
    source5CrosswalkSnapshot = snapshot;
    if (auditContext) {
      auditContext.source5CrosswalkSnapshot = snapshot;
      if (auditContext.identity) auditContext.identity.feed = feed;
    }
  }
  return response;
});

const source5Adapter = createAnimesaltAdapter({
  resolveAniListIdentity: async (tmdbId, tmdbSeasonId, signal) => {
    const auditContext = adapterAuditStorage.getStore();
    if (auditContext?.identity) auditContext.identity.mappingAttempted = true;
    const anilistId = await source5IdentityResolver(tmdbId, tmdbSeasonId, signal);
    // Concurrent calls share the resolver's one cached TSV index. A lookup that
    // caused the fetch has its exact snapshot in AsyncLocalStorage; coalesced and
    // cached lookups read the resolver-instance snapshot installed before it
    // returns. The audit only treats that snapshot as corroboration when it
    // selects the exact same unique AniList ID as the production resolver.
    const snapshot = auditContext?.source5CrosswalkSnapshot || source5CrosswalkSnapshot;
    const index = snapshot?.index || null;
    const candidates = index
      ? animeApiAniListCandidates(index, tmdbId, tmdbSeasonId)
      : [];
    const seriesCandidates = index ? (index.byTmdbId.get(String(tmdbId))?.size ?? 0) : null;
    const seasonCandidates = index && tmdbSeasonId
      ? (index.byTmdbSeasonId.get(`${tmdbId}:${tmdbSeasonId}`)?.size ?? 0)
      : null;
    const indexMatchesResolvedIdentity = anilistId === null
      ? null
      : candidates.length === 1 && candidates[0] === anilistId;
    if (auditContext?.identity) {
      auditContext.identity = {
        mappingAttempted: true,
        feed: snapshot?.feed || null,
        feedScope: auditContext?.source5CrosswalkSnapshot
          ? 'lookup-fetch-snapshot'
          : snapshot
            ? 'shared-resolver-cache-snapshot'
            : 'not-observed',
        candidateCount: index ? candidates.length : null,
        seriesCandidateCount: seriesCandidates,
        exactSeasonCandidateCount: seasonCandidates,
        uniqueIdentity: anilistId !== null,
        indexMatchesResolvedIdentity,
        identityEvidenceStatus: anilistId === null
          ? 'no-unique-id-from-resolver'
          : indexMatchesResolvedIdentity
            ? 'unique-id-matches-observed-crosswalk'
            : 'resolver-id-not-confirmed-by-observed-crosswalk',
      };
    }
    return anilistId;
  },
});

// Keep the legacy/Citadel lane out of scope even when this script is invoked
// outside the workflow that also sets the same kill switch.
process.env.ELFURA_CITADEL_ENABLED = '0';
const appConfig = loadBackendConfig({
  ELFURA_SECRET: process.env.ELFURA_SECRET || 'source-coverage-live-audit-only',
  OPENSUBTITLES_ENABLED: '0',
  REQUIRE_PLAYBACK_TOKEN: '0',
  RATE_LIMIT_PER_MIN: '1000',
  RELAY_MODE: 'full',
  RESOLVE_TIMEOUT_MS: process.env.RESOLVE_TIMEOUT_MS || '15000',
  TMDB_TIMEOUT_MS: process.env.TMDB_TIMEOUT_MS || '8000',
});
process.env.ROXY_DATA_DIR ||= `${process.env.RUNNER_TEMP || tmpdir()}/elfura-source-coverage-live-audit-${process.pid}`;
const app = createBackendServer({
  ...appConfig,
  isProd: false,
  requireToken: false,
  bindTokenIp: false,
  allowedOrigins: ['https://audit.elfura.invalid'],
  rateLimitPerMin: 1000,
  relayMode: 'full',
});
const registry = app.registry;
if (registry.adapters.some(adapter => adapter.id === 'source-1' && adapter.enabled())) {
  throw new Error('Source 1/Citadel must remain disabled during the Sources 2–6 audit');
}
registry.adapters = registry.adapters.map(adapter => {
  if (adapter.id === 'source-2') return source2Adapter;
  if (adapter.id === 'source-4') return source4Adapter;
  if (adapter.id === 'source-5') return source5Adapter;
  return adapter;
});

for (const adapter of registry.adapters) {
  const originalResolve = adapter.resolve.bind(adapter);
  adapter.resolve = (query) => {
    const diagnostics = [];
    const started = Date.now();
    const auditContext = {
      epoch: observationEpoch,
      sourceId: adapter.id,
      key: auditQueryKey(query),
      ...(adapter.id === 'source-2' ? { provider: { requests: {}, responses: {}, calls: [] } } : {}),
      ...(adapter.id === 'source-4' ? { source4: { calls: [] } } : {}),
      ...(adapter.id === 'source-5'
        ? { identity: { mappingAttempted: false, feed: null }, source5CrosswalkSnapshot: null }
        : {}),
    };
    return adapterAuditStorage.run(auditContext, async () => {
      try {
        const result = await originalResolve({ ...query, diag: diagnostics });
        const row = {
          epoch: auditContext.epoch,
          sourceId: adapter.id,
          key: auditContext.key,
          ms: Date.now() - started,
          ...rawSummary(result, diagnostics, adapter.id === 'source-2'
            ? { provider: auditContext.provider }
            : adapter.id === 'source-4'
              ? { provider: auditContext.source4 }
              : adapter.id === 'source-5'
                ? { identity: auditContext.identity }
                : {}),
        };
        rawObservations.push(row);
        return result;
      } catch (error) {
        rawObservations.push({
          epoch: auditContext.epoch,
          sourceId: adapter.id,
          key: auditContext.key,
          ms: Date.now() - started,
          rawCandidates: 0,
          ...(adapter.id === 'source-2' ? { provider: auditContext.provider } : {}),
          ...(adapter.id === 'source-4' ? { provider: auditContext.source4 } : {}),
          ...(adapter.id === 'source-5' ? { identity: auditContext.identity } : {}),
          adapterError: error instanceof Error ? error.name : 'Error',
          diagnostics: diagnostics.map(row => ({ adapter: row.adapter, stage: row.detail || row.status || null })),
        });
        throw error;
      }
    });
  };
}

const allowedRunModes = new Set(['all', 'focused', 'combined']);
const mode = process.env.AUDIT_MODE || 'all';
if (!allowedRunModes.has(mode)) throw new Error(`AUDIT_MODE must be one of: ${[...allowedRunModes].join(', ')}`);
const requestedSource = process.env.AUDIT_SOURCE || '';
if (mode === 'focused' && !SOURCE_IDS.includes(requestedSource)) throw new Error('AUDIT_SOURCE is not an approved source id');

const appUrl = await new Promise((resolve, reject) => {
  app.server.once('error', reject);
  app.server.listen(0, '127.0.0.1', () => {
    const address = app.server.address();
    if (!address || typeof address === 'string') return reject(new Error('local audit backend failed to bind'));
    resolve(`http://127.0.0.1:${address.port}`);
  });
});

let browser;
let auditPage;
const combinedBrowserSourcesSwitched = new Set();
const report = { mode, focused: [], combined: [], distinctness: [], browser: [], issues: [] };

function clearResolverState() {
  observationEpoch++;
  registry.ramCache.clear();
  registry.segmentCache.clear();
  registry.finishedLate.clear();
  registry.finishedLateBytes = 0;
  registry.lateResponseCache.clear();
  rawObservations.length = 0;
}

function pendingAdaptersForQuery(query) {
  const sourceIds = query.sourceId ? [query.sourceId] : SOURCE_IDS;
  return sourceIds.filter(sourceId => registry.inFlight.has(
    `${sourceId}:${query.type}:${query.tmdbId}:${query.anilistId ?? ''}:${query.anilistEpisode ?? 0}:${query.season ?? 0}:${query.episode ?? 0}`,
  ));
}

function reportObservation(sourceId, query) {
  const key = auditQueryKey(query);
  return [...rawObservations].reverse().find(row => row.epoch === observationEpoch && row.sourceId === sourceId && row.key === key) || null;
}

function makeQuery(sample, sourceId) {
  return {
    type: sample.type,
    tmdbId: sample.tmdbId,
    ...(sample.season !== undefined ? { season: sample.season } : {}),
    ...(sample.episode !== undefined ? { episode: sample.episode } : {}),
    ...(sample.anilistId ? { anilistId: sample.anilistId } : {}),
    ...(sample.anilistEpisode !== undefined ? { anilistEpisode: sample.anilistEpisode } : {}),
    ...(sourceId ? { sourceId } : {}),
  };
}

function isRelaySuccessStatus(status) {
  return (status >= 200 && status < 300) || status === 304;
}

function summarizeRelayStatuses(statuses) {
  const successful = statuses.filter(status => status >= 200 && status < 300).length;
  const notModified = statuses.filter(status => status === 304).length;
  return {
    requests: statuses.length,
    successful,
    notModified,
    failed: statuses.filter(status => status < 200 || (status >= 300 && status !== 304)).length,
    relayObserved: successful > 0 || notModified > 0,
    statuses: statuses.slice(0, 20),
  };
}

function relayMediaResponseCount(type, responses, mainUrl, mainResponseAtMs = null) {
  const main = responses.find(response =>
    response.url === mainUrl && isRelaySuccessStatus(response.status));
  if (!main) return 0;
  if (type === 'mp4') return 1;
  const afterMainAt = mainResponseAtMs ?? main.atMs;
  return responses.filter(response =>
    response.url !== mainUrl &&
    response.atMs >= afterMainAt &&
    isRelaySuccessStatus(response.status)).length;
}

function responseSummary(sample, result, observationRows, coalescedBeforeInitial = []) {
  const sources = result?.sources || [];
  const key = auditQueryKey(makeQuery(sample));
  const summarizeAttempt = row => ({
    ms: row.ms,
    candidates: row.rawCandidates ?? 0,
    uniqueUrls: row.uniqueUrls ?? 0,
    duplicateUrls: row.duplicateUrls ?? 0,
    types: row.types || {},
    qualities: row.qualities || {},
    reportedLanguageCounts: row.reportedLanguageCounts || {},
    ...(row.provider ? { provider: row.provider } : {}),
    ...(row.identity ? { identity: row.identity } : {}),
    ...(row.source2Stages ? { source2Stages: row.source2Stages } : {}),
    ...(row.nxshaLanes ? { nxshaLanes: row.nxshaLanes } : {}),
    ...(row.source5Stages ? { source5Stages: row.source5Stages } : {}),
    ...(row.source6Stages ? { source6Stages: row.source6Stages } : {}),
    ...(row.adapterError ? { adapterError: row.adapterError } : {}),
  });
  return {
    sample: sample.key,
    title: sample.title,
    type: sample.type,
    tmdbId: sample.tmdbId,
    ...(sample.anilistId ? { explicitAniListRoute: true } : {}),
    raw: Object.fromEntries(SOURCE_IDS.map(id => {
      const rows = observationRows.filter(row => row.epoch === observationEpoch && row.sourceId === id && row.key === key);
      const last = rows.at(-1);
      const listedOptions = sources.filter(option => option.sourceId === id).length;
      return [id, last ? {
        adapterCalls: rows.length,
        ...summarizeAttempt(last),
        listedOptions,
        rawCandidateMinusListedOptionDelta: (last.rawCandidates ?? 0) - listedOptions,
        ...(rows.length > 1 ? { attempts: rows.slice(-8).map(summarizeAttempt) } : {}),
      } : {
        adapterCalls: 0,
        listedOptions,
        status: coalescedBeforeInitial.includes(id)
          ? 'shared-in-flight-result-no-new-adapter-observation'
          : 'not-returned-within-resolution-window',
      }];
    })),
    options: sourceOptionSummary(sources),
    sharedFingerprints: sharedFingerprintSummary(sources),
    sourceGroups: result?.sourceGroups || [],
    pendingSources: result?.pendingSources || [],
    primarySource: result?.primary?.sourceId || null,
    totalOptions: sources.length,
  };
}

async function runFocusedCase(sourceId, sample) {
  clearResolverState();
  const query = makeQuery(sample, sourceId);
  const coalescedBeforeInitial = pendingAdaptersForQuery(query);
  const result = await withDeadline(
    registry.resolvePlayback(query),
    RESOLVE_TIMEOUT_MS + 10_000,
    'focused-resolve-deadline',
  );
  const options = (result?.sources || []).filter(option => option.sourceId === sourceId);
  const observation = reportObservation(sourceId, query);
  const row = {
    sourceId,
    sample: sample.key,
    title: sample.title,
    resolve: {
      elapsedMs: observation?.ms ?? null,
      adapterObservation: observation ? 'captured' : coalescedBeforeInitial.includes(sourceId)
        ? 'shared-in-flight-result-no-new-adapter-observation'
        : 'not-returned-within-resolution-window',
      coalescedInFlightBeforeResolve: coalescedBeforeInitial.includes(sourceId),
      rawCandidates: observation?.rawCandidates ?? 0,
      uniqueUrls: observation?.uniqueUrls ?? 0,
      duplicateUrls: observation?.duplicateUrls ?? 0,
      types: observation?.types ?? {},
      qualities: observation?.qualities ?? {},
      reportedLanguageCounts: observation?.reportedLanguageCounts ?? {},
      options: options.length,
      rawCandidateMinusListedOptionDelta: (observation?.rawCandidates ?? 0) - options.length,
      distinctFingerprints: new Set(options.map(option => option.fingerprint).filter(Boolean)).size,
      live: options.filter(option => !option.livenessUnverified).length,
      unverified: options.filter(option => option.livenessUnverified).length,
      samples: options.slice(0, 8).map(safeOption),
      ...(observation?.provider ? { provider: observation.provider } : {}),
      ...(observation?.identity ? { identity: observation.identity } : {}),
      ...(observation?.source2Stages ? { source2Stages: observation.source2Stages } : {}),
      ...(observation?.nxshaLanes ? { nxshaLanes: observation.nxshaLanes } : {}),
      ...(observation?.source5Stages ? { source5Stages: observation.source5Stages } : {}),
      ...(observation?.source6Stages ? { source6Stages: observation.source6Stages } : {}),
    },
  };
  if (options.length) {
    row.browser = await playOptions(sample, result, options.slice(0, 1), false);
    if (!row.browser?.videoDecoded) {
      console.log(`::warning title=SourceLivePlayback::${JSON.stringify({ sourceId, sample: sample.key, outcome: 'option-returned-but-browser-did-not-decode', browser: row.browser })}`);
    } else if (!row.browser.playbackThroughRelay) {
      report.issues.push({
        type: 'browser-playback-not-relayed',
        sample: sample.key,
        sourceId,
        currentSourceRelayed: row.browser.currentSourceRelayed === true,
        targetRelayResponseStatus: row.browser.targetRelayResponseStatus ?? null,
        relayMediaResponses: row.browser.relayMediaResponses ?? 0,
        relay: row.browser.relay,
      });
    }
  } else {
    row.browser = { videoDecoded: false, stage: 'no-candidate' };
    console.log(`::warning title=SourceLiveCoverage::${JSON.stringify({ sourceId, sample: sample.key, outcome: 'no-option', rawCandidates: row.resolve.rawCandidates, pending: result?.pendingSources || [], identity: observation?.identity || null })}`);
  }
  report.focused.push(row);
  console.log(`::notice title=SourceFocusedSample::${JSON.stringify(row)}`);
  return row;
}

async function playOptions(sample, result, options, combined, selectedOption = null) {
  if (!options.length) return { videoDecoded: false, stage: 'no-candidate' };
  const primary = selectedOption || result?.primary || options[0];
  const playback = {
    ...result,
    primary,
    sources: result?.sources?.length ? result.sources : options,
    sourceGroups: result?.sourceGroups || [...new Set(options.map(option => option.sourceId))],
    pendingSources: [],
    waveUpdates: false,
  };
  const path = sample.type === 'movie'
    ? `/embed/movie/${sample.tmdbId}`
    : `/embed/tv/${sample.tmdbId}/${sample.season ?? 1}/${sample.episode ?? 1}`;
  const target = new URL(path, appUrl);
  target.searchParams.set('autoplay', '1');
  if (sample.anilistId) target.searchParams.set('anilist', sample.anilistId);
  if (sample.anilistEpisode !== undefined) target.searchParams.set('anilistEpisode', String(sample.anilistEpisode));
  const page = auditPage;
  const routeHandler = route => route.fulfill({ status: 200, json: playback });
  const relayStatuses = [];
  const relayResponses = [];
  const responseHandler = response => {
    try {
      const responseUrl = new URL(response.url());
      if (responseUrl.pathname === '/api/v1/stream') {
        const evidence = { url: responseUrl.href, status: response.status(), atMs: Date.now() };
        relayStatuses.push(evidence.status);
        relayResponses.push(evidence);
      }
    } catch { /* omit malformed response metadata */ }
  };
  const startedAt = Date.now();
  let initial = null;
  let targetTime = null;
  let frameHash = null;
  let frameError = null;
  try {
    page.on('response', responseHandler);
    await page.route('**/api/v1/playback**', routeHandler);
    await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await page.waitForFunction(() => {
      const video = window.__elfura?.player?.video;
      return video && video.videoWidth > 0 && video.videoHeight > 0 && video.currentTime > 0.5 &&
        typeof video.getVideoPlaybackQuality === 'function' && video.getVideoPlaybackQuality().totalVideoFrames > 0;
    }, null, { timeout: BROWSER_TIMEOUT_MS });
    initial = await page.evaluate(async () => {
      const player = window.__elfura?.player;
      const video = player?.video;
      if (!player || !video) throw new Error('player-not-ready');
      let audioRms = 0;
      let audioTrackCount = 0;
      let context;
      let source;
      try {
        const stream = video.captureStream();
        audioTrackCount = stream.getAudioTracks().length;
        if (audioTrackCount) {
          context = new AudioContext();
          await context.resume();
          source = context.createMediaStreamSource(stream);
          const analyser = context.createAnalyser();
          analyser.fftSize = 1024;
          source.connect(analyser);
          const data = new Float32Array(analyser.fftSize);
          const until = Date.now() + 1200;
          while (Date.now() < until) {
            analyser.getFloatTimeDomainData(data);
            let sum = 0;
            for (const value of data) sum += value * value;
            audioRms = Math.max(audioRms, Math.sqrt(sum / data.length));
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          source.disconnect();
          await context.close();
        }
      } catch {
        try { source?.disconnect(); } catch { /* ignore */ }
        try { await context?.close(); } catch { /* ignore */ }
      }
      const duration = Number.isFinite(video.duration) ? video.duration : null;
      let currentSourceRelayed = false;
      let currentSourceRelayUrl = null;
      try {
        const currentUrl = new URL(player.currentSource?.url || '', location.href);
        currentSourceRelayed = currentUrl.origin === location.origin && currentUrl.pathname === '/api/v1/stream';
        currentSourceRelayUrl = currentUrl.href;
      } catch { /* current source is absent or not a URL */ }
      return {
        width: video.videoWidth,
        height: video.videoHeight,
        duration,
        time: video.currentTime,
        frames: video.getVideoPlaybackQuality().totalVideoFrames,
        audioTrackCount,
        audioRms: Math.round(audioRms * 100_000) / 100_000,
        sourceId: player.currentSource?.sourceId || null,
        optionId: player.currentSource?.id || null,
        currentSourceRelayed,
        currentSourceRelayUrl,
        audioTracks: player.getAudioTracks().map(track => track.lang || 'und').slice(0, 12),
        qualityLevels: player.getQualityLevels().map(level => level.height).filter(height => height > 0).slice(0, 12),
        sourceButtons: [...document.querySelectorAll('.elf-source-seg')]
          .map(button => button.textContent?.trim()).filter(Boolean).slice(0, 8),
      };
    });
    targetTime = initial.duration && initial.duration > 60
      ? Math.min(300, Math.max(30, Math.floor(initial.duration * 0.3)))
      : null;
    if (targetTime !== null) {
      try {
        await page.evaluate(time => { window.__elfura.player.video.currentTime = time; }, targetTime);
        await page.waitForFunction(time => {
          const video = window.__elfura?.player?.video;
          return video && !video.seeking && video.currentTime >= time && video.readyState >= 2;
        }, targetTime, { timeout: 20_000 });
        const pixels = await page.evaluate(() => {
          const video = window.__elfura.player.video;
          const canvas = document.createElement('canvas');
          canvas.width = 64;
          canvas.height = 36;
          const context = canvas.getContext('2d');
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          return [...context.getImageData(0, 0, canvas.width, canvas.height).data];
        });
        frameHash = createHash('sha256').update(Buffer.from(pixels)).digest('hex').slice(0, 16);
      } catch (error) {
        frameError = error instanceof Error ? error.name : 'FrameSampleError';
      }
    }
    const relay = summarizeRelayStatuses(relayStatuses);
    const videoDecoded = initial.width > 0 && initial.height > 0 && initial.frames > 0;
    const targetRelayStatuses = relayResponses
      .filter(response => response.url === initial.currentSourceRelayUrl)
      .map(response => response.status);
    const targetRelayStatus = targetRelayStatuses.find(isRelaySuccessStatus) ?? targetRelayStatuses.at(-1) ?? null;
    const relayMediaResponses = relayMediaResponseCount(primary.type, relayResponses, initial.currentSourceRelayUrl);
    const selectedOptionLoaded = initial.sourceId === primary.sourceId && initial.optionId === primary.id;
    const playbackThroughRelay = videoDecoded && selectedOptionLoaded &&
      initial.currentSourceRelayed && relayMediaResponses > 0;
    const { currentSourceRelayUrl: _internalRelayUrl, ...safeInitial } = initial;
    return {
      videoDecoded,
      selectedOptionLoaded,
      playbackThroughRelay,
      targetRelayResponseStatus: targetRelayStatus,
      relayMediaResponses,
      elapsedMs: Date.now() - startedAt,
      ...safeInitial,
      targetTime,
      frameHash,
      ...(frameError ? { frameError } : {}),
      relay,
      combined,
      option: safeOption(primary),
    };
  } catch (error) {
    const relay = summarizeRelayStatuses(relayStatuses);
    const videoDecoded = Boolean(initial && initial.width > 0 && initial.height > 0 && initial.frames > 0);
    const targetRelayStatuses = initial?.currentSourceRelayUrl
      ? relayResponses.filter(response => response.url === initial.currentSourceRelayUrl).map(response => response.status)
      : [];
    const targetRelayStatus = targetRelayStatuses.find(isRelaySuccessStatus) ?? targetRelayStatuses.at(-1) ?? null;
    const relayMediaResponses = initial?.currentSourceRelayUrl
      ? relayMediaResponseCount(primary.type, relayResponses, initial.currentSourceRelayUrl)
      : 0;
    const selectedOptionLoaded = Boolean(initial && initial.sourceId === primary.sourceId && initial.optionId === primary.id);
    const playbackThroughRelay = Boolean(videoDecoded && selectedOptionLoaded &&
      initial?.currentSourceRelayed && relayMediaResponses > 0);
    const safeInitial = initial ? { ...initial } : null;
    if (safeInitial) delete safeInitial.currentSourceRelayUrl;
    return {
      videoDecoded,
      selectedOptionLoaded,
      playbackThroughRelay,
      targetRelayResponseStatus: targetRelayStatus,
      relayMediaResponses,
      elapsedMs: Date.now() - startedAt,
      ...(safeInitial || {}),
      stage: /TimeoutError|audit-deadline/.test(error?.name || error?.message || '') ? 'timeout' : 'browser-error',
      error: error instanceof Error ? error.name : 'Error',
      ...(frameError ? { frameError } : {}),
      relay,
      option: safeOption(primary),
    };
  } finally {
    page.off('response', responseHandler);
    await page.unroute('**/api/v1/playback**', routeHandler).catch(() => {});
  }
}

async function runFocused(sourceIds = SOURCE_IDS) {
  const episodes = new Map();
  for (const sourceId of sourceIds) {
    for (const sample of focusedCases[sourceId]) {
      const row = await runFocusedCase(sourceId, sample);
      if (sample.episode && /-s1e[12]$/.test(sample.key)) {
        const base = `${sourceId}:${sample.key.replace(/-s1e[12]$/, '')}`;
        const existing = episodes.get(base) || {};
        existing[sample.episode] = row;
        episodes.set(base, existing);
      }
    }
  }
  for (const [key, pair] of episodes) {
    const first = pair[1];
    const second = pair[2];
    if (!first || !second) continue;
    const firstFp = first.resolve.samples?.[0]?.fingerprint || null;
    const secondFp = second.resolve.samples?.[0]?.fingerprint || null;
    const firstFrame = first.browser?.playbackThroughRelay ? first.browser.frameHash || null : null;
    const secondFrame = second.browser?.playbackThroughRelay ? second.browser.frameHash || null : null;
    const fingerprintDistinct = !!firstFp && !!secondFp && firstFp !== secondFp;
    const framesDistinct = !!firstFrame && !!secondFrame && firstFrame !== secondFrame;
    const outcome = {
      source: key.split(':')[0],
      title: key.split(':').slice(1).join(':'),
      e1Options: first.resolve.options,
      e2Options: second.resolve.options,
      fingerprintDistinct,
      frameDistinct: framesDistinct,
      status: firstFrame && secondFrame ? (framesDistinct ? 'distinct-playback' : 'same-frame') : 'inconclusive-upstream-or-playback',
    };
    report.distinctness.push(outcome);
    if (firstFrame && secondFrame && !framesDistinct) report.issues.push(outcome);
    console.log(`::notice title=EpisodeDistinctness::${JSON.stringify(outcome)}`);
  }
}

async function resolveCombined(sample) {
  clearResolverState();
  const query = makeQuery(sample, null);
  const coalescedBeforeInitial = pendingAdaptersForQuery(query);
  const initialStarted = Date.now();
  let result = await withDeadline(
    registry.resolvePlayback(query),
    RESOLVE_TIMEOUT_MS + 10_000,
    'combined-resolve-deadline',
  );
  const snapshots = [{
    atMs: Date.now() - initialStarted,
    options: sourceOptionSummary(result?.sources || []),
    pendingSources: result?.pendingSources || [],
  }];
  const pollDelays = [700, 1_200, 1_600, 2_200, 3_200, 5_000, 7_000, 9_000];
  let waitedMs = 0;
  for (let index = 0; index < pollDelays.length && (result?.pendingSources || []).length; index++) {
    const delay = pollDelays[index];
    await new Promise(resolve => setTimeout(resolve, delay));
    waitedMs += delay;
    result = await registry.resolvePlayback({ ...query, late: true, ...(index >= 2 ? { retryMissing: true } : {}) });
    snapshots.push({
      atMs: Date.now() - initialStarted,
      options: sourceOptionSummary(result?.sources || []),
      pendingSources: result?.pendingSources || [],
    });
  }
  const summary = responseSummary(sample, result, rawObservations, coalescedBeforeInitial);
  const row = {
    ...summary,
    coalescedInFlightBeforeResolve: coalescedBeforeInitial,
    initialElapsedMs: snapshots[0]?.atMs ?? 0,
    lateWaitMs: waitedMs,
    snapshots,
  };
  report.combined.push(row);
  console.log(`::notice title=CombinedSourceCoverage::${JSON.stringify(row)}`);
  if (!result?.sources?.length) {
    console.log(`::warning title=CombinedSourceCoverage::${JSON.stringify({ sample: sample.key, outcome: 'no-playable-options', pending: result?.pendingSources || [] })}`);
    return { row, result };
  }

  const targetOptions = result.sources.filter(option => SOURCE_IDS.includes(option.sourceId));
  const distinctIds = [...new Set(targetOptions.map(option => option.sourceId))];
  const expectedLabels = distinctIds.map(id => {
    const optionLabel = String(targetOptions.find(option => option.sourceId === id)?.label || '').split('·')[0].trim();
    return optionLabel || `Source ${id.split('-')[1]}`;
  });
  const browserResult = await playOptions(sample, result, targetOptions, true, targetOptions[0]);
  const groupButtons = browserResult.sourceButtons || [];
  const buttonsApplicable = distinctIds.length > 1;
  const visibleGroups = buttonsApplicable ? expectedLabels.filter(label => groupButtons.includes(label)) : [];
  const groupsResult = {
    sample: sample.key,
    sourceIds: distinctIds,
    expectedLabels,
    visibleGroups: groupButtons,
    buttonsApplicable,
    expectedVisibleCount: buttonsApplicable ? expectedLabels.length : 0,
    visibleExpectedCount: visibleGroups.length,
    check: !buttonsApplicable
      ? 'not-applicable-single-source'
      : browserResult.videoDecoded
        ? 'asserted-after-browser-decode'
        : 'inconclusive-playback-not-decoded',
    playbackThroughRelay: browserResult.playbackThroughRelay === true,
    browser: browserResult,
  };
  report.browser.push(groupsResult);
  console.log(`::notice title=CombinedSourceButtons::${JSON.stringify(groupsResult)}`);
  if (browserResult.videoDecoded && distinctIds.length > 1 && visibleGroups.length < distinctIds.length) {
    report.issues.push({ type: 'combined-source-buttons-missing', sample: sample.key, expected: expectedLabels, visible: groupButtons });
  }
  if (browserResult.videoDecoded && !browserResult.playbackThroughRelay) {
    report.issues.push({
      type: 'browser-playback-not-relayed',
      sample: sample.key,
      sourceId: browserResult.sourceId || null,
      currentSourceRelayed: browserResult.currentSourceRelayed === true,
      targetRelayResponseStatus: browserResult.targetRelayResponseStatus ?? null,
      relayMediaResponses: browserResult.relayMediaResponses ?? 0,
      relay: browserResult.relay,
    });
  }
  if (browserResult.playbackThroughRelay && browserResult.sourceId) {
    // The primary source was already exercised above; do not treat its active
    // source button (which opens the server panel) as a group switch.
    combinedBrowserSourcesSwitched.add(browserResult.sourceId);
  }

  // Click the actual source button once for each group that appears across the
  // combined live samples, then verify that a new media resource and relayed
  // media response play. Later titles may introduce more sources.
  for (const sourceId of SOURCE_IDS) {
    const option = targetOptions.find(candidate => candidate.sourceId === sourceId);
    if (!option || combinedBrowserSourcesSwitched.has(sourceId)) continue;
    combinedBrowserSourcesSwitched.add(sourceId);
    const switched = await switchAndPlay(option);
    report.browser.push({ sample: sample.key, switchedSource: sourceId, ...switched });
    if (switched.clickedSourceButton && !switched.sourceChanged) {
      report.issues.push({
        type: 'source-switch-button-did-not-change-group',
        sample: sample.key,
        sourceId,
        stage: switched.stage || null,
      });
    } else if (
      browserResult.videoDecoded &&
      !switched.clickedSourceButton &&
      switched.stage !== 'target-source-already-active'
    ) {
      report.issues.push({
        type: 'source-button-not-operable',
        sample: sample.key,
        sourceId,
        stage: switched.stage || null,
      });
    }
    if (switched.played && !switched.playbackThroughRelay) {
      report.issues.push({
        type: 'switched-playback-not-relayed',
        sample: sample.key,
        sourceId,
        currentSourceRelayed: switched.currentSourceRelayed === true,
        targetRelayResponseStatus: switched.targetRelayResponseStatus ?? null,
        relayMediaResponses: switched.relayMediaResponses ?? 0,
        mediaResourceChanged: switched.mediaResourceChanged === true,
        sameRelayUrlAsPrevious: switched.sameRelayUrlAsPrevious === true,
        relay: switched.relay,
      });
    }
    console.log(`::notice title=CombinedSourcePlayback::${JSON.stringify({ sample: sample.key, sourceId, ...switched })}`);
  }
  return { row, result };
}

async function switchAndPlay(option) {
  const page = auditPage;
  const startedAt = Date.now();
  const relayStatuses = [];
  const relayResponses = [];
  let expectedRelayUrl = null;
  let expectedRelayIsElfura = false;
  let clickAtMs = null;
  const targetRelayRequests = new Set();
  let targetRelayStatus = null;
  let targetRelayResponseAtMs = null;
  let resolveTargetRelayStatus;
  const targetRelayStatusPromise = new Promise(resolve => { resolveTargetRelayStatus = resolve; });
  let targetRelayTimer = null;
  const requestHandler = request => {
    try {
      const requestUrl = new URL(request.url());
      if (
        expectedRelayUrl &&
        clickAtMs !== null &&
        Date.now() >= clickAtMs &&
        requestUrl.pathname === '/api/v1/stream' &&
        requestUrl.href === expectedRelayUrl
      ) {
        targetRelayRequests.add(request);
      }
    } catch { /* omit malformed request metadata */ }
  };
  const responseHandler = response => {
    try {
      const responseUrl = new URL(response.url());
      if (responseUrl.pathname !== '/api/v1/stream') return;
      const evidence = { url: responseUrl.href, status: response.status(), atMs: Date.now() };
      relayStatuses.push(evidence.status);
      relayResponses.push(evidence);
      if (targetRelayRequests.has(response.request())) {
        targetRelayStatus = evidence.status;
        if (isRelaySuccessStatus(evidence.status) && targetRelayResponseAtMs === null) {
          targetRelayResponseAtMs = evidence.atMs;
          resolveTargetRelayStatus?.(evidence.status);
        }
      }
    } catch { /* omit malformed response metadata */ }
  };
  let clickedSourceButton = false;
  let clickedButtonLabel = null;
  let fromSourceId = null;
  let sourceChanged = null;
  let sameRelayUrlAsPrevious = false;
  try {
    page.on('request', requestHandler);
    page.on('response', responseHandler);
    const switchAttempt = await page.evaluate(({ sourceId, optionId }) => {
      const player = window.__elfura?.player;
      if (!player) return { accepted: false, stage: 'player-not-ready' };
      const target = player.getSources().find(candidate => candidate.sourceId === sourceId);
      if (!target) return { accepted: false, stage: 'target-source-not-listed' };
      const buttonLabel = String(target.label || '').split('·')[0].trim() || sourceId;
      const button = [...document.querySelectorAll('.elf-source-seg')]
        .find(candidate => candidate.textContent?.trim() === buttonLabel);
      if (!button || button.getClientRects().length === 0) {
        return { accepted: false, stage: 'source-button-not-visible', buttonLabel };
      }
      if (target.id !== optionId) {
        return {
          accepted: false,
          stage: 'source-button-option-order-mismatch',
          buttonLabel,
          buttonOptionId: target.id,
          expectedOptionId: optionId,
        };
      }
      const fromSourceId = player.currentSource?.sourceId || null;
      if (fromSourceId === sourceId) {
        return { accepted: false, stage: 'target-source-already-active', fromSourceId, buttonLabel };
      }
      return {
        accepted: true,
        fromSourceId,
        buttonLabel,
        targetOptionId: target.id,
        relayUrl: target.url,
        fromRelayUrl: player.currentSource?.url || null,
        fromMediaSrc: player.video?.currentSrc || player.video?.src || '',
      };
    }, { sourceId: option.sourceId, optionId: option.id });
    if (!switchAttempt?.accepted) {
      return {
        played: false,
        playbackThroughRelay: false,
        clickedSourceButton: false,
        stage: switchAttempt?.stage || 'source-button-switch-rejected',
        ...(switchAttempt || {}),
      };
    }
    fromSourceId = switchAttempt.fromSourceId;
    try {
      const pageUrl = new URL(page.url());
      const targetRelayUrl = new URL(switchAttempt.relayUrl, pageUrl);
      expectedRelayUrl = targetRelayUrl.href;
      expectedRelayIsElfura = targetRelayUrl.origin === pageUrl.origin && targetRelayUrl.pathname === '/api/v1/stream';
      sameRelayUrlAsPrevious = Boolean(switchAttempt.fromRelayUrl) &&
        new URL(switchAttempt.fromRelayUrl, pageUrl).href === expectedRelayUrl;
    } catch {
      expectedRelayUrl = null;
      expectedRelayIsElfura = false;
    }
    if (sameRelayUrlAsPrevious || !expectedRelayUrl) {
      targetRelayStatus = null;
      resolveTargetRelayStatus?.(null);
    } else {
      targetRelayTimer = setTimeout(() => resolveTargetRelayStatus?.(null), 15_000);
    }
    clickAtMs = Date.now();
    await page.getByRole('button', { name: switchAttempt.buttonLabel, exact: true }).click({ timeout: 10_000 });
    clickedSourceButton = true;
    clickedButtonLabel = switchAttempt.buttonLabel;
    await page.waitForFunction(({ sourceId, optionId }) => {
      const current = window.__elfura?.player?.currentSource;
      return current?.sourceId === sourceId && current?.id === optionId;
    }, { sourceId: option.sourceId, optionId: switchAttempt.targetOptionId }, { timeout: 15_000 });
    sourceChanged = switchAttempt.fromSourceId !== option.sourceId;
    const relayResponseStatus = await targetRelayStatusPromise;
    if (relayResponseStatus !== null) targetRelayStatus = relayResponseStatus;
    if (!isRelaySuccessStatus(relayResponseStatus) || sameRelayUrlAsPrevious) {
      return {
        played: false,
        playbackThroughRelay: false,
        clickedSourceButton,
        buttonLabel: clickedButtonLabel,
        stage: sameRelayUrlAsPrevious
          ? 'relay-url-unchanged-across-source-switch'
          : relayResponseStatus === null
            ? targetRelayStatus === null
              ? 'target-relay-response-not-observed'
              : 'target-relay-response-failed'
            : 'target-relay-response-failed',
        fromSourceId,
        sourceId: option.sourceId,
        sourceChanged,
        targetRelayResponseStatus: targetRelayStatus,
        relayMediaResponses: 0,
        currentSourceRelayed: expectedRelayIsElfura,
        sameRelayUrlAsPrevious,
        relay: summarizeRelayStatuses(relayStatuses),
        option: safeOption(option),
      };
    }
    await page.waitForFunction(({ sourceId, optionId, previousMediaSrc }) => {
      const player = window.__elfura?.player;
      const video = player?.video;
      return player?.currentSource?.sourceId === sourceId && player.currentSource?.id === optionId &&
        video && (video.currentSrc || video.src || '') !== previousMediaSrc &&
        video.videoWidth > 0 && video.currentTime > 0.5 && video.readyState >= 2 &&
        video.getVideoPlaybackQuality().totalVideoFrames > 0;
    }, {
      sourceId: option.sourceId,
      optionId: option.id,
      previousMediaSrc: switchAttempt.fromMediaSrc,
    }, { timeout: BROWSER_TIMEOUT_MS });
    const state = await page.evaluate(() => {
      const player = window.__elfura.player;
      const video = player.video;
      let currentSourceRelayed = false;
      try {
        const currentUrl = new URL(player.currentSource?.url || '', location.href);
        currentSourceRelayed = currentUrl.origin === location.origin && currentUrl.pathname === '/api/v1/stream';
      } catch { /* current source is absent or not a URL */ }
      return {
        sourceId: player.currentSource?.sourceId || null,
        optionId: player.currentSource?.id || null,
        width: video.videoWidth,
        height: video.videoHeight,
        duration: Number.isFinite(video.duration) ? video.duration : null,
        frames: video.getVideoPlaybackQuality().totalVideoFrames,
        currentSourceRelayed,
        mediaSrc: video.currentSrc || video.src || '',
        audioTracks: player.getAudioTracks().map(track => track.lang || 'und').slice(0, 12),
        qualityLevels: player.getQualityLevels().map(level => level.height).filter(height => height > 0).slice(0, 12),
      };
    });
    targetRelayStatus = relayResponseStatus;
    const relay = summarizeRelayStatuses(relayStatuses);
    const relayMediaResponses = relayMediaResponseCount(
      option.type,
      relayResponses,
      expectedRelayUrl,
      targetRelayResponseAtMs,
    );
    const mediaResourceChanged = state.mediaSrc !== switchAttempt.fromMediaSrc;
    const played = state.sourceId === option.sourceId && state.optionId === option.id &&
      state.width > 0 && state.frames > 0 && mediaResourceChanged;
    const playbackThroughRelay = played && state.currentSourceRelayed &&
      !sameRelayUrlAsPrevious && relayMediaResponses > 0;
    const stage = played
      ? null
      : state.sourceId !== option.sourceId || state.optionId !== option.id
        ? 'target-source-option-not-active'
        : !mediaResourceChanged
          ? 'media-resource-did-not-change-after-switch'
          : 'target-video-not-decoded';
    const { mediaSrc: _internalMediaSrc, ...safeState } = state;
    return {
      played,
      ...(stage ? { stage } : {}),
      playbackThroughRelay,
      clickedSourceButton: true,
      buttonLabel: switchAttempt.buttonLabel,
      sourceChanged: switchAttempt.fromSourceId !== state.sourceId,
      mediaResourceChanged,
      sameRelayUrlAsPrevious,
      targetRelayResponseStatus: targetRelayStatus,
      relayMediaResponses,
      fromSourceId: switchAttempt.fromSourceId,
      elapsedMs: Date.now() - startedAt,
      ...safeState,
      relay,
      option: safeOption(option),
    };
  } catch (error) {
    return {
      played: false,
      playbackThroughRelay: false,
      clickedSourceButton,
      ...(clickedButtonLabel ? { buttonLabel: clickedButtonLabel } : {}),
      elapsedMs: Date.now() - startedAt,
      stage: /TimeoutError/.test(error?.name || '') ? 'timeout' : 'switch-error',
      error: error instanceof Error ? error.name : 'Error',
      fromSourceId,
      sourceId: option.sourceId,
      sourceChanged,
      currentSourceRelayed: expectedRelayIsElfura,
      targetRelayResponseStatus: targetRelayStatus,
      relayMediaResponses: expectedRelayUrl
        ? relayMediaResponseCount(option.type, relayResponses, expectedRelayUrl, targetRelayResponseAtMs)
        : 0,
      sameRelayUrlAsPrevious,
      relay: summarizeRelayStatuses(relayStatuses),
      option: safeOption(option),
    };
  } finally {
    if (targetRelayTimer) clearTimeout(targetRelayTimer);
    page.off('request', requestHandler);
    page.off('response', responseHandler);
  }
}

try {
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
  });
  auditPage = await browser.newPage();

  if (mode === 'all' || mode === 'combined') {
    for (const sample of combinedCases) await resolveCombined(sample);
  }
  if (mode === 'all' || mode === 'focused') {
    await runFocused(mode === 'focused' ? [requestedSource] : SOURCE_IDS);
  }

  // A confirmed same-image episode pair is a concrete distinctness regression;
  // unavailable upstream samples remain visible as inconclusive, not fabricated.
  if (report.issues.length) {
    console.log(`::error title=SourceCoverageRegression::${JSON.stringify(report.issues)}`);
    process.exitCode = 1;
  }

  const reportPath = process.env.AUDIT_REPORT_PATH;
  if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      '# Source 2–6 live coverage audit',
      '',
      'Each count is measured on the real upstream response and the real Elfura registry/relay. A blank source is not assumed to be a bug; inspect the raw, liveness, pending, and playback stages below.',
      '',
      '## Focused source runs',
      '| Source | Sample | Raw candidates | Listed options | Live / unverified | Browser |',
      '|---|---|---:|---:|---:|---|',
      ...report.focused.map(row => `| ${row.sourceId} | ${row.sample} | ${row.resolve.rawCandidates} | ${row.resolve.options} | ${row.resolve.live} / ${row.resolve.unverified} | ${row.browser?.playbackThroughRelay ? 'relayed decode' : row.browser?.videoDecoded ? 'decoded; relay unverified' : row.browser?.stage || 'not run'} |`),
      '',
      '## Combined-source runs',
      '| Sample | Total options | Source 2 | Source 3 | Source 4 | Source 5 | Source 6 | Pending after late polling |',
      '|---|---:|---:|---:|---:|---:|---:|---|',
      ...report.combined.map(row => `| ${row.sample} | ${row.totalOptions} | ${row.options['source-2']?.options ?? 0} | ${row.options['source-3']?.options ?? 0} | ${row.options['source-4']?.options ?? 0} | ${row.options['source-5']?.options ?? 0} | ${row.options['source-6']?.options ?? 0} | ${row.pendingSources.join(', ') || 'none'} |`),
      '',
      '## Episode distinctness',
      '| Source | Title | E1 options | E2 options | Distinct fingerprints | Distinct decoded frames | Status |',
      '|---|---|---:|---:|---|---|---|',
      ...report.distinctness.map(row => `| ${row.source} | ${row.title} | ${row.e1Options} | ${row.e2Options} | ${row.fingerprintDistinct ? 'yes' : 'no / unknown'} | ${row.frameDistinct ? 'yes' : 'no / unknown'} | ${row.status} |`),
      '',
      `Audit issues (including confirmed regressions or missing relay proof): ${report.issues.length}. Missing or unsupported upstream results are reported rather than treated as a universal availability contract.`,
      '',
    ];
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'), 'utf8');
  }
  console.log(`::notice title=SourceCoverageFinalSummary::${JSON.stringify({ mode, focused: report.focused.length, combined: report.combined.length, distinctness: report.distinctness, issues: report.issues.length })}`);
} finally {
  await browser?.close().catch(() => {});
  await new Promise(resolve => app.server.close(() => resolve()));
  app.server.closeAllConnections?.();
}
