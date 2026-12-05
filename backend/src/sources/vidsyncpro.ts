/**
 * Source 6 — VidSync R2 manifest adapter (v5 schema)
 * ==================================================
 *
 * This lane reads the static manifest JSON files hosted on the operator's R2
 * bucket (`vidsync-r2-v5` schema, ~120-day TTL, refreshed periodically):
 *
 *   movie:  /v5/movie/{tmdbId}/1_1.json
 *   tv:     /v5/tv/{tmdbId}/{season}_{episode}.json
 *   anime:  /v5/anime/{anilistId}/1_{episode}.json   (AniList numbering)
 *
 * The manifest is used with permission granted to TheOGPirateBot websites, as
 * represented by the operator (see THIRD-PARTY-NOTICES.md). No upstream
 * provider names cross into playback output; candidates are sealed behind the
 * relay like every other lane. `ELFURA_VIDSYNC_R2_ENABLED=0` switches the lane
 * off without a code change.
 *
 * Every candidate is emitted as the manifest advertises it: `url` first, then
 * `directUrl`/`rawUrl`/`permanent_m3u8_url`. Media headers carry only a
 * browser User-Agent and the operator's whitelisted Referer.
 */
import { createHash } from 'node:crypto';
import { isPublicMediaUrl } from '../security.js';
import { publicUpstreamFetchWithRedirects } from '../restricted-fetch.js';
import { normalizeLang } from './lang.js';
import { sourceEnv } from './index.js';
import type { RawSourceResult, RawStreamCandidate, RawTrackRef, SourceAdapter, SourceQuery } from './types.js';

export const VIDSYNCPRO_SOURCE_ID = 'source-6';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const DEFAULT_MANIFEST_BASE = 'https://r2.vidsync.pro/v5';
const DEFAULT_REFERER = 'https://embed.theogpiratebot.online/';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // measured manifests run 170–400 KB
const MAX_CANDIDATES = 32;
const MAX_SUBTITLES_PER_ENTRY = 12;

/* Compact manifest tags that are not valid BCP-47 on their own. */
const LANG_ALIASES: Record<string, string> = {
  esla: 'es-419',
  ptbr: 'pt-BR',
  es419: 'es-419',
  pt_BR: 'pt-BR',
};

const normalizeManifestLang = (raw: unknown): { code: string; label: string } => {
  const cleaned = String(raw ?? '').trim();
  if (!cleaned) return { code: 'und', label: '' };
  const aliased = LANG_ALIASES[cleaned] ?? LANG_ALIASES[cleaned.toLowerCase()] ?? cleaned;
  return normalizeLang(aliased);
};

