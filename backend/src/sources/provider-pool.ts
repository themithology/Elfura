/**
 * Source 6 — measured healthy provider pool (rivestream provider API)
 * ====================================================================
 *
 * Replaces the retired VidSync R2 lane. The bench is the fan-out yield
 * matrix in `docs/source-weakness-map.md`: on 2026-12-17 every backend behind
 * `/api/providers` was probed with ID-solid requests (TMDB id only, no title
 * search) across a movie, an anime TV canary, and the exact titles this
 * source's verify matrix requires. `astron`, `asiacloud`, `fortress`,
 * `primetime` and `primevids` were the only backends that both returned rows
 * and served recognizable manifest bytes (arcturus/electra return rows but
 * deny manifests with 403; the rest answer empty or time out).
 *
 * The adapter queries that healthy subset in parallel, keeps providers in
 * measured order (astron first), and emits one candidate per distinct HTTPS
 * manifest URL with the provider's own quality/language labels. No title
 * search exists anywhere in this file: every request carries a TMDB id.
 *
 * `ELFURA_PROVIDER_POOL_ENABLED=0` switches the lane off without a code
 * change.
 */
import { isPublicMediaUrl } from '../security.js';
import { rowLanguage } from './citadel.js';
import { sourceEnv } from './index.js';
import type { RawSourceResult, RawStreamCandidate, SourceAdapter, SourceQuery } from './types.js';

export const PROVIDER_POOL_SOURCE_ID = 'source-6';

const API_BASE = 'https://scrapper.rivestream.app';
const DEFAULT_REFERER = 'https://www.rivestream.app/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

/**
 * Measured 2026-12-17 (research runs 49947880876 + follow-ups): rows +
 * healthy manifest probes on both canary titles. Order = measured quality
 * (astron carried a 4K movie row and a multi-audio anime master with
 * [hi, en] groups). citadel + kismet joined on run 49958357051 for the
 * failing OP E10: citadel serves jjk e1 (7 rows, 206 m3u8) and OP e10
 * (3 rows, 206) plus movie/TV rows; kismet serves OP e10 with a live HD
 * Japanese manifest (200). arcturus stays out — its 12 OP-e10 rows came
 * back application/octet-stream and every other title 403'd it.
 *
 * Verify round @615578f (run 49960746540): every source-6 job green with
 * these seven lanes — Dune, TMDB-119051 x3, JJK, OP E1/E2/E10 (E10 went
 * 1 option/0 bytes -> 5 options with live bytes after this expansion).
 * Round 2 @e3b28e2 (run 49962028322): source-6 all green again; the run's
 * only reds are the two external upstreams (vidly title routes hanging,
 * nxsha CF-challenging runners) — see docs/source-weakness-map.md.
 */
const HEALTHY_PROVIDERS = ['astron', 'asiacloud', 'fortress', 'primetime', 'primevids', 'citadel', 'kismet'];

/**
 * Per-lane kill switch, as recorded in THIRD-PARTY-NOTICES.md: each pool lane
 * ships behind `ELFURA_POOL_<NAME>_ENABLED=0`, plus the pool-wide
 * `ELFURA_PROVIDER_POOL_ENABLED=0`.
 */
const laneEnabled = (env: Record<string, string | undefined>, provider: string) =>
  (env[`ELFURA_POOL_${provider.toUpperCase()}_ENABLED`] ?? '1') !== '0';

/** One backend answers in ~0.1–1.7 s measured; bound the slow class. */
const PROVIDER_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_CANDIDATES = 32;

const defaultHeaders = () => ({
  'User-Agent': UA,
  Referer: DEFAULT_REFERER,
  Origin: DEFAULT_REFERER.replace(/\/$/, ''),
});

/** Provider labels: numeric heights, 4K, and the opaque quality tokens seen live. */
const qualityOf = (row: Record<string, unknown>): string => {
  const label = String(row.quality ?? row.label ?? '');
  const match = label.match(/\b(2160|1440|1080|720|540|480|360)p\b/i);
  if (match) return `${match[1]}p`;
  if (/\b4k\b/i.test(label)) return '2160p';
  return 'auto';
};

const typeOf = (url: URL): 'hls' | 'dash' | 'mp4' =>
  /\.mpd(?:[?#]|$)/i.test(url.href) ? 'dash' : /\.mp4(?:[?#]|$)/i.test(url.href) ? 'mp4' : 'hls';

/**
 * Extract the provider rows from every payload shape the API has been
 * measured in: a bare array, `{data:[…]}`, and `{data:{sources:[…]}}`.
 */
export function providerPoolRows(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) return payload.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r));
  if (payload && typeof payload === 'object') {
    const data = (payload as { data?: unknown }).data;
    if (Array.isArray(data)) return data.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r));
    if (data && typeof data === 'object' && Array.isArray((data as { sources?: unknown }).sources))
      return (data as { sources: unknown[] }).sources.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r));
  }
  return [];
}

