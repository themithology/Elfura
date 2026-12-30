/**
 * Elfura Backend — Parallel Deep Stream Liveness Verifier & Audio Harvester
 * =========================================================================
 * Eliminates dead streams ("master-alive / child-dead" HTML redirects like
 * `cdn.mhbdtv.top`, `403 Forbidden` direct links, expired tokens, 5xx mirrors)
 * BEFORE they ever cross into Part 1 (`UniformPlaybackResponse`), while:
 *   1. Pre-warming `relay.ts`'s bounded RAM manifest cache (`0ms` first load!).
 *   2. Harvesting ALL real `#EXT-X-MEDIA:TYPE=AUDIO` and DASH `<AdaptationSet>`
 *      audio tracks directly from live manifests (zero hardcoded tracks!).
 *   3. Deduplicating probes across shared CDN URLs with a bounded RAM cache
 *      (zero local disk writes, strictly adhering to `RULES.md`).
 */

import {
  extractManifestAudioLangs,
  extractManifestAudioRenditions,
  resolveHlsChildUrl,
  seedManifestRamCache,
  verifyDirectSegmentOffload,
} from '../relay.js';
import { isSafeUpstreamUrl, matchesRestrictedOrigin, safeProbeInit } from '../security.js';
import { restrictedFetchWithRedirects } from '../restricted-fetch.js';
import { extractLanguageCodes, normalizeLang } from './lang.js';
import { extractMp4AudioEvidence, extractMp4AudioEvidenceByRanges } from './mp4-audio.js';
import { isImageContentType, sniffMediaBytes } from './media-sniff.js';
import type { RawStreamCandidate } from './types.js';
import { PolicyCache } from '../memory-policy.js';
import { ProbeGate } from './probe-gate.js';

// Keep each title's burst bounded, but enforce the true process-wide ceiling in
// one place. ProbeGate rotates queued work between resolve batches under load.
const MAX_PROBES_PER_BATCH = 40; // matches PROCESS_PROBE_LIMIT: one batch for typical big titles
const PROCESS_PROBE_LIMIT = 40;
const PROBE_QUEUE_TIMEOUT_MS = 3_000;
const PROBE_NETWORK_TIMEOUT_MS = 3_000;
// Once a probe holds a gate slot, the caller keeps this much patience measured
// from admission — the historical first-wave/late-wave caller window. Queueing
// may consume the longer admission window (the registry's verify signal), but
// a probe that has its slot and still hangs must not hold the response past
// the startup budget (startup-budget.mjs).
const PROBE_EXEC_PATIENCE_MS = 1_200;
const probeGate = new ProbeGate(PROCESS_PROBE_LIMIT);
export function livenessWorkload(): { active: number; waiting: number; limit: number } { return probeGate.snapshot(); }

const DEFAULT_PROBE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const MAX_LIVENESS_CACHE = 1024;
/** Alive observations are reusable much longer than they used to be: a CDN that
 * answered seconds ago answers for minutes, and every re-probe spends the box's
 * CPU and egress budget. Operators on big boxes may lower this for fresher
 * evidence. */
const envMs = (name: string, fallback: number, min: number, max: number): number => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.max(min, Math.min(max, Math.floor(raw))) : fallback;
};
const ALIVE_TTL_MS = envMs('ELFURA_LIVENESS_ALIVE_TTL_MS', 600_000, 30_000, 3_600_000);
const DEAD_TTL_MS = envMs('ELFURA_LIVENESS_DEAD_TTL_MS', 90_000, 10_000, 600_000);
const MAX_PROBE_MANIFEST_BYTES = 512 * 1024;

export interface LivenessProbeOutcome {
  alive: boolean;
  confirmedDead: boolean;
  rttMs?: number;
  discoveredAudioLangs?: string[];
  manifestKind?: 'hls-master' | 'hls-media' | 'dash';
  manifestAudioRenditions?: number;
  manifestVideoVariants?: number;
  /** Distinct rendition heights (desc) for multi-quality ABR streams. */
  qualityLadder?: number[];
  /** Measured quality-option count; it does not establish a multi-quality ladder by itself. */
  qualityOptions?: number;
  /** Highest variant bandwidth (bits/s) measured from the manifest. */
  maxBitrate?: number;
  /** Total runtime of the stream when it can be measured from a VOD playlist. */
  durationSec?: number;
}

/**
 * Total duration of a VOD HLS media playlist, in seconds.
 *
 * Only closed playlists (`#EXT-X-ENDLIST`) are trusted: for a live/event
 * playlist the sum is just "how much has happened so far" and would wrongly
 * condemn a perfectly good stream. Returns null when it cannot be measured, and
 * a null measurement never filters anything.
 */
export function sumHlsDurationSec(bodyText: string): number | null {
  if (!/#EXT-X-ENDLIST\b/i.test(bodyText)) return null;
  let total = 0;
  let segments = 0;
  for (const match of bodyText.matchAll(/#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/gi)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > 0) {
      total += value;
      segments += 1;
    }
  }
  if (!segments || !Number.isFinite(total) || total <= 0) return null;
  return Math.round(total);
}

/** Extract the ABR ladder (distinct heights, desc) and peak variant bandwidth from an HLS master or DASH MPD. */
export function extractQualityLadder(
  text: string,
  isDash: boolean,
): { ladder: number[]; options: number; maxBitrate?: number } {
  const heights = new Set<number>();
  let maxBitrate = 0;
  const out = (ladder: number[], options: number): { ladder: number[]; options: number; maxBitrate?: number } => ({
    ladder,
    options,
    ...(maxBitrate > 0 ? { maxBitrate } : {}),
  });
  if (isDash) {
    for (const m of text.matchAll(/<Representation\b[^>]*\bheight="(\d+)"/gi)) {
      const h = Number(m[1]);
      if (h > 0) heights.add(h);
    }
    for (const m of text.matchAll(/<Representation\b[^>]*\bbandwidth="(\d+)"/gi)) {
      const bps = Number(m[1]);
      if (bps > maxBitrate) maxBitrate = bps;
    }
    if (!heights.size) {
      // Representations without heights are not a usable quality ladder.
      return out([], 0);
    }
  } else {
    let variants = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!/^#EXT-X-STREAM-INF\b/i.test(line.trim())) continue;
      variants++;
      const res = line.match(/\bRESOLUTION=\d+x(\d+)\b/i);
      if (res) heights.add(Number(res[1]));
      const bw = line.match(/\bBANDWIDTH=(\d+)/i);
      if (bw) {
        const bps = Number(bw[1]);
        if (bps > maxBitrate) maxBitrate = bps;
      }
    }
    if (!variants) return out([], 1);
    // Variants without RESOLUTION are NOT a usable quality ladder (players
    // render them as "0k"): quality stays unknown, never multi-quality.
    if (heights.size < 2) return out([...heights], heights.size);
  }
  const ladder = [...heights].sort((a, b) => b - a);
  return out(ladder, Math.max(1, ladder.length));
}

interface CachedLivenessEntry extends LivenessProbeOutcome {
  observedAt: number;
  expiresAt: number;
}

const livenessRamCache = new PolicyCache<CachedLivenessEntry>(MAX_LIVENESS_CACHE);
const livenessInFlight = new Map<string, Promise<LivenessProbeOutcome>>();

function cacheKeyFor(
  url: string,
  headers?: Record<string, string>,
  restrictedOrigin?: string,
  fallbackReferer?: string,
): string {
  return `${url}|${JSON.stringify(headers ?? {})}${restrictedOrigin ? `|restricted:${restrictedOrigin}` : ''}` +
    `${fallbackReferer ? `|fallback:${JSON.stringify(fallbackReferer)}` : ''}`;
}

function getCachedLiveness(key: string): CachedLivenessEntry | null {
  const hit = livenessRamCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    livenessRamCache.delete(key);
    return null;
  }
  livenessRamCache.delete(key);
  livenessRamCache.set(key, hit);
  return hit;
}

/** Age of the cached observation; this is not a fresh playback test. */
export function cachedCandidateEvidenceAgeMs(candidate: RawStreamCandidate): number | null {
  const hit = getCachedLiveness(cacheKeyFor(candidate.url, candidate.headers, candidate.restrictedOrigin, candidate.fallbackReferer));
  return hit ? Math.max(0, Date.now() - hit.observedAt) : null;
}

/** Report only existing liveness evidence; does not initiate upstream requests. */
/**
 * What is known about a candidate's manifest, from whichever source of truth is
 * available. Checked in this order:
 *   1. what this request measured, carried on the candidate itself;
 *   2. what an earlier request remembers, when payload caching is enabled.
 *
 * All ranking, filtering and per-lane reporting goes through here so that
 * switching caching off cannot silently change how streams are chosen.
 */
