/**
 * Source 8 — Castle's TMDB-addressed language-track API.
 *
 * This adapter is implemented locally against the public API protocol. It does
 * not import or bundle the GPL-3.0 community extractor used for research. TMDB
 * metadata is resolved through Elfura, Castle search results must match the
 * requested title/year exactly, language IDs are preserved as row-level claims,
 * and every returned media URL remains subject to the normal safe-URL/liveness/
 * relay gates.
 */
import { createDecipheriv } from 'node:crypto';
import { publicUpstreamFetchWithRedirects } from '../restricted-fetch.js';
import { isPublicMediaUrl } from '../security.js';
import { rowLanguage } from './citadel.js';
import { sourceEnv } from './index.js';
import type { RawSourceResult, RawStreamCandidate, SourceAdapter, SourceQuery } from './types.js';

const API_ORIGIN = 'https://api.hlowb.com';
const CHANNEL = 'IndiaA';
const CLIENT = '1';
const PACKAGE = 'com.external.castle';
const APP_SIGNATURE = 'ED0955EB04E67A1D9F3305B95454FED485261475';
const KEY_SUFFIX = 'T!BgJB';
const API_UA = 'okhttp/4.9.3';
const PLAYBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const API_TIMEOUT_MS = 6_000;
const MAX_BODY_BYTES = 1_000_000;
const MAX_SEARCH_ROWS = 30;
const MAX_LANGUAGE_TRACKS = 10;
const MAX_REQUESTS = 18;
const MAX_CANDIDATES = 32;

interface CastleMeta {
  title: string;
  originalTitle?: string;
  year?: string;
}
interface CastleRequestState {
  requests: number;
  apiErrors: string[];
}

function note(query: SourceQuery, started: number, status: string, count = 0, detail = 'tmdb-title-exact-match'): void {
  query.diag?.push({
    adapter: 'source-8', lane: 'castle', ok: count > 0, ms: Date.now() - started,
    detail, status, candidateCount: count,
  });
}

function cleanString(value: unknown, max = 256): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeTitle(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function titleYear(value: string): { title: string; year?: string } {
  const match = /\s*\((\d{4})\)\s*$/.exec(value);
  return match
    ? { title: value.slice(0, match.index).trim(), year: match[1] }
    : { title: value };
}

function recordYear(row: Record<string, unknown>): string | undefined {
  const direct = row.year ?? row.releaseYear ?? row.releaseDate ?? row.firstAirDate ?? row.release_date;
  const match = /(?:^|\D)(\d{4})(?:\D|$)/.exec(String(direct ?? ''));
  if (match) return match[1];
  const title = cleanString(row.title ?? row.name);
  return titleYear(title).year;
}

function typeMatches(row: Record<string, unknown>, type: SourceQuery['type']): boolean {
  const raw = row.mediaType ?? row.media_type ?? row.type;
  if (raw === undefined || raw === null || raw === '') return true;
  const value = String(raw).trim().toLowerCase();
  if (['1', 'movie', 'film'].includes(value)) return type === 'movie';
  if (['2', 'tv', 'series', 'show'].includes(value)) return type === 'tv';
  return true;
}

function exactIdentity(row: Record<string, unknown>, meta: CastleMeta, type: SourceQuery['type']): boolean {
  if (!typeMatches(row, type)) return false;
  const rawTitle = cleanString(row.title ?? row.name);
  const split = titleYear(rawTitle);
  const normalized = normalizeTitle(split.title);
  const accepted = new Set([meta.title, meta.originalTitle].filter((value): value is string => Boolean(value)).map(normalizeTitle));
  if (!normalized || !accepted.has(normalized)) return false;
  const observedYear = recordYear(row) ?? split.year;
  return !observedYear || !meta.year || observedYear === meta.year;
}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, Math.min(value.byteLength, maxBytes - size));
      chunks.push(part);
      size += part.byteLength;
      if (part.byteLength !== value.byteLength) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(joined);
}