/**
 * Rows → candidates: HTTPS + public only, deduped by href, provider labels
 * become the quality/audio claims (the manifest probe replaces claims with
 * measured tracks, same contract as every other lane).
 */
export function providerPoolCandidates(payload: unknown): { candidates: RawStreamCandidate[]; rejected: Record<string, number> } {
  const rejected: Record<string, number> = {};
  const bump = (why: string) => { rejected[why] = (rejected[why] ?? 0) + 1; };
  const seen = new Set<string>();
  const candidates: RawStreamCandidate[] = [];
  for (const row of providerPoolRows(payload)) {
    if (candidates.length >= MAX_CANDIDATES) break;
    const raw = row.url;
    if (typeof raw !== 'string' || raw.length > 4096 || !raw.startsWith('https://')) {
      bump('invalidUrl');
      continue;
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      bump('invalidUrl');
      continue;
    }
    if (!isPublicMediaUrl(url.href)) {
      bump('unsafeUrl');
      continue;
    }
    if (seen.has(url.href)) {
      bump('duplicate');
      continue;
    }
    seen.add(url.href);
    const language = rowLanguage([row.language, row.quality, row.label].filter((v) => typeof v === 'string').join(' | '));
    const quality = qualityOf(row);
    candidates.push({
      key: url.href,
      fingerprint: `${url.pathname}:${language?.code ?? 'und'}:${quality}`,
      url: url.href,
      type: typeOf(url),
      quality,
      ...(quality === '2160p' ? { fourKCapable: true } : {}),
      ...(language ? { claimedAudioLang: language.code, audioLabel: language.label } : {}),
      headers: defaultHeaders(),
      rank: candidates.length,
    });
  }
  return { candidates, rejected };
}

export function createProviderPoolAdapter(options: { fetchImpl?: typeof fetch } = {}): SourceAdapter {
  const env = sourceEnv();
  const enabled = () => (env.ELFURA_PROVIDER_POOL_ENABLED ?? '1') !== '0';
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    id: PROVIDER_POOL_SOURCE_ID,
    label: 'Source 6',
    traits: ['aggregator'],
    // All five backends run in parallel behind one bounded join; the slowest
    // measured healthy answer was ~1.7 s, the timeout class is5 s.
    discoveryTimeoutMs: 8_000,
    enabled,
    async resolve(query: SourceQuery): Promise<RawSourceResult> {
      const empty: RawSourceResult = { candidates: [] };
      if (!enabled() || !/^\d{1,12}$/.test(String(query.tmdbId))) return empty;
      if (query.type === 'tv' && (!Number.isSafeInteger(query.season ?? 1) || (query.season ?? 1) < 1 ||
          !Number.isSafeInteger(query.episode ?? 1) || (query.episode ?? 1) < 1)) return empty;
      if (query.signal?.aborted) return empty;

      const bucket = String(Math.floor(Date.now() / 3_000_000));
      const lanes = HEALTHY_PROVIDERS.filter((provider) => laneEnabled(env, provider));
      if (!lanes.length) return empty;
      const rows: Array<Record<string, unknown>> = [];
      await Promise.all(lanes.map(async (provider) => {
        const url = new URL(`${API_BASE}/api/provider`);
        url.searchParams.set('provider', provider);
        url.searchParams.set('id', String(query.tmdbId));
        if (query.type === 'tv') {
          url.searchParams.set('season', String(query.season ?? 1));
          url.searchParams.set('episode', String(query.episode ?? 1));
        }
        url.searchParams.set('cb', bucket);
        try {
          const signal = query.signal
            ? AbortSignal.any([AbortSignal.timeout(PROVIDER_TIMEOUT_MS), query.signal])
            : AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
          const response = await fetchImpl(url.href, {
            headers: { ...defaultHeaders(), Accept: 'application/json' },
            redirect: 'follow',
            signal,
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => { });
            return;
          }
          const text = await response.text();
          if (text.length > MAX_RESPONSE_BYTES) return;
          let payload: unknown = null;
          try { payload = JSON.parse(text); } catch { return; }
          // Provider order decides rank: Promise.all preserves registration
          // order only for completion order, so tag and sort afterwards.
          for (const row of providerPoolRows(payload)) rows.push({ ...row, __poolProvider: provider });
        } catch {
          // timeout/abort — the healthy subset tolerates one missing backend
        }
      }));
      if (query.signal?.aborted) return empty;

      const order = new Map(HEALTHY_PROVIDERS.map((p, i) => [p, i]));
      rows.sort((a, b) => (order.get(String(a.__poolProvider)) ?? 99) - (order.get(String(b.__poolProvider)) ?? 99));
      const { candidates } = providerPoolCandidates({ data: { sources: rows } });
      return { candidates };
    },
  };
}
