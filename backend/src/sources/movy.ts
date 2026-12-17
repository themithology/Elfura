/**
 * Source 8 — movy.sx direct source infrastructure (movy-direct)
 * =============================================================
 *
 * A direct-JSON source in the source-1 shape: TMDB id in, stream rows out.
 * The adapter talks to movy.sx's public source service (api.wecollege.net):
 *
 *   GET /seed?mediaId={tmdbId}                      -> { seed, ttlMs }
 *   GET /{city}/sources?title&mediaType&year&tmdbId&imdbId&episodeId
 *        &seasonId&enc=2&seed={seed}                -> stream-cipher payload
 *
 * across sixteen city shards, then decrypts each payload with the service's
 * stream cipher (FNV-seeded 61-slot word generator, XOR keystream, "mvm1"
 * magic) and merges the rows best-first. The cipher port is a line-faithful
 * port of kari's `internal/provider/movysx` (MIT), validated offline against
 * the known-answer vector in kari's `direct_test.go` (seed `test-seed-abc123`,
 * tmdbId 27205) before anything shipped; see THIRD-PARTY-NOTICES.md.
 *
 * Research pedigree (GitHub Actions runs49976478745 /49977513275, bench
 * `backend/test/source8-research.mjs`):10/10 canaries returned live HLS
 * bytes in two consecutive rounds — Fight Club / Dune / Interstellar / GoT /
 * Naruto / JJK / One Piece E1+E2+E10 / TMDB119051 — with per-title quality
 * ladders carrying1080p AND2160p labels, dub rows (English/Spanish/French/
 * Japanese/German measured), and0%5xx across every fetch. Seed discipline
 * (stateful ~30s TTL, quota'd endpoint) is handled by a per-id cache behind
 * a global queue with minimum spacing and Retry-After backoff — the failure
 * class the research rounds4-8 characterized.
 *
 * ID-solid by construction: every request carries a TMDB id. The `title` /
 * `year` / `imdbId` params are metadata lookups performed BY that id (the
 * adapter never searches by title), and the cipher keystream itself is
 * seeded with the tmdbId.
 *
 * Activation is OPERATOR-ONLY: the lane ships default-OFF (no permission
 * record exists yet — see THIRD-PARTY-NOTICES.md) and activates only when
 * the operator sets `ELFURA_MOVY_ENABLED=1`; the flag is also the kill
 * switch once activated.
 */
import { isPublicMediaUrl } from '../security.js';
import { rowLanguage } from './citadel.js';
import { sourceEnv } from './index.js';
import type { DiagEntry, RawSourceResult, RawStreamCandidate, SourceAdapter, SourceQuery } from './types.js';

export const MOVY_SOURCE_ID = 'source-8';

const API_BASE = 'https://api.wecollege.net';
const SHARDS = [
  'miami', 'boise', 'chicago', 'reno', 'oakland', 'seattle', 'phoenix', 'atlanta',
  'portland', 'austin', 'munich', 'paris', 'delhi', 'cancun', 'vegas', 'berlin',
] as const;
const MOVY_REFERER = 'https://www.movy.sx/';
const MOVY_ORIGIN = 'https://www.movy.sx';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const ACCEPT_LANGUAGE = 'en-US,en;q=0.9';

/** One backend shard answers in ~0.2-1.4 s measured; bound the slow class. */
const SHARD_TIMEOUT_MS = 5_000;
const SEED_TIMEOUT_MS = 8_000;
/** The seed endpoint is quota'd: serialize all seed traffic with spacing. */
const SEED_MIN_SPACING_MS = 4_000;
/** Server-side seed TTL measured ~30 s; refresh before that. */
const SEED_TTL_MS = 25_000;
const SEED_MAX_ATTEMPTS = 3;
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_CANDIDATES = 32;

/** Dub labels the service uses inside the `quality` field (kari kit.go). */
const DUB_LANGS: Record<string, string> = {
  hindi: 'hi', english: 'en', tamil: 'ta', telugu: 'te',
  spanish: 'es', french: 'fr', portuguese: 'pt', german: 'de',
  italian: 'it', arabic: 'ar', russian: 'ru', japanese: 'ja',
  korean: 'ko', chinese: 'zh', indonesian: 'id', turkish: 'tr',
};

const dubLangOf = (quality: string): string =>
  DUB_LANGS[quality.trim().toLowerCase()] ?? '';