export function candidateEvidence(candidate: RawStreamCandidate): LivenessProbeOutcome | null {
  const measured = candidate.measuredThisRequest;
  const remembered = cachedCandidateEvidence(candidate);
  if (!measured) return remembered;
  const hasCurrentQualityEvidence = measured.qualityOptions !== undefined || measured.qualityLadder !== undefined;
  return {
    alive: measured.alive,
    confirmedDead: measured.confirmedDead ?? !measured.alive,
    ...(measured.rttMs !== undefined ? { rttMs: measured.rttMs } : {}),
    ...(measured.durationSec !== undefined ? { durationSec: measured.durationSec } : {}),
    ...(measured.discoveredAudioLangs !== undefined
      ? { discoveredAudioLangs: measured.discoveredAudioLangs }
      : remembered?.discoveredAudioLangs !== undefined
        ? { discoveredAudioLangs: remembered.discoveredAudioLangs }
        : {}),
    ...(measured.manifestKind !== undefined
      ? { manifestKind: measured.manifestKind }
      : remembered?.manifestKind !== undefined
        ? { manifestKind: remembered.manifestKind }
        : {}),
    ...(measured.manifestAudioRenditions !== undefined
      ? { manifestAudioRenditions: measured.manifestAudioRenditions }
      : remembered?.manifestAudioRenditions !== undefined
        ? { manifestAudioRenditions: remembered.manifestAudioRenditions }
        : {}),
    ...(measured.manifestVideoVariants !== undefined
      ? { manifestVideoVariants: measured.manifestVideoVariants }
      : remembered?.manifestVideoVariants !== undefined
        ? { manifestVideoVariants: remembered.manifestVideoVariants }
        : {}),
    ...(measured.qualityLadder !== undefined
      ? { qualityLadder: measured.qualityLadder }
      : !hasCurrentQualityEvidence && remembered?.qualityLadder !== undefined
        ? { qualityLadder: remembered.qualityLadder }
        : {}),
    ...(measured.qualityOptions !== undefined
      ? { qualityOptions: measured.qualityOptions }
      : !hasCurrentQualityEvidence && remembered?.qualityOptions !== undefined
        ? { qualityOptions: remembered.qualityOptions }
        : {}),
    ...(measured.maxBitrate !== undefined
      ? { maxBitrate: measured.maxBitrate }
      : remembered?.maxBitrate !== undefined
        ? { maxBitrate: remembered.maxBitrate }
        : {}),
  };
}

export function cachedCandidateEvidence(candidate: RawStreamCandidate): LivenessProbeOutcome | null {
  return getCachedLiveness(cacheKeyFor(candidate.url, candidate.headers, candidate.restrictedOrigin, candidate.fallbackReferer));
}

/** Persist a definitive browser-container rejection observed by the relay. */
export function rememberUnsupportedMediaContainer(
  url: string,
  headers?: Record<string, string>,
  restrictedOrigin?: string,
  fallbackReferer?: string,
): void {
  const safeFallback = safeCandidateFallbackReferer(fallbackReferer) ?? undefined;
  setCachedLiveness(
    cacheKeyFor(url, headers, restrictedOrigin, safeFallback),
    { alive: false, confirmedDead: true },
  );
}

function setCachedLiveness(key: string, outcome: LivenessProbeOutcome): void {
  if (!outcome.alive && !outcome.confirmedDead) return;
  livenessRamCache.set(key, {
    ...outcome,
    observedAt: Date.now(),
    expiresAt: Date.now() + (outcome.alive ? ALIVE_TTL_MS : DEAD_TTL_MS),
  });
}

/**
 * Is this HTTP status a temporary refusal rather than a verdict?
 *
 * Providers behind Cloudflare and similar answer 403 when a client asks too
 * often, 429 when it asks too fast, and 5xx when their own origin is busy. None
 * of those say anything about whether the stream exists. 404 and 410 do, and a
 * 451 is a legal block that will not lift on retry.
 */
function isTransientHttpStatus(status: number): boolean {
  return status === 403 || status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Wait before re-asking a provider that just refused. Short: this is a blip check, not a backoff. */
const PROBE_RETRY_DELAY_MS = 250;

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = []; let total = 0;
  try {
    while (total < maxBytes) {
      const {done, value} = await reader.read(); if (done) break;
      const part = value.subarray(0, maxBytes - total);
      chunks.push(part); total += part.length;
      if (part.length < value.length) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}

async function readBoundedManifest(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface DashAudioEvidence {
  /** Audio AdaptationSets found in the MPD, independent of whether they are named. */
  renditionCount: number;
  /** Distinct languages identified from audio AdaptationSet/Representation metadata. */
  languages: string[];
}

function dashAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const match of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? '');
  }
  return attrs;
}

/** Read real audio groups from DASH without trusting a source-catalog language claim. */
export function extractDashAudioEvidence(mpdText: string): DashAudioEvidence {
  const languages = new Set<string>();
  let renditionCount = 0;
  const labelText = (body: string): string[] =>
    [...body.matchAll(/<(?:[\w.-]+:)?Label\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?Label\s*>/gi)]
      .map(label => label[1].replace(/<[^>]+>/g, '').replace(/&amp;/gi, '&').trim())
      .filter(Boolean);
  const languageFor = (attrs: Map<string, string>, labels: string[]): string | null => {
    const declared = [attrs.get('lang'), attrs.get('xml:lang')]
      .filter((value): value is string => !!value)
      .flatMap(value => extractLanguageCodes(value));
    const declaredUnique = [...new Set(declared)];
    if (declaredUnique.length === 1) return declaredUnique[0];
    if (declaredUnique.length > 1) return null;
    const labelled = [attrs.get('label'), ...labels]
      .filter((value): value is string => !!value)
      .flatMap(value => extractLanguageCodes(value));
    const labelledUnique = [...new Set(labelled)];
    return labelledUnique.length === 1 ? labelledUnique[0] : null;
  };

  const openingTags = /<(?:[\w.-]+:)?AdaptationSet\b[^>]*>/gi;
  for (const match of mpdText.matchAll(openingTags)) {
    const tag = match[0];
    const start = (match.index ?? 0) + tag.length;
    const attrs = dashAttributes(tag);
    const selfClosing = /\/\s*>$/.test(tag);
    let body = '';
    if (!selfClosing) {
      const closeRe = /<\/(?:[\w.-]+:)?AdaptationSet\s*>/ig;
      closeRe.lastIndex = start;
      const close = closeRe.exec(mpdText);
      if (close) body = mpdText.slice(start, close.index);
    }
    const setType = attrs.get('contenttype') ?? attrs.get('mimetype') ?? '';
    const representations = [...body.matchAll(/<(?:[\w.-]+:)?Representation\b[^>]*>/gi)];
    const representationAudio = representations.some(rep => {
      const repAttrs = dashAttributes(rep[0]);
      return /audio/i.test(repAttrs.get('contenttype') ?? repAttrs.get('mimetype') ?? '');
    });
    if (!/audio/i.test(setType) && !representationAudio) continue;

    renditionCount++;
    const setLanguage = languageFor(attrs, labelText(body));
    if (representations.length) {
      for (const representation of representations) {
        const repAttrs = dashAttributes(representation[0]);
        const repLanguage = languageFor(repAttrs, []);
        const language = repLanguage ?? setLanguage;
        if (language) languages.add(language);
      }
    }
    else if (setLanguage) languages.add(setLanguage);
  }
  return { renditionCount, languages: [...languages] };
}
export function extractDashAudioLangs(mpdText: string): string[] {
  return extractDashAudioEvidence(mpdText).languages;
}

/**
 * Child playlists worth checking for an HLS master: the first video variant
 * plus the default (or first) audio rendition. Each target carries its kind so
 * a dead audio rendition can be told apart from a dead video variant — only
 * the latter proves the lane itself is gone.
 */
function pickHlsChildCheckTargets(masterText: string, baseUrl: string): { kind: 'video' | 'audio'; url: string }[] {
  const lines = masterText.split(/\r?\n/);
  let variantUri = '';
  const audioRenditions = extractManifestAudioRenditions(masterText);
  const firstAudioUri = audioRenditions.find(track => track.uri)?.uri ?? '';
  const defaultAudioUri = audioRenditions.find(track => track.default && track.uri)?.uri ?? '';

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (!variantUri && /^#EXT-X-STREAM-INF\b/i.test(t)) {
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j].trim();
        if (!nextLine) continue;
        if (!nextLine.startsWith('#')) variantUri = nextLine;
        break;
      }
    }
  }

  const targets: { kind: 'video' | 'audio'; url: string }[] = [];
  for (const [raw, kind] of [[variantUri, 'video'], [defaultAudioUri || firstAudioUri, 'audio']] as const) {
    if (!raw) continue;
    try {
      const abs = resolveHlsChildUrl(raw, baseUrl);
      if (isSafeUpstreamUrl(abs) && !targets.some((entry) => entry.url === abs)) {
        targets.push({ kind, url: abs });
      }
    } catch {
      /* ignore malformed child ref */
    }
  }
  return targets;
}