function decryptPayload(ciphertext: string, securityKey: string): string {
  const keyMaterial = Buffer.concat([Buffer.from(securityKey, 'base64'), Buffer.from(KEY_SUFFIX, 'utf8')]);
  const key = Buffer.alloc(16);
  keyMaterial.copy(key, 0, 0, Math.min(keyMaterial.length, 16));
  const decipher = createDecipheriv('aes-128-cbc', key, key);
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

function decryptJson(text: string, securityKey: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('empty-response');
  let cipher = trimmed;
  try {
    const wrapper = JSON.parse(trimmed) as { data?: unknown };
    if (wrapper && typeof wrapper.data === 'object' && wrapper.data !== null) return wrapper;
    if (typeof wrapper?.data === 'string') cipher = wrapper.data.trim();
  } catch {
    // Some Castle endpoints return the base64 ciphertext as a bare body.
  }
  return JSON.parse(decryptPayload(cipher, securityKey));
}

async function requestText(
  url: URL,
  init: RequestInit,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  state: CastleRequestState,
): Promise<string> {
  if (state.requests >= MAX_REQUESTS) throw new Error('request-cap');
  if (!isPublicMediaUrl(url.href) || url.origin !== API_ORIGIN) throw new Error('blocked-api-target');
  state.requests += 1;
  const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)]);
  const response = await publicUpstreamFetchWithRedirects(url, {
    ...init,
    signal: signalWithTimeout,
    headers: {
      'User-Agent': API_UA,
      Accept: 'application/json,text/plain,*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: `${API_ORIGIN}/`,
      ...(init.headers || {}),
    },
  }, { fetchImpl, maxRedirects: 1 });
  if (response.url && new URL(response.url).origin !== API_ORIGIN) {
    await response.body?.cancel().catch(() => {});
    throw new Error('api-origin-changed');
  }
  const text = await readBounded(response, MAX_BODY_BYTES);
  if (!response.ok) throw new Error(`http-${response.status}`);
  if (text.length > MAX_BODY_BYTES) throw new Error('oversized-response');
  return text;
}

async function requestJson(
  url: URL,
  init: RequestInit,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  state: CastleRequestState,
  securityKey?: string,
): Promise<unknown> {
  const text = await requestText(url, init, fetchImpl, signal, state);
  if (!securityKey) {
    const payload = JSON.parse(text) as { code?: unknown; data?: unknown };
    if (payload && Number(payload.code) !== 200) throw new Error('api-rejected');
    return payload;
  }
  return decryptJson(text, securityKey);
}