/** Canonical ladder labels; backend nicknames (Vimeos, Luluvdoo...) fold to auto. */
function normalizeQuality(quality: string): string {
  switch (quality.trim().toLowerCase()) {
    case '2160p': case '4k': case 'uhd': return '2160p';
    case '1440p': case 'qhd': case '2k': return '1440p';
    case '1080p': case 'fhd': case 'fullhd': case 'full-hd': return '1080p';
    case '720p': case 'hd': return '720p';
    case '576p': return '576p';
    case '480p': case 'sd': return '480p';
    case '360p': return '360p';
    default: return 'auto';
  }
}

const QUALITY_RANK: Record<string, number> = {
  '2160p': 0, '1440p': 1, '1080p': 2, '720p': 3, '576p': 4, '480p': 5, '360p': 6, auto: 7,
};

function streamType(rawUrl: string): 'hls' | 'dash' | 'mp4' {
  const l = rawUrl.toLowerCase();
  if (l.includes('.m3u8')) return 'hls';
  if (l.includes('.mpd')) return 'dash';
  if (l.includes('.mp4') || l.includes('.m4s') || l.includes('/mp4/')) return 'mp4';
  return 'hls';
}

/** Dedupe key: origin + path, ignoring volatile signed query strings. */
function canonicalKey(href: string): string {
  try {
    const u = new URL(href);
    return `${u.origin}${u.pathname}`;
  } catch {
    return href;
  }
}

// --- Stream cipher (line-faithful port of kari movysx/direct.go, MIT) ------
// Validated against kari's direct_test.go known-answer vector before ship.

const rotl32 = (x: number, n: number): number => {
  n &= 31;
  x = x >>> 0;
  return n ? ((x << n) | (x >>> (32 - n))) >>> 0 : x;
};

const mixHash = (l: number): number => {
  l = l >>> 0;
  l = (l ^ (l >>> 16)) >>> 0;
  l = Math.imul(l, 2246822507) >>> 0;
  l = (l ^ (l >>> 13)) >>> 0;
  l = Math.imul(l, 3266489909) >>> 0;
  return (l ^ (l >>> 16)) >>> 0;
};

const fnvSeed = (str: string): number => {
  let o = 2166136261;
  for (let i = 0; i < str.length; i++) o = Math.imul(o ^ str.charCodeAt(i), 16777619) >>> 0;
  return mixHash(o);
};

function keystream(seed: string, tmdbId: number, n: number): Uint8Array {
  const slots = new Uint32Array(61);
  const present = new Uint8Array(61);
  let i = mixHash(fnvSeed(seed) ^ mixHash((tmdbId ^ 2654435769) >>> 0));
  for (let r = 0; r < 8; r++) {
    const idx = i % 61;
    i = rotl32((i + 2654435769) >>> 0, 7 + (r & 7));
    slots[idx] = (i ^ mixHash(i)) >>> 0;
    present[idx] = 1;
    i = mixHash((i + idx) >>> 0);
  }
  let acc = mixHash((i ^ 2779096485) >>> 0);
  const out = new Uint8Array(n);
  let produced = 0;
  let offset = 0;
  while (produced < n) {
    const r = acc % 61;
    const neg = present[r] ? 0xffffffff : 0;
    const u = slots[r];
    const d = Math.imul(2654435769, offset + 1) >>> 0;
    let g = ((acc ^ (u ^ d)) | (acc & (u ^ d) & neg)) >>> 0;
    g = (rotl32((g + acc) >>> 0, r) ^ rotl32(acc, (r * 7) & 31)) >>> 0;
    acc = mixHash((g + 2654435769) >>> 0);
    slots[r] = acc;
    present[r] = 1;
    offset++;
    for (let k = 0; k < 4 && produced < n; k++) out[produced++] = (acc >>> (8 * k)) & 0xff;
  }
  return out;
}

/** Decrypt one shard payload: base64url -> XOR keystream -> "mvm1" magic -> JSON. */
export function decryptMovyPayload(enc: string, seed: string, tmdbId: number): string {
  if (!enc || !seed) throw new Error('movy decrypt: empty payload or seed');
  let b64 = enc.replace(/-/g, '+').replace(/_/g, '/');
  if (b64.length % 4) b64 += '='.repeat(4 - (b64.length % 4));
  const raw = Buffer.from(b64, 'base64');
  const ks = keystream(seed, tmdbId, raw.length);
  for (let i = 0; i < raw.length; i++) raw[i] ^= ks[i];
  if (raw.length < 4 || raw[0] !== 109 || raw[1] !== 118 || raw[2] !== 109 || raw[3] !== 49) {
    throw new Error('movy decrypt: bad magic');
  }
  return raw.subarray(4).toString('utf8');
}

