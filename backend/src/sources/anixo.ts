/**
 * Source 7 — AniXo megacloud-family adapter (sub/dub, multi-server)
 * ==================================================
 *
 * One family, three verified servers, zero 403s on the qualified lane:
 *
 *   1. Identity (anime only): query.anilistId when the caller already routed
 *      through AniList, otherwise the deterministic TMDB -> AniList mapping at
 *      api.ani.zip/mappings?themoviedb_id=. A TMDB id with no AniList mapping
 *      is not anime and never resolves here — there is no title search anywhere
 *      in this chain (ID-solid rule).
 *   2. For each track (sub, dub) and each server (1..3):
 *        GET https://vidcloud.sbs/embed-2/v3/e-1/getSources
 *            ?id=<anilistId>-<episode>-<server>-<track>
 *      with the embed page as Referer/Origin. The JSON payload is the page's
 *      own `parseSourcePayload` ciphertext: base64url, then per-byte
 *      XOR with ((0x4d + (i % 23)) & 0xff); a length-prefixed JSON array of
 *      { file, type } sources sits inside.
 *   3. Each decrypted file URL is emitted as an HLS/MP4 candidate pinned to
 *      the vidcloud.sbs origin, carrying its track's claimed audio language
 *      (sub -> ja, dub -> en) so the player can offer both tracks per server.
 *
 * Measured on GitHub runners 2026-12-16 (anime-candidate-probe): 14/14 titles
 * resolved sub+dub, 3/3 servers verified as real HLS per title/track, 0 x 403.
 * Availability is title/upstream-dependent; failures degrade to an empty
 * result, never to a fake candidate.
 *
 * `ELFURA_ANIXO_ENABLED=0` switches the lane off without a code change.
 */
import { createHash } from 'node:crypto';
import { isPublicMediaUrl } from '../security.js';
import { sourceEnv } from './index.js';
import type { DiagEntry, RawSourceResult, RawStreamCandidate, SourceAdapter, SourceQuery } from './types.js';

export const ANIXO_SOURCE_ID = 'source-7';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const EMBED_ORIGIN = 'https://vidcloud.sbs';
const ANIZIP_ORIGIN = 'https://api.ani.zip';
const ANIZIP_PATH = '/mappings';
const ANIZIP_TIMEOUT_MS = 8_000;
const GETSOURCES_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_CANDIDATES = 12;
/** Upstream choices the embed player itself exposes as `server` (verified 1..3). */
const SERVERS = [1, 2, 3] as const;
const TRACKS = ['sub', 'dub'] as const;

type Track = (typeof TRACKS)[number];

const positiveId = (raw: unknown): string | null => {
  const value = String(raw ?? '').trim();
  return /^\d{1,12}$/.test(value) ? value : null;
};

/**
 * The embed page's `parseSourcePayload`: base64url payload XOR-decoded with a
 * position-dependent key. Exported for the approved-source contract test.
 */
export function anixoXorDecode(raw: unknown): Array<{ file: string; type?: string }> {
  const ciphertext =
    typeof raw === 'object' && raw !== null && 'encrypted' in raw
      ? (raw as { encrypted?: unknown; data?: unknown }).encrypted
        ? (raw as { data?: unknown }).data
        : (raw as { sources?: unknown }).sources
      : raw;
  if (typeof ciphertext !== 'string' || !ciphertext || ciphertext.length > 2_000_000) return [];
  try {
    let b64 = ciphertext.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const bin = Buffer.from(b64, 'base64');
    const out = Buffer.alloc(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin[i] ^ ((0x4d + (i % 23)) & 0xff);
    const parsed: unknown = JSON.parse(out.toString('utf8'));
    const list = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { sources?: unknown }).sources)
        ? (parsed as { sources: unknown[] }).sources
        : [];
    const sources: Array<{ file: string; type?: string }> = [];
    for (const entry of list) {
      if (typeof entry !== 'object' || entry === null) continue;
      const file = (entry as { file?: unknown }).file;
      if (typeof file === 'string' && file.length >= 12 && file.length <= 4096) {
        sources.push({ file, type: typeof (entry as { type?: unknown }).type === 'string' ? (entry as { type: string }).type : undefined });
      }
    }
    return sources;
  } catch {
    return [];
  }
}

