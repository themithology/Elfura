/**
 * AnimeSalt coverage and bounded concurrency research (GitHub Actions only).
 *
 * This probe distinguishes identity-map misses from upstream catalogue failures,
 * then checks any returned option through Elfura's production registry and full
 * stream relay. A Hindi label is not enough: when a separate Hindi audio playlist
 * is advertised, the test fetches one audio segment through the relay as well.
 * This is not a speech-recognition test; only the dedicated Chromium test proves
 * that the Hindi-labeled track decodes to audible audio for its sample episodes.
 */
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { DEFAULT_TMDB_FALLBACK_KEY, fetchTmdbMetadata } from '../../dist/backend/tmdb.js';
import { animeSaltEpisodeRouteFromAniList } from '../../dist/backend/sources/animesalt-identity.js';

const samples = [
  { title: 'Naruto', tmdb: '46260', anilist: '20', aliases: ['Naruto'] },
  { title: 'Spy × Family', tmdb: '120089', anilist: '140960', aliases: ['Spy x Family', 'SPY×FAMILY'] },
  { title: 'Jujutsu Kaisen', tmdb: '95479', anilist: '113415', aliases: ['Jujutsu Kaisen'] },
  { title: 'Demon Slayer', tmdb: '85937', anilist: '101922', aliases: ['Demon Slayer: Kimetsu no Yaiba', 'Kimetsu no Yaiba'] },
  { title: 'My Hero Academia', tmdb: '65930', anilist: '21459', aliases: ['My Hero Academia', 'Boku no Hero Academia'] },
  { title: 'One Piece', tmdb: '37854', anilist: '21', aliases: ['One Piece'] },
  { title: 'Attack on Titan', tmdb: '1429', anilist: '16498', aliases: ['Attack on Titan', 'Shingeki no Kyojin'] },
  { title: 'Black Clover', tmdb: '73223', anilist: '97940', aliases: ['Black Clover'] },
  { title: 'Solo Leveling', tmdb: '127532', anilist: '151807', aliases: ['Solo Leveling', 'Ore dake Level Up na Ken'] },
  { title: 'Chainsaw Man', tmdb: '114410', anilist: '127230', aliases: ['Chainsaw Man', 'Chainsawman'] },
  { title: 'Death Note', tmdb: '13916', anilist: '1535', aliases: ['Death Note'] },
  { title: 'Haikyu!!', tmdb: '60863', anilist: '20464', aliases: ['Haikyu!!', 'Haikyuu!!', 'Haikyu'] },
  { title: 'Frieren: Beyond Journey’s End', tmdb: '209867', anilist: '154587', aliases: ['Frieren: Beyond Journey’s End', 'Frieren: Beyond Journey\'s End', 'Sousou no Frieren'] },
  { title: 'The Apothecary Diaries', tmdb: '222160', anilist: '161645', aliases: ['The Apothecary Diaries', 'Kusuriya no Hitorigoto'] },
];

const browserHeaders = {
  Origin: 'https://audit.elfura.invalid',
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  Accept: 'application/json, application/vnd.apple.mpegurl, application/x-mpegURL, */*',
};
const LOAD_CONCURRENCY = 32;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_TEXT_BYTES = 512 * 1024;
const MEDIA_RANGE = 'bytes=0-1023';
const sourceObservations = [];
let tmpDir;
let currentServer;