// --- Shard payload -> candidates ------------------------------------------

interface MovySourceRow { url?: string; file?: string; quality?: string; typ?: string }
interface MovyPayload { sources?: MovySourceRow[] }

export interface MovyMergeStats {
  rows: number;
  audioRows: number;
  rejected: Record<string, number>;
}

/**
 * Merge decrypted shard payloads into validated candidates: dub rows (the
 * `quality` field carries the language label) become language-tagged audio
 * lanes, everything else ranks best-first by ladder label.
 */
export function movyMerge(payloads: string[], rejected: Record<string, number>): RawStreamCandidate[] {
  const bump = (why: string) => { rejected[why] = (rejected[why] ?? 0) + 1; };
  const seen = new Set<string>();
  const normal: Array<{ url: string; quality: string; type: 'hls' | 'dash' | 'mp4' }> = [];
  const audio: Array<{ url: string; lang: string; label: string }> = [];

  for (const text of payloads) {
    let payload: MovyPayload;
    try {
      payload = JSON.parse(text) as MovyPayload;
    } catch {
      bump('badPayload');
      continue;
    }
    for (const row of payload.sources ?? []) {
      const raw = typeof row.url === 'string' && row.url ? row.url : row.file;
      if (typeof raw !== 'string' || raw.length > 4096 || !raw.startsWith('https://')) {
        bump('invalidUrl');
        continue;
      }
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        bump('invalidUrl');
        continue;
      }
      if (!isPublicMediaUrl(parsed.href)) {
        bump('unsafeUrl');
        continue;
      }
      const key = canonicalKey(parsed.href);
      if (seen.has(key)) {
        bump('duplicate');
        continue;
      }
      seen.add(key);
      const label = typeof row.quality === 'string' ? row.quality : '';
      const lang = dubLangOf(label);
      if (lang) {
        audio.push({ url: parsed.href, lang, label: label.trim() });
      } else {
        normal.push({ url: parsed.href, quality: normalizeQuality(label), type: streamType(parsed.href) });
      }
    }
  }

  // Best-first: ladder rank, mp4 preferred over HLS at parity (kari parity).
  normal.sort((a, b) => {
    const ra = QUALITY_RANK[a.quality] ?? 7;
    const rb = QUALITY_RANK[b.quality] ?? 7;
    if (ra !== rb) return ra - rb;
    const ma = a.type === 'mp4' ? 0 : 1;
    const mb = b.type === 'mp4' ? 0 : 1;
    return ma - mb;
  });

  const candidates: RawStreamCandidate[] = [];
  const headers = { Referer: MOVY_REFERER, 'User-Agent': DESKTOP_UA };
  const push = (
    url: string,
    quality: string,
    type: 'hls' | 'dash' | 'mp4',
    extra: Partial<RawStreamCandidate> = {},
  ) => {
    if (candidates.length >= MAX_CANDIDATES) return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      bump('invalidUrl');
      return;
    }
    if (!isPublicMediaUrl(parsed.href)) {
      bump('unsafeUrl');
      return;
    }
    const dupKey = `${parsed.origin}${parsed.pathname}`;
    if (seen.has(`c:${dupKey}`)) {
      bump('duplicate');
      return;
    }
    seen.add(`c:${dupKey}`);
    const language = rowLanguage([extra.audioLabel ?? '', quality].filter(Boolean).join(' | '));
    candidates.push({
      key: parsed.href,
      fingerprint: `${parsed.pathname}:${language?.code ?? 'und'}:${quality}`,
      url: parsed.href,
      type,
      quality,
      ...(quality === '2160p' ? { fourKCapable: true } : {}),
      ...(language ? { claimedAudioLang: language.code, audioLabel: language.label } : {}),
      headers,
      rank: candidates.length,
      ...extra,
    });
  };

  for (const row of normal) push(row.url, row.quality, row.type);
  for (const row of audio) {
    push(row.url, 'auto', streamType(row.url), {
      claimedAudioLang: row.lang,
      audioLabel: row.label,
      audioVariant: 'dub',
    });
  }
  return candidates;
}

// --- Seed manager ----------------------------------------------------------

interface SeedEntry { seed: string; expiresAt: number }

/**
 * Per-mediaId seed cache behind a process-wide queue. The endpoint is
 * stateful (TTL ~30 s) and quota'd (parallel fetches trip429): every seed
 * request serializes with minimum spacing, honors Retry-After, and shares
 * one in-flight fetch per id.
 */
