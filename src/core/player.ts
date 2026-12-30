/**
 * Elfura Player — core
 * ====================
 * Orchestration only. No UI, no hardcoded lists, no fixed stream.
 *
 *   engine adapter      hls.js / dash.js / native <video>  (sniffed, overridable)
 *   audio layer         native muxed tracks + external dubs (see core/audio.ts)
 *   subtitle layer      our own renderer, never the engine's (see subs/*)
 *
 * "Dynamic" rules the UI relies on, all of which come from events here:
 *   qualityLevels   -> populated by the manifest, never a fixed list
 *   effectiveHeight -> LEVEL_SWITCHED, so "Auto [240p]" shows the truth
 *   audioTracks / subtitleTracks -> tabs only exist when a stream offers them
 *   capability flags -> PiP / fullscreen buttons only when the browser has them
 */

/**
 * Engine adapters are loaded on demand: an HLS title never pays for dash.js and
 * vice-versa, so the embed's initial parse stays at ~25 KB gzip instead of
 * shipping both engines up front. Type-only imports keep the bundler honest.
 */
import type Hls from 'hls.js';
import type { MediaPlayerClass, MediaInfo } from 'dashjs';
import { dashHevcDefinitelyUnsupported } from './dash-codecs';
import { hlsCodecSetIsHevcOnly, hlsHevcCodecMimeTypes, hlsHevcDefinitelyUnsupported } from './hls-codecs';
import { playbackTimeouts } from './playback-timing';
import { evaluateAvResync, type AvResyncState } from './av-sync';
import { learnSubtitleOffset, recallSubtitleOffset, subSyncKey, type SubSyncStorage } from './sub-sync';

type HlsCtor = typeof Hls;

let hlsCtorPromise: Promise<HlsCtor> | null = null;
function getHls(): Promise<HlsCtor> {
  if (!hlsCtorPromise) hlsCtorPromise = import('hls.js').then((m) => m.default);
  return hlsCtorPromise;
}
let dashFactoryPromise: Promise<typeof import('dashjs').MediaPlayer> | null = null;
function getDash(): Promise<typeof import('dashjs').MediaPlayer> {
  if (!dashFactoryPromise) dashFactoryPromise = import('dashjs').then((m) => m.MediaPlayer);
  return dashFactoryPromise;
}

import {
  buildTrackList,
  canonLang,
  extractHlsAudioRenditions,
  ExternalAudioSync,
  languageLabel,
  loadPreferredAudio,
  matchScore,
  savePreferredAudio,
  trackLanguage,
  type AudioTrack,
} from './audio';
import { EventBus, PostMessageBridge, type CommandName, type EventName } from './events';
import { resolveInput, type ElfuraConfig, type ResolvedInput } from './config';
import { detectFormat, fetchSubtitleText, parseCues, parseTimestamp, type Cue, type CueFormat } from '../subs/parser';
import { AssSubtitleRenderer } from '../subs/ass-renderer';
import { SubtitleRenderer } from '../subs/renderer';
import { DEFAULT_SUB_STYLE, saveStoredStyle, type SubtitleStyle } from '../subs/style';

export interface SubtitleTrack {
  id: string;
  kind: 'native' | 'external';
  lang: string;
  label: string;
  url?: string;
}

interface LoadedSubtitle {
  format: CueFormat;
  cues: Cue[];
  /** Last timed cue end; used to match a subtitle release to the active stream runtime. */
  durationSec: number | null;
  /** Original ASS/SSA script, sent intact to libass rather than flattened to cues. */
  assContent?: string;
}

export interface QualityLevel {
  id: number;
  height: number;
  width: number;
  bitrate: number;
  label: string;
}

export interface SourceOption {
  id: string;
  sourceId: string;
  label: string;
  type: 'hls' | 'dash' | 'mp4';
  url: string;
  quality: string;
  /** Distinct rendition heights (desc) for multi-quality ABR streams. */
  qualityLadder?: number[];
  /** The provider or measured evidence advertises a 2160p/4K rendition. */
  fourKCapable?: boolean;
  /** Measured quality-option count; not enough by itself to establish a real ladder. */
  qualityOptions?: number;
  /** Highest variant bandwidth (bits/s) measured from the manifest (HLS BANDWIDTH / DASH bandwidth / engine levels). */
  maxBitrate?: number;
  qualityLabelsUnreliable?: boolean;
  fingerprint?: string;
  latencyHintMs?: number;
  /** Backend has not confirmed this candidate reachable; it remains a fallback. */
  livenessUnverified?: boolean;
  /** True only for a measured runtime match; false means unmeasured/mismatched fallback. */
  runtimeMatch?: boolean;
  /** Backend-confirmed anime lane, with reachable manifest. */
  animePriority?: boolean;
  /** Anime lane not confirmed reachable by the liveness probe. */
  animeUnverified?: boolean;
  /** Primary language measured from this stream's manifest/media metadata. */
  audioLang?: string;
  /** Provider-reported languages exposed as source-level choices when no measured language is available. */
  reportedAudioLangs?: string[];
  /**
   * Whole-stream size measured by the backend, in bytes. Present when the
   * backend reached a real segment; absent means nobody measured this stream,
   * which is not the same as a small stream.
   */
  measuredBytes?: number;
  /** Languages measured from this stream's manifest/media tracks, not provider reports. */
  availableAudioLangs?: string[];
  /** True only for a manifest/media-measured multi-language stream. */
  multiAudio?: boolean;
  audioTracks: { lang: string; label: string; url: string }[];
  subtitles: { lang: string; label: string; url: string }[];
  /**
   * What the backend says this lane structurally is: `aggregator`,
   * `animeEpisode`, `hardSubtitle`, `slowManifest`, `hevcFirst`. The player
   * reads these instead of comparing `sourceId` against provider names, so a
   * new lane needs no player change at all.
   */
  traits?: string[];
}

/** A source row's measured single language comes only from manifest/media evidence. */
function sourceSingleAudioLang(source: Pick<SourceOption, 'audioLang'>): string {
  const measured = source.audioLang;
  const code = measured ? canonLang(measured) : 'und';
  return code !== 'und' && code !== 'mul' ? measured! : 'und';
}

function sourceHasMeasuredAudioLanguage(source: Pick<SourceOption, 'audioLang' | 'availableAudioLangs'>): boolean {
  return [source.audioLang, ...(source.availableAudioLangs ?? [])]
    .some((lang) => {
      const code = lang ? canonLang(lang) : 'und';
      return code !== 'und' && code !== 'mul';
    });
}

/** Distinct language codes in measured manifest/media evidence; never a provider claim. */
function sourceMeasuredLanguageCodes(source: SourceOption): string[] {
  return [...new Set([source.audioLang, ...(source.availableAudioLangs ?? [])]
    .filter((language): language is string => typeof language === 'string')
    .map(canonLang)
    .filter((lang) => lang !== 'und' && lang !== 'mul'))];
}

/** A provider's quality count is not a ladder; require distinct measured heights. */
function sourceMeasuredQualityHeights(source: SourceOption): number[] {
  if (source.qualityLabelsUnreliable) return [];
  return [...new Set((source.qualityLadder ?? [])
    .filter((height) => Number.isFinite(height) && height > 0))];
}

function sourceHasMeasuredQuality(source: SourceOption): boolean {
  return sourceMeasuredQualityHeights(source).length > 0;
}

/** Any advertised or measured 2160p/4K capability is the absolute last source tier. */
function sourceHas4KCapability(source: SourceOption): boolean {
  return source.fourKCapable === true ||
    (source.qualityLadder ?? []).some(height => Number.isFinite(height) && height >= 2160) ||
    /(?:^|[^a-z0-9])(?:4k|8k|uhd|2160p?|4320p?)(?:$|[^a-z0-9])/i.test(source.quality ?? '');
}

/**
 * Hard, measured playback hierarchy shared with backend/sources/selection.ts.
 * Tier 5 reserves priority for real multi-quality ladders with unknown audio;
 * report-only language labels stay in the single/unknown-quality tier 6.
 */
function sourcePriorityTier(source: SourceOption): number {
  if (sourceHas4KCapability(source)) return 7;

  const qualityCount = sourceMeasuredQualityHeights(source).length;
  const languageCount = sourceMeasuredLanguageCodes(source).length;
  if (qualityCount < 2) return 6;

  if (qualityCount === 2 && languageCount > 1) return 0;
  if (qualityCount === 3 && languageCount > 1) return 1;
  if (languageCount === 1) return 2;
  if (languageCount > 1 && qualityCount === 5) return 4;
  if (languageCount > 1) return 3;
  return 5;
}

/** A real adaptive ladder requires distinct measured heights, not provider counts. */
function sourceHasRealQualityLadder(source: SourceOption): boolean {
  return sourceMeasuredQualityHeights(source).length > 1;
}

/**
 * Title-duration gate — twin of backend/src/sources/duration.ts.
 * The backend excludes streams whose measured length disagrees with the title;
 * this same rule runs again in the player against the element's real duration,
 * so an unmeasured wrong-content lane (random movie behind the right id) is
 * rejected the moment metadata arrives — before any of it is watched.
 */
const DURATION_TOLERANCE_SEC: Record<'movie' | 'tv', number> = { movie: 20 * 60, tv: 5 * 60 };
function playbackDurationToleranceSec(type: 'movie' | 'tv', expectedSec: number): number {
  const base = DURATION_TOLERANCE_SEC[type] ?? DURATION_TOLERANCE_SEC.movie;
  // Short content is judged on its own scale (a4-minute short is not a
  // "movie that failed ±20 min"), mirroring the backend rule exactly.
  if (expectedSec < 600) return Math.max(60, Math.round(expectedSec / 2));
  return base;
}

/** Provider claims stay distinct from measured tracks, but may be source choices when no measured language exists. */
function reportedSourceLanguages(source: Pick<SourceOption, 'audioLang' | 'availableAudioLangs' | 'reportedAudioLangs'>): string[] {
  if (sourceHasMeasuredAudioLanguage(source)) return [];
  return [...new Set((source.reportedAudioLangs ?? []).map(canonLang)
    .filter((lang) => lang !== 'und' && lang !== 'mul'))];
}

function sourceHasMeasuredLanguageMatch(source: SourceOption, wanted: string): boolean {
  return matchScore(wanted, sourceSingleAudioLang(source)) >= 0 ||
    (source.availableAudioLangs ?? []).some((lang) => matchScore(wanted, lang) >= 0);
}

function sourceHasReportedLanguageMatch(source: SourceOption, wanted: string): boolean {
  return reportedSourceLanguages(source).some((lang) => matchScore(wanted, lang) >= 0);
}

function sourceOptionMatchesLanguage(source: SourceOption, wanted: string): boolean {
  return sourceHasMeasuredLanguageMatch(source, wanted) ||
    (source.audioTracks ?? []).some((track) => matchScore(wanted, track.lang) >= 0) ||
    sourceHasReportedLanguageMatch(source, wanted);
}

interface SourceManifestMetadata {
  audioLangs?: string[];
  qualityLadder?: number[];
  qualityOptions?: number;
  maxBitrate?: number;
}

interface SourceBufferingStat {
  stallCount: number;
  totalStallMs: number;
  updatedAt: number;
}

interface SourceBufferingObservation {
  sourceId: string;
  optionId: string;
  loadSeq: number;
  startedAt: number;
}

interface SourceBufferingCleanSession {
  sourceId: string;
  optionId: string;
  loadSeq: number;
  lastProgressAt: number;
  lastMediaTime: number;
  cleanMs: number;
}

const SOURCE_BUFFERING_HISTORY_KEY = 'elfura:source-buffering:v1';
const SOURCE_BUFFERING_HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SOURCE_BUFFERING_HISTORY_MAX_SOURCES = 32;
// Count sub-second recovery waits too; repeated waits can add up to a real
// viewing interruption even when one individual `waiting` event is brief.
const SOURCE_BUFFERING_MIN_STALL_MS = 500;
const SOURCE_BUFFERING_MAX_STALL_MS = 120_000;
const SOURCE_BUFFERING_CLEAN_DECAY_MS = 5 * 60 * 1_000;
const SOURCE_BUFFERING_MAX_PROGRESS_GAP_MS = 5_000;

function isSourceBufferingProne(stat?: SourceBufferingStat, now = Date.now()): boolean {
  if (!stat || now - stat.updatedAt > SOURCE_BUFFERING_HISTORY_TTL_MS || stat.updatedAt > now + 60_000) {
    return false;
  }
  // Require repeated real stalls or one severe stall so a brief network blip
  // does not permanently demote a source on this browser.
  return (stat.stallCount >= 2 && stat.totalStallMs >= 8_000) || stat.totalStallMs >= 18_000;
}

function loadSourceBufferingHistory(): Map<string, SourceBufferingStat> {
  const history = new Map<string, SourceBufferingStat>();
  try {
    const raw = window.localStorage.getItem(SOURCE_BUFFERING_HISTORY_KEY);
    if (!raw || raw.length > 8_192) return history;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return history;
    const now = Date.now();
    const entries = Object.entries(parsed as Record<string, unknown>)
      .filter(([sourceId, value]) => {
        if (!sourceId || sourceId.length > 80 || !value || typeof value !== 'object') return false;
        const stat = value as Partial<SourceBufferingStat>;
        return Number.isFinite(stat.stallCount) && Number.isFinite(stat.totalStallMs) &&
          Number.isFinite(stat.updatedAt) && (stat.updatedAt ?? 0) <= now + 60_000 &&
          now - (stat.updatedAt ?? 0) <= SOURCE_BUFFERING_HISTORY_TTL_MS;
      })
      .sort((a, b) => Number((b[1] as SourceBufferingStat).updatedAt) - Number((a[1] as SourceBufferingStat).updatedAt))
      .slice(0, SOURCE_BUFFERING_HISTORY_MAX_SOURCES);
    for (const [sourceId, value] of entries) {
      const stat = value as SourceBufferingStat;
      history.set(sourceId, {
        stallCount: Math.max(0, Math.min(100, Math.floor(stat.stallCount))),
        totalStallMs: Math.max(0, Math.min(600_000, Math.round(stat.totalStallMs))),
        updatedAt: Math.max(0, Math.round(stat.updatedAt)),
      });
    }
  } catch {
    /* storage can be disabled or unavailable in embedded/private contexts */
  }
  return history;
}

function persistSourceBufferingHistory(history: Map<string, SourceBufferingStat>): void {
  try {
    const recent = [...history.entries()]
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, SOURCE_BUFFERING_HISTORY_MAX_SOURCES);
    window.localStorage.setItem(SOURCE_BUFFERING_HISTORY_KEY, JSON.stringify(Object.fromEntries(recent)));
  } catch {
    /* storage failure must not interfere with playback */
  }
}

