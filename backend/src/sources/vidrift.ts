/**
 * Source 9 — VidRift native stream adapter.
 *
 * Uses only the publicly reported TMDB-keyed boot routes for a movie or exact
 * TV episode. The response is treated as untrusted data: only direct public
 * HTTPS HLS/MP4 URLs are emitted, behind the ordinary liveness and sealed
 * relay path. No embed-page scraping, token/cookie synthesis, source-page
 * reverse engineering, or subtitle endpoint access is performed.
 *
 * The upstream route is not part of VidRift's published embed API. Keep this
 * adapter behind a kill switch, make one request per resolution, coalesce
 * concurrent duplicates, and fail closed on 4xx/429 rather than retrying.
 */
import { isPublicMediaUrl } from '../security.js';
import { publicUpstreamFetchWithRedirects } from '../restricted-fetch.js';
import { sourceEnv } from './index.js';
import { extractLanguageCodes } from './lang.js';
import type { DiagEntry, RawSourceResult, RawStreamCandidate, SourceAdapter, SourceQuery } from './types.js';

export const VIDRIFT_SOURCE_ID = 'source-9';
const ORIGIN = 'https://embed.vidrift.net';
const API_REFERER = 'https://vidrift.net/';
const MEDIA_REFERER = `${ORIGIN}/`;
const USER_AGENT = 'Elfura/1.0 (VidRift source adapter)';
const REQUEST_TIMEOUT_MS = 7_000;
const MAX_BODY_BYTES = 768 * 1024;
const MAX_CANDIDATES = 20;
const MIN_REQUEST_GAP_MS = 350;

const cleanString = (raw: unknown, max = 512): string =>
  typeof raw === 'string' ? raw.trim().slice(0, max) : '';

function diag(query: SourceQuery, entry: Omit<DiagEntry, 'adapter'>): void {
  query.diag?.push({ adapter: VIDRIFT_SOURCE_ID, ...entry });
}

function positiveId(value: unknown): string | null {
  const id = String(value ?? '').trim();
  return /^\d{1,12}$/.test(id) ? id : null;
}

function bootPath(query: SourceQuery): string | null {
  const id = positiveId(query.tmdbId);
  if (!id) return null;
  if (query.type === 'movie') return `/api/boot/movie/${id}`;
  const season = query.season ?? 1;
  const episode = query.episode ?? 1;
  if (!Number.isSafeInteger(season) || season < 1 || !Number.isSafeInteger(episode) || episode < 1) return null;
  return `/api/boot/tv/${id}/${season}/${episode}`;
}

function publicMediaUrl(raw: unknown): string | null {
  const text = cleanString(raw, 4096);
  if (!text) return null;
  try {
    const url = new URL(text, ORIGIN);
    return isPublicMediaUrl(url.href) ? url.href : null;
  } catch {
    return null;
  }
}

function languageClaim(raw: unknown): { code?: string; label?: string } {
  const label = cleanString(raw, 96).replace(/^orion\s*[·•]\s*/i, '').trim();
  if (!label || /^original$/i.test(label)) return {};
  const codes = extractLanguageCodes(label);
  const code = codes.length === 1 ? codes[0] : undefined;
  return code ? { code, label } : {};
}