class MovySeedManager {
  private cache = new Map<string, SeedEntry>();
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;
  private inflight = new Map<string, Promise<string | null>>();

  constructor(private fetchImpl: typeof fetch) {}

  async get(mediaId: string, signal?: AbortSignal): Promise<string | null> {
    const hit = this.cache.get(mediaId);
    if (hit && hit.expiresAt > Date.now()) return hit.seed;
    const pending = this.inflight.get(mediaId);
    if (pending) return pending;
    const job = this.enqueue(mediaId, signal).finally(() => this.inflight.delete(mediaId));
    this.inflight.set(mediaId, job);
    return job;
  }

  /** Force a fresh seed (mass-401 recovery path). */
  async refresh(mediaId: string, signal?: AbortSignal): Promise<string | null> {
    this.cache.delete(mediaId);
    return this.get(mediaId, signal);
  }

  private enqueue(mediaId: string, signal?: AbortSignal): Promise<string | null> {
    const run = this.queue.then(() => this.request(mediaId, signal));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async request(mediaId: string, signal?: AbortSignal): Promise<string | null> {
    const spacing = this.lastRequestAt + SEED_MIN_SPACING_MS - Date.now();
    if (spacing > 0) await sleep(spacing, signal);
    for (let attempt = 0; attempt < SEED_MAX_ATTEMPTS; attempt++) {
      if (signal?.aborted) return null;
      if (attempt) await sleep(2_000 * attempt, signal);
      this.lastRequestAt = Date.now();
      let res: Response;
      try {
        res = await this.fetchImpl(`${API_BASE}/seed?mediaId=${encodeURIComponent(mediaId)}`, {
          headers: seedHeaders(),
          signal: combine(signal, SEED_TIMEOUT_MS),
        });
      } catch {
        continue;
      }
      if (res.ok) {
        const body: unknown = await res.json().catch(() => null);
        const seed = body && typeof body === 'object' ? (body as { seed?: unknown }).seed : null;
        if (typeof seed === 'string' && seed) {
          const ttlRaw = body && typeof body === 'object' ? (body as { ttlMs?: unknown }).ttlMs : null;
          const ttl = typeof ttlRaw === 'number' && ttlRaw > 0 ? Math.min(ttlRaw, SEED_TTL_MS) : SEED_TTL_MS;
          this.cache.set(mediaId, { seed, expiresAt: Date.now() + ttl });
          return seed;
        }
      }
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 8_000, 20_000);
        await sleep(waitMs, signal);
        continue;
      }
      return null; // non-429 failure: do not hammer
    }
    return null;
  }
}

const seedHeaders = () => ({
  'User-Agent': DESKTOP_UA,
  Referer: MOVY_REFERER,
  Origin: MOVY_ORIGIN,
  'Accept-Language': ACCEPT_LANGUAGE,
  Accept: 'application/json, text/plain, */*',
});

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => { clearTimeout(timer); resolve(); },
      { once: true },
    );
  });
}