async function verifyChildHlsPlaylist(
  childUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  restrictedOrigin?: string,
): Promise<{ state: 'alive' | 'dead' | 'unknown'; bodyText?: string }> {
  if (restrictedOrigin && !matchesRestrictedOrigin(childUrl, restrictedOrigin)) return { state: 'dead' };
  const init: RequestInit = { method: 'GET', headers, redirect: restrictedOrigin ? 'manual' : 'follow', signal: AbortSignal.any([signal, AbortSignal.timeout(2400)]) };
  const res = restrictedOrigin ? await restrictedFetchWithRedirects(childUrl, init, restrictedOrigin) : await fetch(childUrl, safeProbeInit(init));
  const finalUrl = res.url || childUrl;
  if (!isSafeUpstreamUrl(finalUrl) || (restrictedOrigin && !matchesRestrictedOrigin(finalUrl, restrictedOrigin))) return { state: 'dead' };
  if (!res.ok) return { state: isTransientHttpStatus(res.status) ? 'unknown' : 'dead' };

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml')) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { state: 'dead' };
  }

  const text = await readBoundedManifest(res, MAX_PROBE_MANIFEST_BYTES);
  const lead = text.trimStart();
  if (!lead.startsWith('#EXTM3U')) return { state: 'dead' };
  if (!/#EXTINF\b|#EXT-X-STREAM-INF\b|#EXT-X-MAP\b/i.test(text)) return { state: 'dead' };

  if (/#EXT-X-ENDLIST\b/i.test(text)) {
    seedManifestRamCache(childUrl, headers, {
      finalUrl,
      kind: 'hls',
      bodyText: text,
    });
  }
  return { state: 'alive', bodyText: text };
}

// A caller with a shorter deadline must not wait for an existing shared
// in-flight probe whose own network timeout is longer.
function awaitProbe(task: Promise<LivenessProbeOutcome>, signal?: AbortSignal): Promise<LivenessProbeOutcome> {
  if (!signal) return task;
  if (signal.aborted) return Promise.resolve({ alive: false, confirmedDead: false });
  return new Promise((resolve) => {
    const aborted = () => finish({ alive: false, confirmedDead: false });
    const finish = (value: LivenessProbeOutcome) => {
      signal.removeEventListener('abort', aborted);
      resolve(value);
    };
    signal.addEventListener('abort', aborted, { once: true });
    void task.then(finish, () => finish({ alive: false, confirmedDead: false }));
  });
}

