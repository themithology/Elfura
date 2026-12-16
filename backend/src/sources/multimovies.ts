/**
 * Source 2 — NAMA MultiMovies adapter.
 *
 * The upstream extractor is adapted in multimovies-provider.ts. This boundary
 * supplies Elfura's TMDB metadata, enforces bounded public-only egress, strips
 * provider labels and unsafe headers, and emits only sealed-relay candidates.
 */
import { createHash } from 'node:crypto';
import { isPublicMediaUrl } from '../security.js';
import { publicUpstreamFetchWithRedirects } from '../restricted-fetch.js';
import { extractLanguageCodes, normalizeLang } from './lang.js';
import { sourceEnv } from './index.js';
import { getStreams as getProviderStreams } from './multimovies-provider.js';
import type { RawSourceResult, RawStreamCandidate, SourceAdapter, SourceQuery } from './types.js';

export const MULTIMOVIES_SOURCE_ID = 'source-2';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_HTTP_REQUESTS = 100;
const MAX_CONCURRENT_REQUESTS = 5;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_CANDIDATES = 32;

type ProviderStream = {
  url?: unknown;
  type?: unknown;
  name?: unknown;
  quality?: unknown;
  headers?: unknown;
};
type FetchState = {
  requests: number;
  active: number;
  waiters: Array<{ grant: () => boolean }>;
};
type FetchOptions = {
  fetchImpl?: typeof fetch;
  getStreams?: typeof getProviderStreams;
  enabled?: () => boolean;
  onRequest?: (url: string, method: string) => void | Promise<void>;
  onResponse?: (url: string, method: string, status: number) => void | Promise<void>;
};

function composeSignal(parent: AbortSignal | undefined): AbortSignal {
  const local = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return parent ? AbortSignal.any([parent, local]) : local;
}

async function acquireFetchSlot(state: FetchState, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  if (state.active < MAX_CONCURRENT_REQUESTS) {
    state.active += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const index = state.waiters.indexOf(waiter);
      if (index >= 0) state.waiters.splice(index, 1);
      finish();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const waiter = {
      grant: () => {
        if (settled) return false;
        settled = true;
        finish();
        if (signal.aborted) {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          return false;
        }
        resolve();
        return true;
      },
    };
    state.waiters.push(waiter);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function releaseFetchSlot(state: FetchState): void {
  while (state.waiters.length) {
    if (state.waiters.shift()!.grant()) return;
  }
  state.active = Math.max(0, state.active - 1);
}

function addResponseUrl(response: Response, url: string): Response {
  if (!response.url) {
    try { Object.defineProperty(response, 'url', { value: url, configurable: true }); } catch { /* optional metadata */ }
  }
  return response;
}

function boundedResponse(
  response: Response,
  url: string,
  signal: AbortSignal,
  release: () => void,
): Response {
  const declaredBytes = Number(response.headers.get('content-length') || 0);
  if (declaredBytes > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    release();
    throw new Error('upstream response exceeded the source limit');
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    release();
    return addResponseUrl(new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }), response.url || url);
  }

  const reader = response.body.getReader();
  let bytesRead = 0;
  let finished = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const finish = () => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', onAbort);
    release();
  };
  const onAbort = () => {
    const reason = signal.reason ?? new DOMException('Aborted', 'AbortError');
    void reader.cancel(reason).catch(() => {});
    try { streamController?.error(reason); } catch { /* stream already closed */ }
    finish();
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          finish();
          controller.close();
          return;
        }
        bytesRead += part.value.byteLength;
        if (bytesRead > MAX_RESPONSE_BYTES) {
          const error = new Error('upstream response exceeded the source limit');
          await reader.cancel(error).catch(() => {});
          finish();
          controller.error(error);
          return;
        }
        controller.enqueue(part.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => {});
    },
  });
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  return addResponseUrl(wrapped, response.url || url);
}

function createBoundedFetch(
  parentSignal: AbortSignal | undefined,
  injectedFetch: typeof fetch | undefined,
  state: FetchState,
  onRequest?: FetchOptions['onRequest'],
  onResponse?: FetchOptions['onResponse'],
): typeof fetch {
  return async (input, init = {}) => {
    const rawUrl = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
    const requestSignal = composeSignal(parentSignal ?? init.signal ?? undefined);
    await acquireFetchSlot(state, requestSignal);
    let slotReleased = false;
    const release = () => {
      if (slotReleased) return;
      slotReleased = true;
      releaseFetchSlot(state);
    };
    try {
      const response = await publicUpstreamFetchWithRedirects(rawUrl, {
        ...init,
        signal: requestSignal,
        redirect: 'manual',
      }, {
        fetchImpl: injectedFetch,
        maxRedirects: 3,
        onRequest: async (url, method) => {
          await onRequest?.(url, method);

          if (state.requests >= MAX_HTTP_REQUESTS) throw new Error('source request budget reached');
          state.requests += 1;
        },
        onResponse: (url, method, status) => onResponse?.(url, method, status),
      });
      return boundedResponse(response, rawUrl, requestSignal, release);
    } catch (error) {
      release();
      throw error;
    }
  };
}