/** Extract distinct measured HLS rendition heights and peak variant bandwidth; provider labels are not evidence. */
function extractHlsQualityEvidence(
  manifest: string,
): Pick<SourceManifestMetadata, 'qualityLadder' | 'qualityOptions' | 'maxBitrate'> {
  const heights = new Set<number>();
  let variants = 0;
  let maxBitrate = 0;
  for (const line of manifest.split(/\r?\n/)) {
    if (!/^#EXT-X-STREAM-INF\b/i.test(line.trim())) continue;
    variants++;
    const match = line.match(/\bRESOLUTION\s*=\s*\d+\s*x\s*(\d+)/i);
    const height = Number(match?.[1]);
    if (Number.isFinite(height) && height > 0) heights.add(height);
    const bw = Number(line.match(/\bBANDWIDTH\s*=\s*(\d+)/i)?.[1]);
    if (Number.isFinite(bw) && bw > maxBitrate) maxBitrate = bw;
  }
  const qualityLadder = [...heights].sort((a, b) => b - a);
  return {
    qualityOptions: variants ? qualityLadder.length : 1,
    qualityLadder,
    ...(maxBitrate > 0 ? { maxBitrate } : {}),
  };
}

/** Extract DASH video heights and audio languages from the already fetched MPD. */
function extractDashManifestMetadata(mpd: string): SourceManifestMetadata {
  const heights = new Set<number>();
  for (const match of mpd.matchAll(/<(?:[\w.-]+:)?Representation\b[^>]*\bheight\s*=\s*["'](\d+)["'][^>]*>/gi)) {
    const height = Number(match[1]);
    if (Number.isFinite(height) && height > 0) heights.add(height);
  }
  let maxBitrate = 0;
  for (const match of mpd.matchAll(/<(?:[\w.-]+:)?Representation\b[^>]*\bbandwidth\s*=\s*["'](\d+)["'][^>]*>/gi)) {
    const bps = Number(match[1]);
    if (Number.isFinite(bps) && bps > maxBitrate) maxBitrate = bps;
  }

  const attribute = (tag: string, name: string): string => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return tag.match(new RegExp(`\\b${escaped}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1] ?? '';
  };
  const audioLangs = new Set<string>();
  for (const match of mpd.matchAll(/<(?:[\w.-]+:)?AdaptationSet\b[^>]*>/gi)) {
    const openTag = match[0];
    const start = (match.index ?? 0) + openTag.length;
    if (/\/\s*>$/.test(openTag)) continue;
    const close = /<\/(?:[\w.-]+:)?AdaptationSet\s*>/ig;
    close.lastIndex = start;
    const end = close.exec(mpd);
    if (!end) continue;
    const body = mpd.slice(start, end.index);
    const representations = [...body.matchAll(/<(?:[\w.-]+:)?Representation\b[^>]*>/gi)];
    const setType = attribute(openTag, 'contentType') || attribute(openTag, 'mimeType');
    const hasAudioRepresentation = representations.some(rep =>
      /audio/i.test(attribute(rep[0], 'contentType') || attribute(rep[0], 'mimeType')));
    if (!/audio/i.test(setType) && !hasAudioRepresentation) continue;
    const label = body.match(/<(?:[\w.-]+:)?Label\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?Label\s*>/i)?.[1]
      ?.replace(/<[^>]+>/g, '').replace(/&amp;/gi, '&').trim();
    const setLanguage = trackLanguage(attribute(openTag, 'lang') || attribute(openTag, 'xml:lang'), label);
    if (!representations.length && setLanguage !== 'und') audioLangs.add(setLanguage);
    for (const rep of representations) {
      const repLanguage = trackLanguage(attribute(rep[0], 'lang') || attribute(rep[0], 'xml:lang'), attribute(rep[0], 'label'));
      const lang = repLanguage !== 'und' ? repLanguage : setLanguage;
      if (lang !== 'und') audioLangs.add(lang);
    }
  }

  const qualityLadder = [...heights].sort((a, b) => b - a);
  return {
    audioLangs: [...audioLangs],
    qualityLadder,
    qualityOptions: qualityLadder.length,
    ...(maxBitrate > 0 ? { maxBitrate } : {}),
  };
}

/**
 * Defend the player boundary as well as the backend boundary. Raw catalogue
 * fields are stripped; normalized provider reports remain separate from
 * measured metadata and become source-level choices, never fabricated native tracks.
 */
function stripCatalogAudioHints(option: SourceOption): SourceOption {
  const clean = { ...option } as SourceOption & Record<string, unknown>;
  for (const field of [
    'claimedAudioLang',
    'claimedAudioLangs',
    'audioLabel',
    'audioLayoutHint',
    'audioVariant',
    'animeSubtitleMode',
  ]) delete clean[field];
  const reported = [...new Set((Array.isArray(clean.reportedAudioLangs)
    ? clean.reportedAudioLangs.filter((lang): lang is string => typeof lang === 'string')
    : []).map(canonLang).filter((lang) => lang !== 'und' && lang !== 'mul'))];
  if (sourceHasMeasuredAudioLanguage(clean)) delete clean.reportedAudioLangs;
  else if (reported.length) clean.reportedAudioLangs = reported;
  else delete clean.reportedAudioLangs;
  if (Array.isArray(clean.traits)) {
    clean.traits = clean.traits.filter((trait): trait is string => trait !== 'hardSubtitle');
  }
  if (Array.isArray(clean.audioTracks)) {
    clean.audioTracks = clean.audioTracks.map((track) => {
      const safeTrack = { ...track } as Record<string, unknown>;
      delete safeTrack.providerHint;
      return safeTrack as SourceOption['audioTracks'][number];
    });
  }
  return clean;
}

export interface SeasonSummaryInfo {
  seasonNumber: number;
  name: string;
  episodeCount: number;
}

export interface EpisodeItemInfo {
  episodeNumber: number;
  seasonNumber: number;
  name: string;
  overview: string;
  runtime: number | null;
  rating: number | null;
  airDate: string;
  still: string | null;
}

export interface SeasonCatalogInfo {
  tmdbId: string;
  season: number;
  seasons: SeasonSummaryInfo[];
  episodes: EpisodeItemInfo[];
}

export interface NextEpisodeTarget {
  season: number;
  episode: number;
  name?: string;
}

export interface TitleMediaInfo {
  type?: 'movie' | 'tv';
  tmdbId?: string;
  season?: number;
  episode?: number;
  episodeName?: string;
  seasons?: SeasonSummaryInfo[];
  title?: string;
  rawTitle?: string;
  year?: string;
  tagline?: string;
  /** TMDB community vote average; this is not an age/content classification. */
  rating?: number | null;
  /** Real content certification from the metadata source, kept separate from rating. */
  certification?: string;
  runtime?: number | null;
  genres?: string[];
  overview?: string;
  poster?: string | null;
  backdrop?: string | null;
  logo?: string | null;
}

export interface PlayerState {
  playing: boolean;
  time: number;
  duration: number;
  buffered: number;
  volume: number;
  muted: boolean;
  speed: number;
  /** What the user asked for: 'auto' or a height. */
  qualityMode: string;
  /** What the ABR actually picked right now (0 until known). */
  effectiveHeight: number;
  /** Engine-confirmed active audio track, never inferred from a language preference. */
  audioId: string | null;
  audioLang: string | null;
  /** Requested language preference, which may differ while a switch is pending or unavailable. */
  preferredAudioLang: string | null;
  subtitleId: string | null;
  subtitleLang: string | null;
  subtitlesOn: boolean;
  server: string | null;
  source: string | null;
  fullscreen: boolean;
  zoomMode: 'fit' | 'cover' | 'stretch';
  audioBoostPct: number;
  subtitleOffsetSec: number;
  canPip: boolean;
  canFullscreen: boolean;
}

export interface ElfuraPlayerOptions extends ElfuraConfig {
  root?: HTMLElement;
}

type EngineKind = 'hls' | 'dash' | 'native';

/** iOS Safari exposes native video fullscreen even when shell fullscreen is absent. */
interface WebKitVideoFullscreen {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
}

/** Methods dash.js ships but its .d.ts omits. Kept tiny and cast once. */
interface DashExtras {
  updateSettings?(settings: Record<string, unknown>): void;
  extend?(name: string, factory: () => unknown, override?: boolean): void;
}

interface HlsAudioTrackLike {
  id?: number;
  lang?: string;
  name?: string;
  default?: boolean;
}

/** Safari's native HLS path exposes audio renditions through AudioTrackList. */
interface NativeAudioTrackLike {
  language?: string;
  label?: string;
  enabled?: boolean;
}

interface NativeAudioTrackListLike {
  length: number;
  [index: number]: NativeAudioTrackLike;
  addEventListener?(type: string, listener: EventListener): void;
  removeEventListener?(type: string, listener: EventListener): void;
}

/**
 * Static HLS engine config. `startHintSec` resumes at the saved position so a
 * source/language re-attach buffers around the playhead instead of second 0;
 * -1 keeps hls.js's default (live edge / playlist start for VOD).
 */
/**
 * Fragment load budget for one lane. Fragment SIZE scales with the lane's
 * measured peak bitrate (a2160p chunk is10-30 MB; a480p chunk is ~1 MB), so a
 * flat budget silently executed every high-bitrate lane: hls.js migrated the
 * legacy `fragLoadingTimeOut` key into `fragLoadPolicy.default.maxLoadTimeMs`,
 * the first4K fragment blew past it, `fragLoadTimeOut` fired twice during
 * startup, and our fatal tripwire declared the source dead at 00:00 — the
 * "tap the4K source → source failed" bug. Measured peak bitrate scales the
 * budget in4 Mbps tiers (the authentic signal, never an estimate); unmeasured
 * lanes keep the proven flat ladder.
 */
export function fragLoadBudgetMs(baseFragmentMs: number, maxBitrateBps = 0): number {
  const base = Number.isFinite(baseFragmentMs) && baseFragmentMs > 0 ? baseFragmentMs : 7_000;
  if (!Number.isFinite(maxBitrateBps) || maxBitrateBps <= 0) return base;
  const tiers = Math.max(1, Math.ceil(maxBitrateBps / 4_000_000));
  return Math.min(60_000, base * tiers);
}

export function hlsEngineConfig(
  timeouts: { manifest: number; level: number; fragment: number },
  startHintSec?: number,
  maxBitrateBps = 0,
): {
  enableWorker: boolean;
  capLevelToPlayerSize: boolean;
  abrEwmaDefaultEstimate: number;
  backBufferLength: number;
  maxBufferLength: number;
  maxMaxBufferLength: number;
  startFragPrefetch: boolean;
  startPosition: number;
  manifestLoadPolicy: { default: { maxTimeToFirstByteMs: number; maxLoadTimeMs: number; timeoutRetry: { maxNumRetry: number; retryDelayMs: number; maxRetryDelayMs: number }; errorRetry: { maxNumRetry: number; retryDelayMs: number; maxRetryDelayMs: number } } };
  playlistLoadPolicy: { default: { maxTimeToFirstByteMs: number; maxLoadTimeMs: number; timeoutRetry: { maxNumRetry: number; retryDelayMs: number; maxRetryDelayMs: number }; errorRetry: { maxNumRetry: number; retryDelayMs: number; maxRetryDelayMs: number } } };
  fragLoadPolicy: { default: { maxTimeToFirstByteMs: number; maxLoadTimeMs: number; timeoutRetry: { maxNumRetry: number; retryDelayMs: number; maxRetryDelayMs: number }; errorRetry: { maxNumRetry: number; retryDelayMs: number; maxRetryDelayMs: number } } };
} {
  // hls.js ≥1.5 reads loading budgets from *LoadPolicy only; the legacy
  // *LoadingTimeOut keys are migrated (manifest/level → TTFB AND total both
  // clamped to the same value), which is how a flat7 s fragment budget
  // survived here while looking configured. Pass the policies explicitly.
  // First-byte budgets stay on the tight playbackTimeouts() ladder (dead-lane
  // detection); total-load budgets get room for real payload size.
  return {
    enableWorker: true,
    capLevelToPlayerSize: true,
    abrEwmaDefaultEstimate: 1_200_000,
    backBufferLength: 60,
    maxBufferLength: 18,
    maxMaxBufferLength: 45,
    startFragPrefetch: true,
    startPosition: startHintSec && Number.isFinite(startHintSec) ? startHintSec : -1,
    manifestLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: timeouts.manifest,
        maxLoadTimeMs: Math.max(timeouts.manifest * 3, 20_000),
        timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 1, retryDelayMs: 1_000, maxRetryDelayMs: 8_000 },
      },
    },
    playlistLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: timeouts.level,
        maxLoadTimeMs: Math.max(timeouts.level * 3, 20_000),
        timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 2, retryDelayMs: 1_000, maxRetryDelayMs: 8_000 },
      },
    },
    fragLoadPolicy: {
      default: {
        // First byte is size-independent: keep a floor at the hls.js default
        // so a cold CDN is not beheaded, with the slow-ladder value above it.
        maxTimeToFirstByteMs: Math.max(10_000, timeouts.fragment),
        maxLoadTimeMs: fragLoadBudgetMs(timeouts.fragment, maxBitrateBps),
        timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 6, retryDelayMs: 1_000, maxRetryDelayMs: 8_000 },
      },
    },
  };
}

const LATE_SOURCE_UPGRADE_GRACE_MS = 4_000;
const LATE_SOURCE_UPGRADE_RETRY_MS = 15_000;
const MAX_SUBTITLE_PLAYLIST_SEGMENTS = 1_200;
const MAX_SUBTITLE_PLAYLIST_TEXT_CHARS = 16 * 1024 * 1024;
const MAX_SUBTITLE_MATCH_CANDIDATES = 8;

function subtitleSegmentOffset(vtt: string, elapsedSec: number): number {
  const mapLine = /X-TIMESTAMP-MAP\s*=\s*([^\r\n]+)/i.exec(vtt)?.[1];
  const localRaw = mapLine ? /\bLOCAL:([^,\s]+)/i.exec(mapLine)?.[1] : undefined;
  const mpegTsRaw = mapLine ? /\bMPEGTS:(\d+)/i.exec(mapLine)?.[1] : undefined;
  const localSec = localRaw ? parseTimestamp(localRaw) : null;
  const mpegTs = Number(mpegTsRaw);
  if (localSec === null || !Number.isFinite(mpegTs)) return elapsedSec;

  // MPEGTS is a 33-bit 90 kHz clock. Choose the rollover nearest the playlist
  // position so long-running streams still map cues onto the media timeline.
  const rolloverSec = (2 ** 33) / 90_000;
  const mappedSec = mpegTs / 90_000;
  const unwrappedSec = mappedSec + Math.round((elapsedSec - mappedSec) / rolloverSec) * rolloverSec;
  return unwrappedSec - localSec;
}

export class ElfuraPlayer {
  readonly sessionId = Math.random().toString(36).slice(2, 10);
  readonly bus = new EventBus();
  readonly video: HTMLVideoElement;
  readonly shell: HTMLElement;
  readonly surface: HTMLElement;

  private input: ResolvedInput;
  private HlsClass: HlsCtor | null = null;
  private DashClass: typeof import('dashjs').MediaPlayer | null = null;
  private engineKind: EngineKind | null = null;
  private hls: Hls | null = null;
  private dash: MediaPlayerClass | null = null;
  private nativeAudioTrackList: NativeAudioTrackListLike | null = null;
  private nativeAudioTrackUnbinders: (() => void)[] = [];
  private nativeAudioMetadataListener: EventListener | null = null;
  private nativeAudioSwitching = false;
  private externalAudio = new ExternalAudioSync();

  private sources: SourceOption[] = [];
  /** Source options already inspected for manifest metadata without activation. */
  private sourceMetadataProbeKeys = new Set<string>();
  // Generic source groups supplied by the backend; fallback supports older servers.
  private sourceGroups: string[] = ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7', 'source-8'];
  private pendingSourceGroups: string[] = [];
  private lateHydrationToken = 0;
  /** Do not start another promotion until the current automatic source is playing. */
  private lateSourceUpgradeInFlight = false;
  /** Diagnostic only: at least one automatic upgrade passed prewarm this episode. */
  lateSourceUpgradeAttempted = false;
  private lateSourceUpgradeLoadSeq = 0;
  private lateSourceUpgradeWarmupSeq = 0;
  private lateSourceUpgradePending = false;
  private lateSourceUpgradeDeferredAt = 0;
  private lateSourceUpgradeTimer: ReturnType<typeof setTimeout> | null = null;
  private lateSourceUpgradeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** A listed but unverified better lane is preflighted without touching playback. */
  private lateSourceUpgradeProbeInFlight = false;
  private lateSourceUpgradeProbeSeq = 0;
  private lateSourceUpgradeProbeRetryAfter = new Map<string, number>();
  private audioSelectionInFlight = 0;
  private currentSource: SourceOption | null = null;
  // A manual server choice is a group preference: try its sibling options before
  // silently hopping to another provider when the selected option fails.
  private manualSourceGroup: string | null = null;
  /** Any deliberate source pick pins that source against automatic upgrades until the episode changes. */
  private manualSourceAutoUpgradeBlocked = false;
  private failedSourceIds = new Set<string>();
  /** False while the current load still owes the title a duration confirmation. */
  private durationGateSettled = true;
  private failedFingerprints = new Set<string>();
  private measuredRttByFp = new Map<string, number>();
  /** Local browser history of sources that have repeatedly stalled during playback. */
  private sourceBufferingHistory = loadSourceBufferingHistory();
  private sourceBufferingObservation: SourceBufferingObservation | null = null;
  /** Permit one real buffering observation while a replacement source seeks
   * back to the outgoing playhead; ordinary viewer scrubs remain excluded. */
  private sourceSwitchBufferingGraceOptionId: string | null = null;
  private sourceBufferingCleanSession: SourceBufferingCleanSession | null = null;
  private audioTracks: AudioTrack[] = [];
  private currentAudio: AudioTrack | null = null;
  private subtitleTracks: SubtitleTrack[] = [];
  private currentSubtitle: SubtitleTrack | null = null;
  private cues: Cue[] = [];
  private qualityLevels: QualityLevel[] = [];
  private qualityMode = 'auto';
  /** A measured master ladder may arrive before the engine has selectable levels. */
  private pendingQualityHeight: number | null = null;
  private pendingQualitySourceId: string | null = null;
  private effectiveHeight = 0;
  private mediaInfo: TitleMediaInfo | null = null;
  private zoomMode: 'fit' | 'cover' | 'stretch' = 'fit';
  private audioBoostPct = 100;
  private audioBoostCtx: AudioContext | null = null;
  private audioBoostShelf: BiquadFilterNode | null = null;
  private audioBoostGain: GainNode | null = null;
  private subtitleOffsetSec = 0;
  /** Invalidates subtitle fetches when a different track, source, or episode wins. */
  private subtitleRequestSeq = 0;
  /** Match the remembered subtitle language to each newly active stream, not the previous source's runtime. */
  private subtitlePreferredLang: string | null = null;
  private subtitleExplicitlyOff = false;
  private subtitleManualTrackId: string | null = null;
  private subtitleManualSourceKey: string | null = null;
  private subtitleSourceKey: string | null = null;
  private subtitleMatchSeq = 0;
  private subtitleDurationLoadSeq = -1;
  private subtitleDurationSec: number | null = null;
  /** Cached cue end-times survive source changes, while loaded cue bodies do not. */
  private subtitleTimelineEndByUrl = new Map<string, number | null>();
  /** Concurrent metadata/duration events share one inspection per subtitle URL. */
  private subtitleTimelinePendingByUrl = new Map<string, Promise<{ durationSec: number | null; loaded?: LoadedSubtitle }>>();
  private seasonCatalogCache = new Map<number, SeasonCatalogInfo>();
  private nextEpisodeTarget: NextEpisodeTarget | null = null;
  private prewarmedKeyTriggered = '';
  private skipLookupKey = '';
  private prewarmedNext: {
    season: number;
    episode: number;
    media?: TitleMediaInfo;
    sources: SourceOption[];
    fastest: SourceOption;
    sourceGroups?: string[];
    pendingSources?: string[];
    waveUpdates?: boolean;
    segments?: { intro?: [number, number]; outro?: [number, number]; recap?: [number, number] };
  } | null = null;

  renderer: SubtitleRenderer | null = null;
  private assRenderer: AssSubtitleRenderer | null = null;
  bridge!: PostMessageBridge;

  private fatalCount = 0;
  /** Repeated HTTP or playlist/fragment request failures on the active HLS
   * lane are source-health signals even when hls.js marks retries non-fatal. */
  private recentHlsRequestFailures: number[] = [];
  private engineLoadSeq = 0;
  /** Set when a language search dead-ends (nothing verified, and restoring a
   * fallback does not prove the requested language either). Without this,
   * every lane death re-ran the full language gauntlet — sequential engine
   * probes, 4-12 s each — which is the "keeps switching like all of them are
   * failing" churn when lanes merely answer slowly. Plain (language-ranked)
   * failover takes over for the rest of the episode. Cleared by a user
   * gesture (setSource) or a verified language selection. */
  private languageSearchDeadended = false;
  /** Wall-clock of the last sign of life from the startup attempt: engine load,
   * probe or language search. The startup deadline uses this to tell a wedged
   * attempt (nothing has happened for a long time) from a healthy failover
   * chain (lanes are loading one after another, 10-25 s each). */
  private attemptPulseAt = 0;
  private initialAudioApplied = false;
  private desiredAudioLang: string | null = null;
  /** User audio/source gestures turn a URL boot hint into an explicit preference. */
  private urlAudioPreferenceOverridden = false;
  /** Marks synchronous calls from initial boot so setAudio can preserve URL-only scope. */
  private initialAudioPreferenceDispatch = false;
  private audioSearchSeq = 0;
  private audioRequestSeq = 0;
  private activeProbe: {
    seq: number;
    targetLang: string;
    opt: SourceOption;
    /** Manual source-language choices may use a report only to identify one unlabelled stream. */
    allowReportedSourceChoice?: boolean;
    settle: (res: { ok: boolean; loadFailed?: boolean }) => void;
  } | null = null;
  private startupWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private stallWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private stallWatchdogDeadline = 0;
  /** First `playing` ever seen on the current engine: startup errors count until then. */
  private hasStartedPlayback = false;
  private avSyncTimer: ReturnType<typeof setInterval> | null = null;
  private avFrameHandle: number | null = null;
  private avLastFrameMediaTime: number | null = null;
  private avLastFrameAtMs: number | null = null;
  private avLastResyncAtMs = 0;
  private avLastSeekAtMs = 0;
  /** Test seam: an injected storage wins over globalThis.localStorage. */
  private subSyncStorage: SubSyncStorage | null = null;
  /** Test seam: 0 = derive from playbackTimeouts (25 s floor, 2× startup). */
  private stallWatchdogMs = 0;
  /** Test seam: 0 = derive from playbackTimeouts(...).startup. */
  private startupWatchdogMs = 0;
  /** Epoch ms of the last `playing` — 0 until this player has ever played. */
  private lastPlayingAt = 0;
  private resolveGeneration = 0;
  /** Invalidates stale seek restores, probes and prewarms across episodes. */
  private episodeGeneration = 0;
  private resolveAbort: AbortController | null = null;
  private exhaustedRecoveryAttempted = false;
  private exhaustedRecoveryInFlight = false;
  /** Consecutive failovers since a stream last started — bounds dead-title storms. */
  private noStartFailoverStreak = 0;
  private codecSupportCache = new Map<string, boolean>();
  private nativeVideoFullscreen = false;
  private destroyed = false;

  constructor(options: ElfuraPlayerOptions = {}, search = window.location.search) {
    this.input = resolveInput(options, search);
    const cfg = this.input.config;
    const requestedSubtitleLang = cfg.sublang ? canonLang(cfg.sublang) : 'und';
    this.subtitlePreferredLang = requestedSubtitleLang === 'und' ? null : requestedSubtitleLang;

    this.shell = options.root ?? document.createElement('div');
    this.shell.classList.add('elf-shell');
    this.shell.dataset.skin = cfg.skin ?? 'dark';
    this.shell.style.setProperty('--elf-accent', cfg.color ?? '#f4f4f4');

    this.surface = document.createElement('div');
    this.surface.className = 'elf-surface';
    this.video = document.createElement('video');
    this.video.className = 'elf-video';
    // Disable native-provider captions, including Safari's native HLS tracks.
    this.video.textTracks?.addEventListener('addtrack', (event) => {
      if (event.track && (event.track.kind === 'subtitles' || event.track.kind === 'captions')) event.track.mode = 'disabled';
    });
    this.video.playsInline = true;
    this.video.setAttribute('playsinline', '');
    this.video.preload = 'auto';
    if (cfg.poster) this.video.poster = cfg.poster;
    if (cfg.loop) this.video.loop = true;
    this.surface.appendChild(this.video);
    this.shell.appendChild(this.surface);

    this.externalAudio.bind(this.video);

    this.renderer = new SubtitleRenderer(
      { host: this.surface, onStyleChange: (s) => this.emit('subtitleStyle', s), draggable: true },
      this.input.subtitleStyle,
    );
    this.renderer.bindClock(() => this.video.currentTime - this.subtitleOffsetSec, this.video);
    this.renderer.setEnabled(cfg.subtitles !== false);
    this.assRenderer = new AssSubtitleRenderer({
      host: this.surface,
      video: this.video,
      timeOffset: -this.subtitleOffsetSec,
    });

    this.setupBridge();
    this.bindMediaEvents();

    if (cfg.src) {
      if (cfg.servers?.length) {
        this.sources = cfg.servers.map((s, idx) => ({
          id: s.lang || `server-${idx + 1}`,
          sourceId: s.lang || `server-${idx + 1}`,
          label: s.label || s.lang || `Source ${idx + 1}`,
          type: sniff(s.url) === 'native' ? 'mp4' : (sniff(s.url) as 'hls' | 'dash'),
          url: s.url,
          quality: 'auto',
          audioTracks: [],
          subtitles: [],
        }));
        this.currentSource = this.sources.find((s) => s.url === cfg.src) ?? this.sources[0] ?? null;
      }
      void this.load(String(cfg.src));
    } else if (cfg.tmdb) {
      void this.resolveFromBackend();
    }
  }

  /* ------------------------------------------------------------------ */
  /* API — identical surface to the postMessage commands                  */
  /* ------------------------------------------------------------------ */

  get config(): ResolvedInput['config'] {
    return this.input.config;
  }

  get engine(): EngineKind | null {
    return this.engineKind;
  }

  private isNativeVideoFullscreen(): boolean {
    const video = this.video as HTMLVideoElement & WebKitVideoFullscreen;
    return this.nativeVideoFullscreen || video.webkitDisplayingFullscreen === true;
  }

  private isFullscreenActive(): boolean {
    return document.fullscreenElement === this.shell || this.isNativeVideoFullscreen();
  }

  private canRequestFullscreen(): boolean {
    const elementFullscreen =
      typeof this.shell.requestFullscreen === 'function' && document.fullscreenEnabled !== false;
    const videoFullscreen =
      typeof (this.video as HTMLVideoElement & WebKitVideoFullscreen).webkitEnterFullscreen === 'function';
    return elementFullscreen || videoFullscreen;
  }

  getState(): PlayerState {
    const v = this.video;
    const requestedAudioLang = this.desiredAudioLang && this.desiredAudioLang !== 'und'
      ? this.desiredAudioLang
      : this.input.config.lang ? canonLang(String(this.input.config.lang)) : null;
    const confirmedAudio = this.currentAudio?.reported ? null : this.currentAudio;
    return {
      playing: !v.paused && !v.ended,
      time: v.currentTime,
      duration: Number.isFinite(v.duration) ? v.duration : 0,
      buffered: v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0,
      volume: v.volume,
      muted: this.externalAudio.muted,
      speed: v.playbackRate,
      qualityMode: this.qualityMode,
      effectiveHeight: this.effectiveHeight,
      audioId: confirmedAudio?.id ?? null,
      audioLang: confirmedAudio?.lang ?? null,
      preferredAudioLang: requestedAudioLang && requestedAudioLang !== 'und'
        ? requestedAudioLang
        : null,
      subtitleId: this.currentSubtitle?.id ?? null,
      subtitleLang: this.currentSubtitle?.lang ?? null,
      subtitlesOn: this.renderer?.getEnabled() ?? false,
      server: this.input.config.server ?? null,
      source: this.currentSource?.id ?? null,
      fullscreen: this.isFullscreenActive(),
      zoomMode: this.zoomMode,
      audioBoostPct: this.audioBoostPct,
      subtitleOffsetSec: this.subtitleOffsetSec,
      canPip: typeof v.requestPictureInPicture === 'function' && !v.disablePictureInPicture,
      canFullscreen: this.canRequestFullscreen(),
    };
  }

  getSources(): SourceOption[] {
    return this.sources;
  }

  /** True when this browser has observed repeated, substantial stalls for a provider. */
  isSourceBufferingProne(sourceId: string): boolean {
    return isSourceBufferingProne(this.sourceBufferingHistory?.get(sourceId));
  }

  /** Stop an initial attempt that exceeded its UI deadline. Invalidate every
   * in-flight resolver, probe and engine so late work cannot restart playback. */
  cancelStartup(silent = false): void {
    if (this.destroyed) return;
    this.lateSourceUpgradePending = false;
    this.clearLateSourceUpgradeWait();
    this.clearLateSourceUpgradeInFlight();
    this.clearLateSourceUpgradeProbe();
    this.resolveGeneration++;
    this.resolveAbort?.abort();
    this.resolveAbort = null;
    this.audioSearchSeq++;
    this.activeProbe?.settle({ ok: false, loadFailed: true });
    this.activeProbe = null;
    this.finishSourceBufferingObservation();
    this.engineLoadSeq++;
    this.teardownEngine();
    this.exhaustedRecoveryInFlight = false;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.shell.dataset.buffering = 'false';
    if (!silent) this.emit('error', { code: 'all-sources-failed', message: 'Playback did not start in time' });
  }

  /** True while the current startup attempt still shows signs of life.
   * A healthy attempt cycles through engine lanes every 10-25 s (startup
   * watchdog, language probes), so a recent attempt pulse, an in-flight
   * probe/search or a recovery sweep means the deadline must not cancel it —
   * only a genuinely wedged attempt earns the hard stop. */
  startupAttemptAlive(): boolean {
    if (this.video.readyState >= 2) return true;
    if (this.activeProbe) return true;
    if (this.exhaustedRecoveryInFlight) return true;
    return Date.now() - this.attemptPulseAt <= 25_000;
  }

  /** True when the current startup attempt is visibly making progress:
   * decoded data exists, a language probe is running, or bytes moved in the
   * last 4 s. The loading UI uses this to keep its progress screen up instead
   * of covering a live attempt with the blocking slow-connect notice. */
  startupAttemptProgressing(): boolean {
    if (this.video.readyState >= 2) return true;
    if (this.activeProbe) return true;
    return Date.now() - this.attemptPulseAt <= 4_000;
  }

  /**
   * Mint a fresh playback token for this document.
   *
   * Reads `cfg.pltoken` / `cfg.nonce` in place, so the caller can simply rebuild
   * its headers. Deliberately silent: if the session endpoint is unavailable the
   * original 401 is reported, which is the honest answer.
   */
  private async refreshPlaybackToken(
    apiUrl: URL,
    signal: AbortSignal,
  ): Promise<boolean> {
    const cfg = this.input.config;
    try {
      const sessionUrl = new URL('/api/v1/session', apiUrl);
      const res = await fetch(sessionUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: cfg.mediaType || 'movie',
          tmdb: String(cfg.tmdb ?? ''),
          ...(cfg.anilist ? { anilist: String(cfg.anilist) } : {}),
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { pltoken?: string; nonce?: string };
      // The token is bound to its nonce. Do not retry with a half-issued pair.
      if (!body?.pltoken || !body?.nonce) return false;
      cfg.pltoken = body.pltoken;
      cfg.nonce = body.nonce;
      return true;
    } catch {
      return false;
    }
  }

  /** Re-run resolution after a terminal unavailable state without reloading the host page. */
  async retrySources(): Promise<void> {
    this.cancelStartup(true);
    this.failedSourceIds.clear();
    this.failedFingerprints.clear();
    this.noStartFailoverStreak = 0;
    if (this.input.config.tmdb) {
      await this.resolveFromBackend();
    } else if (this.input.config.src) {
      await this.load(String(this.input.config.src));
    }
  }
  getAudioTracks(): AudioTrack[] {
    return this.audioTracks;
  }
  getSubtitleTracks(): SubtitleTrack[] {
    return this.subtitleTracks;
  }
  getQualityLevels(): QualityLevel[] {
    return this.qualityLevels;
  }
  getCues(): Cue[] {
    return this.cues;
  }
  getMediaInfo(): TitleMediaInfo | null {
    return this.mediaInfo;
  }
  setMediaInfo(info: TitleMediaInfo | null): void {
    this.mediaInfo = info;
    if (info) this.emit('media', info);
  }

  async setSource(id: string): Promise<boolean> {
    const opt = this.sources.find((s) => s.id === id || s.sourceId === id);
    if (!opt) return false;
    this.urlAudioPreferenceOverridden = true;
    this.audioSearchSeq++;
    this.activeProbe = null;
    this.lateSourceUpgradePending = false;
    this.clearLateSourceUpgradeWait();
    this.clearLateSourceUpgradeInFlight();
    this.clearLateSourceUpgradeProbe();
    this.failedSourceIds.clear();
    this.failedFingerprints.clear();
    this.manualSourceGroup = opt.sourceId;
    this.manualSourceAutoUpgradeBlocked = true;
    this.languageSearchDeadended = false;
    this.noStartFailoverStreak = 0;
    const optionAudioLang = sourceSingleAudioLang(opt);
    if (canonLang(optionAudioLang) !== 'und') {
      this.desiredAudioLang = canonLang(optionAudioLang);
    } else if (
      this.desiredAudioLang &&
      (opt.multiAudio || sourceOptionMatchesLanguage(opt, this.desiredAudioLang))
    ) {
      // Preserve active desired language (e.g. Hindi) when switching manually to a Multi-Audio server!
    } else {
      this.desiredAudioLang = null;
    }
    this.initialAudioApplied = true;
    await this.activateSourceOption(opt, true, true);
    return true;
  }

  private recordMeasuredLatency(opt: SourceOption, rttMs: number): void {
    const cleanMs = Math.max(1, Math.round(rttMs));
    const fp = opt.fingerprint || opt.id;
    const prev = this.measuredRttByFp.get(fp);
    const best = prev !== undefined ? Math.min(prev, cleanMs) : cleanMs;
    this.measuredRttByFp.set(fp, best);
    for (const s of this.sources) {
      if (s.id === opt.id || (opt.fingerprint && s.fingerprint === opt.fingerprint)) {
        s.latencyHintMs = best;
      }
    }
  }

  private beginSourceBufferingObservation(): void {
    const source = this.currentSource;
    const replacementSeek = !!source && this.sourceSwitchBufferingGraceOptionId === source.id;
    if (!source?.sourceId || this.video.paused || this.video.ended ||
        (this.video.seeking && !replacementSeek)) return;
    if (this.sourceBufferingObservation?.loadSeq === this.engineLoadSeq) return;
    this.sourceBufferingObservation = {
      sourceId: source.sourceId,
      optionId: source.id,
      loadSeq: this.engineLoadSeq,
      startedAt: Date.now(),
    };
  }

  private clearSourceBufferingObservation(): void {
    this.sourceBufferingObservation = null;
  }

  private clearSourceBufferingCleanSession(): void {
    this.sourceBufferingCleanSession = null;
  }

  private beginSourceBufferingCleanSession(): void {
    const source = this.currentSource;
    if (!source?.sourceId || this.video.paused || this.video.ended || this.video.seeking) {
      this.clearSourceBufferingCleanSession();
      return;
    }
    if (this.sourceBufferingCleanSession?.loadSeq === this.engineLoadSeq &&
        this.sourceBufferingCleanSession.optionId === source.id) return;
    this.sourceBufferingCleanSession = {
      sourceId: source.sourceId,
      optionId: source.id,
      loadSeq: this.engineLoadSeq,
      lastProgressAt: Date.now(),
      lastMediaTime: this.video.currentTime,
      cleanMs: 0,
    };
  }

  private recordSourceBufferingCleanProgress(): void {
    const session = this.sourceBufferingCleanSession;
    const source = this.currentSource;
    if (!session || !source || session.loadSeq !== this.engineLoadSeq ||
        session.optionId !== source.id || session.sourceId !== source.sourceId ||
        this.video.paused || this.video.ended || this.video.seeking) {
      this.clearSourceBufferingCleanSession();
      return;
    }
    const mediaTime = this.video.currentTime;
    if (!Number.isFinite(mediaTime) || mediaTime <= session.lastMediaTime) return;
    const now = Date.now();
    const elapsed = now - session.lastProgressAt;
    session.lastProgressAt = now;
    session.lastMediaTime = mediaTime;
    // timeupdate is throttled in background tabs. Never count a long gap as
    // evidence of a clean viewing session; progress must be observed regularly.
    if (elapsed <= 0 || elapsed > SOURCE_BUFFERING_MAX_PROGRESS_GAP_MS) return;
    session.cleanMs += elapsed;
    while (session.cleanMs >= SOURCE_BUFFERING_CLEAN_DECAY_MS) {
      session.cleanMs -= SOURCE_BUFFERING_CLEAN_DECAY_MS;
      this.decaySourceBufferingHistory(session.sourceId, now);
    }
  }

  private decaySourceBufferingHistory(sourceId: string, now: number): void {
    const history = this.sourceBufferingHistory;
    const previous = history?.get(sourceId);
    if (!previous) return;
    const wasBufferingProne = isSourceBufferingProne(previous, now);
    const stat: SourceBufferingStat = {
      stallCount: Math.floor(previous.stallCount / 2),
      totalStallMs: Math.floor(previous.totalStallMs / 2),
      updatedAt: now,
    };
    history.set(sourceId, stat);
    persistSourceBufferingHistory(history);
    if (wasBufferingProne !== isSourceBufferingProne(stat, now)) {
      this.sortSourcesForDisplay();
      this.emit('sourcesUpdated', this.sources);
    }
  }

  private finishSourceBufferingObservation(): void {
    const observation = this.sourceBufferingObservation;
    this.sourceBufferingObservation = null;
    if (!observation || observation.loadSeq !== this.engineLoadSeq ||
        this.currentSource?.id !== observation.optionId) return;
    const durationMs = Date.now() - observation.startedAt;
    if (durationMs < SOURCE_BUFFERING_MIN_STALL_MS) return;
    this.recordSourceBufferingStall(
      observation.sourceId,
      Math.min(SOURCE_BUFFERING_MAX_STALL_MS, durationMs),
    );
  }

  private recordSourceBufferingStall(sourceId: string, durationMs: number): void {
    if (!sourceId || durationMs < SOURCE_BUFFERING_MIN_STALL_MS) return;
    const now = Date.now();
    const history = this.sourceBufferingHistory ?? (this.sourceBufferingHistory = new Map());
    const existing = history.get(sourceId);
    const previous = existing && now - existing.updatedAt <= SOURCE_BUFFERING_HISTORY_TTL_MS
      ? existing
      : undefined;
    const wasBufferingProne = isSourceBufferingProne(previous, now);
    const stat: SourceBufferingStat = {
      stallCount: Math.min(100, (previous?.stallCount ?? 0) + 1),
      totalStallMs: Math.min(600_000, (previous?.totalStallMs ?? 0) + Math.round(durationMs)),
      updatedAt: now,
    };
    history.set(sourceId, stat);
    const newestFirst = [...history.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    history.clear();
    for (const [id, value] of newestFirst.slice(0, SOURCE_BUFFERING_HISTORY_MAX_SOURCES)) {
      history.set(id, value);
    }
    persistSourceBufferingHistory(history);

    const isBufferingProneNow = isSourceBufferingProne(stat, now);
    if (wasBufferingProne !== isBufferingProneNow) {
      this.sortSourcesForDisplay();
      this.emit('sourcesUpdated', this.sources);
    }
    // Repeated stalls are stronger evidence than one long silent wait. Leave a
    // lane once it crosses the measured-prone threshold; if an earlier episode
    // already established that threshold, any subsequent real stall should also
    // trigger failover instead of waiting for another 12–45s watchdog window.
    if (isBufferingProneNow && this.hasStartedPlayback &&
        !this.destroyed && !this.activeProbe && this.currentSource?.sourceId === sourceId &&
        !this.video.paused && !this.video.ended) {
      const hasAlternative = this.sources.some(option =>
        option.id !== this.currentSource?.id && !this.isCandidateFailed(option),
      );
      if (hasAlternative) queueMicrotask(() => {
        if (!this.destroyed && !this.activeProbe && !this.video.paused && !this.video.ended &&
            this.currentSource?.sourceId === sourceId && this.isSourceBufferingProne(sourceId)) {
          this.failover();
        }
      });
    }
  }

  private recordDiscoveredAudioLangs(opt: SourceOption, langs: string[]): boolean {
    const measuredLangs = [...new Set(langs.map(canonLang).filter(lang => lang !== 'und' && lang !== 'mul'))];
    if (!measuredLangs.length) return false;
    const fp = opt.fingerprint;
    // `primary` and `sources[]` are separately decoded JSON objects. Keep the
    // active object and its list entry in sync or mergeNativeAudio can still
    // treat a just-discovered multi-audio stream as a single-language source.
    const targets = new Set<SourceOption>([opt]);
    for (const source of this.sources) {
      if (source.id === opt.id || (fp && source.fingerprint === fp)) targets.add(source);
    }
    let changed = false;
    for (const s of targets) {
      // Positive engine evidence supersedes provider reports for this exact stream.
      if (s.reportedAudioLangs?.length) {
        delete s.reportedAudioLangs;
        changed = true;
      }
      if (measuredLangs.length > 1 || s.multiAudio) {
        const merged = [...(s.availableAudioLangs ?? [])];
        for (const code of measuredLangs) {
          if (!merged.includes(code)) merged.push(code);
        }
        if (JSON.stringify(merged) !== JSON.stringify(s.availableAudioLangs ?? [])) {
          s.availableAudioLangs = merged;
          changed = true;
        }
        if (merged.length > 1 && s.multiAudio !== true) {
          s.multiAudio = true;
          changed = true;
        }
      } else if (!s.audioLang || s.audioLang === 'und' || s.audioLang === 'mul') {
        if (s.audioLang !== measuredLangs[0]) {
          s.audioLang = measuredLangs[0];
          changed = true;
        }
      }
    }
    return changed;
  }

  private recordDiscoveredQualityEvidence(
    opt: SourceOption,
    heights: number[],
    qualityOptions: number,
  ): boolean {
    if (opt.qualityLabelsUnreliable || !Number.isFinite(qualityOptions) || qualityOptions < 0) return false;
    const ladder = [...new Set(heights.filter(height => Number.isFinite(height) && height > 0))]
      .sort((a, b) => b - a);
    // A manifest or engine response without measured heights is inconclusive;
    // never let it erase a previously measured quality ladder.
    if (!ladder.length || qualityOptions === 0) return false;
    const measuredOptions = ladder.length;
    const fp = opt.fingerprint;
    const targets = new Set<SourceOption>([opt]);
    for (const source of this.sources) {
      if (source.id === opt.id || (fp && source.fingerprint === fp)) targets.add(source);
    }
    let changed = false;
    for (const source of targets) {
      if (source.qualityLabelsUnreliable) continue;
      if (source.qualityOptions !== measuredOptions) {
        source.qualityOptions = measuredOptions;
        changed = true;
      }
      if (JSON.stringify(source.qualityLadder ?? []) !== JSON.stringify(ladder)) {
        source.qualityLadder = ladder;
        changed = true;
      }
    }
    return changed;
  }

  /** Raise a source's measured peak bandwidth (never lower it); mirrors the ladder-evidence targets. */
  private recordDiscoveredMaxBitrate(opt: SourceOption, maxBitrate: number | undefined): boolean {
    if (!Number.isFinite(maxBitrate) || !maxBitrate || maxBitrate <= 0) return false;
    const fp = opt.fingerprint;
    const targets = new Set<SourceOption>([opt]);
    for (const source of this.sources) {
      if (source.id === opt.id || (fp && source.fingerprint === fp)) targets.add(source);
    }
    let changed = false;
    for (const source of targets) {
      if ((source.maxBitrate ?? 0) < maxBitrate) {
        source.maxBitrate = maxBitrate;
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Raise the LIVE fragment load budget once the engine has MEASURED the
   * lane's peak bitrate from its own levels (BANDWIDTH/Representation — never
   * inferred). Construction-time config only saw the backend's value, which
   * production often serves as0; the first heavy4K fragment loads after
   * MANIFEST_PARSED, so this is the authentic moment to widen the budget.
   * Only ever raises — a backend-provided budget is never shrunk here.
   */
  private syncFragLoadBudget(hls: { config?: { fragLoadPolicy?: { default?: { maxLoadTimeMs?: number } } } } | null | undefined, peakBps: number): void {
    const def = hls?.config?.fragLoadPolicy?.default;
    if (!def || !Number.isFinite(peakBps) || peakBps <= 0) return;
    const wanted = fragLoadBudgetMs(playbackTimeouts(this.currentSource?.traits).fragment, peakBps);
    if (Number.isFinite(def.maxLoadTimeMs ?? 0) && (def.maxLoadTimeMs ?? 0) < wanted) def.maxLoadTimeMs = wanted;
  }

  private recordSourceManifestMetadata(opt: SourceOption, metadata: SourceManifestMetadata): boolean {
    const audioChanged = metadata.audioLangs?.length
      ? this.recordDiscoveredAudioLangs(opt, metadata.audioLangs)
      : false;
    const qualityChanged = metadata.qualityOptions !== undefined
      ? this.recordDiscoveredQualityEvidence(opt, metadata.qualityLadder ?? [], metadata.qualityOptions)
      : false;
    const bitrateChanged = this.recordDiscoveredMaxBitrate(opt, metadata.maxBitrate);
    if (audioChanged || qualityChanged || bitrateChanged) {
      // New measured evidence can re-order the list (bitrate tie-break);
      // re-sort before the caller's sourcesUpdated render.
      this.sortSourcesForDisplay(this.automaticSourcePriorityLanguage());
    }
    return audioChanged || qualityChanged || bitrateChanged;
  }

  private effectiveSpeedScore(opt: SourceOption): number {
    const fp = opt.fingerprint || opt.id;
    const measured = this.measuredRttByFp.get(fp);
    return measured ?? opt.latencyHintMs ?? 480;
  }

  private hasInitialOnlyUrlAudioPreference(): boolean {
    return !this.urlAudioPreferenceOverridden && this.input?.provenance?.lang === 'url';
  }

  /** URL audio hints rank the initial choices, not later automatic source changes. */
  private automaticSourcePriorityLanguage(): string | null {
    return this.hasInitialOnlyUrlAudioPreference()
      ? ''
      : this.desiredAudioLang ?? this.currentAudio?.lang ?? null;
  }

  /**
   * Apply the hard measured capability hierarchy before failure/runtime status,
   * language, latency, provider, buffering, or size tiebreakers. 4K-capable
   * sources are always the final capability tier. Provider-only claims do not
   * inflate measured quality counts or audio-language breadth; startup and
   * late-upgrade paths separately gate failed or unready candidates.
   */
  reorderSourcesHierarchy(preferredLang?: string | null): void {
    if (this.sources.length <= 1) return;
    const lang = preferredLang ?? this.desiredAudioLang ?? this.currentAudio?.lang ?? null;
    this.sources.sort((a, b) => this.compareSourcePriority(a, b, lang));
    this.emit('sources', this.sources);
  }

  /** Same ranking as {@link reorderSourcesHierarchy}, without the list-reset event. */
  private sortSourcesForDisplay(preferredLang?: string | null): void {
    if (this.sources.length <= 1) return;
    const lang = preferredLang ?? this.desiredAudioLang ?? this.currentAudio?.lang ?? null;
    this.sources.sort((a, b) => this.compareSourcePriority(a, b, lang));
  }

  /** Find a measured/sidecar language match safe to open without another probe. */
  private findLivenessVerifiedLanguageMatch(preferredLang: string): SourceOption | null {
    return this.sources.find(s =>
      !s.livenessUnverified && !s.animeUnverified &&
      (sourceHasMeasuredLanguageMatch(s, preferredLang) ||
        (s.audioTracks ?? []).some(track => matchScore(preferredLang, track.lang) >= 0)),
    ) ?? null;
  }

  /** Merge later verified evidence for the same provider and fingerprint. */
  private mergeSourceEvidence(existing: SourceOption, candidate: SourceOption): boolean {
    if (existing.sourceId !== candidate.sourceId) return false;
    let changed = false;
    if (candidate.fourKCapable && !existing.fourKCapable) {
      existing.fourKCapable = true;
      changed = true;
    }
    if (existing.livenessUnverified && !candidate.livenessUnverified) {
      delete existing.livenessUnverified;
      changed = true;
    }
    if (existing.animeUnverified && !candidate.animeUnverified) {
      delete existing.animeUnverified;
      changed = true;
    }
    if (candidate.animePriority && !existing.animePriority) {
      existing.animePriority = true;
      delete existing.animeUnverified;
      changed = true;
    }
    if (candidate.runtimeMatch === true && existing.runtimeMatch !== true) {
      existing.runtimeMatch = true;
      changed = true;
    } else if (candidate.runtimeMatch === false && existing.runtimeMatch === undefined) {
      existing.runtimeMatch = false;
      changed = true;
    }
    if (typeof candidate.maxBitrate === 'number' && candidate.maxBitrate > (existing.maxBitrate ?? 0)) {
      existing.maxBitrate = candidate.maxBitrate;
      changed = true;
    }
    if (candidate.qualityLabelsUnreliable === true && existing.qualityLabelsUnreliable !== true) {
      existing.qualityLabelsUnreliable = true;
      delete existing.qualityLadder;
      changed = true;
    }
    if (candidate.qualityOptions !== undefined) {
      if (existing.qualityOptions !== candidate.qualityOptions) {
        existing.qualityOptions = candidate.qualityOptions;
        changed = true;
      }
      if (!candidate.qualityLadder?.length && existing.qualityLadder?.length) {
        delete existing.qualityLadder;
        changed = true;
      }
    }
    if (candidate.qualityLadder?.length && !existing.qualityLabelsUnreliable) {
      const ladder = [...new Set(candidate.qualityLadder.filter(height => Number.isFinite(height) && height > 0))]
        .sort((a, b) => b - a);
      if (ladder.length && JSON.stringify(existing.qualityLadder ?? []) !== JSON.stringify(ladder)) {
        existing.qualityLadder = ladder;
        changed = true;
      }
    }
    const candidateHasMeasuredLayout = candidate.audioLang !== undefined ||
      candidate.availableAudioLangs !== undefined || candidate.multiAudio === true;
    const reportedSuperseded = sourceHasMeasuredAudioLanguage(candidate) ||
      (!candidateHasMeasuredLayout && sourceHasMeasuredAudioLanguage(existing));
    const reported = reportedSuperseded
      ? []
      : [...new Set([...(existing.reportedAudioLangs ?? []), ...reportedSourceLanguages(candidate)])];
    if (JSON.stringify(existing.reportedAudioLangs ?? []) !== JSON.stringify(reported)) {
      if (reported.length) existing.reportedAudioLangs = reported;
      else delete existing.reportedAudioLangs;
      changed = true;
    }
    const hasMeasuredAudioLayout = candidate.audioLang !== undefined ||
      candidate.availableAudioLangs !== undefined || candidate.multiAudio === true;
    if (hasMeasuredAudioLayout) {
      const available = candidate.availableAudioLangs?.length
        ? [...new Set(candidate.availableAudioLangs)]
        : candidate.audioLang && candidate.audioLang !== 'und'
          ? [candidate.audioLang]
          : undefined;
      const isMeasuredMulti = candidate.multiAudio === true && (available?.length ?? 0) > 1;
      const nextLang = isMeasuredMulti ? undefined : candidate.audioLang ?? available?.[0] ?? 'und';
      if (existing.multiAudio !== isMeasuredMulti ||
          existing.audioLang !== nextLang ||
          JSON.stringify(existing.availableAudioLangs ?? []) !== JSON.stringify(available ?? [])) {
        existing.multiAudio = isMeasuredMulti;
        existing.audioLang = nextLang;
        existing.availableAudioLangs = available;
        existing.label = candidate.label;
        changed = true;
      }
      if ((candidate.audioTracks?.length ?? 0) > (existing.audioTracks?.length ?? 0)) {
        existing.audioTracks = candidate.audioTracks;
        changed = true;
      }
    }
    return changed;
  }

  private clearLateSourceUpgradeWait(): void {
    if (this.lateSourceUpgradeTimer !== null) {
      clearTimeout(this.lateSourceUpgradeTimer);
      this.lateSourceUpgradeTimer = null;
    }
    this.lateSourceUpgradeDeferredAt = 0;
  }

  private clearLateSourceUpgradeRetryTimer(): void {
    if (this.lateSourceUpgradeRetryTimer !== null) {
      clearTimeout(this.lateSourceUpgradeRetryTimer);
      this.lateSourceUpgradeRetryTimer = null;
    }
  }

  private scheduleLateSourceUpgradeRetry(delayMs = LATE_SOURCE_UPGRADE_RETRY_MS): void {
    this.clearLateSourceUpgradeRetryTimer();
    this.lateSourceUpgradeRetryTimer = setTimeout(() => {
      this.lateSourceUpgradeRetryTimer = null;
      if (this.destroyed) return;
      this.lateSourceUpgradePending = false;
      this.maybeUpgradeToBetterLateSource();
    }, Math.max(1, delayMs));
  }

  private clearLateSourceUpgradeInFlight(): void {
    this.lateSourceUpgradeInFlight = false;
    this.lateSourceUpgradeLoadSeq = 0;
    this.lateSourceUpgradeWarmupSeq = (this.lateSourceUpgradeWarmupSeq ?? 0) + 1;
  }

  private clearLateSourceUpgradeProbe(): void {
    this.lateSourceUpgradeProbeSeq = (this.lateSourceUpgradeProbeSeq ?? 0) + 1;
    this.lateSourceUpgradeProbeInFlight = false;
    (this.lateSourceUpgradeProbeRetryAfter ??= new Map()).clear();
    this.clearLateSourceUpgradeRetryTimer();
  }

  /** Playback itself is positive liveness evidence for the active lane. */
  private markSourceLivenessVerified(option: SourceOption): void {
    const targets = new Set<SourceOption>([option]);
    for (const source of this.sources) {
      if (source.id === option.id || (option.fingerprint && source.fingerprint === option.fingerprint)) {
        targets.add(source);
      }
    }
    if (this.currentSource &&
        (this.currentSource.id === option.id ||
          (option.fingerprint && this.currentSource.fingerprint === option.fingerprint))) {
      targets.add(this.currentSource);
    }
    let changed = false;
    for (const target of targets) {
      if (target.livenessUnverified) {
        delete target.livenessUnverified;
        changed = true;
      }
    }
    if (changed) this.emit('sourcesUpdated', this.sources);
  }

  private lateSourceUpgradeKey(option: Pick<SourceOption, 'id' | 'url'>): string {
    return JSON.stringify([option.id, option.url]);
  }

  /** Return every currently eligible, strictly higher-ranked late HLS option. */
  /**
   * May an automatic late-source upgrade cut away from a stream that is
   * currently playing? Only for a gain the viewer can feel:
   *  1. a higher ceiling (more pixels when the rendition lands),
   *  2. a real adaptive ladder over a fixed rendition,
   *  3. a better match for the viewer's language,
   *  4. measured language breadth at a tied ceiling (an extra audio track the
   *     viewer can actually switch to — locked by the equal-resolution
   *     promotion scenario),
   *  5. fleeing a lane this browser has actually suffered stalls on,
   *  6. or leaving a 4K last-resort fallback for any normal lane.
   * Pure tiebreak wins (speed, bytes, provider identity) keep governing the
   * INITIAL pick and failover, but never tear down healthy mid-playback video
   * for nothing — that was the live case-study churn (healthy 720p streams
   * cut at 9/12/15s for zero visible gain).
   */
  private lateUpgradeJustified(current: SourceOption, best: SourceOption, preferredLang: string | null): boolean {
    if (this.qualityRank(best) > this.qualityRank(current)) return true;
    if (sourceHasRealQualityLadder(best) && !sourceHasRealQualityLadder(current)) return true;
    if (this.sourceLanguagePreferenceTier(best, preferredLang) < this.sourceLanguagePreferenceTier(current, preferredLang)) return true;
    if (sourceMeasuredLanguageCodes(best).length > sourceMeasuredLanguageCodes(current).length) return true;
    if (this.isSourceBufferingProne(current.sourceId)) return true;
    if (sourceHas4KCapability(current) && !sourceHas4KCapability(best)) return true;
    return false;
  }

  private lateSourceUpgradeCandidates(current: SourceOption, preferredLang: string | null): SourceOption[] {
    const requiredSource = this.manualSourceGroup ??
      (this.input.config.source ? String(this.input.config.source) : null);
    const now = Date.now();
    // Unverified rows keep their measured capability rank, but must be safely
    // preflighted before activation. Liveness becomes a tie-break only after the
    // hard capability tier so a 4K option cannot leapfrog a non-4K source.
    const rankCandidate = (candidate: SourceOption): SourceOption => candidate.livenessUnverified
      ? { ...candidate, livenessUnverified: false }
      : candidate;
    return this.sources
      .filter(candidate =>
        candidate.id !== current.id &&
        candidate.url !== current.url &&
        !(candidate.fingerprint && current.fingerprint && candidate.fingerprint === current.fingerprint) &&
        candidate.type === 'hls' &&
        this.canPrewarmSourceSwitch(candidate) &&
        !this.isCandidateFailed(candidate) &&
        candidate.runtimeMatch !== false &&
        !candidate.animeUnverified &&
        (this.lateSourceUpgradeProbeRetryAfter.get(this.lateSourceUpgradeKey(candidate)) ?? 0) <= now &&
        (!requiredSource || candidate.sourceId === requiredSource) &&
        // Keep a confirmed active language unless the candidate has a real
        // adaptive ladder. Report-only claims have the same preference tier as
        // unknown audio and can never satisfy this preservation check.
        (sourceHasRealQualityLadder(candidate) ||
          this.sourceLanguagePreferenceTier(candidate, preferredLang) <=
            this.sourceLanguagePreferenceTier(current, preferredLang)) &&
        this.compareSourcePriority(rankCandidate(candidate), current, preferredLang) < 0,
      )
      .sort((a, b) =>
        this.compareSourcePriority(rankCandidate(a), rankCandidate(b), preferredLang) ||
        Number(Boolean(a.livenessUnverified)) - Number(Boolean(b.livenessUnverified)),
      );
  }

  /**
   * In Auto mode, promote a strictly higher-ranked source only after its HLS
   * manifest, selected rendition, audio playlist, and playhead fragment have
   * been warmed off-stream. Pending groups get a short grace period, failed
   * readiness checks are retried, and a newly arrived higher-ranked source can
   * supersede an in-flight lower-ranked warmup. Manual source/quality picks stay
   * pinned; automatic promotions may continue only upward as better rows arrive.
   */
  private maybeUpgradeToBetterLateSource(): void {
    if (this.destroyed) {
      this.lateSourceUpgradePending = false;
      this.clearLateSourceUpgradeWait();
      return;
    }
    if (this.manualSourceAutoUpgradeBlocked) {
      // Respect any deliberate source pick for the rest of this episode.
      // Fatal playback errors still use the normal failover path below.
      this.lateSourceUpgradePending = false;
      this.clearLateSourceUpgradeWait();
      return;
    }
    if (this.qualityMode !== 'auto') {
      // An explicit rendition choice is also a request not to change streams
      // behind the viewer's back.
      this.lateSourceUpgradePending = false;
      this.clearLateSourceUpgradeWait();
      return;
    }
    if (this.lateSourceUpgradeInFlight || this.lateSourceUpgradeProbeInFlight) {
      this.lateSourceUpgradePending = true;
      return;
    }
    if ((this.audioSelectionInFlight ?? 0) > 0 || this.activeProbe || this.exhaustedRecoveryInFlight) {
      this.lateSourceUpgradePending = true;
      return;
    }

    const current = this.currentSource;
    if (!current) {
      // A better lane can be known before startup has attached its first source.
      this.lateSourceUpgradePending = true;
      return;
    }
    if (this.isCandidateFailed(current)) {
      this.lateSourceUpgradePending = false;
      this.clearLateSourceUpgradeWait();
      return;
    }
    const video = this.video;
    // The player and UI install `playing` listeners in order; the shell's
    // buffering flag may still be true when this handler runs, before the UI's
    // later listener clears it. A playing element with current data is enough:
    // the candidate's manifest/rendition/playhead fragment is warmed off-stream.
    if (!video || video.readyState < 2 || video.paused || video.ended || video.seeking) {
      // Keep the request pending while playback is starting, has no current
      // frame, or is completing a viewer seek. canplay/seeked/timeupdate retry
      // once the current playhead is usable instead of dropping this upgrade.
      this.lateSourceUpgradePending = true;
      return;
    }

    const preferredLang = this.automaticSourcePriorityLanguage();
    const best = this.lateSourceUpgradeCandidates(current, preferredLang)[0];

    if (!best) {
      this.lateSourceUpgradePending = false;
      this.clearLateSourceUpgradeWait();
      return;
    }

    // A higher row may arrive after the first source has started. Give pending
    // source groups a short chance to contribute a better candidate, but don't
    // let a slow or stuck provider suppress the upgrade indefinitely.
    if (this.pendingSourceGroups.length) {
      if (!this.lateSourceUpgradeDeferredAt) this.lateSourceUpgradeDeferredAt = Date.now();
      const remaining = LATE_SOURCE_UPGRADE_GRACE_MS - (Date.now() - this.lateSourceUpgradeDeferredAt);
      if (remaining > 0) {
        this.lateSourceUpgradePending = true;
        if (this.lateSourceUpgradeTimer === null) {
          this.lateSourceUpgradeTimer = setTimeout(() => {
            this.lateSourceUpgradeTimer = null;
            if (this.lateSourceUpgradePending) this.maybeUpgradeToBetterLateSource();
          }, remaining);
        }
        return;
      }
    }

    this.lateSourceUpgradePending = false;
    this.clearLateSourceUpgradeWait();
    // A marginally higher-ranked row is not worth a mid-playback cutover:
    // every cut tears down the engine and re-attaches at the playhead, which
    // is exactly the "slow and jerky" churn the live case study recorded
    // (healthy 720p streams cut at 9/12/15s for zero visible gain). Cut only
    // for a gain the viewer can feel.
    if (!this.lateUpgradeJustified(current, best, preferredLang)) return;
    const hasPreferredLang = !!preferredLang && canonLang(preferredLang) !== 'und';
    const candidatePreferredLang = hasPreferredLang &&
      this.sourceLanguagePreferenceTier(best, preferredLang) > 0
      ? null
      : preferredLang;
    if (best.livenessUnverified) {
      this.preflightLateSourceUpgrade(best, candidatePreferredLang);
      return;
    }
    this.lateSourceUpgradeInFlight = true;
    this.lateSourceUpgradeLoadSeq = 0;
    const warmupSeq = this.lateSourceUpgradeWarmupSeq = (this.lateSourceUpgradeWarmupSeq ?? 0) + 1;
    const sourceId = current.id;
    const sourceUrl = current.url;
    const sourceLoadSeq = this.engineLoadSeq;
    const episodeGeneration = this.episodeGeneration;
    this.attemptPulseAt = Date.now();
    // Keep the current stream playing while we warm the target HLS manifest,
    // rendition playlist, selected audio playlist, and playhead fragment. A
    // failed or unsupported warm-up is a veto: never cut over to a cold source.
    const candidateKey = this.lateSourceUpgradeKey(best);
    const deferWarmupRetry = () => {
      if (warmupSeq !== this.lateSourceUpgradeWarmupSeq) return;
      this.lateSourceUpgradeProbeRetryAfter.set(candidateKey, Date.now() + LATE_SOURCE_UPGRADE_RETRY_MS);
      this.scheduleLateSourceUpgradeRetry();
      this.clearLateSourceUpgradeInFlight();
      this.lateSourceUpgradePending = false;
      // Skip this temporarily-unready row and try the next ranked ready source.
      // The timer retries this higher-priority row after its readiness cooldown.
      this.maybeUpgradeToBetterLateSource();
    };
    void this.prewarmSourceSwitch(best, candidatePreferredLang).then(prewarmed => {
      if (warmupSeq !== this.lateSourceUpgradeWarmupSeq) return;
      if (this.destroyed ||
          this.episodeGeneration !== episodeGeneration ||
          this.engineLoadSeq !== sourceLoadSeq ||
          this.currentSource?.id !== sourceId ||
          this.currentSource?.url !== sourceUrl) {
        if (this.lateSourceUpgradeInFlight && this.lateSourceUpgradeLoadSeq === 0) {
          this.clearLateSourceUpgradeInFlight();
        }
        return;
      }
      if (!prewarmed) {
        deferWarmupRetry();
        return;
      }
      if (this.qualityMode !== 'auto' || this.manualSourceAutoUpgradeBlocked) {
        this.clearLateSourceUpgradeInFlight();
        return;
      }
      if ((this.audioSelectionInFlight ?? 0) > 0 || this.activeProbe || this.exhaustedRecoveryInFlight ||
          !this.video || this.video.readyState < 2 || this.video.paused || this.video.ended || this.video.seeking) {
        this.clearLateSourceUpgradeInFlight();
        this.lateSourceUpgradePending = true;
        return;
      }
      if (!this.sources.some(source => source.id === best.id && source.url === best.url) ||
          this.isCandidateFailed(best)) {
        this.clearLateSourceUpgradeInFlight();
        this.lateSourceUpgradePending = true;
        this.maybeUpgradeToBetterLateSource();
        return;
      }

      // A better source may have arrived, or capability metadata may have
      // changed, while the first candidate was being warmed. Never activate a
      // stale lower-ranked row when the current best has not passed readiness.
      const latestPreferredLang = this.automaticSourcePriorityLanguage();
      const latestBest = this.lateSourceUpgradeCandidates(this.currentSource!, latestPreferredLang)[0];
      const latestHasPreferredLang = !!latestPreferredLang && canonLang(latestPreferredLang) !== 'und';
      const latestCandidateLang = latestHasPreferredLang && latestBest &&
        this.sourceLanguagePreferenceTier(latestBest, latestPreferredLang) > 0
        ? null
        : latestPreferredLang;
      if (!latestBest || latestBest.id !== best.id || latestBest.url !== best.url ||
          latestCandidateLang !== candidatePreferredLang) {
        this.clearLateSourceUpgradeInFlight();
        this.lateSourceUpgradePending = !!latestBest;
        if (latestBest) this.maybeUpgradeToBetterLateSource();
        return;
      }

      this.lateSourceUpgradeProbeRetryAfter.delete(candidateKey);
      if (this.lateSourceUpgradeProbeRetryAfter.size === 0) this.clearLateSourceUpgradeRetryTimer();
      this.lateSourceUpgradeAttempted = true;
      void this.activateSourceOption(latestBest, true).catch(() => {
        this.clearLateSourceUpgradeInFlight();
      });
    }).catch(() => {
      deferWarmupRetry();
    });
  }

  /**
   * Validate and warm the candidate's HLS manifest, lowest rendition, selected
   * audio playlist, and fragment at the active playhead without touching the
   * media element. A false result means an automatic cutover must be canceled;
   * manual selection and failure recovery use their own attach paths.
   */
  private async prewarmSourceSwitch(option: SourceOption, preferredLang: string | null): Promise<boolean> {
    if (option.type !== 'hls' || !this.canPrewarmSourceSwitch(option)) return false;

    const rootUrl = new URL(this.decorate(option.url), window.location.href).toString();
    const pageOrigin = new URL(window.location.href).origin;
    const mediaOrigin = new URL(rootUrl).origin;
    const headers: Record<string, string> = {};
    if (this.input.config.pltoken && this.isBackendOwnedUrl(rootUrl)) {
      headers['X-Playback-Token'] = String(this.input.config.pltoken);
    }
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 2_600);
    const cacheableUrl = (url: string): boolean => {
      try {
        const target = new URL(url, rootUrl);
        return (target.protocol === 'http:' || target.protocol === 'https:') &&
          (target.origin === pageOrigin || target.origin === mediaOrigin || this.isBackendOwnedUrl(target.toString()));
      } catch {
        return false;
      }
    };
    const fetchText = async (url: string): Promise<{ url: string; text: string } | null> => {
      if (!cacheableUrl(url)) return null;
      const absolute = new URL(url, rootUrl).toString();
      const response = await fetch(absolute, {
        headers: this.isBackendOwnedUrl(absolute) ? headers : {},
        signal: controller.signal,
        cache: 'default',
      });
      if (!response.ok) return null;
      return { url: absolute, text: await response.text() };
    };
    const cacheAsset = async (url: string): Promise<boolean> => {
      if (!cacheableUrl(url)) return false;
      const absolute = new URL(url, rootUrl).toString();
      const response = await fetch(absolute, {
        headers: this.isBackendOwnedUrl(absolute) ? headers : {},
        signal: controller.signal,
        cache: 'default',
      });
      if (!response.ok) return false;
      const maxBytes = 16 * 1024 * 1024;
      const length = Number(response.headers.get('content-length'));
      if (Number.isFinite(length) && length > maxBytes) {
        await response.body?.cancel().catch(() => {});
        return false;
      }
      const reader = response.body?.getReader();
      if (!reader) return (await response.arrayBuffer()).byteLength <= maxBytes;
      let bytes = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) return true;
          bytes += chunk.value.byteLength;
          if (bytes > maxBytes) {
            await reader.cancel().catch(() => {});
            return false;
          }
        }
      } finally {
        reader.releaseLock();
      }
    };
    const attr = (line: string, name: string): string | undefined => {
      const found = new RegExp(`(?:^|,)\\s*${name}=(?:"([^"]*)"|([^,]*))`, 'i').exec(line);
      return (found?.[1] ?? found?.[2])?.trim();
    };
    const warmMediaPlaylist = async (playlistUrl: string, text: string, atSec: number): Promise<boolean> => {
      if (/^#EXT-X-BYTERANGE:/im.test(text)) return false;
      const lines = text.split(/\r?\n/).map(line => line.trim());
      const segments: { url: string; start: number; end: number; key?: string }[] = [];
      let elapsed = 0;
      let duration: number | null = null;
      let activeKey: string | undefined;
      let initMap: string | undefined;
      for (const line of lines) {
        if (/^#EXT-X-MAP:/i.test(line)) {
          const uri = attr(line.slice(line.indexOf(':') + 1), 'URI');
          if (uri) initMap = new URL(uri, playlistUrl).toString();
        } else if (/^#EXT-X-KEY:/i.test(line)) {
          const method = attr(line.slice(line.indexOf(':') + 1), 'METHOD');
          const uri = attr(line.slice(line.indexOf(':') + 1), 'URI');
          activeKey = method && method.toUpperCase() !== 'NONE' && uri
            ? new URL(uri, playlistUrl).toString()
            : undefined;
        } else if (/^#EXTINF:/i.test(line)) {
          const seconds = Number.parseFloat(line.slice(line.indexOf(':') + 1));
          duration = Number.isFinite(seconds) && seconds > 0 ? seconds : null;
        } else if (line && !line.startsWith('#') && duration !== null) {
          segments.push({
            url: new URL(line, playlistUrl).toString(),
            start: elapsed,
            end: elapsed + duration,
            ...(activeKey ? { key: activeKey } : {}),
          });
          elapsed += duration;
          duration = null;
        }
      }
      const target = segments.find(segment => atSec >= segment.start && atSec < segment.end) ??
        (atSec >= 0 && atSec < 1 ? segments[0] : undefined);
      if (!target) return false;
      const urls = [...new Set([target.url, target.key, initMap].filter((url): url is string => Boolean(url)))];
      const results = await Promise.all(urls.map(cacheAsset));
      return results.length > 0 && results[0] === true;
    };

    try {
      const root = await fetchText(rootUrl);
      if (!root) return false;
      const rootManifest = root.text.trimStart();
      if (!rootManifest.startsWith('#EXTM3U') ||
          hlsHevcDefinitelyUnsupported(rootManifest, mime => this.supportsHlsMimeType(mime))) {
        return false;
      }
      const lines = rootManifest.split(/\r?\n/).map(line => line.trim());
      const variants: { url: string; height: number; bandwidth: number }[] = [];
      const audio: { url: string; lang: string; isDefault: boolean }[] = [];
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (/^#EXT-X-STREAM-INF:/i.test(line)) {
          const ref = lines.slice(index + 1).find(candidate => candidate && !candidate.startsWith('#'));
          if (!ref) continue;
          const resolution = /RESOLUTION=\d+x(\d+)/i.exec(line)?.[1];
          variants.push({
            url: new URL(ref, root.url).toString(),
            height: Number(resolution) || 0,
            bandwidth: Number(attr(line.slice(line.indexOf(':') + 1), 'BANDWIDTH')) || Number.MAX_SAFE_INTEGER,
          });
        } else if (/^#EXT-X-MEDIA:/i.test(line) && /TYPE=AUDIO/i.test(line)) {
          const ref = attr(line.slice(line.indexOf(':') + 1), 'URI');
          if (ref) audio.push({
            url: new URL(ref, root.url).toString(),
            lang: attr(line.slice(line.indexOf(':') + 1), 'LANGUAGE') ?? attr(line.slice(line.indexOf(':') + 1), 'NAME') ?? 'und',
            isDefault: /(?:^|,)\s*DEFAULT=YES(?:,|$)/i.test(line.slice(line.indexOf(':') + 1)),
          });
        }
      }
      let videoPlaylist = root;
      if (variants.length) {
        // Auto starts conservatively; warm the lowest advertised rendition so
        // the first frame after a promotion does not wait on a cold fragment.
        variants.sort((a, b) => a.bandwidth - b.bandwidth || a.height - b.height);
        videoPlaylist = await fetchText(variants[0].url) ?? root;
      }
      const targetTime = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
      const matchingAudio = preferredLang
        ? audio.find(track => matchScore(preferredLang, track.lang) >= 0)
        : undefined;
      const hasTaggedAudio = audio.some(track => canonLang(track.lang) !== 'und');
      if (preferredLang && hasTaggedAudio && !matchingAudio) return false;
      const defaultAudio = matchingAudio ?? audio.find(track => track.isDefault) ?? audio[0];
      const audioTask = defaultAudio
        ? fetchText(defaultAudio.url).then(audioPlaylist => audioPlaylist
          ? warmMediaPlaylist(audioPlaylist.url, audioPlaylist.text, targetTime)
          : false)
        : Promise.resolve(true);
      const [videoReady, audioReady] = await Promise.all([
        warmMediaPlaylist(videoPlaylist.url, videoPlaylist.text, targetTime),
        audioTask,
      ]);
      return videoReady && audioReady;
    } catch {
      // Network/cache warming is opportunistic; it must never block or fail the
      // active source. The caller proceeds after the bounded timeout.
      return false;
    } finally {
      clearTimeout(deadline);
    }
  }

  /** Verify a promising unverified candidate off-stream before it can replace playback. */
  private preflightLateSourceUpgrade(option: SourceOption, preferredLang: string | null): void {
    const probeSeq = ++this.lateSourceUpgradeProbeSeq;
    const resolveGeneration = this.resolveGeneration;
    const episodeGeneration = this.episodeGeneration;
    const key = this.lateSourceUpgradeKey(option);
    this.lateSourceUpgradeProbeInFlight = true;
    this.lateSourceUpgradePending = false;
    this.attemptPulseAt = Date.now();

    const stillCurrent = () => !this.destroyed &&
      this.lateSourceUpgradeProbeSeq === probeSeq &&
      this.resolveGeneration === resolveGeneration &&
      this.episodeGeneration === episodeGeneration;
    const stillListed = () => this.sources.some(source =>
      source.id === option.id && source.url === option.url &&
      (!option.fingerprint || source.fingerprint === option.fingerprint),
    );
    const deferRetry = () => {
      this.lateSourceUpgradeProbeRetryAfter.set(key, Date.now() + LATE_SOURCE_UPGRADE_RETRY_MS);
      this.scheduleLateSourceUpgradeRetry();
      // Let another eligible, higher-than-current source try now; this row will
      // become eligible again when its cooldown expires.
      this.lateSourceUpgradePending = true;
    };

    void this.probeCandidateViaFetch(
      option,
      preferredLang && canonLang(preferredLang) !== 'und' ? canonLang(preferredLang) : null,
      new AbortController().signal,
      3_500,
      true,
    ).then(result => {
      if (!stillCurrent()) return;
      if (!stillListed() || this.isCandidateFailed(option)) {
        this.lateSourceUpgradePending = true;
        return;
      }
      if (result.ok && !option.animeUnverified) {
        this.lateSourceUpgradeProbeRetryAfter.delete(key);
        if (this.lateSourceUpgradeProbeRetryAfter.size === 0) this.clearLateSourceUpgradeRetryTimer();
        this.markSourceLivenessVerified(option);
        this.lateSourceUpgradePending = true;
      } else if (result.loadFailed) {
        this.lateSourceUpgradeProbeRetryAfter.delete(key);
        if (this.lateSourceUpgradeProbeRetryAfter.size === 0) this.clearLateSourceUpgradeRetryTimer();
        this.markCandidateFailed(option);
        this.emit('sourcesUpdated', this.sources);
        this.lateSourceUpgradePending = true;
      } else {
        // A timeout or language mismatch is inconclusive, not proof of death.
        // Keep the current source and retry after a cooldown if new evidence arrives.
        deferRetry();
      }
    }).catch(() => {
      if (stillCurrent()) deferRetry();
    }).finally(() => {
      if (!stillCurrent()) return;
      this.lateSourceUpgradeProbeInFlight = false;
      if (this.lateSourceUpgradePending) {
        this.lateSourceUpgradePending = false;
        this.maybeUpgradeToBetterLateSource();
      }
    });
  }

  /** Poll bounded wave snapshots without interrupting the current stream. Modern
   * resolvers also expose partial additions from sources already in the list.
   * A single coalesced retry covers providers that finished empty; if the wave
   * becomes unavailable, at most one fresh discovery is attempted. */
  private scheduleLateSourceHydration(resolveOption: (opt: SourceOption) => SourceOption, partialUpdates = false, allowFallback = true): void {
    const token = ++this.lateHydrationToken;
    const cfg = this.input.config;
    // Poll early so sources that miss the shortened first-wave join still reach
    // the picker promptly. The server memoizes unchanged waves (10 s TTL,
    // revision-tagged) and coalesces concurrent requests, so this earlier first
    // check does not rebuild the same wave for every viewer.
    const delays = partialUpdates ? [350, 700, 1_100, 1_600, 2_400, 3_600, 5_500, 7_500] : [400, 1_000, 2_000];
    let lastFailed = false;
    const run = async (attempt: number): Promise<void> => {
      if (token !== this.lateHydrationToken || this.destroyed) return;
      const known = new Set(this.sources.map((source) => source.sourceId).filter(Boolean));
      const missing = this.pendingSourceGroups.filter((id) => !known.has(id));
      const fallback = attempt >= delays.length;
      if ((!partialUpdates && !missing.length) || (fallback && (!partialUpdates || !allowFallback || !lastFailed))) return;
      if (!fallback) await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      if (token !== this.lateHydrationToken || this.destroyed) return;
      try {
        const url = new URL(cfg.api || '/api/v1/playback', window.location.href);
        const mediaType = cfg.mediaType || (cfg.anilist ? 'tv' : 'movie');
        url.searchParams.set('type', mediaType);
        url.searchParams.set('tmdb', String(cfg.tmdb));
        if (cfg.anilist) url.searchParams.set('anilist', String(cfg.anilist));
        if (cfg.anilistEpisode !== undefined) url.searchParams.set('anilistEpisode', String(cfg.anilistEpisode));
        if (mediaType === 'tv') {
          url.searchParams.set('s', String(cfg.season ?? 1));
          url.searchParams.set('e', String(cfg.episode ?? 1));
        }
        if (!fallback) {
          url.searchParams.set('late', '1');
          if (partialUpdates && attempt >= 2) url.searchParams.set('retryMissing', '1');
        }
        else url.searchParams.delete('late');
        if (cfg.source) url.searchParams.set('source', String(cfg.source));
        if (this.desiredAudioLang) url.searchParams.set('lang', this.desiredAudioLang);
        if (cfg.nonce) url.searchParams.set('nonce', String(cfg.nonce));
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (cfg.pltoken) headers['X-Playback-Token'] = String(cfg.pltoken);
        if (cfg.pltoken && cfg.nonce && typeof globalThis.crypto?.subtle?.decrypt === 'function') {
          headers['X-Elfura-Envelope'] = '1';
        }
        const res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(fallback ? 20_000 : 10_000) });
        // An early late-join can legitimately be empty (404), or a resolver can
        // be temporarily unavailable. Keep the bounded retries instead of
        // permanently dropping slower sources after the first miss.
        if (!res.ok) { lastFailed = true; if (!fallback) void run(attempt + 1); return; }
        lastFailed = false;
        const raw = (await res.json()) as { s?: number; p?: string; sources?: SourceOption[]; pendingSources?: string[]; waveUpdates?: boolean };
        const payload = raw?.s === 1 && typeof raw.p === 'string' && cfg.pltoken && cfg.nonce
          ? await openSealedEnvelope<{ sources?: SourceOption[]; pendingSources?: string[]; waveUpdates?: boolean }>(raw.p, String(cfg.pltoken), String(cfg.nonce))
          : raw;
        if (token !== this.lateHydrationToken || this.destroyed) return;
        if (!payload || !Array.isArray(payload.sources)) throw new Error('invalid late wave');
        const ids = new Set(this.sources.map((source) => source.id));
        const fingerprints = new Set(this.sources.map((source) => source.fingerprint).filter(Boolean));
        let added = 0;
        // Evidence merges (same fingerprint, richer metadata) refresh UI lists,
        // but they must never blindly re-fire the language auto-switch: every
        // poll re-announces known fingerprints, so treating merges as "new" used
        // to restart the Hindi probe cycle on every late poll — tearing down the
        // playing engine and resurfacing the failure toast, forever. A merge may
        // only re-fire the switch when it is what MADE the lane carry the
        // requested language for the first time (e.g. the second wave measured
        // availableAudioLangs on a lane that used to be an unverified multi).
        let pushed = 0;
        const pushedOptions: SourceOption[] = [];
        let languageEvidenceArrived = false;
        const wantedLang = this.desiredAudioLang;
        const carriesWanted = (source: SourceOption): boolean =>
          !!wantedLang && (
            sourceHasMeasuredLanguageMatch(source, wantedLang) ||
            (source.audioTracks ?? []).some((track) => matchScore(wantedLang, track.lang) >= 0)
          );
        for (const incoming of payload.sources ?? []) {
          if (!incoming?.url) continue;
          // Same-fingerprint metadata upgrades are source ingress too: normalize
          // them before merge, not only when appending a brand-new option.
          const candidate = resolveOption(incoming);
          if (candidate.fingerprint && this.failedFingerprints.has(candidate.fingerprint)) continue;
          if (candidate.fingerprint && fingerprints.has(candidate.fingerprint)) {
            const existing = this.sources.find(source => source.fingerprint === candidate.fingerprint);
            if (existing) {
              const before = carriesWanted(existing);
              if (this.mergeSourceEvidence(existing, candidate)) {
                added += 1;
                if (!before && carriesWanted(existing)) languageEvidenceArrived = true;
              }
            }
            continue;
          }
          if (!candidate.fingerprint && this.failedSourceIds.has(candidate.id)) continue;
          let id = candidate.id;
          let n = 0;
          while (ids.has(id)) id = `${candidate.id}:late-${++n}`;
          const option = { ...candidate, id };
          ids.add(option.id);
          if (option.fingerprint) fingerprints.add(option.fingerprint);
          this.sources.push(option);
          added += 1;
          pushed += 1;
          pushedOptions.push(option);
        }
        this.pendingSourceGroups = (payload.pendingSources ?? []).filter((id) => typeof id === 'string');
        if (added) {
          // Late source versions can add languages as well as servers.
          const native = this.audioTracks.filter(t => t.kind === 'native' && typeof t.ref === 'number')
            .map(t => ({ id: t.ref as number, lang: t.lang, label: t.label, default: t.default }));
          this.mergeNativeAudio(native);
          // Re-rank without emitting 'sources' — that event resets the control
          // surface, and playback must not be disturbed by a list refresh.
          this.sortSourcesForDisplay(this.automaticSourcePriorityLanguage());
          this.emit('sourcesUpdated', this.sources);
          this.scheduleSourceMetadataHydration();
        }
        // The desired language may only auto-switch when a new carrier candidate
        // was pushed, or when merged evidence just made a lane carry the
        // requested language for the first time. Bare re-announcements of known
        // fingerprints must not re-fire the switch.
        const wanted = this.desiredAudioLang;
        if (pushed > 0 || languageEvidenceArrived) {
          if (wanted && wanted !== 'und') {
            // Provider reports are not evidence that a new source carries this
            // language; only measured tracks/sidecars may start an auto search.
            const currentMatches = (
              ((this.currentAudio?.kind === 'native' || this.currentAudio?.kind === 'external' || this.currentAudio?.kind === 'source') &&
                matchScore(wanted, this.currentAudio.lang) >= 0) ||
              (!!this.currentSource && !this.currentSource.multiAudio &&
                matchScore(wanted, sourceSingleAudioLang(this.currentSource)) >= 0));
            if (!currentMatches && this.sources.some(s =>
                carriesWanted(s) ||
                // A multi-audio lane is always a language carrier candidate; the
                // engine probe verifies it before the switch is announced.
                s.multiAudio)) {
              // New measured/sidecar evidence is exactly the case the dead-end
              // comment allows to retry: re-arm the breaker for this call only.
              this.languageSearchDeadended = false;
              void this.setInitialAudioPreference(wanted);
            }
          }
        }
        // A lane that arrives late can be exactly what an exhausted startup was
        // waiting for. When nothing is currently playable — playback never began,
        // or every lane failed and recovery found nothing — an arrival must be
        // played, not merely appended to the picker. A live attempt or a manual
        // pick is never displaced by a background poll.
        if (pushedOptions.length && !this.destroyed) {
          const active = this.currentSource;
          const nothingPlaying = !!this.video && this.video.readyState < 2 &&
            (!active || this.isCandidateFailed(active)) &&
            !this.manualSourceGroup &&
            !this.activeProbe &&
            !this.exhaustedRecoveryInFlight;
          if (nothingPlaying) {
            const rankedPushedOptions = [...pushedOptions]
              .filter(option => !this.isCandidateFailed(option))
              .sort((a, b) => this.compareSourcePriority(a, b, this.desiredAudioLang));
            const next = rankedPushedOptions[0];
            if (next) {
              this.attemptPulseAt = Date.now();
              void this.activateSourceOption(next, false);
            }
          }
        }
        // Compare the active lane against all newly available evidence. This
        // also retries a previously deferred upgrade after a language probe or
        // startup load has settled.
        this.maybeUpgradeToBetterLateSource();
        if (fallback) {
          if (payload.waveUpdates) this.scheduleLateSourceHydration(resolveOption, true, false);
        } else if (partialUpdates || this.pendingSourceGroups.length) void run(attempt + 1);
      } catch {
        lastFailed = true;
        if (!fallback) void run(attempt + 1);
      }
    };
    void run(0);
  }

  private isCandidateFailed(opt: SourceOption): boolean {
    if (this.failedSourceIds.has(opt.id)) return true;
    if (opt.fingerprint && this.failedFingerprints.has(opt.fingerprint)) return true;
    return false;
  }

  private markCandidateFailed(opt: SourceOption): void {
    this.failedSourceIds.add(opt.id);
    if (opt.fingerprint) this.failedFingerprints.add(opt.fingerprint);
  }

  /**
   * The stream must confirm its duration against the title before the viewer
   * sees any of it. The backend never returns a measured mismatch, but an
   * unmeasured wrong-content lane can still reach playback — the moment the
   * media element reports a finite length that disagrees with the title
   * runtime (same tolerances as the backend guard), the source is failed and
   * the player failovers instead of playing the wrong video. Live streams
   * report Infinity (skipped); an unknown title runtime cannot be checked.
   */
  private confirmLoadedDurationMatchesTitle(v: HTMLMediaElement): void {
    if (this.destroyed || this.durationGateSettled || !this.currentSource) return;
    // Past the opening seconds the viewer is already watching: a late-arriving
    // runtime or duration must never cut a running stream mid-play. Settle and
    // stop judging this load — the wrong-content rejection happens at t≈0.
    if (typeof v.currentTime === 'number' && v.currentTime > 10) {
      this.durationGateSettled = true;
      return;
    }
    const expectedMin = this.mediaInfo?.runtime;
    if (typeof expectedMin !== 'number' || !Number.isFinite(expectedMin) || expectedMin <= 0) return;
    const actual = v.duration;
    if (!Number.isFinite(actual) || actual <= 0) return; // live edge or not reported yet
    const type = this.mediaInfo?.type === 'tv' ? 'tv' : 'movie';
    const expectedSec = expectedMin * 60;
    const toleranceSec = playbackDurationToleranceSec(type, expectedSec);
    if (Math.abs(actual - expectedSec) <= toleranceSec) {
      this.durationGateSettled = true; // confirmed — stop re-checking this load
      return;
    }
    this.durationGateSettled = true;
    const source = this.currentSource;
    console.warn(
      `[elfura-player] duration mismatch: ${source.sourceId} reports ${Math.round(actual / 60)}min, ` +
      `title expects ${expectedMin}min ±${Math.round(toleranceSec / 60)}min — rejecting source, wrong content never plays`,
    );
    this.markCandidateFailed(source);
    queueMicrotask(() => {
      if (!this.destroyed && this.currentSource?.id === source.id) this.failover();
    });
  }

  /**
   * Playback responses use root-relative `/api/v1/stream` tickets.
   * When an SDK consumer resolves through an absolute cross-origin `api` URL,
   * those tickets belong to that API origin, not to the site hosting the player.
   */
  /**
   * Fetch title artwork alone (TMDB only) and publish it as soon as it lands.
   * Failure is silent: the playback response carries the same fields later.
   */
  private async prefetchArtwork(): Promise<void> {
    const cfg = this.input.config;
    if (!cfg.tmdb || cfg.src) return;
    const mediaType = cfg.mediaType || (cfg.anilist ? 'tv' : 'movie');
    const tmdbId = String(cfg.tmdb);
    const season = mediaType === 'tv' ? cfg.season ?? 1 : undefined;
    const episode = mediaType === 'tv' ? cfg.episode ?? 1 : undefined;
    try {
      const base = new URL(cfg.api || '/api/v1/playback', window.location.href);
      const artUrl = new URL('/api/v1/art', base);
      artUrl.searchParams.set('type', mediaType);
      artUrl.searchParams.set('tmdb', tmdbId);
      if (mediaType === 'tv') {
        artUrl.searchParams.set('s', String(season));
        artUrl.searchParams.set('e', String(episode));
      }
      const res = await fetch(artUrl.toString(), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
      });
      if (this.destroyed || !res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        media?: {
          type?: 'movie' | 'tv';
          tmdbId?: string;
          season?: number;
          episode?: number;
          title?: string;
          year?: string;
          certification?: string;
          runtime?: number | null;
          logo?: string | null;
          backdrop?: string | null;
          poster?: string | null;
        };
      };
      if (this.destroyed || !data?.ok || !data.media) return;
      const art = data.media;
      const currentType = cfg.mediaType || (cfg.anilist ? 'tv' : 'movie');
      if (
        String(cfg.tmdb) !== tmdbId ||
        currentType !== mediaType ||
        (season !== undefined && (cfg.season ?? 1) !== season) ||
        (episode !== undefined && (cfg.episode ?? 1) !== episode) ||
        (art.tmdbId && art.tmdbId !== tmdbId) ||
        (art.type && art.type !== mediaType) ||
        (art.season !== undefined && art.season !== season) ||
        (art.episode !== undefined && art.episode !== episode)
      ) return;
      if (!art.backdrop && !art.logo && !art.title && !art.certification && !art.runtime) return;

      const artType = art.type ?? (mediaType as 'movie' | 'tv');
      const artTmdbId = art.tmdbId ?? tmdbId;
      const artSeason = art.season ?? (artType === 'tv' ? cfg.season ?? 1 : undefined);
      const artEpisode = art.episode ?? (artType === 'tv' ? cfg.episode ?? 1 : undefined);
      const current = this.mediaInfo;
      const sameTitle = current?.type === artType && current?.tmdbId === artTmdbId;
      const sameEpisode =
        sameTitle && current?.season === artSeason && current?.episode === artEpisode;
      const merged: TitleMediaInfo = {
        ...(sameTitle ? current : { type: artType, tmdbId: artTmdbId }),
        type: artType,
        tmdbId: artTmdbId,
        ...(artSeason !== undefined ? { season: artSeason } : {}),
        ...(artEpisode !== undefined ? { episode: artEpisode } : {}),
        ...(art.title && (!sameTitle || !current?.title) ? { title: art.title } : {}),
        ...(art.year && (!sameTitle || !current?.year) ? { year: art.year } : {}),
        ...(art.certification
          ? { certification: art.certification }
          : sameTitle && current?.certification
            ? { certification: current.certification }
            : {}),
        runtime:
          typeof art.runtime === 'number' && art.runtime > 0
            ? art.runtime
            : sameEpisode && current?.runtime
              ? current.runtime
              : null,
        ...(art.logo ? { logo: art.logo } : {}),
        ...(art.backdrop ? { backdrop: art.backdrop } : {}),
        ...(art.poster && (!sameTitle || !current?.poster) ? { poster: art.poster } : {}),
      };
      this.mediaInfo = merged;
      if (!cfg.poster && (art.backdrop || art.poster)) {
        cfg.poster = String(art.backdrop || art.poster);
        this.video.poster = cfg.poster;
      }
      this.emit('media', merged);
    } catch {
      /* artwork is decorative: the playback response will carry it later */
    }
  }

  /** Normalize every playback-response source at its point of ingress. */
  private resolveSourceOption(option: SourceOption): SourceOption {
    const safe = stripCatalogAudioHints(option);
    return {
      ...safe,
      url: this.resolveBackendMediaUrl(safe.url),
      audioTracks: safe.audioTracks?.map((track) => ({
        ...track,
        url: this.resolveBackendMediaUrl(track.url),
      })),
      subtitles: safe.subtitles?.map((track) => ({
        ...track,
        url: this.resolveBackendMediaUrl(track.url),
      })),
    };
  }

  private resolveBackendMediaUrl(rawUrl: string): string {
    if (!/^\/(?!\/)/.test(rawUrl.trim())) return rawUrl;
    try {
      const apiUrl = new URL(this.input.config.api || '/api/v1/playback', window.location.href);
      return new URL(rawUrl, apiUrl).toString();
    } catch {
      return rawUrl;
    }
  }

  private canPreProbeViaFetch(opt: SourceOption): boolean {
    if (typeof fetch !== 'function') return false;
    try {
      const base = new URL(window.location.href);
      const target = new URL(opt.url, base);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
      return target.origin === base.origin || this.isBackendOwnedUrl(target.toString());
    } catch {
      return false;
    }
  }

  /** Cross-origin HLS can still be prewarmed when its manifest permits CORS; no backend token is sent there. */
  private canPrewarmSourceSwitch(opt: SourceOption): boolean {
    if (typeof fetch !== 'function') return false;
    try {
      const target = new URL(opt.url, window.location.href);
      return target.protocol === 'http:' || target.protocol === 'https:';
    } catch {
      return false;
    }
  }

  private isBackendOwnedUrl(rawUrl: string): boolean {
    try {
      const base = new URL(window.location.href);
      const target = new URL(rawUrl, base);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
      if (target.origin === base.origin) return true;
      const apiOrigin = this.input.config.api
        ? new URL(this.input.config.api, base).origin
        : base.origin;
      return target.origin === apiOrigin;
    } catch {
      return false;
    }
  }

  /**
   * Probe the engine that will actually play the stream. hls.js/dash.js use
   * MediaSource; `canPlayType` is only authoritative for native playback and
   * must not override an MSE rejection (which caused hls.js to reject hvc1).
   * Unknown capability stays eligible.
   */
  private supportsMimeType(mime: string, engine: 'mse' | 'native' = 'mse'): boolean {
    try {
      if (engine === 'native') {
        return typeof this.video.canPlayType === 'function'
          ? Boolean(this.video.canPlayType(mime))
          : true;
      }
      const globals = globalThis as unknown as {
        MediaSource?: { isTypeSupported?: (t: string) => boolean };
        ManagedMediaSource?: { isTypeSupported?: (t: string) => boolean };
        WebKitMediaSource?: { isTypeSupported?: (t: string) => boolean };
      };
      // hls.js prefers standard MSE, then ManagedMediaSource when standard MSE
      // is absent, then WebKitMediaSource. Match that same capability surface.
      const ms = globals.MediaSource ?? globals.ManagedMediaSource ?? globals.WebKitMediaSource;
      if (ms && typeof ms.isTypeSupported === 'function') return ms.isTypeSupported(mime);
    } catch {
      /* capability APIs can be absent or throw; preserve the candidate */
      return true;
    }
    return true;
  }

  private supportsHlsMimeType(mime: string): boolean {
    const Hls = this.HlsClass;
    const nativeHlsOnly = Hls && !Hls.isSupported() &&
      typeof this.video.canPlayType === 'function' &&
      Boolean(this.video.canPlayType('application/vnd.apple.mpegurl'));
    return this.supportsMimeType(mime, nativeHlsOnly ? 'native' : 'mse');
  }

  private supportsHevc(codecSet: string): boolean {
    const key = codecSet.trim().toLowerCase();
    if (!key) return true;
    const cached = this.codecSupportCache.get(key);
    if (cached !== undefined) return cached;
    const mimes = hlsHevcCodecMimeTypes(codecSet);
    const supported = !mimes || mimes.every(mime => this.supportsMimeType(mime, 'mse'));
    this.codecSupportCache.set(key, supported);
    return supported;
  }

  private dashHasDefinitelyUnsupportedHevc(manifest: string): boolean {
    // Test exact advertised codecs against MSE; `canPlayType` is unrelated to
    // the SourceBuffers that dash.js creates.
    return dashHevcDefinitelyUnsupported(manifest, mime => this.supportsMimeType(mime, 'mse'));
  }

  /** Highest measured rendition or explicitly labelled fixed quality; auto/unknown has no rank. */
  private qualityRank(opt: SourceOption): number {
    if (opt.qualityLabelsUnreliable) return 0;
    const heights = (opt.qualityLadder ?? []).filter((height) => Number.isFinite(height) && height > 0);
    if (heights.length) return Math.max(...heights);
    const label = (opt.quality || '').trim().toLowerCase();
    if (!label || label === 'auto') return 0;
    if (label.includes('8k') || label.includes('4320')) return 4320;
    if (label.includes('4k') || label.includes('2160')) return 2160;
    for (const height of [1440, 1080, 960, 720, 576, 540, 480, 360, 240]) {
      if (label.includes(String(height))) return height;
    }
    return 0;
  }

  /** A source capped at 480p is a final fallback within its measured ladder class. */
  private is480pOption(opt: SourceOption): boolean {
    return !opt.qualityLabelsUnreliable && this.qualityRank(opt) === 480;
  }

  /** Prefer a learned healthy alternative over a backend primary that often stalls. */
  private chooseInitialSource(primary?: SourceOption | null, preferredLang?: string | null): SourceOption | null {
    const selected = primary ?? this.sources[0] ?? null;
    if (!selected || this.input?.config?.source || !this.isSourceBufferingProne(selected.sourceId)) return selected;
    return this.sources.find(candidate =>
      candidate.id !== selected.id &&
      !this.isCandidateFailed(candidate) &&
      !candidate.livenessUnverified && !candidate.animeUnverified && candidate.runtimeMatch !== false &&
      !this.isSourceBufferingProne(candidate.sourceId) &&
      this.compareSourcePriority(candidate, selected, preferredLang) < 0,
    ) ?? selected;
  }

  /**
   * Reconcile the server primary against the complete first-wave list. Start on
   * the highest-ranked candidate whose liveness/runtime tier is ready; only use
   * unverified rows when no ready fallback exists. An explicit source URL keeps
   * its requested provider family.
   */
  private chooseBestStartupSource(primary?: SourceOption | null, preferredLang?: string | null): SourceOption | null {
    if (this.input?.config?.source) {
      return primary ?? this.sources.find(source => source.sourceId === this.input.config.source) ?? this.sources[0] ?? null;
    }
    const candidates = [...this.sources];
    if (primary && !candidates.some(source => source.id === primary.id || source.url === primary.url)) {
      candidates.push(primary);
    }
    const notFailed = candidates.filter(source => !this.isCandidateFailed(source));
    const ready = notFailed.filter(source =>
      !source.livenessUnverified && !source.animeUnverified && source.runtimeMatch !== false,
    );
    const pool = ready.length ? ready : notFailed;
    pool.sort((a, b) => this.compareSourcePriority(a, b, preferredLang));
    return pool[0] ?? primary ?? this.sources[0] ?? null;
  }

  /** User language orders options only after the hard capability hierarchy. */
  private sourceLanguagePreferenceTier(opt: SourceOption, preferredLang?: string | null): number {
    if (!preferredLang || canonLang(preferredLang) === 'und') return 0;
    const wanted = canonLang(preferredLang);
    if (opt.id === this.currentSource?.id && this.currentAudio && !this.currentAudio.reported &&
        matchScore(wanted, this.currentAudio.lang) >= 0) return 0;
    // Report-only metadata is not reliable enough to steer automatic startup
    // or source promotion. It remains visible as a hint, not a ranking win.
    return this.selectedLanguageTier(opt, wanted) === 0 ? 0 : 1;
  }

  private selectedLanguageTier(opt: SourceOption, preferredLang: string | null): number {
    const lang = preferredLang ? canonLang(preferredLang) : 'und';
    if (!lang || lang === 'und') return 0;
    const measuredMatch = sourceHasMeasuredLanguageMatch(opt, lang) ||
      (opt.audioTracks ?? []).some((track) => matchScore(lang, track.lang) >= 0);
    if (measuredMatch) return 0;
    if (sourceHasReportedLanguageMatch(opt, lang)) return 1;
    return 2;
  }

  /** Resolve legacy quality/language tiebreakers after the hard capability bucket. */
  private compareWithinSourcePriorityTier(a: SourceOption, b: SourceOption): number {
    const adaptiveDiff = Number(sourceHasRealQualityLadder(b)) - Number(sourceHasRealQualityLadder(a));
    if (adaptiveDiff) return adaptiveDiff;

    const lowResolutionDiff = Number(this.is480pOption(a)) - Number(this.is480pOption(b));
    if (lowResolutionDiff) return lowResolutionDiff;

    const qualityDiff = this.qualityRank(b) - this.qualityRank(a);
    if (qualityDiff) return qualityDiff;

    const evidenceDiff = Number(sourceHasMeasuredQuality(b)) - Number(sourceHasMeasuredQuality(a));
    if (evidenceDiff) return evidenceDiff;

    const qualityChoicesDiff = sourceMeasuredQualityHeights(b).length - sourceMeasuredQualityHeights(a).length;
    if (qualityChoicesDiff) return qualityChoicesDiff;

    return sourceMeasuredLanguageCodes(b).length - sourceMeasuredLanguageCodes(a).length;
  }

  private compareSourcePriority(a: SourceOption, b: SourceOption, preferredLang?: string | null): number {
    // Capability classes are the hard order: failed/runtime/liveness status,
    // language, quality, and source-specific preferences cannot promote a lower
    // class. Only measured language evidence may break an automatic language
    // tie; report-only claims cannot lift a fixed/unknown-quality row. Tier 5 is
    // a measured multi-quality ladder without measured audio; tier 7 includes
    // every advertised or measured 4K-capable source.
    const hierarchyDiff = sourcePriorityTier(a) - sourcePriorityTier(b);
    if (hierarchyDiff) return hierarchyDiff;

    const failedDiff = Number(this.isCandidateFailed(a)) - Number(this.isCandidateFailed(b));
    if (failedDiff) return failedDiff;

    // Never promote a known wrong-runtime stream over a correctly-timed source
    // within the same capability class.
    const runtimeDiff = Number(a.runtimeMatch === false) - Number(b.runtimeMatch === false);
    if (runtimeDiff) return runtimeDiff;

    const unverifiedDiff = Number(Boolean(a.livenessUnverified || a.animeUnverified)) -
      Number(Boolean(b.livenessUnverified || b.animeUnverified));
    if (unverifiedDiff) return unverifiedDiff;

    const lowResolutionDiff = Number(this.is480pOption(a)) - Number(this.is480pOption(b));
    if (lowResolutionDiff) return lowResolutionDiff;

    const lang = canonLang(preferredLang ?? this.desiredAudioLang ?? this.currentAudio?.lang ?? '');
    const languageTierA = this.sourceLanguagePreferenceTier(a, lang);
    const languageTierB = this.sourceLanguagePreferenceTier(b, lang);
    const tierDiff = languageTierA - languageTierB;
    if (tierDiff) return tierDiff;
    const bufferingDiff = Number(this.isSourceBufferingProne(a.sourceId)) -
      Number(this.isSourceBufferingProne(b.sourceId));
    if (bufferingDiff) return bufferingDiff;
    const capabilityDiff = this.compareWithinSourcePriorityTier(a, b);
    if (capabilityDiff) return capabilityDiff;

    // Equal measured capability: the higher-bandwidth rendition first. The
    // hierarchy above is untouched; this only orders otherwise-tied rows
    // (max manifest bitrate, high to low) for quality-seeking viewers.
    const bitrateA = typeof a.maxBitrate === 'number' && a.maxBitrate > 0 ? a.maxBitrate : -1;
    const bitrateB = typeof b.maxBitrate === 'number' && b.maxBitrate > 0 ? b.maxBitrate : -1;
    const bitrateDiff = bitrateB - bitrateA;
    if (bitrateDiff) return bitrateDiff;

    // Source identity is only a final media-priority tie-break. Keep Source 1
    // behind other eligible lanes even when no language preference is active.
    const sourceOneDiff = Number(a.sourceId === 'source-1') - Number(b.sourceId === 'source-1');
    if (sourceOneDiff) return sourceOneDiff;

    const currentDiff = Number(b.id === this.currentSource?.id) - Number(a.id === this.currentSource?.id);
    if (currentDiff) return currentDiff;
    const animeDiff = Number(Boolean(b.animePriority)) - Number(Boolean(a.animePriority));
    if (animeDiff) return animeDiff;
    const bytesA = typeof a.measuredBytes === 'number' && a.measuredBytes > 0 ? a.measuredBytes : -1;
    const bytesB = typeof b.measuredBytes === 'number' && b.measuredBytes > 0 ? b.measuredBytes : -1;
    const sizeDiff = bytesB - bytesA;
    if (sizeDiff) return sizeDiff;
    const speedDiff = this.effectiveSpeedScore(a) - this.effectiveSpeedScore(b);
    return Math.abs(speedDiff) > 4 ? speedDiff : 0;
  }

  /**
   * Fetch and inspect a candidate manifest through the same-origin relay.
   * Normal selection probes also measure latency, verify child playlists, and
   * record evidence; `applyMetadata=false` returns a metadata-only snapshot
   * without mutating player state or fetching child playlists.
   */
  private async probeCandidateViaFetch(
    opt: SourceOption,
    targetLang: string | null,
    signal: AbortSignal,
    timeoutMs = 3200,
    applyMetadata = true,
    allowReportedSourceChoice = false,
  ): Promise<{
    ok: boolean;
    loadFailed: boolean;
    rttMs: number;
    languageRejected?: boolean;
    metadata?: SourceManifestMetadata;
  }> {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;

    const cfg = this.input.config;
    const headers: Record<string, string> = {};
    if (cfg.pltoken) headers['X-Playback-Token'] = String(cfg.pltoken);

    const resolvedUrl = new URL(this.decorate(opt.url), window.location.href).toString();
    const isBackendTicket = /\/api\/v1\/stream(?:[/?#]|$)/.test(resolvedUrl);
    const timeoutSig =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : signal;

    try {
      if (opt.type === 'mp4') {
        const res = await fetch(resolvedUrl, {
          method: 'GET',
          headers: { ...headers, Range: 'bytes=0-1023' },
          signal: timeoutSig,
        });
        const ok = res.ok || res.status === 206;
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        const rtt = nowMs();
        if (!ok) return { ok: false, loadFailed: true, rttMs: rtt };
        if (applyMetadata) this.recordMeasuredLatency(opt, rtt);
        if (targetLang && targetLang !== 'und') {
          const matches =
            sourceHasMeasuredLanguageMatch(opt, targetLang) ||
            (opt.audioTracks ?? []).some((track) => matchScore(targetLang, track.lang) >= 0) ||
            !!opt.multiAudio ||
            (allowReportedSourceChoice && sourceHasReportedLanguageMatch(opt, targetLang));
          if (!matches) return { ok: false, loadFailed: false, rttMs: rtt, languageRejected: true };
        }
        return { ok: true, loadFailed: false, rttMs: rtt };
      }

      const res = await fetch(resolvedUrl, { headers, signal: timeoutSig });
      if (!res.ok) return { ok: false, loadFailed: true, rttMs: nowMs() };
      const text = await res.text();
      const rtt = nowMs();
      const lead = text.trimStart();

      if (opt.type === 'dash' || lead.includes('<MPD')) {
        if (!lead.includes('<MPD')) return { ok: false, loadFailed: true, rttMs: rtt };
        if (applyMetadata && this.dashHasDefinitelyUnsupportedHevc(text)) return { ok: false, loadFailed: true, rttMs: rtt };
        const metadata = extractDashManifestMetadata(text);
        if (applyMetadata) {
          const changed = this.recordSourceManifestMetadata(opt, metadata);
          this.recordMeasuredLatency(opt, rtt);
          if (changed && this.sources.some(source => source.id === opt.id &&
              (!opt.fingerprint || source.fingerprint === opt.fingerprint))) {
            this.emit('sourcesUpdated', this.sources);
          }
        }
        return { ok: true, loadFailed: false, rttMs: rtt, metadata };
      }

      if (!lead.startsWith('#EXTM3U')) {
        return { ok: false, loadFailed: true, rttMs: rtt };
      }

      const lines = text.split(/\r?\n/);
      const streamInfLines = lines.filter((l) => /^#EXT-X-STREAM-INF\b/i.test(l.trim()));

      // Check the exact advertised profile and audio/video codec set. A generic
      // HEVC profile may probe true while this stream's profile is unsupported.
      if (applyMetadata && hlsHevcDefinitelyUnsupported(text, mime => this.supportsHlsMimeType(mime))) {
        return { ok: false, loadFailed: true, rttMs: rtt };
      }

      let matchedAudioUri: string | null = null;
      const audioRenditions = extractHlsAudioRenditions(text);
      const discoveredManifestLangs = [...new Set(audioRenditions
        .map(track => track.lang)
        .filter(lang => lang !== 'und'))];
      const qualityEvidence = extractHlsQualityEvidence(text);
      const metadata: SourceManifestMetadata = {
        ...qualityEvidence,
        audioLangs: discoveredManifestLangs,
      };
      if (applyMetadata) {
        const changed = this.recordSourceManifestMetadata(opt, metadata);
        this.recordMeasuredLatency(opt, rtt);
        if (changed && this.sources.some(source => source.id === opt.id &&
            (!opt.fingerprint || source.fingerprint === opt.fingerprint))) {
          this.emit('sourcesUpdated', this.sources);
        }
      }
      const defaultAudioUri = audioRenditions.find(track => track.default && track.uri)?.uri ??
        audioRenditions.find(track => track.uri)?.uri ?? null;

      if (targetLang && targetLang !== 'und') {
        const hasSidecarMatch = (opt.audioTracks ?? []).some((a) => matchScore(targetLang, a.lang) >= 0);
        if (!hasSidecarMatch && audioRenditions.length > 0) {
          const matchingRendition = audioRenditions.find(track => matchScore(targetLang, track.lang) >= 0);
          if (matchingRendition?.uri) matchedAudioUri = matchingRendition.uri;
          const foundInManifest = !!matchingRendition;
          const hasTaggedAudio = audioRenditions.some(track => track.lang !== 'und');
          const measuredLanguageMatches = sourceHasMeasuredLanguageMatch(opt, targetLang);
          const manualReportCanSelectSingle = allowReportedSourceChoice &&
            audioRenditions.length <= 1 &&
            sourceHasReportedLanguageMatch(opt, targetLang);
          // Explicit manifest tags win. Automatic language search requires
          // measured evidence; a deliberate source-choice request may use a
          // provider report only for one otherwise-unlabelled rendition.
          if (!foundInManifest &&
              (hasTaggedAudio || (!measuredLanguageMatches && !manualReportCanSelectSingle))) {
            return { ok: false, loadFailed: false, rttMs: rtt, languageRejected: true };
          }
        }
        // No EXT-X-MEDIA language/name is inconclusive, not an explicit
        // rejection. Keep this candidate eligible for the real HLS/DASH
        // engine probe, which can discover tracks after parsing the manifest.
      }

      // Backend `/api/v1/stream` playlists were already deep-verified (including child playlists)
      // by `liveness.ts` on the server — only double-check child playlists for raw non-proxy URLs!
      if (applyMetadata && streamInfLines.length > 0 && !isBackendTicket) {
        let variantChildUri: string | null = null;
        for (let i = 0; i < lines.length; i++) {
          if (/^#EXT-X-STREAM-INF\b/i.test(lines[i].trim())) {
            for (let j = i + 1; j < lines.length; j++) {
              const candLine = lines[j].trim();
              if (!candLine) continue;
              if (!candLine.startsWith('#')) variantChildUri = candLine;
              break;
            }
            if (variantChildUri) break;
          }
        }

        const audioChildUri = matchedAudioUri || defaultAudioUri;
        const childTargets = [...new Set([variantChildUri, audioChildUri].filter((x): x is string => Boolean(x)))];
        if (childTargets.length > 0) {
          const childResults = await Promise.all(
            childTargets.map(async (targetRef) => {
              const childUrl = new URL(this.decorate(targetRef), resolvedUrl).toString();
              const childRes = await fetch(childUrl, { headers, signal: timeoutSig });
              if (!childRes.ok) return false;
              const childText = await childRes.text();
              const childLead = childText.trimStart();
              return (
                childLead.startsWith('#EXTM3U') &&
                /#EXTINF\b|#EXT-X-STREAM-INF\b|#EXT-X-MAP\b/i.test(childText)
              );
            }),
          );
          if (childResults.some((okChild) => !okChild)) {
            return { ok: false, loadFailed: true, rttMs: nowMs(), metadata };
          }
        }
      } else if (streamInfLines.length === 0 && !/#EXTINF\b|#EXT-X-MAP\b/i.test(text)) {
        return { ok: false, loadFailed: true, rttMs: rtt, metadata };
      }

      return { ok: true, loadFailed: false, rttMs: nowMs(), metadata };
    } catch {
      // A ranking timeout is not proof that a backend-verified source is dead.
      // Keep slow/mobile candidates eligible for startup fallback and language failover.
      if (signal.aborted || timeoutSig.aborted) return { ok: false, loadFailed: false, rttMs: nowMs() };
      return { ok: false, loadFailed: true, rttMs: nowMs() };
    }
  }

  /** Request an immediate, non-switching inspection of incomplete source rows. */
  discoverSourceMetadata(): void {
    this.scheduleSourceMetadataHydration(0);
  }

  /**
   * Fetch a bounded set of unmeasured HLS/DASH manifests in the background so
   * source rows learn their real audio languages and quality ladders before a
   * viewer has to activate each server. This never attaches an engine or marks
   * a candidate failed; it only stores positive manifest metadata.
   */
  private scheduleSourceMetadataHydration(delayMs = 1_200): void {
    if (this.destroyed) return;
    // Re-evaluate the current source list when the background delay expires.
    // Do not mark candidate keys as in-flight until workers actually start: an
    // immediate request from the quality/server panel must be able to expedite
    // discovery instead of being hidden behind a delayed or stale queue.
    if (delayMs > 0) {
      setTimeout(() => this.scheduleSourceMetadataHydration(0), delayMs);
      return;
    }
    const resolveGeneration = this.resolveGeneration;
    const episodeGeneration = this.episodeGeneration;
    const needsMetadata = (source: SourceOption) => {
      const measuredLanguages = [...new Set((source.availableAudioLangs ?? [])
        .map(canonLang).filter(lang => lang !== 'und' && lang !== 'mul'))];
      const hasMeasuredAudio = source.multiAudio === true
        ? measuredLanguages.length > 1
        : sourceHasMeasuredAudioLanguage(source);
      const hasMeasuredQuality = source.qualityLabelsUnreliable ||
        (source.qualityLadder ?? []).some(height => Number.isFinite(height) && height > 0);
      return !hasMeasuredAudio || !hasMeasuredQuality;
    };
    const metadataProbeKeys = this.sourceMetadataProbeKeys ?? (this.sourceMetadataProbeKeys = new Set<string>());
    const candidates = this.sources
      .filter(source =>
        source.id !== this.currentSource?.id &&
        !this.isCandidateFailed(source) &&
        (source.type === 'hls' || source.type === 'dash') &&
        needsMetadata(source) &&
        this.canPreProbeViaFetch(source),
      )
      .filter(source => !metadataProbeKeys.has(`${source.id}\n${source.url}`))
      .slice(0, 16);
    for (const source of candidates) metadataProbeKeys.add(`${source.id}\n${source.url}`);
    if (!candidates.length) return;

    const stillCurrent = () => !this.destroyed &&
      this.resolveGeneration === resolveGeneration &&
      this.episodeGeneration === episodeGeneration;
    const stillListed = (option: SourceOption) => this.sources.some(source =>
      source.id === option.id && source.url === option.url &&
      (!option.fingerprint || source.fingerprint === option.fingerprint),
    );

    void (async () => {
      let cursor = 0;
      const worker = async () => {
        while (stillCurrent() && cursor < candidates.length) {
          const option = candidates[cursor++];
          const key = `${option.id}\n${option.url}`;
          if (!stillListed(option)) {
            metadataProbeKeys.delete(key);
            continue;
          }
          try {
            const result = await this.probeCandidateViaFetch(
              option,
              null,
              new AbortController().signal,
              2_500,
              false,
            );
            if (!stillCurrent()) return;
            if (!stillListed(option)) {
              metadataProbeKeys.delete(key);
              continue;
            }
            // Metadata discovery is not a liveness decision; retain positive parsed fields.
            if (!result.metadata) {
              metadataProbeKeys.delete(key);
              continue;
            }
            if (this.recordSourceManifestMetadata(option, result.metadata)) {
              this.emit('sourcesUpdated', this.sources);
              this.maybeUpgradeToBetterLateSource();
            }
          } catch {
            // Optional metadata enrichment must never disrupt playback.
            metadataProbeKeys.delete(key);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, candidates.length) }, worker));
    })();
  }

  /**
   * Rank playback probes by the same measured capability hierarchy used for
   * automatic source selection. Higher-priority probes must settle before a
   * lower-priority success can win; language and RTT only break later ties.
   */
  private async raceCandidatesBatch(
    batch: SourceOption[],
    targetLang: string | null,
    probeTimeoutMs = 3200,
    allowReportedSourceChoice = false,
  ): Promise<{ winner: SourceOption | null; winners: SourceOption[]; failed: SourceOption[]; rejected: SourceOption[] }> {
    if (batch.length === 0) return { winner: null, winners: [], failed: [], rejected: [] };

    const controllers = batch.map(() => new AbortController());
    const failed: SourceOption[] = [];
    const rejected: SourceOption[] = [];
    const successes: { opt: SourceOption; rttMs: number }[] = [];
    let pending = batch.length;
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    return new Promise((resolve) => {
      const rankSuccesses = (): SourceOption[] => {
        if (!successes.length) return [];
        const ranked = successes.sort((a, b) =>
          this.compareSourcePriority(a.opt, b.opt, targetLang) || a.rttMs - b.rttMs,
        );
        return ranked.map((success) => success.opt);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        if (graceTimer) clearTimeout(graceTimer);
        for (const c of controllers) {
          try {
            c.abort();
          } catch {
            /* ignore */
          }
        }
        const winners = rankSuccesses();
        resolve({ winner: winners[0] ?? null, winners, failed, rejected });
      };

      batch.forEach((opt, idx) => {
        const optPriorityTier = sourcePriorityTier(opt);
        const optConfidence = Number(Boolean(opt.livenessUnverified || opt.animeUnverified));
        const optRuntimeFallback = Number(opt.runtimeMatch === false);
        void this.probeCandidateViaFetch(
          opt, targetLang, controllers[idx].signal, probeTimeoutMs, true, allowReportedSourceChoice,
        ).then((res) => {
          pending--;
          if (settled) return;

          if (res.ok) {
            successes.push({ opt, rttMs: res.rttMs });
            const hasPendingCandidate = (other: SourceOption, j: number) =>
              j !== idx &&
              !controllers[j].signal.aborted &&
              !failed.includes(other) &&
              !rejected.includes(other) &&
              !successes.some((success) => success.opt.id === other.id);
            const hasHigherClassInFlight = batch.some((other, j) => {
              if (!hasPendingCandidate(other, j)) return false;
              const otherPriorityTier = sourcePriorityTier(other);
              if (otherPriorityTier !== optPriorityTier) return otherPriorityTier < optPriorityTier;
              const otherConfidence = Number(Boolean(other.livenessUnverified || other.animeUnverified));
              if (otherConfidence !== optConfidence) return otherConfidence < optConfidence;
              const otherRuntimeFallback = Number(other.runtimeMatch === false);
              if (otherRuntimeFallback !== optRuntimeFallback) return otherRuntimeFallback < optRuntimeFallback;
              return this.sourceLanguagePreferenceTier(other, targetLang) <
                this.sourceLanguagePreferenceTier(opt, targetLang);
            });
            const hasHigherPriorityInFlight = batch.some((other, j) => {
              if (!hasPendingCandidate(other, j) ||
                  Number(Boolean(other.livenessUnverified || other.animeUnverified)) !== optConfidence ||
                  Number(other.runtimeMatch === false) !== optRuntimeFallback ||
                  sourcePriorityTier(other) !== optPriorityTier) return false;
              return this.compareSourcePriority(other, opt, targetLang) < 0;
            });
            // A higher reachability/runtime/hard-priority class must settle
            // before a lower class can win. Within a class, wait for a better
            // language/quality option when relevant; unrelated races retain a
            // short grace.
            if (pending === 0 || (!hasHigherClassInFlight && !hasHigherPriorityInFlight)) {
              finish();
              return;
            }
            const isLanguageCompatible = Boolean(targetLang && canonLang(targetLang) !== 'und') &&
              this.selectedLanguageTier(opt, targetLang) < 2;
            if (!hasHigherClassInFlight && hasHigherPriorityInFlight &&
                !isLanguageCompatible && !graceTimer) {
              graceTimer = setTimeout(() => finish(), 25);
            }
          } else {
            if (res.loadFailed) failed.push(opt);
            else if (res.languageRejected) rejected.push(opt);
            if (pending === 0) {
              finish();
            }
          }
        });
      });
    });
  }

  /** When the initial wave is empty, its adapters may still be running. Check
   * their existing wave briefly before declaring the title unavailable. */
  private async retryEmptyWave(apiUrl: URL, headers: Record<string, string>, signal: AbortSignal): Promise<Response | null> {
    const lateUrl = new URL(apiUrl);
    lateUrl.searchParams.set('late', '1');
    for (const delay of [700, 1_600, 2_200]) {
      await new Promise<void>(resolve => setTimeout(resolve, delay));
      if (signal.aborted || this.destroyed) return null;
      try {
        const response = await fetch(lateUrl.toString(), {
          headers, signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        });
        if (response.ok) return response;
        if (response.status !== 404) return null;
      } catch {
        if (signal.aborted || this.destroyed) return null;
      }
    }
    return null;
  }

  private async resolveFromBackend(): Promise<void> {
    const cfg = this.input.config;
    if (!cfg.tmdb || this.destroyed) return;
    this.lateSourceUpgradeAttempted = false;
    this.clearLateSourceUpgradeProbe();
    this.manualSourceGroup = null;
    this.resolveAbort?.abort();
    const controller = new AbortController();
    this.resolveAbort = controller;
    this.languageSearchDeadended = false;
    this.noStartFailoverStreak = 0;
    const generation = ++this.resolveGeneration;
    const fetchForRecovery = globalThis.fetch.bind(globalThis);
    const isCurrent = () => !this.destroyed && this.resolveGeneration === generation && !controller.signal.aborted;

    this.shell.dataset.buffering = 'true';
    this.emit('buffering', {});

    // Preload hls.js concurrently while /api/v1/playback resolves on the backend
    void getHls().catch(() => undefined);

    // Artwork is not playback: ask TMDB for the backdrop and logo on its own
    // request so the startup screen is painted in a few hundred milliseconds
    // instead of waiting for twenty adapters to race.
    void this.prefetchArtwork();

    try {
      const apiBase = cfg.api || '/api/v1/playback';
      const apiUrl = new URL(apiBase, window.location.href);

      // Mint a short-lived playback session token if SSR boot did not already inject one
      if (!cfg.pltoken) {
        const sessionUrl = new URL('/api/v1/session', apiUrl);
        try {
          const sessRes = await fetch(sessionUrl.toString(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: cfg.mediaType || 'movie', tmdb: String(cfg.tmdb), ...(cfg.anilist ? { anilist: String(cfg.anilist) } : {}) }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]),
          });
          if (sessRes.ok) {
            const sessJson = (await sessRes.json()) as { pltoken?: string; nonce?: string };
            if (!isCurrent()) return;
            if (sessJson.pltoken) cfg.pltoken = sessJson.pltoken;
            if (sessJson.nonce) cfg.nonce = sessJson.nonce;
          }
        } catch {
          /* continue — backend may run with REQUIRE_PLAYBACK_TOKEN=0 in custom setups */
        }
      }

      if (!isCurrent()) return;
      // Once playback has started, a viewer's latest audio selection takes
      // precedence over the original embed language for subsequent episodes.
      const episodeLang = this.episodeGeneration > 0 ? this.desiredAudioLang : null;
      const storedLang = !cfg.lang && !episodeLang ? loadPreferredAudio() : null;
      const bootLang = episodeLang ?? (cfg.lang ? String(cfg.lang) : storedLang);

      apiUrl.searchParams.set('type', cfg.mediaType || (cfg.anilist ? 'tv' : 'movie'));
      apiUrl.searchParams.set('tmdb', String(cfg.tmdb));
      if (cfg.anilist) apiUrl.searchParams.set('anilist', String(cfg.anilist));
      if (cfg.anilistEpisode !== undefined) apiUrl.searchParams.set('anilistEpisode', String(cfg.anilistEpisode));
      if ((cfg.mediaType || (cfg.anilist ? 'tv' : 'movie')) === 'tv') {
        apiUrl.searchParams.set('s', String(cfg.season ?? 1));
        apiUrl.searchParams.set('e', String(cfg.episode ?? 1));
      }
      if (cfg.source) apiUrl.searchParams.set('source', String(cfg.source));
      if (bootLang) apiUrl.searchParams.set('lang', bootLang);
      if (cfg.nonce) apiUrl.searchParams.set('nonce', String(cfg.nonce));

      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cfg.pltoken) headers['X-Playback-Token'] = String(cfg.pltoken);
      const canOpenEnvelope = () =>
        Boolean(cfg.pltoken && cfg.nonce) &&
        typeof globalThis.crypto?.subtle?.decrypt === 'function';
      if (canOpenEnvelope()) {
        headers['X-Elfura-Envelope'] = '1';
      }

      let res = await fetch(apiUrl.toString(), { headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      if (!isCurrent()) return;

      // A cached embed can outlive its signed playback token. Only that expiry
      // (or a browser rewriting its user agent) is recoverable; bad signatures,
      // scopes, nonces and IP bindings must remain hard failures.
      if (res.status === 401) {
        const rejection = await res.clone().json().catch(() => null) as { error?: string } | null;
        const refreshable = ['playback token expired', 'client fingerprint mismatch']
          .includes(String(rejection?.error ?? ''));
        if (refreshable) {
          const fresh = await this.refreshPlaybackToken(apiUrl, controller.signal);
          if (!isCurrent()) return;
          if (fresh) {
            // A refreshed token is paired with a new nonce; retrying the old
            // query value would immediately fail the same validation again.
            apiUrl.searchParams.set('nonce', String(cfg.nonce));
            const retryHeaders: Record<string, string> = { Accept: 'application/json' };
            retryHeaders['X-Playback-Token'] = String(cfg.pltoken);
            headers['X-Playback-Token'] = String(cfg.pltoken);
            if (canOpenEnvelope()) {
              retryHeaders['X-Elfura-Envelope'] = '1';
              headers['X-Elfura-Envelope'] = '1';
            }
            res = await fetch(apiUrl.toString(), {
              headers: retryHeaders,
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
            });
            if (!isCurrent()) return;
          }
        }
      }

      if (res.status === 404) {
        const reason = await res.clone().json().catch(() => null) as { error?: string } | null;
        if (reason?.error === 'no playable streams available for this title') {
          const late = await this.retryEmptyWave(apiUrl, headers, controller.signal);
          if (!isCurrent()) return;
          if (late) res = late;
        }
      }
      if (!res.ok) {
        this.shell.dataset.buffering = 'false';
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        if (!isCurrent()) return;
        this.emit('error', {
          code: `resolve-${res.status}`,
          message: errBody.error || `Playback resolution returned ${res.status}`,
        });
        return;
      }

      type PlaybackPayloadShape = {
        ok?: boolean;
        s?: number;
        p?: string;
        media?: TitleMediaInfo;
        primary?: SourceOption;
        sources?: SourceOption[];
        sourceGroups?: string[];
        pendingSources?: string[];
        waveUpdates?: boolean;
        segments?: { intro?: [number, number]; outro?: [number, number]; recap?: [number, number] };
      };
      const rawJson = (await res.json()) as PlaybackPayloadShape;
      if (!isCurrent()) return;

      const data: PlaybackPayloadShape =
        rawJson?.s === 1 && typeof rawJson.p === 'string' && cfg.pltoken && cfg.nonce
          ? await openSealedEnvelope<PlaybackPayloadShape>(
              rawJson.p,
              String(cfg.pltoken),
              String(cfg.nonce),
            )
          : rawJson;
      if (!isCurrent()) return;

      if (!data?.ok || !data.sources?.length) {
        this.shell.dataset.buffering = 'false';
        this.emit('error', { code: 'no-sources', message: 'No playable sources found' });
        return;
      }

      // Bound and validate ids before using them in recovery requests. Do not
      // hardcode provider-specific groups in the player.
      if (Array.isArray(data.sourceGroups)) {
        this.sourceGroups = [...new Set(data.sourceGroups.filter((id): id is string => typeof id === 'string' && /^source-[1-9]\d{0,3}$/.test(id)))].slice(0, 32);
      } else {
        this.sourceGroups = ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7', 'source-8'];
      }
      if (data.media) {
        const previousMedia = this.mediaInfo;
        const sameTitle = Boolean(
          data.media.type &&
            data.media.tmdbId &&
            previousMedia?.type === data.media.type &&
            previousMedia?.tmdbId === data.media.tmdbId,
        );
        const sameEpisode =
          sameTitle &&
          previousMedia?.season === data.media.season &&
          previousMedia?.episode === data.media.episode;
        this.mediaInfo = {
          ...data.media,
          ...(sameTitle && !data.media.title && previousMedia?.title ? { title: previousMedia.title } : {}),
          ...(sameTitle && !data.media.year && previousMedia?.year ? { year: previousMedia.year } : {}),
          ...(sameTitle && !data.media.rawTitle && previousMedia?.rawTitle
            ? { rawTitle: previousMedia.rawTitle }
            : {}),
          ...(sameTitle && !data.media.certification && previousMedia?.certification
            ? { certification: previousMedia.certification }
            : {}),
          ...(sameEpisode && !(data.media.runtime && data.media.runtime > 0) && previousMedia?.runtime
            ? { runtime: previousMedia.runtime }
            : {}),
          ...(sameTitle && !data.media.logo && previousMedia?.logo ? { logo: previousMedia.logo } : {}),
          ...(sameTitle && !data.media.backdrop && previousMedia?.backdrop
            ? { backdrop: previousMedia.backdrop }
            : {}),
          ...(sameTitle && !data.media.poster && previousMedia?.poster ? { poster: previousMedia.poster } : {}),
        };
      }
      if (!cfg.title && data.media?.title) {
        cfg.title = data.media.title;
      }
      const posterCandidate = data.media?.backdrop || data.media?.poster;
      if (!cfg.poster && posterCandidate) {
        cfg.poster = posterCandidate;
        this.video.poster = posterCandidate;
      }
      if (data.segments) {
        const segIntro = data.segments.intro ?? data.segments.recap;
        if (!cfg.intro && segIntro) {
          cfg.intro = [{ lang: String(segIntro[0]), url: String(segIntro[1]) }];
        }
        if (!cfg.outro && data.segments.outro) {
          cfg.outro = [{ lang: String(data.segments.outro[0]), url: String(data.segments.outro[1]) }];
        }
        this.emit('segments:invalidate', {});
      }

      const resolveSource = (opt: SourceOption): SourceOption => this.resolveSourceOption(opt);
      if (data.primary) data.primary = resolveSource(data.primary);
      this.sources = data.sources.map(resolveSource);
      this.sourceMetadataProbeKeys?.clear();
      // Slow sources keep resolving server-side after this response is sealed.
      // Ask for them a moment later and append whatever finished, so the list
      // fills in instead of being frozen at whatever answered first.
      if (data.waveUpdates || (Array.isArray(data.pendingSources) && data.pendingSources.length)) {
        this.pendingSourceGroups = (data.pendingSources ?? []).filter((id): id is string => typeof id === 'string');
        this.scheduleLateSourceHydration(resolveSource, data.waveUpdates === true);
      } else {
        this.pendingSourceGroups = [];
      }
      this.failedSourceIds.clear();
      this.failedFingerprints.clear();
      this.measuredRttByFp.clear();
      this.initialAudioApplied = false;
      this.exhaustedRecoveryAttempted = false;
      if (this.mediaInfo) this.emit('media', this.mediaInfo);
      this.emit('config', redacted(cfg as unknown as Record<string, unknown>));

      // Warm TV season/episode catalog in background for instant Episode Wheel + Next Episode
      if ((cfg.mediaType || data.media?.type) === 'tv') {
        void this.fetchSeasonEpisodes(cfg.season ?? data.media?.season ?? 1);
      }

      const storedMatchesAny =
        storedLang &&
        this.sources.some((source) =>
          !!source.multiAudio ||
          sourceHasMeasuredLanguageMatch(source, storedLang) ||
          (source.audioTracks ?? []).some((track) => matchScore(storedLang, track.lang) >= 0),
        );

      const effectiveBootLang = episodeLang ?? (cfg.lang
        ? String(cfg.lang)
        : storedMatchesAny
          ? storedLang
          : null);
      this.reorderSourcesHierarchy(effectiveBootLang);

      // A slow provider can miss the initial bounded backend race. Fetch its
      // source group once in the background so playback need not wait, then
      // add newly verified choices without restarting the active stream.
      const lateGroups = this.sourceGroups.filter((id) =>
        (!cfg.source || cfg.source === id) &&
        !this.sources.some((s) => s.sourceId === id && s.multiAudio),
      );
      for (const recoveryId of data.waveUpdates ? [] : lateGroups) {
        const snapshot = `${cfg.tmdb}:${cfg.anilist ?? ''}:${cfg.anilistEpisode ?? ''}:${cfg.mediaType}:${cfg.season}:${cfg.episode}`;
        const recoveryUrl = new URL(apiUrl);
        recoveryUrl.searchParams.set('source', recoveryId);
        void (async () => {
          try {
            // Avoid competing with the initial manifest/segments on mobile.
            await new Promise((resolve) => setTimeout(resolve, 2000));
            if (!isCurrent()) return;
            // The first group result may precede a slower lane. Retry once
            // after it has had time to warm the shared adapter cache.
            // Three attempts over ~6 s: a slow adapter may still be on its
            // catalogue fetch when the first recovery call goes out, and this
            // pass is the only thing that can still add it to the list.
            for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 1400 : 2400));
            const response = await fetchForRecovery(recoveryUrl.toString(), { headers, signal: AbortSignal.timeout(12000) });
            if (!response.ok) continue;
            const raw = (await response.json()) as PlaybackPayloadShape;
            const recovered = raw?.s === 1 && typeof raw.p === 'string' && cfg.pltoken && cfg.nonce
              ? await openSealedEnvelope<PlaybackPayloadShape>(raw.p, String(cfg.pltoken), String(cfg.nonce))
              : raw;
            if (!isCurrent() || snapshot !== `${cfg.tmdb}:${cfg.anilist ?? ''}:${cfg.anilistEpisode ?? ''}:${cfg.mediaType}:${cfg.season}:${cfg.episode}` || (cfg.source && cfg.source !== recoveryId)) return;
            const fingerprints = new Set(this.sources.map((s) => s.fingerprint).filter(Boolean));
            const ids = new Set(this.sources.map((s) => s.id));
            let added = false;
            for (const incoming of recovered.sources ?? []) {
              if (incoming.sourceId !== recoveryId) continue;
              const candidate = resolveSource(incoming);
              if (candidate.fingerprint && fingerprints.has(candidate.fingerprint)) {
                // A timed-out first probe may have returned this exact stream
                // as an unknown single fallback. Upgrade it in place once the
                // independently checked manifest is available.
                const existing = this.sources.find(s => s.fingerprint === candidate.fingerprint);
                if (existing && this.mergeSourceEvidence(existing, candidate)) added = true;
                continue;
              }
              const option = candidate;
              if (ids.has(option.id)) {
                let n = 1;
                while (ids.has(`${option.id}:late-${n}`)) n++;
                option.id = `${option.id}:late-${n}`;
              }
              ids.add(option.id);
              if (option.fingerprint) fingerprints.add(option.fingerprint);
              this.sources.push(option);
              added = true;
            }
            if (added) {
              const native = this.audioTracks.filter((t) => t.kind === 'native' && typeof t.ref === 'number')
                .map((t) => ({ id: t.ref as number, lang: t.lang, label: t.label, default: t.default }));
              this.mergeNativeAudio(native);
              this.sortSourcesForDisplay(this.automaticSourcePriorityLanguage());
              this.emit('sourcesUpdated', this.sources);
              this.scheduleSourceMetadataHydration();
              // If the user explicitly requested a language while the group
              // was unavailable, retry it only when the newly visible list
              // actually reports that language. Never relabel current audio.
              const wanted = this.desiredAudioLang;
              // Merely discovering a source-level report is not enough; an
              // already selected source track is, because setAudio completed
              // its source-language search for that choice.
              const currentLanguageMatches = !!wanted && (
                (!!this.currentAudio && matchScore(wanted, this.currentAudio.lang) >= 0) ||
                (!!this.currentSource && !this.currentSource.multiAudio &&
                  matchScore(wanted, sourceSingleAudioLang(this.currentSource)) >= 0));
              if (wanted && wanted !== 'und' && !currentLanguageMatches &&
                  this.sources.some((source) => source.sourceId === recoveryId && (
                    sourceHasMeasuredLanguageMatch(source, wanted) ||
                    (source.audioTracks ?? []).some((track) => matchScore(wanted, track.lang) >= 0) ||
                    source.multiAudio
                  ))) {
                // A recovery group that actually reports the language is new
                // evidence — re-arm the dead-end breaker for this retry.
                this.languageSearchDeadended = false;
                void this.setInitialAudioPreference(wanted);
              }
              // Group recovery is a separate late-arrival path from wave
              // hydration. Reevaluate even when the current fallback already
              // confirms the requested language; otherwise a better adaptive or
              // multilingual lane can remain available but never be promoted.
              this.maybeUpgradeToBetterLateSource();
            }
            if ((recovered.sources ?? []).some((s) => s.sourceId === recoveryId && s.multiAudio)) break;
            }
          } catch {
            // Recovery is optional; current playback must keep going.
          }
        })();
      }

      if (effectiveBootLang) {
        // Start a known matching source immediately instead of exhaustively
        // probing every audio candidate before anything can play. Native HLS
        // and DASH select the desired rendition when their tracks arrive.
        this.initialAudioApplied = true;
        this.desiredAudioLang = canonLang(effectiveBootLang);
        // A language claim on an unverified lane is not enough to displace the
        // backend's confirmed fallback. It stays available for the bounded
        // setAudio probe below rather than being opened blindly here.
        const languageMatch = this.findLivenessVerifiedLanguageMatch(effectiveBootLang);
        const bestAvailable = this.chooseBestStartupSource(data.primary, effectiveBootLang);
        const rankedInitial = this.input.config.source
          ? data.primary ?? languageMatch
          : languageMatch && bestAvailable &&
              this.compareSourcePriority(languageMatch, bestAvailable, effectiveBootLang) < 0
            ? languageMatch
            : bestAvailable ?? data.primary ?? languageMatch;
        const initial = this.chooseInitialSource(rankedInitial, effectiveBootLang) ?? this.sources[0];
        await this.activateSourceOption(initial, false);
        // An explicit/stored language request may have no row-level label in the
        // first response (for example, a multi-audio manifest still being measured).
        // Start a playable fallback immediately, then actually probe the request;
        // do not silently mark the preference selected while playing another dub.
        if (!languageMatch && isCurrent()) void this.setInitialAudioPreference(effectiveBootLang);
      } else {
        // The backend already ranked and checked the candidates. Attach its
        // primary immediately rather than spending a second network race
        // before hls.js gets the stream at all.
        if (!isCurrent()) return;
        const initial = this.chooseBestStartupSource(data.primary);
        await this.activateSourceOption(this.chooseInitialSource(initial) ?? this.sources[0], false);
      }
      this.scheduleSourceMetadataHydration();
    } catch (err) {
      if (isCurrent()) {
        this.shell.dataset.buffering = 'false';
        this.emit('error', { code: 'resolve-failed', message: String(err) });
      }
    }
  }

  private async activateSourceOption(
    opt: SourceOption,
    preservePosition: boolean,
    manual = false,
  ): Promise<void> {
    this.finishSourceBufferingObservation();
    const cfg = this.input.config;
    const episodeGeneration = this.episodeGeneration;
    const prevTime = preservePosition && Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
    const wasPlaying = preservePosition && !this.video.paused;
    this.sourceSwitchBufferingGraceOptionId = prevTime > 0.5 ? opt.id : null;

    this.currentSource = opt;
    cfg.src = opt.url;
    cfg.server = opt.id;
    cfg.audioTracks = opt.audioTracks?.map((a) => ({ lang: a.lang, label: a.label, url: a.url })) ?? [];
    cfg.subsrc = opt.subtitles?.map((s) => ({ lang: s.lang, label: s.label, url: s.url })) ?? [];

    const engineHint = opt.type === 'mp4' ? 'native' : opt.type;
    const loadSeq = this.engineLoadSeq + 1;
    // The engines receive the resume position directly (HLS startPosition,
    // DASH startTime, or a native pending seek). Wait for the new resource to
    // become playable before checking the fallback seek; doing it on old
    // readyState/loadedmetadata can seek the outgoing stream, discard its new
    // buffer, and make an automatic upgrade feel like a second lag spike.
    if (prevTime > 0.5 || wasPlaying) {
      const resume = () => {
        if (this.destroyed || episodeGeneration !== this.episodeGeneration || loadSeq !== this.engineLoadSeq) return;
        if (prevTime > 0.5 && Math.abs(this.video.currentTime - prevTime) > 1.25) {
          this.seek(prevTime);
        }
        if (wasPlaying && this.video.paused) void this.play();
      };
      this.video.addEventListener('canplay', resume, { once: true });
    }

    await this.load(opt.url, engineHint, prevTime > 0.5 ? prevTime : undefined);
    if (this.destroyed || episodeGeneration !== this.episodeGeneration || loadSeq !== this.engineLoadSeq) return;
    if (this.lateSourceUpgradeInFlight) this.lateSourceUpgradeLoadSeq = loadSeq;

    this.emit('sourceChange', {
      id: opt.id,
      sourceId: opt.sourceId,
      label: opt.label,
      type: opt.type,
      quality: opt.quality,
      manual,
    });
  }

  async load(url: string, typeHint?: string, startHintSec?: number): Promise<void> {
    this.finishSourceBufferingObservation();
    this.attemptPulseAt = Date.now();
    const kind = (typeHint ?? this.input.config.type ?? 'auto') as string;
    const mappedKind = kind === 'mp4' ? 'native' : kind;
    const engine: EngineKind =
      mappedKind === 'auto'
        ? this.currentSource
          ? this.currentSource.type === 'mp4'
            ? 'native'
            : this.currentSource.type
          : sniff(url)
        : (mappedKind as EngineKind);

    const sourceKey = this.currentSource?.id ?? url;
    this.subtitleSourceKey = sourceKey;
    this.subtitleMatchSeq++;
    this.subtitleDurationLoadSeq = -1;
    this.subtitleDurationSec = null;
    // A direct, exact track pick applies only to the source it came from. Keep
    // its language preference, then match the next source's own subtitle list.
    this.subtitleManualTrackId = null;
    this.subtitleManualSourceKey = null;

    const loadSeq = ++this.engineLoadSeq;
    this.teardownEngine();
    this.engineKind = engine;
    this.fatalCount = 0;

    // Seed audio & subtitle lists dynamically from active config + discovered raw sources.
    if ((this.input.config.audioTracks?.length ?? 0) > 0 || this.sources.length > 0) {
      this.mergeNativeAudio([]);
    }
    if ((this.input.config.subsrc?.length ?? 0) > 0) this.mergeExternalSubs();

    this.armStartupWatchdog(this.currentSource?.id);
    const onEngineError = () => {
      if (!this.destroyed && loadSeq === this.engineLoadSeq) this.handleFatal('engine-load', true);
    };
    const startHint = Number.isFinite(startHintSec) && (startHintSec as number) > 0 ? (startHintSec as number) : undefined;
    if (engine === 'hls') void this.loadHls(url, loadSeq, startHint).catch(onEngineError);
    else if (engine === 'dash') void this.loadDash(url, loadSeq, startHint).catch(onEngineError);
    else this.loadNative(url, loadSeq, startHint);

    this.scheduleSourceMetadataHydration();
    this.applyInitialPrefs();
  }

  play(): Promise<void> {
    const loadSeq = this.engineLoadSeq;
    try {
      return this.video.play().catch((error) => this.handlePlayRejected(error, loadSeq));
    } catch (error) {
      // Preserve the user gesture: call video.play() synchronously, but treat a
      // synchronous browser rejection the same as the promise rejection below.
      this.handlePlayRejected(error, loadSeq);
      return Promise.resolve();
    }
  }

  private handlePlayRejected(error: unknown, loadSeq: number): void {
    if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
    // A rejected promise can belong to an older play request even while a later
    // request is already playing. Never announce failure for active playback.
    if (!this.video.paused && !this.video.ended) return;
    const name = (error as { name?: unknown } | null)?.name;
    // load()/pause() commonly abort an outstanding play promise. That is an
    // expected interruption, not a failed stream or a reason for host failover.
    if (name === 'AbortError') return;
    this.emit('playRejected', {
      reason: name === 'NotAllowedError' ? 'blocked' : 'rejected',
    });
  }
  pause(): void {
    this.video.pause();
  }
  toggle(): void {
    if (this.video.paused) void this.play();
    else this.video.pause();
  }
  seek(t: number): void {
    const d = Number.isFinite(this.video.duration) ? this.video.duration : Infinity;
    this.video.currentTime = Math.max(0, Math.min(t, d));
  }
  skipBy(delta: number): void {
    this.seek(this.video.currentTime + delta);
  }
  setVolume(v: number): void {
    this.video.volume = Math.max(0, Math.min(1, v));
  }
  setMuted(m: boolean): void {
    if (this.externalAudio.setMuted(m)) {
      this.emit('volumechange', { volume: this.video.volume, muted: m });
      return;
    }
    this.video.muted = m;
  }
  setSpeed(s: number): void {
    this.video.playbackRate = Math.max(0.25, Math.min(4, s));
  }

  private dashAudioLang(track: MediaInfo | null | undefined): string {
    if (!track) return 'und';
    const declared = trackLanguage(track.lang);
    if (declared !== 'und') return declared;
    for (const label of track.labels ?? []) {
      const fromLabel = trackLanguage(undefined, String(label.text ?? ''));
      if (fromLabel !== 'und') return fromLabel;
    }
    return 'und';
  }

  private sameDashAudioTrack(a: MediaInfo | null | undefined, b: MediaInfo | null | undefined): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.id && b.id) return a.id === b.id;
    if (a.index !== null && a.index !== undefined && b.index !== null && b.index !== undefined) {
      return a.index === b.index;
    }
    const labels = (track: MediaInfo) => (track.labels ?? []).map((label) => String(label.text ?? '').trim().toLowerCase()).join('|');
    return this.dashAudioLang(a) === this.dashAudioLang(b) && labels(a) === labels(b);
  }

  /** Update playback state only from an engine-confirmed track or a ready single-audio source. */
  private confirmAudioTrack(track: AudioTrack | null, announce = false): void {
    const previous = this.currentAudio;
    const changed = previous?.id !== track?.id || previous?.kind !== track?.kind || previous?.lang !== track?.lang;
    this.currentAudio = track;
    if (!changed) return;
    this.emit('audioTracks', this.audioTracks);
    if (announce && track && (this.audioSelectionInFlight ?? 0) === 0) {
      this.emit('audioChange', {
        id: track.id,
        lang: track.lang,
        label: track.label,
        kind: track.kind,
      });
    }
  }

  /** A playing source with one measured audio language is a confirmed source-level track. */
  private singleSourceAudioTrack(): AudioTrack | null {
    const source = this.currentSource;
    const tracks = this.audioTracks ?? [];
    const nativeTracks = tracks.filter(track => track.kind === 'native');
    if (!source || source.multiAudio || nativeTracks.length > 1 ||
        (this.engineKind === 'native' && nativeTracks.length === 1 && !nativeTracks[0].default)) return null;
    const languages = [...new Set([source.audioLang, ...(source.availableAudioLangs ?? [])]
      .map(canonLang).filter(lang => lang !== 'und' && lang !== 'mul'))];
    if (languages.length !== 1) return null;
    const lang = languages[0];
    return tracks.find(track =>
      (track.kind === 'native' || track.kind === 'source') && matchScore(lang, track.lang) >= 0,
    ) ?? {
      id: `source:${lang}`,
      kind: 'source',
      lang,
      label: languageLabel(lang),
      ref: lang,
      default: true,
    };
  }

  private confirmSingleSourceAudio(): void {
    if (this.video.readyState < 2 || this.video.paused || this.video.ended ||
        this.externalAudio?.activeTrack ||
        (this.currentAudio && !(this.currentAudio.kind === 'native' && canonLang(this.currentAudio.lang) === 'und'))) return;
    const track = this.singleSourceAudioTrack();
    if (track) this.confirmAudioTrack(track, true);
  }

  /** hls.js reports a switch only after the engine has reached the new audio lane. */
  private handleHlsAudioTrackSwitched(hls: { audioTracks?: HlsAudioTrackLike[] }, data: { id?: number }): void {
    if (this.destroyed || this.hls !== hls || this.activeProbe || this.externalAudio.activeTrack) return;
    if (!Number.isInteger(data.id)) return;
    const track = this.audioTracks.find(candidate =>
      candidate.kind === 'native' && candidate.ref === data.id,
    ) ?? (Number(data.id) < 0 ? this.singleSourceAudioTrack() : null);
    this.confirmAudioTrack(track, true);
  }

  private switchHlsAudioTrack(trackId: number, requestSeq: number, timeoutMs?: number): Promise<boolean> {
    const hls = this.hls;
    const Hls = this.HlsClass;
    if (!hls || !Hls) return Promise.resolve(false);
    // The switch ack (AUDIO_TRACK_SWITCHED) only lands after the target audio
    // playlist loads. A flat6 s budget timed out on slow lanes, reverted the
    // switch, and dumped the viewer into the exhaustive source search — the
    // "pick one audio → every source fails" cascade. Scale with the lane's
    // manifest ladder like every other load budget.
    const budget = timeoutMs ?? Math.max(6_000, playbackTimeouts(this.currentSource?.traits).manifest + 2_000);
    const target = hls.audioTracks.find((track, index) => (track.id ?? index) === trackId);
    if (!target) return Promise.resolve(false);
    const previousTrackId = hls.audioTrack;
    if (previousTrackId === trackId && this.currentAudio?.kind === 'native' && this.currentAudio.ref === trackId) {
      return Promise.resolve(true);
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer = 0;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        hls.off(Hls.Events.AUDIO_TRACK_SWITCHED, onSwitched);
        if (
          !ok &&
          requestSeq === this.audioRequestSeq &&
          this.hls === hls &&
          hls.audioTrack === trackId
        ) {
          hls.audioTrack = previousTrackId;
        }
        resolve(ok && requestSeq === this.audioRequestSeq);
      };
      const onSwitched = (_event: unknown, data: { id?: number }) => {
        if (data.id === trackId) finish(true);
      };

      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, onSwitched);
      timer = window.setTimeout(() => finish(false), budget);
      try {
        hls.audioTrack = trackId;
      } catch {
        finish(false);
      }
    });
  }

  private switchDashAudioTrack(track: MediaInfo, requestSeq: number, timeoutMs = 6_000): Promise<boolean> {
    const dash = this.dash;
    const Dash = this.DashClass;
    if (!dash || !Dash) return Promise.resolve(false);
    const previousTrack = dash.getCurrentTrackFor('audio');
    const trackIndex = dash.getTracksFor('audio').findIndex((candidate) => this.sameDashAudioTrack(candidate, track));
    if (this.sameDashAudioTrack(previousTrack, track) &&
        this.currentAudio?.kind === 'native' && this.currentAudio.ref === trackIndex) {
      return Promise.resolve(true);
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer = 0;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        dash.off(Dash.events.TRACK_CHANGE_RENDERED, onRendered);
        if (
          !ok &&
          previousTrack &&
          requestSeq === this.audioRequestSeq &&
          this.dash === dash
        ) {
          dash.setCurrentTrack(previousTrack);
        }
        resolve(ok && requestSeq === this.audioRequestSeq);
      };
      const onRendered = (event: { mediaType?: string; newMediaInfo?: MediaInfo }) => {
        if (event.mediaType === 'audio' && this.sameDashAudioTrack(event.newMediaInfo, track)) finish(true);
      };

      dash.on(Dash.events.TRACK_CHANGE_RENDERED, onRendered);
      timer = window.setTimeout(() => finish(false), timeoutMs);
      try {
        dash.setCurrentTrack(track);
      } catch {
        finish(false);
      }
    });
  }

  private getNativeAudioTrackList(): NativeAudioTrackListLike | null {
    const list = (this.video as HTMLVideoElement & { audioTracks?: NativeAudioTrackListLike }).audioTracks;
    return list && Number.isFinite(list.length) && list.length >= 0 ? list : null;
  }

  private switchNativeAudioTrack(trackId: number, requestSeq: number): Promise<boolean> {
    const tracks = this.getNativeAudioTrackList();
    if (!tracks || !Number.isInteger(trackId) || trackId < 0 || trackId >= tracks.length || requestSeq !== this.audioRequestSeq) {
      return Promise.resolve(false);
    }
    const previous = Array.from({ length: tracks.length }, (_, index) => Boolean(tracks[index]?.enabled));
    this.nativeAudioSwitching = true;
    try {
      for (let index = 0; index < tracks.length; index++) {
        tracks[index].enabled = index === trackId;
      }
    } catch {
      previous.forEach((enabled, index) => {
        try { tracks[index].enabled = enabled; } catch { /* retain the engine's prior selection */ }
      });
      return Promise.resolve(false);
    } finally {
      this.nativeAudioSwitching = false;
    }
    const switched = requestSeq === this.audioRequestSeq && Boolean(tracks[trackId]?.enabled);
    if (!switched) {
      previous.forEach((enabled, index) => {
        try { tracks[index].enabled = enabled; } catch { /* retain the engine's prior selection */ }
      });
    }
    return Promise.resolve(switched);
  }

  async setAudio(idOrLang: string): Promise<boolean> {
    if (!this.initialAudioPreferenceDispatch) this.urlAudioPreferenceOverridden = true;
    return this.runAudioSelection(idOrLang);
  }

  private setInitialAudioPreference(idOrLang: string): Promise<boolean> {
    this.initialAudioPreferenceDispatch = true;
    try {
      return this.setAudio(idOrLang);
    } finally {
      this.initialAudioPreferenceDispatch = false;
    }
  }

  private async runAudioSelection(idOrLang: string): Promise<boolean> {
    this.audioSelectionInFlight = (this.audioSelectionInFlight ?? 0) + 1;
    try {
      return await this.setAudioImpl(idOrLang);
    } finally {
      this.audioSelectionInFlight = Math.max(0, (this.audioSelectionInFlight ?? 1) - 1);
      if (!this.audioSelectionInFlight && this.lateSourceUpgradePending) {
        this.maybeUpgradeToBetterLateSource();
      }
    }
  }

  private async setAudioImpl(idOrLang: string): Promise<boolean> {
    const requestSeq = ++this.audioRequestSeq;
    // A new manual request must invalidate an older source race, including when
    // this request can be handled directly by the active engine.
    this.audioSearchSeq++;
    this.activeProbe?.settle({ ok: false, loadFailed: false });
    this.activeProbe = null;
    const exactTrack = this.audioTracks.find((t) => t.id === idOrLang);
    const targetLang = exactTrack ? exactTrack.lang : canonLang(idOrLang);
    const displayLabel = exactTrack
      ? exactTrack.label
      : languageLabel(targetLang, idOrLang.includes(':') ? undefined : idOrLang);
    const allowReportedSourceChoice = !this.initialAudioPreferenceDispatch;
    const manualRequest = !this.initialAudioPreferenceDispatch;

    this.initialAudioApplied = true;
    this.desiredAudioLang = targetLang;

    // A boot/stored language preference is automatic source ranking, not a
    // deliberate source change. Do not let it switch away from a healthy
    // measured multi-quality source solely to reach a lower-priority lane.
    if (this.initialAudioPreferenceDispatch && targetLang !== 'und' && this.currentSource &&
        !this.isCandidateFailed(this.currentSource) && sourceHasRealQualityLadder(this.currentSource) &&
        !sourceOptionMatchesLanguage(this.currentSource, targetLang) &&
        !(this.currentAudio && matchScore(targetLang, this.currentAudio.lang) >= 0)) {
      return false;
    }

    // A language switch (manual or automatic re-application) starts from a
    // fresh failure set: startup/failover probes may have marked a usable dub
    // failed after a transient timeout, and display ranking must reflect the
    // measured metadata again. The Hindi "switching forever at 00:00" storm is
    // bounded elsewhere — the sticky dead-end below stops automatic gauntlet
    // re-entry, and the no-start failover cap stops chain walking — so this
    // clear must stay for the late-wave priority self-heal.
    this.failedSourceIds.clear();
    this.failedFingerprints.clear();

    const currentHealthy = !!this.currentSource && !this.isCandidateFailed(this.currentSource);
    const higherCapabilityLanguageMatchAvailable = targetLang !== 'und' && !!this.currentSource &&
      this.sources.some((source) =>
        source.id !== this.currentSource?.id &&
        !this.isCandidateFailed(source) &&
        source.runtimeMatch !== false &&
        this.selectedLanguageTier(source, targetLang) === 0 &&
        (sourcePriorityTier(source) < sourcePriorityTier(this.currentSource!) ||
          (sourcePriorityTier(source) === sourcePriorityTier(this.currentSource!) &&
            this.compareWithinSourcePriorityTier(source, this.currentSource!) < 0)),
      );

    // A healthy active source must not short-circuit a search when a measured
    // better Hindi quality/choice offer is already available.
    if (!higherCapabilityLanguageMatchAvailable && (currentHealthy || (!this.sources.length && this.audioTracks.length > 0))) {
      const nativeMatch =
        exactTrack?.kind === 'native'
          ? exactTrack
          : this.audioTracks.find((t) => t.kind === 'native' && matchScore(targetLang, t.lang) >= 0);
      let nativeSwitchFailed = false;

      if (nativeMatch) {
        let switched = false;
        if (this.hls && typeof nativeMatch.ref === 'number') {
          switched = await this.switchHlsAudioTrack(nativeMatch.ref, requestSeq);
        } else if (this.dash) {
          const dashTracks = this.dash.getTracksFor('audio');
          const indexedTrack = typeof nativeMatch.ref === 'number' ? dashTracks[nativeMatch.ref] : undefined;
          const native =
            indexedTrack && matchScore(targetLang, this.dashAudioLang(indexedTrack)) >= 0
              ? indexedTrack
              : dashTracks.find((track) => matchScore(targetLang, this.dashAudioLang(track)) >= 0);
          if (native) switched = await this.switchDashAudioTrack(native, requestSeq);
        } else if (typeof nativeMatch.ref === 'number' && this.getNativeAudioTrackList()) {
          switched = await this.switchNativeAudioTrack(nativeMatch.ref, requestSeq);
        }
        if (requestSeq !== this.audioRequestSeq) return false;
        if (switched) {
          // Keep an active sidecar intact until the in-manifest rendition has
          // actually switched; otherwise a failed native selection becomes silence.
          this.externalAudio.deactivate();
          this.currentAudio = nativeMatch;
          if (this.input.config.persistAudio && targetLang !== 'und') savePreferredAudio(targetLang);
          this.reorderSourcesHierarchy(targetLang);
          this.emit('audioChange', {
            id: nativeMatch.id,
            lang: nativeMatch.lang,
            label: nativeMatch.label,
            kind: nativeMatch.kind,
          });
          return true;
        }
        nativeSwitchFailed = true;
        // A listed engine track that does not acknowledge the switch is not a
        // successful selection. Continue to sidecars/source search instead.
      }

      // 2) Try sidecar external audio file on the currently active stream
      const externalMatch =
        exactTrack?.kind === 'external'
          ? exactTrack
          : this.audioTracks.find((t) => t.kind === 'external' && matchScore(targetLang, t.lang) >= 0);

      if (externalMatch) {
        const res = await this.externalAudio.activate(externalMatch);
        if (requestSeq !== this.audioRequestSeq) return false;
        if (res.ok) {
          this.currentAudio = externalMatch;
          if (this.input.config.persistAudio && targetLang !== 'und') savePreferredAudio(targetLang);
          this.reorderSourcesHierarchy(targetLang);
          this.emit('audioChange', {
            id: externalMatch.id,
            lang: externalMatch.lang,
            label: externalMatch.label,
            kind: externalMatch.kind,
          });
          return true;
        }
        // External file failed — fall through and search all other raw sources for targetLang!
      }

      // 3) Check if the current healthy single-language source already matches.
      // Only measured single-language metadata can establish this shortcut. A
      // provider report is a candidate hint, not proof that the active sound is
      // already that language. If the engine exposes several unlabelled tracks,
      // the source-level language cannot identify which rendition is audible.
      const activeNativeTracks = this.audioTracks.filter((track) => track.kind === 'native');
      const activeNativeLanguages = activeNativeTracks
        .map((track) => track.lang)
        .filter((lang) => canonLang(lang) !== 'und');
      const sourceLanguageMatches = !!this.currentSource &&
        sourceHasMeasuredLanguageMatch(this.currentSource, targetLang);
      const sourceMediaReady = this.video.readyState >= 2;
      const nativeLayoutSupportsSourceMatch = activeNativeLanguages.length > 0
        ? activeNativeLanguages.some((lang) => matchScore(targetLang, lang) >= 0)
        : activeNativeTracks.length <= 1;
      if (
        !nativeSwitchFailed &&
        this.currentSource &&
        !this.currentSource.multiAudio &&
        sourceLanguageMatches &&
        nativeLayoutSupportsSourceMatch
      ) {
        const activeTrack =
          this.audioTracks.find((t) => matchScore(targetLang, t.lang) >= 0) ?? {
            id: `source:${targetLang}`,
            kind: 'source' as const,
            lang: targetLang,
            label: displayLabel,
            ref: targetLang,
            default: true,
          };
        // A measured single-language source satisfies the requested choice even
        // before its first frame, so do not tear it down for a redundant probe.
        // Keep the active-state label empty until media is ready; `playing` will
        // publish the source-level track through confirmSingleSourceAudio().
        if (sourceMediaReady) {
          this.confirmAudioTrack(activeTrack);
          this.emit('audioChange', {
            id: activeTrack.id,
            lang: activeTrack.lang,
            label: activeTrack.label,
            kind: activeTrack.kind,
          });
        }
        if (this.input.config.persistAudio && targetLang !== 'und') savePreferredAudio(targetLang);
        this.reorderSourcesHierarchy(targetLang);
        return true;
      }
    }

    // 4) Concurrently race & exhaustively try ALL raw sources that carry targetLang
    return this.searchRawSourcesForLanguage(
      targetLang, displayLabel, new Set(), allowReportedSourceChoice, manualRequest,
    );
  }

  /**
   * Race candidate raw sources in parallel waves rather than walking servers
   * top-to-bottom. Manual requests may report progress/failure; automatic boot
   * preferences stay quiet when the requested language is unavailable.
   */
  /** In-flight de-dup: at boot the explicit language probe can be triggered
   * twice (once from applyInitialAudio inside load(), once from the boot
   * flow) and late polls can overlap it too. Join the running search for the
   * same language/provenance/notification mode instead of stacking engine-teardown storms. */
  private audioSearchInflight?: Map<string, Promise<boolean>>;

  private searchRawSourcesForLanguage(
    targetLang: string,
    displayLabel: string,
    excludeIds = new Set<string>(),
    allowReportedSourceChoice = false,
    manualRequest = false,
  ): Promise<boolean> {
    // A dead-end gauntlet is sticky for automatic requests: track-discovery
    // and late-evidence re-applications used to re-enter it (the impl resets
    // the breaker on entry), restarting the whole probe chain on every lane
    // death. The viewer's explicit request still re-probes.
    if (this.languageSearchDeadended && !manualRequest) return Promise.resolve(false);
    const inflight = this.audioSearchInflight ??= new Map();
    const inflightKey = `${targetLang}\n${allowReportedSourceChoice ? 'reported' : 'measured'}\n${manualRequest ? 'manual' : 'automatic'}`;
    const running = inflight.get(inflightKey);
    if (running) return running;
    let tracked!: Promise<boolean>;
    tracked = (async () => {
      try {
        return await this.searchRawSourcesForLanguageImpl(
          targetLang, displayLabel, excludeIds, allowReportedSourceChoice, manualRequest,
        );
      } finally {
        if (inflight.get(inflightKey) === tracked) {
          inflight.delete(inflightKey);
        }
      }
    })();
    inflight.set(inflightKey, tracked);
    return tracked;
  }

  private async searchRawSourcesForLanguageImpl(
    targetLang: string,
    displayLabel: string,
    excludeIds = new Set<string>(),
    allowReportedSourceChoice = false,
    manualRequest = false,
  ): Promise<boolean> {
    const seq = ++this.audioSearchSeq;
    this.attemptPulseAt = Date.now();
    this.languageSearchDeadended = false;
    const prevWorkingSource =
      this.currentSource && !this.isCandidateFailed(this.currentSource) && !excludeIds.has(this.currentSource.id)
        ? this.currentSource
        : null;
    const savedTime = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
    const wasPlaying = !this.video.paused;
    // A manual audio pick must never leave the viewer worse off than before the
    // tap: if the requested language cannot be satisfied, the source that was
    // already playing keeps playing. Production trace: picking "Bangla" from
    // the startup picker tore the healthy source down, dead-ended the search
    // and churned failovers — one audio tap reported as "all sources fail".
    // Automatic language searches (boot preferences) keep the fallback path.
    const manualPreserve = manualRequest && prevWorkingSource
      ? { source: prevWorkingSource, time: savedTime, playing: wasPlaying }
      : null;

    const matchesOrCanCarryLang = (source: SourceOption): boolean => {
      if (targetLang === 'und') {
        return !source.multiAudio && canonLang(source.audioLang) === 'und';
      }
      if (sourceHasMeasuredLanguageMatch(source, targetLang) ||
          (source.audioTracks ?? []).some((track) => matchScore(targetLang, track.lang) >= 0)) return true;
      // A measured multilingual source remains eligible for an unlisted target
      // until the active manifest/engine rejects it. Provider claims may only
      // enter this path after an explicit viewer/API selection, never at boot.
      return source.multiAudio === true ||
        (allowReportedSourceChoice && sourceHasReportedLanguageMatch(source, targetLang));
    };
    const aliasesCurrentReport = (source: SourceOption): boolean => {
      if (!allowReportedSourceChoice || !sourceHasReportedLanguageMatch(source, targetLang)) return false;
      const hasMeasuredOrSidecarMatch = sourceHasMeasuredLanguageMatch(source, targetLang) ||
        (source.audioTracks ?? []).some((track) => matchScore(targetLang, track.lang) >= 0);
      if (hasMeasuredOrSidecarMatch) return false;
      const active = this.currentSource;
      if (!active) return false;
      return source.id === active.id ||
        (!!source.fingerprint && !!active.fingerprint && source.fingerprint === active.fingerprint) ||
        source.url === active.url;
    };

    // Keep the user's manually selected provider family first; within it, a
    // measured multi-quality lane leads every single-rendition source. The
    // requested language and remaining source priorities order each class. A
    // multilingual lane can still be checked for an unlisted target.
    const candidates = this.sources
      .filter((source) =>
        !this.isCandidateFailed(source) &&
        !excludeIds.has(source.id) &&
        !aliasesCurrentReport(source) &&
        matchesOrCanCarryLang(source),
      )
      .sort((a, b) =>
        Number(Boolean(this.manualSourceGroup && b.sourceId === this.manualSourceGroup)) -
          Number(Boolean(this.manualSourceGroup && a.sourceId === this.manualSourceGroup)) ||
        this.compareSourcePriority(a, b, targetLang),
      );

    if (candidates.length > 0) {
      this.shell.dataset.buffering = 'true';
      if (manualRequest) {
        this.emit('audio:searching', {
          lang: targetLang,
          label: displayLabel,
          count: candidates.length,
          manual: true,
        });
      }
    }

    const finalizeChosenCandidate = async (cand: SourceOption): Promise<boolean> => {
      const selectedChoice = this.audioTracks.find((track) => matchScore(targetLang, track.lang) >= 0);
      const nativeMatch = this.audioTracks.find((track) =>
        track.kind === 'native' && matchScore(targetLang, track.lang) >= 0);
      const externalMatch = this.audioTracks.find((track) =>
        track.kind === 'external' && matchScore(targetLang, track.lang) >= 0);
      // A provider-reported choice is only a hint. One unlabelled audio stream
      // does not prove that the dialogue is in the claimed language. Require a
      // measured source language, a matching engine track, or an activated sidecar.
      const hasMeasuredMultipleLanguages = !!cand.multiAudio || (cand.availableAudioLangs?.length ?? 0) > 1;
      const measuredSingleLanguageMatches = sourceHasMeasuredLanguageMatch(cand, targetLang);
      const measuredSidecarMatch = (cand.audioTracks ?? []).some((track) =>
        matchScore(targetLang, track.lang) >= 0);
      const reportOnlyMatch = sourceHasReportedLanguageMatch(cand, targetLang) &&
        !measuredSingleLanguageMatches && !measuredSidecarMatch;
      if ((hasMeasuredMultipleLanguages && !nativeMatch && !externalMatch) ||
          (reportOnlyMatch && !nativeMatch && !externalMatch && !allowReportedSourceChoice)) return false;
      const reportOnlySelection = reportOnlyMatch && allowReportedSourceChoice &&
        !nativeMatch && !externalMatch;

      // A sidecar matched during the engine probe still needs to be attached to
      // the video clock. Merely setting currentAudio would change the label while
      // leaving the active engine audio audible underneath it.
      if (externalMatch) {
        const activated = await this.externalAudio.activate(externalMatch);
        if (!activated.ok || this.destroyed || this.audioSearchSeq !== seq) return false;
      } else {
        this.externalAudio.deactivate();
      }
      if (this.destroyed || this.audioSearchSeq !== seq) return false;

      this.shell.dataset.buffering = 'false';
      this.languageSearchDeadended = false;
      if (this.manualSourceGroup && cand.sourceId !== this.manualSourceGroup) this.manualSourceGroup = null;
      // Dynamically update server hierarchy so the fastest verified server
      // sits first for the selected language.
      this.reorderSourcesHierarchy(targetLang);

      if (savedTime > 0.5) {
        const loadSeq = this.engineLoadSeq;
        const restore = () => {
          if (this.destroyed || this.audioSearchSeq !== seq || this.engineLoadSeq !== loadSeq) return;
          this.seek(savedTime);
          if (wasPlaying) void this.play();
        };
        if (this.video.readyState >= 1) restore();
        else this.video.addEventListener('loadedmetadata', restore, { once: true });
      } else if (wasPlaying) {
        void this.play();
      }

      if (nativeMatch && nativeMatch.lang !== 'und') this.recordDiscoveredAudioLangs(cand, [nativeMatch.lang]);
      else if (measuredSingleLanguageMatches) this.recordDiscoveredAudioLangs(cand, [targetLang]);
      const matchedTrack =
        externalMatch ?? nativeMatch ?? selectedChoice ?? {
          id: `source:${targetLang}`,
          kind: 'source' as const,
          lang: targetLang,
          label: displayLabel,
          ref: targetLang,
          default: true,
        };
      if (!reportOnlySelection) this.currentAudio = matchedTrack;
      else if (this.currentAudio?.reported) this.currentAudio = null;
      if (this.input.config.persistAudio && targetLang !== 'und') savePreferredAudio(targetLang);

      this.emit('sourceChange', {
        id: cand.id,
        sourceId: cand.sourceId,
        label: cand.label,
        type: cand.type,
        quality: cand.quality,
        manual: false,
      });
      if (!reportOnlySelection) {
        this.emit('audioChange', {
          id: matchedTrack.id,
          lang: matchedTrack.lang,
          label: matchedTrack.label,
          kind: matchedTrack.kind,
        });
      }
      return true;
    };

    const rejectedFingerprints = new Set<string>();
    const triedEngineIds = new Set<string>();
    // Every lane this search attached (i.e. whose engine was torn down to
    // verify the language) must be reloaded if it ends up as the fallback —
    // otherwise the <video> element is left on a dead engine with no src event.
    const attachedViaProbe = new Set<string>();

    // Phase A: race each manually selected provider family first, then allow
    // cross-provider fallback. Within either tier the fastest candidates win.
    const fetchPool = candidates.filter((c) => this.canPreProbeViaFetch(c));
    const fetchPools = this.manualSourceGroup
      ? [
          fetchPool.filter((candidate) => candidate.sourceId === this.manualSourceGroup),
          fetchPool.filter((candidate) => candidate.sourceId !== this.manualSourceGroup),
        ]
      : [fetchPool];
    for (let poolIndex = 0; poolIndex < fetchPools.length; poolIndex++) {
      const pool = fetchPools[poolIndex];
      let cursor = 0;
      while (cursor < pool.length) {
        if (this.destroyed || this.audioSearchSeq !== seq) return false;

        const wave: SourceOption[] = [];
        const waveFps = new Set<string>();
        while (cursor < pool.length && wave.length < 8) {
          const candidate = pool[cursor++];
          if (this.isCandidateFailed(candidate)) continue;
          const fp = candidate.fingerprint || candidate.id;
          if (rejectedFingerprints.has(fp) || waveFps.has(fp)) continue;
          waveFps.add(fp);
          wave.push(candidate);
        }
        if (!wave.length) continue;

        const { winners, failed, rejected } = await this.raceCandidatesBatch(
          wave, targetLang, 3_200, allowReportedSourceChoice,
        );
        this.attemptPulseAt = Date.now();
        if (this.destroyed || this.audioSearchSeq !== seq) return false;

        for (const failedOption of failed) this.markCandidateFailed(failedOption);
        for (const rejectedOption of rejected) {
          triedEngineIds.add(rejectedOption.id);
          if (rejectedOption.fingerprint) rejectedFingerprints.add(rejectedOption.fingerprint);
        }

        if (winners.length > 0) {
          for (const winner of winners) {
            if (this.destroyed || this.audioSearchSeq !== seq) return false;
            if (this.isCandidateFailed(winner)) continue;
            const fp = winner.fingerprint;
            if (fp && rejectedFingerprints.has(fp)) continue;

            triedEngineIds.add(winner.id);
            attachedViaProbe.add(winner.id);
            const attachRes = await this.probeRawCandidateForLanguage(
              winner, targetLang, seq, savedTime > 0.5 ? savedTime : undefined, allowReportedSourceChoice,
            );
            if (this.destroyed || this.audioSearchSeq !== seq) return false;
            if (attachRes.ok) {
              if (await finalizeChosenCandidate(winner)) return true;
              if (fp) rejectedFingerprints.add(fp);
              continue;
            }
            if (attachRes.loadFailed) this.markCandidateFailed(winner);
            if (fp) rejectedFingerprints.add(fp);
          }
          // Do NOT reject the other wave entries here. raceCandidatesBatch may
          // have aborted them before their manifests answered. Phase B below must
          // still give every untried candidate a real engine-level opportunity.
        }
      }
      if (this.manualSourceGroup && poolIndex === 0) {
        // A cross-origin selected provider may not be fetch-probeable. Give its
        // remaining candidates an engine-level attempt before racing other
        // providers, so a manual choice is not bypassed just because of CORS.
        for (const candidate of candidates) {
          if (candidate.sourceId !== this.manualSourceGroup) continue;
          if (triedEngineIds.has(candidate.id) || this.isCandidateFailed(candidate)) continue;
          if (candidate.fingerprint && rejectedFingerprints.has(candidate.fingerprint)) continue;

          triedEngineIds.add(candidate.id);
          attachedViaProbe.add(candidate.id);
          const result = await this.probeRawCandidateForLanguage(
            candidate, targetLang, seq, savedTime > 0.5 ? savedTime : undefined, allowReportedSourceChoice,
          );
          if (this.destroyed || this.audioSearchSeq !== seq) return false;
          if (result.ok) {
            if (await finalizeChosenCandidate(candidate)) return true;
            if (candidate.fingerprint) rejectedFingerprints.add(candidate.fingerprint);
          } else if (result.loadFailed) {
            this.markCandidateFailed(candidate);
          } else if (candidate.fingerprint) {
            rejectedFingerprints.add(candidate.fingerprint);
          }
        }
      }
    }

    // Phase B: Engine-level fallback for any remaining untried / external-origin candidates
    for (const cand of candidates) {
      if (this.destroyed || this.audioSearchSeq !== seq) return false;
      if (triedEngineIds.has(cand.id) || this.isCandidateFailed(cand)) continue;
      if (cand.fingerprint && rejectedFingerprints.has(cand.fingerprint)) continue;

      attachedViaProbe.add(cand.id);
      const probeResult = await this.probeRawCandidateForLanguage(
        cand, targetLang, seq, savedTime > 0.5 ? savedTime : undefined, allowReportedSourceChoice,
      );
      if (this.destroyed || this.audioSearchSeq !== seq) return false;

      if (probeResult.ok) {
        if (await finalizeChosenCandidate(cand)) return true;
        if (cand.fingerprint) rejectedFingerprints.add(cand.fingerprint);
        continue;
      }

      if (probeResult.loadFailed) {
        this.markCandidateFailed(cand);
      } else if (cand.fingerprint) {
        rejectedFingerprints.add(cand.fingerprint);
      }
    }

    // All current candidates were searched and none could play targetLang.
    // Keep it as the viewer's requested preference: the actual audio state below
    // still reflects the fallback stream, while a later manual server pick or
    // late source discovery can retry this language instead of forgetting it.
    this.activeProbe = null;
    // This episode of searching found nothing for the requested language.
    // Re-running the full gauntlet on every subsequent lane failure is the
    // "switching forever" churn; failover takes the plain language-ranked path.
    this.languageSearchDeadended = true;

    const cleanName = displayLabel || languageLabel(targetLang);
    const unavailableMessage = `No ${cleanName} audio was found in the available sources.`;

    if (manualPreserve) {
      // Unsatisfiable manual pick: keep the viewer exactly where they were.
      const intact =
        !attachedViaProbe.has(manualPreserve.source.id) &&
        this.currentSource?.id === manualPreserve.source.id &&
        !this.isCandidateFailed(this.currentSource!);
      if (intact) {
        this.shell.dataset.buffering = 'false';
        this.emit(this.video.paused ? 'pause' : 'play');
      } else {
        await this.activateSourceOption(manualPreserve.source, manualPreserve.time > 0.5);
        if (manualPreserve.time > 0.5 && manualPreserve.playing) {
          void this.play();
        } else {
          this.emit(this.video.paused ? 'pause' : 'play');
        }
      }
      this.emit('audio:unavailable', {
        lang: targetLang,
        label: cleanName,
        triedSources: candidates.length,
        message: unavailableMessage,
        manual: true,
      });
      return false;
    }

    // Restore playable video so the player does not remain on a dead/unloaded screen
    const fallbackOpt =
      prevWorkingSource ?? this.sources.find((s) => !this.isCandidateFailed(s)) ?? null;
    if (fallbackOpt && this.manualSourceGroup && fallbackOpt.sourceId !== this.manualSourceGroup) {
      this.manualSourceGroup = null;
    }
    if (!fallbackOpt) {
      this.recoverExhaustedSources();
    }

    const fallbackNeedsReload =
      fallbackOpt &&
      (fallbackOpt.id !== this.currentSource?.id ||
        this.isCandidateFailed(this.currentSource!) ||
        // The probe tore this lane down; it cannot be resumed with a pause/play emit.
        attachedViaProbe.has(fallbackOpt.id));
    if (fallbackOpt && fallbackNeedsReload) {
      // Do not clear the buffering flag here: the engine needs to re-attach,
      // and the UI flips it off on the real 'playing' event.
      await this.activateSourceOption(fallbackOpt, savedTime > 0.5);
      if (savedTime > 0.5 && wasPlaying) {
        void this.play();
      } else {
        this.emit(this.video.paused ? 'pause' : 'play');
      }
    } else if (fallbackOpt) {
      this.shell.dataset.buffering = 'false';
      this.emit(this.video.paused ? 'pause' : 'play');
    }

    if (manualRequest) {
      this.emit('audio:unavailable', {
        lang: targetLang,
        label: cleanName,
        triedSources: candidates.length,
        message: unavailableMessage,
        manual: true,
      });
    }
    return false;
  }

  private probeRawCandidateForLanguage(
    opt: SourceOption,
    targetLang: string,
    seq: number,
    startHintSec?: number,
    allowReportedSourceChoice = false,
  ): Promise<{ ok: boolean; loadFailed?: boolean; timedOut?: boolean }> {
    return new Promise((resolve) => {
      let settled = false;
      // Peak-hour lanes can take longer to parse than the original fixed 4.2s
      // budget. Derive the budget from the lane's own manifest timeout instead
      // of guessing: slow/hevc lanes get up to 12s, ordinary lanes 7s. A timeout
      // is reported separately from a real load failure so the lane is not
      // banished for the whole session over one slow attempt.
      const probeBudget = Math.min(12_000, Math.max(4_200, playbackTimeouts(opt.traits).manifest + 1_500));
      const timer = window.setTimeout(() => {
        finish({ ok: false, loadFailed: false, timedOut: true });
      }, probeBudget);

      const finish = (res: { ok: boolean; loadFailed?: boolean; timedOut?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.activeProbe?.seq === seq && this.activeProbe.opt.id === opt.id) {
          this.activeProbe = null;
        }
        resolve(res);
      };

      this.activeProbe = { seq, targetLang, opt, allowReportedSourceChoice, settle: finish };

      const cfg = this.input.config;
      this.currentSource = opt;
      cfg.src = opt.url;
      cfg.server = opt.id;
      cfg.audioTracks = opt.audioTracks?.map((a) => ({ lang: a.lang, label: a.label, url: a.url })) ?? [];
      cfg.subsrc = opt.subtitles?.map((s) => ({ lang: s.lang, label: s.label, url: s.url })) ?? [];

      const engineHint = opt.type === 'mp4' ? 'native' : opt.type;
      void this.load(opt.url, engineHint, startHintSec);
    });
  }

  async setSubtitle(idOrLang: string | null): Promise<boolean> {
    if (idOrLang === null) {
      this.subtitleExplicitlyOff = true;
      this.subtitlePreferredLang = null;
      this.subtitleManualTrackId = null;
      this.subtitleManualSourceKey = this.subtitleSourceKey;
      this.subtitleMatchSeq++;
      this.subtitleRequestSeq++;
      this.currentSubtitle = null;
      this.cues = [];
      this.renderer?.setCues(this.cues);
      this.renderer?.setEnabled(false);
      void this.assRenderer?.clear();
      if (this.hls) this.hls.subtitleTrack = -1;
      this.emit('subtitleChange', { id: null, lang: null });
      return true;
    }

    const exactTrack = this.subtitleTracks.find((t) => t.id === idOrLang);
    const candidates = exactTrack
      ? [exactTrack]
      : this.subtitleTracks.filter((track) =>
          track.lang === idOrLang || track.lang.split('-')[0] === String(idOrLang).split('-')[0],
        );
    if (!candidates.length) return false;

    this.subtitleExplicitlyOff = false;
    this.subtitlePreferredLang = candidates[0].lang;
    const matchSeq = ++this.subtitleMatchSeq;
    let ranked: Array<{ track: SubtitleTrack; loaded?: LoadedSubtitle }> = [
      { track: exactTrack ?? candidates[0] },
    ];
    if (!exactTrack) {
      ranked = await this.rankSubtitleCandidates(candidates, this.getSubtitleStreamDuration());
      if (this.destroyed || matchSeq !== this.subtitleMatchSeq) return false;
      if (!ranked.length) ranked = [{ track: candidates[0], loaded: undefined }];
    }

    if (this.destroyed || matchSeq !== this.subtitleMatchSeq) return false;
    for (const candidate of ranked) {
      this.subtitleManualTrackId = candidate.track.id;
      this.subtitleManualSourceKey = this.subtitleSourceKey;
      if (await this.applySubtitleTrack(candidate.track, candidate.loaded)) return true;
      if (this.destroyed || matchSeq !== this.subtitleMatchSeq) return false;
    }
    return false;
  }

  private async applySubtitleTrack(track: SubtitleTrack, preloaded?: LoadedSubtitle): Promise<boolean> {
    const requestSeq = ++this.subtitleRequestSeq;
    try {
      const loaded = preloaded ?? await this.loadSubtitleTrack(track);
      if (this.destroyed || requestSeq !== this.subtitleRequestSeq) return false;

      if (loaded.format === 'ass') {
        if (!loaded.assContent || !this.assRenderer) throw new Error('ASS renderer unavailable');
        const rendered = await this.assRenderer.setTrack(
          loaded.assContent,
          () => !this.destroyed && requestSeq === this.subtitleRequestSeq,
        );
        if (!rendered || this.destroyed || requestSeq !== this.subtitleRequestSeq) return false;
      } else {
        await this.assRenderer?.clear();
        if (this.destroyed || requestSeq !== this.subtitleRequestSeq) return false;
      }

      // The DOM overlay remains the VTT/SRT renderer. ASS keeps its own canvas;
      // never render its partially parsed cue list on top of libass output.
      this.cues = loaded.cues;
      this.currentSubtitle = track;
      this.renderer?.setEnabled(true);
      this.renderer?.setCues(this.cues);
      this.applyLearnedSubtitleOffset();
      this.emit('subtitleChange', { id: track.id, lang: track.lang, label: track.label });
      return true;
    } catch (err) {
      if (this.destroyed || requestSeq !== this.subtitleRequestSeq) return false;
      const error = err as { name?: string; message?: string };
      const message = error?.name === 'AbortError' || error?.name === 'TimeoutError'
        ? 'Subtitle request timed out'
        : /^HTTP \d{3}$/.test(error?.message ?? '')
          ? `Subtitle request failed (${error.message})`
          : error?.message === 'subtitle response too large'
            ? 'Subtitle response exceeded the size limit'
            : error?.message === 'no subtitle cues found'
              ? 'No readable captions were found in this track'
              : 'Subtitle track could not be loaded';
      // Caption retrieval is non-fatal to playback. Keep this local-only event
      // separate from `error`, which embedding hosts use for player failover.
      this.emit('subtitleError', { code: 'subtitle-load-failed', lang: track.lang, message });
      return false;
    }
  }

  setSubtitleStyle(patch: Partial<SubtitleStyle>): void {
    this.renderer?.setStyle(patch);
    if (this.input.config.persistSubs) {
      const s = this.renderer?.getStyle();
      if (s) saveStoredStyle(s);
    }
  }

  resetSubtitleStyle(): void {
    this.renderer?.replaceStyle({ ...DEFAULT_SUB_STYLE });
  }
  getSubtitleStyle(): SubtitleStyle {
    return this.renderer?.getStyle() ?? { ...DEFAULT_SUB_STYLE };
  }

  setQuality(mode: string | number): void {
    const want = String(mode);
    if (want === 'auto' || want === '-1') {
      this.pendingQualityHeight = null;
      this.pendingQualitySourceId = null;
      this.qualityMode = 'auto';
      if (this.hls) this.hls.currentLevel = -1;
      else if (this.dash) this.dash.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: true } } } });
      this.emit('qualityChange', { mode: 'auto', effectiveHeight: this.effectiveHeight });
      this.maybeUpgradeToBetterLateSource();
      return;
    }
    const height = Number(want);
    if (!Number.isFinite(height) || height <= 0) return;
    this.lateSourceUpgradePending = false;
    this.clearLateSourceUpgradeWait();
    const selectableLevels = this.qualityLevels.filter(level => level.height > 0);
    const level =
      selectableLevels.find((l) => l.height === height) ??
      [...selectableLevels].sort((a, b) => Math.abs(a.height - height) - Math.abs(b.height - height))[0];
    if (!level) {
      const measuredLadder = this.currentSource?.qualityLabelsUnreliable
        ? []
        : this.currentSource?.qualityLadder ?? [];
      if (!selectableLevels.length && measuredLadder.includes(height)) {
        this.pendingQualityHeight = height;
        this.pendingQualitySourceId = this.currentSource?.id ?? null;
        this.qualityMode = String(height);
        this.emit('qualityChange', { mode: this.qualityMode, effectiveHeight: this.effectiveHeight });
      }
      return;
    }
    this.pendingQualityHeight = null;
    this.pendingQualitySourceId = null;
    // Manual selection cuts over immediately: the forward buffer is flushed and
    // re-loaded at the chosen rendition. Fragment-boundary switching (nextLevel /
    // replace=false) was tried and reverted — on fully buffered VOD no further
    // fragment is ever requested, so an explicit pick could never take effect
    // (caught by the DASH browser regression on a 12 s fully-buffered clip).
    if (this.hls) {
      this.hls.currentLevel = level.id;
    } else if (this.dash) {
      this.dash.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: false } } } });
      this.dash.setRepresentationForTypeByIndex('video', level.id, true);
    }
    this.qualityMode = String(level.height);
    // The rendered height is updated by the engine switch event, not by the click.
    this.emit('qualityChange', { mode: this.qualityMode, effectiveHeight: this.effectiveHeight });
  }

  /** Apply a menu choice made from measured master evidence once the engine publishes selectable levels. */
  private applyPendingQuality(): void {
    const height = this.pendingQualityHeight;
    if (height === null) return;
    if (!this.currentSource || this.currentSource.id !== this.pendingQualitySourceId) {
      this.pendingQualityHeight = null;
      this.pendingQualitySourceId = null;
      if (this.qualityMode === String(height)) this.qualityMode = 'auto';
      return;
    }
    const selectable = this.qualityLevels.filter(level => level.height > 0);
    if (!selectable.length) return;
    this.pendingQualityHeight = null;
    this.pendingQualitySourceId = null;
    if (!selectable.some(level => level.height === height)) {
      this.qualityMode = 'auto';
      this.emit('qualityChange', { mode: 'auto', effectiveHeight: this.effectiveHeight });
      return;
    }
    this.setQuality(height);
  }

  async togglePip(): Promise<boolean> {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await this.video.requestPictureInPicture();
      return true;
    } catch (err) {
      this.emit('error', { code: 'pip-failed', message: String(err) });
      return false;
    }
  }

  async fullscreen(on = true): Promise<void> {
    const video = this.video as HTMLVideoElement & WebKitVideoFullscreen;
    try {
      if (on && !this.isFullscreenActive()) {
        if (typeof this.shell.requestFullscreen === 'function' && document.fullscreenEnabled !== false) {
          await this.shell.requestFullscreen();
          this.lockLandscapeOrientation();
        } else if (typeof video.webkitEnterFullscreen === 'function') {
          // iPhone Safari only offers native <video> fullscreen on older iOS
          // versions. Keep the player action usable rather than hiding it just
          // because the surrounding shell cannot enter fullscreen.
          video.webkitEnterFullscreen();
        } else {
          throw new Error('Fullscreen is not supported');
        }
      } else if (!on && this.isNativeVideoFullscreen()) {
        if (typeof video.webkitExitFullscreen === 'function') video.webkitExitFullscreen();
        this.unlockLandscapeOrientation();
      } else if (!on && document.fullscreenElement) {
        this.unlockLandscapeOrientation();
        await document.exitFullscreen();
      }
    } catch (err) {
      this.emit('error', { code: 'fullscreen-failed', message: String(err) });
    }
  }

  private lockLandscapeOrientation(): void {
    try {
      const ori = (
        globalThis.screen as unknown as {
          orientation?: { lock?: (mode: string) => Promise<void> };
        }
      )?.orientation;
      ori?.lock?.('landscape')?.catch?.(() => {});
    } catch {
      /* ignore on desktop / unsupported browsers */
    }
  }

  private unlockLandscapeOrientation(): void {
    try {
      const ori = (
        globalThis.screen as unknown as {
          orientation?: { unlock?: () => void };
        }
      )?.orientation;
      ori?.unlock?.();
    } catch {
      /* ignore */
    }
  }

  getZoomMode(): 'fit' | 'cover' | 'stretch' {
    return this.zoomMode;
  }

  setZoomMode(mode: 'fit' | 'cover' | 'stretch'): void {
    const clean = mode === 'stretch' ? 'stretch' : mode === 'cover' ? 'cover' : 'fit';
    if (this.zoomMode === clean && this.shell.dataset.zoom === clean) return;
    this.zoomMode = clean;
    this.shell.dataset.zoom = clean;
    this.emit('zoomChange', { mode: clean });
  }

  getAudioBoost(): number {
    return this.audioBoostPct;
  }

  setAudioBoost(pct: number): void {
    const clamped = Math.round(Math.max(100, Math.min(200, Number(pct) || 100)));
    this.audioBoostPct = clamped;

    if (clamped <= 100 && !this.audioBoostCtx) {
      this.emit('audioBoostChange', { pct: 100 });
      return;
    }

    try {
      if (!this.audioBoostCtx) {
        const AudioCtx =
          globalThis.AudioContext ??
          (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          const srcNode = ctx.createMediaElementSource(this.video);
          const shelf = ctx.createBiquadFilter();
          shelf.type = 'highshelf';
          shelf.frequency.value = 2200;
          shelf.gain.value = 0;

          const limiter = ctx.createDynamicsCompressor();
          limiter.threshold.value = -2.5;
          limiter.knee.value = 6;
          limiter.ratio.value = 14;
          limiter.attack.value = 0.003;
          limiter.release.value = 0.14;

          const gain = ctx.createGain();
          gain.gain.value = 1;

          srcNode.connect(shelf);
          shelf.connect(limiter);
          limiter.connect(gain);
          gain.connect(ctx.destination);

          this.audioBoostCtx = ctx;
          this.audioBoostShelf = shelf;
          this.audioBoostGain = gain;
        }
      }

      if (this.audioBoostCtx && this.audioBoostCtx.state === 'suspended') {
        void this.audioBoostCtx.resume().catch(() => {});
      }
      if (this.audioBoostGain) {
        this.audioBoostGain.gain.value = clamped / 100;
      }
      if (this.audioBoostShelf) {
        this.audioBoostShelf.gain.value = ((clamped - 100) / 100) * 3.5;
      }
    } catch {
      /* ignore WebAudio limitation on restricted environments */
    }

    this.emit('audioBoostChange', { pct: clamped });
  }

  getSubtitleOffset(): number {
    return this.subtitleOffsetSec;
  }

  setSubtitleOffset(sec: number): void {
    const clean = Math.round(Math.max(-30, Math.min(30, Number(sec) || 0)) * 20) / 20;
    this.subtitleOffsetSec = Object.is(clean, -0) ? 0 : clean;
    this.renderer?.refresh();
    this.assRenderer?.setTimeOffset(-this.subtitleOffsetSec);
    this.emit('subtitleOffsetChange', { offsetSec: this.subtitleOffsetSec });
    // Remember the dial-in for this provider + language so the next episode
    // opens already synced instead of asking the viewer to redo it.
    const key = this.currentSubtitleSyncKey();
    if (key) learnSubtitleOffset(this.resolveSubSyncStorage(), key, this.subtitleOffsetSec);
  }

  private resolveSubSyncStorage(): SubSyncStorage | null {
    if (this.subSyncStorage) return this.subSyncStorage;
    try {
      return (globalThis as { localStorage?: SubSyncStorage }).localStorage ?? null;
    } catch {
      return null;
    }
  }

  private currentSubtitleSyncKey(): string | null {
    const track = this.currentSubtitle;
    if (!track) return null;
    const sourceId = this.currentSource?.sourceId ?? this.subtitleSourceKey;
    if (!sourceId) return null;
    return subSyncKey(sourceId, track);
  }

  /** Re-apply a previously learned offset when the same provider track loads. */
  private applyLearnedSubtitleOffset(): void {
    const key = this.currentSubtitleSyncKey();
    if (!key) return;
    const learned = recallSubtitleOffset(this.resolveSubSyncStorage(), key);
    if (learned !== null && learned !== this.subtitleOffsetSec) {
      this.setSubtitleOffset(learned);
    }
  }

  nudgeSubtitleOffset(deltaSec: number): number {
    this.setSubtitleOffset(this.subtitleOffsetSec + deltaSec);
    return this.subtitleOffsetSec;
  }

  getSeasonCatalog(season?: number): SeasonCatalogInfo | null {
    const s = Math.max(1, Math.floor(season ?? this.input.config.season ?? 1));
    return this.seasonCatalogCache.get(s) ?? null;
  }

  getNextEpisodeTarget(): NextEpisodeTarget | null {
    return this.nextEpisodeTarget;
  }

  async fetchSeasonEpisodes(seasonInput?: number): Promise<SeasonCatalogInfo> {
    const cfg = this.input.config;
    const tmdbId = String(cfg.tmdb || this.mediaInfo?.tmdbId || '');
    const season = Math.max(1, Math.floor(seasonInput ?? cfg.season ?? this.mediaInfo?.season ?? 1));

    const cached = this.seasonCatalogCache.get(season);
    if (cached) {
      this.recomputeNextEpisodeTarget();
      return cached;
    }

    const synthesizeFallback = (): SeasonCatalogInfo => {
      const curEp = Math.max(1, Number(cfg.episode ?? this.mediaInfo?.episode ?? 1));
      const knownSeasons = this.mediaInfo?.seasons?.length
        ? this.mediaInfo.seasons
        : [{ seasonNumber: season, name: `Season ${season}`, episodeCount: Math.max(12, curEp + 2) }];
      const seasonMeta = knownSeasons.find((x) => x.seasonNumber === season);
      const count = Math.max(seasonMeta?.episodeCount || 0, season === (cfg.season ?? 1) ? curEp + 2 : 12, 12);
      const episodes: EpisodeItemInfo[] = [];
      for (let i = 1; i <= count; i++) {
        episodes.push({
          episodeNumber: i,
          seasonNumber: season,
          name:
            season === (cfg.season ?? 1) && i === curEp && this.mediaInfo?.episodeName
              ? this.mediaInfo.episodeName
              : `Episode ${i}`,
          overview: '',
          runtime: null,
          rating: null,
          airDate: '',
          still: null,
        });
      }
      return { tmdbId, season, seasons: knownSeasons, episodes };
    };

    if (!tmdbId) {
      const syn = synthesizeFallback();
      this.seasonCatalogCache.set(season, syn);
      this.recomputeNextEpisodeTarget();
      this.emit('episodesCatalog', syn);
      return syn;
    }

    try {
      const apiBase = cfg.api || '/api/v1/playback';
      const epUrl = new URL('/api/v1/episodes', new URL(apiBase, window.location.href));
      epUrl.searchParams.set('tmdb', tmdbId);
      epUrl.searchParams.set('s', String(season));
      if (cfg.nonce) epUrl.searchParams.set('nonce', String(cfg.nonce));

      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cfg.pltoken) headers['X-Playback-Token'] = String(cfg.pltoken);
      const canOpenEnvelope =
        Boolean(cfg.pltoken && cfg.nonce) &&
        typeof globalThis.crypto?.subtle?.decrypt === 'function';
      if (canOpenEnvelope) headers['X-Elfura-Envelope'] = '1';

      const res = await fetch(epUrl.toString(), { headers });
      if (res.ok) {
        type EpEnvelope = Partial<SeasonCatalogInfo> & { ok?: boolean; s?: number; p?: string };
        const raw = (await res.json()) as EpEnvelope;
        const data: EpEnvelope =
          raw?.s === 1 && typeof raw.p === 'string' && cfg.pltoken && cfg.nonce
            ? await openSealedEnvelope<EpEnvelope>(raw.p, String(cfg.pltoken), String(cfg.nonce))
            : raw;

        if (data?.ok && Array.isArray(data.episodes) && data.episodes.length > 0) {
          const cat: SeasonCatalogInfo = {
            tmdbId,
            season,
            seasons:
              Array.isArray(data.seasons) && data.seasons.length > 0
                ? data.seasons
                : [{ seasonNumber: season, name: `Season ${season}`, episodeCount: data.episodes.length }],
            episodes: data.episodes,
          };
          this.seasonCatalogCache.set(season, cat);
          this.recomputeNextEpisodeTarget();
          this.emit('episodesCatalog', cat);
          return cat;
        }
      }
    } catch {
      /* fall through to synthesized episode list */
    }

    const syn = synthesizeFallback();
    this.seasonCatalogCache.set(season, syn);
    this.recomputeNextEpisodeTarget();
    this.emit('episodesCatalog', syn);
    return syn;
  }

  private recomputeNextEpisodeTarget(): void {
    const cfg = this.input.config;
    const isTv = (cfg.mediaType || this.mediaInfo?.type) === 'tv';
    if (!isTv) {
      this.nextEpisodeTarget = null;
      this.emit('nextEpisodeReady', null);
      return;
    }

    const curS = Math.max(1, Number(cfg.season ?? this.mediaInfo?.season ?? 1));
    const curE = Math.max(1, Number(cfg.episode ?? this.mediaInfo?.episode ?? 1));
    const cat = this.seasonCatalogCache.get(curS);

    let next: NextEpisodeTarget | null = null;
    if (cat && cat.episodes.length > 0) {
      const inSeason = cat.episodes.find((e) => e.episodeNumber === curE + 1);
      if (inSeason) {
        next = { season: curS, episode: inSeason.episodeNumber, name: inSeason.name };
      } else {
        const nextSeason = cat.seasons.find((s) => s.seasonNumber === curS + 1 && s.episodeCount > 0);
        if (nextSeason) {
          next = { season: nextSeason.seasonNumber, episode: 1, name: `${nextSeason.name} · E1` };
        }
      }
    } else {
      next = { season: curS, episode: curE + 1 };
    }

    this.nextEpisodeTarget = next;
    this.emit('nextEpisodeReady', next);
  }

  /**
   * Advance the configured AniList episode number for a target TMDB episode.
   * TMDB season/episode stays separate in every playback request. Within a
   * season, the AniList number advances by the same local delta; across seasons,
   * TMDB episode counts estimate the series-wide position when the same AniList
   * media ID spans those episodes.
   */
  private anilistEpisodeForTarget(targetSeason: number, targetEpisode: number): number | undefined {
    const cfg = this.input.config;
    const currentAniListEpisode = Number(cfg.anilistEpisode);
    if (!Number.isSafeInteger(currentAniListEpisode) || currentAniListEpisode < 1 || currentAniListEpisode > 5000) {
      return undefined;
    }

    const currentSeason = Math.max(1, Math.floor(Number(cfg.season ?? this.mediaInfo?.season ?? 1)));
    const currentEpisode = Math.max(1, Math.floor(Number(cfg.episode ?? this.mediaInfo?.episode ?? 1)));
    const season = Math.max(1, Math.floor(Number(targetSeason) || 1));
    const episode = Math.max(1, Math.floor(Number(targetEpisode) || 1));
    let episodeDelta: number;

    if (season === currentSeason) {
      episodeDelta = episode - currentEpisode;
    } else {
      const cachedSeasons = [...this.seasonCatalogCache.values()]
        .find((catalog) => Array.isArray(catalog.seasons) && catalog.seasons.length > 0)?.seasons;
      const seasons = this.mediaInfo?.seasons?.length ? this.mediaInfo.seasons : cachedSeasons ?? [];
      const episodeCounts = new Map<number, number>();
      for (const item of seasons) {
        if (
          Number.isSafeInteger(item.seasonNumber) && item.seasonNumber >= 1 &&
          Number.isSafeInteger(item.episodeCount) && item.episodeCount >= 0
        ) {
          episodeCounts.set(item.seasonNumber, item.episodeCount);
        }
      }
      const seriesEpisodeNumber = (seasonNumber: number, episodeNumber: number): number | null => {
        if (!episodeCounts.has(seasonNumber)) return null;
        let absolute = episodeNumber;
        for (let previousSeason = 1; previousSeason < seasonNumber; previousSeason++) {
          const count = episodeCounts.get(previousSeason);
          if (count === undefined) return null;
          absolute += count;
        }
        return absolute;
      };
      const currentOrdinal = seriesEpisodeNumber(currentSeason, currentEpisode);
      const targetOrdinal = seriesEpisodeNumber(season, episode);
      if (currentOrdinal === null || targetOrdinal === null) return undefined;
      episodeDelta = targetOrdinal - currentOrdinal;
    }

    const resolved = currentAniListEpisode + episodeDelta;
    return Number.isSafeInteger(resolved) && resolved >= 1 && resolved <= 5000 ? resolved : undefined;
  }

  private async prewarmNextEpisode(): Promise<void> {
    const cfg = this.input.config;
    if (!cfg.tmdb || this.destroyed) return;
    const target = this.nextEpisodeTarget;
    if (!target) return;

    const generation = this.episodeGeneration;
    const key = `${cfg.tmdb}:${target.season}:${target.episode}`;
    if (this.prewarmedKeyTriggered === key) return;
    this.prewarmedKeyTriggered = key;

    try {
      const apiBase = cfg.api || '/api/v1/playback';
      const apiUrl = new URL(apiBase, window.location.href);
      apiUrl.searchParams.set('type', 'tv');
      apiUrl.searchParams.set('tmdb', String(cfg.tmdb));
      apiUrl.searchParams.set('s', String(target.season));
      apiUrl.searchParams.set('e', String(target.episode));
      if (cfg.anilist) apiUrl.searchParams.set('anilist', String(cfg.anilist));
      const targetAniListEpisode = this.anilistEpisodeForTarget(target.season, target.episode);
      if (targetAniListEpisode !== undefined) {
        apiUrl.searchParams.set('anilistEpisode', String(targetAniListEpisode));
      }
      if (cfg.source) apiUrl.searchParams.set('source', String(cfg.source));
      const prefLang =
        this.desiredAudioLang ??
        (cfg.lang ? String(cfg.lang) : null) ??
        loadPreferredAudio();
      if (prefLang && prefLang !== 'und') apiUrl.searchParams.set('lang', prefLang);
      if (cfg.nonce) apiUrl.searchParams.set('nonce', String(cfg.nonce));

      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cfg.pltoken) headers['X-Playback-Token'] = String(cfg.pltoken);
      const canOpenEnvelope =
        Boolean(cfg.pltoken && cfg.nonce) &&
        typeof globalThis.crypto?.subtle?.decrypt === 'function';
      if (canOpenEnvelope) headers['X-Elfura-Envelope'] = '1';

      const res = await fetch(apiUrl.toString(), { headers });
      if (!res.ok || this.destroyed) return;

      type PlaybackPayloadShape = {
        ok?: boolean;
        s?: number;
        p?: string;
        media?: TitleMediaInfo;
        primary?: SourceOption;
        sources?: SourceOption[];
        sourceGroups?: string[];
        pendingSources?: string[];
        waveUpdates?: boolean;
        segments?: { intro?: [number, number]; outro?: [number, number]; recap?: [number, number] };
      };
      const rawJson = (await res.json()) as PlaybackPayloadShape;
      const data: PlaybackPayloadShape =
        rawJson?.s === 1 && typeof rawJson.p === 'string' && cfg.pltoken && cfg.nonce
          ? await openSealedEnvelope<PlaybackPayloadShape>(
              rawJson.p,
              String(cfg.pltoken),
              String(cfg.nonce),
            )
          : rawJson;

      if (!data?.ok || !data.sources?.length || this.destroyed || generation !== this.episodeGeneration) return;

      const resolveSource = (opt: SourceOption): SourceOption => this.resolveSourceOption(opt);
      const topCandidate = resolveSource(data.primary ?? data.sources[0]);
      // Warm the manifest in RAM so hls.js starts playback in ~0.2s when clicked
      if (this.canPreProbeViaFetch(topCandidate)) {
        const ctrl = new AbortController();
        void this.probeCandidateViaFetch(
          topCandidate,
          prefLang && prefLang !== 'und' ? canonLang(prefLang) : null,
          ctrl.signal,
        ).catch(() => {});
      }

      this.prewarmedNext = {
        season: target.season,
        episode: target.episode,
        media: data.media,
        sources: data.sources.map(resolveSource),
        fastest: topCandidate,
        sourceGroups: data.sourceGroups,
        pendingSources: data.pendingSources,
        waveUpdates: data.waveUpdates,
        segments: data.segments,
      };
    } catch {
      /* non-fatal background pre-warm */
    }
  }

  async loadEpisode(seasonInput: number, episodeInput: number): Promise<void> {
    if (this.destroyed) return;
    const cfg = this.input.config;
    const season = Math.max(1, Math.floor(Number(seasonInput) || 1));
    const episode = Math.max(1, Math.floor(Number(episodeInput) || 1));
    const previous = { season: Number(cfg.season ?? 1), episode: Number(cfg.episode ?? 1) };
    // Re-selecting the current episode is not an episode change and must not
    // erase a deliberate resume point or emit a misleading host notification.
    if (cfg.mediaType === 'tv' && previous.season === season && previous.episode === episode) return;
    const hasAniListEpisodeOverride = cfg.anilistEpisode !== undefined;
    const nextAniListEpisode = this.anilistEpisodeForTarget(season, episode);
    const pre = this.prewarmedNext;
    const generation = ++this.episodeGeneration;
    this.manualSourceGroup = null;
    this.manualSourceAutoUpgradeBlocked = false;
    this.lateSourceUpgradeAttempted = false;
    this.lateSourceUpgradePending = false;
    this.clearLateSourceUpgradeWait();
    this.clearLateSourceUpgradeInFlight();
    this.clearLateSourceUpgradeProbe();

    // An episode is a new timeline. Stop the old source and invalidate every
    // outstanding resolver, audio race, queued seek restore and prewarm before
    // using the new title. Same-episode source/audio switches still preserve time.
    this.resolveGeneration++;
    this.resolveAbort?.abort();
    this.resolveAbort = null;
    this.lateHydrationToken++;
    this.audioSearchSeq++;
    this.activeProbe?.settle({ ok: false, loadFailed: true });
    this.activeProbe = null;
    this.engineLoadSeq++;
    this.teardownEngine();
    this.video.pause();
    this.video.onerror = null;
    this.video.removeAttribute('src');
    this.video.load();
    this.currentSource = null;
    this.sources = [];
    this.sourceMetadataProbeKeys?.clear();
    this.pendingSourceGroups = [];
    this.prewarmedNext = null;
    this.skipLookupKey = '';
    this.exhaustedRecoveryInFlight = false;
    cfg.src = undefined;
    cfg.server = undefined;
    cfg.audioTracks = [];
    cfg.subsrc = [];
    cfg.t = undefined;
    cfg.mediaType = 'tv';
    cfg.season = season;
    cfg.episode = episode;
    if (hasAniListEpisodeOverride) {
      if (nextAniListEpisode !== undefined) cfg.anilistEpisode = nextAniListEpisode;
      else delete cfg.anilistEpisode;
    }
    cfg.title = undefined;
    cfg.intro = undefined;
    cfg.outro = undefined;
    if (this.mediaInfo) this.mediaInfo = { ...this.mediaInfo, type: 'tv', season, episode, episodeName: undefined };
    this.prewarmedKeyTriggered = '';
    this.recomputeNextEpisodeTarget();

    // Update browser path seamlessly without dropping fullscreen if running on /embed/tv/:id/:s/:e
    try {
      const m = window.location.pathname.match(/^(\/embed\/tv\/[^/]+)\/\d+\/\d+(\/?)$/);
      const isQueryEmbed = /^\/embed(?:\.html)?\/?$/.test(window.location.pathname);
      if (m || isQueryEmbed) {
        const nextUrl = m
          ? new URL(`${m[1]}/${season}/${episode}${m[2]}${window.location.search}${window.location.hash}`, window.location.href)
          : new URL(window.location.href);
        // Query aliases override path parameters at boot, so update any present
        // aliases as well. Query-style embeds need explicit episode parameters.
        for (const key of ['season', 's']) if ((isQueryEmbed && key === 's') || nextUrl.searchParams.has(key)) nextUrl.searchParams.set(key, String(season));
        for (const key of ['episode', 'e', 'ep']) if ((isQueryEmbed && key === 'e') || nextUrl.searchParams.has(key)) nextUrl.searchParams.set(key, String(episode));
        // A start offset belongs only to the episode for which it was supplied.
        for (const key of ['t', 'start', 'starttime', 'seek']) nextUrl.searchParams.delete(key);
        for (const key of ['anilistEpisode', 'anilist_ep', 'anilistepisode']) nextUrl.searchParams.delete(key);
        if (cfg.anilistEpisode !== undefined) nextUrl.searchParams.set('anilistEpisode', String(cfg.anilistEpisode));
        window.history.replaceState(null, '', nextUrl);
      }
    } catch {
      /* ignore sandboxed history restrictions */
    }

    this.emit('episodeChange', {
      mediaType: 'tv',
      tmdbId: String(cfg.tmdb ?? this.mediaInfo?.tmdbId ?? ''),
      season,
      episode,
      ...(cfg.anilist ? { anilistId: String(cfg.anilist) } : {}),
      ...(cfg.anilistEpisode !== undefined ? { anilistEpisode: cfg.anilistEpisode } : {}),
      previous,
    });

    if (pre && pre.season === season && pre.episode === episode && pre.sources.length > 0) {
      if (pre.media) {
        const previousMedia = this.mediaInfo;
        const sameTitle = Boolean(
          pre.media.type &&
            pre.media.tmdbId &&
            previousMedia?.type === pre.media.type &&
            previousMedia?.tmdbId === pre.media.tmdbId,
        );
        this.mediaInfo = {
          ...pre.media,
          ...(sameTitle && !pre.media.title && previousMedia?.title ? { title: previousMedia.title } : {}),
          ...(sameTitle && !pre.media.rawTitle && previousMedia?.rawTitle
            ? { rawTitle: previousMedia.rawTitle }
            : {}),
          ...(sameTitle && !pre.media.year && previousMedia?.year ? { year: previousMedia.year } : {}),
          ...(sameTitle && !pre.media.certification && previousMedia?.certification
            ? { certification: previousMedia.certification }
            : {}),
          ...(sameTitle && !pre.media.logo && previousMedia?.logo ? { logo: previousMedia.logo } : {}),
          ...(sameTitle && !pre.media.backdrop && previousMedia?.backdrop
            ? { backdrop: previousMedia.backdrop }
            : {}),
          ...(sameTitle && !pre.media.poster && previousMedia?.poster ? { poster: previousMedia.poster } : {}),
        };
        if (this.mediaInfo.title) cfg.title = this.mediaInfo.title;
        const posterCand = this.mediaInfo.backdrop || this.mediaInfo.poster;
        if (posterCand) {
          cfg.poster = posterCand;
          this.video.poster = posterCand;
        }
      }
      if (pre.segments) {
        const segIntro = pre.segments.intro ?? pre.segments.recap;
        if (segIntro) cfg.intro = [{ lang: String(segIntro[0]), url: String(segIntro[1]) }];
        if (pre.segments.outro) cfg.outro = [{ lang: String(pre.segments.outro[0]), url: String(pre.segments.outro[1]) }];
      }
      this.emit('segments:invalidate', {});

      this.sources = pre.sources;
      this.sourceMetadataProbeKeys?.clear();
      if (Array.isArray(pre.sourceGroups)) this.sourceGroups = [...new Set(pre.sourceGroups.filter(id => /^source-[1-9]\d{0,3}$/.test(id)))].slice(0, 32);
      this.pendingSourceGroups = (pre.pendingSources ?? []).filter(id => typeof id === 'string');
      if (pre.waveUpdates || this.pendingSourceGroups.length) {
        this.scheduleLateSourceHydration(
          opt => this.resolveSourceOption(opt),
          pre.waveUpdates === true,
        );
      }
      this.failedSourceIds.clear();
      this.failedFingerprints.clear();
      this.initialAudioApplied = false;
      if (this.mediaInfo) this.emit('media', this.mediaInfo);
      void this.fetchSeasonEpisodes(season);

      const keepLang =
        this.desiredAudioLang ?? (cfg.lang ? canonLang(String(cfg.lang)) : null) ?? loadPreferredAudio();
      this.reorderSourcesHierarchy(keepLang);

      // Activate an actual source for the new episode first. Calling setAudio
      // while the old episode is active can short-circuit on its tracks or
      // carry its ending timestamp into the new episode's language search.
      const preferredSource = keepLang && keepLang !== 'und'
        ? this.findLivenessVerifiedLanguageMatch(keepLang)
        : null;
      const bestAvailable = this.chooseBestStartupSource(pre.fastest, keepLang);
      const initial = preferredSource && bestAvailable &&
          this.compareSourcePriority(preferredSource, bestAvailable, keepLang) < 0
        ? preferredSource
        : bestAvailable ?? pre.fastest;
      if (keepLang && keepLang !== 'und') {
        this.initialAudioApplied = true;
        this.desiredAudioLang = canonLang(keepLang);
      }
      await this.activateSourceOption(initial, false);
      if (this.destroyed || generation !== this.episodeGeneration) return;
      this.scheduleSourceMetadataHydration();
      this.playSelectedEpisode(generation);
      return;
    }

    await this.resolveFromBackend();
    if (this.destroyed || generation !== this.episodeGeneration) return;
    this.playSelectedEpisode(generation);
  }

  private playSelectedEpisode(generation: number): void {
    const play = () => {
      if (!this.destroyed && generation === this.episodeGeneration && this.video.paused) void this.play();
    };
    // HLS/DASH are lazy-loaded; an immediate play can run before the new
    // engine attaches. Retry at metadata without letting an old episode retry.
    if (this.video.readyState < 1) this.video.addEventListener('loadedmetadata', play, { once: true });
    play();
  }

  async nextEpisode(): Promise<boolean> {
    if (!this.nextEpisodeTarget) {
      this.recomputeNextEpisodeTarget();
    }
    const target = this.nextEpisodeTarget;
    if (!target) return false;
    await this.loadEpisode(target.season, target.episode);
    return true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.finishSourceBufferingObservation();
    this.destroyed = true;
    this.lateSourceUpgradePending = false;
    this.clearLateSourceUpgradeWait();
    this.clearLateSourceUpgradeInFlight();
    this.clearLateSourceUpgradeProbe();
    this.resolveGeneration++;
    this.resolveAbort?.abort();
    this.resolveAbort = null;
    this.engineLoadSeq++;
    this.teardownEngine();
    this.externalAudio.destroy();
    this.renderer?.destroy();
    this.assRenderer?.destroy();
    if (this.audioBoostCtx) {
      void this.audioBoostCtx.close().catch(() => {});
      this.audioBoostCtx = null;
    }
    this.bus.clear();
    this.video.removeAttribute('src');
    this.video.load();
  }

  /* ------------------------------------------------------------------ */
  /* Engines                                                             */
  /* ------------------------------------------------------------------ */

  private clearStartupWatchdog(): void {
    if (this.startupWatchdogTimer) {
      clearTimeout(this.startupWatchdogTimer);
      this.startupWatchdogTimer = null;
    }
  }

  private clearStallWatchdog(): void {
    if (this.stallWatchdogTimer) {
      clearTimeout(this.stallWatchdogTimer);
      this.stallWatchdogTimer = null;
    }
  }

  /**
   * Post-join stall recovery. The startup watchdog dies on `loadeddata`, so a
   * source that delivers some bytes and then wedges — the classic
   * switch-language / switch-quality / switch-source infinite spinner —
   * previously had NO recovery path at all: `waiting` fired, no timer was
   * armed, and the viewer stared at the spinner forever.
   *
   * Arm on `waiting`, disarm on `playing`. A recent byte pulse (same 8 s
   * window the startup watchdog trusts) re-arms so a slow lane is not
   * condemned. Clean-history lanes get the normal 45 s episode budget; sources
   * already measured as stall-prone are capped at 12 s so repeat buffering
   * cannot pin the viewer indefinitely.
   */
  private stallWatchdogEpisodeMs(): number {
    const sourceId = this.currentSource?.sourceId;
    // Once a lane has accumulated repeated, measured stalls, stop granting it
    // the full 45-second grace period on every subsequent buffering episode.
    return sourceId && this.isSourceBufferingProne(sourceId) ? 12_000 : 45_000;
  }

  private stallWatchdogInterval(): number {
    // Recovery, not a join race: give a source with a clean history the normal
    // patient window. A lane already proven stall-prone gets a shorter check so
    // its bounded episode budget can actually advance rather than re-arming for
    // another 25–30 seconds after each HTTP/byte pulse.
    const sourceId = this.currentSource?.sourceId;
    if (sourceId && this.isSourceBufferingProne(sourceId)) {
      return Math.min(this.stallWatchdogMs || 5_000, 5_000);
    }
    return this.stallWatchdogMs ||
      Math.max(25_000, playbackTimeouts(this.currentSource?.traits).startup * 2);
  }

  private armStallWatchdog(): void {
    this.clearStallWatchdog();
    if (this.destroyed) return;
    // First join of a never-played player is the startup watchdog's domain —
    // keep its exact pre-existing semantics untouched. This watchdog exists
    // for POST-playback wedges: the viewer was watching, switched
    // source/language/quality, and the new lane froze after delivering bytes.
    if (!this.lastPlayingAt) return;
    if (!this.stallWatchdogDeadline) this.stallWatchdogDeadline = Date.now() + this.stallWatchdogEpisodeMs();
    const seq = this.engineLoadSeq;
    const timeout = this.stallWatchdogInterval();
    this.stallWatchdogTimer = setTimeout(() => {
      this.stallWatchdogTimer = null;
      // A newer engine load owns recovery; its own `waiting` arms a fresh one.
      if (this.destroyed || seq !== this.engineLoadSeq) return;
      if (this.video.ended) {
        this.stallWatchdogDeadline = 0;
        return;
      }
      // Stale timer: playback already resumed.
      if (this.shell.dataset.buffering !== 'true') {
        this.stallWatchdogDeadline = 0;
        return;
      }
      // The viewer paused mid-stall — keep the budget ticking, never fail over
      // a deliberately paused player.
      if (this.video.paused) {
        this.armStallWatchdog();
        return;
      }
      // Language probes carry their own deadlines; they also re-enter `waiting`.
      if (this.activeProbe) {
        this.armStallWatchdog();
        return;
      }
      const withinDeadline = Date.now() < this.stallWatchdogDeadline;
      if (withinDeadline && Date.now() - this.attemptPulseAt <= 8_000) {
        this.armStallWatchdog();
        return;
      }
      this.stallWatchdogDeadline = 0;
      this.failover();
    }, timeout);
  }

  private armStartupWatchdog(expectedSourceId: string | undefined, gaveProgressGrace = false): void {
    this.clearStartupWatchdog();
    if (!expectedSourceId || this.activeProbe) return;
    const armedTime = this.video.currentTime;
    this.startupWatchdogTimer = setTimeout(() => {
      this.startupWatchdogTimer = null;
      if (
        this.destroyed ||
        this.activeProbe ||
        this.currentSource?.id !== expectedSourceId
      ) {
        return;
      }
      if (this.video.readyState >= 2) {
        // Data is present but the stream may still be wedged (a dead level that
        // never delivers a first frame, or a decoder that never starts) — the
        // old early-return here left those hung forever at e.g. "480p".
        if (this.video.paused || this.video.ended) return;
        if (this.video.currentTime > armedTime + 0.05) {
          // Media time advanced: alive, keep watching the join.
          this.armStartupWatchdog(expectedSourceId, true);
          return;
        }
        if (!gaveProgressGrace) {
          // One extra window so a healthy-but-slow first frame is never
          // condemned. Byte pulses deliberately do NOT extend this branch
          // further: a lane that keeps fetching while the media clock never
          // moves is a decoder wedge, and the pulse-driven re-arm pinned it
          // at 00:00 forever.
          this.armStartupWatchdog(expectedSourceId, true);
          return;
        }
        this.failover();
        return;
      }
      // A parsed manifest proves the stream made progress; let playlists and
      // the first media fragment finish rather than aborting a healthy input.
      if (!gaveProgressGrace && this.hls && this.hls.levels.length > 0) {
        this.armStartupWatchdog(expectedSourceId, true);
        return;
      }
      // A pulse within this window means bytes moved recently — a slow lane is
      // not a dead lane. hls.js's own manifest/level/fragment load timeouts
      // still fire on genuinely wedged fetches, so re-arming here cannot
      // strand a dead lane forever; it just stops the wall clock from
      // condemning a stream that is still trickling in.
      if (Date.now() - this.attemptPulseAt <= 8_000) {
        this.armStartupWatchdog(expectedSourceId, true);
        return;
      }
      this.failover();
    }, this.startupWatchdogMs || playbackTimeouts(this.currentSource?.traits).startup);
  }

  /**
   * Decoder-wedge recovery: video frames can freeze while the media clock
   * (and the audio) keeps running, leaving A/V mismatched until the viewer
   * seeks by hand. While playing, watch presented-frame time against the
   * clock and issue a tiny back-seek to flush the decoder queue when they
   * drift past tolerance. Uses requestVideoFrameCallback (frame callbacks
   * stop firing outright when the decoder wedges) plus a 1s tick for the
   * frozen-frame case; entirely inert when the API is missing or the tab
   * is hidden.
   */
  private startAvSyncWatchdog(): void {
    this.stopAvSyncWatchdog();
    if (this.destroyed) return;
    const v = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number }) => void) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    };
    if (typeof v.requestVideoFrameCallback !== 'function') return;
    const step = (_now: number, meta: { mediaTime: number }) => {
      if (this.destroyed || v.paused || v.ended) {
        this.avFrameHandle = null;
        return;
      }
      this.avLastFrameMediaTime = Number.isFinite(meta?.mediaTime) ? meta.mediaTime : null;
      this.avLastFrameAtMs = Date.now();
      this.avFrameHandle = v.requestVideoFrameCallback!(step);
    };
    this.avFrameHandle = v.requestVideoFrameCallback(step);
    this.avSyncTimer = setInterval(() => this.avResyncTick(), 1_000);
  }

  private stopAvSyncWatchdog(): void {
    if (this.avSyncTimer) {
      clearInterval(this.avSyncTimer);
      this.avSyncTimer = null;
    }
    if (this.avFrameHandle !== null) {
      const v = this.video as HTMLVideoElement & { cancelVideoFrameCallback?: (handle: number) => void };
      if (typeof v.cancelVideoFrameCallback === 'function') {
        try { v.cancelVideoFrameCallback(this.avFrameHandle); } catch { /* already fired */ }
      }
      this.avFrameHandle = null;
    }
    this.avLastFrameMediaTime = null;
    this.avLastFrameAtMs = null;
  }

  private avResyncTick(): void {
    if (this.destroyed) return;
    const v = this.video;
    const state: AvResyncState = {
      currentTime: v.currentTime,
      lastFrameMediaTime: this.avLastFrameMediaTime,
      lastFrameAtMs: this.avLastFrameAtMs,
      nowMs: Date.now(),
      paused: v.paused,
      ended: v.ended,
      buffering: this.shell.dataset.buffering === 'true',
      seeking: v.seeking,
      hidden: typeof document !== 'undefined' ? document.hidden : false,
      lastResyncAtMs: this.avLastResyncAtMs,
      lastSeekAtMs: this.avLastSeekAtMs,
    };
    if (!evaluateAvResync(state)) return;
    this.avLastResyncAtMs = Date.now();
    // A tiny back-seek re-positions the media pipeline at the clock, flushing
    // the stalled decoder queue — the same recovery a viewer performs by hand.
    try {
      v.currentTime = Math.max(0, v.currentTime - 0.05);
    } catch { /* detached or seeking already */ }
  }

  private teardownEngine(): void {
    this.subtitleRequestSeq++;
    this.hasStartedPlayback = false;
    this.stopAvSyncWatchdog();
    this.clearStartupWatchdog();
    this.clearNativeAudioTrackListeners();
    // Native media uses a property handler (rather than an engine instance), so
    // explicitly detach it before replacing that resource with another engine.
    this.video.onerror = null;
    this.hls?.destroy();
    this.hls = null;
    if (this.dash) {
      this.dash.reset();
      this.dash = null;
    }
    this.externalAudio.deactivate();
    this.audioTracks = [];
    this.subtitleTracks = [];
    this.qualityLevels = [];
    this.currentAudio = null;
    this.currentSubtitle = null;
    this.cues = [];
    this.renderer?.setCues([]);
    void this.assRenderer?.clear();
    this.effectiveHeight = 0;
  }

  /**
   * Select from the incoming manifest, never from `this.audioTracks` (which may
   * still belong to the previously playing source during a language probe).
   * Returns true only when the requested language is confirmed by a tagged
   * manifest track, measured source metadata, or a concrete sidecar. A provider
   * report and an empty manifest are not confirmation.
   */
  private applyHlsProbeAudioSelection(
    probe: { targetLang: string; opt: SourceOption; allowReportedSourceChoice?: boolean },
    manifestAudioTracks: HlsAudioTrackLike[],
    hls: { audioTrack: number },
  ): boolean {
    const hitIndex = manifestAudioTracks.findIndex((track) =>
      matchScore(probe.targetLang, trackLanguage(track.lang, track.name)) >= 0,
    );
    if (hitIndex >= 0) {
      hls.audioTrack = manifestAudioTracks[hitIndex].id ?? hitIndex;
      return true;
    }

    // Manifest truth takes precedence. A previously measured single-language
    // row may match its sole untagged rendition, but never overrides a different
    // explicit language in the active manifest.
    const hasSidecarMatch = (probe.opt.audioTracks ?? []).some(
      (track) => matchScore(probe.targetLang, track.lang) >= 0,
    );
    const measuredSingleLanguageMatches = sourceHasMeasuredLanguageMatch(probe.opt, probe.targetLang);
    const reportedSingleLanguageMatches = probe.allowReportedSourceChoice === true &&
      sourceHasReportedLanguageMatch(probe.opt, probe.targetLang);
    // This list contains only languages measured from this stream's manifest/media.
    const hasMeasuredMultipleLanguages = !!probe.opt.multiAudio ||
      (probe.opt.availableAudioLangs?.length ?? 0) > 1;
    if (hasMeasuredMultipleLanguages && !hasSidecarMatch) return false;
    const hasTaggedTrack = manifestAudioTracks.some(
      track => trackLanguage(track.lang, track.name) !== 'und',
    );
    const hasOnlyUnlabelledManifest = !hasTaggedTrack;
    const canTreatAsSingleSource = !hasMeasuredMultipleLanguages && manifestAudioTracks.length <= 1;
    // A provider report may guide a deliberate manual choice only when the
    // manifest offers at most one unlabelled rendition. It remains unconfirmed
    // playback state; automatic preferences need measured evidence instead.
    return (
      hasSidecarMatch ||
      (hasOnlyUnlabelledManifest && canTreatAsSingleSource &&
        (measuredSingleLanguageMatches || reportedSingleLanguageMatches))
    );
  }

  private handleHlsAudioTracksUpdated(
    hls: { audioTrack: number },
    audioTracks: HlsAudioTrackLike[],
  ): void {
    const mapped = audioTracks.map((track, index) => ({
      id: track.id ?? index,
      lang: track.lang ?? 'und',
      label: track.name || undefined,
      default: !!track.default,
    }));
    if (this.currentSource && mapped.length > 0) {
      const discovered = [...new Set(mapped
        .map((track) => trackLanguage(track.lang, track.label))
        .filter((lang) => lang !== 'und'))];
      if (discovered.length > 0) this.recordDiscoveredAudioLangs(this.currentSource, discovered);
    }

    // Resolve labels through the same conservative, metadata-based normalizer
    // used for native HLS and DASH tracks.
    const wantedLang = this.activeProbe?.targetLang || this.desiredAudioLang ||
      (this.input.config.lang ? canonLang(this.input.config.lang) : null);
    const hit = wantedLang && wantedLang !== 'und'
      ? mapped.find((track) => matchScore(wantedLang, trackLanguage(track.lang, track.label)) >= 0)
      : undefined;
    // Probes need to steer the candidate engine directly. Normal startup and
    // later preferences go through setAudioImpl so a property assignment cannot
    // report success until AUDIO_TRACK_SWITCHED acknowledges the rendition.
    if (this.activeProbe && hit && hls.audioTrack !== hit.id) hls.audioTrack = hit.id;
    this.mergeNativeAudio(mapped);
    if (hit && wantedLang && !this.activeProbe && (this.audioSelectionInFlight ?? 0) === 0 &&
        !(this.currentAudio?.kind === 'native' && this.currentAudio.ref === hit.id)) {
      // Boot preferences may have been marked applied before HLS exposed its
      // track list; route them through the same acknowledgement path as a manual pick.
      void this.setInitialAudioPreference(wantedLang);
    }
  }

  private async readHlsManifestPrefix(response: Response, limit = 64 * 1024): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return (await response.text()).slice(0, limit);
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    try {
      while (bytes < limit) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const chunk = value.subarray(0, Math.min(value.byteLength, limit - bytes));
        bytes += chunk.byteLength;
        text += decoder.decode(chunk, { stream: true });
        if (/#EXT-X-STREAM-INF\b[^\r\n]*\r?\n/i.test(text)) break;
      }
      return text + decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  private async loadHls(url: string, loadSeq = this.engineLoadSeq, startHintSec?: number): Promise<void> {
    const cfg = this.input.config;
    const Hls = await getHls();
    if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
    this.HlsClass = Hls;

    if (!Hls.isSupported()) {
      if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
        this.engineKind = 'native';
        this.loadNative(url, loadSeq);
      } else {
        // This stream cannot play in this browser, but another source may use a
        // supported format. Treat it like a failed lane and keep failover moving.
        this.handleFatal('hls-unsupported', true);
      }
      return;
    }

    // Any `hevcFirst` lane gets an MSE preflight before
    // hls.js attaches. This avoids a known hls.js manifestIncompatibleCodecsError
    // loop on browsers whose native canPlayType reports HEVC but whose MSE does not.
    if (this.currentSource?.traits?.includes('hevcFirst') && this.isBackendOwnedUrl(url)) {
      try {
        const headers: Record<string, string> = {};
        if (cfg.pltoken) headers['X-Playback-Token'] = String(cfg.pltoken);
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(2500)
          : undefined;
        const response = await fetch(this.decorate(url), { headers, ...(signal ? { signal } : {}) });
        if (response.ok) {
          const prefix = await this.readHlsManifestPrefix(response);
          if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
          if (hlsHevcDefinitelyUnsupported(prefix, mime => this.supportsMimeType(mime, 'mse'))) {
            this.handleFatal('unsupported-video-codec', true);
            return;
          }
        } else {
          await response.body?.cancel().catch(() => {});
        }
      } catch {
        // A timeout or failed preflight is inconclusive; hls.js still gets a try.
      }
      if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
    }

    // Startup watchdog wording: hls.js's own load-start events and any actual
    // XHR progress (see xhrSetup) count as signs of life for this attempt.
    const timeouts = playbackTimeouts(this.currentSource?.traits);
    const hls = new Hls({
      ...hlsEngineConfig(timeouts, startHintSec, this.currentSource?.maxBitrate ?? 0),
      xhrSetup: (xhr, reqUrl) => {
        // Any byte that actually moves proves the attempt is alive. Without
        // this, a trickle-speed pipe (slow manifest, 40 KB/s segments) looked
        // indistinguishable from a wedged attempt: the startup watchdog cut
        // the lane after 10 s, then the 25 s pulse window elapsed and the
        // whole attempt was cancelled — the stream "was forgotten" while the
        // bytes were still arriving.
        xhr.addEventListener('progress', () => { this.attemptPulseAt = Date.now(); });
        xhr.addEventListener('loadstart', () => { this.attemptPulseAt = Date.now(); });
        // Only send X-Playback-Token to Elfura's own backend — never trigger CORS preflight
        // or expose session tokens to offloaded external anonymous segment CDNs.
        if (cfg.pltoken && this.isBackendOwnedUrl(reqUrl)) {
          xhr.setRequestHeader('X-Playback-Token', String(cfg.pltoken));
        }
      },
    });
    this.hls = hls;
    for (const event of [
      Hls.Events.MANIFEST_LOADING,
      Hls.Events.LEVEL_LOADING,
      Hls.Events.AUDIO_TRACK_LOADING,
      Hls.Events.FRAG_LOADING,
    ]) {
      hls.on(event, () => { this.attemptPulseAt = Date.now(); });
    }

    let startupFragErrors = 0;
    this.recentHlsRequestFailures = [];
    hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
      // Guard against HEVC-only levels on MSE engines without hardware HEVC support
      const hasPlayableCodec =
        data.levels.length === 0 ||
        data.levels.some((level) => {
          const codecSet = String(level.codecSet || level.videoCodec || '').trim();
          return !hlsCodecSetIsHevcOnly(codecSet) || this.supportsHevc(codecSet);
        });
      if (!hasPlayableCodec) {
        this.handleFatal(Hls.ErrorTypes.MEDIA_ERROR, true);
        return;
      }

      this.qualityLevels = (this.currentSource?.qualityLabelsUnreliable ? [] : data.levels)
        .map((l, i) => ({
          id: i,
          height: l.height ?? 0,
          width: l.width ?? 0,
          bitrate: l.bitrate ?? 0,
          // Height-less levels are labelled by bitrate only when it is
          // meaningful; a 0-height/0-bitrate level is a single fixed
          // rendition and must never surface as a "0k" quality option.
          label: l.height
            ? `${l.height}p`
            : (l.bitrate ?? 0) >= 100_000
              ? `${Math.round((l.bitrate ?? 0) / 1000)}k`
              : '',
        }))
        .sort((a, b) => b.height - a.height);
      if (this.currentSource && !this.currentSource.qualityLabelsUnreliable && data.levels.length) {
        const heights = [...new Set(this.qualityLevels.map(level => level.height).filter(height => height > 0))];
        this.recordDiscoveredQualityEvidence(this.currentSource, heights, heights.length);
        const peak = this.qualityLevels.reduce((max, level) => Math.max(max, level.bitrate || 0), 0);
        if (peak > 0) {
          this.recordDiscoveredMaxBitrate(this.currentSource, peak);
          this.syncFragLoadBudget(this.hls, peak);
        }
      }
      this.emit('qualityLevels', this.qualityLevels);
      this.applyQualityCap();
      this.applyPendingQuality();

      const probe = this.activeProbe;
      if (probe && this.currentSource?.id === probe.opt.id) {
        queueMicrotask(() => {
          if (this.activeProbe?.seq !== probe.seq || this.hls !== hls) return;
          const previousTrackId = hls.audioTrack;
          let expectedTrackId: number | null = null;
          let trackConfirmed = false;
          let mediaConfirmed = false;
          const switchedIds = new Set<number>();
          const cleanup = () => {
            hls.off(Hls.Events.AUDIO_TRACK_SWITCHED, onSwitched);
            hls.off(Hls.Events.FRAG_LOADED, onMediaLoaded);
            hls.off(Hls.Events.BUFFER_APPENDED, onMediaAppended);
          };
          const originalSettle = probe.settle;
          probe.settle = (result) => {
            cleanup();
            originalSettle(result);
          };
          const maybeConfirm = () => {
            if (trackConfirmed && mediaConfirmed) probe.settle({ ok: true });
          };
          const onSwitched = (_event: unknown, switched: { id?: number }) => {
            if (typeof switched.id === 'number') switchedIds.add(switched.id);
            if (expectedTrackId !== null && switched.id === expectedTrackId) {
              trackConfirmed = true;
              maybeConfirm();
            }
          };
          const onMediaLoaded = () => {
            mediaConfirmed = true;
            maybeConfirm();
          };
          const onMediaAppended = () => {
            mediaConfirmed = true;
            maybeConfirm();
          };
          hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, onSwitched);
          hls.on(Hls.Events.FRAG_LOADED, onMediaLoaded);
          hls.on(Hls.Events.BUFFER_APPENDED, onMediaAppended);

          if (!this.applyHlsProbeAudioSelection(probe, data.audioTracks ?? [], hls)) {
            probe.settle({ ok: false, loadFailed: false });
            return;
          }
          expectedTrackId = hls.audioTrack;
          trackConfirmed = expectedTrackId === previousTrackId || switchedIds.has(expectedTrackId);
          maybeConfirm();
        });
      }
    });

    hls.on(Hls.Events.FRAG_LOADED, () => {
      startupFragErrors = 0;
      // A successful media fragment proves the lane recovered; do not carry an
      // old burst of 403/429 responses into a later unrelated request.
      this.recentHlsRequestFailures = [];
    });

    // The truth behind "Auto": what ABR is really serving right now.
    hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => {
      const level = this.qualityLevels.find((l) => l.id === data.level);
      if (!level) return;
      this.effectiveHeight = level.height;
      this.emit('qualityEffective', { height: level.height, label: level.label, mode: this.qualityMode });
    });

    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_e, data) => {
      this.handleHlsAudioTracksUpdated(hls, data.audioTracks ?? []);
    });
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_e, data) => {
      this.handleHlsAudioTrackSwitched(hls, data);
    });

    // Embedded provider subtitles are not exposed; only supplied OpenSubtitles tracks.
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
      hls.subtitleTrack = -1;
      this.subtitleTracks = [];
      this.mergeExternalSubs();
    });

    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (this.hls !== hls || loadSeq !== this.engineLoadSeq) return;
      const details = String(data.details || '');
      const unrecoverableCodec =
        details === 'bufferAddCodecError' || details === 'manifestIncompatibleCodecsError';
      if (unrecoverableCodec) {
        this.handleFatal(data.type, true);
        return;
      }

      const responseCode = Number(data.response?.code ?? data.networkDetails?.status);
      if (!data.fatal && this.hasStartedPlayback && !this.activeProbe &&
          this.shouldFailoverRepeatedHlsRequestFailure(details, responseCode)) {
        this.recentHlsRequestFailures = [];
        this.handleFatal(data.type, true);
        return;
      }

      if (
        !data.fatal &&
        !this.hasStartedPlayback &&
        /^(?:fragLoadError|fragLoadTimeOut|keyLoadError|keyLoadTimeOut|levelLoadError|levelLoadTimeOut|audioTrackLoadError|audioTrackLoadTimeOut)$/i.test(details)
      ) {
        startupFragErrors++;
        if (startupFragErrors >= 2) {
          this.handleFatal(data.type, true);
          return;
        }
      }
      if (!data.fatal) return;
      this.handleFatal(data.type, false);
    });

    hls.loadSource(this.decorate(url));
    hls.attachMedia(this.video);
    void this.handleAutoplay();
  }

  private updateDashQualityLevels(player: MediaPlayerClass): void {
    this.qualityLevels = player.getRepresentationsByType('video')
      .map((rep, index) => ({
        id: index, height: rep.height || 0, width: rep.width || 0, bitrate: rep.bandwidth || 0,
        label: rep.height ? `${rep.height}p` : '',
      }))
      .sort((a, b) => b.height - a.height);
    if (this.currentSource && !this.currentSource.qualityLabelsUnreliable) {
      const heights = [...new Set(this.qualityLevels.map(level => level.height).filter(height => height > 0))];
      this.recordDiscoveredQualityEvidence(this.currentSource, heights, heights.length);
      const peak = this.qualityLevels.reduce((max, level) => Math.max(max, level.bitrate || 0), 0);
      if (peak > 0) {
        this.recordDiscoveredMaxBitrate(this.currentSource, peak);
        this.syncFragLoadBudget(this.hls, peak);
      }
    }
    this.emit('qualityLevels', this.qualityLevels);
  }

  private async loadDash(url: string, loadSeq = this.engineLoadSeq, startHintSec?: number): Promise<void> {
    const cfg = this.input.config;
    // HEVC-only DASH can otherwise play as audio with no picture in dash.js.
    // Preserve those streams on capable devices; on others,
    // inspect the manifest before attaching the engine and fall back only when
    // every advertised video representation is definitively HEVC. A timeout or
    // unknown/mixed manifest remains eligible rather than being discarded.
    if (this.currentSource?.traits?.includes('hevcFirst')) {
      try {
        const headers: Record<string, string> = {};
        if (cfg.pltoken && this.isBackendOwnedUrl(url)) headers['X-Playback-Token'] = String(cfg.pltoken);
        const response = await fetch(this.decorate(url), { headers, signal: AbortSignal.timeout(4000) });
        if (response.ok) {
          const text = await response.text();
          if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
          if (this.dashHasDefinitelyUnsupportedHevc(text)) { this.handleFatal('unsupported-video-codec', true); return; }
        } else {
          await response.body?.cancel().catch(() => {});
        }
      } catch { /* inconclusive: let dash.js attempt the stream */ }
    }
    const Dash = await getDash();
    if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
    this.DashClass = Dash;
    const player = Dash().create();
    this.dash = player;
    for (const event of ['fragmentLoadingProgress', 'loadingProgress', 'manifestLoadingProgress', 'segmentLoadingProgress']) {
      try { player.on(event as never, () => { this.attemptPulseAt = Date.now(); }); } catch { /* older dash.js */ }
    }
    const extras = player as unknown as DashExtras;
    if (cfg.pltoken && extras.extend) {
      extras.extend(
        'RequestModifier',
        () => ({
          modifyRequestHeader: (xhr: XMLHttpRequest, info?: { url?: string }) => {
            if (!info?.url || this.isBackendOwnedUrl(info.url)) {
              xhr.setRequestHeader('X-Playback-Token', String(cfg.pltoken));
            }
            return xhr;
          },
          modifyRequestURL: (u: string) => u,
        }),
        true,
      );
    }
    let renderedDashAudio: MediaInfo | null = null;
    player.on(Dash.events.TRACK_CHANGE_RENDERED, (event: {
      mediaType?: string;
      newMediaInfo?: MediaInfo;
    }) => {
      if (event.mediaType !== 'audio' || this.destroyed || this.dash !== player ||
          loadSeq !== this.engineLoadSeq || this.activeProbe || this.externalAudio.activeTrack) return;
      const rendered = event.newMediaInfo ?? player.getCurrentTrackFor('audio');
      if (!rendered) return;
      renderedDashAudio = rendered;
      let renderedIndex = -1;
      try {
        renderedIndex = player.getTracksFor('audio').findIndex((track: MediaInfo) =>
          this.sameDashAudioTrack(track, rendered),
        );
      } catch { /* STREAM_INITIALIZED will map an early rendered event below. */ }
      if (renderedIndex < 0) return;
      const confirmed = this.audioTracks.find(track => track.kind === 'native' && track.ref === renderedIndex) ?? null;
      this.confirmAudioTrack(confirmed, true);
    });
    player.on(Dash.events.STREAM_INITIALIZED, () => {
      const dashAudio = player.getTracksFor('audio');
      const currentDashAudio = player.getCurrentTrackFor('audio');
      const mappedDashAudio = dashAudio.map((track: MediaInfo, i: number) => ({
        id: i,
        lang: this.dashAudioLang(track),
        label: track.labels?.length ? String(track.labels[0].text) : undefined,
        default: this.sameDashAudioTrack(currentDashAudio, track),
      }));
      const discoveredDashLangs = [...new Set(mappedDashAudio
        .map((track) => trackLanguage(track.lang, track.label))
        .filter((lang) => lang !== 'und'))];
      if (this.currentSource && discoveredDashLangs.length > 0) {
        this.recordDiscoveredAudioLangs(this.currentSource, discoveredDashLangs);
      }
      this.mergeNativeAudio(mappedDashAudio, false);
      if (!this.activeProbe) {
        if (renderedDashAudio) {
          const renderedIndex = dashAudio.findIndex((track: MediaInfo) =>
            this.sameDashAudioTrack(track, renderedDashAudio),
          );
          const renderedTrack = renderedIndex >= 0
            ? this.audioTracks.find(track => track.kind === 'native' && track.ref === renderedIndex) ?? null
            : null;
          this.confirmAudioTrack(renderedTrack, false);
        }
        // Install confirmed state before applyInitialAudio can re-request a
        // rendition that DASH has already rendered during startup.
        this.applyInitialAudio();
        const wantedLang = this.desiredAudioLang || (cfg.lang ? canonLang(String(cfg.lang)) : null);
        const preferredDashAudio = wantedLang && wantedLang !== 'und'
          ? dashAudio.find((track: MediaInfo) => matchScore(wantedLang, this.dashAudioLang(track)) >= 0)
          : undefined;
        if (preferredDashAudio && wantedLang &&
            (this.audioSelectionInFlight ?? 0) === 0 &&
            !this.sameDashAudioTrack(currentDashAudio, preferredDashAudio) &&
            !(this.currentAudio?.kind === 'native' &&
              this.currentAudio.ref === dashAudio.findIndex((track: MediaInfo) =>
                this.sameDashAudioTrack(track, preferredDashAudio),
              ))) {
          // Route automatic preferences through the same rendered-track
          // acknowledgement as an explicit selection.
          void this.setInitialAudioPreference(wantedLang);
        }
      }
      this.updateDashQualityLevels(player);
      this.applyQualityCap();
      this.applyPendingQuality();

      player.setTextTrack(-1);
      this.subtitleTracks = [];
      this.mergeExternalSubs();

      const probe = this.activeProbe;
      if (probe && this.currentSource?.id === probe.opt.id) {
        const match = dashAudio.find((track: MediaInfo) => matchScore(probe.targetLang, this.dashAudioLang(track)) >= 0);
        if (match) {
          void this.switchDashAudioTrack(match, this.audioRequestSeq, 3_500).then((ok) => {
            if (this.activeProbe?.seq === probe.seq && this.dash === player) {
              probe.settle({ ok, loadFailed: false });
            }
          });
        } else {
          const hasTaggedDashLanguage = dashAudio.some((track: MediaInfo) => this.dashAudioLang(track) !== 'und');
          const hasMeasuredMultipleLanguages = !!probe.opt.multiAudio ||
            (probe.opt.availableAudioLangs?.length ?? 0) > 1;
          const measuredSingleMatch = sourceHasMeasuredLanguageMatch(probe.opt, probe.targetLang);
          const reportedSingleMatch = probe.allowReportedSourceChoice === true &&
            sourceHasReportedLanguageMatch(probe.opt, probe.targetLang);
          const sidecarMatch = (probe.opt.audioTracks ?? []).some(
            (track) => matchScore(probe.targetLang, track.lang) >= 0,
          );
          // A sidecar can be attached after the probe. Otherwise require one
          // unlabelled stream. A manual provider report may guide that one
          // choice, but is not treated as engine-confirmed language.
          const sourceChoiceMatches = sidecarMatch || (
            !hasTaggedDashLanguage && !hasMeasuredMultipleLanguages && dashAudio.length === 1 &&
            (measuredSingleMatch || reportedSingleMatch)
          );
          probe.settle({ ok: sourceChoiceMatches, loadFailed: false });
        }
      }
    });

    player.on(Dash.events.QUALITY_CHANGE_RENDERED, (e: { mediaType?: string; newRepresentation?: { height?: number } }) => {
      if (e.mediaType !== 'video' || !e.newRepresentation?.height) return;
      this.effectiveHeight = e.newRepresentation.height;
      this.emit('qualityEffective', { height: this.effectiveHeight, mode: this.qualityMode });
    });

    player.on(Dash.events.ERROR, (e: { error?: unknown; message?: string }) => {
      this.handleDashError(player, loadSeq, e);
    });

    if (startHintSec && Number.isFinite(startHintSec)) {
      player.initialize(this.video, this.decorate(url), false, startHintSec);
    } else {
      player.initialize(this.video, this.decorate(url), false);
    }
    void this.handleAutoplay();
  }

  private handleDashError(
    player: MediaPlayerClass,
    loadSeq: number,
    event: { error?: unknown; message?: string },
  ): void {
    // Dash.js may finish reporting an old manifest/segment error after failover.
    // Ignore it unless this exact player instance still owns the active load.
    if (this.destroyed || this.dash !== player || loadSeq !== this.engineLoadSeq) return;
    // Timed-text errors do not make the video stream unplayable.
    if (event?.error === 'cc') return;
    if (this.activeProbe) {
      this.activeProbe.settle({ ok: false, loadFailed: true });
      return;
    }
    const error = event?.error;
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? 'unknown')
      : typeof error === 'string' ? error : 'unknown';
    this.reportSourceFailure('dash', code);
    this.failover();
  }

  private clearNativeAudioTrackListListeners(): void {
    for (const unbind of this.nativeAudioTrackUnbinders ?? []) {
      try { unbind(); } catch { /* native audio track lists vary by browser */ }
    }
    this.nativeAudioTrackUnbinders = [];
    this.nativeAudioTrackList = null;
  }

  private clearNativeAudioTrackListeners(): void {
    this.clearNativeAudioTrackListListeners();
    if (this.nativeAudioMetadataListener) {
      this.video.removeEventListener?.('loadedmetadata', this.nativeAudioMetadataListener);
      this.nativeAudioMetadataListener = null;
    }
    this.nativeAudioSwitching = false;
  }

  private refreshNativeAudioTracks(loadSeq: number, announce = false): void {
    if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
    const list = this.getNativeAudioTrackList();
    if (!list) return;

    if (this.nativeAudioTrackList !== list) {
      this.clearNativeAudioTrackListListeners();
      this.nativeAudioTrackList = list;
      const refresh = () => this.refreshNativeAudioTracks(loadSeq, true);
      for (const event of ['addtrack', 'removetrack', 'change']) {
        if (!list.addEventListener) continue;
        list.addEventListener(event, refresh);
        (this.nativeAudioTrackUnbinders ??= []).push(() => list.removeEventListener?.(event, refresh));
      }
    }

    const mapped = Array.from({ length: list.length }, (_, id) => {
      const track = list[id];
      return {
        id,
        lang: track?.language ?? 'und',
        label: track?.label || undefined,
        default: !!track?.enabled,
      };
    });
    const discovered = [...new Set(mapped
      .map(track => trackLanguage(track.lang, track.label))
      .filter(lang => lang !== 'und'))];
    if (this.currentSource && discovered.length) {
      this.recordDiscoveredAudioLangs(this.currentSource, discovered);
    }

    const wantedLang = this.activeProbe?.targetLang || this.desiredAudioLang ||
      (this.input.config.lang ? canonLang(this.input.config.lang) : null);
    if (!this.nativeAudioSwitching && wantedLang && wantedLang !== 'und') {
      const hit = mapped.find(track => matchScore(wantedLang, trackLanguage(track.lang, track.label)) >= 0);
      if (hit && !list[hit.id]?.enabled) void this.switchNativeAudioTrack(hit.id, this.audioRequestSeq);
    }
    for (const track of mapped) track.default = !!list[track.id]?.enabled;
    this.mergeNativeAudio(mapped);
    if (!this.externalAudio.activeTrack) {
      const enabled = mapped.filter(track => track.default);
      const confirmed = enabled.length === 1
        ? this.audioTracks.find(track => track.kind === 'native' && track.ref === enabled[0].id) ?? null
        : null;
      this.confirmAudioTrack(confirmed, announce && !this.nativeAudioSwitching && !this.activeProbe);
    }
  }

  private loadNative(url: string, loadSeq = this.engineLoadSeq, startHintSec?: number): void {
    if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
    this.clearNativeAudioTrackListeners();
    const refreshNativeTracks: EventListener = () => {
      this.nativeAudioMetadataListener = null;
      this.refreshNativeAudioTracks(loadSeq);
    };
    this.nativeAudioMetadataListener = refreshNativeTracks;
    this.video.addEventListener('loadedmetadata', refreshNativeTracks, { once: true });
    const probe = this.activeProbe;
    if (probe && this.currentSource?.id === probe.opt.id) {
      const onLoaded = () => {
        this.video.removeEventListener('loadedmetadata', onLoaded);
        if (this.destroyed || loadSeq !== this.engineLoadSeq || this.activeProbe?.seq !== probe.seq) return;
        this.refreshNativeAudioTracks(loadSeq);
        const nativeList = this.getNativeAudioTrackList();
        const nativeTrackMatch = Array.from({ length: nativeList?.length ?? 0 }, (_, index) => {
          const nativeTrack = nativeList?.[index];
          const language = trackLanguage(nativeTrack?.language, nativeTrack?.label);
          return nativeTrack?.enabled === true && matchScore(probe.targetLang, language) >= 0;
        }).some(Boolean);
        const nativeLanguages = Array.from({ length: nativeList?.length ?? 0 }, (_, index) =>
          trackLanguage(nativeList?.[index]?.language, nativeList?.[index]?.label),
        );
        const nativeHasTaggedLanguage = nativeLanguages.some((lang) => lang !== 'und');
        const nativeTrackListAudible = !nativeList || nativeList.length === 0 || nativeList[0]?.enabled === true;
        const sidecarMatch = (probe.opt.audioTracks ?? []).some(
          (track) => matchScore(probe.targetLang, track.lang) >= 0);
        const measuredSingleMatch = sourceHasMeasuredLanguageMatch(probe.opt, probe.targetLang);
        const reportedSingleMatch = probe.allowReportedSourceChoice &&
          sourceHasReportedLanguageMatch(probe.opt, probe.targetLang);
        const hasMeasuredMultipleLanguages = !!probe.opt.multiAudio ||
          (probe.opt.availableAudioLangs?.length ?? 0) > 1;
        const sourceChoiceMatches =
          !hasMeasuredMultipleLanguages &&
          nativeLanguages.length <= 1 &&
          nativeTrackListAudible &&
          (!nativeHasTaggedLanguage || nativeTrackMatch) &&
          (measuredSingleMatch || reportedSingleMatch);
        // Provider reports cannot choose among multiple native tracks. A manual
        // report may guide a single unknown stream, without confirming language.
        if (nativeTrackMatch || sidecarMatch || sourceChoiceMatches) {
          probe.settle({ ok: true });
        } else {
          probe.settle({ ok: false, loadFailed: false });
        }
      };
      this.video.addEventListener('loadedmetadata', onLoaded, { once: true });
    }
    // Belt and braces with the same XHR progress pulse used by hls.js: a
    // trickling native progressive download still counts as a live attempt.
    this.video.addEventListener('progress', () => { this.attemptPulseAt = Date.now(); }, { passive: true });
    // Install the handler before assigning src. Replacing a native source can
    // dispatch a delayed MEDIA_ERR_ABORTED for the old request.
    this.video.onerror = () => {
      if (this.destroyed || loadSeq !== this.engineLoadSeq) return;
      const mediaError = this.video.error;
      // Source replacement, teardown, and user cancellation are not evidence
      // that the newly selected stream is broken.
      if (mediaError?.code === 1) {
        if (probe && this.activeProbe?.seq === probe.seq) {
          probe.settle({ ok: false, loadFailed: false });
        }
        return;
      }
      if (this.activeProbe) {
        this.activeProbe.settle({ ok: false, loadFailed: true });
        return;
      }
      this.reportSourceFailure('native', String(mediaError?.code ?? 'unknown'));
      this.failover();
    };
    this.video.src = this.decorate(url);
    // Spec: setting currentTime before metadata resolves to a pending seek the
    // element applies once playable — the browser fetches from an offset
    // instead of byte 0.
    if (startHintSec && Number.isFinite(startHintSec) && startHintSec > 0) {
      try { this.video.currentTime = startHintSec; } catch { /* engine applies the restore seek instead */ }
    }
    void this.handleAutoplay();
  }

  /**
   * Media URLs go straight to the engine untouched. Viewer binding is added
   * and verified server-side inside the sealed ticket; do not add client-made
   * nonce/hash parameters here. Those would be visible to any scraper and
   * would unnecessarily fragment shared cache keys.
   */
  private decorate(url: string): string {
    return url;
  }

  private async handleAutoplay(): Promise<void> {
    const cfg = this.input.config;
    if (cfg.t) this.seek(cfg.t);
    if (cfg.speed && cfg.speed !== 1) this.setSpeed(cfg.speed);
    if (cfg.volume !== undefined) this.setVolume(cfg.volume);
    if (cfg.muted) this.setMuted(true);
    if (!cfg.autoplay) return;
    try {
      await this.video.play();
    } catch {
      this.video.muted = true;
      try {
        await this.video.play();
        this.emit('autoplay:blocked', { recovered: 'muted' });
      } catch {
        this.emit('autoplay:blocked', { recovered: null });
      }
    }
  }

  private applyQualityCap(): void {
    const q = this.input.config.quality;
    if (!q || q === 'auto') return;
    const cap = Number(q);
    if (!Number.isFinite(cap)) return;
    const allowed = this.qualityLevels.filter((l) => l.height > 0 && l.height <= cap);
    if (this.hls) {
      this.hls.autoLevelCapping = allowed.length ? Math.max(...allowed.map((l) => l.id)) : -1;
    } else if (this.dash && allowed.length) {
      const top = allowed.reduce((a, b) => (a.bitrate >= b.bitrate ? a : b));
      const extras = this.dash as unknown as DashExtras;
      extras.updateSettings?.({
        streaming: { abr: { maxBitrate: { video: Math.ceil(top.bitrate / 1000) } } },
      });
    }
  }

  private shouldFailoverRepeatedHlsRequestFailure(details: string, status: number, now = Date.now()): boolean {
    // Authentication/permission, missing segments, rate-limit, upstream server
    // and repeated playlist/fragment timeouts do not become healthy merely
    // because hls.js labels each retry non-fatal. Ignore buffer/decoder and
    // aborted-switch events; only count actual media request failures.
    const requestFailure = /^(?:frag|level|audioTrack|key)Load(?:Error|TimeOut)$/i.test(details);
    const httpFailure = status === 401 || status === 403 || status === 429 || (status >= 500 && status <= 599);
    if (!requestFailure && !httpFailure) return false;
    this.recentHlsRequestFailures = this.recentHlsRequestFailures.filter(at => now - at <= 20_000);
    this.recentHlsRequestFailures.push(now);
    // Production Source 5 evidence shows missing fragments and HTTP-200 CSS/JS
    // assets masquerading as media. The relay now rejects those assets with 502
    // after its own bounded upstream retries. One 404/502 may be an edge blip;
    // two within 20s are enough to abandon the broken lane before a third HLS
    // retry cycle compounds the stall.
    const threshold = status === 404 || status === 502 ? 2 : 3;
    return this.recentHlsRequestFailures.length >= threshold;
  }

  private handleFatal(type: string, immediateFailover = false): void {
    if (this.activeProbe) {
      this.activeProbe.settle({ ok: false, loadFailed: true });
      return;
    }
    this.fatalCount++;
    const Hls = this.HlsClass;
    if (!immediateFailover && this.hls && Hls) {
      if (type === Hls.ErrorTypes.MEDIA_ERROR && this.fatalCount < 2) {
        this.hls.recoverMediaError();
        return;
      }
      if (type === Hls.ErrorTypes.NETWORK_ERROR && this.fatalCount < 2) {
        this.hls.startLoad();
        return;
      }
    }
    // This is fatal to one engine/source, not necessarily to the playback. Keep
    // per-lane diagnostics in debug mode; terminal failure is reported only after
    // normal source failover and recovery are exhausted.
    const engine = this.engineKind === 'dash' || this.engineKind === 'native' ? this.engineKind : 'hls';
    this.reportSourceFailure(engine, String(type));
    this.failover();
  }

  private reportSourceFailure(engine: 'hls' | 'dash' | 'native', code: string): void {
    if (!this.input.config.debug) return;
    const sourceId = this.currentSource?.sourceId ?? 'direct';
    console.warn(`[elfura-player] ${engine} lane ${sourceId} failed (code=${code.slice(0, 48)}); trying fallback`);
  }

  /** Re-resolve groups once when startup exhausts the early bounded result.
   * Slow lanes can have warmed the backend cache after the initial response.
   * Failed fingerprints are never retried in this recovery pass.
   */
  private recoverExhaustedSources(): void {
    if (this.exhaustedRecoveryInFlight) return;
    this.attemptPulseAt = Date.now();
    const cfg = this.input.config;
    const terminal = () => {
      if (this.destroyed) return;
      this.shell.dataset.buffering = 'false';
      this.emit('error', { code: 'all-sources-failed', message: 'All playable sources failed' });
    };
    if (this.exhaustedRecoveryAttempted || !cfg.tmdb) { terminal(); return; }
    this.exhaustedRecoveryAttempted = true;
    this.exhaustedRecoveryInFlight = true;
    const snapshot = `${cfg.tmdb}:${cfg.anilist ?? ''}:${cfg.anilistEpisode ?? ''}:${cfg.mediaType}:${cfg.season}:${cfg.episode}`;
    const recoveryLoadSeq = this.engineLoadSeq;
    const groups = cfg.source ? [String(cfg.source)] : this.sourceGroups;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (cfg.pltoken) headers['X-Playback-Token'] = String(cfg.pltoken);
    if (cfg.pltoken && cfg.nonce && typeof globalThis.crypto?.subtle?.decrypt === 'function') headers['X-Elfura-Envelope'] = '1';
    void (async () => {
      let activated = false;
      await Promise.all(groups.map(async group => {
        try {
          const url = new URL(cfg.api || '/api/v1/playback', window.location.href);
          url.searchParams.set('type', cfg.mediaType || (cfg.anilist ? 'tv' : 'movie'));
          url.searchParams.set('tmdb', String(cfg.tmdb));
          if (cfg.anilist) url.searchParams.set('anilist', String(cfg.anilist));
          if (cfg.anilistEpisode !== undefined) url.searchParams.set('anilistEpisode', String(cfg.anilistEpisode));
          if ((cfg.mediaType || (cfg.anilist ? 'tv' : 'movie')) === 'tv') { url.searchParams.set('s', String(cfg.season ?? 1)); url.searchParams.set('e', String(cfg.episode ?? 1)); }
          url.searchParams.set('source', group);
          const recoveryLang = this.hasInitialOnlyUrlAudioPreference() ? null : this.desiredAudioLang;
          if (recoveryLang) url.searchParams.set('lang', recoveryLang);
          if (cfg.nonce) url.searchParams.set('nonce', String(cfg.nonce));
          const res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(10000) });
          if (!res.ok) return [];
          const raw = await res.json() as { s?: number; p?: string; sources?: SourceOption[] };
          const data = raw.s === 1 && typeof raw.p === 'string' && cfg.pltoken && cfg.nonce
            ? await openSealedEnvelope<{ sources?: SourceOption[] }>(raw.p, String(cfg.pltoken), String(cfg.nonce)) : raw;
          const candidates = (data.sources ?? []).filter(c => c.sourceId === group);
          if (activated || this.destroyed || recoveryLoadSeq !== this.engineLoadSeq || snapshot !== `${cfg.tmdb}:${cfg.anilist ?? ''}:${cfg.anilistEpisode ?? ''}:${cfg.mediaType}:${cfg.season}:${cfg.episode}`) return;

      const fingerprints = new Set(this.sources.map(s => s.fingerprint).filter(Boolean));
      const ids = new Set(this.sources.map(s => s.id));
      const recovered: SourceOption[] = [];
      for (const incoming of candidates) {
        const candidate = this.resolveSourceOption(incoming);
        if (candidate.fingerprint && (fingerprints.has(candidate.fingerprint) || this.failedFingerprints.has(candidate.fingerprint))) continue;
        let id = candidate.id, n = 0;
        while (ids.has(id) || this.failedSourceIds.has(id)) id = `${candidate.id}:recovery-${++n}`;
        const option: SourceOption = { ...candidate, id };
        ids.add(id);
        if (option.fingerprint) fingerprints.add(option.fingerprint);
        this.sources.push(option); recovered.push(option);
      }
      if (recovered.length) {
        this.reorderSourcesHierarchy(this.automaticSourcePriorityLanguage());
        this.emit('sourcesUpdated', this.sources);
        this.scheduleSourceMetadataHydration();
      }
      const next = this.sources.find(s => !this.isCandidateFailed(s));
      if (!next) return;
      activated = true;
      this.exhaustedRecoveryInFlight = false;
      void this.activateSourceOption(next, true);
        } catch { /* another provider may still succeed */ }
      }));
      if (!activated && !this.destroyed && recoveryLoadSeq === this.engineLoadSeq && snapshot === `${cfg.tmdb}:${cfg.anilist ?? ''}:${cfg.anilistEpisode ?? ''}:${cfg.mediaType}:${cfg.season}:${cfg.episode}`) {
        this.exhaustedRecoveryInFlight = false;
        terminal();
      }
    })();
  }

  /**
   * Walk `sources` on fatal error. An explicit/stored language can trigger a
   * focused recovery search, unless an eligible measured adaptive fallback
   * should proceed through the normal ladder-first ranking immediately.
   */
  private failover(): void {
    this.clearLateSourceUpgradeInFlight();
    this.noStartFailoverStreak = this.hasStartedPlayback ? 0 : (this.noStartFailoverStreak ?? 0) + 1;
    if (this.sources.length > 1) {
      if (this.currentSource) this.markCandidateFailed(this.currentSource);

      // Four consecutive failovers without a single started stream is a dead
      // title (or a dead language set), not a ranking problem: skip the rest
      // of the chain and take the one-shot recovery/terminal path instead of
      // hopping sources for minutes at 00:00.
      if (!this.activeProbe && !this.hasStartedPlayback && (this.noStartFailoverStreak ?? 0) >= 4) {
        this.recoverExhaustedSources();
        return;
      }

      // A URL audio hint only ranks the initial choice; it must not start a
      // language gauntlet or bias later failover. Explicit/stored preferences
      // retain their language-aware recovery behavior.
      const failoverLang = this.hasInitialOnlyUrlAudioPreference() ? '' : this.desiredAudioLang;
      const requestedGroup = this.manualSourceGroup ??
        (this.input.config.source ? String(this.input.config.source) : null);
      const hasEligibleMultiQualityFallback = this.sources.some(source =>
        source.id !== this.currentSource?.id &&
        !this.isCandidateFailed(source) &&
        !source.livenessUnverified && !source.animeUnverified &&
        source.runtimeMatch !== false &&
        sourceHasRealQualityLadder(source),
      );
      if (failoverLang && !this.languageSearchDeadended && !requestedGroup &&
          !hasEligibleMultiQualityFallback) {
        void this.searchRawSourcesForLanguage(failoverLang, languageLabel(failoverLang), new Set(this.failedSourceIds));
        return;
      }

      const curIdx = this.currentSource ? this.sources.findIndex((s) => s.id === this.currentSource!.id) : -1;
      const ordered = [...this.sources.slice(curIdx + 1), ...this.sources.slice(0, Math.max(0, curIdx))].filter(
        (s) => !this.isCandidateFailed(s),
      );
      // An explicit URL-selected provider, like a manual server pick, is a
      // preference during failover. Do not silently cross providers while a
      // usable lane from the requested family remains.
      const selectedManualGroup = this.currentSource?.sourceId === requestedGroup
        ? requestedGroup : null;
      // After a requested-language search dead-ends, keep that choice first
      // where evidence allows, then use the same language-aware priority order.
      const lang = failoverLang;
      const manualRank = (s: SourceOption): number =>
        selectedManualGroup ? Number(s.sourceId === selectedManualGroup) : 0;
      ordered.sort((a, b) =>
        manualRank(b) - manualRank(a) || this.compareSourcePriority(a, b, lang));
      const next = ordered[0];
      if (selectedManualGroup && next?.sourceId !== selectedManualGroup) this.manualSourceGroup = null;
      if (!next) {
        this.recoverExhaustedSources();
        return;
      }
      this.emit('server:switch', {
        from: this.currentSource?.label ?? null,
        to: next.label,
        reason: 'fatal-error',
      });
      void this.activateSourceOption(next, true);
      return;
    }

    if (this.sources.length === 1) {
      this.markCandidateFailed(this.sources[0]);
      this.recoverExhaustedSources();
      return;
    }

    const cfg = this.input.config;
    const servers = cfg.servers ?? [];
    if (servers.length < 2) {
      this.shell.dataset.buffering = 'false';
      this.emit('error', { code: 'all-sources-failed', message: 'All playable servers failed' });
      return;
    }
    const currentIdx = servers.findIndex((s) => s.url === cfg.src);
    const next = servers[currentIdx + 1];
    if (!next) return;
    this.emit('server:switch', { from: cfg.server ?? servers[currentIdx]?.lang ?? null, to: next.lang, reason: 'fatal-error' });
    cfg.src = next.url;
    cfg.server = next.lang;
    void this.load(next.url);
  }

  /* ------------------------------------------------------------------ */
  /* Dynamic Tracks (zero hardcoded audio/subtitle lists)                */
  /* ------------------------------------------------------------------ */

  private mergeNativeAudio(
    native: { id: number; lang: string; label?: string; default?: boolean }[],
    applyPreference = true,
  ): void {
    const external = (this.input.config.audioTracks ?? []).map((x) => ({ lang: x.lang, label: x.label, url: x.url }));

    // Single-dub HLS/DASH manifests (e.g. `NAME="Audio"` with no LANGUAGE attribute)
    // inherit the known canonical language of `this.currentSource` so no bogus "Original" track appears.
    const activeSingleLanguage = this.currentSource ? sourceSingleAudioLang(this.currentSource) : undefined;
    const singleSourceCanon =
      this.currentSource && !this.currentSource.multiAudio && activeSingleLanguage
        ? canonLang(activeSingleLanguage)
        : 'und';
    const normalizedNative =
      native.length === 1 &&
      singleSourceCanon !== 'und' &&
      canonLang(native[0].lang) === 'und' &&
      canonLang(native[0].label) === 'und'
        ? [
            {
              ...native[0],
              lang: singleSourceCanon,
              label: languageLabel(singleSourceCanon),
            },
          ]
        : native;

    // Measured manifest/media and concrete sidecar languages contribute
    // normally. Provider reports are separate source choices; their `reported`
    // marker prevents an untagged native track from being relabelled as measured.
    const discoveredSourceLangs: { lang: string; label?: string; active?: boolean; reported?: boolean }[] = [];
    if (this.currentSource && !this.currentSource.multiAudio) {
      const measured = sourceSingleAudioLang(this.currentSource);
      if (measured !== 'und') discoveredSourceLangs.push({ lang: measured, active: true });
    }
    if (this.currentSource) {
      for (const lang of reportedSourceLanguages(this.currentSource)) {
        discoveredSourceLangs.push({ lang, reported: true });
      }
    }
    for (const s of this.sources) {
      if (this.isCandidateFailed(s)) continue;
      const measured = !s.multiAudio ? sourceSingleAudioLang(s) : 'und';
      if (measured !== 'und') {
        discoveredSourceLangs.push({ lang: measured, active: s.id === this.currentSource?.id });
      }
      for (const lang of s.availableAudioLangs ?? []) discoveredSourceLangs.push({ lang });
      for (const lang of reportedSourceLanguages(s)) discoveredSourceLangs.push({ lang, reported: true });
      for (const track of s.audioTracks ?? []) discoveredSourceLangs.push({ lang: track.lang, label: track.label });
    }

    this.audioTracks = buildTrackList({ native: normalizedNative, external, discoveredSourceLangs });

    // Track metadata and default flags describe available choices, not playback.
    // `currentAudio` is set only by an engine acknowledgement, an active sidecar,
    // a successful source-language probe, or confirmed single-source playback.
    this.emit('audioTracks', this.audioTracks);
    if (!this.activeProbe && applyPreference) this.applyInitialAudio();
  }

  private mergeExternalSubs(): void {
    const external = (this.input.config.subsrc ?? []).map((x, i) => {
      const baseLabel = languageLabel(x.lang);
      const suppliedLabel = String(x.label ?? '').trim();
      const preservesVariant = suppliedLabel.toLocaleLowerCase().startsWith(baseLabel.toLocaleLowerCase()) &&
        suppliedLabel.length > baseLabel.length;
      return {
        id: `external:${canonLang(x.lang || x.label)}:${i}`,
        kind: 'external' as const,
        lang: canonLang(x.lang || x.label),
        // Keep generic alternative/version labels supplied by the catalogue;
        // language normalization must not collapse distinct subtitle releases.
        label: preservesVariant ? suppliedLabel : languageLabel(x.lang, x.label),
        url: x.url,
      };
    });
    const merged: SubtitleTrack[] = [];
    const seen = new Map<string, SubtitleTrack>();
    for (const track of [...this.subtitleTracks, ...external]) {
      // Same URL is always redundant; otherwise collapse only identical language + label
      // so meaningful variants such as English (Forced) and English (SDH) survive.
      const key = track.url
        ? `url:${track.url}`
        : `track:${track.lang}:${track.label.trim().toLowerCase()}`;
      const duplicate = seen.get(key);
      if (duplicate) {
        if (this.currentSubtitle?.id === track.id) this.currentSubtitle = duplicate;
        continue;
      }
      seen.set(key, track);
      merged.push(track);
    }
    this.subtitleTracks = merged;
    this.emit('subtitleTracks', this.subtitleTracks);
    this.applyInitialSubtitle();
  }

  private applyInitialPrefs(): void {
    this.applyInitialAudio();
    this.applyInitialSubtitle();
  }

  private applyInitialAudio(): void {
    if (this.initialAudioApplied || !this.audioTracks.length) return;
    const explicitLang = this.input.config.lang;
    const storedLang = loadPreferredAudio();
    const wanted = explicitLang ?? storedLang;
    if (!wanted) {
      this.initialAudioApplied = true;
      return;
    }

    const match = this.audioTracks.find((t) => matchScore(wanted, t.lang) >= 0);
    if (explicitLang) {
      this.initialAudioApplied = true;
      void this.setInitialAudioPreference(explicitLang);
    } else if (match) {
      this.initialAudioApplied = true;
      void this.setInitialAudioPreference(match.id);
    } else {
      this.initialAudioApplied = true;
    }
  }

  private applyInitialSubtitle(): void {
    void this.refreshSubtitleForCurrentSource();
  }

  private getSubtitleStreamDuration(): number | null {
    if (this.subtitleDurationLoadSeq !== this.engineLoadSeq) return null;
    const duration = this.subtitleDurationSec;
    return Number.isFinite(duration) && duration !== null && duration > 0 ? duration : null;
  }

  private rememberSubtitleTimelineEnd(url: string, durationSec: number | null): void {
    if (!url) return;
    this.subtitleTimelineEndByUrl.delete(url);
    this.subtitleTimelineEndByUrl.set(url, durationSec);
    while (this.subtitleTimelineEndByUrl.size > 128) {
      const oldest = this.subtitleTimelineEndByUrl.keys().next().value;
      if (oldest === undefined) break;
      this.subtitleTimelineEndByUrl.delete(oldest);
    }
  }

  /**
   * Evaluate all same-language variants against this stream's measured runtime.
   * Cue end-times are cached by subtitle URL, but the ranking is repeated after
   * every engine load because each server can be a different cut/length.
   */
  private async rankSubtitleCandidates(
    tracks: SubtitleTrack[],
    streamDurationSec: number | null,
  ): Promise<Array<{ track: SubtitleTrack; loaded?: LoadedSubtitle }>> {
    const candidates = tracks.slice(0, MAX_SUBTITLE_MATCH_CANDIDATES);
    const ordered = candidates.map((track) => ({ track }));
    const fallbackOrder = [...ordered, ...tracks.slice(candidates.length).map((track) => ({ track }))];
    if (!streamDurationSec || candidates.length < 2) return fallbackOrder;

    const pendingByUrl = this.subtitleTimelinePendingByUrl ??= new Map();
    const inspected = await Promise.all(candidates.map(async (track, index) => {
      const url = track.url;
      if (!url) return { track, index, durationSec: null as number | null, loaded: undefined as LoadedSubtitle | undefined };
      if (this.subtitleTimelineEndByUrl.has(url)) {
        return {
          track,
          index,
          durationSec: this.subtitleTimelineEndByUrl.get(url) ?? null,
          loaded: undefined as LoadedSubtitle | undefined,
        };
      }

      let pending = pendingByUrl.get(url);
      if (!pending) {
        pending = (async () => {
          try {
            const loaded = await this.loadSubtitleTrack(track);
            const durationSec = loaded.format === 'srt' || loaded.format === 'vtt'
              ? loaded.durationSec
              : null;
            this.rememberSubtitleTimelineEnd(url, durationSec);
            return { durationSec, loaded };
          } catch {
            // One unusable candidate must not prevent another release from winning.
            return { durationSec: null, loaded: undefined };
          }
        })();
        pendingByUrl.set(url, pending);
        void pending.then(() => {
          if (pendingByUrl.get(url) === pending) pendingByUrl.delete(url);
        });
      }
      return { track, index, ...(await pending) };
    }));

    const timed = inspected
      .filter((entry): entry is typeof inspected[number] & { durationSec: number } =>
        typeof entry.durationSec === 'number' && Number.isFinite(entry.durationSec) && entry.durationSec > 0,
      )
      .sort((a, b) => Math.abs(a.durationSec - streamDurationSec) - Math.abs(b.durationSec - streamDurationSec) || a.index - b.index);
    if (!timed.length) return fallbackOrder;

    // A final caption normally ends before credits finish. Allow a modest tail
    // rather than requiring exact equality, but don't promote a clearly partial
    // subtitle merely because it is the closest of several bad candidates.
    const closest = timed[0];
    const toleranceSec = Math.max(90, Math.min(360, streamDurationSec * 0.05));
    if (Math.abs(closest.durationSec - streamDurationSec) > toleranceSec) return fallbackOrder;

    const timedByTrack = new Map(timed.map((entry) => [entry.track.id, entry]));
    const ranked = [
      ...timed.map((entry) => ({ track: entry.track, loaded: entry.loaded })),
      ...ordered.filter((entry) => !timedByTrack.has(entry.track.id)),
    ];
    return [...ranked, ...tracks.slice(candidates.length).map((track) => ({ track }))];
  }

  private async refreshSubtitleForCurrentSource(): Promise<void> {
    if (this.input.config.subtitles === false || this.subtitleExplicitlyOff || !this.subtitleTracks.length) return;
    const configuredLang = this.input.config.sublang ? canonLang(this.input.config.sublang) : null;
    const wanted = this.subtitlePreferredLang ?? (configuredLang && configuredLang !== 'und' ? configuredLang : null);
    if (!wanted) return;

    const candidates = this.subtitleTracks.filter((track) => matchScore(wanted, track.lang) >= 0);
    if (!candidates.length) return;
    if (this.subtitleManualTrackId && this.subtitleManualSourceKey === this.subtitleSourceKey) return;
    // Do not compare against the outgoing stream's stale duration. Wait until
    // the new media element has produced metadata, then match the new source.
    if (this.subtitleDurationLoadSeq !== this.engineLoadSeq) return;

    const matchSeq = ++this.subtitleMatchSeq;
    const requestSeq = this.subtitleRequestSeq;
    const ranked = await this.rankSubtitleCandidates(candidates, this.getSubtitleStreamDuration());
    if (
      this.destroyed ||
      matchSeq !== this.subtitleMatchSeq ||
      requestSeq !== this.subtitleRequestSeq ||
      this.subtitleExplicitlyOff
    ) return;

    for (const candidate of ranked) {
      if (this.currentSubtitle?.id === candidate.track.id) return;
      if (await this.applySubtitleTrack(candidate.track, candidate.loaded)) return;
      if (this.destroyed || matchSeq !== this.subtitleMatchSeq) return;
    }
  }

  private captureSubtitleStreamDuration(): void {
    this.subtitleDurationLoadSeq = this.engineLoadSeq;
    const duration = this.video.duration;
    this.subtitleDurationSec = Number.isFinite(duration) && duration > 0 ? duration : null;
    void this.refreshSubtitleForCurrentSource();
  }

  /**
   * Load a standalone VTT/SRT/ASS file or an HLS WebVTT media playlist. ASS/SSA
   * scripts are returned intact for libass; only VTT/SRT become generic cues.
   * HLS subtitle renditions are often listed as a playlist URL, so treat the
   * playlist as a container even when the track came from a source sidecar.
   */
  private async loadSubtitleTrack(track: SubtitleTrack): Promise<LoadedSubtitle> {
    if (!track.url) throw new Error('subtitle URL missing');
    const body = await fetchSubtitleText(track.url);
    const playlist = body.replace(/^\uFEFF/, '').trimStart();
    if (!/^#EXTM3U\b/i.test(playlist) || !/#EXTINF/i.test(playlist)) {
      const format = detectFormat(body, track.url);
      if (format === 'ass') return { format, cues: [], durationSec: null, assContent: body.replace(/^\uFEFF/, '') };
      const cues = parseCues(body, track.url).cues;
      if (!cues.length) throw new Error('no subtitle cues found');
      const durationSec = cues.reduce((latest, cue) => Math.max(latest, cue.end), 0);
      return { format, cues, durationSec: durationSec > 0 ? durationSec : null };
    }

    const base = new URL(track.url, window.location.href);
    const segments: { url: string; startSec: number }[] = [];
    let elapsedSec = 0;
    let nextDurationSec = 0;
    for (const rawLine of playlist.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const duration = /^#EXTINF:([\d.]+)/i.exec(line);
      if (duration) {
        const parsedDuration = Number(duration[1]);
        nextDurationSec = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 0;
        continue;
      }
      if (line.startsWith('#')) continue;
      segments.push({ url: new URL(line, base).toString(), startSec: elapsedSec });
      elapsedSec += nextDurationSec;
      nextDurationSec = 0;
      if (segments.length > MAX_SUBTITLE_PLAYLIST_SEGMENTS) {
        throw new Error('subtitle playlist has too many segments');
      }
    }
    if (!segments.length) throw new Error('subtitle playlist contains no segments');

    const cueSets: Cue[][] = Array.from({ length: segments.length }, () => []);
    let nextIndex = 0;
    let totalChars = body.length;
    let tooLarge = false;
    const workers = Math.min(6, segments.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= segments.length || tooLarge) return;
        const segment = segments[index];
        try {
          const text = await fetchSubtitleText(segment.url);
          totalChars += text.length;
          if (totalChars > MAX_SUBTITLE_PLAYLIST_TEXT_CHARS) {
            tooLarge = true;
            return;
          }
          const cues = parseCues(text, segment.url).cues;
          const offset = subtitleSegmentOffset(text, segment.startSec);
          cueSets[index] = cues.map((cue) => ({
            ...cue,
            id: `${index}:${cue.id}`,
            start: cue.start + offset,
            end: cue.end + offset,
          }));
        } catch {
          // A missing segment must not hide captions from the remaining ones.
        }
      }
    }));
    if (tooLarge) throw new Error('subtitle response too large');
    const cues = cueSets.flat().sort((a, b) => a.start - b.start || a.end - b.end);
    if (!cues.length) throw new Error('no subtitle cues found');
    const durationSec = cues.reduce((latest, cue) => Math.max(latest, cue.end), 0);
    return { format: 'vtt', cues, durationSec: durationSec > 0 ? durationSec : null };
  }

  /* ------------------------------------------------------------------ */
  /* Events / bridge                                                     */
  /* ------------------------------------------------------------------ */

  private emit(name: EventName, data?: unknown): void {
    this.bus.emit(name, data);
  }

  /** Enrich already-playing TV episodes without delaying source selection. */
  private async fetchBackgroundSkipMarkers(): Promise<void> {
    const cfg = this.input.config;
    const duration = this.video.duration;
    const tmdb = String(cfg.tmdb || this.mediaInfo?.tmdbId || '');
    const season = Number(cfg.season || 1), episode = Number(cfg.episode || 1);
    if (cfg.mediaType !== 'tv' || !/^\d+$/.test(tmdb) || !Number.isFinite(duration) || duration < 60 || duration > 21600 || (cfg.intro && cfg.outro)) return;
    const key = `${tmdb}:${season}:${episode}:${Math.round(duration)}`;
    if (this.skipLookupKey === key) return;
    this.skipLookupKey = key;
    try {
      const url = new URL('/api/v1/segments', new URL(cfg.api || '/api/v1/playback', window.location.href));
      url.searchParams.set('tmdb', tmdb); url.searchParams.set('s', String(season));
      url.searchParams.set('e', String(episode)); url.searchParams.set('duration', String(duration));
      if (cfg.nonce) url.searchParams.set('nonce', String(cfg.nonce));
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cfg.pltoken) headers['X-Playback-Token'] = String(cfg.pltoken);
      const res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(4500) });
      if (!res.ok) return;
      const data = await res.json() as { segments?: { intro?: [number, number]; outro?: [number, number] } };
      if (this.destroyed || this.skipLookupKey !== key || Number(cfg.season || 1) !== season || Number(cfg.episode || 1) !== episode || String(cfg.tmdb || this.mediaInfo?.tmdbId || '') !== tmdb || Math.abs(this.video.duration - duration) > 1) return;
      const toRange = (range?: [number, number]) => Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] >= 0 && range[1] > range[0] && range[1] <= duration ? [{ lang: String(range[0]), url: String(range[1]) }] : undefined;
      if (!cfg.intro) cfg.intro = toRange(data.segments?.intro);
      if (!cfg.outro) cfg.outro = toRange(data.segments?.outro);
      this.emit('segments:invalidate', {});
    } catch { /* optional enrichment must not affect playback */ }
  }

  private bindMediaEvents(): void {
    const v = this.video;
    v.addEventListener('play', () => this.emit('play', {}));
    v.addEventListener('pause', () => {
      this.clearSourceBufferingObservation();
      this.clearSourceBufferingCleanSession();
      this.stopAvSyncWatchdog();
      this.emit('pause', {});
    });
    v.addEventListener('seeking', () => {
      // A source replacement seeks back to the outgoing playhead as part of its
      // own startup. Keep the replacement lane's wait observation intact; only
      // ordinary viewer-initiated seeks should clear stall measurement.
      if (this.sourceSwitchBufferingGraceOptionId !== this.currentSource?.id) {
        this.clearSourceBufferingObservation();
      }
      this.clearSourceBufferingCleanSession();
      this.avLastSeekAtMs = Date.now();
    });
    v.addEventListener('seeked', () => {
      if (!v.paused && !v.ended) this.beginSourceBufferingCleanSession();
    });
    const retryPendingLateSourceUpgrade = () => {
      if (this.lateSourceUpgradePending) this.maybeUpgradeToBetterLateSource();
    };
    v.addEventListener('canplay', retryPendingLateSourceUpgrade);
    v.addEventListener('seeked', retryPendingLateSourceUpgrade);
    v.addEventListener('ended', () => {
      this.stopAvSyncWatchdog();
      this.emit('ended', {});
      if (this.input.config.autoplayNextEp || this.input.config.next) this.emit('episode:next', {});
    });
    v.addEventListener('waiting', () => {
      this.clearSourceBufferingCleanSession();
      this.beginSourceBufferingObservation();
      this.armStallWatchdog();
      // Before the first `playing` the stall watchdog is inert; keep the
      // startup watchdog watching joins that stall between data and frames.
      if (!this.lastPlayingAt && !this.startupWatchdogTimer && this.currentSource) {
        this.armStartupWatchdog(this.currentSource.id);
      }
      this.emit('buffering', {});
    });
    v.addEventListener('playing', () => {
      this.finishSourceBufferingObservation();
      if (this.sourceSwitchBufferingGraceOptionId === this.currentSource?.id) {
        this.sourceSwitchBufferingGraceOptionId = null;
      }
      this.beginSourceBufferingCleanSession();
      this.clearStartupWatchdog();
      this.clearStallWatchdog();
      this.stallWatchdogDeadline = 0;
      this.lastPlayingAt = Date.now();
      this.hasStartedPlayback = true;
      this.noStartFailoverStreak = 0;
      this.startAvSyncWatchdog();
      this.emit('buffered', {});
      // A better source must prove it can play before we consider another
      // promotion. The engine sequence prevents a stale event from the previous
      // source from releasing that guard.
      if (this.lateSourceUpgradeInFlight && this.lateSourceUpgradeLoadSeq === this.engineLoadSeq) {
        this.clearLateSourceUpgradeInFlight();
      }
      if (this.currentSource) this.markSourceLivenessVerified(this.currentSource);
      // A measured single-audio source has no switch event on browsers that do
      // not expose AudioTrackList; report it only after the source is actually playing.
      this.confirmSingleSourceAudio();
      // Sources may already be present in the initial response (and no later
      // hydration event is guaranteed), so evaluate the available choices once
      // playback is healthy as well as when a late wave arrives.
      this.maybeUpgradeToBetterLateSource();
    });
    v.addEventListener('loadedmetadata', () => {
      this.captureSubtitleStreamDuration();
      void this.fetchBackgroundSkipMarkers();
      this.durationGateSettled = false;
      this.confirmLoadedDurationMatchesTitle(v);
    });
    v.addEventListener('durationchange', () => {
      if (!this.durationGateSettled) this.confirmLoadedDurationMatchesTitle(v);
      this.emit('durationchange', { duration: v.duration });
      if (this.subtitleDurationLoadSeq === this.engineLoadSeq) this.captureSubtitleStreamDuration();
      this.emit('segments:invalidate', {});
    });
    v.addEventListener('timeupdate', () => {
      this.recordSourceBufferingCleanProgress();
      const d = Number.isFinite(v.duration) ? v.duration : 0;
      const payload = { time: v.currentTime, duration: d };
      this.bus.emit('timeupdate', payload);
      this.bridge.postTime(payload);

      // A pending automatic upgrade can outlive the event that first found it
      // (for example, playback briefly had no future data during a seek). Retry
      // on advancing media time as a final readiness edge, without waking a
      // candidate probe or audio search that is already in progress.
      if (this.lateSourceUpgradePending &&
          !this.lateSourceUpgradeInFlight &&
          !this.lateSourceUpgradeProbeInFlight &&
          (this.audioSelectionInFlight ?? 0) === 0 &&
          !this.activeProbe &&
          !this.exhaustedRecoveryInFlight) {
        this.maybeUpgradeToBetterLateSource();
      }

      if (
        (this.input.config.mediaType === 'tv' || this.mediaInfo?.type === 'tv') &&
        d > 20 &&
        v.currentTime / d >= 0.78 &&
        this.nextEpisodeTarget
      ) {
        void this.prewarmNextEpisode();
      }
    });
    v.addEventListener('volumechange', () => this.emit('volumechange', { volume: v.volume, muted: this.externalAudio.muted }));
    v.addEventListener('ratechange', () => this.emit('speedchange', { speed: v.playbackRate }));
    v.addEventListener('webkitbeginfullscreen', () => {
      this.nativeVideoFullscreen = true;
      this.lockLandscapeOrientation();
      this.emit('fullscreen', { on: true });
    });
    v.addEventListener('webkitendfullscreen', () => {
      this.nativeVideoFullscreen = false;
      this.unlockLandscapeOrientation();
      this.emit('fullscreen', { on: false });
    });
    document.addEventListener('fullscreenchange', () => {
      const isFs = this.isFullscreenActive();
      if (isFs) this.lockLandscapeOrientation();
      else this.unlockLandscapeOrientation();
      this.emit('fullscreen', { on: isFs });
    });
  }

  private setupBridge(): void {
    const cfg = this.input.config;
    this.bridge = new PostMessageBridge({
      sessionId: this.sessionId,
      targetOrigin: cfg.origin ?? inferParentOrigin() ?? '*',
      enabled: cfg.postMessage !== false,
      debug: cfg.debug,
    });
    this.bridge.bind(this.bus);

    const val = (d: unknown) => (d as { value?: unknown })?.value ?? d;
    const cmd = (name: CommandName, fn: (data: unknown) => unknown | Promise<unknown>) => this.bridge.register(name, fn);

    cmd('play', () => this.play());
    cmd('pause', () => this.pause());
    cmd('toggle', () => this.toggle());
    cmd('seek', (d) => this.seek(Number(val(d))));
    cmd('skip', (d) => this.skipBy(Number(val(d)) || 10));
    cmd('setVolume', (d) => this.setVolume(Number(val(d))));
    cmd('mute', (d) => this.setMuted(val(d) !== false));
    cmd('setSpeed', (d) => this.setSpeed(Number(val(d))));
    cmd('setQuality', (d) => this.setQuality(String(val(d))));
    cmd('setSource', async (d) => this.setSource(String(val(d))));
    cmd('setAudio', async (d) => this.setAudio(String(val(d))));
    cmd('setSubtitle', async (d) => {
      const v = val(d);
      return this.setSubtitle(v === null || v === 'off' || v === false ? null : String(v));
    });
    cmd('setSubtitleStyle', (d) => this.setSubtitleStyle((val(d) as Partial<SubtitleStyle>) ?? {}));
    cmd('resetSubtitleStyle', () => this.resetSubtitleStyle());
    cmd('getState', () => this.getState());
    cmd('getSchema', () => resolveInput({}, '').config);
    cmd('fullscreen', (d) => this.fullscreen(val(d) !== false));
    cmd('pip', () => this.togglePip());
    cmd('setConfig', (d) => {
      Object.assign(this.input.config, val(d) as ElfuraConfig);
      this.emit('config', this.input.config);
      return this.input.config;
    });
    cmd('setSubtitleOffset', (d) => {
      this.setSubtitleOffset(Number(val(d)));
      return this.getSubtitleOffset();
    });
    cmd('setAudioBoost', (d) => {
      this.setAudioBoost(Number(val(d)));
      return this.getAudioBoost();
    });
    cmd('setZoomMode', (d) => {
      const mode = String(val(d));
      this.setZoomMode(mode === 'stretch' ? 'stretch' : mode === 'cover' ? 'cover' : 'fit');
      return this.getZoomMode();
    });
    cmd('loadEpisode', async (d) => {
      const raw = d as { season?: number; episode?: number } | undefined;
      await this.loadEpisode(Number(raw?.season || 1), Number(raw?.episode || 1));
      return { season: this.input.config.season, episode: this.input.config.episode };
    });
    cmd('next', async () => {
      const switched = await this.nextEpisode();
      if (!switched) this.emit('episode:next', {});
      return switched;
    });

    this.emit('ready', {
      sessionId: this.sessionId,
      config: redacted(this.input.config as unknown as Record<string, unknown>),
      subtitleStyle: this.getSubtitleStyle(),
    });
  }
}