async function runSingleProbe(
  cand: Pick<RawStreamCandidate, 'url' | 'type' | 'headers' | 'probeMp4Audio' | 'restrictedOrigin' | 'fallbackReferer'>,
  outerSignal: AbortSignal | undefined,
  batchId: symbol,
): Promise<LivenessProbeOutcome> {
  if (!isSafeUpstreamUrl(cand.url) || (cand.restrictedOrigin && (!matchesRestrictedOrigin(cand.url, cand.restrictedOrigin) || cand.type !== 'hls'))) {
    return { alive: false, confirmedDead: true };
  }

  const key = cacheKeyFor(cand.url, cand.headers, cand.restrictedOrigin, cand.fallbackReferer);
  const cached = getCachedLiveness(key);
  if (cached) return cached;

  const inflight = livenessInFlight.get(key);
  if (inflight) return awaitProbe(inflight, outerSignal);

  let admittedAt: number | null = null;
  let armExecutionDeadline: () => void = () => {};
  const task = (async (): Promise<LivenessProbeOutcome> => {
    // A caller can stop waiting at its startup deadline without cancelling the
    // shared probe. Queue admission and upstream I/O get separate bounded windows:
    // waiting behind other titles must not consume this candidate's network time.
    const queueSignal = AbortSignal.timeout(PROBE_QUEUE_TIMEOUT_MS);
    const release = await probeGate.acquire(queueSignal, batchId);
    // A saturated queue or expired admission window is uncertain, never proof of death.
    if (!release) return { alive: false, confirmedDead: false };
    admittedAt = performance.now();
    armExecutionDeadline();

    const t0 = performance.now();
    const elapsed = () => Math.max(1, Math.round(performance.now() - t0));
    const sig = AbortSignal.timeout(PROBE_NETWORK_TIMEOUT_MS);
    try {
      if (cand.type === 'mp4') {
        let mp4Headers: Record<string, string> = {
          'User-Agent': DEFAULT_PROBE_UA,
          Accept: '*/*',
          Range: cand.probeMp4Audio ? 'bytes=0-65535' : 'bytes=0-1023',
          ...(cand.headers ?? {}),
        };
        const fallbackReferer = cand.restrictedOrigin ? null : safeCandidateFallbackReferer(cand.fallbackReferer);
        let res = await fetch(cand.url, safeProbeInit({
          method: 'GET',
          headers: mp4Headers,
          redirect: 'follow',
          signal: sig,
        }));
        if (res.status === 403 && fallbackReferer && refererHeader(mp4Headers) !== fallbackReferer) {
          await res.body?.cancel().catch(() => {});
          mp4Headers = headersWithReferer(mp4Headers, fallbackReferer);
          res = await fetch(cand.url, safeProbeInit({
            method: 'GET',
            headers: mp4Headers,
            redirect: 'follow',
            signal: sig,
          }));
        }
        const finalUrl = res.url || cand.url;
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        let audioEvidence = { trackCount: 0, languages: [] as string[] };
        let mp4Sample: Buffer = Buffer.alloc(0);
        if (res.ok && isSafeUpstreamUrl(finalUrl) && !ct.includes('text/html') && !ct.includes('application/json')) {
          // A status-200 response that ignores Range still begins at byte zero;
          // sample a strict bounded prefix so mislabeled containers cannot be
          // called live merely because their CDN answered the request.
          mp4Sample = await readBoundedBytes(res, 64 * 1024);
          const mediaKind = sniffMediaBytes(mp4Sample);
          const declaredMatroska = /^(?:video\/mkv|video\/x-matroska|application\/x-matroska|application\/matroska)$/i
            .test(ct.split(';', 1)[0].trim());
          // A Matroska file advertised as MP4 is not a Chromium-native direct
          // source. Keep a mislabeled response only if its bytes prove that it
          // is actually ISO-BMFF or browser-supported WebM.
          if (mediaKind === 'matroska' ||
              (declaredMatroska && mediaKind !== 'mp4' && mediaKind !== 'webm')) {
            const dead = { alive: false, confirmedDead: true };
            setCachedLiveness(key, dead);
            return dead;
          }
          if (cand.probeMp4Audio && res.status === 206 && /^bytes 0-/i.test(res.headers.get('content-range') ?? '')) {
            audioEvidence = extractMp4AudioEvidence(mp4Sample);
            const total = Number(res.headers.get('content-range')?.match(/\/(\d+)$/)?.[1] ?? 0);
            if (audioEvidence.trackCount === 0 && total >= mp4Sample.length && Number.isSafeInteger(total)) {
              try {
                audioEvidence = await extractMp4AudioEvidenceByRanges(mp4Sample, total, async (offset, length) => {
                  const part = await fetch(cand.url, safeProbeInit({method:'GET', headers:{...mp4Headers, Range:`bytes=${offset}-${offset + length - 1}`}, redirect:'follow', signal:sig}));
                  const expected = `bytes ${offset}-${offset + length - 1}/${total}`;
                  if (part.status !== 206 || !isSafeUpstreamUrl(part.url || cand.url) || part.headers.get('content-range') !== expected) {
                    await part.body?.cancel().catch(() => {}); return null;
                  }
                  return readBoundedBytes(part, length);
                });
              } catch { /* liveness remains valid when metadata is unavailable */ }
            }
          }
        } else {
          try { await res.body?.cancel(); } catch { /* ignore */ }
        }
        if (!isSafeUpstreamUrl(finalUrl)) {
          const dead = { alive: false, confirmedDead: true };
          setCachedLiveness(key, dead);
          return dead;
        }
        // MP4 needs the same uncertainty policy as HLS/DASH. A temporary
        // refusal or a rejected range is not evidence that the video is gone;
        // do not cache it as dead or hide it from the player's fallback list.
        // In particular, a CDN may reject our metadata range while accepting
        // the browser's own request. Only a successful probe is verified alive.
        if (isTransientHttpStatus(res.status) || res.status === 416) {
          return { alive: false, confirmedDead: false };
        }
        if (
          (!res.ok && res.status !== 206) ||
          ct.includes('text/html') ||
          ct.includes('application/json')
        ) {
          const dead = { alive: false, confirmedDead: true };
          setCachedLiveness(key, dead);
          return dead;
        }
        const ok: LivenessProbeOutcome = {
          alive: true,
          confirmedDead: false,
          rttMs: elapsed(),
          qualityOptions: 1,
          ...(audioEvidence.trackCount ? { manifestAudioRenditions: audioEvidence.trackCount, discoveredAudioLangs: audioEvidence.languages } : {}),
        };
        setCachedLiveness(key, ok);
        return ok;
      }

      let manifestHeaders: Record<string, string> = {
        'User-Agent': DEFAULT_PROBE_UA,
        Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, application/dash+xml, */*;q=0.8',
        ...(cand.headers ?? {}),
      };
      const fallbackReferer = cand.restrictedOrigin ? null : safeCandidateFallbackReferer(cand.fallbackReferer);
      const probe = (requestHeaders: Record<string, string> = manifestHeaders) => {
        const init: RequestInit = {
          method: 'GET',
          headers: requestHeaders,
          redirect: cand.restrictedOrigin ? 'manual' : 'follow',
          signal: sig,
        };
        return cand.restrictedOrigin
          ? restrictedFetchWithRedirects(cand.url, init, cand.restrictedOrigin)
          : fetch(cand.url, safeProbeInit(init));
      };
      let res = await probe();
      let fallbackAttempted = false;
      if (res.status === 403 && fallbackReferer && refererHeader(manifestHeaders) !== fallbackReferer) {
        fallbackAttempted = true;
        await res.body?.cancel().catch(() => {});
        const retryHeaders = headersWithReferer(manifestHeaders, fallbackReferer);
        res = await probe(retryHeaders);
        if (res.ok) manifestHeaders = retryHeaders;
      }
      // A bare request still gets the ordinary transient retry. Once the
      // provider-site Referer fallback was tried, do not issue a third request
      // with the original header set; that would not match playback and can
      // mistake a header-policy refusal for a dead stream.
      if (!fallbackAttempted && isTransientHttpStatus(res.status)) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
        res = await probe();
      }
      const finalUrl = res.url || cand.url;
      if (!isSafeUpstreamUrl(finalUrl) || (cand.restrictedOrigin && !matchesRestrictedOrigin(finalUrl, cand.restrictedOrigin)) || !res.ok) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        // Not every HTTP error means the stream is gone. A provider refusing
        // with 403/429/5xx is usually throttling this server for asking too
        // fast, and every real provider does that intermittently — treating it
        // as proof of death is what made the same title resolve one moment and
        // come back empty the next. Only a definitive answer removes a lane.
        if (isSafeUpstreamUrl(finalUrl) && isTransientHttpStatus(res.status)) {
          return { alive: false, confirmedDead: false };
        }
        const dead = { alive: false, confirmedDead: true };
        setCachedLiveness(key, dead);
        return dead;
      }

      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') || ct.includes('application/xhtml')) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        const dead = { alive: false, confirmedDead: true };
        setCachedLiveness(key, dead);
        return dead;
      }

      const bodyText = await readBoundedManifest(res, MAX_PROBE_MANIFEST_BYTES);
      const lead = bodyText.trimStart();

      if (cand.type === 'dash' || lead.includes('<MPD')) {
        if (cand.restrictedOrigin || !lead.includes('<MPD')) {
          const dead = { alive: false, confirmedDead: true };
          setCachedLiveness(key, dead);
          return dead;
        }
        if (!/\btype\s*=\s*["']dynamic["']/i.test(bodyText)) {
          seedManifestRamCache(cand.url, manifestHeaders, {
            finalUrl,
            kind: 'dash',
            bodyText,
          });
        }
        const dashAudio = extractDashAudioEvidence(bodyText);
        const dashLadder = extractQualityLadder(bodyText, true);
        const ok: LivenessProbeOutcome = {
          alive: true,
          confirmedDead: false,
          rttMs: elapsed(),
          manifestKind: 'dash',
          manifestAudioRenditions: dashAudio.renditionCount,
          qualityOptions: dashLadder.options,
          ...(dashLadder.ladder.length ? { qualityLadder: dashLadder.ladder } : {}),
          ...(dashLadder.maxBitrate !== undefined ? { maxBitrate: dashLadder.maxBitrate } : {}),
          discoveredAudioLangs: dashAudio.languages,
        };
        setCachedLiveness(key, ok);
        return ok;
      }

      if (!lead.startsWith('#EXTM3U')) {
        const dead = { alive: false, confirmedDead: true };
        setCachedLiveness(key, dead);
        return dead;
      }

      // If this is a media playlist directly (not a master playlist), ensure it actually lists segments.
      // A master manifest itself is authoritative for rendition heights even if
      // a child check times out; preserve that measured ladder on the unverified
      // fallback rather than hiding the viewer's quality choices.
      const isMaster = /#EXT-X-STREAM-INF\b/i.test(bodyText);
      const hlsLadder: { ladder: number[]; options: number; maxBitrate?: number } = isMaster
        ? extractQualityLadder(bodyText, false)
        : { ladder: [], options: 1 };
      const hlsLangs = extractManifestAudioLangs(bodyText);
      const manifestAudioRenditions = extractManifestAudioRenditions(bodyText).length;
      const manifestVideoVariants = (bodyText.match(/^#EXT-X-STREAM-INF\b/gim) ?? []).length;
      if (!isMaster && !/#EXTINF\b|#EXT-X-MAP\b/i.test(bodyText)) {
        const dead = { alive: false, confirmedDead: true };
        setCachedLiveness(key, dead);
        return dead;
      }

      // Verify child variant & default audio playlists so master-alive / child-dead streams
      // (e.g. `cdn.mhbdtv.top` redirecting `audio0.m3u8` to an HTML page) are caught immediately.
      let masterDurationSec: number | undefined;
      if (isMaster) {
        const childTargets = pickHlsChildCheckTargets(bodyText, finalUrl);
        if (cand.restrictedOrigin && childTargets.length === 0) {
          const dead = { alive: false, confirmedDead: true };
          setCachedLiveness(key, dead);
          return dead;
        }
        if (childTargets.length > 0) {
          const childChecks = await Promise.all(
            childTargets.map((target) =>
              verifyChildHlsPlaylist(target.url, manifestHeaders, sig, cand.restrictedOrigin).catch(
                () => ({ state: 'unknown' as const, bodyText: undefined }),
              ),
            ),
          );
          const childStates = childChecks.map((check) => check.state);
          const videoDead = childTargets.some((target, index) => target.kind === 'video' && childStates[index] === 'dead');
          const audioDead = childTargets.some((target, index) => target.kind === 'audio' && childStates[index] === 'dead');
          // The first target is the video variant: its segment list is the
          // stream's real runtime when the playlist is closed.
          const variantBody = childChecks.find((check) => check.state === 'alive' && check.bodyText)?.bodyText;
          if (variantBody) {
            const measured = sumHlsDurationSec(variantBody);
            if (measured) masterDurationSec = measured;
          }
          if (childStates.includes('dead')) {
            // Only a dead video variant proves the lane is gone. A dead audio
            // rendition does not: the lane can still play, the browser can
            // fall back to another track, and one bad rendition was making
            // the source's only Multi-Audio lane disappear from the picker
            // entirely. Keep it, ranked as unverified.
            if (videoDead || !audioDead) {
              const dead = { alive: false, confirmedDead: true };
              setCachedLiveness(key, dead);
              return dead;
            }
            return {
              alive: false,
              confirmedDead: false,
              rttMs: elapsed(),
              manifestKind: 'hls-master',
              manifestAudioRenditions,
              manifestVideoVariants,
              qualityOptions: hlsLadder.options,
              ...(hlsLadder.ladder.length ? { qualityLadder: hlsLadder.ladder } : {}),
              ...(hlsLadder.maxBitrate !== undefined ? { maxBitrate: hlsLadder.maxBitrate } : {}),
              discoveredAudioLangs: hlsLangs,
              ...(masterDurationSec !== undefined ? { durationSec: masterDurationSec } : {}),
            };
          }
          if (childStates.includes('unknown')) {
            // A slow child is not a dead child; do not poison the cache. Keep
            // independently parsed master-manifest audio metadata on the
            // unverified candidate: the child probe decides playability, not
            // whether LANGUAGE/NAME was present in the master we just read.
            return {
              alive: false,
              confirmedDead: false,
              rttMs: elapsed(),
              manifestKind: 'hls-master',
              manifestAudioRenditions,
              manifestVideoVariants,
              qualityOptions: hlsLadder.options,
              ...(hlsLadder.ladder.length ? { qualityLadder: hlsLadder.ladder } : {}),
              ...(hlsLadder.maxBitrate !== undefined ? { maxBitrate: hlsLadder.maxBitrate } : {}),
              discoveredAudioLangs: hlsLangs,
            };
          }
        }
      }

      if (isMaster || /#EXT-X-ENDLIST\b/i.test(bodyText)) {
        seedManifestRamCache(cand.url, manifestHeaders, {
          finalUrl,
          kind: 'hls',
          bodyText,
        });
      }

      const ok: LivenessProbeOutcome = {
        alive: true,
        confirmedDead: false,
        rttMs: elapsed(),
        manifestKind: isMaster ? 'hls-master' : 'hls-media',
        manifestAudioRenditions,
        manifestVideoVariants,
        qualityOptions: hlsLadder.options,
        ...(hlsLadder.ladder.length ? { qualityLadder: hlsLadder.ladder } : {}),
        ...(hlsLadder.maxBitrate !== undefined ? { maxBitrate: hlsLadder.maxBitrate } : {}),
        discoveredAudioLangs: hlsLangs,
        ...(() => {
          const measured = isMaster ? masterDurationSec : sumHlsDurationSec(bodyText) ?? undefined;
          return measured ? { durationSec: measured } : {};
        })(),
      };
      setCachedLiveness(key, ok);
      return ok;
    } catch {
      // Timeout or transient abort is not proof of death; keep it unverified.
      return { alive: false, confirmedDead: false };
    } finally {
      release();
    }
  })();

  livenessInFlight.set(key, task);
  void task.finally(() => {
    if (livenessInFlight.get(key) === task) livenessInFlight.delete(key);
  });
  // Phase-aware caller wait: the outer window is the queue-admission deadline,
  // while a probe that holds a slot keeps PROBE_EXEC_PATIENCE_MS measured from
  // its admission. Without the split, either a synchronized viewer burst cancels
  // queued first-wave measurements (responses ship with no quality ladder or
  // audio languages) or a hung probe holds the response past the startup budget.
  if (outerSignal?.aborted) return { alive: false, confirmedDead: false };
  return await new Promise<LivenessProbeOutcome>((resolve) => {
    let settled = false;
    let execTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: LivenessProbeOutcome) => {
      if (settled) return;
      settled = true;
      outerSignal?.removeEventListener('abort', onOuterAbort);
      if (execTimer !== undefined) clearTimeout(execTimer);
      resolve(value);
    };
    const onOuterAbort = () => {
      // Pre-admission the outer window is the queue deadline. Post-admission
      // the execution deadline below governs: queueing consumed the window,
      // and the probe already holds its slot.
      if (admittedAt === null) finish({ alive: false, confirmedDead: false });
    };
    const arm = () => {
      if (settled || admittedAt === null) return;
      if (execTimer !== undefined) clearTimeout(execTimer);
      const already = performance.now() - admittedAt;
      execTimer = setTimeout(() => finish({ alive: false, confirmedDead: false }), Math.max(0, PROBE_EXEC_PATIENCE_MS - already));
    };
    armExecutionDeadline = arm;
    if (admittedAt !== null) arm();
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
    void task.then((value) => finish(value), () => finish({ alive: false, confirmedDead: false }));
  });
}

/**
 * Concurrently verifies liveness across unique upstream URLs in `candidates`,
 * promotes healthy `standbyUrl` backups when primaries are dead, enriches
 * `availableAudioLangs` / `multiAudio` with tracks discovered directly from
 * live HLS/DASH manifests, and strips confirmed-dead streams.
 */
export async function verifyAndFilterCandidates(
  candidates: RawStreamCandidate[],
  signal?: AbortSignal,
): Promise<RawStreamCandidate[]> {
  const detailed = await verifyAndFilterCandidatesDetailed(candidates, signal);
  return detailed.candidates;
}

export async function verifyAndFilterCandidatesDetailed(
  candidates: RawStreamCandidate[],
  signal?: AbortSignal,
  priorityUrls?: ReadonlySet<string>,
): Promise<{
  candidates: RawStreamCandidate[];
  verifiedAliveCount: number;
  /** Lanes this probe confirmed dead (URL -> true). */
  probedDead: Set<string>;
  /** Lanes this probe confirmed working, including ones filtered out of the list. */
  probedAlive: Set<string>;
}> {
  if (!candidates.length) {
    return { candidates: [], verifiedAliveCount: 0, probedDead: new Set(), probedAlive: new Set() };
  }

  // Expand standby backups into explicit probe targets so we can promote them cleanly if primary is dead.
  // Track priority so Multi-Audio streams and lowest-latency primaries ALWAYS probe in Wave 0!
  const uniqueTargets = new Map<
    string,
    { url: string; type: 'hls' | 'dash' | 'mp4'; headers?: Record<string, string>; probeMp4Audio?: boolean; restrictedOrigin?: string; fallbackReferer?: string; priority: number }
  >();
  for (const c of candidates) {
    const pKey = cacheKeyFor(c.url, c.headers, c.restrictedOrigin, c.fallbackReferer);
    // Catalog metadata is only an inspection-order hint. Manifest/media evidence
    // alone determines the languages and multi-audio state sent to the player.
    const multiLayoutHint = c.audioLayoutHint === 'multi' || c.multiAudio === true ||
      c.audioLabel === 'Multi-Audio' || (c.claimedAudioLangs?.length ?? 0) > 1 ||
      (c.reportedAudioLangs?.length ?? 0) > 1 || (c.availableAudioLangs?.length ?? 0) > 1;
    const candPrio = (priorityUrls?.has(c.url) ? -2000 : 0) + (multiLayoutHint ? 0 : 1000) + Math.min(c.latencyMs ?? 500, 900);
    const prev = uniqueTargets.get(pKey);
    if (!prev || candPrio < prev.priority) {
      uniqueTargets.set(pKey, { url: c.url, type: c.type, headers: c.headers, probeMp4Audio: c.type === 'mp4' || c.probeMp4Audio, restrictedOrigin: c.restrictedOrigin, fallbackReferer: c.fallbackReferer, priority: candPrio });
    }
    if (c.standbyUrl && c.standbyUrl !== c.url) {
      const sHeaders = c.standbyHeaders ?? c.headers;
      const sKey = cacheKeyFor(c.standbyUrl, sHeaders, c.restrictedOrigin, c.fallbackReferer);
      const standbyPrio = candPrio + 1500;
      const prevS = uniqueTargets.get(sKey);
      if (!prevS || standbyPrio < prevS.priority) {
        uniqueTargets.set(sKey, { url: c.standbyUrl, type: c.type, headers: sHeaders, probeMp4Audio: c.type === 'mp4' || c.probeMp4Audio, restrictedOrigin: c.restrictedOrigin, fallbackReferer: c.fallbackReferer, priority: standbyPrio });
      }
    }
  }

  const budgetSig = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(3500)])
    : AbortSignal.timeout(3500);

  const outcomes = new Map<string, LivenessProbeOutcome>();
  const entries = [...uniqueTargets.entries()].sort((a, b) => a[1].priority - b[1].priority);
  const batchId = Symbol('liveness-probe-batch');
  const concurrency = Math.min(MAX_PROBES_PER_BATCH, entries.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < entries.length && !budgetSig.aborted) {
        const idx = cursor++;
        const [k, target] = entries[idx];
        const res = await runSingleProbe(target, budgetSig, batchId);
        outcomes.set(k, res);
        if (!res.alive && !res.confirmedDead && !res.manifestKind) {
          // Uncertain = the caller deadline expired or gate admission lapsed.
          // The lane keeps its place (never proof of death), but the response
          // loses this measurement — surface it so load regressions are visible.
          console.warn(`[elfura-probe] uncertain outcome for ${target.url} (caller deadline or gate admission); measurement skipped`);
        } else if (!res.alive && res.manifestKind) {
          console.warn(`[elfura-probe] master read but lane not alive for ${target.url} kind=${res.manifestKind} langs=${JSON.stringify(res.discoveredAudioLangs ?? null)} ladder=${JSON.stringify(res.qualityLadder ?? null)}`);
        }
      }
    }),
  );

  for (const [k, target] of entries) {
    if (!outcomes.has(k)) {
      console.warn(`[elfura-probe] entry never ran: ${target.url} (budget aborted before dispatch; cursor=${cursor}/${entries.length})`);
    }
  }

  const applyOutcomeToCandidate = (
    base: RawStreamCandidate,
    outcome: LivenessProbeOutcome | undefined,
  ): RawStreamCandidate => {
    if (!outcome) return base;
    if (!outcome.alive) {
      // A readable master can prove its audio layout even when a child request
      // timed out. Preserve that measurement without promoting the stream to
      // alive; playback and source ranking still treat it as an unverified lane.
      if (outcome.confirmedDead || !outcome.manifestKind) return base;
      return {
        ...base,
        measuredThisRequest: {
          alive: false,
          confirmedDead: false,
          ...(outcome.rttMs !== undefined ? { rttMs: outcome.rttMs } : {}),
          ...(outcome.discoveredAudioLangs !== undefined ? { discoveredAudioLangs: outcome.discoveredAudioLangs } : {}),
          ...(outcome.manifestKind !== undefined ? { manifestKind: outcome.manifestKind } : {}),
          ...(outcome.manifestAudioRenditions !== undefined ? { manifestAudioRenditions: outcome.manifestAudioRenditions } : {}),
          ...(outcome.manifestVideoVariants !== undefined ? { manifestVideoVariants: outcome.manifestVideoVariants } : {}),
          ...(outcome.durationSec !== undefined ? { durationSec: outcome.durationSec } : {}),
          ...(outcome.qualityLadder !== undefined ? { qualityLadder: outcome.qualityLadder } : {}),
          ...(outcome.qualityOptions !== undefined ? { qualityOptions: outcome.qualityOptions } : {}),
          ...(outcome.maxBitrate !== undefined ? { maxBitrate: outcome.maxBitrate } : {}),
        },
      };
    }
    let updated: RawStreamCandidate = { ...base };

    if (outcome.discoveredAudioLangs !== undefined || outcome.manifestAudioRenditions !== undefined) {
      const langs = [...new Set((outcome.discoveredAudioLangs ?? [])
        .map(language => normalizeLang(language).code)
        .filter(language => language !== 'und'))];
      // Track counts alone cannot identify a multilingual stream. A second
      // untagged or duplicate-language track is not evidence of another language.
      const multiAudio = langs.length > 1;
      const single = !multiAudio && langs.length === 1 ? normalizeLang(langs[0]) : null;
      updated = {
        ...updated,
        // A measured manifest always replaces catalog audio claims, including
        // explicit negative evidence from a single-language/untagged manifest.
        multiAudio,
        availableAudioLangs: langs.length ? langs : undefined,
        audioLang: single?.code ?? 'und',
        audioLabel: single?.label,
      };
    }

    if (outcome.rttMs !== undefined && updated.latencyMs === undefined) {
      updated = {
        ...updated,
        latencyMs: outcome.rttMs,
      };
    }

    if (outcome.qualityOptions !== undefined) {
      // The measured manifest is the ONLY ladder authority. Provider/API
      // metadata (e.g. an `availableQualities` family list) must never
      // promote a single-rendition leaf playlist into a fake multi-quality
      // stream — that is how "4 QUALITIES" badges ended up on streams whose
      // player quality menu contains a single 0-height level.
      updated = {
        ...updated,
        qualityOptions: updated.qualityLabelsUnreliable ? 0 : outcome.qualityOptions,
        qualityLadder: !updated.qualityLabelsUnreliable && outcome.qualityLadder?.length ? outcome.qualityLadder : undefined,
        // Keep a source's fixed-quality descriptor (e.g. 720p) visible in the
        // stream picker even when an HLS leaf/height-less master has no ladder.
        // Only this measured ladder controls selectable quality variants; the
        // fixed label never fabricates additional quality choices.
      };
    }

    if (outcome.maxBitrate !== undefined && outcome.maxBitrate > 0) {
      updated = { ...updated, maxBitrate: Math.max(updated.maxBitrate ?? 0, outcome.maxBitrate) };
    }
    const hasQualityMeasurement = outcome.qualityOptions !== undefined || outcome.qualityLadder !== undefined;
    // Carry what was just measured with the candidate so ranking works with no
    // cache at all (see RawStreamCandidate.measuredThisRequest).
    return {
      ...updated,
      measuredThisRequest: {
        alive: true,
        confirmedDead: false,
        ...(outcome.rttMs !== undefined ? { rttMs: outcome.rttMs } : {}),
        ...(outcome.discoveredAudioLangs !== undefined ? { discoveredAudioLangs: outcome.discoveredAudioLangs } : {}),
        ...(outcome.manifestKind !== undefined ? { manifestKind: outcome.manifestKind } : {}),
        ...(outcome.manifestAudioRenditions !== undefined ? { manifestAudioRenditions: outcome.manifestAudioRenditions } : {}),
        ...(outcome.manifestVideoVariants !== undefined ? { manifestVideoVariants: outcome.manifestVideoVariants } : {}),
        ...(outcome.durationSec !== undefined ? { durationSec: outcome.durationSec } : {}),
        ...(hasQualityMeasurement && updated.qualityLadder?.length ? { qualityLadder: updated.qualityLadder } : {}),
        ...(hasQualityMeasurement && updated.qualityOptions !== undefined ? { qualityOptions: updated.qualityOptions } : {}),
        ...(outcome.maxBitrate !== undefined && outcome.maxBitrate > 0 ? { maxBitrate: outcome.maxBitrate } : {}),
      },
    };
  };

  const outcomeFor = (cand: RawStreamCandidate) => ({
    primary: outcomes.get(cacheKeyFor(cand.url, cand.headers, cand.restrictedOrigin, cand.fallbackReferer)),
    standby: cand.standbyUrl && cand.standbyUrl !== cand.url
      ? outcomes.get(cacheKeyFor(cand.standbyUrl, cand.standbyHeaders ?? cand.headers, cand.restrictedOrigin, cand.fallbackReferer))
      : undefined,
  });
  const kept: RawStreamCandidate[] = [];
  let verifiedAliveCount = 0;
  // Lanes this probe confirmed dead. Callers need this without a cache to know
  // not to re-list them in the coverage pass.
  const probedDead = new Set<string>();
  const probedAlive = new Set<string>();

  // Two rails, both kept. Verified lanes are ranked first so the player opens on
  // something known to work; everything that was merely not verified in time
  // follows rather than being deleted.
  //
  // The previous rule dropped every unverified lane as soon as one lane verified
  // alive. That reads as "only show streams we proved", but in practice a probe
  // has ~3 s, provider manifests routinely take longer, and a slow-but-working
  // CDN is exactly what a viewer wants as a fallback. The goal is the largest
  // set of playable sources, not the strictest set — a lane that turns out to be
  // dead costs one failed attempt in the player, while a lane deleted here costs
  // a source the viewer never even sees.
  const verified: RawStreamCandidate[] = [];
  const unverified: RawStreamCandidate[] = [];

  for (const cand of candidates) {
    const { primary: primaryOutcome, standby: standbyOutcome } = outcomeFor(cand);
    if (cand.url.includes('/adaptive.m3u8')) {
      console.warn(`[elfura-probe] disposition ${cand.url}: ${primaryOutcome
        ? `alive=${primaryOutcome.alive} dead=${primaryOutcome.confirmedDead} kind=${primaryOutcome.manifestKind ?? 'none'} dur=${primaryOutcome.durationSec ?? 'n'} langs=${JSON.stringify(primaryOutcome.discoveredAudioLangs ?? null)} ladder=${JSON.stringify(primaryOutcome.qualityLadder ?? null)}`
        : 'MISSING outcome'}`);
    }
    const standbyHeaders = cand.standbyHeaders ?? cand.headers;
    const hasStandby = !!(cand.standbyUrl && cand.standbyUrl !== cand.url);
    const promoteStandby = (): RawStreamCandidate => ({
      ...cand,
      url: cand.standbyUrl!,
      headers: standbyHeaders,
      standbyUrl: undefined,
      standbyHeaders: undefined,
    });

    // A healthy standby replaces a primary that did not answer.
    if (standbyOutcome?.alive && !primaryOutcome?.alive && hasStandby) {
      verifiedAliveCount++;
      probedAlive.add(cand.standbyUrl ?? cand.url);
      verified.push(applyOutcomeToCandidate(promoteStandby(), standbyOutcome));
      continue;
    }

    if (primaryOutcome?.alive) {
      verifiedAliveCount++;
      probedAlive.add(cand.url);
      const cleanedStandby = standbyOutcome?.confirmedDead
        ? { ...cand, standbyUrl: undefined, standbyHeaders: undefined }
        : cand;
      verified.push(applyOutcomeToCandidate(cleanedStandby, primaryOutcome));
      continue;
    }

    // Definitive "this stream is gone": 404/410/451, an HTML error page where a
    // playlist should be, or an unparseable manifest. Only these are removed.
    if (primaryOutcome?.confirmedDead) {
      probedDead.add(cand.url);
      if (hasStandby && !standbyOutcome?.confirmedDead && !standbyOutcome?.alive) {
        // Its backup was never disproven, so keep the backup rather than a URL
        // that just answered 404.
        unverified.push(applyOutcomeToCandidate(promoteStandby(), standbyOutcome));
      }
      continue;
    }

    // Nothing conclusive: slow, timed out, throttled, or never probed because the
    // batch filled up. Keep it, ranked behind the verified lanes.
    const cleanedStandby = standbyOutcome?.confirmedDead
      ? { ...cand, standbyUrl: undefined, standbyHeaders: undefined }
      : cand;
    unverified.push(applyOutcomeToCandidate(cleanedStandby, primaryOutcome));
  }

  kept.push(...verified, ...unverified);

  return { candidates: kept, verifiedAliveCount, probedDead, probedAlive };
}