function mediaType(rawType: unknown, url: string): RawStreamCandidate['type'] | null {
  const type = cleanString(rawType, 24).toLowerCase();
  if (type === 'hls' || /\.m3u8(?:[?#]|$)/i.test(url)) return 'hls';
  if (type === 'mp4' || /\.mp4(?:[?#]|$)/i.test(url)) return 'mp4';
  return null;
}

export function vidriftCandidates(payload: unknown): RawStreamCandidate[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const root = payload as Record<string, unknown>;
  const meta = root.meta && typeof root.meta === 'object' && !Array.isArray(root.meta)
    ? root.meta as Record<string, unknown>
    : root;
  const rawStreams: Array<{ url: unknown; type: unknown; name: unknown }> = [];
  if (meta.evionUrl) rawStreams.push({ url: meta.evionUrl, type: 'hls', name: 'Stream' });
  if (Array.isArray(meta.orionStreams)) {
    for (const row of meta.orionStreams.slice(0, MAX_CANDIDATES)) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const stream = row as Record<string, unknown>;
      rawStreams.push({ url: stream.url, type: stream.type, name: stream.name });
    }
  }

  const candidates: RawStreamCandidate[] = [];
  const seen = new Set<string>();
  for (const row of rawStreams) {
    if (candidates.length >= MAX_CANDIDATES) break;
    const url = publicMediaUrl(row.url);
    if (!url || seen.has(url)) continue;
    const type = mediaType(row.type, url);
    if (!type) continue;
    seen.add(url);
    const claim = languageClaim(row.name);
    candidates.push({
      key: `vidrift:${candidates.length + 1}`,
      type,
      url,
      quality: '',
      headers: { Referer: MEDIA_REFERER, 'User-Agent': USER_AGENT },
      ...(claim.code ? { claimedAudioLang: claim.code, audioLabel: claim.label } : {}),
      rank: candidates.length,
    });
  }
  return candidates;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new Error('response-too-large');
  if (!response.body) throw new Error('empty-response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('response-too-large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
  return JSON.parse(text);
}

export function createVidriftAdapter(options: {
  fetchImpl?: typeof fetch;
  enabled?: () => boolean;
  requestTimeoutMs?: number;
} = {}): SourceAdapter {
  const env = sourceEnv();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const enabled = options.enabled ?? (() => (env.ELFURA_VIDRIFT_ENABLED ?? '1') !== '0');
  const timeoutMs = Number.isSafeInteger(options.requestTimeoutMs) && (options.requestTimeoutMs ?? 0) > 0
    ? Math.min(options.requestTimeoutMs!, 20_000)
    : REQUEST_TIMEOUT_MS;
  let nextRequestAt = 0;
  let requestQueue: Promise<void> = Promise.resolve();
  const inFlight = new Map<string, Promise<RawSourceResult>>();

  async function waitForSlot(signal: AbortSignal): Promise<void> {
    const reservation = requestQueue.then(async () => {
      const delay = Math.max(0, nextRequestAt - Date.now());
      if (delay) await new Promise<void>((resolve, reject) => {
        const cleanup = () => signal.removeEventListener('abort', abort);
        const timer = setTimeout(() => { cleanup(); resolve(); }, delay);
        const abort = () => { clearTimeout(timer); cleanup(); reject(new Error('aborted')); };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      if (signal.aborted) throw new Error('aborted');
      nextRequestAt = Date.now() + MIN_REQUEST_GAP_MS;
    });
    requestQueue = reservation.then(() => {}, () => {});
    await reservation;
  }

  async function resolveOnce(query: SourceQuery, path: string): Promise<RawSourceResult> {
    const started = Date.now();
    const signal = query.signal ?? new AbortController().signal;
    try {
      await waitForSlot(signal);
      const response = await publicUpstreamFetchWithRedirects(new URL(path, ORIGIN), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
          Referer: API_REFERER,
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      }, { fetchImpl, maxRedirects: 1 });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        diag(query, {
          lane: 'boot', ok: false, ms: Date.now() - started,
          detail: `http-${response.status}`, status: response.status === 429 ? 'rate-limited' : 'api-rejected',
          reason: `http-${response.status}`, advertised: false,
        });
        return { candidates: [] };
      }
      const payload = await readBoundedJson(response);
      const candidates = vidriftCandidates(payload);
      diag(query, {
        lane: 'boot', ok: candidates.length > 0, ms: Date.now() - started,
        detail: candidates.length ? 'direct-streams-returned' : 'no-safe-direct-streams',
        status: candidates.length ? 'candidates' : 'empty',
        candidateCount: candidates.length, rawRows: candidates.length, advertised: false,
      });
      return { candidates };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      const detail = name === 'TimeoutError' ? 'timeout' : name === 'AbortError' ? 'aborted' : 'request-failed';
      diag(query, {
        lane: 'boot', ok: false, ms: Date.now() - started,
        detail, status: detail, reason: detail, advertised: false,
      });
      return { candidates: [] };
    }
  }

  return {
    id: VIDRIFT_SOURCE_ID,
    label: 'Source 9',
    traits: ['aggregator'],
    discoveryTimeoutMs: timeoutMs + MIN_REQUEST_GAP_MS,
    enabled,
    async resolve(query: SourceQuery): Promise<RawSourceResult> {
      if (!enabled()) return { candidates: [] };
      const path = bootPath(query);
      if (!path) {
        diag(query, { lane: 'boot', ok: false, ms: 0, detail: 'invalid-query', status: 'invalid-query', advertised: false });
        return { candidates: [] };
      }
      const key = `${query.type}:${query.tmdbId}:${query.season ?? 1}:${query.episode ?? 1}`;
      const existing = inFlight.get(key);
      if (existing) return existing;
      const task = resolveOnce(query, path).finally(() => inFlight.delete(key));
      inFlight.set(key, task);
      return task;
    },
  };
}