function apiUrl(pathname: string, params: Record<string, string> = {}): URL {
  const url = new URL(pathname, API_ORIGIN);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

async function getSecurityKey(fetchImpl: typeof fetch, signal: AbortSignal, state: CastleRequestState): Promise<string> {
  const payload = await requestJson(apiUrl('/v0.1/system/getSecurityKey/1', {
    channel: CHANNEL, clientType: CLIENT, lang: 'en-US',
  }), { method: 'GET' }, fetchImpl, signal, state) as { data?: unknown };
  const key = cleanString(payload?.data, 512);
  if (!key) throw new Error('security-key-unavailable');
  return key;
}

async function searchCastle(
  keyword: string,
  securityKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  state: CastleRequestState,
): Promise<Array<Record<string, unknown>>> {
  const url = apiUrl('/film-api/v1.1.0/movie/searchByKeyword', {
    channel: CHANNEL, clientType: CLIENT, keyword, lang: 'en-US', mode: '1',
    packageName: PACKAGE, page: '1', size: String(MAX_SEARCH_ROWS),
  });
  const payload = await requestJson(url, { method: 'GET' }, fetchImpl, signal, state, securityKey) as Record<string, unknown>;
  if (rememberApiError(state, payload)) throw new Error('api-rejected');
  const data = payload && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : payload;
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object').slice(0, MAX_SEARCH_ROWS);
}

function contentId(row: Record<string, unknown>): string {
  const id = row.id ?? row.redirectId ?? row.redirectIdStr;
  return typeof id === 'string' || typeof id === 'number' ? String(id).slice(0, 128) : '';
}

async function getDetails(
  movieId: string,
  securityKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  state: CastleRequestState,
): Promise<Record<string, unknown>> {
  const url = apiUrl('/film-api/v1.9.9/movie', {
    channel: CHANNEL, clientType: CLIENT, lang: 'en-US', movieId, packageName: PACKAGE,
  });
  const payload = await requestJson(url, { method: 'GET' }, fetchImpl, signal, state, securityKey) as Record<string, unknown>;
  return payload && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : payload;
}

async function getDetailsWithRetry(
  movieId: string,
  securityKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  state: CastleRequestState,
): Promise<Record<string, unknown>> {
  let details = await getDetails(movieId, securityKey, fetchImpl, signal, state);
  if (Number(details.code) >= 500 && state.requests < MAX_REQUESTS && !signal.aborted) {
    await new Promise<void>(resolve => setTimeout(resolve, 120));
    if (!signal.aborted) details = await getDetails(movieId, securityKey, fetchImpl, signal, state);
  }
  return details;
}

function detailsApiError(details: Record<string, unknown>): string | null {
  if (details.code === undefined || Number(details.code) === 200 || typeof details.msg !== 'string') return null;
  const code = Number(details.code);
  const safeCode = Number.isSafeInteger(code) ? String(code) : 'unknown';
  const message = cleanString(details.msg, 128).toLowerCase();
  const messageClass = /not found|no data|empty/.test(message) ? 'not-found'
    : /key|sign|auth|token/.test(message) ? 'auth'
      : /param|invalid|illegal/.test(message) ? 'invalid-request' : 'other';
  return `provider-code=${safeCode};message-class=${messageClass}`;
}

function rememberApiError(state: CastleRequestState, payload: Record<string, unknown>): string | null {
  const detail = detailsApiError(payload);
  if (detail) state.apiErrors.push(detail);
  return detail;
}

async function getVideo(
  movieId: string,
  episodeId: string,
  languageId: string | undefined,
  securityKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  state: CastleRequestState,
): Promise<Record<string, unknown>> {
  const url = apiUrl('/film-api/v2.0.1/movie/getVideo2', {
    clientType: CLIENT, packageName: PACKAGE, channel: CHANNEL, lang: 'en-US',
  });
  const body: Record<string, string> = {
    mode: '1', appMarket: 'GuanWang', clientType: CLIENT, woolUser: 'false',
    apkSignKey: APP_SIGNATURE, androidVersion: '13', movieId, episodeId,
    isNewUser: 'true', resolution: '2', packageName: PACKAGE,
  };
  if (languageId) body.languageId = languageId;
  const text = await requestText(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, fetchImpl, signal, state);
  const payload = decryptJson(text, securityKey) as Record<string, unknown>;
  if (rememberApiError(state, payload)) throw new Error('api-rejected');
  return payload && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : payload;
}

function qualityLabel(value: unknown): string {
  const input = cleanString(value, 128);
  const match = /(?:2160|1440|1080|720|540|480|360)p?/i.exec(input);
  if (match) return `${match[0].replace(/p$/i, '')}p`;
  if (/\b(?:4k|uhd)\b/i.test(input)) return '2160p';
  return 'auto';
}

function candidateUrls(payload: Record<string, unknown>): Array<{ url: string; quality: string }> {
  const data = payload && typeof payload.data === 'object' && payload.data !== null
    ? payload.data as Record<string, unknown> : payload;
  const baseUrl = cleanString(data.videoUrl, 4096);
  const videos = Array.isArray(data.videos) ? data.videos : [];
  const rows: Array<{ url: string; quality: string }> = [];
  for (const item of videos) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const url = cleanString(row.url, 4096) || baseUrl;
    if (url) rows.push({ url, quality: qualityLabel(row.resolutionDescription ?? row.resolution) });
    if (rows.length >= MAX_CANDIDATES) break;
  }
  if (rows.length === 0 && baseUrl) rows.push({ url: baseUrl, quality: 'auto' });
  return rows;
}

function safeHlsUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !isPublicMediaUrl(url.href)) return null;
    if (!/\.m3u8(?:$|[?#])|[?&]type=(?:\.m3u8|m3u8)(?:&|$)/i.test(url.href)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function metadataFor(query: SourceQuery, fallback: Awaited<ReturnType<NonNullable<SourceQuery['resolveMetaFallback']>>> | null): CastleMeta | null {
  const title = cleanString(query.title, 256) || cleanString(fallback?.rawTitle, 256) || cleanString(fallback?.title, 256);
  if (!title) return null;
  const year = cleanString(query.year, 4) || cleanString(fallback?.year, 4) || undefined;
  const originalTitle = cleanString(fallback?.originalTitle, 256) || undefined;
  return { title, ...(originalTitle ? { originalTitle } : {}), ...(year ? { year } : {}) };
}

function movieIdFromSearch(rows: Array<Record<string, unknown>>, metadata: CastleMeta, type: SourceQuery['type']): string | null {
  for (const row of rows) {
    if (!exactIdentity(row, metadata, type)) continue;
    const id = contentId(row);
    if (id) return id;
  }
  return null;
}

function languageClaim(track: Record<string, unknown>): { code?: string; label?: string } {
  const raw = cleanString(track.languageName ?? track.abbreviate ?? track.language, 64);
  const parsed = rowLanguage(raw);
  return parsed ? { code: parsed.code, label: parsed.label } : {};
}

function mediaHeaders(): Record<string, string> {
  return {
    'User-Agent': PLAYBACK_UA,
    Accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,video/*,*/*;q=0.8',
    Referer: `${API_ORIGIN}/`,
  };
}

export function decryptCastleFixture(ciphertext: string, securityKey: string): string {
  return decryptPayload(ciphertext, securityKey);
}

export function createCastleAdapter(options: { fetchImpl?: typeof fetch; enabled?: () => boolean } = {}): SourceAdapter {
  const env = sourceEnv();
  const enabled = options.enabled ?? (() => (env.ELFURA_CASTLE_ENABLED ?? '1') !== '0');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  return {
    id: 'source-8',
    label: 'Source 8',
    traits: ['aggregator'],
    discoveryTimeoutMs: 20_000,
    enabled,
    async resolve(query: SourceQuery): Promise<RawSourceResult> {
      const started = Date.now();
      const empty: RawSourceResult = { candidates: [] };
      const valid = /^\d{1,12}$/.test(String(query.tmdbId)) &&
        (query.type === 'movie' || query.type === 'tv') &&
        (query.type !== 'tv' || (Number.isSafeInteger(query.season ?? 1) && (query.season ?? 1) > 0 &&
          Number.isSafeInteger(query.episode ?? 1) && (query.episode ?? 1) > 0));
      if (!enabled()) { note(query, started, 'disabled'); return empty; }
      if (!valid) { note(query, started, 'invalid-query'); return empty; }
      const signal = query.signal ?? new AbortController().signal;
      if (signal.aborted) { note(query, started, 'aborted'); return empty; }
      const state: CastleRequestState = { requests: 0, apiErrors: [] };
      try {
        let fallback: Awaited<ReturnType<NonNullable<SourceQuery['resolveMetaFallback']>>> | null = null;
        try { fallback = query.resolveMetaFallback ? await query.resolveMetaFallback() : null; } catch { /* metadata may already be in query */ }
        const metadata = metadataFor(query, fallback);
        if (!metadata) { note(query, started, 'metadata-unavailable'); return empty; }
        const securityKey = await getSecurityKey(fetchImpl, signal, state);
        const searchTerms = [...new Set([metadata.title, metadata.originalTitle].filter((x): x is string => Boolean(x)))].slice(0, 2);
        let matchedId: string | null = null;
        for (const term of searchTerms) {
          const keyword = metadata.year ? `${term} ${metadata.year}` : term;
          const rows = await searchCastle(keyword, securityKey, fetchImpl, signal, state);
          matchedId = movieIdFromSearch(rows, metadata, query.type);
          if (matchedId) break;
        }
        if (!matchedId) { note(query, started, 'no-exact-catalogue-match'); return empty; }
        let contentIdForEpisode = matchedId;
        let selectedSeasonFound = false;
        let selectedSeasonHasContentId = false;
        let seasonRowsCount = 0;
        let seasonNumberSample = 'none';
        let detailKeySample = '';
        let details = await getDetailsWithRetry(matchedId, securityKey, fetchImpl, signal, state);
        detailKeySample = Object.keys(details).filter(key => /^[a-zA-Z0-9_]{1,32}$/.test(key)).slice(0, 12).join(',') || 'none';
        const initialDetailsError = rememberApiError(state, details);
        if (initialDetailsError) { note(query, started, 'api-rejected', 0, initialDetailsError); return empty; }
        if (query.type === 'tv') {
          const seasons = Array.isArray(details.seasons) ? details.seasons as Array<Record<string, unknown>> : [];
          seasonRowsCount = seasons.length;
          seasonNumberSample = seasons.slice(0, 8)
            .map(row => Number(row.number ?? row.seasonNumber))
            .filter(value => Number.isSafeInteger(value) && value >= 0)
            .join(',') || 'none';
          const seasonNumber = query.season ?? 1;
          const season = seasons.find(row => Number(row.number ?? row.seasonNumber) === seasonNumber);
          const seasonId = season ? cleanString(season.movieId, 128) || contentId(season) : '';
          selectedSeasonFound = Boolean(season);
          selectedSeasonHasContentId = Boolean(seasonId);
          if (seasonId && seasonId !== matchedId) {
            contentIdForEpisode = seasonId;
            details = await getDetailsWithRetry(seasonId, securityKey, fetchImpl, signal, state);
            detailKeySample = Object.keys(details).filter(key => /^[a-zA-Z0-9_]{1,32}$/.test(key)).slice(0, 12).join(',') || 'none';
            const seasonDetailsError = rememberApiError(state, details);
            if (seasonDetailsError) { note(query, started, 'api-rejected', 0, seasonDetailsError); return empty; }
          }
        }
        const episodes = Array.isArray(details.episodes) ? details.episodes as Array<Record<string, unknown>> : [];
        const episode = query.type === 'tv'
          ? episodes.find(row => Number(row.number ?? row.episodeNumber) === (query.episode ?? 1) &&
              (row.seasonNumber === undefined || Number(row.seasonNumber) === (query.season ?? 1)))
          : episodes[0];
        const episodeId = episode ? contentId(episode) : '';
        if (!episodeId) {
          const numberSample = episodes.slice(0, 8)
            .map(row => Number(row.number ?? row.episodeNumber))
            .filter(value => Number.isSafeInteger(value) && value > 0)
            .join(',') || 'none';
          note(query, started, 'episode-not-found', 0,
            `episode-rows=${episodes.length};season-match=${selectedSeasonFound ? 1 : 0};season-id=${selectedSeasonHasContentId ? 1 : 0};season-rows=${seasonRowsCount};season-numbers=${seasonNumberSample};detail-keys=${detailKeySample};episode-numbers=${numberSample}`);
          return empty;
        }
        const tracks = Array.isArray(episode?.tracks) ? episode.tracks as Array<Record<string, unknown>> : [];
        const uniqueTracks = new Map<string, Record<string, unknown>>();
        for (const track of tracks) {
          if (track.existIndividualVideo !== true || track.languageId === undefined || track.languageId === null) continue;
          const id = String(track.languageId).slice(0, 128);
          if (id && !uniqueTracks.has(id)) uniqueTracks.set(id, track);
          if (uniqueTracks.size >= MAX_LANGUAGE_TRACKS) break;
        }
        const trackEntries = [...uniqueTracks.entries()];
        const videoResults: Array<{ languageId: string; payload: Record<string, unknown> | null }> = [];
        // Keep provider fan-out bounded: simultaneous language requests are
        // useful for breadth, but a burst across every advertised track can
        // trigger throttling and make a single title less reliable.
        for (let offset = 0; offset < trackEntries.length; offset += 3) {
          const batch = await Promise.all(trackEntries.slice(offset, offset + 3).map(async ([languageId]) => {
            try {
              return { languageId, payload: await getVideo(contentIdForEpisode, episodeId, languageId, securityKey, fetchImpl, signal, state) };
            } catch {
              return { languageId, payload: null };
            }
          }));
          videoResults.push(...batch);
        }
        if (!videoResults.some(entry => entry.payload && candidateUrls(entry.payload).some(stream => safeHlsUrl(stream.url)))) {
          try { videoResults.push({ languageId: '', payload: await getVideo(contentIdForEpisode, episodeId, undefined, securityKey, fetchImpl, signal, state) }); }
          catch { /* report empty below */ }
        }
        const trackById = new Map(trackEntries);
        const candidates: RawStreamCandidate[] = [];
        const seen = new Set<string>();
        for (const result of videoResults) {
          if (!result.payload) continue;
          const track = trackById.get(result.languageId);
          const language = track ? languageClaim(track) : {};
          for (const stream of candidateUrls(result.payload)) {
            const href = safeHlsUrl(stream.url);
            if (!href) continue;
            const key = `${href}\n${language.code ?? 'und'}\n${stream.quality}`;
            if (seen.has(key)) continue;
            seen.add(key);
            candidates.push({
              key,
              fingerprint: `${new URL(href).pathname}:${language.code ?? 'und'}:${stream.quality}`,
              type: 'hls',
              url: href,
              headers: mediaHeaders(),
              quality: stream.quality,
              ...(language.code ? { claimedAudioLang: language.code } : {}),
              ...(language.label ? { audioLabel: language.label } : {}),
              rank: candidates.length,
            });
            if (candidates.length >= MAX_CANDIDATES) break;
          }
          if (candidates.length >= MAX_CANDIDATES) break;
        }
        if (query.signal?.aborted) { note(query, started, 'aborted'); return empty; }
        const resultStatus = candidates.length ? 'candidates'
          : state.apiErrors.length ? 'api-rejected'
            : state.requests >= MAX_REQUESTS ? 'request-cap' : 'no-playable-hls';
        note(query, started, resultStatus, candidates.length,
          candidates.length ? 'tmdb-title-exact-match' : state.apiErrors.at(-1) ?? 'tmdb-title-exact-match');
        return { candidates, metaHint: { title: metadata.title, ...(metadata.year ? { year: metadata.year } : {}) } };
      } catch (error) {
        const status = signal.aborted ? 'aborted' : error instanceof Error && /^http-\d+$/.test(error.message)
          ? error.message : error instanceof Error ? error.message.slice(0, 64) : 'provider-error';
        note(query, started, status, 0, state.apiErrors.at(-1) ?? 'tmdb-title-exact-match');
        return empty;
      }
    },
  };
}