/**
 * On-demand, server-side playback-path check. It probes the actual stream
 * manifest, its selected media playlists, and a tiny byte-range from one video
 * plus up to two audio segments. URLs and response bodies never leave the
 * server. This still cannot prove that a viewer's browser can play the stream.
 */
function safeCandidateFallbackReferer(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\r\n]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}/`;
  } catch {
    return null;
  }
}

function refererHeader(headers?: Record<string, string>): string | undefined {
  const entry = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'referer');
  return entry?.[1];
}

function headersWithReferer(headers: Record<string, string>, referer: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'referer') result[name] = value;
  }
  result.Referer = referer;
  return result;
}

export async function diagnoseCandidatePlayback(candidate: RawStreamCandidate, relayMode: 'hybrid' | 'full' = 'hybrid') {
  type Check = { stage: string; status: string; ms: number; httpStatus?: number; contentType?: string; bytes?: number; error?: string; mediaEncoding?: string };
  const started = Date.now();
  const checks: Check[] = [];
  const languages = new Set<string>();
  let headers: Record<string, string> = { 'User-Agent': DEFAULT_PROBE_UA, Accept: '*/*', ...(candidate.headers ?? {}) };
  // Treat every source-supplied header as potentially credential-bearing; do
  // not forward it across an origin-changing redirect.
  const hasSensitiveHeader = Object.keys(candidate.headers ?? {}).length > 0;
  // Mirror the relay's Source 3 behavior: HLS/DASH manifests and direct MP4
  // assets that return 403 may retry with the provider's own site Referer. When
  // it succeeds, later child/segment checks reuse that header. Restricted-origin
  // probes intentionally never use this fallback.
  const fallbackReferer = candidate.restrictedOrigin ? null : safeCandidateFallbackReferer(candidate.fallbackReferer);
  let refererFallbackUsed = false;
  const wholeRequest = AbortSignal.timeout(9000);

  const fetchTextResponse = async (
    stage: string,
    startUrl: string,
    requestHeaders: Record<string, string>,
  ): Promise<{ response: Response; url: string } | null> => {
    const requestStarted = Date.now();
    let url = startUrl;
    for (let redirect = 0; redirect <= 3; redirect++) {
      if ((!isSafeUpstreamUrl(url) || (candidate.restrictedOrigin && !matchesRestrictedOrigin(url, candidate.restrictedOrigin)))) {
        checks.push({ stage, status: 'blocked-unsafe-url', ms: Date.now() - requestStarted });
        return null;
      }
      const init: RequestInit = { headers: requestHeaders, redirect: 'manual', signal: wholeRequest };
      const protectRedirectHeaders = hasSensitiveHeader ||
        (!!fallbackReferer && refererHeader(requestHeaders) === fallbackReferer);
      const response = candidate.restrictedOrigin
        ? await restrictedFetchWithRedirects(url, init, candidate.restrictedOrigin)
        : await fetch(url, safeProbeInit(init));
      if (response.status < 300 || response.status >= 400) return { response, url };
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || redirect === 3) {
        checks.push({ stage, status: 'redirect-error', httpStatus: response.status, ms: Date.now() - requestStarted });
        return null;
      }
      const nextUrl = new URL(location, url).href;
      if (protectRedirectHeaders && new URL(nextUrl).origin !== new URL(url).origin) {
        checks.push({ stage, status: 'blocked-auth-redirect', httpStatus: response.status, ms: Date.now() - requestStarted });
        return null;
      }
      url = nextUrl;
    }
    return null;
  };

  const readText = async (stage: string, startUrl: string): Promise<{ text: string; url: string } | null> => {
    const t0 = Date.now();
    let checkStage = stage;
    try {
      let fetched = await fetchTextResponse(stage, startUrl, headers);
      if (!fetched) return null;
      if (stage === 'manifest' && fetched.response.status === 403 && fallbackReferer &&
          refererHeader(headers) !== fallbackReferer) {
        await fetched.response.body?.cancel().catch(() => {});
        const retryHeaders = headersWithReferer(headers, fallbackReferer);
        checkStage = 'manifest-fallback';
        fetched = await fetchTextResponse(checkStage, startUrl, retryHeaders);
        if (!fetched) return null;
        if (fetched.response.ok) {
          headers = retryHeaders;
          refererFallbackUsed = true;
        }
      }

      const { response: res, url } = fetched;
      const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!res.ok || contentType.includes('text/html') || contentType.includes('application/json')) {
        await res.body?.cancel().catch(() => {});
        checks.push({ stage: checkStage, status: 'http-error', httpStatus: res.status, ms: Date.now() - t0,
          ...(contentType ? { contentType: contentType.slice(0, 80) } : {}) });
        return null;
      }
      const text = await readBoundedManifest(res, MAX_PROBE_MANIFEST_BYTES);
      const lead = text.trimStart();
      const isDashManifest = stage === 'manifest' && /<MPD\b/i.test(lead);
      const isManifest = isDashManifest || (lead.startsWith('#EXTM3U') &&
        (stage === 'manifest' || /#EXTINF\b|#EXT-X-STREAM-INF\b|#EXT-X-MAP\b/i.test(text)));
      if (!isManifest) {
        checks.push({ stage: checkStage, status: 'invalid-manifest', httpStatus: res.status, ms: Date.now() - t0 });
        return null;
      }
      checks.push({ stage: checkStage, status: 'ok', httpStatus: res.status, ms: Date.now() - t0 });
      const finalUrl = res.url || url;
      if ((!isSafeUpstreamUrl(finalUrl) || (candidate.restrictedOrigin && !matchesRestrictedOrigin(finalUrl, candidate.restrictedOrigin)))) return null;
      return { text, url: finalUrl };
    } catch (err) {
      const error = err instanceof Error ? err.name : 'Error';
      const cause = (err as { cause?: { code?: string } })?.cause?.code;
      checks.push({ stage: checkStage, status: error === 'TimeoutError' || error === 'AbortError' ? 'timeout' : 'network-error',
        ms: Date.now() - t0, error: cause && /^[A-Z0-9_]{1,40}$/.test(cause) ? cause : error.replace(/[^a-zA-Z]/g, '').slice(0, 40) });
    }
    return null;
  };

  const rangeProbe = async (
    stage: string,
    url: string,
    redirectDepth = 0,
    requestHeaders: Record<string, string> = headers,
  ): Promise<{ url: string; ok: boolean } | null> => {
    const t0 = Date.now();
    try {
      if ((!isSafeUpstreamUrl(url) || (candidate.restrictedOrigin && !matchesRestrictedOrigin(url, candidate.restrictedOrigin)))) {
        checks.push({ stage, status: 'blocked-unsafe-url', ms: Date.now() - t0 });
        return null;
      }
      let activeHeaders = requestHeaders;
      const init = (rangeHeaders: Record<string, string>): RequestInit => ({
        headers: rangeHeaders,
        redirect: 'manual',
        signal: AbortSignal.any([wholeRequest, AbortSignal.timeout(3000)]),
      });
      let res = candidate.restrictedOrigin
        ? await restrictedFetchWithRedirects(url, init({ ...activeHeaders, Range: 'bytes=0-1023' }), candidate.restrictedOrigin)
        : await fetch(url, safeProbeInit(init({ ...activeHeaders, Range: 'bytes=0-1023' })));
      let fallbackAttempted = false;
      if (res.status === 403 && fallbackReferer && refererHeader(activeHeaders) !== fallbackReferer) {
        fallbackAttempted = true;
        await res.body?.cancel().catch(() => {});
        activeHeaders = headersWithReferer(activeHeaders, fallbackReferer);
        const retryInit = init({ ...activeHeaders, Range: 'bytes=0-1023' });
        res = candidate.restrictedOrigin
          ? await restrictedFetchWithRedirects(url, retryInit, candidate.restrictedOrigin)
          : await fetch(url, safeProbeInit(retryInit));
        if (res.ok) {
          headers = headersWithReferer(headers, fallbackReferer);
          refererFallbackUsed = true;
        }
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) {
          checks.push({ stage, status: 'redirect-error', httpStatus: res.status, ms: Date.now() - t0 });
          return null;
        }
        if (redirectDepth >= 3) {
          checks.push({ stage, status: 'redirect-limit', httpStatus: res.status, ms: Date.now() - t0 });
          return null;
        }
        const target = new URL(location, url).href;
        const protectRedirectHeaders = hasSensitiveHeader ||
          (!!fallbackReferer && refererHeader(activeHeaders) === fallbackReferer);
        if (protectRedirectHeaders && new URL(target).origin !== new URL(url).origin) {
          checks.push({ stage, status: 'blocked-auth-redirect', httpStatus: res.status, ms: Date.now() - t0 });
          return null;
        }
        if ((!isSafeUpstreamUrl(target) || (candidate.restrictedOrigin && !matchesRestrictedOrigin(target, candidate.restrictedOrigin)))) {
          checks.push({ stage, status: 'blocked-unsafe-redirect', httpStatus: res.status, ms: Date.now() - t0 });
          return null;
        }
        const redirected = await rangeProbe(stage, target, redirectDepth + 1, activeHeaders);
        if (fallbackAttempted && redirected?.ok && fallbackReferer) {
          headers = headersWithReferer(headers, fallbackReferer);
          refererFallbackUsed = true;
        }
        return redirected;
      }
      const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const clearlyNotMedia = contentType.startsWith('image/') || contentType.startsWith('text/') ||
        contentType.startsWith('font/') || /(?:html|json|xml)/i.test(contentType);
      if (!(res.status === 200 || res.status === 206)) {
        await res.body?.cancel().catch(() => {});
        checks.push({ stage, status: 'media-http-error',
          httpStatus: res.status, ms: Date.now() - t0,
          ...(contentType ? { contentType: contentType.slice(0, 80) } : {}) });
        return null;
      }
      // Content-Type alone cannot condemn a segment: some CDNs wrap the
      // transport stream in a PNG container (image/png with a private `tsDa`
      // chunk), and others mislabel TS as image/jpeg. Sniff the leading bytes
      // so a playable stream is never reported dead because of a header.
      let head = new Uint8Array(0);
      let bytes = 0;
      if (res.body) {
        const reader = res.body.getReader();
        try {
          const { value } = await reader.read();
          if (value) { head = value; bytes = Math.min(value.byteLength, 1024); }
        } finally { await reader.cancel().catch(() => {}); }
      }
      const sniff = bytes > 0 ? sniffMediaBytes(head) : 'unknown';
      const wrappedTransport = sniff === 'png-wrapped-ts';
      const sniffedMedia = sniff === 'mpeg-ts' || sniff === 'mp4' || wrappedTransport;
      const lookalikeImage = isImageContentType(contentType) && !sniffedMedia;
      if (clearlyNotMedia && !sniffedMedia) {
        checks.push({ stage, status: 'unexpected-content-type',
          httpStatus: res.status, ms: Date.now() - t0,
          ...(contentType ? { contentType: contentType.slice(0, 80) } : {}),
          ...(lookalikeImage ? { mediaEncoding: 'image-error-page' } : {}) });
        return null;
      }
      const ok = bytes > 0;
      checks.push({ stage, status: ok ? 'ok' : 'empty-media-response', httpStatus: res.status,
        ms: Date.now() - t0, bytes,
        ...(contentType ? { contentType: contentType.slice(0, 80) } : {}),
        ...(wrappedTransport ? { mediaEncoding: 'png-wrapped-ts' } : {}) });
      return { url, ok };
    } catch (err) {
      const error = err instanceof Error ? err.name : 'Error';
      const cause = (err as { cause?: { code?: string } })?.cause?.code;
      checks.push({ stage, status: error === 'TimeoutError' || error === 'AbortError' ? 'timeout' : 'network-error',
        ms: Date.now() - t0, error: cause && /^[A-Z0-9_]{1,40}$/.test(cause) ? cause : error.replace(/[^a-zA-Z]/g, '').slice(0, 40) });
      return null;
    }
  };

  const firstNonComment = (text: string, base: string): string | undefined => {
    const raw = text.split(/\r?\n/).map(x => x.trim()).find(x => x && !x.startsWith('#'));
    if (!raw) return;
    try { const resolved = resolveHlsChildUrl(raw, base); return isSafeUpstreamUrl(resolved) ? resolved : undefined; }
    catch { return; }
  };

  let result: { format: string; manifestStatus: string; manifestKind?: string; segmentStatus: string; mediaSegmentChecks: number };
  const mediaSegments: { stage: string; url: string }[] = [];
  if (candidate.type === 'mp4') {
    mediaSegments.push({ stage: 'media-segment', url: candidate.url });
    const sample = await rangeProbe('media-segment', candidate.url);
    result = { format: 'mp4', manifestStatus: 'not-applicable', segmentStatus: sample?.ok ? 'ok' : (checks.at(-1)?.status ?? 'unknown'), mediaSegmentChecks: sample ? 1 : 0 };
  } else if (candidate.type === 'hls') {
    const manifest = await readText('manifest', candidate.url);
    if (!manifest) {
      result = { format: 'hls', manifestStatus: checks.at(-1)?.status ?? 'unknown', segmentStatus: 'not-reached', mediaSegmentChecks: 0 };
    } else {
      const isMaster = /#EXT-X-STREAM-INF\b/i.test(manifest.text);
      const kind = isMaster ? 'hls-master' : 'hls-media';
      for (const lang of extractManifestAudioLangs(manifest.text)) languages.add(lang);
      const childTargets: { stage: string; url: string }[] = [];
      if (isMaster) {
        const lines = manifest.text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (/^#EXT-X-STREAM-INF\b/i.test(lines[i].trim())) {
            const uri = lines.slice(i + 1).map(x => x.trim()).find(x => x && !x.startsWith('#'));
            if (uri) {
              try { childTargets.push({ stage: 'video-playlist', url: resolveHlsChildUrl(uri, manifest.url) }); } catch { /* report below */ }
              break;
            }
          }
        }
        const audioRows = lines.filter(x => /^#EXT-X-MEDIA:/i.test(x.trim()) && /TYPE=AUDIO\b/i.test(x));
        const defaultAudio = audioRows.find(x => /DEFAULT=YES\b/i.test(x));
        const audioToCheck = [...new Set([defaultAudio, ...audioRows].filter((x): x is string => !!x))].slice(0, 2);
        for (let index = 0; index < audioToCheck.length; index++) {
          const uri = audioToCheck[index].match(/\bURI="([^"]+)"/i)?.[1];
          if (uri) { try { childTargets.push({ stage: 'audio-playlist', url: resolveHlsChildUrl(uri, manifest.url) }); } catch { /* report below */ } }
        }
      } else {
        const seg = firstNonComment(manifest.text, manifest.url);
        if (seg) mediaSegments.push({ stage: 'media-segment', url: seg });
      }
      const playlistResults = await Promise.all(childTargets.slice(0, 3).map(async child => {
        const fetched = await readText(child.stage, child.url);
        if (!fetched) return;
        const nested = /#EXT-X-STREAM-INF\b/i.test(fetched.text);
        const segment = firstNonComment(fetched.text, fetched.url);
        if (segment && !nested) mediaSegments.push({ stage: child.stage.startsWith('audio-playlist') ? 'audio-segment' : 'video-segment', url: segment });
      }));
      void playlistResults;
      const uniqueSegments = mediaSegments.filter((x, i, a) => a.findIndex(y => y.url === x.url) === i).slice(0, 3);
      const probes = await Promise.all(uniqueSegments.map(async item => {
        const probed = await rangeProbe(item.stage, item.url);
        return { item, probed };
      }));
      const segmentResults = probes.map(x => x.probed?.ok ?? false);
      const segStatus = uniqueSegments.length === 0 ? (isMaster && childTargets.length === 0 ? 'muxed-no-segment-url' : 'segment-not-found')
        : segmentResults.every(Boolean) ? 'ok' : 'failed';
      result = { format: 'hls', manifestStatus: 'ok', manifestKind: kind, segmentStatus: segStatus, mediaSegmentChecks: uniqueSegments.length };
    }
  } else {
    // Probe explicit DASH SegmentURL/Initialization entries. Dynamic
    // SegmentTemplate expressions need player state/representation selection,
    // so report those as unprobed rather than claiming success.
    const manifest = await readText('manifest', candidate.url);
    let segmentStatus = 'not-probed-dash-template';
    let mediaSegmentChecks = 0;
    if (manifest) {
      const baseRef = manifest.text.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i)?.[1]?.trim();
      const segmentRef = manifest.text.match(/<SegmentURL[^>]*\bmedia=["']([^"']+)["']/i)?.[1]
        ?? manifest.text.match(/<Initialization[^>]*\bsourceURL=["']([^"']+)["']/i)?.[1]
        ?? manifest.text.match(/<Initialization[^>]*\bsource=["']([^"']+)["']/i)?.[1];
      if (segmentRef) {
        try {
          const base = baseRef ? new URL(baseRef, manifest.url).href : manifest.url;
          const segmentUrl = new URL(segmentRef, base).href;
          if (isSafeUpstreamUrl(segmentUrl)) {
            mediaSegments.push({ stage: 'media-segment', url: segmentUrl });
            const sample = await rangeProbe('media-segment', segmentUrl);
            mediaSegmentChecks = sample ? 1 : 0;
            segmentStatus = sample?.ok ? 'ok' : (checks.at(-1)?.status ?? 'failed');
          } else segmentStatus = 'blocked-unsafe-url';
        } catch { segmentStatus = 'invalid-segment-url'; }
      } else if (!/SegmentTemplate/i.test(manifest.text)) segmentStatus = 'segment-not-listed';
    }
    result = { format: 'dash', manifestStatus: manifest ? 'ok' : (checks.at(-1)?.status ?? 'unknown'),
      manifestKind: manifest ? 'dash' : undefined, segmentStatus, mediaSegmentChecks };
  }

  const firstSegmentUrl = mediaSegments[0]?.url;
  let delivery: Record<string, unknown> = { mode: 'unknown', segmentRelayChecked: false };
  if (firstSegmentUrl) {
    if (relayMode === 'full' || candidate.restrictedOrigin || refererFallbackUsed) {
      delivery = {
        mode: relayMode === 'full' || candidate.restrictedOrigin ? 'full' : 'hybrid',
        route: 'backend-relay',
        segmentRelayChecked: false,
        ...(refererFallbackUsed ? { reason: 'provider-referer-fallback-keeps-child-requests-relayed' } : {}),
      };
    } else {
      const canDirect = await verifyDirectSegmentOffload(firstSegmentUrl);
      delivery = { mode: 'hybrid', route: canDirect ? 'browser-cdn-offload' : 'backend-relay',
        corsOffloadPreflight: canDirect ? 'passed' : 'not-passed-or-policy-blocked', segmentRelayChecked: false };
    }
  }
  const manifestLanguages = [...languages];
  const failureStage = checks.find(x => !['ok'].includes(x.status))?.stage ??
    (result.segmentStatus !== 'ok' ? 'media-segment' : null);
  return {
    format: result.format,
    manifest: { status: result.manifestStatus, ...(result.manifestKind ? { kind: result.manifestKind } : {}) },
    media: { status: result.segmentStatus, checks: result.mediaSegmentChecks },
    checks,
    manifestLanguages,
    delivery,
    failureStage,
    refererFallbackUsed,
    elapsedMs: Date.now() - started,
    // Always explicit: this is a server-side origin probe, not playback in a browser.
    browserPlaybackChecked: false,
  };
}