function sniff(url: string): EngineKind {
  const path = url.split('?')[0].toLowerCase();
  if (path.endsWith('.m3u8')) return 'hls';
  if (path.endsWith('.mpd')) return 'dash';
  return 'native';
}

function inferParentOrigin(): string | null {
  try {
    if (document.referrer) return new URL(document.referrer).origin;
  } catch {
    /* ignore */
  }
  return null;
}

/** Security params must never leave the iframe. */
function redacted(cfg: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    out[k] = ['pltoken', 'nonce', 'token', 'sig'].includes(k) ? '[redacted]' : v;
  }
  return out;
}

/**
 * Decrypts AES-256-GCM playback envelopes (`{ ok: true, s: 1, p }`) minted by
 * `/api/v1/playback` using WebCrypto so DevTools Network Preview never exposes
 * plaintext source metadata or upstream stream URLs.
 */
async function openSealedEnvelope<T>(
  b64UrlPayload: string,
  pltoken: string,
  nonce: string,
): Promise<T> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('WebCrypto unavailable');
  const padded = b64UrlPayload.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binStr = atob(padded + '='.repeat(padLen));
  const wire = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) wire[i] = binStr.charCodeAt(i);
  if (wire.byteLength < 29) throw new Error('truncated envelope');
  const iv = wire.slice(0, 12);
  const ctAndTag = wire.slice(12);
  const keySeed = new TextEncoder().encode(`${pltoken}:${nonce}:elfura-pb-v1`);
  const rawKey = await subtle.digest('SHA-256', keySeed);
  const cryptoKey = await subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, cryptoKey, ctAndTag);
  return JSON.parse(new TextDecoder().decode(plainBuf)) as T;
}

