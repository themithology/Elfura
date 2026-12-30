/**
 * Elfura Backend — Uniform Source Adapter & Response Contracts
 * ============================================================
 * Every upstream source is molded into `RawSourceResult` internally and then
 * sealed into `UniformPlaybackResponse` at the registry boundary.
 *
 * Strict Anonymity Rule (see RULES.md):
 *   - No upstream provider names or raw CDN URLs ever cross into
 *     `UniformPlaybackResponse`.
 */

import type { MediaMetadata } from '../tmdb.js';

/** Operator diagnostics entry collected during a single resolution (never sent to player clients). */
export interface DiagEntry {
  adapter: string;
  /** Internal upstream lane key; the diagnostics endpoint hashes provider keys before returning them. */
  lane: string;
  ok: boolean;
  ms: number;
  detail: string;
  status?: string;
  reason?: string | null;
  advertised?: boolean;
  advertisementIndex?: number;
  advertisedCount?: number;
  distinctLaneCount?: number;
  invalidAdvertisementCount?: number;
  duplicateAdvertisementCount?: number;
  duplicateAdvertisements?: number;
  rawRows?: number;
  candidateCount?: number;
  unlabelledRows?: number;
  multiAudioClaims?: number;
  duplicateRows?: number;
  crossLaneDuplicateRows?: number;
  languages?: string[];
  rejected?: Record<string, number>;
  rejectedRows?: number;
}

export interface SourceQuery {
  type: 'movie' | 'tv';
  tmdbId: string;
  anilistId?: string;
  /** Episode number for the supplied AniList media ID; separate from TMDB season/episode. */
  anilistEpisode?: number;
  /** When present, adapters append lane-level diagnostics for /api/v1/diagnostics. */
  diag?: DiagEntry[];
  /** Warm the adapter cache with lanes that finish after a fast initial result. */
  onLateResult?: (result: RawSourceResult) => void;
  imdbId?: string | null;
  title?: string;
  year?: string;
  releaseDate?: string;
  latestDate?: string;
  originalLanguage?: string;
  season?: number;
  episode?: number;
  preferredLang?: string;
  /** Lazy metadata resolver so adapters never block waiting on TMDB unless needed for fallback. */
  resolveMetaFallback?: () => Promise<{
    title?: string;
    rawTitle?: string;
    originalTitle?: string;
    episodeName?: string;
    genres?: string[];
    year?: string;
    releaseDate?: string;
    latestDate?: string;
    originalLanguage?: string;
    seasons?: Array<{ seasonNumber: number; episodeCount: number; tmdbSeasonId?: number }>;
    imdbId?: string | null;
  }>;
  signal?: AbortSignal;
}

export interface RawTrackRef {
  lang: string;
  label: string;
  url: string;
  format?: 'vtt' | 'srt' | 'ass';
  default?: boolean;
  headers?: Record<string, string>;
}

export interface RawStreamCandidate {
  /** Internal key for deduplication only (never sent to client). */
  key: string;
  /** Internal canonical stream identity (hashed into an opaque digest at the registry boundary). */
  fingerprint?: string;
  /** Internal lane attribution, populated only during operator diagnostics. */
  diagnosticLane?: string;
  /** All provider lanes that advertised this same URL; internal only. */
  diagnosticLanes?: string[];
  /** Upstream-reported or adapter-measured edge latency in milliseconds. */
  latencyMs?: number;
  type: 'hls' | 'dash' | 'mp4';
  url: string;
  headers?: Record<string, string>;
  /** Retry a manifest with this site Referer only after the upstream returns 403. */
  fallbackReferer?: string;
  /** Restrict probe, relay and every HLS child to this exact HTTPS origin. */
  restrictedOrigin?: string;
  quality: string;
  /** Distinct rendition heights (desc) when the stream is a multi-quality ABR ladder. */
  qualityLadder?: number[];
  /** A provider-advertised or measured ladder/quality label includes 2160p/4K. */
  fourKCapable?: boolean;
  /** Measured quality-option count when available; a count alone is not a real ladder. */
  qualityOptions?: number;
  /** Highest variant bandwidth (bits/s) measured from the manifest (HLS BANDWIDTH / DASH Representation@bandwidth). */
  maxBitrate?: number;
  /** Manifest rendition heights are known to be unreliable; keep ABR but hide manual labels. */
  qualityLabelsUnreliable?: boolean;
  /** Primary BCP-47 language measured from this stream's manifest or media tracks. */
  audioLang?: string;
  /** Internal source-catalog language hint used only to diversify manifest probes; never client-facing. */
  claimedAudioLang?: string;
  /** Internal source-catalog language hints used only to diversify manifest probes; never client-facing. */
  claimedAudioLangs?: string[];
  /** Internal layout hint that prioritizes inspection; never proves or labels a multi-audio stream. */
  audioLayoutHint?: 'multi';
  /** Probe bounded MP4 metadata for actual single-track audio language. */
  probeMp4Audio?: boolean;
  /** Provider-declared source mode, not a verified language/manifest track. */
  audioVariant?: 'sub' | 'dub';
  /** Provider-declared subtitle presentation, not independently verified. */
  animeSubtitleMode?: 'hard' | 'soft';
  /** Internal source-catalog label hint; never used as measured language evidence or shown to clients. */
  audioLabel?: string;
  /** Provider-reported language codes; selectable as source-language choices when no measured language is available. */
  reportedAudioLangs?: string[];
  /** BCP-47 language codes measured from this stream's manifest/media tracks only. */
  availableAudioLangs?: string[];
  /** True only when measured manifest/media metadata names multiple distinct languages. */
  multiAudio?: boolean;
  /**
   * Evidence measured during THIS request, carried with the candidate.
   *
   * The liveness cache holds cross-request observations so a title can be
   * ranked without re-probing it every time. With payload caching disabled
   * (small-RAM deployments) that cache is empty, and ranking still has to be
   * driven by the probe that this very request just ran — otherwise verified
   * multi-audio streams lose their promotion and fast lanes lose their
   * measured latency ordering. Carrying it here keeps correctness independent
   * of whether any cache is switched on.
   */
  measuredThisRequest?: {
    alive: boolean;
    /** False distinguishes a transient/partial probe from a definitive dead verdict. */
    confirmedDead?: boolean;
    rttMs?: number;
    discoveredAudioLangs?: string[];
    manifestKind?: 'hls-master' | 'hls-media' | 'dash';
    manifestAudioRenditions?: number;
    manifestVideoVariants?: number;
    durationSec?: number;
    /** Distinct quality heights/option count measured from this manifest. */
    qualityLadder?: number[];
    qualityOptions?: number;
    /** Highest variant bandwidth (bits/s) measured from this manifest. */
    maxBitrate?: number;
  };
  /** Direct non-manifest external audio files (m4a/mp3/aac) for ExternalAudioSync. */
  audioTracks?: RawTrackRef[];
  /** Subtitle files (VTT / SRT / ASS). */
  subtitles?: RawTrackRef[];
  /** Optional backup stream URL for this candidate. */
  standbyUrl?: string;
  standbyHeaders?: Record<string, string>;
  /** Lower rank = higher priority. */
  rank: number;
}