const heightsFrom = (raw: unknown): number[] => {
  if (!Array.isArray(raw)) return [];
  const heights = raw
    .map((item) => /(\d{3,4})p/i.exec(String(item))?.[1])
    .filter((h): h is string => Boolean(h))
    .map((h) => Number(h))
    .filter((n) => Number.isFinite(n));
  return [...new Set(heights)].sort((a, b) => b - a);
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const publicHttpsUrl = (raw: unknown): string | null => {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  try {
    const url = new URL(raw);
    return isPublicMediaUrl(url.href) ? url.href : null;
  } catch {
    return null;
  }
};

const safeUaFromEntry = (entry: Record<string, unknown>): string => {
  const headers = isRecord(entry.headers) ? entry.headers : isRecord(entry.streamHeaders) ? entry.streamHeaders : null;
  const ua = headers ? Object.entries(headers).find(([name]) => name.toLowerCase() === 'user-agent')?.[1] : null;
  return typeof ua === 'string' && ua.length <= 512 && !/[\r\n]/.test(ua) ? ua : USER_AGENT;
};

/* ------------------------------------------------------------------ */
/* Manifest parsing                                                     */
/* ------------------------------------------------------------------ */

export type VidsyncProRejected = Record<string, number>;

function subtitleRefs(
  entrySubs: unknown,
  manifestSubs: unknown,
  server: string,
): RawTrackRef[] {
  const collect = (raw: unknown): RawTrackRef[] => {
    if (!Array.isArray(raw)) return [];
    const out: RawTrackRef[] = [];
    const seen = new Set<string>();
    for (const value of raw) {
      if (out.length >= MAX_SUBTITLES_PER_ENTRY) break;
      if (!isRecord(value)) continue;
      const url = publicHttpsUrl(value.url);
      if (!url) continue;
      const lang = normalizeManifestLang(value.language ?? value.lang);
      if (!lang.code || lang.code === 'und' || seen.has(lang.code)) continue;
      seen.add(lang.code);
      const formatRaw = String(value.format ?? 'vtt').toLowerCase();
      const format = formatRaw === 'srt' || formatRaw === 'ass' ? formatRaw : 'vtt';
      out.push({
        lang: lang.code,
        label: String(value.label ?? lang.label ?? lang.code).slice(0, 80),
        url,
        format,
      });
    }
    return out;
  };
  const perEntry = collect(entrySubs);
  if (perEntry.length) return perEntry;
  if (!server || !Array.isArray(manifestSubs)) return [];
  const matching = manifestSubs.filter((value) => isRecord(value) && String(value.server ?? '') === server);
  return collect(matching);
}

function parseAvailableAudioLangs(entry: Record<string, unknown>): string[] {
  for (const field of ['audioTracks', 'allAudioTracks']) {
    const list = entry[field];
    if (!Array.isArray(list) || !list.length) continue;
    const langs: string[] = [];
    for (const track of list) {
      const raw = isRecord(track) ? (track.language ?? track.lang ?? track.audioLanguage) : track;
      const code = normalizeManifestLang(raw).code;
      if (code && code !== 'und' && !langs.includes(code)) langs.push(code);
      if (langs.length >= 12) break;
    }
    if (langs.length) return langs;
  }
  return [];
}

function entryType(entry: Record<string, unknown>): 'hls' | 'dash' | 'mp4' | null {
  const type = String(entry.type ?? '').trim().toLowerCase();
  if (type === 'hls' || type === 'm3u8') return 'hls';
  if (type === 'dash' || type === 'mpd') return 'dash';
  if (type === 'mp4') return 'mp4';
  for (const candidate of [entry.url, entry.directUrl, entry.rawUrl, entry.permanent_m3u8_url]) {
    const url = publicHttpsUrl(candidate);
    if (!url) continue;
    if (/\.m3u8(\?|$)/i.test(url)) return 'hls';
    if (/\.mpd(\?|$)/i.test(url)) return 'dash';
    if (/\.mp4(\?|$)/i.test(url)) return 'mp4';
  }
  return null;
}

function entryUrl(entry: Record<string, unknown>, type: 'hls' | 'dash' | 'mp4'): string | null {
  const preferred = [entry.url, entry.directUrl, entry.rawUrl];
  if (type === 'hls') preferred.push(entry.permanent_m3u8_url);
  for (const candidate of preferred) {
    const url = publicHttpsUrl(candidate);
    if (url) return url;
  }
  return null;
}

export function vidsyncProCandidates(body: unknown, referer: string = DEFAULT_REFERER): { candidates: RawStreamCandidate[]; rejected: VidsyncProRejected } {
  const candidates: RawStreamCandidate[] = [];
  const rejected: VidsyncProRejected = {};
  if (!isRecord(body)) {
    rejected.invalidManifest = 1;
    return { candidates, rejected };
  }
  if (body.schema !== 'vidsync-r2-v5') {
    rejected.unsupportedSchema = 1;
    return { candidates, rejected };
  }
  const manifestSubs = body.subtitles;
  const rows = Array.isArray(body.sources) ? body.sources.slice(0, MAX_CANDIDATES * 4) : [];
  if (!Array.isArray(body.sources)) rejected.missingSources = 1;
  const seen = new Set<string>();
  const fingerprintInput = (url: string, type: string, quality: string) =>
    `${new URL(url).origin}${new URL(url).pathname}|${type}|${quality}`;
  const ranked: RawStreamCandidate[] = [];

  for (const value of rows) {
    if (!isRecord(value)) {
      rejected.invalidRow = (rejected.invalidRow ?? 0) + 1;
      continue;
    }
    if (value.isHealthy === false) {
      rejected.unhealthy = (rejected.unhealthy ?? 0) + 1;
      continue;
    }
    const type = entryType(value);
    if (!type) {
      rejected.unsupportedType = (rejected.unsupportedType ?? 0) + 1;
      continue;
    }
    const url = entryUrl(value, type);
    if (!url) {
      rejected.invalidUrl = (rejected.invalidUrl ?? 0) + 1;
      continue;
    }
    if (seen.has(url)) {
      rejected.duplicate = (rejected.duplicate ?? 0) + 1;
      continue;
    }
    seen.add(url);

    const qualityRaw = String(value.quality ?? '').trim().toLowerCase();
    const height = /(\d{3,4})p/.exec(qualityRaw)?.[1];
    const quality = height ? `${height}p` : qualityRaw === 'auto' || !qualityRaw ? 'auto' : String(value.quality).slice(0, 32);
    const ladder = heightsFrom(value.availableQualities);
    const audioLang = normalizeManifestLang(value.audio ?? value.audioLanguage);
    const availableAudioLangs = parseAvailableAudioLangs(value);
    const latencyRaw = Number(isRecord(value.movieboxMeta) ? value.movieboxMeta.latencyMs : value.latencyMs);
    const latencyMs = Number.isFinite(latencyRaw) && latencyRaw > 0 ? Math.min(60_000, Math.round(latencyRaw)) : undefined;
    const server = String(value.server ?? '').slice(0, 40);
    const subtitles = subtitleRefs(value.subtitles, manifestSubs, server);

    ranked.push({
      key: createHash('sha256').update(url).digest('hex'),
      fingerprint: createHash('sha256').update(fingerprintInput(url, type, quality)).digest('hex'),
      type,
      url,
      headers: {
        'User-Agent': safeUaFromEntry(value),
        Referer: referer,
      },
      quality,
      ...(ladder.length ? { qualityLadder: ladder, qualityOptions: ladder.length } : { qualityOptions: 1 }),
      ...(audioLang.code !== 'und' ? { claimedAudioLang: audioLang.code, audioLabel: audioLang.label } : {}),
      ...(availableAudioLangs.length > 1 ? { claimedAudioLangs: availableAudioLangs, audioLayoutHint: 'multi' as const } :
        availableAudioLangs.length === 1 ? { claimedAudioLangs: availableAudioLangs } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(subtitles.length ? { subtitles } : {}),
      rank: 0, // assigned after sorting
    });
  }

  // ABR/HLS rows first (they carry ladders), then ascending provider latency.
  // The registry's own measured probe remains the authority on ordering.
  ranked.sort((a, b) => {
    const aHls = a.type === 'hls' ? 0 : 1;
    const bHls = b.type === 'hls' ? 0 : 1;
    if (aHls !== bHls) return aHls - bHls;
    const aLat = a.latencyMs ?? 10_000;
    const bLat = b.latencyMs ?? 10_000;
    if (aLat !== bLat) return aLat - bLat;
    return 0;
  });

  for (const [index, candidate] of ranked.slice(0, MAX_CANDIDATES).entries()) {
    candidates.push({ ...candidate, rank: index });
  }
  if (rows.length > MAX_CANDIDATES * 4) rejected.inputLimit = rows.length - MAX_CANDIDATES * 4;
  if (Array.isArray(body.sources) && body.sources.length > MAX_CANDIDATES) {
    rejected.candidatesCapped = body.sources.length - MAX_CANDIDATES;
  }
  return { candidates, rejected };
}

function manifestReferer(): string {
  const override = sourceEnv().ELFURA_VIDSYNC_R2_REFERER;
  if (typeof override === 'string' && override.length <= 512 && !/[\r\n]/.test(override)) {
    try {
      const url = new URL(override);
      if (url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash) return url.href;
    } catch { /* fall through to default */ }
  }
  return DEFAULT_REFERER;
}

function manifestBase(): string {
  const override = sourceEnv().ELFURA_VIDSYNC_R2_BASE;
  if (typeof override === 'string' && /^https:\/\/[a-z0-9.-]+(?::\d+)?\/?v5\/?$/i.test(override) && !/[\r\n]/.test(override)) {
    return override.replace(/\/$/, '');
  }
  return DEFAULT_MANIFEST_BASE;
}

function manifestPath(query: SourceQuery): string | null {
  const tmdbId = String(query.tmdbId ?? '');
  if (query.type === 'movie') {
    return /^\d{1,12}$/.test(tmdbId) ? `/movie/${tmdbId}/1_1.json` : null;
  }
  if (query.type !== 'tv') return null;
  const anilistId = String(query.anilistId ?? '');
  if (/^\d{1,12}$/.test(anilistId)) {
    const anilistEpisode = Number(query.anilistEpisode ?? query.episode ?? 1);
    if (!Number.isSafeInteger(anilistEpisode) || anilistEpisode < 1 || anilistEpisode > 5000) return null;
    return `/anime/${anilistId}/1_${anilistEpisode}.json`;
  }
  const season = query.season ?? 1;
  const episode = query.episode ?? 1;
  if (!/^\d{1,12}$/.test(tmdbId)) return null;
  if (!Number.isSafeInteger(season) || season < 1 || season > 500 || !Number.isSafeInteger(episode) || episode < 1 || episode > 5000) return null;
  return `/tv/${tmdbId}/${season}_${episode}.json`;
}

function composeSignal(parent: AbortSignal | undefined): AbortSignal {
  const local = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return parent ? AbortSignal.any([parent, local]) : local;
}

function note(query: SourceQuery, started: number, result: RawSourceResult, rejected: VidsyncProRejected, reason = ''): void {
  query.diag?.push({
    adapter: VIDSYNCPRO_SOURCE_ID,
    lane: 'catalogue',
    ok: result.candidates.length > 0,
    ms: Date.now() - started,
    detail: 'bounded-manifest-fetch',
    status: reason || (result.candidates.length ? 'candidates' : 'empty'),
    candidateCount: result.candidates.length,
    rejected,
  });
}

export function createVidsyncProAdapter(options: { fetchImpl?: typeof fetch; enabled?: () => boolean } = {}): SourceAdapter {
  const env = sourceEnv();
  const enabled = options.enabled ?? (() => (env.ELFURA_VIDSYNC_R2_ENABLED ?? '1') !== '0');
  return {
    id: VIDSYNCPRO_SOURCE_ID,
    label: 'Source 6',
    traits: ['aggregator'],
    discoveryTimeoutMs: 15_000,
    enabled,
    async resolve(query: SourceQuery): Promise<RawSourceResult> {
      const started = Date.now();
      const empty = { candidates: [] };
      if (!enabled()) {
        note(query, started, empty, { disabled: 1 }, 'disabled');
        return empty;
      }
      const path = manifestPath(query);
      if (!path) {
        note(query, started, empty, { invalidQuery: 1 }, 'invalid-query');
        return empty;
      }
      if (query.signal?.aborted) {
        note(query, started, empty, {}, 'aborted');
        return empty;
      }
      const url = `${manifestBase()}${path}`;
      let body: unknown = null;
      let fetchFailed = false;
      try {
        const response = await publicUpstreamFetchWithRedirects(url, {
          headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, Referer: manifestReferer() },
          redirect: 'manual',
          signal: composeSignal(query.signal),
        }, { fetchImpl: options.fetchImpl, maxRedirects: 2 });
        if (!response.ok || !response.body) {
          fetchFailed = true;
        } else {
          const declared = Number(response.headers.get('content-length') || 0);
          if (declared > MAX_RESPONSE_BYTES) {
            fetchFailed = true;
          } else {
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let received = 0;
            let overflow = false;
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              received += part.value.byteLength;
              if (received > MAX_RESPONSE_BYTES) { overflow = true; await reader.cancel().catch(() => {}); break; }
              chunks.push(part.value);
            }
            if (overflow) {
              fetchFailed = true;
            } else {
              const bytes = new Uint8Array(received);
              let offset = 0;
              for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
              body = JSON.parse(new TextDecoder().decode(bytes));
            }
          }
        }
      } catch {
        fetchFailed = true;
      }
      if (fetchFailed || body === null) {
        const reason = query.signal?.aborted ? 'aborted' : 'fetch-failed';
        note(query, started, empty, fetchFailed ? { fetchFailed: 1 } : { parseFailed: 1 }, reason);
        return empty;
      }
      const parsed = vidsyncProCandidates(body, manifestReferer());
      const result: RawSourceResult = { candidates: parsed.candidates };
      if (query.signal?.aborted) {
        note(query, started, { candidates: [] }, {}, 'aborted');
        return { candidates: [] };
      }
      note(query, started, result, parsed.rejected);
      return result;
    },
  };
}