function combine(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// --- Adapter ---------------------------------------------------------------

export function createMovyAdapter(options: { fetchImpl?: typeof fetch } = {}): SourceAdapter {
  const env = sourceEnv();
  const fetchImpl = options.fetchImpl ?? fetch;
  const seeds = new MovySeedManager(fetchImpl);
  // Operator-only activation: default OFF until ELFURA_MOVY_ENABLED=1.
  const enabled = () => env.ELFURA_MOVY_ENABLED === '1';

  const diag = (query: SourceQuery, lane: string, ok: boolean, ms: number, detail: string, status?: number): void => {
    if (!query.diag) return;
    const entry: DiagEntry = { adapter: MOVY_SOURCE_ID, lane, ok, ms, detail };
    if (status !== undefined) entry.status = String(status);
    query.diag.push(entry);
  };

  async function fanout(
    query: SourceQuery,
    params: URLSearchParams,
    seed: string,
  ): Promise<{ payloads: string[]; unauthorized: number; statuses: Record<string, number> }> {
    const payloads: string[] = [];
    let unauthorized = 0;
    const statuses: Record<string, number> = {};
    await Promise.all(SHARDS.map(async (city) => {
      const url = new URL(`${API_BASE}/${city}/sources`);
      for (const [k, v] of params.entries()) url.searchParams.set(k, v);
      url.searchParams.set('seed', seed);
      const t0 = Date.now();
      let res: Response;
      try {
        res = await fetchImpl(url.href, {
          headers: seedHeaders(),
          signal: combine(query.signal, SHARD_TIMEOUT_MS),
          redirect: 'follow',
        });
      } catch {
        diag(query, city, false, Date.now() - t0, 'network');
        return;
      }
      statuses[city] = res.status;
      if (res.status === 401) {
        unauthorized++;
        diag(query, city, false, Date.now() - t0, 'seed-rejected', res.status);
        return;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        diag(query, city, false, Date.now() - t0, 'http', res.status);
        return;
      }
      const text = await res.text();
      if (text.length > MAX_RESPONSE_BYTES) {
        diag(query, city, false, Date.now() - t0, 'oversize', res.status);
        return;
      }
      try {
        payloads.push(decryptMovyPayload(text.trim(), seed, Number(query.tmdbId)));
        diag(query, city, true, Date.now() - t0, 'ok', res.status);
      } catch {
        diag(query, city, false, Date.now() - t0, 'decrypt', res.status);
      }
    }));
    return { payloads, unauthorized, statuses };
  }

  return {
    id: MOVY_SOURCE_ID,
    label: 'Source 8',
    // Cold path: seed queue spacing + shard fanout measured at1-6.5 s warm,
    // up to ~12 s when the seed queue is busy (research rounds8-9).
    discoveryTimeoutMs: 12_000,
    enabled,

    async resolve(query: SourceQuery): Promise<RawSourceResult> {
      const empty: RawSourceResult = { candidates: [] };
      if (!enabled()) return empty;
      const tmdbId = String(query.tmdbId ?? '');
      if (!/^\d{1,12}$/.test(tmdbId)) return empty;
      if (query.type === 'tv' && (!Number.isSafeInteger(query.season ?? 1) || (query.season ?? 1) < 1 ||
        !Number.isSafeInteger(query.episode ?? 1) || (query.episode ?? 1) < 1)) return empty;
      if (query.signal?.aborted) return empty;

      const params = new URLSearchParams({
        title: (query.title ?? '').slice(0, 300),
        mediaType: query.type === 'tv' ? 'tv' : 'movie',
        year: (query.year ?? '').slice(0, 12),
        tmdbId,
        imdbId: (query.imdbId ?? '').slice(0, 24),
        episodeId: String(Math.max(query.episode ?? 1, 1)),
        seasonId: String(Math.max(query.season ?? 1, 1)),
        enc: '2',
      });

      const t0 = Date.now();
      let seed = await seeds.get(tmdbId, query.signal);
      if (!seed || query.signal?.aborted) {
        diag(query, 'seed', false, Date.now() - t0, seed ? 'aborted' : 'seed-exhausted');
        return empty;
      }

      let result = await fanout(query, params, seed);
      // Stateful seed: if the shared TTL elapsed mid-resolve the shards answer
      // mass-401 — refresh once and retry (kari's refreshSeed path).
      if (!result.payloads.length && result.unauthorized >= 4) {
        const fresh = await seeds.refresh(tmdbId, query.signal);
        if (fresh && fresh !== seed) {
          seed = fresh;
          result = await fanout(query, params, seed);
        }
      }
      if (!result.payloads.length) {
        diag(query, 'merge', false, Date.now() - t0, `no-payloads:${result.unauthorized}x401`);
        return empty;
      }

      const rejected: Record<string, number> = {};
      const candidates = movyMerge(result.payloads, rejected);
      if (!candidates.length) {
        diag(query, 'merge', false, Date.now() - t0, 'no-candidates');
        return empty;
      }
      // Measured edge latency (seed + fanout elapsed) and the distinct
      // ladder-label count — both are real numbers the player's quality UI
      // consumes; the payload advertises 360p..2160p labels per title.
      const elapsed = Date.now() - t0;
      const ladderLabels = new Set(
        candidates.filter((c) => c.quality !== 'auto').map((c) => c.quality),
      );
      for (const candidate of candidates) {
        candidate.latencyMs = elapsed;
        if (candidate.quality !== 'auto') {
          candidate.qualityOptions = ladderLabels.size;
          if (ladderLabels.has('2160p')) candidate.fourKCapable = true;
        }
      }
      if (candidates.some((c) => c.claimedAudioLang)) {
        for (const candidate of candidates) {
          if (candidate.quality !== 'auto') candidate.audioLayoutHint = 'multi';
        }
      }
      diag(query, 'merge', true, elapsed,
        `candidates=${candidates.length} ladder=${ladderLabels.size} rejected=${JSON.stringify(rejected)}`);
      return { candidates };
    },
  };
}