export interface SkipSegments {
  intro?: [number, number];
  outro?: [number, number];
  recap?: [number, number];
}

export interface RawSourceResult {
  candidates: RawStreamCandidate[];
  segments?: SkipSegments;
  metaHint?: {
    title?: string;
    year?: string;
    imdbId?: string | null;
  };
}

export type SourceTrait = 'aggregator' | 'animeEpisode' | 'hardSubtitle' | 'slowManifest' | 'hevcFirst';

export interface SourceAdapter {
  /** Public canonical source id, e.g. 'source-1'. */
  readonly id: string;
  /** Public branded display name, e.g. 'Source 1'. */
  readonly label: string;
  /** Generic lane behavior that the registry/player may optimize. */
  readonly traits?: SourceTrait[];
  /** Longer bounded discovery window for sources that aggregate multiple upstream calls. */
  readonly discoveryTimeoutMs?: number;
  enabled(): boolean;
  resolve(query: SourceQuery): Promise<RawSourceResult>;
  /**
   * Resolve time-range metadata independently from stream racing. This keeps a
   * fast adapter from finalizing playback before another adapter's intro/outro
   * metadata has arrived.
   */
  resolveSegments?(query: SourceQuery): Promise<SkipSegments | undefined>;
}

/* ------------------------------------------------------------------ */
/* Uniform Client-Facing Response (Part 2 -> Part 1)                   */
/* ------------------------------------------------------------------ */

export interface UniformStreamOption {
  /** Unique option id, e.g. 'source-1:1' */
  id: string;
  /** Source adapter id, e.g. 'source-1' */
  sourceId: string;
  /** Clean branded label ONLY, e.g. 'Source 1 · Multi-Audio' or 'Source 1 · Hindi' */
  label: string;
  type: 'hls' | 'dash' | 'mp4';
  /** Uniform relay URL (`/api/v1/stream?t=...`) — never raw upstream URL */
  url: string;
  quality: string;
  /** Distinct rendition heights (desc) for multi-quality ABR streams. */
  qualityLadder?: number[];
  /** The provider or measured evidence advertises a 2160p/4K rendition. */
  fourKCapable?: boolean;
  /** Measured quality-option count when available; a count alone is not a real ladder. */
  qualityOptions?: number;
  /** Highest variant bandwidth measured from the manifest in bits per second; omitted when unknown. */
  maxBitrate?: number;
  qualityLabelsUnreliable?: boolean;
  /** Opaque 12-char HMAC digest identifying shared upstream streams without leaking URLs */
  fingerprint?: string;
  /** Not confirmed reachable by the backend liveness probe; still retained as a fallback. */
  livenessUnverified?: boolean;
  /** True only when measured runtime matches title metadata; false means unmeasured/mismatched fallback. */
  runtimeMatch?: boolean;
  /** Confirmed anime priority lane with reachable manifest; not proof of full playback. */
  animePriority?: boolean;
  /** Anime lane not confirmed reachable by the liveness probe. */
  animeUnverified?: boolean;
  /** Optional edge latency hint in ms for initial candidate ordering */
  latencyHintMs?: number;
  /** Measured language codes from this stream's manifest/media tracks. */
  audioLang?: string;
  /** Provider-reported languages retained separately from measured tracks; the player exposes them as source-level language choices. */
  reportedAudioLangs?: string[];
  /** BCP-47 languages measured from this stream's manifest/media tracks. */
  availableAudioLangs?: string[];
  /** True only when measured manifest/media metadata names multiple distinct languages. */
  multiAudio?: boolean;
  audioTracks: { lang: string; label: string; url: string }[];
  subtitles: { lang: string; label: string; url: string; format?: 'vtt' | 'srt' | 'ass' }[];
}

export interface UniformPlaybackResponse {
  ok: true;
  media: MediaMetadata;
  primary: UniformStreamOption;
  sources: UniformStreamOption[];
  /** Late snapshots include partial updates; clients may avoid per-source rediscovery storms. */
  waveUpdates?: boolean;
  /** Enabled generic source ids for asynchronous recovery, never provider details. */
  sourceGroups?: string[];
  /** Source ids that had not produced anything when this response was sealed. */
  pendingSources?: string[];
  segments?: SkipSegments;
}