function safeHeaders(raw: unknown): Record<string, string> {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
  const referer = Object.entries(source).find(([name]) => name.toLowerCase() === 'referer')?.[1];
  if (typeof referer === 'string' && referer.length <= 4096 && !/[\r\n]/.test(referer)) {
    try {
      const url = new URL(referer);
      if (isPublicMediaUrl(url.href) && !url.hash) headers.Referer = `${url.origin}/`;
    } catch { /* discard malformed provider header */ }
  }
  const origin = Object.entries(source).find(([name]) => name.toLowerCase() === 'origin')?.[1];
  if (typeof origin === 'string' && origin.length <= 512 && !/[\r\n]/.test(origin)) {
    try {
      const url = new URL(origin);
      if (isPublicMediaUrl(url.href) && url.pathname === '/' && !url.search && !url.hash) {
        headers.Origin = url.origin;
      }
    } catch { /* discard malformed provider header */ }
  }
  return headers;
}

function candidateFromStream(value: unknown, rank: number): RawStreamCandidate | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as ProviderStream;
  if (typeof raw.url !== 'string' || raw.url.length > 8192) return null;
  let url: URL;
  try { url = new URL(raw.url); } catch { return null; }
  if (!isPublicMediaUrl(url.href)) return null;
  const type = String(raw.type || '').trim().toLowerCase();
  if (type !== 'hls' && type !== 'mp4') return null;
  const streamLabel = String(raw.name || raw.quality || '').slice(0, 512);
  const height = /\b(2160|1440|1080|720|540|480|360)p\b/i.exec(streamLabel)?.[1];
  const quality = height ? `${height}p` : 'auto';
  const languageLabel = streamLabel.split('|').slice(1).join(' ').trim();
  const languageCodes = [...new Set(extractLanguageCodes(languageLabel)
    .map(language => normalizeLang(language).code)
    .filter(code => code && code !== 'und'))];
  const multiAudioHint = /\b(?:multi[\s-]*audio|multilingual)\b/i.test(streamLabel);
  const fingerprint = createHash('sha256')
    .update(`${url.origin}${url.pathname}|${type}|${quality}`)
    .digest('hex');
  return {
    key: createHash('sha256').update(url.href).digest('hex'),
    fingerprint,
    type,
    url: url.href,
    headers: safeHeaders(raw.headers),
    quality,
    ...(type === 'mp4' ? { probeMp4Audio: true } : {}),
    ...(languageCodes.length === 1 ? { claimedAudioLang: languageCodes[0] } :
      languageCodes.length > 1 ? { claimedAudioLangs: languageCodes } : {}),
    ...(languageCodes.length === 1 ? { audioLabel: normalizeLang(languageCodes[0]).label } :
      multiAudioHint ? { audioLabel: 'Multi-Audio' } : {}),
    ...(multiAudioHint ? { audioLayoutHint: 'multi' as const } : {}),
    rank,
  };
}

export function multimoviesCandidates(streams: unknown): { candidates: RawStreamCandidate[]; rejected: Record<string, number> } {
  const input = Array.isArray(streams) ? streams : [];
  const candidates: RawStreamCandidate[] = [];
  const rejected: Record<string, number> = {};
  const seen = new Set<string>();
  for (const value of input.slice(0, MAX_CANDIDATES * 4)) {
    const candidate = candidateFromStream(value as ProviderStream, candidates.length);
    if (!candidate) {
      rejected.invalid = (rejected.invalid || 0) + 1;
      continue;
    }
    if (seen.has(candidate.url)) {
      rejected.duplicate = (rejected.duplicate || 0) + 1;
      continue;
    }
    seen.add(candidate.url);
    candidates.push(candidate);
    if (candidates.length >= MAX_CANDIDATES) break;
  }
  if (input.length > MAX_CANDIDATES * 4) rejected.inputLimit = input.length - MAX_CANDIDATES * 4;
  return { candidates, rejected };
}