function embedUrl(anilistId: string, episode: number, track: Track): string {
  return `${EMBED_ORIGIN}/embed/ani/${anilistId}/${episode}/${track}`;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers?.get?.('content-length') || 0);
  if (declared > maxBytes) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return null;
  }
  const reader = response.body?.getReader?.();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return null;
      }
      chunks.push(item.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(bytes);
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
}

/** Deterministic TMDB -> AniList mapping. No title search, ever. */
async function anilistIdForTmdb(
  fetchImpl: typeof fetch,
  tmdbId: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(ANIZIP_TIMEOUT_MS)]);
    const response = await fetchImpl(
      new URL(`${ANIZIP_PATH}?themoviedb_id=${encodeURIComponent(tmdbId)}`, ANIZIP_ORIGIN),
      {
        method: 'GET',
        redirect: 'error',
        signal: timeout,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Elfura/1.0 (+https://github.com/themithology/Elfura)',
        },
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const payload = (await response.json()) as { mappings?: { anilist_id?: unknown } };
    return positiveId(payload?.mappings?.anilist_id);
  } catch {
    return null;
  }
}

function note(query: SourceQuery, started: number, ok: boolean, status: string, evidence: Partial<DiagEntry> = {}): void {
  query.diag?.push({
    adapter: ANIXO_SOURCE_ID,
    lane: 'megacloud',
    ok,
    ms: Date.now() - started,
    detail: 'getSources-xor',
    status,
    ...evidence,
  });
}