function safeError(error) {
  return (error instanceof Error ? error.name : 'Error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || 'Error';
}
function annotation(level, title, message) {
  const clean = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::${level} title=${title}::${clean}`);
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function routeKey(query) {
  return `${query.tmdbId}:${query.season ?? 1}:${query.episode ?? 1}:${query.anilistId ? String(query.anilistId) : 'auto'}`;
}
function instrumentAnimeSalt(registry) {
  const adapter = registry.adapters.find((candidate) => candidate.id === 'source-5');
  assert(adapter, 'registered Source 5 adapter is missing');
  const originalResolve = adapter.resolve.bind(adapter);
  adapter.resolve = async (query) => {
    const notes = [];
    const started = performance.now();
    try {
      const result = await originalResolve({ ...query, diag: notes });
      sourceObservations.push({
        key: routeKey(query),
        rawCandidates: Array.isArray(result?.candidates) ? result.candidates.length : 0,
        detail: notes.at(-1)?.detail ?? 'no-stage-reported',
        stageOk: notes.at(-1)?.ok ?? false,
        actualEpisodeTitle: notes.at(-1)?.actualEpisodeTitle ?? null,
        expectedEpisodeTitle: notes.at(-1)?.expectedEpisodeTitle ?? null,
        episodeVerification: notes.at(-1)?.episodeVerification ?? null,
        mappedSeason: notes.at(-1)?.mappedSeason ?? null,
        mappedEpisode: notes.at(-1)?.mappedEpisode ?? null,
        ms: Math.round(performance.now() - started),
      });
      return result;
    } catch (error) {
      sourceObservations.push({
        key: routeKey(query), rawCandidates: 0,
        detail: `adapter-threw-${safeError(error)}`, stageOk: false,
        ms: Math.round(performance.now() - started),
      });
      throw error;
    }
  };
  return adapter;
}
function observationFor(tmdb, anilistId = '') {
  const key = `${tmdb}:1:1:${anilistId || 'auto'}`;
  return [...sourceObservations].reverse().find((row) => row.key === key) ?? null;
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
function hasAnimationGenre(meta) {
  return Array.isArray(meta?.genres) && meta.genres.some((genre) => String(genre).toLowerCase() === 'animation');
}
function titleMatches(meta, sample) {
  const actual = normalizeTitle(meta?.rawTitle || meta?.title);
  return sample.aliases.some((alias) => normalizeTitle(alias) === actual);
}
async function searchTmdbTvByTitle(title, aliases = [title]) {
  const expected = new Set(aliases.map(normalizeTitle));
  expected.add(normalizeTitle(title));
  const apiKey = process.env.TMDB_API_KEY || DEFAULT_TMDB_FALLBACK_KEY;
  let lastStatus = null;
  let lastError = null;
  for (const base of ['https://api.themoviedb.org/3', 'https://api.tmdb.org/3']) {
    try {
      const url = new URL('search/tv', `${base}/`);
      url.searchParams.set('api_key', apiKey);
      url.searchParams.set('query', title);
      url.searchParams.set('language', 'en-US');
      url.searchParams.set('include_adult', 'false');
      const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      lastStatus = response.status;
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      const payload = await response.json();
      const matching = (Array.isArray(payload?.results) ? payload.results : [])
        .filter((row) => [row.name, row.original_name].some((name) => expected.has(normalizeTitle(name))))
        .map((row) => ({
          id: String(row.id),
          title: String(row.name || row.original_name || '').slice(0, 100),
          originalLanguage: String(row.original_language || ''),
          animationGenre: Array.isArray(row.genre_ids) && row.genre_ids.includes(16),
          popularity: Number(row.popularity || 0),
        }))
        .filter((row) => /^\d{1,12}$/.test(row.id));
      matching.sort((a, b) => Number(b.originalLanguage === 'ja' && b.animationGenre) - Number(a.originalLanguage === 'ja' && a.animationGenre) || b.popularity - a.popularity);
      if (matching.length) {
        const { popularity: _popularity, ...match } = matching[0];
        return { status: 'exact-title-match', match };
      }
      return { status: 'no-exact-title-match', httpStatus: response.status };
    } catch (error) {
      lastError = safeError(error);
    }
  }
  return { status: 'lookup-unavailable', httpStatus: lastStatus, error: lastError };
}
async function boundedText(response, maxBytes = MAX_TEXT_BYTES) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(part.value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
  }
}
function parseHlsAttributes(line) {
  const colon = line.indexOf(':');
  if (colon < 0) return {};
  const attributes = {};
  const text = line.slice(colon + 1);
  for (const match of text.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi)) {
    const raw = match[2].trim();
    attributes[match[1].toUpperCase()] = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  }
  return attributes;
}
function hlsAudioTracks(text) {
  return text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^#EXT-X-MEDIA:/i.test(line))
    .map((line) => parseHlsAttributes(line))
    .filter((attributes) => String(attributes.TYPE || '').toUpperCase() === 'AUDIO')
    .map((attributes) => ({
      language: String(attributes.LANGUAGE || ''),
      name: String(attributes.NAME || ''),
      uri: String(attributes.URI || ''),
    }));
}
function trackHasLanguage(track, code) {
  const language = String(track.language || '').trim().toLowerCase();
  const name = String(track.name || '').trim().toLowerCase();
  if (code === 'hi') {
    return /\bhindi\b|हिंदी|हिन्दी/.test(name) || /^(?:hi|hin)(?:[-_]|$)/.test(language) || /\bhindi\b|हिंदी|हिन्दी/.test(language);
  }
  if (code === 'en') {
    return /\benglish\b/.test(name) || /^(?:en|eng)(?:[-_]|$)/.test(language) || /\benglish\b/.test(language);
  }
  return false;
}
function safeTrackLabel(track) {
  return [track.language, track.name]
    .filter(Boolean)
    .map((value) => String(value).replace(/[^A-Za-z0-9 _.-]/g, '').slice(0, 32))
    .join(' / ') || 'unlabelled';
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
  for (let i = 0; i < lines.length; i++) {
    if (!/^#EXTINF\b/i.test(lines[i].trim())) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (!candidate.startsWith('#')) return candidate;
    }
  }
  return null;
}
function relayUrl(raw, base) {
  try {
    const resolved = new URL(raw, base);
    return resolved.origin === new URL(base).origin && resolved.pathname === '/api/v1/stream' && resolved.searchParams.has('t')
      ? resolved
      : null;
  } catch {
    return null;
  }
}
async function getRelayText(url, base) {
  const safeUrl = relayUrl(url, base);
  if (!safeUrl) return { ok: false, reason: 'child-reference-not-relayed' };
  try {
    const response = await fetch(safeUrl, {
      headers: browserHeaders,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    const text = await boundedText(response);
    return {
      ok: response.ok && !!text,
      status: response.status,
      isHls: !!text?.trimStart().startsWith('#EXTM3U'),
      text: response.ok ? text : null,
      contentType: String(response.headers.get('content-type') || '').split(';')[0].slice(0, 80),
      sameOrigin: new URL(response.url).origin === new URL(base).origin,
    };
  } catch (error) {
    return { ok: false, reason: safeError(error) };
  }
}
async function readRelayedMedia(url, base) {
  const safeUrl = relayUrl(url, base);
  if (!safeUrl) return { ok: false, reason: 'media-reference-not-relayed' };
  try {
    const response = await fetch(safeUrl, {
      headers: { ...browserHeaders, Range: MEDIA_RANGE },
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!(response.status === 200 || response.status === 206) || /text\/html|application\/(?:json|xml)|text\/xml/.test(contentType)) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, status: response.status, reason: 'not-media-bytes' };
    }
    const reader = response.body?.getReader();
    if (!reader) return { ok: false, status: response.status, reason: 'empty-body' };
    const first = await reader.read();
    await reader.cancel().catch(() => {});
    return {
      ok: !first.done && !!first.value?.byteLength && new URL(response.url).origin === new URL(base).origin,
      status: response.status,
      bytes: first.value?.byteLength || 0,
      contentType: contentType.split(';')[0].slice(0, 80),
      sameOrigin: new URL(response.url).origin === new URL(base).origin,
    };
  } catch (error) {
    return { ok: false, reason: safeError(error) };
  }
}
async function verifyAudioTrack(track, manifestUrl, base, depth = 0) {
  if (depth > 3) return { ok: false, reason: 'audio-playlist-depth-limit' };
  if (!track.uri) return { ok: false, reason: 'no-separate-audio-playlist' };
  let audioUrl;
  try { audioUrl = new URL(track.uri, manifestUrl).toString(); }
  catch { return { ok: false, reason: 'invalid-audio-reference' }; }
  const audioPlaylist = await getRelayText(audioUrl, base);
  if (!audioPlaylist.ok || !audioPlaylist.isHls) {
    // Some HLS masters point a language rendition directly at a media object.
    const media = await readRelayedMedia(audioUrl, base);
    return media.ok ? { ok: true, checked: 'relayed-audio-media', bytes: media.bytes } : { ok: false, reason: audioPlaylist.reason || media.reason || 'audio-fetch-failed' };
  }
  const segment = hlsFirstSegmentRef(audioPlaylist.text);
  if (segment) {
    const segmentUrl = new URL(segment, audioUrl).toString();
    const media = await readRelayedMedia(segmentUrl, base);
    return media.ok
      ? { ok: true, checked: 'audio-playlist+segment', bytes: media.bytes }
      : { ok: false, reason: media.reason || 'audio-segment-failed' };
  }
  const nestedVariant = hlsFirstVariantRef(audioPlaylist.text);
  if (nestedVariant) {
    return verifyAudioTrack({ ...track, uri: nestedVariant }, audioUrl, base, depth + 1);
  }
  return { ok: false, reason: 'audio-playlist-has-no-segment' };
}
async function auditRelayedOption(option, base) {
  const masterUrl = relayUrl(option?.url, base);
  if (!masterUrl) return { ok: false, reason: 'candidate-not-sealed-behind-relay' };
  const master = await getRelayText(masterUrl.toString(), base);
  if (!master.ok || !master.isHls || !master.sameOrigin) {
    return { ok: false, reason: master.reason || `manifest-http-${master.status ?? 'error'}`, status: master.status ?? null };
  }
  const tracks = hlsAudioTracks(master.text);
  const hindi = tracks.find((track) => trackHasLanguage(track, 'hi'));
  const english = tracks.some((track) => trackHasLanguage(track, 'en'));
  let hindiMedia = { ok: false, reason: hindi ? 'hindi-track-has-no-uri' : 'no-hindi-audio-label' };
  if (hindi) hindiMedia = await verifyAudioTrack(hindi, masterUrl.toString(), base);
  return {
    ok: true,
    status: master.status,
    audioTracks: tracks.length,
    trackLabels: tracks.slice(0, 8).map(safeTrackLabel),
    hindiLabelled: !!hindi,
    englishLabelled: english,
    hindiMediaBytes: !!hindiMedia.ok,
    hindiMediaCheck: hindiMedia.checked || hindiMedia.reason,
    manifestSameOrigin: master.sameOrigin,
  };
}
function buildPlaybackUrl(base, sample, anilistId = '') {
  const url = new URL('/api/v1/playback', base);
  url.searchParams.set('type', 'tv');
  url.searchParams.set('tmdb', sample.tmdb);
  url.searchParams.set('s', '1');
  url.searchParams.set('e', '1');
  url.searchParams.set('source', 'source-5');
  if (anilistId) url.searchParams.set('anilist', anilistId);
  return url;
}
async function requestPlayback(base, sample, anilistId = '') {
  const started = performance.now();
  try {
    const response = await fetch(buildPlaybackUrl(base, sample, anilistId), {
      headers: browserHeaders,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const payload = await response.json().catch(() => null);
    const sources = Array.isArray(payload?.sources) ? payload.sources : [];
    const option = sources.find((source) => source?.sourceId === 'source-5') || null;
    return {
      httpStatus: response.status,
      elapsedMs: Math.round(performance.now() - started),
      hasPlayback: !!payload?.ok && !!option,
      option,
      optionCount: sources.length,
      error: typeof payload?.error === 'string' ? payload.error.slice(0, 120) : null,
    };
  } catch (error) {
    return { httpStatus: 0, elapsedMs: Math.round(performance.now() - started), hasPlayback: false, option: null, optionCount: 0, error: safeError(error) };
  }
}
function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}
function makeConfig() {
  return loadBackendConfig({
    ELFURA_SECRET: 'animesalt-coverage-live-only-not-a-production-secret',
    OPENSUBTITLES_ENABLED: '0',
    REQUIRE_PLAYBACK_TOKEN: '0',
    BIND_TOKEN_IP: '0',
    ALLOWED_ORIGINS: 'https://audit.elfura.invalid',
    RATE_LIMIT_PER_MIN: '1000',
    RELAY_MODE: 'full',
    RESOLVE_TIMEOUT_MS: '15000',
    TMDB_TIMEOUT_MS: '8000',
  });
}
async function startBackend() {
  const app = createBackendServer({
    ...makeConfig(),
    isProd: false,
    requireToken: false,
    bindTokenIp: false,
    allowedOrigins: ['https://audit.elfura.invalid'],
    rateLimitPerMin: 1000,
    relayMode: 'full',
  });
  currentServer = app.server;
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const address = app.server.address();
  assert(address && typeof address === 'object');
  const adapter = instrumentAnimeSalt(app.registry);
  return { ...app, adapter, base: `http://127.0.0.1:${address.port}` };
}
async function stopBackend(app) {
  if (!app?.server) return;
  await new Promise((resolve) => app.server.close(() => resolve()));
  app.server.closeAllConnections?.();
  if (currentServer === app.server) currentServer = null;
}
async function runLoadTest() {
  const app = await startBackend();
  const sample = { title: 'Naruto', tmdb: '46260' };
  const before = process.memoryUsage();
  const started = performance.now();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const workers = Array.from({ length: LOAD_CONCURRENCY }, async () => {
    await gate;
    return requestPlayback(app.base, sample);
  });
  release();
  const results = await Promise.all(workers);
  const elapsedMs = Math.round(performance.now() - started);
  const after = process.memoryUsage();
  const statusCounts = {};
  for (const result of results) statusCounts[result.httpStatus] = (statusCounts[result.httpStatus] || 0) + 1;
  const successful = results.filter((result) => result.hasPlayback);
  const unexpected = results.filter((result) => ![200, 404].includes(result.httpStatus));
  const candidates = successful.map((result) => result.option).filter(Boolean).slice(0, 8);
  const relayResults = await Promise.all(candidates.map(async (option) => {
    const url = relayUrl(option.url, app.base);
    if (!url) return { ok: false, reason: 'invalid-relay-ticket' };
    const response = await getRelayText(url.toString(), app.base);
    return { ok: response.ok && response.isHls && response.sameOrigin, status: response.status ?? null };
  }));
  const adapterCalls = sourceObservations.filter((row) => row.key === '46260:1:1:auto');
  const summary = {
    concurrency: LOAD_CONCURRENCY,
    elapsedMs,
    requestsPerSecond: elapsedMs ? Math.round((LOAD_CONCURRENCY * 1000 / elapsedMs) * 100) / 100 : 0,
    p50Ms: percentile(results.map((row) => row.elapsedMs), 0.50),
    p95Ms: percentile(results.map((row) => row.elapsedMs), 0.95),
    maxMs: Math.max(0, ...results.map((row) => row.elapsedMs)),
    httpStatusCounts: statusCounts,
    playbackResponses: successful.length,
    noStreamResponses: results.filter((row) => row.httpStatus === 404).length,
    unexpectedHttpOrNetworkFailures: unexpected.length,
    adapterResolveCalls: adapterCalls.length,
    adapterRawCandidates: adapterCalls[0]?.rawCandidates ?? 0,
    adapterStage: adapterCalls.at(-1)?.detail ?? 'not-observed',
    relayManifestChecks: relayResults.length,
    relayManifestPasses: relayResults.filter((row) => row.ok).length,
    heapUsedDeltaBytes: after.heapUsed - before.heapUsed,
    rssDeltaBytes: after.rss - before.rss,
    status: unexpected.length === 0 ? 'backend-survived' : 'backend-degraded',
    playbackAvailable: successful.length > 0,
  };
  console.log(`[animesalt-load-test] ${JSON.stringify(summary)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      '## Bounded live resolver load test',
      '',
      `- Requests: ${LOAD_CONCURRENCY} simultaneous requests for Naruto S1E1; a fresh registry was used before the title matrix.`,
      `- Backend response: ${summary.status}; HTTP ${JSON.stringify(statusCounts)}; ${successful.length}/${LOAD_CONCURRENCY} playback response(s), ${summary.noStreamResponses} no-stream response(s).`,
      `- Latency: p50 ${summary.p50Ms} ms, p95 ${summary.p95Ms} ms, max ${summary.maxMs} ms; ${summary.requestsPerSecond} requests/sec over ${elapsedMs} ms.`,
      `- AnimeSalt adapter calls observed: ${summary.adapterResolveCalls}; raw candidates on the first observed call: ${summary.adapterRawCandidates}; last stage: \`${summary.adapterStage}\`.`,
      `- Full-relay manifest checks: ${summary.relayManifestPasses}/${summary.relayManifestChecks}; heap delta ${summary.heapUsedDeltaBytes} bytes; RSS delta ${summary.rssDeltaBytes} bytes.`,
      '- This is a bounded 32-request concurrency test against one GitHub Actions backend instance, not a production-capacity claim. No-stream replies are not counted as playable passes.',
      '',
    ].join('\n'), 'utf8');
  }
  annotation(unexpected.length ? 'warning' : 'notice', 'AnimeSaltLoad', JSON.stringify(summary));
  await stopBackend(app);
  return summary;
}
async function runSample(app, sample) {
  const result = {
    title: sample.title,
    tmdbId: sample.tmdb,
    anilistId: sample.anilist,
    bundledRoute: null,
    tmdb: null,
  };
  result.bundledRoute = animeSaltEpisodeRouteFromAniList(sample.anilist, 1)
    ? 'mapped'
    : 'missing';
  let tmdbId = sample.tmdb;
  let meta = null;
  let configuredMetadataError = null;
  try {
    meta = await fetchTmdbMetadata(makeConfig().tmdb, {
      type: 'tv', tmdbId, season: 1, episode: 1,
    });
  } catch (error) {
    configuredMetadataError = safeError(error);
  }
  if (!meta || !meta.rawTitle || !meta.episodeName || !titleMatches(meta, sample)) {
    const search = await searchTmdbTvByTitle(sample.title, sample.aliases);
    result.tmdbSearch = {
      status: search.status,
      ...(search.match ? { match: { id: search.match.id, title: search.match.title, originalLanguage: search.match.originalLanguage, animationGenre: search.match.animationGenre } } : {}),
      ...(search.httpStatus ? { httpStatus: search.httpStatus } : {}),
    };
    if (search.status === 'exact-title-match' && search.match.id !== tmdbId) {
      try {
        const searchedMetadata = await fetchTmdbMetadata(makeConfig().tmdb, {
          type: 'tv', tmdbId: search.match.id, season: 1, episode: 1,
        });
        if (titleMatches(searchedMetadata, sample)) {
          tmdbId = search.match.id;
          meta = searchedMetadata;
          result.configuredTmdbId = sample.tmdb;
          result.tmdbId = tmdbId;
          result.tmdbIdResolution = 'exact-title-search';
        }
      } catch (error) {
        result.tmdbSearch.error = safeError(error);
      }
    }
  }
  if (!meta) {
    result.tmdb = { available: false, error: configuredMetadataError || 'metadata-unavailable' };
    result.outcome = 'tmdb-metadata-unavailable';
    return result;
  }
  const tmdbTitle = String(meta.rawTitle || meta.title || '').slice(0, 100);
  const identityMatches = titleMatches(meta, sample);
  const animeConfirmed = meta.originalLanguage === 'ja' && hasAnimationGenre(meta);
  result.tmdb = {
    available: !!meta.rawTitle && !!meta.episodeName,
    title: tmdbTitle,
    episode: String(meta.episodeName || '').slice(0, 100),
    originalLanguage: meta.originalLanguage || null,
    animationGenre: hasAnimationGenre(meta),
    titleMatchesExpected: identityMatches,
  };
  if (!meta.rawTitle || !meta.episodeName) {
    result.outcome = 'tmdb-title-or-episode-metadata-missing';
    return result;
  }
  if (!identityMatches) {
    result.outcome = 'tmdb-id-does-not-match-sample-title';
    return result;
  }
  if (!animeConfirmed) {
    result.outcome = 'not-confirmed-japanese-animation';
    return result;
  }

  const resolvedSample = { ...sample, tmdb: tmdbId };
  const automatic = await requestPlayback(app.base, resolvedSample);
  const automaticObservation = observationFor(tmdbId);
  result.automatic = {
    httpStatus: automatic.httpStatus,
    rawCandidates: automaticObservation?.rawCandidates ?? 0,
    stage: automaticObservation?.detail ?? 'not-observed',
    stageOk: automaticObservation?.stageOk ?? false,
    episodeVerification: automaticObservation?.episodeVerification ?? null,
    mappedSeason: automaticObservation?.mappedSeason ?? null,
    mappedEpisode: automaticObservation?.mappedEpisode ?? null,
    elapsedMs: automatic.elapsedMs,
  };
  let effective = automatic;
  let effectiveObservation = automaticObservation;
  if (!automatic.hasPlayback && result.bundledRoute === 'mapped') {
    const explicit = await requestPlayback(app.base, resolvedSample, sample.anilist);
    const explicitObservation = observationFor(tmdbId, sample.anilist);
    result.explicitRoute = {
      httpStatus: explicit.httpStatus,
      rawCandidates: explicitObservation?.rawCandidates ?? 0,
      stage: explicitObservation?.detail ?? 'not-observed',
      stageOk: explicitObservation?.stageOk ?? false,
      episodeVerification: explicitObservation?.episodeVerification ?? null,
      mappedSeason: explicitObservation?.mappedSeason ?? null,
      mappedEpisode: explicitObservation?.mappedEpisode ?? null,
      elapsedMs: explicit.elapsedMs,
    };
    // Use the explicit route's stage when that retry also fails; otherwise a
    // TMDB crosswalk miss would hide the more useful upstream-page result.
    effective = explicit;
    effectiveObservation = explicitObservation;
    result.identityMode = explicit.hasPlayback
      ? 'explicit-anilist-fallback'
      : 'explicit-anilist-retry-failed';
  } else if (automatic.hasPlayback) {
    result.identityMode = 'automatic-crosswalk';
  }

  if (!effective.hasPlayback || !effective.option) {
    const stage = effectiveObservation?.detail || automaticObservation?.detail || 'no-candidate';
    result.outcome = effectiveObservation?.rawCandidates > 0
      ? 'candidate-found-but-not-retained-by-live-registry'
      : classifyEmptyStage(stage, result.bundledRoute);
    result.finalStage = stage;
    if (effectiveObservation?.actualEpisodeTitle || effectiveObservation?.expectedEpisodeTitle) {
      result.titleMismatch = {
        actual: effectiveObservation.actualEpisodeTitle,
        expected: effectiveObservation.expectedEpisodeTitle,
      };
    }
    return result;
  }
  result.playback = {
    httpStatus: effective.httpStatus,
    optionCount: effective.optionCount,
    label: String(effective.option.label || 'Source 5').slice(0, 48),
    elapsedMs: effective.elapsedMs,
  };
  const relay = await auditRelayedOption(effective.option, app.base);
  result.relay = relay;
  if (!relay.ok) {
    result.outcome = 'candidate-found-but-relay-manifest-failed';
  } else if (relay.hindiLabelled && relay.hindiMediaBytes) {
    result.outcome = 'hindi-labelled-audio-bytes-confirmed-through-relay';
  } else if (relay.hindiLabelled) {
    result.outcome = 'hindi-track-label-present-audio-bytes-unconfirmed';
  } else {
    result.outcome = 'playable-relay-hindi-track-not-evidenced';
  }
  return result;
}
function classifyEmptyStage(stage, bundledRoute) {
  if (bundledRoute !== true && bundledRoute !== 'mapped') return 'missing-bundled-anilist-route';
  if (stage === 'tmdb-id-unmapped-or-ambiguous') return 'automatic-tmdb-anilist-crosswalk-missing-or-ambiguous';
  if (stage === 'anilist-id-unmapped-or-ambiguous') return 'bundled-anilist-route-missing-or-ambiguous';
  if (stage === 'episode-title-unconfirmed') return 'upstream-page-title-did-not-match-tmdb-episode';
  if (stage === 'episode-page-unavailable') return 'upstream-episode-page-unavailable-or-blocked';
  if (/^episode-page-http-/.test(stage)) return `upstream-episode-page-${stage.replace('episode-page-', '')}`;
  if (stage === 'player-frame-unavailable') return 'upstream-episode-page-has-no-accepted-player-frame';
  if (/^player-api-http-/.test(stage)) return `upstream-player-api-${stage.replace('player-api-', '')}`;
  if (stage === 'manifest-missing' || stage === 'manifest-invalid' || stage === 'manifest-unsafe') return `upstream-${stage}`;
  if (stage === 'timeout') return 'anime-salt-resolution-timeout';
  if (/unavailable|empty|invalid|http-/.test(stage)) return `upstream-or-adapter-${stage}`;
  return `no-playable-candidate-${stage}`;
}
async function investigateFireflyWedding(app) {
  const query = `query {\n    animeEnglish: Media(search: "Firefly Wedding", type: ANIME) { id type format status episodes title { english romaji native } }\n    animeJapanese: Media(search: "Hotaru no Yomeiri", type: ANIME) { id type format status episodes title { english romaji native } }\n    mangaEnglish: Media(search: "Firefly Wedding", type: MANGA) { id type format status chapters title { english romaji native } }\n    mangaJapanese: Media(search: "Hotaru no Yomeiri", type: MANGA) { id type format status chapters title { english romaji native } }\n  }`;
  try {
    const response = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return { status: 'lookup-unavailable', httpStatus: response.status, anime: [], manga: [], probe: null };
    const payload = await response.json();
    if (Array.isArray(payload?.errors) && payload.errors.length) {
      return { status: 'lookup-unavailable', error: 'anilist-query-error', anime: [], manga: [], probe: null };
    }
    const data = payload?.data || {};
    const compact = (row) => row ? {
      id: row.id,
      format: row.format || null,
      status: row.status || null,
      episodes: row.episodes ?? null,
      chapters: row.chapters ?? null,
      title: String(row.title?.english || row.title?.romaji || row.title?.native || '').slice(0, 100),
      bundledRoute: animeSaltEpisodeRouteFromAniList(String(row.id), 1) ? 'mapped' : 'missing',
    } : null;
    const anime = [compact(data.animeEnglish), compact(data.animeJapanese)].filter(Boolean);
    const manga = [compact(data.mangaEnglish), compact(data.mangaJapanese)].filter(Boolean);
    const unique = (rows) => [...new Map(rows.map((row) => [row.id, row])).values()];
    const uniqueAnime = unique(anime);
    const uniqueManga = unique(manga);
    const result = {
      status: uniqueAnime.length ? 'anime-record-found' : uniqueManga.length ? 'manga-record-found-no-anime-record' : 'no-anilist-record-found',
      anime: uniqueAnime,
      manga: uniqueManga,
      probe: null,
    };
    if (!uniqueAnime.length) return result;

    const animeRecord = uniqueAnime[0];
    const sample = {
      title: 'Firefly Wedding',
      tmdb: '',
      anilist: String(animeRecord.id),
      aliases: ['Firefly Wedding', 'Hotaru no Yomeiri'],
    };
    const probe = {
      title: sample.title,
      tmdbId: null,
      anilistId: sample.anilist,
      bundledRoute: animeRecord.bundledRoute,
      tmdb: null,
    };
    result.probe = probe;
    const search = await searchTmdbTvByTitle(sample.title, sample.aliases);
    probe.tmdbSearch = {
      status: search.status,
      ...(search.match ? { match: { id: search.match.id, title: search.match.title, originalLanguage: search.match.originalLanguage, animationGenre: search.match.animationGenre } } : {}),
      ...(search.httpStatus ? { httpStatus: search.httpStatus } : {}),
    };
    if (search.status !== 'exact-title-match') {
      probe.outcome = 'tmdb-tv-identity-not-found-by-exact-title-search';
      return result;
    }
    sample.tmdb = search.match.id;
    probe.tmdbId = sample.tmdb;
    let meta;
    try {
      meta = await fetchTmdbMetadata(makeConfig().tmdb, { type: 'tv', tmdbId: sample.tmdb, season: 1, episode: 1 });
    } catch (error) {
      probe.outcome = 'tmdb-metadata-unavailable';
      probe.error = safeError(error);
      return result;
    }
    const identityMatches = titleMatches(meta, sample);
    const animeConfirmed = meta.originalLanguage === 'ja' && hasAnimationGenre(meta);
    probe.tmdb = {
      available: !!meta.rawTitle && !!meta.episodeName,
      title: String(meta.rawTitle || meta.title || '').slice(0, 100),
      episode: String(meta.episodeName || '').slice(0, 100),
      originalLanguage: meta.originalLanguage || null,
      animationGenre: hasAnimationGenre(meta),
      titleMatchesExpected: identityMatches,
    };
    if (!meta.rawTitle || !meta.episodeName) {
      probe.outcome = 'tmdb-title-or-episode-metadata-missing';
      return result;
    }
    if (!identityMatches || !animeConfirmed) {
      probe.outcome = 'tmdb-search-result-not-confirmed-as-firefly-wedding-anime';
      return result;
    }

    const automatic = await requestPlayback(app.base, sample);
    const automaticObservation = observationFor(sample.tmdb);
    probe.automatic = {
      httpStatus: automatic.httpStatus,
      rawCandidates: automaticObservation?.rawCandidates ?? 0,
      stage: automaticObservation?.detail ?? 'not-observed',
    };
    let effective = automatic;
    let effectiveObservation = automaticObservation;
    if (!automatic.hasPlayback) {
      const explicit = await requestPlayback(app.base, sample, sample.anilist);
      const explicitObservation = observationFor(sample.tmdb, sample.anilist);
      probe.explicitRoute = {
        httpStatus: explicit.httpStatus,
        rawCandidates: explicitObservation?.rawCandidates ?? 0,
        stage: explicitObservation?.detail ?? 'not-observed',
      };
      effective = explicit;
      effectiveObservation = explicitObservation;
      probe.identityMode = explicit.hasPlayback ? 'explicit-anilist-fallback' : 'explicit-anilist-retry-failed';
    } else {
      probe.identityMode = 'automatic-crosswalk';
    }
    if (!effective.hasPlayback || !effective.option) {
      const stage = effectiveObservation?.detail || 'no-candidate';
      probe.finalStage = stage;
      probe.outcome = effectiveObservation?.rawCandidates > 0
        ? 'candidate-found-but-not-retained-by-live-registry'
        : classifyEmptyStage(stage, probe.bundledRoute);
      if (effectiveObservation?.actualEpisodeTitle || effectiveObservation?.expectedEpisodeTitle) {
        probe.titleMismatch = {
          actual: effectiveObservation.actualEpisodeTitle,
          expected: effectiveObservation.expectedEpisodeTitle,
        };
      }
      return result;
    }
    probe.playback = { httpStatus: effective.httpStatus, optionCount: effective.optionCount };
    probe.relay = await auditRelayedOption(effective.option, app.base);
    probe.outcome = probe.relay.ok
      ? probe.relay.hindiLabelled && probe.relay.hindiMediaBytes
        ? 'hindi-labelled-audio-bytes-confirmed-through-relay'
        : probe.relay.hindiLabelled
          ? 'hindi-track-label-present-audio-bytes-unconfirmed'
          : 'playable-relay-hindi-track-not-evidenced'
      : 'candidate-found-but-relay-manifest-failed';
    return result;
  } catch (error) {
    return { status: 'lookup-unavailable', error: safeError(error), anime: [], manga: [], probe: null };
  }
}
function matrixCounts(rows) {
  const counts = {};
  for (const row of rows) counts[row.outcome] = (counts[row.outcome] || 0) + 1;
  return counts;
}
function titleAnnotationSummary(row) {
  return {
    title: row.title,
    tmdbId: row.tmdbId,
    configuredTmdbId: row.configuredTmdbId || null,
    tmdbIdResolution: row.tmdbIdResolution || null,
    tmdbSearch: row.tmdbSearch || null,
    tmdb: row.tmdb ? {
      title: row.tmdb.title,
      episode: row.tmdb.episode,
      titleMatchesExpected: row.tmdb.titleMatchesExpected,
      originalLanguage: row.tmdb.originalLanguage,
      animationGenre: row.tmdb.animationGenre,
    } : null,
    bundledRoute: row.bundledRoute,
    automatic: row.automatic ? {
      httpStatus: row.automatic.httpStatus,
      rawCandidates: row.automatic.rawCandidates,
      stage: row.automatic.stage,
      episodeVerification: row.automatic.episodeVerification || null,
      mappedSeason: row.automatic.mappedSeason ?? null,
      mappedEpisode: row.automatic.mappedEpisode ?? null,
    } : null,
    explicitRoute: row.explicitRoute ? {
      httpStatus: row.explicitRoute.httpStatus,
      rawCandidates: row.explicitRoute.rawCandidates,
      stage: row.explicitRoute.stage,
      episodeVerification: row.explicitRoute.episodeVerification || null,
      mappedSeason: row.explicitRoute.mappedSeason ?? null,
      mappedEpisode: row.explicitRoute.mappedEpisode ?? null,
    } : null,
    identityMode: row.identityMode || null,
    playback: row.playback ? { httpStatus: row.playback.httpStatus, options: row.playback.optionCount } : null,
    relay: row.relay ? {
      ok: row.relay.ok,
      audioTracks: row.relay.audioTracks ?? 0,
      trackLabels: row.relay.trackLabels ?? [],
      hindiLabelled: row.relay.hindiLabelled ?? false,
      englishLabelled: row.relay.englishLabelled ?? false,
      hindiMediaBytes: row.relay.hindiMediaBytes ?? false,
      hindiMediaCheck: row.relay.hindiMediaCheck ?? null,
    } : null,
    outcome: row.outcome,
    finalStage: row.finalStage || null,
    titleMismatch: row.titleMismatch || null,
    error: row.error || null,
  };
}
async function main() {
  for (const flag of ['ELFURA_CITADEL_ENABLED', 'ELFURA_NXSHA_ENABLED', 'ELFURA_VIDLY_ENABLED', 'ELFURA_PROVIDER_POOL_ENABLED']) {
    process.env[flag] = '0';
  }
  process.env.ELFURA_ANIMESALT_ENABLED = '1';
  process.env.ELFURA_RAM_CACHE = 'on';
  process.env.ELFURA_RESOLVE_BUDGET_MS = '20000';
  process.env.ELFURA_RESOLVER_MODE = '0';
  process.env.ELFURA_RESOLVER_ALLOW_LOCAL = '1';
  process.env.ELFURA_QUIET_ENV = '1';
  delete process.env.ELFURA_RESOLVER_URL;
  delete process.env.ELFURA_RESOLVER_TOKEN;
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'elfura-animesalt-coverage-'));
  process.env.ROXY_DATA_DIR = tmpDir;

  const load = await runLoadTest();
  const app = await startBackend();
  const rows = [];
  let fireflyWedding;
  try {
    for (const sample of samples) {
      const row = await runSample(app, sample).catch((error) => ({
        title: sample.title,
        tmdbId: sample.tmdb,
        anilistId: sample.anilist,
        outcome: 'probe-error',
        error: safeError(error),
      }));
      rows.push(row);
      console.log(`[animesalt-title] ${JSON.stringify(row)}`);
      // Keep the public catalogue's request rate low and let transient upstream
      // throttles clear between distinct AnimeSalt episode pages.
      await sleep(350);
    }
    // GitHub limits workflow-command annotations per step and truncates long
    // messages. Keep a compact full matrix in one annotation so late titles and
    // the distinction between exact-title and mapped-route proof are preserved.
    const compactMatrix = {
      columns: ['title', 'tmdbId', 'outcome', 'automatic [HTTP, stage, proof]', 'explicitRoute [HTTP, stage, proof]', 'titleMismatch [actual, expected]', 'hindiLabelled', 'hindiMediaBytes'],
      rows: rows.map((row) => [
        row.title,
        row.tmdbId,
        row.outcome,
        row.automatic ? [row.automatic.httpStatus, row.automatic.stage, row.automatic.episodeVerification || null] : null,
        row.explicitRoute ? [row.explicitRoute.httpStatus, row.explicitRoute.stage, row.explicitRoute.episodeVerification || null] : null,
        row.titleMismatch ? [row.titleMismatch.actual, row.titleMismatch.expected] : null,
        row.relay?.hindiLabelled ?? false,
        row.relay?.hindiMediaBytes ?? false,
      ]),
    };
    annotation('notice', 'AnimeSaltCoverageMatrix', JSON.stringify(compactMatrix));
    fireflyWedding = await investigateFireflyWedding(app);
    if (fireflyWedding.probe) {
      annotation(
        fireflyWedding.probe.outcome === 'hindi-labelled-audio-bytes-confirmed-through-relay' ? 'notice' : 'warning',
        'FireflyWeddingProbe',
        JSON.stringify(titleAnnotationSummary(fireflyWedding.probe)),
      );
    }
  } finally {
    await stopBackend(app);
  }

  annotation(fireflyWedding.status === 'lookup-unavailable' ? 'warning' : 'notice', 'FireflyWeddingIdentity', JSON.stringify(fireflyWedding));
  const summary = {
    titlesAttempted: rows.length,
    hindiLabelledAudioBytesConfirmed: rows.filter((row) => row.outcome === 'hindi-labelled-audio-bytes-confirmed-through-relay').length,
    playableRelayHindiNotEvidenced: rows.filter((row) => row.outcome === 'playable-relay-hindi-track-not-evidenced').length,
    explicitIdentityFallbacks: rows.filter((row) => row.identityMode === 'explicit-anilist-fallback').length,
    outcomeCounts: matrixCounts(rows),
    load,
    fireflyWedding,
    rows,
  };
  console.log(`[animesalt-coverage-summary] ${JSON.stringify(summary)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const table = rows.map((row) => {
      const tmdb = row.tmdb;
      const identity = tmdb?.available ? `${tmdb.title}${tmdb.titleMatchesExpected ? '' : ' (mismatch)'}` : 'unavailable';
      const automatic = row.automatic ? `${row.automatic.httpStatus}/${row.automatic.stage}` : 'not attempted';
      const effective = row.identityMode || row.outcome;
      const route = row.explicitRoute || row.automatic;
      const episodeProof = route?.episodeVerification
        ? `${route.episodeVerification} (${route.mappedSeason}x${route.mappedEpisode})`
        : 'not confirmed';
      const titleMismatch = row.titleMismatch
        ? `${row.titleMismatch.actual || 'unknown'} ≠ ${row.titleMismatch.expected || 'unknown'}`
        : '—';
      const relay = row.relay?.ok ? 'HLS relayed' : row.relay?.reason || 'not reached';
      const hindi = row.relay?.hindiLabelled
        ? row.relay.hindiMediaBytes ? 'label + segment bytes' : `label only (${row.relay.hindiMediaCheck})`
        : 'not evidenced';
      return `| ${row.title} | ${identity.replace(/\|/g, '\\|')} | ${row.bundledRoute || 'unknown'} | ${automatic.replace(/\|/g, '\\|')} | ${episodeProof} | ${titleMismatch} | ${effective.replace(/\|/g, '\\|')} | ${relay} | ${hindi} |`;
    });
    const fireflyLines = [
      `- Identity search: \`${fireflyWedding.status}\`.`,
      ...fireflyWedding.anime.map((item) => `- AniList anime record: ${item.title} (${item.status || 'unknown status'}, ${item.episodes ?? 'episode count unknown'} episodes); bundled route ${item.bundledRoute}.`),
      ...fireflyWedding.manga.map((item) => `- AniList manga record: ${item.title} (${item.status || 'unknown status'}); it is not evidence of an anime/dub.`),
      fireflyWedding.probe ? `- AnimeSalt probe: TMDB ${fireflyWedding.probe.tmdbId || 'unresolved'}, AniList ${fireflyWedding.probe.anilistId}, bundled route ${fireflyWedding.probe.bundledRoute}; result \`${fireflyWedding.probe.outcome}\` (stage ${fireflyWedding.probe.finalStage || 'not reached'}).` : '',
      !fireflyWedding.anime.length && !fireflyWedding.manga.length ? '- No matching AniList record was returned; the query may be unavailable or the title may be under another name.' : '',
    ].filter(Boolean);
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      '## AnimeSalt live title coverage',
      '',
      `- Anime cases attempted: ${rows.length} (all require live TMDB identity + episode metadata before being counted as an anime probe).`,
      `- Hindi-labeled audio rendition bytes verified through the full relay: ${summary.hindiLabelledAudioBytesConfirmed}/${rows.length}.`,
      `- Playable relay response but Hindi was not evidenced in the HLS audio labels: ${summary.playableRelayHindiNotEvidenced}/${rows.length}. This is not proof that no dub exists.`,
      `- Explicit AniList identity fallbacks used after automatic lookup returned no playable option: ${summary.explicitIdentityFallbacks}.`,
      `- Outcome counts: \`${JSON.stringify(summary.outcomeCounts)}\`.`,
      '',
      '| Anime | TMDB identity | Bundled route | Automatic lookup (HTTP/stage) | Episode proof | Title mismatch | Effective result | Relay | Hindi evidence |',
      '|---|---|---|---|---|---|---|---|---|',
      ...table,
      '',
      '### “Firefly Wedding” identity check',
      ...fireflyLines,
      '',
      '### Bounded concurrency test',
      `- ${LOAD_CONCURRENCY} simultaneous Naruto S1E1 playback requests; ${load.playbackResponses}/${LOAD_CONCURRENCY} produced playback, ${load.noStreamResponses} returned no stream, ${load.unexpectedHttpOrNetworkFailures} had unexpected HTTP/network results.`,
      `- Latency: p50 ${load.p50Ms} ms, p95 ${load.p95Ms} ms, max ${load.maxMs} ms; ${load.requestsPerSecond} requests/sec; adapter calls ${load.adapterResolveCalls}; relayed manifests ${load.relayManifestPasses}/${load.relayManifestChecks}.`,
      '',
      '**Interpretation:** an AniList route mapping proves only that Elfura can construct an AnimeSalt route. A Hindi claim here requires a Hindi-labeled HLS audio rendition and real relayed audio bytes; it does not prove the dialogue language. Chromium audio decode is exercised separately for its listed samples. Missing crosswalks, stale/blocked AnimeSalt pages, failed media bytes, and unlabeled audio are reported as different outcomes and are not counted as Hindi passes.',
      '',
    ].join('\n'), 'utf8');
  }

  assert.equal(rows.length, samples.length, 'the configured anime matrix was not fully attempted');
  if (load.unexpectedHttpOrNetworkFailures) {
    annotation('warning', 'AnimeSaltLoad', 'The load probe completed with unexpected HTTP/network failures; see the workflow summary.');
  }
}

function mainFailed(error) {
  annotation('error', 'AnimeSaltCoverageHarness', safeError(error));
  console.error(`[animesalt-coverage-fatal] ${safeError(error)}`);
  process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  mainFailed(error);
} finally {
  if (currentServer) {
    await new Promise((resolve) => currentServer.close(() => resolve())).catch(() => {});
    currentServer.closeAllConnections?.();
  }
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