function providerMetadata(query: SourceQuery, metadata: Awaited<ReturnType<NonNullable<SourceQuery['resolveMetaFallback']>>> | null) {
  const title = String(metadata?.rawTitle || metadata?.title || query.title || '').trim();
  const original = String(metadata?.originalTitle || metadata?.rawTitle || query.title || '').trim();
  const year = String(metadata?.year || metadata?.releaseDate?.slice(0, 4) || query.year || '').trim();
  const season = query.type === 'tv' ? query.season ?? 1 : undefined;
  const episode = query.type === 'tv' ? query.episode ?? 1 : undefined;
  const episodeOffset = query.type === 'tv'
    ? (metadata?.seasons ?? [])
      .filter(item => item.seasonNumber > 0 && item.seasonNumber < (season ?? 1))
      .reduce((sum, item) => sum + Math.max(0, Number(item.episodeCount) || 0), 0)
    : 0;
  return {
    type: query.type,
    tmdbId: String(query.tmdbId),
    originalLanguage: String(metadata?.originalLanguage || ''),
    title,
    original,
    year,
    poster: '',
    ...(season !== undefined ? { season, episode, absEpisode: episodeOffset + (episode ?? 1) } : {}),
    episodeName: String(metadata?.episodeName || ''),
    altTitles: [],
  };
}

function note(query: SourceQuery, started: number, result: RawSourceResult, requests: number, rejected: Record<string, number>, reason = ''): void {
  query.diag?.push({
    adapter: MULTIMOVIES_SOURCE_ID,
    lane: 'catalogue',
    ok: result.candidates.length > 0,
    ms: Date.now() - started,
    detail: `bounded-stream-discovery; requests=${Math.min(requests, MAX_HTTP_REQUESTS)}`,
    status: reason || (result.candidates.length ? 'candidates' : 'empty'),
    candidateCount: result.candidates.length,
    rejected,
  });
}

export function createMultimoviesAdapter(options: FetchOptions = {}): SourceAdapter {
  const env = sourceEnv();
  const enabled = options.enabled ?? (() => (env.ELFURA_MULTIMOVIES_ENABLED ?? '1') !== '0');
  const getStreams = options.getStreams ?? getProviderStreams;
  return {
    id: MULTIMOVIES_SOURCE_ID,
    label: 'Source 2',
    traits: ['aggregator'],
    // One HLS playlist may use the provider's 8 s fetch timeout plus one retry.
    // Leave enough room for that bounded retry to finish before the registry
    // cancels a single-source discovery.
    discoveryTimeoutMs: 20_000,
    enabled,
    async resolve(query: SourceQuery): Promise<RawSourceResult> {
      const started = Date.now();
      const empty = { candidates: [] };
      if (!enabled() || !/^\d{1,12}$/.test(String(query.tmdbId)) ||
          (query.type === 'tv' && (!Number.isSafeInteger(query.season ?? 1) || (query.season ?? 1) < 1 ||
            !Number.isSafeInteger(query.episode ?? 1) || (query.episode ?? 1) < 1))) {
        note(query, started, empty, 0, { invalidQuery: 1 }, 'invalid-query');
        return empty;
      }
      if (query.signal?.aborted) {
        note(query, started, empty, 0, {}, 'aborted');
        return empty;
      }

      let metadata: Awaited<ReturnType<NonNullable<SourceQuery['resolveMetaFallback']>>> | null = null;
      try {
        metadata = query.resolveMetaFallback ? await query.resolveMetaFallback() : null;
      } catch {
        note(query, started, empty, 0, { metadata: 1 }, 'metadata-unavailable');
        return empty;
      }
      if (query.signal?.aborted) {
        note(query, started, empty, 0, {}, 'aborted');
        return empty;
      }
      const meta = providerMetadata(query, metadata);
      if (!meta.title) {
        note(query, started, empty, 0, { metadata: 1 }, 'metadata-title-unavailable');
        return empty;
      }

      const state: FetchState = { requests: 0, active: 0, waiters: [] };
      const fetchImpl = createBoundedFetch(query.signal, options.fetchImpl, state, options.onRequest, options.onResponse);
      let streams: unknown[] = [];
      let reason = '';
      // The provider's lanes flake independently (a redirect chain, a sealed
      // payload missing on the first fetch) while the exact-ID hosts are
      // rotating into 403s. The live qualification proved a second pass finds
      // streams where the first returned none — retry an empty pass exactly
      // once with whatever budget remains, then report honestly.
      for (let pass = 0; pass < 2; pass += 1) {
        streams = [];
        reason = '';
        try {
          const output = await getStreams(meta, { fetchImpl });
          streams = Array.isArray(output) ? output : [];
        } catch {
          reason = query.signal?.aborted ? 'aborted' : 'provider-error';
        }
        if (streams.length > 0 || reason || query.signal?.aborted) break;
        if (Date.now() - started > 12_000) break; // leave the second pass room inside discoveryTimeoutMs
      }
      const parsed = multimoviesCandidates(streams);
      const result: RawSourceResult = {
        candidates: parsed.candidates,
        ...(meta.title ? { metaHint: { title: meta.title, ...(meta.year ? { year: meta.year } : {}) } } : {}),
      };
      if (!reason && query.signal?.aborted) reason = 'aborted';
      note(query, started, result, state.requests, parsed.rejected, reason);
      return result;
    },
  };
}