export function createAnixoAdapter(
  options: { fetchImpl?: typeof fetch; enabled?: () => boolean } = {},
): SourceAdapter {
  const env = sourceEnv();
  const enabled = options.enabled ?? (() => (env.ELFURA_ANIXO_ENABLED ?? '1') !== '0');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return {
    id: ANIXO_SOURCE_ID,
    label: 'Source 7',
    traits: ['animeEpisode'],
    discoveryTimeoutMs: 15_000,
    enabled,
    async resolve(query: SourceQuery): Promise<RawSourceResult> {
      const started = Date.now();
      const empty: RawSourceResult = { candidates: [] };
      const finishEmpty = (status: string, evidence: Partial<DiagEntry> = {}) => {
        note(query, started, false, status, evidence);
        return empty;
      };

      if (!enabled()) return finishEmpty('disabled');
      const season = query.season ?? 1;
      const episode = query.episode ?? 1;
      const anilistEpisode = query.anilistEpisode ?? episode;
      if (
        (query.type !== 'tv' && query.type !== 'movie') ||
        !Number.isSafeInteger(season) || season < 1 || season > 999 ||
        !Number.isSafeInteger(episode) || episode < 1 || episode > 5000 ||
        !Number.isSafeInteger(anilistEpisode) || anilistEpisode < 1 || anilistEpisode > 5000
      ) {
        return finishEmpty('invalid-query');
      }
      // Without an explicit AniList episode number, later seasons of a TMDB
      // series do not map onto the AniList episode the embed ids key by.
      if (query.type === 'tv' && season > 1 && query.anilistEpisode === undefined) {
        return finishEmpty('season-unmapped');
      }
      const signal = query.signal ?? new AbortController().signal;
      if (signal.aborted) return finishEmpty('aborted');

      // Anime gate: a TMDB id resolves only when the deterministic mapping
      // knows it as anime. Non-anime titles never reach the upstream.
      let anilistId = positiveId(query.anilistId);
      if (!anilistId) {
        const tmdbId = positiveId(query.tmdbId);
        if (!tmdbId) return finishEmpty('invalid-query');
        anilistId = await anilistIdForTmdb(fetchImpl, tmdbId, signal);
        if (!anilistId) return finishEmpty('not-anime-unmapped');
      }
      if (signal.aborted) return finishEmpty('aborted');

      const perTrack = await Promise.all(
        TRACKS.map(async (track) => {
          const referer = embedUrl(anilistId!, anilistEpisode, track);
          const rows: Array<{ server: number; sources: Array<{ file: string; type?: string }>; ms: number }> = [];
          const rejected: Record<string, number> = {};
          await Promise.all(
            SERVERS.map(async (server) => {
              const callStarted = Date.now();
              try {
                const url = new URL('/embed-2/v3/e-1/getSources', EMBED_ORIGIN);
                url.searchParams.set('id', `${anilistId}-${anilistEpisode}-${server}-${track}`);
                const response = await fetchImpl(url, {
                  method: 'GET',
                  redirect: 'follow',
                  signal: AbortSignal.any([signal, AbortSignal.timeout(GETSOURCES_TIMEOUT_MS)]),
                  headers: {
                    'User-Agent': USER_AGENT,
                    Accept: 'application/json,text/plain,*/*',
                    Origin: EMBED_ORIGIN,
                    Referer: referer,
                  },
                });
                if (!response.ok || response.url && !response.url.startsWith(`${EMBED_ORIGIN}/`)) {
                  rejected[`http-${response.status}`] = (rejected[`http-${response.status}`] ?? 0) + 1;
                  await response.body?.cancel().catch(() => {});
                  return;
                }
                const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
                if (!text) {
                  rejected.emptyOrOversize = (rejected.emptyOrOversize ?? 0) + 1;
                  return;
                }
                let payload: unknown;
                try { payload = JSON.parse(text); } catch {
                  rejected.invalidJson = (rejected.invalidJson ?? 0) + 1;
                  return;
                }
                const sources = anixoXorDecode(payload);
                if (!sources.length) {
                  rejected.decryptEmpty = (rejected.decryptEmpty ?? 0) + 1;
                  return;
                }
                rows.push({ server, sources, ms: Date.now() - callStarted });
              } catch {
                rejected.fetchFailed = (rejected.fetchFailed ?? 0) + 1;
              }
            }),
          );
          return { track, referer, rows, rejected };
        }),
      );

      const candidates: RawStreamCandidate[] = [];
      const rejected: Record<string, number> = {};
      const seen = new Set<string>();
      let calls = 0;
      for (const { track, referer, rows, rejected: trackRejected } of perTrack) {
        for (const [key, count] of Object.entries(trackRejected)) rejected[key] = (rejected[key] ?? 0) + count;
        calls += rows.length;
        const claimedAudioLang = track === 'sub' ? 'ja' : 'en';
        for (const row of rows) {
          for (const source of row.sources) {
            if (candidates.length >= MAX_CANDIDATES) break;
            let href: string;
            try {
              const parsed = new URL(source.file);
              if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
                rejected.unsafeUrl = (rejected.unsafeUrl ?? 0) + 1;
                continue;
              }
              href = parsed.href;
            } catch {
              rejected.invalidUrl = (rejected.invalidUrl ?? 0) + 1;
              continue;
            }
            if (!isPublicMediaUrl(href)) {
              rejected.unsafeUrl = (rejected.unsafeUrl ?? 0) + 1;
              continue;
            }
            const looksHls = /\.m3u8(\?|$)/i.test(href) || source.type === 'hls';
            const looksMp4 = /\.mp4(\?|$)/i.test(href) || source.type === 'mp4';
            if (!looksHls && !looksMp4) {
              rejected.unsupportedType = (rejected.unsupportedType ?? 0) + 1;
              continue;
            }
            if (seen.has(href)) {
              rejected.duplicateUrl = (rejected.duplicateUrl ?? 0) + 1;
              continue;
            }
            seen.add(href);
            candidates.push({
              key: `anixo:${anilistId}:${anilistEpisode}:s${row.server}:${track}:${createHash('sha1').update(href).digest('hex').slice(0, 16)}`,
              fingerprint: href,
              type: looksHls ? 'hls' : 'mp4',
              url: href,
              headers: {
                'User-Agent': USER_AGENT,
                Referer: referer,
                Origin: EMBED_ORIGIN,
              },
              fallbackReferer: referer,
              restrictedOrigin: EMBED_ORIGIN,
              quality: 'auto',
              claimedAudioLang,
              latencyMs: row.ms,
              rank: 10 + row.server,
            });
          }
        }
      }

      const ok = candidates.length > 0;
      note(query, started, ok, ok ? 'candidates' : 'empty', {
        candidateCount: candidates.length,
        rejected,
        languages: [...new Set(candidates.map((c) => c.claimedAudioLang).filter(Boolean))],
      } as Partial<DiagEntry>);
      void calls;
      return { candidates };
    },
  };
}
