/**
 * Elfura Player — Cinema OTT Chrome (Part 1 UI)
 * =============================================
 * Clean cinema-grade OTT interface combining:
 *   - Persistent top-left brand badge (`[ TV-Logo  TheOGPirateBot ]`) using the
 *     exact `icon-maskable-512` mark: 100% opacity when started or paused,
 *     fading smoothly to a subtle watermark while playing; stays on top even
 *     when player controls hide.
 *   - `<- Back` pill button on top-left ONLY when player UI is visible (never
 *     when UI is off; no Home button clutter).
 *   - Top episode text (`S1 · E1 — Episode Name`) for TV series when UI is on
 *     (no duplicate top title logo).
 *   - Title Logo (with playful cartoony display-font fallback when TMDB has no
 *     logo) + compact `Movie · Genre · Year` metadata above the seekbar when
 *     controls are visible.
 *   - Cinema Paused Screen when paused: dark vignette, large Title Logo (or
 *     cartoony title fallback), `PAUSED`, italic `"Tagline"`, `Year • ★ Rating`,
 *     and synopsis paragraph.
 *   - A quiet OTT action row for Quality & Server, Audio & Subtitles, and the
 *     available next episode; a separate transport dock for seeking, Episodes,
 *     settings, and fullscreen.
 *   - A spacious Playback/Subtitles settings sheet with a scrollable content
 *     area, verified source choices, language-aware track pickers, and a live
 *     subtitle style editor; responsive chrome sized to the player surface.
 *
 * Strictly zero hardcoded audio tracks or static language lists.
 */

import type { ElfuraPlayer, EpisodeItemInfo, SeasonSummaryInfo, TitleMediaInfo } from '../core/player';
import type { SubtitleStyle } from '../subs/style';
import { FONT_CHOICES, opacityToTransparency, transparencyToOpacity } from '../subs/style';
import { canonLang, languageLabel, sourceLanguageLabel } from '../core/audio';
import { SubtitleRenderer } from '../subs/renderer';
import { mountDvdBounce, type DvdBounce } from './dvd-bounce';
import { solarIcon } from './solar-icons';

/* ---------------------------------------------------------------------- */
/* Brand Mark (`icon-maskable-512.png`, lossless 64x64 RGBA, 377 bytes)   */
/* ---------------------------------------------------------------------- */

const BRAND_ICON_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAABQElEQVR42u3bMW7CQBCFYSf0zg3ScACEuAARUqBC3AIiUTmgdLlBjpGOinNwCwo6SqjQMEix5MKJbbyzsdb/SK+zrH2fLHuLdSQiUZsTAQAAAC4Te1h03FSArmavSQzLjzVHzahpAGn5dBKj8uef+59cIViUt0DIlheXCHUX9vRLeZcIeeWzCL3/fgLW8vckRuVv863pNOEdYIFgXt71V8AlwquP8hb7ABcI3spb7QTrIHgtb7kVvgfBe/kigIHmrUZ2BQhfmWs/CsofNMsaa5loHqsAfEp4s81DyCv/rLlImDMrAzCUcOe9DMBLwAArAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACA1p8SC/mc4FRafFJ0o3mQCmeF+5q5ZhFARnnlhR8nAQCg9QBXIzKsKaB4oWUAAAAASUVORK5CYII=';

const DEFAULT_BRAND_NAME = 'TheOGPirateBot';
const AUDIO_START_PICKER_AUTO_HIDE_MS = 7_000;
const AUDIO_START_PICKER_AFTER_SELECTION_MS = 3_500;

/* ---------------------------------------------------------------------- */
/* Crisp Reference Icons (SVG strings built once, zero hot-path overhead) */
/* ---------------------------------------------------------------------- */

const skipBarSvg = (dir: 'back' | 'fwd', step: number) =>
  dir === 'back'
    ? `<span class="elf-skip10-inner" data-dir="back"><svg class="elf-skip10-chev" viewBox="0 0 20 20" fill="none"><path d="M10.8 4.5 5.3 10l5.5 5.5M16.2 4.5 10.7 10l5.5 5.5" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="elf-skip10-num">${step}</span></span>`
    : `<span class="elf-skip10-inner" data-dir="fwd"><span class="elf-skip10-num">${step}</span><svg class="elf-skip10-chev" viewBox="0 0 20 20" fill="none"><path d="M3.8 4.5 9.3 10l-5.5 5.5M9.2 4.5 14.7 10l-5.5 5.5" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;

const FULLSCREEN_ANIM_SVG = `
<svg class="elf-fs-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <path class="elf-fs-c elf-fs-tl" d="M4 9V4h5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
  <path class="elf-fs-c elf-fs-tr" d="M20 9V4h-5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
  <path class="elf-fs-c elf-fs-bl" d="M4 15v5h5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
  <path class="elf-fs-c elf-fs-br" d="M20 15v5h-5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

// Compact A/文 translation badge for the audio-track language selector. Drawn
// inline so it stays crisp at player-control sizes and inherits the chrome color.
const LANGUAGE_TRANSLATE_ICON = `
<svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
  <rect class="elf-translate-card elf-translate-card-back" x="9.7" y="4" width="12" height="13.2" rx="2.1" fill="currentColor"/>
  <g class="elf-translate-native" stroke="#14161b" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M16.1 8h4.2M18.2 6.85V8M16.45 9.25h3.5M16.65 9.45c.42 1.08 1.16 1.85 2.35 2.5m.25-2.5c-.38 1.12-1.2 1.92-2.55 2.55"/>
  </g>
  <rect class="elf-translate-card elf-translate-card-front" x="2.3" y="6.2" width="13.4" height="13.3" rx="2.1" fill="currentColor"/>
  <path class="elf-translate-a" d="m5.15 16.3 2.05-6.4 2.1 6.4m-3.4-2.1h2.65" stroke="#14161b" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const I = {
  playSolid: solarIcon('play-bold'),
  pauseSolid: solarIcon('pause-bold'),
  volHigh: solarIcon('volume-loud-bold'),
  volMute: solarIcon('volume-cross-bold'),
  qualityTv: solarIcon('high-definition-bold-duotone'),
  qualityDisplay: '<svg viewBox="0 0 24 24" fill="none"><rect x="2.2" y="4.2" width="19.6" height="14.8" rx="3.2" stroke="currentColor" stroke-width="2"/><path d="M10 8.2 16.2 11.5 10 14.8V8.2Z" fill="currentColor"/><path d="M9 21h6m-3-2v2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  settings: solarIcon('settings-bold'),
  picture: solarIcon('maximize-square-minimalistic-bold-duotone'),
  pip: solarIcon('pip-bold'),
  lockOpen: solarIcon('lock-keyhole-minimalistic-unlocked-bold'),
  lockClosed: solarIcon('lock-keyhole-minimalistic-bold'),
  layers: solarIcon('server-bold-duotone'),
  gauge: solarIcon('playback-speed-bold-duotone'),
  translate: LANGUAGE_TRANSLATE_ICON,
  close: solarIcon('close-circle-bold-duotone'),
  check: solarIcon('check-circle-bold'),
  back: solarIcon('arrow-left-bold'),
  star: solarIcon('star-bold'),
  doubleChevRight:
    '<svg viewBox="0 0 24 24" fill="none"><path class="elf-c1" d="m6 7 5 5-5 5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><path class="elf-c2" d="m13 7 5 5-5 5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  doubleChevLeft:
    '<svg viewBox="0 0 24 24" fill="none"><path class="elf-c2" d="m18 7-5 5 5 5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><path class="elf-c1" d="m11 7-5 5 5 5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  episodesTray: solarIcon('video-library-bold'),
  playingScreen: solarIcon('play-bold'),
  info: solarIcon('info-circle-bold-duotone'),
  nextEp: solarIcon('skip-next-bold'),
  rewindBack5: solarIcon('rewind-5-seconds-back-bold'),
  rewindForward5: solarIcon('rewind-5-seconds-forward-bold'),
  rewindBack10: solarIcon('rewind-10-seconds-back-bold'),
  rewindForward10: solarIcon('rewind-10-seconds-forward-bold'),
  rewindBack15: solarIcon('rewind-15-seconds-back-bold'),
  rewindForward15: solarIcon('rewind-15-seconds-forward-bold'),
  headphonesDuotone: solarIcon('headphones-round-bold-duotone'),
  subtitlesDuotone: solarIcon('subtitles-bold-duotone'),
  paletteDuotone: solarIcon('palette-bold-duotone'),
  textFieldDuotone: solarIcon('text-field-bold-duotone'),
  positionDuotone: solarIcon('maximize-square-minimalistic-bold-duotone'),
};

const SUBTITLE_COLOR_SWATCHES = [
  { label: 'White', value: '#ffffff' },
  { label: 'Silver', value: '#d8d8de' },
  { label: 'Yellow', value: '#ffe147' },
  { label: 'Cyan', value: '#5bddea' },
  { label: 'Mint', value: '#7ce6a6' },
  { label: 'Pink', value: '#f39aa9' },
] as const;
const SUBTITLE_DARK_SWATCHES = [
  { label: 'Black', value: '#000000' },
  ...SUBTITLE_COLOR_SWATCHES,
] as const;

const rewindIcon = (direction: 'back' | 'forward', step: number): string => {
  const rewind = {
    back: { 5: I.rewindBack5, 10: I.rewindBack10, 15: I.rewindBack15 },
    forward: { 5: I.rewindForward5, 10: I.rewindForward10, 15: I.rewindForward15 },
  } as const;
  if (step === 5 || step === 10 || step === 15) return rewind[direction][step];
  return skipBarSvg(direction === 'back' ? 'back' : 'fwd', step);
};

export const fmtSubtitleOffset = (sec: number): string =>
  sec === 0 ? '0.0s' : `${sec > 0 ? '+' : ''}${sec.toFixed(1)}s`;

export function fmtTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, html?: string) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
};
/** Peak bandwidth, human-readable:25.8 Mbps /850 kbps / nothing when unknown. */
const formatBitrate = (bps: number): string => {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1_000_000) {
    const mbps = bps / 1_000_000;
    return `${mbps >= 100 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
  }
  if (bps >= 100_000) return `${Math.round(bps / 1000)} kbps`;
  return '';
};

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

type PanelMode = 'playback' | 'subtitles' | 'style' | 'tracks' | 'quality';

const FALLBACK_LOADING_QUOTES: { quote: string; author: string }[] = [
  { quote: 'Every great story begins with a single scene.', author: '' },
  { quote: 'The best seat in the house is wherever you are.', author: '' },
  { quote: 'A little escape, one episode at a time.', author: '' },
  { quote: 'Stories stay with us long after the screen goes dark.', author: '' },
  { quote: 'Another world is only a play button away.', author: '' },
  { quote: 'Some stories deserve just one more episode.', author: '' },
  { quote: 'Every frame opens a door to somewhere new.', author: '' },
  { quote: 'A quiet moment can hold an extraordinary adventure.', author: '' },
  { quote: 'The next chapter is already waiting for you.', author: '' },
  { quote: 'Great characters make even unfamiliar worlds feel like home.', author: '' },
  { quote: 'Let the rest of the day wait while the story unfolds.', author: '' },
  { quote: 'There is always more beyond the opening scene.', author: '' },
  { quote: 'A good story turns spare minutes into memorable journeys.', author: '' },
  { quote: 'New voices, new worlds, and a fresh perspective await.', author: '' },
  { quote: 'The screen is small, but the adventure does not have to be.', author: '' },
  { quote: 'Settle in. Something remarkable is about to begin.', author: '' },
];

/** Presentation only: available tracks still come exclusively from runtime sources. */
const audioBadgeLabel = (lang?: string | null): string => {
  const canon = canonLang(lang);
  if (canon === 'und' || canon === 'mul') return 'A';
  const base = canon.split('-')[0];
  if (base === 'hi') return 'हिं';
  return base.toUpperCase();
};

const sameAudioLanguage = (a?: string | null, b?: string | null): boolean => {
  const left = canonLang(a);
  const right = canonLang(b);
  return left !== 'und' && right !== 'und' &&
    (left === right || left.split('-')[0] === right.split('-')[0]);
};

interface DisplayMedia {
  mediaType: 'movie' | 'tv';
  mainTitle: string;
  season?: number;
  episode?: number;
  episodeName: string;
  year: string;
  tagline: string;
  rating: number | null;
  certification: string;
  runtime: number | null;
  genres: string[];
  overview: string;
  logo: string | null;
  backdrop: string;
}

export class PlayerUI {
  private player: ElfuraPlayer;

  /* Persistent top-left Brand + UI-only Back + TV Episode bar */
  private topBrandCluster!: HTMLElement;
  private backPillBtn!: HTMLButtonElement;
  private brandPill!: HTMLElement;
  private brandTextEl!: HTMLElement;
  private topEpisodeEl!: HTMLElement;
  private startWindowTimer = 0;

  /* Top-right chrome (visible only when UI is on) */
  private topEl!: HTMLElement;
  private topTitleEl!: HTMLElement;
  private episodesBtn!: HTMLButtonElement;
  private qualityTopBtn!: HTMLButtonElement;
  private qualitySubText!: HTMLElement;
  private settingsBtn!: HTMLButtonElement;
  private audioQuickBtn!: HTMLButtonElement;
  private audioCurrentLabel!: HTMLElement;
  private subtitleQuickBtn!: HTMLButtonElement;
  private subtitleCurrentLabel!: HTMLElement;
  private lockBtn!: HTMLButtonElement;

  /* Right-Hand Curved/Fading Scroll-Wheel Episode Selector (TV only) */
  private epWheelOverlay!: HTMLElement;
  private epWheelSeasonsEl!: HTMLElement;
  private epWheelList!: HTMLElement;
  private epWheelOpen = false;
  private epWheelSeason = 1;
  private epWheelSeasons: SeasonSummaryInfo[] = [];
  private epWheelEpisodes: EpisodeItemInfo[] = [];

  /* Cinema Paused Screen (Image 3 layout) */
  private pauseScreen!: HTMLElement;
  private pauseTitleSlot!: HTMLElement;
  private pauseTaglineEl!: HTMLElement;
  private pauseFactsEl!: HTMLElement;
  private pauseOverviewEl!: HTMLElement;
  private pauseIdleTimer = 0;
  private hasStartedPlayback = false;
  private failedLogoUrl = '';

  /* Locked-state floating unlock pill */
  private unlockPill!: HTMLButtonElement;
  private locked = false;
  private lockPeekTimer = 0;

  /* Center & gesture overlays (NO center -10/+10 buttons!) */
  private flash!: HTMLElement;
  private bigPlay!: HTMLButtonElement;
  private spinner!: HTMLElement;
  private speedHoldBadge!: HTMLElement;
  private dtapLeftEl!: HTMLElement;
  private dtapLeftText!: HTMLElement;
  private dtapRightEl!: HTMLElement;
  private dtapRightText!: HTMLElement;
  private toastEl!: HTMLElement;
  private skipBtn!: HTMLButtonElement;
  private skipLabelEl!: HTMLElement;
  private nextEpWrap!: HTMLElement;
  private nextEpBtn!: HTMLButtonElement;
  private nextEpLabelEl!: HTMLElement;
  private nextEpTitleEl!: HTMLElement;
  private nextEpDetailsEl!: HTMLElement;
  private nextEpThumb!: HTMLImageElement;
  private nextSeasonRequested = 0;
  private nextEpDismissBtn!: HTMLButtonElement;
  private nextEpDismissedKey = '';

  /* Bottom dock: active source switcher, timeline, and transport controls */
  private sourceSwitchWrap!: HTMLElement;

  /* Branded startup / unavailable states */
  private loadingScreen!: HTMLElement;
  private loadingBackdrop!: HTMLImageElement;
  private loadingStatus!: HTMLElement;
  private loadingQuote!: HTMLElement;
  private loadingQuoteAuthor!: HTMLElement;
  private loadingQuoteTimer = 0;
  private loadingProgressTimer = 0;
  private loadingDeadlineTimer = 0;
  private loadingHardStopTimer = 0;
  private loadingAbsoluteTimer = 0;
  /**
   * Absolute ceiling for one loading episode. Progress signals and consumed
   * notice claims can otherwise keep the progress screen alive indefinitely
   * (the field-reported "Finding available sources… forever"): at this cap
   * the attempt is cancelled outright and the normal all-sources-failed
   * path shows the retryable unavailable screen. Overridable in tests.
   */
  private loadingAbsoluteCapMs = 120_000;
  private slowLoadingActive = false;
  private loadingQuoteIndex = 0;
  private loadingQuoteAbort: AbortController | null = null;
  private loadingQuoteSession = 0;
  private loadingQuoteHistory = new Set<string>();
  private loadingActive = false;
  private dvdBounce: DvdBounce | null = null;
  private loadingDvdLayer!: HTMLElement;
  private slowNoticeShown = false;
  private ratingIntro!: HTMLElement;
  private ratingIntroLevel!: HTMLElement;
  private ratingIntroMeta!: HTMLElement;
  private ratingIntroTimer = 0;
  private ratingIntroKey = '';
  private audioStartPicker!: HTMLElement;
  private audioStartPickerList!: HTMLElement;
  private audioStartPickerTimer = 0;
  private audioStartPickerSessionSignature = '';
  private audioStartPickerDismissed = false;
  private unavailableScreen!: HTMLElement;
  private unavailableBackdrop!: HTMLImageElement;
  private unavailableTitle!: HTMLElement;
  private unavailableMessage!: HTMLElement;

  /* Inline timeline row (`0:09 [====|----] 1:33:49`) */
  private timelineRow!: HTMLElement;
  private curTimeEl!: HTMLElement;
  private durTimeEl!: HTMLElement;
  private scrub!: HTMLElement;
  private rail!: HTMLElement;
  private fill!: HTMLElement;
  private buffered!: HTMLElement;
  private knob!: HTMLElement;
  private tip!: HTMLElement;
  private segLayer!: HTMLElement;

  /* Bottom control bar */
  private bar!: HTMLElement;
  private back10!: HTMLButtonElement;
  private playBtn!: HTMLButtonElement;
  private fwd10!: HTMLButtonElement;
  private volBtn!: HTMLButtonElement;
  private volSlider!: HTMLInputElement;
  private endsAtBtn!: HTMLButtonElement;
  private speedBtn!: HTMLButtonElement;
  private pipBtn!: HTMLButtonElement;
  private fsBtn!: HTMLButtonElement;

  /* Unified overlay sheet / panel */
  private panelBackdrop!: HTMLElement;
  private panel!: HTMLElement;
  private panelNavEl!: HTMLElement;
  private panelHeaderTitle!: HTMLElement;
  private panelBody!: HTMLElement;
  private previewRenderer: SubtitleRenderer | null = null;
  private panelMode: PanelMode = 'playback';
  private pictureBrightnessPct = 100;

  /* Timers & state */
  private playbackUiTimer = 0;
  private playbackUiListeners: { event: string; listener: EventListener }[] = [];
  private playbackUiVisibilityListener: EventListener | null = null;
  private hideTimer = 0;
  private toastTimer = 0;
  private toastWarnUntil = 0;
  private recentToastMessages = new Map<string, number>();
  private searchingTimer = 0;
  private hasRenderedAudioSelection = false;
  private flashTimer = 0;
  private skipTwistTimers = new Map<HTMLButtonElement, number>();
  private segmentObservers: ResizeObserver[] = [];
  private dragging = false;

  /* Gesture state (double-tap 10s + hold for 2x + two-finger pinch-to-zoom) */
  private tapCount = 0;
  private tapZone: 'left' | 'center' | 'right' | null = null;
  private singleTapTimer = 0;
  private dtapAccumSec = 0;
  private dtapResetTimer = 0;
  private dtapHideLeftTimer = 0;
  private dtapHideRightTimer = 0;
  private holdTimer = 0;
  private holdActive = false;
  private holdSavedSpeed = 1;
  private pointerDownPos: { x: number; y: number; id: number; pointerType: string } | null = null;
  private touchPoints = new Map<number, { x: number; y: number }>();
  private pinchActive = false;
  private pinchStartDist = 0;
  private suppressClickUntil = 0;

  /* Timeline & End-time toggles */
  private showRemainingTime = false;
  private endsAt12h = false;
  private lastEndsAtStr = '';
  private lastSkipPct = '';

  /* Cached DOM writes for zero-jank rAF loop */
  private lastPct = -1;
  private lastBufPct = -1;
  private lastCurStr = '';
  private lastDurStr = '';
  private lastQualitySummary = '';
  private lastSourceSig = '';
  private lastMediaSig = '';
  private skipRanges: { kind: string; start: number; end: number; label: string }[] = [];
  private activeSkipRange: { kind: string; start: number; end: number; label: string } | null = null;

  constructor(player: ElfuraPlayer) {
    this.player = player;
    this.build();
    this.preloadStateArtwork();
    this.wire();
    // Initial intro/outro configuration can predate UI construction. Render it
    // immediately; loadedmetadata/durationchange will refine it once known.
    this.renderSegments();
    this.syncMediaMetadata();
    this.syncCapabilities();
    if (this.player.config.tmdb && !this.player.config.src) this.showInitialLoading();
    this.showUI();
    this.startLoop();
  }

  /* ------------------------------------------------------------------ */
  /* Build DOM Once                                                      */
  /* ------------------------------------------------------------------ */

  private build(): void {
    const shell = this.player.shell;
    const cfg = this.player.config;
    shell.dataset.controls = String(cfg.controls !== false);
    shell.dataset.playing = 'false';
    shell.dataset.paused = 'true';
    shell.dataset.fullscreen = 'false';
    shell.dataset.locked = 'false';
    shell.dataset.pauseScreen = 'false';
    // At initial load ("started"), brand badge opacity is 100%!
    shell.dataset.brandFull = 'true';

    /* 1A. Persistent Top-Left Cluster:
           - `[ <- Back ]` pill (shown ONLY when player UI is visible)
           - `[ TV-Logo  TheOGPirateBot ]` pill (STAYS ON TOP even when UI is off;
             100% opacity when started or paused, fades while playing!)
           - `S1 · E1 — Episode Name` for TV series (shown ONLY when UI is visible;
             never shows a duplicate top title logo). */
    this.topBrandCluster = el('div', 'elf-brand-cluster');

    this.backPillBtn = el(
      'button',
      'elf-pill-back',
      `<span class="elf-pill-back-ico">${I.back}</span><span>Back</span>`,
    ) as HTMLButtonElement;
    this.backPillBtn.title = 'Back';
    this.backPillBtn.setAttribute('aria-label', 'Back');
    this.backPillBtn.hidden = cfg.back === false;

    this.brandPill = el('div', 'elf-og-pill');
    const brandIconWrap = el('span', 'elf-og-icon-box');
    const brandImg = document.createElement('img');
    brandImg.src = BRAND_ICON_URI;
    brandImg.alt = '';
    brandImg.decoding = 'async';
    brandIconWrap.appendChild(brandImg);

    this.brandTextEl = el('span', 'elf-og-name');
    this.brandTextEl.textContent = String(cfg.brand || DEFAULT_BRAND_NAME);
    this.brandPill.append(brandIconWrap, this.brandTextEl);

    this.topTitleEl = el('div', 'elf-top-title');
    this.topTitleEl.hidden = true;

    this.topEpisodeEl = el('div', 'elf-top-episode');
    this.topEpisodeEl.hidden = true;

    this.topBrandCluster.append(this.backPillBtn, this.brandPill, this.topTitleEl, this.topEpisodeEl);
    shell.appendChild(this.topBrandCluster);

    /* 1B. Top-right actions: current quality, separate Audio/Subtitles selectors, next episode, and lock. */
    this.topEl = el('div', 'elf-top');
    const topSpacer = el('div', 'elf-top-spacer');
    const topRight = el('div', 'elf-top-actions');

    this.episodesBtn = el('button', 'elf-btn elf-episodes-btn') as HTMLButtonElement;
    this.episodesBtn.type = 'button';
    this.episodesBtn.title = 'Episodes';
    this.episodesBtn.setAttribute('aria-label', 'Open episodes');
    this.episodesBtn.setAttribute('aria-haspopup', 'dialog');
    this.episodesBtn.hidden = true;
    this.episodesBtn.innerHTML = `<span class="elf-episodes-icon">${I.episodesTray}<svg class="elf-episodes-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14 6-6 6 6"/></svg></span><span class="elf-episodes-label">Episodes</span>`;
    this.episodesBtn.onclick = () => this.toggleEpisodeWheel();

    this.qualityTopBtn = el('button', 'elf-top-btn elf-quality-trigger') as HTMLButtonElement;
    this.qualityTopBtn.setAttribute('aria-label', 'Quality & Server');
    this.qualityTopBtn.setAttribute('aria-haspopup', 'dialog');
    this.qualityTopBtn.setAttribute('aria-expanded', 'false');
    this.qualityTopBtn.title = 'Quality & Server settings';
    const qIcon = el('span', 'elf-top-icon', I.qualityDisplay);
    const qLabel = el('span', 'elf-top-label', 'Quality & Server');
    this.qualitySubText = el('span', 'elf-top-meta', 'Auto');
    this.qualityTopBtn.append(qIcon, qLabel, this.qualitySubText);

    this.settingsBtn = el('button', 'elf-btn elf-settings-trigger', I.settings) as HTMLButtonElement;
    this.settingsBtn.type = 'button';
    this.settingsBtn.title = 'Player settings';
    this.settingsBtn.setAttribute('aria-label', 'Settings');
    this.settingsBtn.setAttribute('aria-haspopup', 'dialog');
    this.settingsBtn.setAttribute('aria-expanded', 'false');

    this.audioQuickBtn = el('button', 'elf-btn elf-audio-quick') as HTMLButtonElement;
    this.audioQuickBtn.type = 'button';
    this.audioQuickBtn.title = 'Audio track';
    this.audioQuickBtn.setAttribute('aria-label', 'Audio: Unknown. Open audio selector');
    this.audioQuickBtn.setAttribute('aria-haspopup', 'dialog');
    this.audioQuickBtn.setAttribute('aria-expanded', 'false');
    this.audioQuickBtn.innerHTML = `<span class="elf-audio-icon" data-icon="translate" aria-hidden="true">${I.translate}</span><span class="elf-audio-label">Audio</span><span class="elf-audio-current">Unknown</span>`;
    this.audioCurrentLabel = this.audioQuickBtn.querySelector('.elf-audio-current') as HTMLElement;
    this.audioQuickBtn.onclick = () => this.togglePanel('tracks', 'audio');

    this.subtitleQuickBtn = el('button', 'elf-btn elf-audio-quick elf-subtitle-quick') as HTMLButtonElement;
    this.subtitleQuickBtn.type = 'button';
    this.subtitleQuickBtn.title = 'Subtitle track';
    this.subtitleQuickBtn.setAttribute('aria-label', 'Subtitles: Off. Open subtitle selector');
    this.subtitleQuickBtn.setAttribute('aria-haspopup', 'dialog');
    this.subtitleQuickBtn.setAttribute('aria-expanded', 'false');
    this.subtitleQuickBtn.innerHTML = `<span class="elf-audio-icon elf-caption-icon" data-icon="subtitles" aria-hidden="true">${I.subtitlesDuotone}</span><span class="elf-audio-label">Subtitles</span><span class="elf-audio-current">Off</span>`;
    this.subtitleCurrentLabel = this.subtitleQuickBtn.querySelector('.elf-audio-current') as HTMLElement;
    this.subtitleQuickBtn.onclick = () => this.togglePanel('tracks', 'subtitle-tracks');

    this.lockBtn = el('button', 'elf-top-btn elf-lock-trigger') as HTMLButtonElement;
    this.lockBtn.title = 'Lock screen';
    this.lockBtn.setAttribute('aria-label', 'Lock controls');
    this.lockBtn.appendChild(el('span', 'elf-top-icon', I.lockOpen));

    topRight.append(this.qualityTopBtn, this.audioQuickBtn, this.subtitleQuickBtn, this.lockBtn);
    this.topEl.append(topSpacer, topRight);
    shell.appendChild(this.topEl);

    /* 2. Cinema Paused Screen (exact clean layout from reference screenshot) */
    this.pauseScreen = el('div', 'elf-pause-screen');
    const pauseCard = el('div', 'elf-pause-card');
    this.pauseTitleSlot = el('div', 'elf-pause-title-slot');
    const pauseWord = el('div', 'elf-pause-word', 'PAUSED');
    this.pauseTaglineEl = el('div', 'elf-pause-tagline');
    this.pauseFactsEl = el('div', 'elf-pause-facts');
    this.pauseOverviewEl = el('p', 'elf-pause-overview');
    pauseCard.append(
      this.pauseTitleSlot,
      pauseWord,
      this.pauseTaglineEl,
      this.pauseFactsEl,
      this.pauseOverviewEl,
    );
    this.pauseScreen.appendChild(pauseCard);
    shell.appendChild(this.pauseScreen);

    /* 3. Screen-Lock floating unlock pill (only shown when locked) */
    this.unlockPill = el(
      'button',
      'elf-unlock-pill',
      `<span class="elf-unlock-ico">${I.lockClosed}</span><span>Screen Locked · Tap to Unlock</span>`,
    ) as HTMLButtonElement;
    this.unlockPill.dataset.show = 'false';
    shell.appendChild(this.unlockPill);

    /* 4. Hold-for-2x floating badge */
    this.speedHoldBadge = el(
      'div',
      'elf-hold2x-pill',
      `<span>2× Speed</span><span class="elf-hold2x-chevs">${I.doubleChevRight}</span>`,
    );
    this.speedHoldBadge.dataset.show = 'false';
    shell.appendChild(this.speedHoldBadge);

    /* 5. Double-tap left / right animated ripple zones */
    this.dtapLeftEl = el('div', 'elf-dtap-zone elf-dtap-left');
    this.dtapLeftEl.dataset.show = 'false';
    this.dtapLeftText = el('div', 'elf-dtap-label', '10s');
    this.dtapLeftEl.append(
      el('div', 'elf-dtap-ripple'),
      el('div', 'elf-dtap-content', `<span class="elf-dtap-chevs">${I.doubleChevLeft}</span>`),
    );
    this.dtapLeftEl.querySelector('.elf-dtap-content')!.appendChild(this.dtapLeftText);

    this.dtapRightEl = el('div', 'elf-dtap-zone elf-dtap-right');
    this.dtapRightEl.dataset.show = 'false';
    this.dtapRightText = el('div', 'elf-dtap-label', '10s');
    const rightContent = el('div', 'elf-dtap-content');
    rightContent.append(this.dtapRightText, el('span', 'elf-dtap-chevs', I.doubleChevRight));
    this.dtapRightEl.append(el('div', 'elf-dtap-ripple'), rightContent);

    shell.append(this.dtapLeftEl, this.dtapRightEl);

    /* 6. Center layer: subtle state flash + buffering ring + initial play (NO center -10/+10!) */
    const center = el('div', 'elf-center');
    this.flash = el('div', 'elf-flash', I.playSolid);
    this.spinner = el('div', 'elf-spinner');
    this.bigPlay = el(
      'button',
      'elf-bigplay',
      `<span class="elf-bigplay-icon">${I.playSolid}</span><span class="elf-bigplay-label">Play</span>`,
    ) as HTMLButtonElement;
    this.bigPlay.setAttribute('aria-label', 'Play');
    this.bigPlay.title = 'Play';
    center.append(this.flash, this.spinner, this.bigPlay);
    shell.appendChild(center);

    /* 7. Toast, Intro/Outro Skip Control & Instant Next-Episode Binge Pill */
    this.toastEl = el('div', 'elf-toast');
    this.toastEl.dataset.show = 'false';
    shell.appendChild(this.toastEl);

    this.skipBtn = el('button', 'elf-skip') as HTMLButtonElement;
    this.skipBtn.type = 'button';
    this.skipBtn.dataset.visible = 'false';
    const skipProg = el('span', 'elf-skip-prog');
    this.skipLabelEl = el('span', 'elf-skip-label', 'Skip Intro');
    const skipArrow = el('span', 'elf-skip-arrow',
      '<svg viewBox="0 0 20 20" fill="none"><path d="M3.5 10h12M10 4.5l5.5 5.5-5.5 5.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>');
    skipArrow.setAttribute('aria-hidden', 'true');
    this.skipBtn.append(skipProg, this.skipLabelEl, skipArrow);
    shell.appendChild(this.skipBtn);

    this.nextEpWrap = el('div', 'elf-next-ep-wrap');
    this.nextEpWrap.dataset.visible = 'false';
    this.nextEpBtn = el('button', 'elf-next-ep-btn') as HTMLButtonElement;
    const nextProg = el('span', 'elf-next-ep-prog');
    const nextIco = el('span', 'elf-next-ep-ico', I.nextEp);
    this.nextEpThumb = el('img', 'elf-next-ep-thumb') as HTMLImageElement;
    this.nextEpThumb.alt = '';
    this.nextEpThumb.hidden = true;
    this.nextEpThumb.onerror = () => { this.nextEpThumb.hidden = true; };
    const nextText = el('span', 'elf-next-ep-text');
    this.nextEpLabelEl = el('span', 'elf-next-ep-label', 'Next Episode');
    this.nextEpTitleEl = el('span', 'elf-next-ep-title');
    this.nextEpDetailsEl = el('span', 'elf-next-ep-details');
    nextText.append(this.nextEpLabelEl, this.nextEpTitleEl, this.nextEpDetailsEl);
    this.nextEpBtn.append(nextProg, this.nextEpThumb, nextIco, nextText);
    this.nextEpDismissBtn = el('button', 'elf-next-ep-dismiss', I.close) as HTMLButtonElement;
    this.nextEpDismissBtn.title = 'Dismiss';
    this.nextEpDismissBtn.setAttribute('aria-label', 'Dismiss next episode');
    this.nextEpWrap.append(this.nextEpBtn, this.nextEpDismissBtn);
    topRight.insertBefore(this.nextEpWrap, this.lockBtn);

    /* 9. Bottom dock: source pill above the timeline and uncluttered transport controls. */
    const bottomDock = el('div', 'elf-bottom-dock');

    const dockUpper = el('div', 'elf-dock-upper');
    this.sourceSwitchWrap = el('div', 'elf-source-row');
    this.sourceSwitchWrap.hidden = true;
    dockUpper.appendChild(this.sourceSwitchWrap);
    bottomDock.appendChild(dockUpper);

    this.timelineRow = el('div', 'elf-timeline-row');
    this.curTimeEl = el('span', 'elf-time-inline elf-time-cur', '0:00');
    this.durTimeEl = el('span', 'elf-time-inline elf-time-dur', '0:00');
    this.durTimeEl.title = 'Tap to toggle remaining time';
    this.durTimeEl.setAttribute('role', 'button');
    this.durTimeEl.tabIndex = 0;

    this.scrub = el('div', 'elf-scrub');
    this.scrub.setAttribute('role', 'slider');
    this.scrub.setAttribute('aria-label', 'Seek');
    this.scrub.tabIndex = 0;
    this.rail = el('div', 'elf-scrub-rail');
    this.buffered = el('div', 'elf-scrub-buffered');
    this.fill = el('div', 'elf-scrub-fill');
    this.knob = el('div', 'elf-scrub-knob');
    this.segLayer = el('div', 'elf-segments');
    this.tip = el('div', 'elf-scrub-tip');
    this.rail.append(this.buffered, this.fill, this.segLayer, this.knob);
    this.scrub.append(this.rail, this.tip);

    this.timelineRow.append(this.curTimeEl, this.scrub, this.durTimeEl);
    bottomDock.appendChild(this.timelineRow);

    const step = Number(cfg.skipStep ?? 10);
    this.bar = el('div', 'elf-bar');

    this.back10 = el('button', 'elf-btn elf-skip10-btn', rewindIcon('back', step)) as HTMLButtonElement;
    this.back10.title = `Rewind ${step} seconds`;
    this.back10.setAttribute('aria-label', `Rewind ${step} seconds`);

    this.playBtn = el('button', 'elf-btn elf-play-btn', I.playSolid) as HTMLButtonElement;
    this.playBtn.title = 'Play / Pause';
    this.playBtn.setAttribute('aria-label', 'Play');

    this.fwd10 = el('button', 'elf-btn elf-skip10-btn', rewindIcon('forward', step)) as HTMLButtonElement;
    this.fwd10.title = `Forward ${step} seconds`;
    this.fwd10.setAttribute('aria-label', `Forward ${step} seconds`);

    this.volBtn = this.iconBtn(I.volHigh, 'Mute');
    this.volBtn.classList.add('elf-vol-btn');
    const volWrap = el('div', 'elf-vol-slider');
    this.volSlider = el('input') as HTMLInputElement;
    this.volSlider.type = 'range';
    this.volSlider.min = '0';
    this.volSlider.max = '1';
    this.volSlider.step = '0.02';
    this.volSlider.value = '1';
    this.volSlider.setAttribute('aria-label', 'Volume');
    volWrap.appendChild(this.volSlider);

    this.endsAtBtn = el('button', 'elf-btn elf-ends-at-btn', 'Will End at --:--') as HTMLButtonElement;
    this.endsAtBtn.title = 'Toggle 24h / 12h clock format';
    this.endsAtBtn.setAttribute('aria-label', 'Toggle end time format');
    this.endsAtBtn.hidden = true;

    this.speedBtn = el('button', 'elf-btn elf-speed-pill', '1×') as HTMLButtonElement;
    this.speedBtn.title = 'Playback speed (or hold video for 2×)';
    this.speedBtn.setAttribute('aria-label', 'Playback speed');

    this.pipBtn = this.iconBtn(I.pip, 'Picture in Picture');
    this.fsBtn = el('button', 'elf-btn elf-fs-btn', FULLSCREEN_ANIM_SVG) as HTMLButtonElement;
    this.fsBtn.title = 'Fullscreen';
    this.fsBtn.setAttribute('aria-label', 'Fullscreen');

    const barStart = el('div', 'elf-bar-start');
    barStart.append(this.back10, this.playBtn, this.fwd10, this.volBtn, volWrap);
    const barEnd = el('div', 'elf-bar-end');
    barEnd.append(
      this.endsAtBtn,
      this.episodesBtn,
      this.speedBtn,
      this.pipBtn,
      this.settingsBtn,
      this.fsBtn,
    );
    this.bar.append(barStart, el('div', 'elf-spacer'), barEnd);
    bottomDock.appendChild(this.bar);
    shell.appendChild(bottomDock);

    /* 9B. Right-Hand Curved/Fading Scroll-Wheel Episode Selector (TV only) */
    this.epWheelOverlay = el('div', 'elf-ep-wheel-overlay');
    this.epWheelOverlay.dataset.open = 'false';
    const epWheelStage = el('div', 'elf-ep-wheel-stage');
    this.epWheelSeasonsEl = el('div', 'elf-ep-wheel-seasons');
    this.epWheelList = el('div', 'elf-ep-wheel-list');
    const epWheelHead = el('div', 'elf-ep-wheel-head');
    const epWheelHeading = el('div', 'elf-ep-wheel-heading', 'Episodes');
    const epWheelClose = this.iconBtn(I.close, 'Close episodes');
    epWheelClose.classList.add('elf-ep-wheel-close');
    epWheelClose.onclick = () => this.closeEpisodeWheel();
    epWheelHead.append(epWheelHeading, epWheelClose);
    epWheelStage.append(epWheelHead, this.epWheelSeasonsEl, this.epWheelList);
    this.epWheelOverlay.appendChild(epWheelStage);
    shell.appendChild(this.epWheelOverlay);

    /* 10. Modal / Sheet Overlay for Audio & Subtitles, Quality, Speed, Sources, Style */
    this.panelBackdrop = el('div', 'elf-panel-backdrop');
    this.panelBackdrop.dataset.open = 'false';

    this.panel = el('div', 'elf-panel');
    this.panel.dataset.open = 'false';
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-modal', 'true');
    this.panel.setAttribute('aria-label', 'Player settings');
    this.panel.setAttribute('aria-hidden', 'true');

    const sidebar = el('aside', 'elf-panel-sidebar');
    const sidebarHead = el('div', 'elf-panel-sidebar-head');
    sidebarHead.appendChild(el('div', 'elf-panel-sidebar-title', 'Settings'));
    const sidebarClose = this.iconBtn(I.close, 'Close settings');
    sidebarClose.classList.add('elf-panel-sidebar-close');
    sidebarClose.onclick = () => this.closePanel();
    sidebarHead.appendChild(sidebarClose);
    this.panelNavEl = el('nav', 'elf-panel-nav');
    this.panelNavEl.setAttribute('aria-label', 'Settings sections');
    sidebar.append(sidebarHead, this.panelNavEl);

    const main = el('div', 'elf-panel-main');
    const panelHead = el('div', 'elf-panel-head');
    this.panelHeaderTitle = el('div', 'elf-panel-title', 'Playback');
    const closeBtn = this.iconBtn(I.close, 'Close settings');
    closeBtn.classList.add('elf-panel-close');
    closeBtn.onclick = () => this.closePanel();
    panelHead.append(this.panelHeaderTitle, closeBtn);

    this.panelBody = el('div', 'elf-panel-body');
    main.append(panelHead, this.panelBody);
    this.panel.append(sidebar, main);
    shell.append(this.panelBackdrop, this.panel);

    /* 11. Startup artwork, delayed progress feedback, and a terminal unavailable state. */
    this.loadingScreen = el('div', 'elf-loading-screen');
    this.loadingScreen.dataset.visible = 'false';
    this.loadingScreen.dataset.progress = 'false';
    this.loadingScreen.setAttribute('role', 'status');
    this.loadingScreen.setAttribute('aria-label', 'Loading');
    this.loadingScreen.setAttribute('aria-live', 'polite');
    this.loadingBackdrop = document.createElement('img');
    this.loadingBackdrop.className = 'elf-state-backdrop';
    this.loadingBackdrop.alt = '';
    this.loadingBackdrop.decoding = 'async';
    // The startup art is decoration. At high priority on a slow pipe it was
    // out-competing the manifest and first media fragment for the whole
    // connection — playback then never beat the startup watchdog. Let the
    // stream win the race; the art still lands a moment later.
    this.loadingBackdrop.fetchPriority = 'low';
    this.loadingBackdrop.addEventListener('load', () => {
      this.loadingBackdrop.dataset.ready = 'true';
    });
    const loadingShade = el('div', 'elf-state-shade');
    // Keep the first moments calm, then reveal status if source discovery is
    // taking long enough to look stuck in a third-party embed.
    const loadingDvdLayer = el('div', 'elf-loading-dvd');
    loadingDvdLayer.setAttribute('aria-hidden', 'true');
    this.loadingDvdLayer = loadingDvdLayer;
    this.loadingStatus = el('div', 'elf-loading-status', 'Finding available sources…');
    this.loadingScreen.append(this.loadingBackdrop, loadingShade, loadingDvdLayer, this.loadingStatus);
    this.loadingQuote = el('blockquote', 'elf-loading-quote');
    this.loadingQuoteAuthor = el('figcaption', 'elf-loading-quote-author');

    this.unavailableScreen = el('div', 'elf-unavailable-screen');
    this.unavailableScreen.dataset.visible = 'false';
    this.unavailableScreen.setAttribute('role', 'alert');
    this.unavailableBackdrop = document.createElement('img');
    this.unavailableBackdrop.className = 'elf-state-backdrop';
    this.unavailableBackdrop.alt = '';
    const unavailableShade = el('div', 'elf-state-shade');
    const unavailableCard = el('div', 'elf-unavailable-card');
    const unavailableIcon = el('div', 'elf-unavailable-icon', I.info);
    this.unavailableTitle = el('h2', 'elf-unavailable-title', "Couldn't find this title");
    this.unavailableMessage = el(
      'p',
      'elf-unavailable-message',
      'No playable sources are available right now. Please try again in a moment.',
    );
    const retryBtn = el('button', 'elf-state-retry', 'Try again') as HTMLButtonElement;
    retryBtn.type = 'button';
    retryBtn.onclick = () => {
      this.unavailableScreen.dataset.visible = 'false';
      this.showInitialLoading();
      void this.player.retrySources();
    };
    unavailableCard.append(unavailableIcon, this.unavailableTitle, this.unavailableMessage, retryBtn);
    this.unavailableScreen.append(this.unavailableBackdrop, unavailableShade, unavailableCard);
    shell.append(this.loadingScreen, this.unavailableScreen);

    this.ratingIntro = el('div', 'elf-rating-intro');
    this.ratingIntro.dataset.visible = 'false';
    this.ratingIntro.setAttribute('role', 'status');
    this.ratingIntro.setAttribute('aria-live', 'polite');
    this.ratingIntro.setAttribute('aria-atomic', 'true');
    const ratingRail = el('span', 'elf-rating-rail');
    ratingRail.setAttribute('aria-hidden', 'true');
    const ratingCopy = el('div', 'elf-rating-copy');
    this.ratingIntroLevel = el('strong', 'elf-rating-level');
    this.ratingIntroMeta = el('span', 'elf-rating-meta');
    ratingCopy.append(this.ratingIntroLevel, this.ratingIntroMeta);
    const ratingMark = el('span', 'elf-rating-mark', I.star);
    ratingMark.setAttribute('aria-hidden', 'true');
    this.ratingIntro.append(ratingRail, ratingCopy, ratingMark);
    shell.appendChild(this.ratingIntro);

    this.audioStartPicker = el('div', 'elf-audio-start-picker');
    this.audioStartPicker.dataset.visible = 'false';
    this.audioStartPicker.setAttribute('role', 'group');
    this.audioStartPicker.setAttribute('aria-label', 'Choose audio track');
    this.audioStartPicker.setAttribute('aria-hidden', 'true');
    this.audioStartPickerList = el('div', 'elf-audio-start-options');
    this.audioStartPickerList.setAttribute('role', 'group');
    this.audioStartPickerList.setAttribute('aria-label', 'Available audio tracks');
    const audioStartClose = el('button', 'elf-audio-start-close', I.close) as HTMLButtonElement;
    audioStartClose.type = 'button';
    audioStartClose.title = 'Close audio track choices';
    audioStartClose.setAttribute('aria-label', 'Close audio track choices');
    audioStartClose.onclick = () => this.hideAudioStartPicker(true);
    this.audioStartPicker.append(this.audioStartPickerList, audioStartClose);
    // Keep the startup choice row in the dock flow, directly above the timeline.
    // It must never overlay the scrub/progress rail.
    bottomDock.insertBefore(this.audioStartPicker, this.timelineRow);
  }

  private iconBtn(icon: string, label: string): HTMLButtonElement {
    const b = el('button', 'elf-btn', icon) as HTMLButtonElement;
    b.title = label;
    b.setAttribute('aria-label', label);
    return b;
  }

  /* ------------------------------------------------------------------ */
  /* Title Logo / Cartoony Fallback + Paused Cinema Screen Sync          */
  /* ------------------------------------------------------------------ */

  private resolveDisplayMedia(): DisplayMedia {
    const cfg = this.player.config;
    const m: TitleMediaInfo | null =
      typeof this.player.getMediaInfo === 'function' ? this.player.getMediaInfo() : null;

    const rawCfgTitle = String(cfg.title ?? '').trim();
    // Parse "Series · S1E1 — Episode Name" if present in cfg.title
    const epPattern = /^(.*?)\s*·\s*S(\d+)E(\d+)(?:\s*[—-]\s*(.*))?$/i.exec(rawCfgTitle);

    const mediaType: 'movie' | 'tv' =
      m?.type ?? (cfg.mediaType === 'tv' || epPattern ? 'tv' : 'movie');

    const season =
      m?.season ?? (mediaType === 'tv' ? (epPattern ? Number(epPattern[2]) : cfg.season) : undefined);
    const episode =
      m?.episode ?? (mediaType === 'tv' ? (epPattern ? Number(epPattern[3]) : cfg.episode) : undefined);
    const episodeName = String(m?.episodeName ?? (epPattern?.[4] ?? '')).trim();

    const mainTitle = String(
      m?.rawTitle || (epPattern ? epPattern[1] : '') || m?.title || rawCfgTitle || '',
    ).trim();

    const logo = (m?.logo || cfg.logo) && (m?.logo || cfg.logo) !== this.failedLogoUrl ? String(m?.logo || cfg.logo) : null;
    const year = String(m?.year ?? '').trim();
    const tagline = String(m?.tagline ?? '').trim();
    const rating = typeof m?.rating === 'number' && Number.isFinite(m.rating) && m.rating > 0 ? m.rating : null;
    const certification = String(m?.certification ?? '').trim().slice(0, 24);
    const rawRuntime = Number(m?.runtime);
    const runtime = Number.isFinite(rawRuntime) && rawRuntime > 0 ? Math.round(rawRuntime) : null;
    const genres = Array.isArray(m?.genres) ? m.genres.filter(Boolean) : [];
    const overview = String(m?.overview ?? '').trim();

    return {
      mediaType,
      mainTitle,
      season,
      episode,
      episodeName,
      year,
      tagline,
      rating,
      certification,
      runtime,
      genres,
      overview,
      logo,
      // Wide art wins, and the URL the app already gave us is available a frame
      // after construction — waiting for TMDB is what made the screen black.
      backdrop: String(m?.backdrop || cfg.backdrop || m?.poster || cfg.poster || '').trim(),
    };
  }

  /** Warm the browser cache for the startup art before the screen is shown. */
  private preloadStateArtwork(): void {
    try {
      const cfg = this.player.config;
      for (const url of [cfg.backdrop, cfg.logo, cfg.poster]) {
        if (!url) continue;
        const img = document.createElement('img');
        img.decoding = 'async';
        img.src = url;
      }
    } catch {
      /* preloading is an optimisation only */
    }
  }

  private syncStateArtwork(dm: DisplayMedia): void {
    // TMDB may deliver the logo a few hundred milliseconds after the screen
    // appears; without this the bounce would never start and the logo would
    // never be seen at all.
    if (this.loadingActive && dm.logo && this.dvdBounce) {
      const art = this.loadingDvdLayer.querySelector('.elf-dvd-art') as HTMLImageElement | null;
      if (art && art.getAttribute('src') !== dm.logo) this.startDvdBounce();
    } else if (this.loadingActive && !this.dvdBounce && dm.logo) {
      this.startDvdBounce();
    }
    const backdrop = dm.backdrop;
    for (const img of [this.loadingBackdrop, this.unavailableBackdrop]) {
      if (backdrop) {
        // A w1280 TMDB backdrop is 300–900 KB. On slow pipes the loading
        // screen pulls the small variant so it never starves the stream; the
        // "taking longer" screen (shown when playback is already struggling)
        // keeps the full art.
        const src = img === this.loadingBackdrop
          ? backdrop.replace('/t/p/w1280/', '/t/p/w780/')
          : backdrop;
        if (img.getAttribute('src') !== src) img.src = src;
        img.hidden = false;
      } else {
        img.removeAttribute('src');
        img.hidden = true;
      }
    }
    // The startup screen has no text and no docked logo: the backdrop is the
    // whole picture and the logo bounces over it (see startDvdBounce).
  }

  private startDvdBounce(): void {
    // Decoration only: a bug in the loader must never take the player with it.
    try {
      const dm = this.resolveDisplayMedia();
      const logo = dm.logo;
      if (!logo) {
        // Nothing to bounce. Better an honest backdrop than invented text.
        this.dvdBounce?.stop();
        return;
      }
      if (!this.dvdBounce) this.dvdBounce = mountDvdBounce(this.loadingDvdLayer);
      this.dvdBounce.setImage(logo);
      this.dvdBounce.start();
    } catch {
      /* the loading screen and source list stay fully functional without it */
    }
  }

  private stopDvdBounce(): void {
    this.dvdBounce?.stop();
  }

  private showInitialLoading(): void {
    this.audioStartPickerSessionSignature = '';
    this.audioStartPickerDismissed = false;
    this.hasStartedPlayback = false;
    this.hideAudioStartPicker(false);
    this.loadingActive = true;
    this.slowLoadingActive = false;
    const session = ++this.loadingQuoteSession;
    if (this.loadingQuoteHistory.size > 64) this.loadingQuoteHistory.clear();
    this.player.shell.dataset.initialLoading = 'true';
    this.player.shell.dataset.unavailable = 'false';
    this.loadingScreen.dataset.visible = 'true';
    this.unavailableScreen.dataset.visible = 'false';
    clearTimeout(this.loadingProgressTimer);
    clearTimeout(this.loadingDeadlineTimer);
    clearTimeout(this.loadingHardStopTimer);
    clearTimeout(this.loadingAbsoluteTimer);
    this.loadingAbsoluteTimer = window.setTimeout(() => {
      if (!this.loadingActive) return;
      this.player.cancelStartup();
    }, this.loadingAbsoluteCapMs);
    this.loadingScreen.dataset.progress = 'false';
    this.loadingStatus.textContent = 'Finding available sources…';
    this.loadingProgressTimer = window.setTimeout(() => {
      if (this.loadingActive) this.loadingScreen.dataset.progress = 'true';
    }, 5000);
    // Give mobile startup and the first media segment time to arrive before
    // warning. The slow-connect notice is intentionally later than a brief
    // source/manifest delay; playback continues if it eventually succeeds.
    // The blocking "Taking longer than expected" screen must not cover a
    // stream that is plainly arriving: a fresh byte pulse, decoded data, or a
    // running language probe means the attempt is alive. Those attempts keep
    // the progress screen (with an honest status) and re-check; a genuinely
    // stalled attempt still earns the notice on the first 20 s deadline, and
    // nothing alive hides behind it past a minute.
    const slowNoticeStartedAt = Date.now();
    const armSlowDeadline = (): void => {
      this.loadingDeadlineTimer = window.setTimeout(() => {
        if (!this.loadingActive) return;
        const attemptLive = this.player.startupAttemptProgressing();
        if (attemptLive && Date.now() - slowNoticeStartedAt < 60_000) {
          this.loadingStatus.textContent = 'Still connecting — the stream is on its way…';
          armSlowDeadline();
          return;
        }
        if (!this.claimSlowNotice()) {
          // Retry attempts for the same title keep the progress state, but don't
          // put the identical blocking warning back over the player.
          this.loadingStatus.textContent = 'Still trying to connect…';
          return;
        }
        this.hideInitialLoading(true);
        this.slowLoadingActive = true;
        this.unavailableTitle.textContent = 'Taking longer than expected';
        this.unavailableMessage.textContent = 'Still connecting. You can wait or try again.';
        this.syncStateArtwork(this.resolveDisplayMedia());
        this.unavailableScreen.dataset.visible = 'true';
      }, 20_000);
    };
    armSlowDeadline();
    // Bound genuine no-progress cases without calling a slow stream dead early.
    // A wall-clock cancel here used to murder attempts that were alive but
    // slow — a failover chain cycles lanes every 10-25 s, so at 45 s it is
    // routinely mid-switch and the viewer's next source never gets its turn.
    // Only a wedged attempt (nothing moving for a long time) earns the kill;
    // a live one keeps the "Taking longer than expected" notice up instead.
    const armHardStop = (): void => {
      this.loadingHardStopTimer = window.setTimeout(() => {
        if (!this.loadingActive && !this.slowLoadingActive) return;
        if (this.player.startupAttemptAlive()) {
          armHardStop();
          return;
        }
        this.player.cancelStartup();
      }, 15_000);
    };
    this.loadingHardStopTimer = window.setTimeout(armHardStop, 45_000);
    this.loadingStatus.textContent = 'Finding the best available source…';
    this.syncStateArtwork(this.resolveDisplayMedia());
    this.startDvdBounce();
    clearInterval(this.loadingQuoteTimer);
    this.loadingQuoteTimer = window.setInterval(() => {
      if (!this.loadingActive || session !== this.loadingQuoteSession) return;
      // Keep something fresh on screen immediately, then replace it with a new
      // live quote as soon as the request resolves. No repeated four-quote loop.
      this.showNextFallbackQuote();
      void this.fetchLoadingQuote(session);
    }, 6500);
  }

  private claimSlowNotice(): boolean {
    if (this.slowNoticeShown) return false;
    this.slowNoticeShown = true;
    return true;
  }

  private showNextFallbackQuote(): void {
    let item = FALLBACK_LOADING_QUOTES[this.loadingQuoteIndex % FALLBACK_LOADING_QUOTES.length];
    for (let i = 0; i < FALLBACK_LOADING_QUOTES.length; i++) {
      const candidate = FALLBACK_LOADING_QUOTES[(this.loadingQuoteIndex + i) % FALLBACK_LOADING_QUOTES.length];
      if (!this.loadingQuoteHistory.has(candidate.quote)) {
        item = candidate;
        this.loadingQuoteIndex = (this.loadingQuoteIndex + i + 1) % FALLBACK_LOADING_QUOTES.length;
        break;
      }
    }
    this.setLoadingQuote(item);
  }

  private setLoadingQuote(item: { quote: string; author: string }): void {
    this.loadingQuoteHistory.add(item.quote);
    this.loadingQuote.textContent = `“${item.quote}”`;
    this.loadingQuoteAuthor.textContent = item.author ? `— ${item.author}` : '';
  }

  private async fetchLoadingQuote(session: number, allowDuplicateRetry = true): Promise<void> {
    this.loadingQuoteAbort?.abort();
    const controller = new AbortController();
    this.loadingQuoteAbort = controller;
    const timeout = window.setTimeout(() => controller.abort(), 2600);
    try {
      const res = await fetch('https://zenquotes.io/api/random', {
        signal: controller.signal,
        credentials: 'omit',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const data = (await res.json()) as { q?: unknown; a?: unknown }[] | null;
      const quote = String(data?.[0]?.q ?? '').trim();
      const author = String(data?.[0]?.a ?? '').trim();
      if (!this.loadingActive || session !== this.loadingQuoteSession || !quote || quote.length > 280) return;
      if (this.loadingQuoteHistory.has(quote)) {
        if (allowDuplicateRetry) void this.fetchLoadingQuote(session, false);
        return;
      }
      this.setLoadingQuote({ quote, author: author.slice(0, 90) });
    } catch {
      /* Offline/CORS failures retain the larger, non-repeating local fallback set. */
    } finally {
      clearTimeout(timeout);
      if (this.loadingQuoteAbort === controller) this.loadingQuoteAbort = null;
    }
  }

  private hideInitialLoading(keepHardStop = false): void {
    this.loadingActive = false;
    this.stopDvdBounce();
    this.loadingQuoteSession++;
    clearInterval(this.loadingQuoteTimer);
    clearTimeout(this.loadingProgressTimer);
    clearTimeout(this.loadingDeadlineTimer);
    clearTimeout(this.loadingAbsoluteTimer);
    this.loadingAbsoluteTimer = 0;
    if (!keepHardStop) { clearTimeout(this.loadingHardStopTimer); this.loadingHardStopTimer = 0; this.slowLoadingActive = false; }
    this.loadingDeadlineTimer = 0;
    this.loadingQuoteTimer = 0;
    this.loadingQuoteAbort?.abort();
    this.loadingQuoteAbort = null;
    this.player.shell.dataset.initialLoading = 'false';
    this.loadingScreen.dataset.progress = 'false';
    this.loadingScreen.dataset.visible = 'false';
  }

  private showUnavailable(message?: string): void {
    this.hideInitialLoading();
    this.hideAudioStartPicker(false);
    this.hideRatingIntro();
    this.closePanel();
    if (this.epWheelOpen) this.closeEpisodeWheel();
    this.player.shell.dataset.pauseScreen = 'false';
    this.player.shell.dataset.buffering = 'false';
    this.player.shell.dataset.unavailable = 'true';
    this.unavailableTitle.textContent = "Couldn't find this title";
    this.unavailableMessage.textContent =
      message || 'No playable sources are available right now. Please try again in a moment.';
    this.syncStateArtwork(this.resolveDisplayMedia());
    this.unavailableScreen.dataset.visible = 'true';
  }

  private createTitleVisual(dm: DisplayMedia, variant: 'dock' | 'pause'): HTMLElement | null {
    if (dm.logo) {
      const img = document.createElement('img');
      img.className = `elf-title-logo elf-title-logo--${variant}`;
      img.src = dm.logo;
      img.alt = dm.mainTitle || 'Title';
      img.decoding = 'async';
      img.onerror = () => {
        if (dm.logo && this.failedLogoUrl !== dm.logo) {
          this.failedLogoUrl = dm.logo;
          this.lastMediaSig = '';
          this.syncMediaMetadata();
        }
      };
      return img;
    }
    if (dm.mainTitle) {
      const cartoon = el('div', `elf-title-cartoon elf-title-cartoon--${variant}`);
      cartoon.textContent = dm.mainTitle;
      return cartoon;
    }
    return null;
  }

  private syncMediaMetadata(): void {
    const cfg = this.player.config;
    this.backPillBtn.hidden = cfg.back === false;
    this.brandTextEl.textContent = String(cfg.brand || DEFAULT_BRAND_NAME);

    const dm = this.resolveDisplayMedia();
    const sig = JSON.stringify(dm);
    if (sig === this.lastMediaSig) return;
    this.lastMediaSig = sig;
    this.syncStateArtwork(dm);

    /* A. Top-line title context + episode navigation trigger */
    this.topTitleEl.textContent = dm.mainTitle;
    this.topTitleEl.hidden = !dm.mainTitle;
    this.episodesBtn.hidden = dm.mediaType !== 'tv';
    if (dm.mediaType === 'tv' && dm.season && dm.episode) {
      const epCode = `S${dm.season} · E${dm.episode}`;
      this.topEpisodeEl.textContent = dm.episodeName ? `${epCode} — ${dm.episodeName}` : epCode;
      this.topEpisodeEl.hidden = false;
    } else {
      this.topEpisodeEl.textContent = '';
      this.topEpisodeEl.hidden = true;
      if (this.epWheelOpen) this.closeEpisodeWheel();
    }

    /* B. Cinema Paused Screen (Title Logo / Cartoony Title + PAUSED + "Tagline" + Year • ★ Rating + Overview) */
    this.pauseTitleSlot.replaceChildren();
    const pauseVisual = this.createTitleVisual(dm, 'pause');
    if (pauseVisual) this.pauseTitleSlot.appendChild(pauseVisual);

    if (dm.tagline) {
      const cleanTag = dm.tagline.replace(/^["“]+|["”]+$/g, '');
      this.pauseTaglineEl.textContent = `“${cleanTag}”`;
      this.pauseTaglineEl.hidden = false;
    } else {
      this.pauseTaglineEl.textContent = '';
      this.pauseTaglineEl.hidden = true;
    }

    const factItems: string[] = [];
    if (dm.year) factItems.push(`<span class="elf-pf-year">${esc(dm.year)}</span>`);
    if (dm.rating !== null) {
      factItems.push(
        `<span class="elf-pf-rating"><span class="elf-pf-star">${I.star}</span>${esc(dm.rating.toFixed(1))}</span>`,
      );
    }
    if (dm.mediaType === 'tv' && dm.season && dm.episode) {
      const epStr = dm.episodeName
        ? `S${dm.season} E${dm.episode} · ${dm.episodeName}`
        : `S${dm.season} E${dm.episode}`;
      factItems.push(`<span class="elf-pf-ep">${esc(epStr)}</span>`);
    } else if (dm.genres.length > 0 && dm.rating === null) {
      factItems.push(`<span class="elf-pf-genre">${esc(dm.genres.slice(0, 2).join(', '))}</span>`);
    }
    this.pauseFactsEl.innerHTML = factItems.join('<span class="elf-pf-dot">•</span>');
    this.pauseFactsEl.hidden = factItems.length === 0;

    this.pauseOverviewEl.textContent = dm.overview;
    this.pauseOverviewEl.hidden = !dm.overview;
    this.showRatingIntroIfReady(dm);
  }

  private showRatingIntroIfReady(dm = this.resolveDisplayMedia()): void {
    if (!dm.certification) {
      this.hideRatingIntro();
      this.ratingIntroKey = '';
      return;
    }
    if (
      !this.hasStartedPlayback ||
      this.player.video.paused ||
      this.loadingActive ||
      this.player.shell.dataset.unavailable === 'true'
    ) return;

    const media = this.player.getMediaInfo();
    const mediaKey = String(media?.tmdbId ?? this.player.config.tmdb ?? dm.mainTitle);
    const key = `${mediaKey}|${dm.mediaType}|${dm.certification}`;
    if (key === this.ratingIntroKey) return;
    this.ratingIntroKey = key;

    const ratingLabel = /^(?:NR|not rated|unrated)$/i.test(dm.certification)
      ? 'Not Rated'
      : `Rated ${dm.certification}`;
    const facts = [dm.mainTitle, dm.year, formatRuntime(dm.runtime)].filter(Boolean);
    const factLine = facts.join(' · ');
    this.ratingIntroLevel.textContent = ratingLabel;
    this.ratingIntroMeta.textContent = factLine;
    this.ratingIntroMeta.hidden = !factLine;
    this.ratingIntro.setAttribute('aria-label', [ratingLabel, factLine].filter(Boolean).join('. '));

    clearTimeout(this.ratingIntroTimer);
    this.ratingIntro.dataset.visible = 'false';
    void this.ratingIntro.offsetWidth;
    this.ratingIntro.dataset.visible = 'true';
    this.ratingIntroTimer = window.setTimeout(() => {
      this.ratingIntro.dataset.visible = 'false';
      this.ratingIntroTimer = 0;
    }, 4400);
  }

  private hideRatingIntro(): void {
    clearTimeout(this.ratingIntroTimer);
    this.ratingIntroTimer = 0;
    this.ratingIntro.dataset.visible = 'false';
  }

  private enterPauseScreen(): void {
    if (this.locked || this.panel.dataset.open === 'true' || this.epWheelOpen) return;
    clearTimeout(this.hideTimer);
    clearTimeout(this.pauseIdleTimer);
    this.player.shell.dataset.pauseScreen = 'true';
    this.player.shell.dataset.ui = 'hidden';
    // Paused -> brand logo & name at 100% opacity!
    this.player.shell.dataset.brandFull = 'true';
  }

  private schedulePauseScreen(ms = 3200): void {
    clearTimeout(this.pauseIdleTimer);
    if (
      !this.player.video.paused ||
      !this.hasStartedPlayback ||
      this.locked ||
      this.panel.dataset.open === 'true' ||
      this.epWheelOpen
    ) {
      return;
    }
    this.pauseIdleTimer = window.setTimeout(() => {
      if (
        this.player.video.paused &&
        this.hasStartedPlayback &&
        this.panel.dataset.open !== 'true' &&
        !this.epWheelOpen &&
        !this.locked
      ) {
        this.enterPauseScreen();
      }
    }, ms);
  }

  /* ------------------------------------------------------------------ */
  /* Wiring & Gestures                                                   */
  /* ------------------------------------------------------------------ */

  /** Treat the media element as the source of truth, not the event name. A stale
   * play/pause event can arrive while a replacement source is attaching. */
  private syncPlaybackStateFromMedia(): boolean {
    const playing = !this.player.video.paused && !this.player.video.ended;
    this.player.shell.dataset.playing = String(playing);
    this.player.shell.dataset.paused = String(!playing);
    this.playBtn.innerHTML = playing ? I.pauseSolid : I.playSolid;
    this.playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    return playing;
  }

  private handleVideoPlay(): void {
    if (!this.syncPlaybackStateFromMedia()) return;
    const shell = this.player.shell;
    const firstStart = !this.hasStartedPlayback;
    this.hasStartedPlayback = true;
    clearTimeout(this.pauseIdleTimer);
    shell.dataset.pauseScreen = 'false';
    this.syncAudioStartPicker();

    // Brand pill: 100% opacity when started, then fades smoothly while playing!
    clearTimeout(this.startWindowTimer);
    if (firstStart) {
      shell.dataset.brandFull = 'true';
      this.startWindowTimer = window.setTimeout(() => {
        if (!this.player.video.paused) {
          shell.dataset.brandFull = 'false';
        }
      }, 3600);
    } else {
      shell.dataset.brandFull = 'false';
    }

    this.flashIcon(I.playSolid);
    this.scheduleHide();
    this.showRatingIntroIfReady();
  }

  private handleVideoPause(): void {
    if (this.syncPlaybackStateFromMedia()) return;
    const v = this.player.video;
    const shell = this.player.shell;
    this.stopHold2x();
    this.hideRatingIntro();
    clearTimeout(this.startWindowTimer);
    // When paused: brand logo & TheOGPirateBot opacity is 100%!
    shell.dataset.brandFull = 'true';
    this.flashIcon(I.pauseSolid);

    if (!this.locked) {
      if (this.hasStartedPlayback || v.currentTime > 0) {
        this.hasStartedPlayback = true;
        this.enterPauseScreen();
      } else {
        this.showUI();
      }
    }
  }

  private wire(): void {
    const v = this.player.video;
    const shell = this.player.shell;
    const bus = this.player.bus;
    const step = Number(this.player.config.skipStep ?? 10);

    this.backPillBtn.onclick = (e) => {
      e.stopPropagation();
      this.player.bus.emit('back', {});
      try {
        if (window === window.top && window.history.length > 1) {
          window.history.back();
        }
      } catch {
        /* cross-origin parent iframe — postMessage bridge already delivered `back` */
      }
    };

    this.playBtn.onclick = () => {
      this.triggerBtnPop(this.playBtn);
      this.player.toggle();
    };
    this.bigPlay.onclick = (e) => {
      e.stopPropagation();
      this.player.toggle();
    };

    this.back10.onclick = () => this.skipAndTwist('back', -step);
    this.fwd10.onclick = () => this.skipAndTwist('fwd', step);

    this.volBtn.onclick = () => {
      this.triggerBtnPop(this.volBtn);
      this.player.setMuted(!this.player.getState().muted);
    };
    this.volSlider.oninput = () => this.player.setVolume(Number(this.volSlider.value));

    this.episodesBtn.onclick = () => this.toggleEpisodeWheel();
    this.qualityTopBtn.onclick = () => this.togglePanel('quality', 'quality');
    this.settingsBtn.onclick = () => this.togglePanel('playback');
    this.audioQuickBtn.onclick = () => this.togglePanel('tracks', 'audio');
    this.subtitleQuickBtn.onclick = () => this.togglePanel('tracks', 'subtitle-tracks');
    this.speedBtn.onclick = () => this.togglePanel('playback', 'speed');

    const toggleRemTime = (e: Event) => {
      e.stopPropagation();
      this.showRemainingTime = !this.showRemainingTime;
      this.durTimeEl.dataset.remaining = String(this.showRemainingTime);
      this.lastDurStr = '';
      this.refreshTimeReadouts();
    };
    this.durTimeEl.onclick = toggleRemTime;
    this.durTimeEl.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleRemTime(e);
      }
    };

    this.endsAtBtn.onclick = (e) => {
      e.stopPropagation();
      this.endsAt12h = !this.endsAt12h;
      this.endsAtBtn.dataset.fmt = this.endsAt12h ? '12h' : '24h';
      this.lastEndsAtStr = '';
      this.triggerBtnPop(this.endsAtBtn);
      this.refreshTimeReadouts();
    };

    this.nextEpBtn.onclick = (e) => {
      e.stopPropagation();
      this.nextEpWrap.dataset.visible = 'false';
      void this.player.nextEpisode();
    };
    this.nextEpDismissBtn.onclick = (e) => {
      e.stopPropagation();
      const dm = this.resolveDisplayMedia();
      this.nextEpDismissedKey = `${dm.season ?? 1}:${dm.episode ?? 1}`;
      this.nextEpWrap.dataset.visible = 'false';
    };

    this.epWheelOverlay.onclick = (e) => {
      if (!(e.target instanceof HTMLElement)) return;
      if (!e.target.closest('.elf-ep-wheel-item, .elf-ep-season-pill')) {
        this.closeEpisodeWheel();
      }
    };
    let wheelCurveFrame = 0;
    this.epWheelList.addEventListener('scroll', () => {
      // Coalesce layout reads to one rAF per frame — raw scroll handlers that
      // read getBoundingClientRect() cause visible jank on long episode lists.
      if (wheelCurveFrame) return;
      wheelCurveFrame = requestAnimationFrame(() => {
        wheelCurveFrame = 0;
        this.syncWheelCurve();
      });
    }, { passive: true });

    // Hold on the `1x` speed pill ALSO triggers temporary 2x boost!
    let speedBtnHoldTimer = 0;
    let speedBtnHeld = false;
    this.speedBtn.addEventListener('pointerdown', () => {
      speedBtnHeld = false;
      clearTimeout(speedBtnHoldTimer);
      speedBtnHoldTimer = window.setTimeout(() => {
        if (!v.paused) {
          speedBtnHeld = true;
          this.startHold2x();
        }
      }, 320);
    });
    const endSpeedBtnHold = (e: Event) => {
      clearTimeout(speedBtnHoldTimer);
      if (speedBtnHeld) {
        speedBtnHeld = false;
        this.stopHold2x();
        e.preventDefault();
        e.stopPropagation();
      }
    };
    this.speedBtn.addEventListener('pointerup', endSpeedBtnHold);
    this.speedBtn.addEventListener('pointercancel', endSpeedBtnHold);
    this.speedBtn.addEventListener('pointerleave', endSpeedBtnHold);

    this.lockBtn.onclick = () => this.setLocked(true);
    this.unlockPill.onclick = (e) => {
      e.stopPropagation();
      this.setLocked(false);
    };

    this.pipBtn.onclick = () => {
      this.triggerBtnPop(this.pipBtn);
      void this.player.togglePip();
    };
    this.fsBtn.onclick = () => {
      this.triggerBtnPop(this.fsBtn);
      void this.player.fullscreen(!this.player.getState().fullscreen);
    };

    this.panelBackdrop.onclick = () => this.closePanel();

    this.wireSurfaceGestures(step);

    shell.addEventListener('pointermove', (e) => {
      if (this.locked) return;
      if (e.pointerType === 'mouse') {
        this.showUI();
      }
    });
    shell.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' && !this.locked) {
        if (v.paused && this.hasStartedPlayback) this.enterPauseScreen();
        else this.scheduleHide();
      }
    });
    shell.addEventListener('focusin', () => this.showUI());
    shell.addEventListener('focusout', () => {
      window.setTimeout(() => this.scheduleHide(), 0);
    });

    v.addEventListener('play', () => this.handleVideoPlay());
    v.addEventListener('pause', () => this.handleVideoPause());
    v.addEventListener('ended', () => this.syncPlaybackStateFromMedia());
    v.addEventListener('emptied', () => this.syncPlaybackStateFromMedia());
    v.addEventListener('waiting', () => (shell.dataset.buffering = 'true'));
    const markPlaybackReady = () => {
      // Ignore late media events from an attempt already declared unavailable.
      if (shell.dataset.unavailable === 'true') return;
      this.slowNoticeShown = false;
      shell.dataset.buffering = 'false';
      shell.dataset.unavailable = 'false';
      this.unavailableScreen.dataset.visible = 'false';
      this.hideInitialLoading();
    };
    v.addEventListener('playing', () => {
      this.syncPlaybackStateFromMedia();
      markPlaybackReady();
      this.showRatingIntroIfReady();
    });
    v.addEventListener('loadeddata', markPlaybackReady);

    bus.on('media', () => {
      this.failedLogoUrl = '';
      this.syncMediaMetadata();
    });
    bus.on('config', () => {
      this.syncMediaMetadata();
      this.renderSegments();
    });
    bus.on('sources', () => {
      if (this.loadingActive) this.loadingStatus.textContent = 'Source found. Preparing playback…';
      const cfg = this.player.config;
      const sessionSignature = JSON.stringify([
        cfg.tmdb ?? '', cfg.anilist ?? '', cfg.anilistEpisode ?? '',
        cfg.mediaType ?? '', cfg.season ?? '', cfg.episode ?? '',
      ]);
      const sessionChanged = sessionSignature !== this.audioStartPickerSessionSignature;
      this.audioStartPickerSessionSignature = sessionSignature;
      if (sessionChanged || !this.hasStartedPlayback) {
        this.audioStartPickerDismissed = false;
        this.hideAudioStartPicker(false);
        this.hasStartedPlayback = false;
        this.hideRatingIntro();
        shell.dataset.pauseScreen = 'false';
        shell.dataset.brandFull = 'true';
      } else {
        // Audio selection can reorder the same source list. Keep playback
        // chrome and the startup chooser alive; this is not a new playback.
        this.syncAudioQuickLabel();
      }
      this.syncMediaMetadata();
      this.syncCapabilities();
      this.rebuildPanelIfOpen();
    });
    bus.on('sourcesUpdated', () => {
      this.syncCapabilities();
      this.rebuildPanelIfOpen();
    });
    bus.on('sourceChange', (d) => {
      if (this.loadingActive) this.loadingStatus.textContent = 'Preparing your stream…';
      this.syncCapabilities();
      this.rebuildPanelIfOpen();
      const ev = d as { label?: string; manual?: boolean } | undefined;
      if (ev?.manual && ev.label) this.showToast(ev.label);
    });
    bus.on('server:switch', () => {
      this.showToast('Server failed. Trying another option…', 3500, 'warn');
    });
    bus.on('qualityLevels', () => {
      this.syncCapabilities();
      this.rebuildPanelIfOpen();
    });
    bus.on('qualityEffective', (d) => this.syncQualityBadge(d as { mode?: string; height?: number }));
    bus.on('qualityChange', (d) => this.syncQualityBadge(d as { mode?: string; height?: number }));
    bus.on('audioTracks', () => {
      this.syncCapabilities();
      this.rebuildPanelIfOpen();
    });
    bus.on('audioChange', (d) => {
      clearTimeout(this.searchingTimer);
      this.audioQuickBtn.dataset.switching = 'false';
      this.syncAudioQuickLabel();
      this.rebuildPanelIfOpen();
      const label = (d as { label?: string })?.label ?? '';
      if (this.hasRenderedAudioSelection && label) {
        this.showToast(`Audio · ${label}`);
      }
      this.hasRenderedAudioSelection = true;
    });
    bus.on('audio:searching', (d) => {
      const ev = d as { label?: string; manual?: boolean } | undefined;
      if (ev?.manual !== true) return;
      clearTimeout(this.searchingTimer);
      this.audioQuickBtn.dataset.switching = 'true';
      const label = ev.label ?? '';
      this.searchingTimer = window.setTimeout(() => {
        if (label) this.showToast(`Switching to ${label}…`, 3500);
      }, 350);
    });
    bus.on('audio:unavailable', (d) => {
      clearTimeout(this.searchingTimer);
      this.audioQuickBtn.dataset.switching = 'false';
      this.syncAudioQuickLabel();
      this.rebuildPanelIfOpen();
      const ev = d as { message?: string; label?: string; manual?: boolean } | undefined;
      if (ev?.manual !== true) return;
      this.showToast(ev.message ?? `No ${ev.label ?? 'requested'} audio was found in the available sources.`, 6000, 'warn');
    });
    bus.on('subtitleTracks', () => {
      this.syncCapabilities();
      this.rebuildPanelIfOpen();
    });
    bus.on('subtitleChange', () => {
      this.syncCapabilities();
      this.rebuildPanelIfOpen();
    });
    bus.on('subtitleOffsetChange', (d) => {
      this.syncSubSyncBars((d as { offsetSec?: number })?.offsetSec ?? this.player.getSubtitleOffset());
    });
    bus.on('subtitleError', (d) => {
      const message = (d as { message?: string })?.message ?? 'Subtitle track could not be loaded';
      this.showToast(`${message}. Try another track.`, 6000, 'warn');
    });
    bus.on('volumechange', (d) => this.syncVolume(d as { volume: number; muted: boolean }));
    bus.on('speedchange', (d) => {
      const sp = (d as { speed?: number })?.speed ?? v.playbackRate;
      if (!this.holdActive) {
        this.speedBtn.textContent = `${trim(sp)}×`;
        this.speedBtn.dataset.active = String(sp !== 1);
      }
      this.rebuildPanelIfOpen();
    });
    bus.on('segments:invalidate', () => this.renderSegments());
    bus.on('durationchange', () => {
      this.syncCapabilities();
      this.renderSegments();
    });
    v.addEventListener('loadedmetadata', () => this.renderSegments());
    bus.on('autoplay:blocked', () => this.showToast('Tap to play with sound'));
    bus.on('playRejected', (d) => {
      const reason = (d as { reason?: string })?.reason;
      const message = reason === 'blocked'
        ? 'Your browser blocked playback. Tap Play to try again.'
        : 'Playback was interrupted. Tap Play to try again.';
      this.showToast(message, 4500, 'warn');
    });
    bus.on('error', (d) => {
      const code = (d as { code?: string })?.code ?? '';
      if (code === 'no-sources' || code === 'all-sources-failed' || code.startsWith('resolve-')) {
        // Say WHICH failure this is. Three very different faults - the API
        // refused us, we reached it and the title genuinely has nothing, and we
        // got sources but none would play - all used to read as "check your
        // connection", which sends everyone hunting in the wrong place. The
        // detail is the status or the message the backend already returned; it
        // contains no provider names and no URLs, so it is safe to display.
        const detail = String((d as { message?: string })?.message ?? '').slice(0, 120);
        const message = code.startsWith('resolve-')
          ? `We couldn’t reach this title’s sources (${code.replace('resolve-', 'request ')}${detail ? `: ${detail}` : ''}). Check your connection and try again.`
          : code === 'all-sources-failed'
            ? `None of the available sources could start playback${detail ? ` (${detail})` : ''}. Please try again.`
            : `We couldn’t find a playable stream for this title${detail ? ` (${detail})` : ''}. Please try again later.`;
        this.showUnavailable(message);
      }
    });
    v.addEventListener('ended', () => {
      const dm = this.resolveDisplayMedia();
      const epKey = `${dm.season ?? 1}:${dm.episode ?? 1}`;
      if (
        dm.mediaType === 'tv' &&
        this.player.config.autoplayNextEp !== false &&
        this.nextEpDismissedKey !== epKey &&
        this.player.getNextEpisodeTarget()
      ) {
        this.nextEpWrap.dataset.visible = 'false';
        void this.player.nextEpisode();
      }
    });

    bus.on('episodesCatalog', () => {
      if (this.epWheelOpen) {
        const cat = this.player.getSeasonCatalog(this.epWheelSeason);
        if (cat) {
          this.epWheelSeasons = cat.seasons;
          this.epWheelEpisodes = cat.episodes;
          this.renderEpisodeWheelDOM();
        }
      }
    });
    bus.on('episodeChange', (d) => {
      const ev = d as { season?: number; episode?: number } | undefined;
      this.slowNoticeShown = false;
      this.showInitialLoading();
      this.nextEpDismissedKey = '';
      this.nextSeasonRequested = 0;
      this.nextEpWrap.dataset.visible = 'false';
      this.lastMediaSig = '';
      this.syncMediaMetadata();
      if (ev?.season && ev?.episode) {
        this.showToast(`Season ${ev.season} · Episode ${ev.episode}`);
      }
      if (this.epWheelOpen) {
        this.epWheelSeason = ev?.season ?? this.epWheelSeason;
        this.renderEpisodeWheelDOM();
      }
    });
    bus.on('episode:next', () => this.showToast('Loading next…'));
    bus.on('fullscreen', (d) => {
      const on = Boolean((d as { on?: boolean })?.on);
      shell.dataset.fullscreen = String(on);
      this.fsBtn.title = on ? 'Exit fullscreen' : 'Fullscreen';
      this.fsBtn.setAttribute('aria-label', on ? 'Exit fullscreen' : 'Fullscreen');
      this.syncAudioStartPicker();
    });

    this.wireScrub();
    if (this.player.config.keyboard !== false) this.wireKeyboard();
  }

  /* ------------------------------------------------------------------ */
  /* Touch & Pointer Surface Gestures (Double-Tap 10s + Hold 2x + Lock)  */
  /* ------------------------------------------------------------------ */

  private isInteractiveChrome(target: EventTarget | null): boolean {
    // SVG icons inside controls are Element targets, not HTMLElement targets.
    // Treating them as the video surface caused delayed accidental play/panel-close taps.
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest(
        '.elf-brand-cluster, .elf-top-actions, .elf-bottom-dock, .elf-panel, .elf-panel-backdrop, .elf-ep-wheel-overlay, .elf-loading-screen, .elf-unavailable-screen, .elf-skip, .elf-next-ep-wrap, .elf-unlock-pill, .elf-bigplay, .elf-audio-start-picker, .elf-sub-box',
      ),
    );
  }

  private wireSurfaceGestures(step: number): void {
    const shell = this.player.shell;
    const v = this.player.video;

    const getTwoTouchDist = (): number => {
      const pts = Array.from(this.touchPoints.values());
      if (pts.length < 2) return 0;
      return Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    };

    shell.addEventListener('pointerdown', (e) => {
      if (this.isInteractiveChrome(e.target)) return;
      if (e.button !== undefined && e.button !== 0) return;

      if (this.locked) {
        this.peekUnlockPill();
        return;
      }

      if (e.pointerType === 'touch') {
        this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.touchPoints.size >= 2) {
          this.pinchActive = true;
          this.pinchStartDist = Math.max(10, getTwoTouchDist());
          this.pointerDownPos = null;
          this.tapCount = 0;
          clearTimeout(this.singleTapTimer);
          clearTimeout(this.holdTimer);
          if (this.holdActive) this.stopHold2x();
          return;
        }
      }

      this.pointerDownPos = {
        x: e.clientX,
        y: e.clientY,
        id: e.pointerId,
        pointerType: e.pointerType || 'mouse',
      };

      clearTimeout(this.holdTimer);
      this.holdTimer = window.setTimeout(() => {
        if (!this.pointerDownPos || this.pinchActive || v.paused || this.dragging || this.locked) return;
        this.startHold2x();
      }, 380);
    });

    shell.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch' && this.touchPoints.has(e.pointerId)) {
        this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.pinchActive && this.touchPoints.size >= 2 && !this.locked) {
          const dist = getTwoTouchDist();
          if (this.pinchStartDist > 0 && dist > 0) {
            const ratio = dist / this.pinchStartDist;
            if (ratio > 1.15 && this.player.getZoomMode() !== 'cover') {
              this.player.setZoomMode('cover');
              this.pinchStartDist = dist;
              this.showToast('Zoomed to fill');
            } else if (ratio < 0.86 && this.player.getZoomMode() !== 'fit') {
              this.player.setZoomMode('fit');
              this.pinchStartDist = dist;
              this.showToast('Original fit');
            }
          }
          return;
        }
      }

      if (!this.pointerDownPos || e.pointerId !== this.pointerDownPos.id) return;
      const dx = Math.abs(e.clientX - this.pointerDownPos.x);
      const dy = Math.abs(e.clientY - this.pointerDownPos.y);
      if (dx > 14 || dy > 14) {
        clearTimeout(this.holdTimer);
        if (!this.holdActive) this.pointerDownPos = null;
      }
    });

    const finishPointer = (e: PointerEvent, cancelled = false) => {
      if (e.pointerType === 'touch') {
        this.touchPoints.delete(e.pointerId);
        if (this.pinchActive) {
          if (this.touchPoints.size === 0) {
            this.pinchActive = false;
            this.pinchStartDist = 0;
          }
          this.suppressClickUntil = Date.now() + 280;
          this.pointerDownPos = null;
          clearTimeout(this.holdTimer);
          return;
        }
      }

      clearTimeout(this.holdTimer);
      if (this.holdActive) {
        this.stopHold2x();
        this.suppressClickUntil = Date.now() + 260;
        this.pointerDownPos = null;
        return;
      }
      if (!this.pointerDownPos || e.pointerId !== this.pointerDownPos.id) return;
      const down = this.pointerDownPos;
      this.pointerDownPos = null;
      if (cancelled || this.locked || this.isInteractiveChrome(e.target)) return;

      this.suppressClickUntil = Date.now() + 320;
      this.handleSurfaceTap(e.clientX, down.pointerType, step);
    };

    shell.addEventListener('pointerup', (e) => finishPointer(e, false));
    shell.addEventListener('pointercancel', (e) => finishPointer(e, true));

    shell.addEventListener('click', (e) => {
      if (this.isInteractiveChrome(e.target)) return;
      if (Date.now() < this.suppressClickUntil || this.locked) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
  }

  private handleSurfaceTap(clientX: number, pointerType: string, step: number): void {
    const shell = this.player.shell;
    const rect = shell.getBoundingClientRect();
    const relX = (clientX - rect.left) / Math.max(1, rect.width);
    const zone: 'left' | 'center' | 'right' =
      relX < 0.36 ? 'left' : relX > 0.64 ? 'right' : 'center';

    if (this.dtapAccumSec > 0 && this.tapZone === zone && (zone === 'left' || zone === 'right')) {
      clearTimeout(this.singleTapTimer);
      this.triggerDoubleTapSkip(zone, step);
      return;
    }

    if (this.tapCount === 1 && this.tapZone === zone) {
      clearTimeout(this.singleTapTimer);
      this.tapCount = 0;
      if (zone === 'left' || zone === 'right') {
        this.triggerDoubleTapSkip(zone, step);
      } else if (pointerType === 'mouse') {
        void this.player.fullscreen(!this.player.getState().fullscreen);
      } else {
        this.player.toggle();
      }
      return;
    }

    this.tapCount = 1;
    this.tapZone = zone;
    clearTimeout(this.singleTapTimer);
    this.singleTapTimer = window.setTimeout(() => {
      this.tapCount = 0;
      if (this.panel.dataset.open === 'true') {
        this.closePanel();
        return;
      }
      if (pointerType === 'touch') {
        if (shell.dataset.pauseScreen === 'true') {
          // Single tap on Paused Cinema Screen wakes up controls (and drifts back to Paused Screen if left idle)
          this.showUI();
        } else if (shell.dataset.ui === 'visible') {
          if (this.player.video.paused && this.hasStartedPlayback) {
            this.enterPauseScreen();
          } else {
            shell.dataset.ui = 'hidden';
            clearTimeout(this.hideTimer);
          }
        } else {
          this.showUI();
        }
      } else {
        this.player.toggle();
      }
    }, 220);
  }

  private triggerDoubleTapSkip(side: 'left' | 'right', step: number): void {
    const delta = side === 'left' ? -step : step;
    this.skipAndTwist(side === 'left' ? 'back' : 'fwd', delta);

    this.dtapAccumSec += step;
    clearTimeout(this.dtapResetTimer);
    this.dtapResetTimer = window.setTimeout(() => {
      this.dtapAccumSec = 0;
      this.tapZone = null;
    }, 650);

    if (side === 'left') {
      this.dtapLeftText.textContent = `-${this.dtapAccumSec}s`;
      this.dtapLeftEl.dataset.show = 'false';
      void this.dtapLeftEl.offsetWidth;
      this.dtapLeftEl.dataset.show = 'true';
      clearTimeout(this.dtapHideLeftTimer);
      this.dtapHideLeftTimer = window.setTimeout(() => {
        this.dtapLeftEl.dataset.show = 'false';
      }, 620);
    } else {
      this.dtapRightText.textContent = `+${this.dtapAccumSec}s`;
      this.dtapRightEl.dataset.show = 'false';
      void this.dtapRightEl.offsetWidth;
      this.dtapRightEl.dataset.show = 'true';
      clearTimeout(this.dtapHideRightTimer);
      this.dtapHideRightTimer = window.setTimeout(() => {
        this.dtapRightEl.dataset.show = 'false';
      }, 620);
    }
  }

  private startHold2x(): void {
    if (this.holdActive || this.locked) return;
    this.holdActive = true;
    this.holdSavedSpeed = this.player.video.playbackRate || 1;
    this.player.setSpeed(2);
    this.speedHoldBadge.dataset.show = 'true';
  }

  private stopHold2x(): void {
    if (!this.holdActive) return;
    this.holdActive = false;
    this.speedHoldBadge.dataset.show = 'false';
    this.player.setSpeed(this.holdSavedSpeed);
  }

  /* ------------------------------------------------------------------ */
  /* Screen Lock Mode                                                    */
  /* ------------------------------------------------------------------ */

  private setLocked(on: boolean): void {
    this.locked = on;
    const shell = this.player.shell;
    shell.dataset.locked = String(on);

    if (on) {
      this.stopHold2x();
      this.closePanel();
      this.closeEpisodeWheel();
      this.nextEpWrap.dataset.visible = 'false';
      shell.dataset.pauseScreen = 'false';
      shell.dataset.ui = 'hidden';
      clearTimeout(this.hideTimer);
      clearTimeout(this.pauseIdleTimer);
      this.peekUnlockPill();
    } else {
      clearTimeout(this.lockPeekTimer);
      this.unlockPill.dataset.show = 'false';
      this.showUI();
      this.showToast('Controls unlocked', 1400);
    }
  }

  private peekUnlockPill(): void {
    this.unlockPill.dataset.show = 'true';
    clearTimeout(this.lockPeekTimer);
    this.lockPeekTimer = window.setTimeout(() => {
      this.unlockPill.dataset.show = 'false';
    }, 2600);
  }

  /* ------------------------------------------------------------------ */
  /* Live Audio/Subtitles quick states and split track picker                     */
  /* ------------------------------------------------------------------ */

  private syncAudioQuickLabel(): void {
    const st = this.player.getState();
    const tracks = this.player.getAudioTracks();
    const selected = tracks.find((track) => st.audioId ? track.id === st.audioId : track.lang === st.audioLang);
    // Keep the live label neutral until the engine confirms an active track.
    // Requested preferences and provider hints remain in the picker, not on the
    // playback chrome where they can be mistaken for the sound being heard.
    const lang = selected?.lang ?? st.audioLang ?? null;
    const label = selected?.label?.trim() ||
      (lang && lang !== 'und' ? languageLabel(lang) : 'Audio');
    const compact = lang && lang !== 'und' ? lang.slice(0, 2).toUpperCase() : label.slice(0, 3).toUpperCase();
    this.audioQuickBtn.dataset.langKnown = String(Boolean(lang && lang !== 'und'));
    this.audioCurrentLabel.textContent = label;
    this.audioCurrentLabel.dataset.compact = compact;
    this.audioQuickBtn.setAttribute('aria-label', lang && lang !== 'und'
      ? `Audio: ${label}. Open audio selector`
      : 'Open audio selector');
    this.audioQuickBtn.title = lang && lang !== 'und' ? `Audio: ${label}` : 'Open audio selector';
    this.syncAudioStartPicker();
  }

  /** Show the startup language row once playback has begun and alternatives exist. */
  private syncAudioStartPicker(): void {
    const tracks = this.player.getAudioTracks();
    if (tracks.length < 2 || !this.player.getState().fullscreen) {
      this.hideAudioStartPicker(false);
      return;
    }
    if (
      this.audioStartPickerDismissed ||
      !this.hasStartedPlayback ||
      this.player.video.paused ||
      this.player.video.ended ||
      this.player.shell.dataset.unavailable === 'true'
    ) return;

    const wasVisible = this.audioStartPicker.dataset.visible === 'true';
    this.audioStartPicker.dataset.visible = 'true';
    this.audioStartPicker.setAttribute('aria-hidden', 'false');
    if (!wasVisible) this.scheduleAudioStartPickerAutoHide();
    this.renderAudioStartPicker();
  }

  private scheduleAudioStartPickerAutoHide(delayMs = AUDIO_START_PICKER_AUTO_HIDE_MS): void {
    clearTimeout(this.audioStartPickerTimer);
    this.audioStartPickerTimer = window.setTimeout(() => {
      this.audioStartPickerTimer = 0;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && this.audioStartPicker.contains(focused)) focused.blur();
      this.hideAudioStartPicker(true);
    }, delayMs);
  }

  private hideAudioStartPicker(dismiss: boolean): void {
    clearTimeout(this.audioStartPickerTimer);
    this.audioStartPickerTimer = 0;
    if (dismiss) this.audioStartPickerDismissed = true;
    this.audioStartPicker.dataset.visible = 'false';
    this.audioStartPicker.setAttribute('aria-hidden', 'true');
  }

  private renderAudioStartPicker(): void {
    const tracks = this.player.getAudioTracks();
    const state = this.player.getState();
    const focusedId = this.audioStartPickerList.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.audioTrackId ?? ''
      : '';
    const selectedTrack = tracks.find((track) => state.audioId && track.id === state.audioId)
      ?? tracks.find((track) => state.audioLang && track.lang === state.audioLang);

    this.audioStartPickerList.replaceChildren();
    for (const track of tracks) {
      const label = track.label?.trim() || (track.lang && track.lang !== 'und' ? languageLabel(track.lang) : 'Audio');
      const selected = track.id === selectedTrack?.id;
      const requested = !selected && sameAudioLanguage(track.lang, state.preferredAudioLang);
      const option = el('button', 'elf-audio-start-option') as HTMLButtonElement;
      option.type = 'button';
      option.dataset.audioTrackId = track.id;
      option.dataset.selected = String(selected);
      option.dataset.requested = String(requested);
      option.setAttribute('aria-pressed', String(selected));
      option.setAttribute('aria-label', selected
        ? `${label}, selected`
        : requested
          ? `${label}, requested but not confirmed as active`
          : `Select ${label} audio`);
      option.title = label;
      option.textContent = label;
      option.onclick = () => {
        option.blur();
        this.scheduleAudioStartPickerAutoHide(AUDIO_START_PICKER_AFTER_SELECTION_MS);
        void this.player.setAudio(track.id);
      };
      this.audioStartPickerList.appendChild(option);
    }
    if (focusedId) {
      const focused = Array.from(this.audioStartPickerList.querySelectorAll<HTMLButtonElement>('.elf-audio-start-option'))
        .find((option) => option.dataset.audioTrackId === focusedId);
      focused?.focus({ preventScroll: true });
    }
  }

  private syncSubtitleQuickLabel(): void {
    const st = this.player.getState();
    const tracks = this.player.getSubtitleTracks();
    const enabled = st.subtitlesOn && Boolean(st.subtitleId || st.subtitleLang);
    const selected = enabled
      ? tracks.find((t) => (st.subtitleId ? t.id === st.subtitleId : t.lang === st.subtitleLang))
      : undefined;
    const lang = selected?.lang ?? (enabled ? st.subtitleLang : null);
    const label = !enabled
      ? 'Off'
      : selected?.label?.trim() || (lang && lang !== 'und' ? languageLabel(lang) : 'Unknown');
    const compact = !enabled
      ? 'Off'
      : lang && lang !== 'und' ? lang.slice(0, 2).toUpperCase() : label.slice(0, 3).toUpperCase();
    this.subtitleQuickBtn.dataset.langKnown = String(Boolean(lang && lang !== 'und'));
    this.subtitleCurrentLabel.textContent = label;
    this.subtitleCurrentLabel.dataset.compact = compact;
    this.subtitleQuickBtn.setAttribute('aria-label', `Subtitles: ${label}. Open subtitle selector`);
    this.subtitleQuickBtn.title = `Subtitles: ${label}`;
  }

  /* ------------------------------------------------------------------ */
    /* Capability Sync & Branded Source Toggle                             */
  /* ------------------------------------------------------------------ */

  private syncCapabilities(): void {
    const st = this.player.getState();

    this.pipBtn.hidden = !st.canPip;
    this.fsBtn.hidden = !st.canFullscreen;
    this.qualityTopBtn.hidden = false;
    this.audioQuickBtn.hidden = false;
    this.subtitleQuickBtn.hidden = false;
    this.syncAudioQuickLabel();
    this.syncSubtitleQuickLabel();

    const d = st.duration;
    this.endsAtBtn.hidden = !(Number.isFinite(d) && d > 0);
    const step = Number(this.player.config.skipStep ?? 10);
    const hideSkip = Number.isFinite(d) && d > 0 && d <= step * 2;
    this.back10.hidden = hideSkip;
    this.fwd10.hidden = hideSkip;

    this.syncQualityBadge();
    this.syncSourceToggle();
    this.syncVolume({ volume: st.volume, muted: st.muted });
  }

  private syncQualityBadge(d?: { mode?: string; height?: number }): void {
    const st = this.player.getState();
    const mode = d?.mode ?? st.qualityMode ?? 'auto';
    const eventHeight = Number(d?.height);
    const effectiveHeight = Number.isFinite(eventHeight) && eventHeight > 0
      ? eventHeight
      : st.effectiveHeight;
    const requestedHeight = Number.parseInt(mode, 10);
    const requested = mode === 'auto' ? 'Auto' : `${mode.replace(/p$/i, '')}p`;
    const summary = mode === 'auto'
      ? effectiveHeight > 0 ? `Auto · ${effectiveHeight}p` : 'Auto'
      : effectiveHeight > 0
        ? `${effectiveHeight}p${requestedHeight > 0 && requestedHeight !== effectiveHeight ? ` · target ${requested}` : ''}`
        : requested;
    const compact = effectiveHeight > 0 ? `${effectiveHeight}p` : requested;
    if (summary !== this.lastQualitySummary) {
      this.qualitySubText.textContent = summary;
      this.lastQualitySummary = summary;
    }
    this.qualitySubText.dataset.compact = compact;
    this.qualityTopBtn.setAttribute('aria-label', `Quality & Server: ${summary}. Open quality settings`);
    this.qualityTopBtn.title = `Current quality: ${summary}`;
  }

  private syncSourceToggle(): void {
    const sources = this.player.getSources();
    if (sources.length < 2) {
      this.sourceSwitchWrap.hidden = true;
      this.lastSourceSig = '';
      return;
    }

    const groups: { sourceId: string; shortLabel: string; firstOptionId: string }[] = [];
    for (const s of sources) {
      if (!groups.some((g) => g.sourceId === s.sourceId)) {
        const cleanBrand = s.label.split('·')[0].trim() || s.sourceId;
        groups.push({
          sourceId: s.sourceId,
          shortLabel: cleanBrand,
          firstOptionId: s.id,
        });
      }
    }

    const st = this.player.getState();
    const activeOpt = sources.find((s) => s.id === st.source) ?? sources[0];
    const activeGroup = activeOpt?.sourceId ?? '';
    const sig = `${groups.map((g) => g.sourceId).join('|')}::${activeGroup}::${sources.length}`;
    if (sig === this.lastSourceSig) return;
    this.lastSourceSig = sig;

    this.sourceSwitchWrap.replaceChildren();
    const pillWrap = el('div', 'elf-source-pill');

    if (groups.length >= 2) {
      for (const g of groups) {
        const b = el('button', 'elf-source-seg', esc(g.shortLabel)) as HTMLButtonElement;
        b.dataset.on = String(g.sourceId === activeGroup);
        b.onclick = () => {
          if (g.sourceId === activeGroup) {
            this.togglePanel('quality', 'sources');
          } else {
            void this.player.setSource(g.firstOptionId);
          }
        };
        pillWrap.appendChild(b);
      }
    } else {
      const b = el('button', 'elf-source-seg', 'Servers') as HTMLButtonElement;
      b.dataset.on = 'true';
      b.onclick = () => this.togglePanel('quality', 'sources');
      pillWrap.appendChild(b);
    }

    this.sourceSwitchWrap.appendChild(pillWrap);
    this.sourceSwitchWrap.hidden = false;
  }

  private syncVolume(d: { volume: number; muted: boolean }): void {
    this.volSlider.value = String(d.volume);
    const isMuted = d.muted || d.volume === 0;
    this.volBtn.innerHTML = isMuted ? I.volMute : I.volHigh;
    this.volBtn.dataset.muted = String(isMuted);
  }

  private triggerBtnPop(btn: HTMLElement): void {
    btn.dataset.pop = 'false';
    void btn.offsetWidth;
    btn.dataset.pop = 'true';
  }

  private skipAndTwist(direction: 'back' | 'fwd', delta: number): void {
    const button = direction === 'back' ? this.back10 : this.fwd10;
    const previousTimer = this.skipTwistTimers.get(button);
    if (previousTimer !== undefined) clearTimeout(previousTimer);
    delete button.dataset.twist;
    void button.offsetWidth;
    button.dataset.twist = direction;
    const timer = window.setTimeout(() => {
      if (button.dataset.twist === direction) delete button.dataset.twist;
      this.skipTwistTimers.delete(button);
    }, 460);
    this.skipTwistTimers.set(button, timer);
    this.player.skipBy(delta);
  }

  private clearSegmentObservers(): void {
    for (const observer of this.segmentObservers) observer.disconnect();
    this.segmentObservers = [];
  }

  /* ------------------------------------------------------------------ */
  /* Event-driven playback UI updates                                   */
  /* ------------------------------------------------------------------ */

  private formatClientFinishTime(remainingSec: number): string {
    const endDate = new Date(Date.now() + Math.max(0, remainingSec) * 1000);
    const mm = String(endDate.getMinutes()).padStart(2, '0');
    if (this.endsAt12h) {
      const rawH = endDate.getHours();
      const ampm = rawH >= 12 ? 'PM' : 'AM';
      const h12 = rawH % 12 || 12;
      return `Will End at ${h12}:${mm} ${ampm}`;
    }
    const hh = String(endDate.getHours()).padStart(2, '0');
    return `Will End at ${hh}:${mm}`;
  }

  private refreshTimeReadouts(): void {
    const v = this.player.video;
    const d = Number.isFinite(v.duration) ? v.duration : 0;
    const cur = Number.isFinite(v.currentTime) ? v.currentTime : 0;

    const curStr = fmtTime(cur);
    if (curStr !== this.lastCurStr) {
      this.lastCurStr = curStr;
      this.curTimeEl.textContent = curStr;
      this.scrub.setAttribute('aria-valuenow', String(Math.round(cur)));
    }

    const durStr =
      this.showRemainingTime && d > 0 ? `-${fmtTime(Math.max(0, d - cur))}` : fmtTime(d);
    if (durStr !== this.lastDurStr) {
      this.lastDurStr = durStr;
      this.durTimeEl.textContent = durStr;
    }

    if (d > 0) {
      if (this.endsAtBtn.hidden) this.endsAtBtn.hidden = false;
      const rate = Math.max(0.25, v.playbackRate || 1);
      const wallRemSec = Math.max(0, d - cur) / rate;
      const endsStr = this.formatClientFinishTime(wallRemSec);
      if (endsStr !== this.lastEndsAtStr) {
        this.lastEndsAtStr = endsStr;
        this.endsAtBtn.textContent = endsStr;
      }
    } else if (!this.endsAtBtn.hidden) {
      this.endsAtBtn.hidden = true;
    }
  }

  private startLoop(): void {
    const v = this.player.video;
    // Second-resolution readouts need no frame loop; 4 Hz keeps seek/buffer UI responsive.
    const refreshMs = 250;
    const update = () => {
      const d = Number.isFinite(v.duration) ? v.duration : 0;
      const pct = d ? (v.currentTime / d) * 100 : 0;
      if (Math.abs(pct - this.lastPct) > 0.04) {
        this.lastPct = pct;
        if (!this.dragging) {
          this.fill.style.width = `${pct}%`;
          this.knob.style.left = `${pct}%`;
        }
      }

      if (d && v.buffered.length) {
        const bp = (v.buffered.end(v.buffered.length - 1) / d) * 100;
        if (Math.abs(bp - this.lastBufPct) > 0.25) {
          this.lastBufPct = bp;
          this.buffered.style.width = `${bp}%`;
        }
      }

      this.refreshTimeReadouts();
      this.updateSkip();
    };

    const playbackUiCanTick = () =>
      !v.paused && !document.hidden && this.player.shell.dataset.buffering !== 'true';

    const tick = () => {
      this.playbackUiTimer = 0;
      if (!playbackUiCanTick()) {
        update();
        return;
      }
      update();
      this.playbackUiTimer = window.setTimeout(tick, refreshMs);
    };

    const refresh = () => {
      if (!playbackUiCanTick()) {
        clearTimeout(this.playbackUiTimer);
        this.playbackUiTimer = 0;
        update();
        return;
      }
      if (!this.playbackUiTimer) {
        update();
        this.playbackUiTimer = window.setTimeout(tick, refreshMs);
      }
    };

    for (const event of [
      'play', 'playing', 'pause', 'ended', 'timeupdate', 'progress',
      'durationchange', 'loadedmetadata', 'emptied', 'seeking', 'seeked', 'ratechange',
    ]) {
      v.addEventListener(event, refresh);
      this.playbackUiListeners.push({ event, listener: refresh });
    }
    this.playbackUiVisibilityListener = refresh;
    document.addEventListener('visibilitychange', refresh);
    refresh();
  }

  /* ------------------------------------------------------------------ */
  /* Scrubber & Intro/Outro Segments                                     */
  /* ------------------------------------------------------------------ */

  private wireScrub(): void {
    const v = this.player.video;
    const ratio = (x: number) => {
      const r = this.scrub.getBoundingClientRect();
      return Math.max(0, Math.min(1, (x - r.left) / (r.width || 1)));
    };
    const preview = (x: number) => {
      const rVal = ratio(x);
      const p = rVal * 100;
      const d = Number.isFinite(v.duration) ? v.duration : 0;
      if (this.dragging) {
        this.fill.style.width = `${p}%`;
        this.knob.style.left = `${p}%`;
      }
      const clampedTipPct = Math.max(3.5, Math.min(96.5, p));
      this.tip.style.left = `${clampedTipPct}%`;
      this.tip.textContent = fmtTime(rVal * d);
    };

    this.scrub.addEventListener('pointerdown', (e) => {
      if (this.locked) return;
      this.dragging = true;
      this.scrub.dataset.dragging = 'true';
      this.scrub.setPointerCapture(e.pointerId);
      preview(e.clientX);
      e.preventDefault();
    });
    this.scrub.addEventListener('pointermove', (e) => {
      if (this.locked) return;
      // Keep dragging as a visual preview. Rewriting currentTime for every
      // pointer event makes HLS engines repeatedly abort and restart fragment
      // loads; commit one seek when the pointer is released instead.
      preview(e.clientX);
    });
    const end = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      delete this.scrub.dataset.dragging;
      this.player.seek(ratio(e.clientX) * (Number.isFinite(v.duration) ? v.duration : 0));
    };
    this.scrub.addEventListener('pointerup', end);
    this.scrub.addEventListener('pointercancel', end);
    this.scrub.addEventListener('keydown', (e) => {
      if (this.locked) return;
      const d = Number.isFinite(v.duration) ? v.duration : 0;
      const step = Number(this.player.config.skipStep ?? 10);
      if (e.key === 'ArrowRight') this.skipAndTwist('fwd', step);
      else if (e.key === 'ArrowLeft') this.skipAndTwist('back', -step);
      else if (e.key === 'Home') this.player.seek(0);
      else if (e.key === 'End') this.player.seek(d);
      else return;
      e.preventDefault();
    });
  }

  private renderSegments(): void {
    const cfg = this.player.config;
    const d = Number.isFinite(this.player.video.duration) ? this.player.video.duration : 0;
    const ranges: { kind: string; start: number; end: number; label: string }[] = [];
    const read = (list?: { lang: string; url: string }[]) => {
      const first = list?.[0];
      if (!first) return null;
      const s = Number(first.lang);
      const e = Number(first.url);
      return Number.isFinite(s) && Number.isFinite(e) && e > s ? { start: s, end: e } : null;
    };
    const intro = read(cfg.intro as never);
    if (intro && d) ranges.push({ kind: 'intro', ...intro, label: 'Skip Intro' });
    const outro = read(cfg.outro as never);
    if (outro && d) ranges.push({ kind: 'outro', ...outro, label: 'Skip Outro' });

    this.segLayer.replaceChildren(
      ...ranges.map((r) => {
        const n = el('div', 'elf-segment');
        n.dataset.kind = r.kind;
        n.style.left = `${(r.start / d) * 100}%`;
        n.style.width = `${((r.end - r.start) / d) * 100}%`;
        n.title = r.label;
        return n;
      }),
    );
    this.skipBtn.dataset.range = ranges.length ? '1' : '';
    this.skipRanges = ranges;
  }

  private updateSkip(): void {
    if (this.locked || this.epWheelOpen) {
      if (this.skipBtn.dataset.visible !== 'false') this.skipBtn.dataset.visible = 'false';
      if (this.nextEpWrap.dataset.visible !== 'false') this.nextEpWrap.dataset.visible = 'false';
      this.activeSkipRange = null;
      return;
    }
    const v = this.player.video;
    const t = v.currentTime;
    const d = Number.isFinite(v.duration) ? v.duration : 0;
    const hit = this.skipRanges.find((r) => t >= r.start && t < r.end);
    const visible = !!hit;
    const wasVisible = this.skipBtn.dataset.visible === 'true';
    if (!visible && wasVisible && this.activeSkipRange && t >= this.activeSkipRange.end) {
      this.lastSkipPct = '100.0';
      this.skipBtn.style.setProperty('--elf-skip-pct', '100%');
    } else if (!visible && !wasVisible && this.lastSkipPct !== '0.0') {
      this.lastSkipPct = '0.0';
      this.skipBtn.style.setProperty('--elf-skip-pct', '0%');
    }
    this.activeSkipRange = hit ?? null;
    if (this.skipBtn.dataset.visible !== String(visible)) {
      this.skipBtn.dataset.visible = String(visible);
    }

    const dm = this.resolveDisplayMedia();
    const nextTarget = dm.mediaType === 'tv' ? this.player.getNextEpisodeTarget() : null;
    if (nextTarget && nextTarget.season !== Number(dm.season ?? 1) && !this.player.getSeasonCatalog(nextTarget.season) && this.nextSeasonRequested !== nextTarget.season) {
      this.nextSeasonRequested = nextTarget.season;
      void this.player.fetchSeasonEpisodes(nextTarget.season);
    }

    if (hit) {
      const span = Math.max(0.1, hit.end - hit.start);
      const pct = Math.max(0, Math.min(100, ((t - hit.start) / span) * 100)).toFixed(1);
      if (pct !== this.lastSkipPct) {
        this.lastSkipPct = pct;
        this.skipBtn.style.setProperty('--elf-skip-pct', `${pct}%`);
      }

      if (hit.kind === 'outro' && nextTarget) {
        const nextTxt = `Next Episode · E${nextTarget.episode}`;
        if (this.skipLabelEl.textContent !== nextTxt) this.skipLabelEl.textContent = nextTxt;
        this.skipBtn.onclick = () => void this.player.nextEpisode();
      } else {
        const skipTxt = hit.label;
        if (this.skipLabelEl.textContent !== skipTxt) this.skipLabelEl.textContent = skipTxt;
        this.skipBtn.onclick = () => this.player.seek(hit.end);
      }
      if (hit.kind !== 'outro' || !nextTarget) {
        if (this.nextEpWrap.dataset.visible !== 'false') this.nextEpWrap.dataset.visible = 'false';
        return;
      }
    }

    // End-of-episode pre-warmed Next Episode prompt during final 15s (TV only)
    const epKey = `${dm.season ?? 1}:${dm.episode ?? 1}`;
    const rem = d - t;
    if (
      nextTarget &&
      d > 45 &&
      rem > 0 &&
      (rem <= 15 || hit?.kind === 'outro') &&
      this.nextEpDismissedKey !== epKey
    ) {
      this.nextEpWrap.dataset.outro = String(hit?.kind === 'outro');
      const countdown = Math.max(1, Math.ceil(rem));
      const nextPct = Math.max(0, Math.min(100, ((15 - rem) / 15) * 100)).toFixed(1);
      this.nextEpBtn.style.setProperty('--elf-next-pct', `${nextPct}%`);
      const lbl = `Next Episode · E${nextTarget.episode} (${countdown}s)`;
      if (this.nextEpLabelEl.textContent !== lbl) this.nextEpLabelEl.textContent = lbl;
      const catalog = this.player.getSeasonCatalog(nextTarget.season);
      const ep = catalog?.episodes.find(item => item.episodeNumber === nextTarget.episode);
      const title = ep?.name || nextTarget.name || `Episode ${nextTarget.episode}`;
      if (this.nextEpTitleEl.textContent !== title) this.nextEpTitleEl.textContent = title;
      const details = `S${nextTarget.season} · E${nextTarget.episode}` + (ep?.runtime && ep.runtime > 0 ? ` · ${ep.runtime} min` : '');
      if (this.nextEpDetailsEl.textContent !== details) this.nextEpDetailsEl.textContent = details;
      const still = ep?.still || '';
      if (this.nextEpThumb.dataset.src !== still) {
        this.nextEpThumb.dataset.src = still;
        this.nextEpThumb.hidden = !still;
        if (still) this.nextEpThumb.src = still; else this.nextEpThumb.removeAttribute('src');
      }
      if (this.nextEpWrap.dataset.visible !== 'true') this.nextEpWrap.dataset.visible = 'true';
    } else if (this.nextEpWrap.dataset.visible !== 'false') {
      this.nextEpWrap.dataset.visible = 'false';
    }
  }

  /* ------------------------------------------------------------------ */
  /* Keyboard Shortcuts                                                  */
  /* ------------------------------------------------------------------ */

  private wireKeyboard(): void {
    const shell = this.player.shell;
    shell.tabIndex = 0;
    const step = Number(this.player.config.skipStep ?? 10);
    document.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement;
      const rangeControl = t instanceof HTMLInputElement && t.type === 'range' && shell.contains(t);
      if ((t.tagName === 'INPUT' && !rangeControl) || t.tagName === 'SELECT' || t.isContentEditable) return;
      if (this.locked) {
        if (e.key === 'Escape') {
          this.setLocked(false);
          e.preventDefault();
        } else {
          this.peekUnlockPill();
        }
        return;
      }
      const key = e.key.toLowerCase();
      if (
        ['arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'enter', 'select', 'tab', ' ', 'mediaplaypause'].includes(key)
      ) {
        this.showUI();
      }
      if (key === 'mediaplaypause') {
        e.preventDefault();
        this.player.toggle();
        return;
      }
      if (rangeControl && key.startsWith('arrow')) return;
      if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key)) {
        const controls = Array.from(
          shell.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [role="button"], [role="slider"], input[type="range"]',
          ),
        ).filter((control) => !control.hidden && !control.closest('[hidden]'));
        if (controls.length) {
          const current = controls.indexOf(document.activeElement as HTMLElement);
          const forward = key === 'arrowright' || key === 'arrowdown';
          const next = current < 0
            ? (forward ? 0 : controls.length - 1)
            : (current + (forward ? 1 : -1) + controls.length) % controls.length;
          controls[next].focus();
          e.preventDefault();
          return;
        }
      }
      const v = this.player.video;
      const d = Number.isFinite(v.duration) ? v.duration : 0;
      switch (e.key.toLowerCase()) {
        case ' ':
        case 'k':
          e.preventDefault();
          this.player.toggle();
          return;
        case 'arrowright':
        case 'l':
          this.triggerDoubleTapSkip('right', step);
          break;
        case 'arrowleft':
        case 'j':
          this.triggerDoubleTapSkip('left', step);
          break;
        case 'arrowup':
          this.player.setVolume(v.volume + 0.05);
          break;
        case 'arrowdown':
          this.player.setVolume(v.volume - 0.05);
          break;
        case 'm':
          this.player.setMuted(!this.player.getState().muted);
          break;
        case 'f':
          void this.player.fullscreen(!this.player.getState().fullscreen);
          break;
        case 'c':
          void this.player.setSubtitle(
            this.player.getState().subtitleLang ? null : (this.player.getSubtitleTracks()[0]?.id ?? null),
          );
          break;
        case 'a':
        case 's':
          this.togglePanel('tracks', 'audio');
          break;
        case 'escape':
          if (this.epWheelOpen) {
            this.closeEpisodeWheel();
            e.preventDefault();
            return;
          }
          if (this.panel.dataset.open === 'true') {
            this.closePanel();
            e.preventDefault();
          }
          return;
        default:
          if (/^[0-9]$/.test(e.key) && d) this.player.seek((Number(e.key) / 10) * d);
          else return;
      }
      e.preventDefault();
      this.showUI();
    });
  }

  /* ------------------------------------------------------------------ */
  /* Center State Burst                                                  */
  /* ------------------------------------------------------------------ */

  private flashIcon(icon: string): void {
    this.flash.innerHTML = icon;
    this.flash.dataset.show = 'false';
    void this.flash.offsetWidth;
    this.flash.dataset.show = 'true';
    clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => (this.flash.dataset.show = 'false'), 480);
  }

  /* ------------------------------------------------------------------ */
  /* Unified OTT Overlay Panel (Audio & Subtitles, Quality, Sources...)  */
  /* ------------------------------------------------------------------ */

  private togglePanel(mode: PanelMode, focusSection?: string): void {
    if (this.locked) return;
    if (this.epWheelOpen) this.closeEpisodeWheel();
    const isOpen = this.panel.dataset.open === 'true';
    const sameMode = this.panelMode === mode;
    const sameQuickAction = (mode === 'quality' && focusSection === 'quality' && this.qualityTopBtn.dataset.active === 'true')
      || (mode === 'tracks' && focusSection === 'audio' && this.audioQuickBtn.dataset.active === 'true')
      || (mode === 'tracks' && focusSection === 'subtitle-tracks' && this.subtitleQuickBtn.dataset.active === 'true');
    if (isOpen && sameMode && (!focusSection || sameQuickAction)) {
      this.closePanel();
    } else {
      this.openPanel(mode, focusSection);
    }
  }

  private syncPanelTriggerStates(mode: PanelMode, focusSection?: string): void {
    const settingsOpen = mode === 'playback' || mode === 'subtitles' || mode === 'style';
    const qualityOpen = mode === 'quality';
    const audioOpen = mode === 'tracks' && focusSection === 'audio';
    const subtitlesOpen = mode === 'tracks' && focusSection === 'subtitle-tracks';
    this.settingsBtn.dataset.active = String(settingsOpen);
    this.settingsBtn.setAttribute('aria-expanded', String(settingsOpen));
    this.qualityTopBtn.dataset.active = String(qualityOpen);
    this.qualityTopBtn.setAttribute('aria-expanded', String(qualityOpen));
    this.audioQuickBtn.dataset.active = String(audioOpen);
    this.audioQuickBtn.setAttribute('aria-expanded', String(audioOpen));
    this.subtitleQuickBtn.dataset.active = String(subtitlesOpen);
    this.subtitleQuickBtn.setAttribute('aria-expanded', String(subtitlesOpen));
  }

  private openPanel(mode: PanelMode, focusSection?: string): void {
    this.panelMode = mode;
    clearTimeout(this.pauseIdleTimer);
    this.player.shell.dataset.pauseScreen = 'false';
    this.panel.dataset.open = 'true';
    this.panel.dataset.wide = 'true';
    this.panel.setAttribute('aria-hidden', 'false');
    this.panelBackdrop.dataset.open = 'true';
    this.syncPanelTriggerStates(mode, focusSection);
    this.buildPanelHeader();
    this.renderPanelBody();
    this.showUI();
    if (focusSection) this.focusPanelSection(focusSection);
  }

  private closePanel(): void {
    this.panel.dataset.open = 'false';
    this.panel.setAttribute('aria-hidden', 'true');
    this.panelBackdrop.dataset.open = 'false';
    this.settingsBtn.dataset.active = 'false';
    this.settingsBtn.setAttribute('aria-expanded', 'false');
    this.qualityTopBtn.dataset.active = 'false';
    this.qualityTopBtn.setAttribute('aria-expanded', 'false');
    this.audioQuickBtn.dataset.active = 'false';
    this.audioQuickBtn.setAttribute('aria-expanded', 'false');
    this.subtitleQuickBtn.dataset.active = 'false';
    this.subtitleQuickBtn.setAttribute('aria-expanded', 'false');
    this.previewRenderer?.destroy();
    this.previewRenderer = null;
    if (this.player.video.paused && this.hasStartedPlayback) {
      this.schedulePauseScreen(2600);
    } else {
      this.scheduleHide();
    }
  }

  private rebuildPanelIfOpen(): void {
    if (this.panel.dataset.open !== 'true') return;
    this.buildPanelHeader();
    this.renderPanelBody(true);
  }

  private buildPanelHeader(): void {
    const inSubtitles = this.panelMode === 'subtitles' || this.panelMode === 'style';
    const quickPanel = this.panelMode === 'tracks' || this.panelMode === 'quality';
    this.panel.dataset.mode = this.panelMode;
    this.panel.setAttribute(
      'aria-label',
      this.panelMode === 'tracks' ? 'Audio and subtitles' : this.panelMode === 'quality' ? 'Quality and server' : 'Player settings',
    );
    this.panelHeaderTitle.textContent = this.panelMode === 'tracks'
      ? 'Audio & Subtitles'
      : this.panelMode === 'quality' ? 'Quality & Server'
        : inSubtitles ? 'Subtitles' : 'Playback';
    this.panelNavEl.hidden = quickPanel;
    this.panelNavEl.replaceChildren();

    const sections: { id: PanelMode; label: string; detail: string; icon: string }[] = [
      { id: 'playback', label: 'Playback', detail: 'Speed, picture, sound', icon: I.gauge },
      { id: 'subtitles', label: 'Subtitles', detail: 'Style & sync', icon: I.subtitlesDuotone },
    ];
    for (const section of sections) {
      const selected = section.id === (inSubtitles ? 'subtitles' : 'playback');
      const button = el('button', 'elf-panel-nav-item') as HTMLButtonElement;
      button.type = 'button';
      button.dataset.on = String(selected);
      button.setAttribute('aria-label', section.label);
      button.setAttribute('aria-current', selected ? 'page' : 'false');
      const icon = el('span', 'elf-panel-nav-icon', section.icon);
      const copy = el('span', 'elf-panel-nav-copy');
      copy.append(el('span', 'elf-panel-nav-label', section.label));
      copy.append(el('span', 'elf-panel-nav-detail', section.detail));
      button.append(icon, copy);
      button.onclick = () => {
        const nextMode: PanelMode = section.id;
        if (this.panelMode === nextMode) return;
        this.panelMode = nextMode;
        this.syncPanelTriggerStates(nextMode);
        this.buildPanelHeader();
        this.renderPanelBody();
      };
      this.panelNavEl.appendChild(button);
    }
  }

  private focusPanelSection(name: string): void {
    window.requestAnimationFrame(() => {
      const section = this.panelBody.querySelector<HTMLElement>(`[data-settings-section="${name}"]`);
      if (!section) return;
      const bodyRect = this.panelBody.getBoundingClientRect();
      const sectionRect = section.getBoundingClientRect();
      const top = this.panelBody.scrollTop + sectionRect.top - bodyRect.top - 8;
      this.panelBody.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    });
  }

  private renderPanelBody(preserveScrollTop = false): void {
    const scrollTop = preserveScrollTop ? this.panelBody.scrollTop : 0;
    this.previewRenderer?.destroy();
    this.previewRenderer = null;
    this.clearSegmentObservers();
    this.panelBody.replaceChildren();

    switch (this.panelMode) {
      case 'playback':
        this.renderPlayback();
        break;
      case 'subtitles':
        this.renderSubtitles();
        break;
      case 'tracks':
        this.renderTracks();
        break;
      case 'quality':
        this.renderQualityPanel();
        break;
      case 'style':
        this.renderStyle();
        break;
    }
    this.panelBody.scrollTop = scrollTop;
  }

  private renderPlayback(): void {
    this.renderSpeed();
    this.renderPicture();
    this.renderSound();
  }

  private renderQualityPanel(): void {
    this.player.discoverSourceMetadata();
    this.renderQuality();
    this.renderSources();
  }

  private renderSpeed(): void {
    const current = this.player.getState().speed;
    const presets = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
    const hasCurrentPreset = presets.some((speed) => Math.abs(speed - current) < 0.005);
    const speeds = hasCurrentPreset ? presets : [...presets, current].sort((a, b) => a - b);

    const section = el('section', 'elf-settings-section elf-speed-settings');
    section.dataset.settingsSection = 'speed';
    section.appendChild(this.drawerHeading('Playback speed', I.gauge));

    const segmented = el('div', 'elf-speed-segments');
    segmented.setAttribute('role', 'group');
    segmented.setAttribute('aria-label', 'Playback speed');
    for (const speed of speeds) {
      const selected = Math.abs(speed - current) < 0.005;
      const option = el('button', 'elf-speed-option', `${trim(speed)}×`) as HTMLButtonElement;
      option.type = 'button';
      option.dataset.selected = String(selected);
      option.setAttribute('aria-pressed', String(selected));
      option.setAttribute('aria-label', speed === 1 ? 'Normal speed' : `${trim(speed)} times speed`);
      option.onclick = () => {
        this.player.setSpeed(speed);
        this.renderPanelBody(true);
      };
      segmented.appendChild(option);
    }

    section.appendChild(segmented);
    this.panelBody.appendChild(section);
  }

  private renderPicture(): void {
    const section = el('section', 'elf-settings-section elf-picture-settings');
    section.dataset.settingsSection = 'picture';
    section.appendChild(this.drawerHeading('Picture', I.picture));
    section.appendChild(this.segmented(
      'Screen fit',
      [
        { value: 'fit', label: 'Fit' },
        { value: 'cover', label: 'Fill' },
        { value: 'stretch', label: 'Stretch' },
      ],
      this.player.getZoomMode(),
      (mode) => this.player.setZoomMode(mode),
    ));
    section.appendChild(this.slider(
      'Brightness',
      this.pictureBrightnessPct,
      50,
      150,
      1,
      '%',
      (value) => {
        this.pictureBrightnessPct = value;
        this.player.shell.style.setProperty('--elf-picture-brightness', String(value / 100));
      },
    ));
    this.panelBody.appendChild(section);
  }

  private renderSound(): void {
    const section = el('section', 'elf-settings-section elf-sound-settings');
    section.dataset.settingsSection = 'sound';
    section.appendChild(this.drawerHeading('Sound', I.headphonesDuotone));

    const boostPct = this.player.getAudioBoost();
    const boostCard = el('div', 'elf-qol-card');
    const boostHead = el('div', 'elf-qol-head');
    boostHead.appendChild(el('span', 'elf-qol-title', 'Speaker Boost'));
    const boostVal = el('span', 'elf-qol-badge', `${boostPct}%`);
    boostVal.dataset.active = String(boostPct > 100);
    boostHead.appendChild(boostVal);

    const boostSlider = el('input', 'elf-boost-range') as HTMLInputElement;
    boostSlider.type = 'range';
    boostSlider.min = '100';
    boostSlider.max = '200';
    boostSlider.step = '5';
    boostSlider.value = String(boostPct);
    boostSlider.setAttribute('aria-label', 'Speaker Boost');

    const boostChips = el('div', 'elf-qol-chips');
    const syncBoostUI = (nextPct: number) => {
      this.player.setAudioBoost(nextPct);
      const actual = this.player.getAudioBoost();
      boostSlider.value = String(actual);
      boostVal.textContent = `${actual}%`;
      boostVal.dataset.active = String(actual > 100);
      boostChips.querySelectorAll('button').forEach((button) => {
        button.dataset.on = String(Number((button as HTMLButtonElement).dataset.pct) === actual);
      });
    };

    boostSlider.oninput = () => syncBoostUI(Number(boostSlider.value));
    for (const preset of [100, 150, 200]) {
      const chip = el('button', 'elf-qol-chip', `${preset}%`) as HTMLButtonElement;
      chip.dataset.pct = String(preset);
      chip.dataset.on = String(boostPct === preset);
      chip.onclick = () => {
        syncBoostUI(preset);
        this.showToast(preset > 100 ? `Speaker Boost · ${preset}%` : 'Speaker Boost · Normal');
      };
      boostChips.appendChild(chip);
    }

    boostCard.append(boostHead, boostSlider, boostChips);
    section.appendChild(boostCard);
    this.panelBody.appendChild(section);
  }

  /**
   * Quick sync controls pinned to the top of the subtitles sources list so
   * viewers can nudge timing while watching the actual video — the settings
   * drawer syncs against a static preview, which is exactly the complaint.
   */
  private subtitleSyncBar(offsetSec: number): HTMLElement {
    const bar = el('div', 'elf-sub-sync-bar');
    bar.dataset.subSyncBar = '';
    bar.appendChild(el('span', 'elf-sub-sync-title', 'Sync subtitles'));
    const value = el('span', 'elf-sub-sync-value', fmtSubtitleOffset(offsetSec));
    value.dataset.subSyncValue = '';
    value.setAttribute('aria-live', 'polite');
    bar.appendChild(value);
    const buttons = el('div', 'elf-sub-sync-buttons');
    const steps: Array<[number, string]> = [
      [-0.5, '\u22120.5'], [-0.1, '\u22120.1'], [0.1, '+0.1'], [0.5, '+0.5'],
    ];
    for (const [delta, label] of steps) {
      const chip = el('button', 'elf-qol-chip elf-sub-sync-step', label) as HTMLButtonElement;
      chip.type = 'button';
      chip.dataset.step = String(delta);
      chip.setAttribute(
        'aria-label',
        `Shift subtitles ${delta > 0 ? 'later' : 'earlier'} by ${Math.abs(delta)} seconds`,
      );
      chip.onclick = () => this.player.nudgeSubtitleOffset(delta);
      buttons.appendChild(chip);
    }
    const reset = el('button', 'elf-qol-chip elf-sub-sync-reset', 'Reset') as HTMLButtonElement;
    reset.type = 'button';
    reset.dataset.subSyncReset = '';
    reset.disabled = offsetSec === 0;
    reset.setAttribute('aria-label', 'Reset subtitle sync offset to zero');
    reset.onclick = () => this.player.setSubtitleOffset(0);
    buttons.appendChild(reset);
    bar.appendChild(buttons);
    return bar;
  }

  private syncSubSyncBars(offsetSec: number): void {
    if (!this.panelBody?.isConnected && !this.panelBody) return;
    const label = fmtSubtitleOffset(offsetSec);
    for (const node of this.panelBody.querySelectorAll('[data-sub-sync-value]')) {
      node.textContent = label;
    }
    for (const node of this.panelBody.querySelectorAll('[data-sub-sync-reset]')) {
      (node as HTMLButtonElement).disabled = offsetSec === 0;
    }
  }

  private renderTracks(): void {
    const st = this.player.getState();
    const subtitleActive = st.subtitlesOn && Boolean(st.subtitleId || st.subtitleLang);
    const grid = el('div', 'elf-as-grid elf-track-grid');
    grid.dataset.dual = 'true';

    const audioSection = el('section', 'elf-as-col elf-track-column');
    audioSection.dataset.settingsSection = 'audio';
    audioSection.appendChild(this.drawerHeading('Audio', I.headphonesDuotone));
    const audioList = el('div', 'elf-col-list');
    const audioTracks = this.player.getAudioTracks();
    if (audioTracks.length > 0) {
      for (const track of audioTracks) {
        const selected = st.audioId ? track.id === st.audioId : track.lang === st.audioLang;
        const requested = !selected && sameAudioLanguage(track.lang, st.preferredAudioLang);
        const status = selected ? 'Selected' : requested ? 'Requested' : '';
        const row = this.row(track.label, status, selected, () => {
          this.hasRenderedAudioSelection = true;
          void this.player.setAudio(track.id);
          this.renderPanelBody(true);
        }, audioBadgeLabel(track.lang));
        row.classList.add('elf-audio-option');
        audioList.appendChild(row);
      }
    } else {
      audioList.appendChild(this.row('Original', '', true, () => {}));
    }
    audioSection.appendChild(audioList);

    const subtitleSection = el('section', 'elf-as-col elf-track-column');
    subtitleSection.dataset.settingsSection = 'subtitle-tracks';
    subtitleSection.appendChild(this.drawerHeading('Subtitles', I.subtitlesDuotone));
    subtitleSection.appendChild(this.subtitleSyncBar(st.subtitleOffsetSec ?? this.player.getSubtitleOffset()));
    const subtitleList = el('div', 'elf-col-list');
    subtitleList.appendChild(this.row('Off', '', !subtitleActive, () => {
      void this.player.setSubtitle(null);
      this.renderPanelBody(true);
    }));
    for (const track of this.player.getSubtitleTracks()) {
      const selected = subtitleActive && (st.subtitleId ? track.id === st.subtitleId : track.lang === st.subtitleLang);
      subtitleList.appendChild(this.row(track.label, '', selected, () => {
        void this.player.setSubtitle(track.id);
        this.renderPanelBody(true);
      }));
    }
    const styleLink = el('button', 'elf-sub-style-link', 'Customize subtitle style') as HTMLButtonElement;
    styleLink.type = 'button';
    styleLink.appendChild(el('span', 'elf-sub-style-chevron', '›'));
    styleLink.onclick = () => {
      this.panelMode = 'style';
      this.syncPanelTriggerStates('style');
      this.buildPanelHeader();
      this.renderPanelBody();
    };
    subtitleList.appendChild(styleLink);
    subtitleSection.appendChild(subtitleList);

    grid.append(audioSection, subtitleSection);
    this.panelBody.appendChild(grid);
  }

  private subtitlePreview(style: SubtitleStyle): HTMLElement {
    const preview = el('div', 'elf-sub-preview');
    preview.setAttribute('role', 'img');
    preview.setAttribute('aria-label', 'Subtitle preview: This is how subtitles look');
    this.previewRenderer = new SubtitleRenderer({ host: preview, baselineHeight: 200 }, style);
    this.previewRenderer.bindClock(() => 1.5);
    this.previewRenderer.setCues([
      {
        id: 'subtitle-preview',
        start: 0,
        end: 9999,
        spans: [{ text: 'This is how subtitles look' }],
        text: 'This is how subtitles look',
      },
    ]);
    return preview;
  }

  private renderSubtitles(): void {
    const subtitleStyle = this.player.getSubtitleStyle();
    const appearance = el('section', 'elf-settings-section elf-as-col elf-subtitle-settings');
    appearance.dataset.settingsSection = 'subtitle-style';
    appearance.appendChild(this.subtitlePreview(subtitleStyle));

    const live = (patch: Partial<SubtitleStyle>) => {
      this.previewRenderer?.setStyle(patch, { silent: true });
      this.player.setSubtitleStyle(patch);
    };
    appearance.appendChild(this.slider('Text size', subtitleStyle.fontSizePct, 40, 220, 1, '%', (value) => {
      live({ fontSizePct: value });
    }));
    appearance.appendChild(this.color('Colour', subtitleStyle.color, (value) => live({ color: value })));
    const textEdge = subtitleStyle.outline ? 'outline' : subtitleStyle.shadow ? 'shadow' : 'none';
    appearance.appendChild(this.segmented(
      'Text edge',
      [
        { value: 'none', label: 'None' },
        { value: 'shadow', label: 'Shadow' },
        { value: 'outline', label: 'Outline' },
      ],
      textEdge,
      (value) => live({ outline: value === 'outline', shadow: value === 'shadow' }),
    ));
    appearance.appendChild(this.toggle('Bold text', subtitleStyle.fontWeight >= 700, (enabled) => {
      live({ fontWeight: enabled ? 700 : 500 });
    }));
    appearance.appendChild(this.color('Background', subtitleStyle.backgroundColor, (value) => live({ backgroundColor: value }), SUBTITLE_DARK_SWATCHES));
    appearance.appendChild(this.slider(
      'Background transparency',
      opacityToTransparency(subtitleStyle.backgroundOpacity),
      0,
      100,
      1,
      '%',
      (value) => live({ backgroundOpacity: transparencyToOpacity(value) }),
    ));
    appearance.appendChild(this.slider('Vertical position', subtitleStyle.verticalPct, 0, 45, 1, '%', (value) => {
      live({ verticalPct: value });
    }));

    const styleBtn = el('button', 'elf-sub-style-link', 'Customize subtitle style') as HTMLButtonElement;
    styleBtn.type = 'button';
    styleBtn.appendChild(el('span', 'elf-sub-style-chevron', '›'));
    styleBtn.onclick = () => {
      this.panelMode = 'style';
      this.syncPanelTriggerStates('style');
      this.buildPanelHeader();
      this.renderPanelBody();
    };
    appearance.appendChild(styleBtn);
    this.panelBody.appendChild(appearance);

    const fmtOffset = fmtSubtitleOffset;
    const curOffset = this.player.getSubtitleOffset();
    const syncSection = el('section', 'elf-settings-section elf-subtitle-sync');
    syncSection.dataset.settingsSection = 'subtitle-sync';
    syncSection.appendChild(this.drawerHeading('Sync offset', I.gauge));
    const syncCard = el('div', 'elf-qol-card');
    const syncHead = el('div', 'elf-qol-head');
    syncHead.appendChild(el('span', 'elf-qol-title', 'Subtitle timing'));
    const syncVal = el('span', 'elf-qol-badge', fmtOffset(curOffset));
    syncVal.dataset.active = String(curOffset !== 0);
    syncVal.setAttribute('aria-live', 'polite');
    syncHead.appendChild(syncVal);

    const syncRange = el('input', 'elf-sync-range') as HTMLInputElement;
    syncRange.type = 'range';
    syncRange.min = '-30';
    syncRange.max = '30';
    syncRange.step = '0.1';
    syncRange.value = String(curOffset);
    syncRange.setAttribute('aria-label', 'Subtitle sync offset');
    const resetButton = el('button', 'elf-qol-chip elf-sync-reset', 'Reset to default') as HTMLButtonElement;
    resetButton.disabled = curOffset === 0;

    const updateSync = (nextSec: number) => {
      this.player.setSubtitleOffset(nextSec);
      const actual = this.player.getSubtitleOffset();
      const percent = ((actual + 30) / 60) * 100;
      const label = fmtOffset(actual);
      syncRange.value = String(actual);
      syncRange.style.background = `linear-gradient(90deg, #fff 0%, #fff ${percent}%, rgba(255,255,255,.2) ${percent}%, rgba(255,255,255,.2) 100%)`;
      syncRange.setAttribute('aria-valuetext', label);
      syncVal.textContent = label;
      syncVal.dataset.active = String(actual !== 0);
      resetButton.disabled = actual === 0;
    };
    syncRange.oninput = () => updateSync(Number(syncRange.value));
    syncRange.onchange = () => this.showToast(`Subtitle sync · ${fmtOffset(this.player.getSubtitleOffset())}`);
    resetButton.onclick = () => {
      updateSync(0);
      this.showToast('Subtitle sync · 0.0s');
    };
    const initialPercent = ((curOffset + 30) / 60) * 100;
    syncRange.style.background = `linear-gradient(90deg, #fff 0%, #fff ${initialPercent}%, rgba(255,255,255,.2) ${initialPercent}%, rgba(255,255,255,.2) 100%)`;
    syncRange.setAttribute('aria-valuetext', fmtOffset(curOffset));
    const syncHelp = el('p', 'elf-subtitle-sync-help',
      'If several versions are available, Elfura compares their final cue times with the stream duration and checks again whenever the source changes.');
    const syncActions = el('div', 'elf-subtitle-sync-actions');
    syncActions.appendChild(resetButton);
    syncCard.append(syncHead, syncRange, syncHelp, syncActions);
    syncSection.appendChild(syncCard);
    this.panelBody.appendChild(syncSection);
  }

  private renderQuality(): void {
    const st = this.player.getState();
    const section = el('section', 'elf-settings-section elf-quality-settings');
    section.dataset.settingsSection = 'quality';
    section.appendChild(this.drawerHeading('Quality', I.qualityTv));
    const list = el('div', 'elf-col-list');
    list.appendChild(this.row('Auto', st.effectiveHeight ? `${st.effectiveHeight}p` : '', st.qualityMode === 'auto', () => {
      this.player.setQuality('auto');
      this.renderPanelBody(true);
    }));

    // Prefer the browser engine's levels; use the measured source ladder only
    // while a slow manifest is still being parsed.
    const engineLevels = this.player.getQualityLevels().filter((level) => level.height > 0);
    const activeSource = this.player.getSources().find((source) => source.id === st.source);
    const measuredHeights = activeSource?.qualityLabelsUnreliable
      ? []
      : [...new Set((activeSource?.qualityLadder ?? []).filter((height) => Number.isFinite(height) && height > 0))]
        .sort((a, b) => b - a);
    const choices = engineLevels.length
      ? engineLevels
      : measuredHeights.map((height) => ({ height, label: `${height}p`, bitrate: 0 }));
    const seenHeights = new Set<number>();
    for (const level of choices) {
      if (!level.height || level.height <= 0 || seenHeights.has(level.height)) continue;
      seenHeights.add(level.height);
      // Each quality option carries its own measured bandwidth.
      const levelBitrate = 'bitrate' in level ? formatBitrate(level.bitrate ?? 0) : '';
      list.appendChild(this.row(level.label || `${level.height}p`, levelBitrate, st.qualityMode === String(level.height), () => {
        this.player.setQuality(level.height);
        this.renderPanelBody(true);
      }));
    }
    section.appendChild(list);
    this.panelBody.appendChild(section);
  }

  private renderSources(): void {
    const sources = this.player.getSources();
    if (sources.length === 0) return;
    const st = this.player.getState();
    const section = el('section', 'elf-settings-section elf-source-settings');
    section.dataset.settingsSection = 'sources';
    section.appendChild(this.drawerHeading('Server', I.layers));
    const list = el('div', 'elf-col-list');

    for (const source of sources) {
      const qualityBadge = source.quality && source.quality !== 'auto' && !source.label.toUpperCase().includes(source.quality.toUpperCase())
        ? source.quality.toUpperCase()
        : '';
      const audioBadge = sourceLanguageLabel(source);
      const languageSuffix = audioBadge && !source.label.toLowerCase().includes(audioBadge.toLowerCase()) ? audioBadge : '';
      // Show only verified manifest ladders; provider counts do not imply
      // engine-selectable quality choices.
      const measuredHeights = new Set(
        (source.qualityLabelsUnreliable ? [] : source.qualityLadder ?? [])
          .filter((height) => Number.isFinite(height) && height > 0),
      );
      const engineHeights = new Set(
        source.id === st.source
          ? this.player.getQualityLevels().map((level) => level.height).filter((height) => height > 0)
          : [],
      );
      const optionCount = new Set([...engineHeights, ...measuredHeights]).size;
      const quality = optionCount > 1
        ? `${qualityBadge ? `${qualityBadge} · ` : ''}${optionCount} QUALITIES`
        : qualityBadge;
      const bufferingBadge = this.player.isSourceBufferingProne(source.sourceId) ? 'OFTEN BUFFERS' : '';
      // Peak of the measured ladder: the headline number for quality seekers.
      const bitrateBadge = formatBitrate(source.maxBitrate ?? 0);
      const badge = [bitrateBadge, languageSuffix, quality, bufferingBadge].filter(Boolean).join(' · ');
      const selected = source.id === st.source;
      const option = this.row(source.label, badge, selected, () => {
        void this.player.setSource(source.id);
        this.renderPanelBody(true);
      });
      option.classList.add('elf-source-option');
      const detail = option.querySelector<HTMLElement>('.elf-mi-sub');
      if (detail) detail.textContent = ` ${badge}`;
      option.dataset.sourceId = source.sourceId;
      option.dataset.sourceOptionId = source.id;
      option.setAttribute('aria-label', [
        source.label,
        bitrateBadge ? `Max bitrate: ${bitrateBadge}` : '',
        audioBadge ? `Audio: ${audioBadge}` : '',
        quality ? `Video: ${quality}` : '',
        bufferingBadge ? 'Often buffers on this browser' : '',
        selected ? 'Currently selected' : '',
      ].filter(Boolean).join('. '));
      list.appendChild(option);
    }
    section.appendChild(list);
    this.panelBody.appendChild(section);
  }

  private row(label: string, sub: string, selected: boolean, onClick: () => void, badge?: string) {
    const b = el('button', 'elf-menu-item') as HTMLButtonElement;
    b.dataset.selected = String(selected);
    b.setAttribute('aria-pressed', String(selected));
    b.innerHTML = `${badge ? `<span class="elf-mi-lang" aria-hidden="true">${esc(badge)}</span>` : ''}<span class="elf-mi-check">${I.check}</span><span class="elf-mi-label">${esc(label)}${
      sub ? `<span class="elf-mi-sub"> · ${esc(sub)}</span>` : ''
    }</span>`;
    b.onclick = onClick;
    return b;
  }

  /* ---------------------- Subtitle Style Editor --------------------- */

  private renderStyle(): void {
    const style = this.player.getSubtitleStyle();

    const back = el('button', 'elf-style-back', `${I.back}<span>Back to Subtitles</span>`) as HTMLButtonElement;
    back.onclick = () => {
      this.panelMode = 'subtitles';
      this.buildPanelHeader();
      this.renderPanelBody();
    };
    this.panelBody.appendChild(back);

    this.panelBody.appendChild(this.subtitlePreview(style));

    const live = (patch: Partial<SubtitleStyle>) => {
      this.previewRenderer?.setStyle(patch, { silent: true });
      this.player.setSubtitleStyle(patch);
    };

    this.label('Color & Opacity');
    this.panelBody.appendChild(this.color('Text color', style.color, (c) => live({ color: c })));
    this.panelBody.appendChild(
      this.slider('Text transparency', opacityToTransparency(style.textOpacity), 0, 100, 1, '%', (v) =>
        live({ textOpacity: transparencyToOpacity(v) }),
      ),
    );
    this.panelBody.appendChild(this.color('Background color', style.backgroundColor, (c) => live({ backgroundColor: c })));
    this.panelBody.appendChild(
      this.slider('Background transparency', opacityToTransparency(style.backgroundOpacity), 0, 100, 1, '%', (v) =>
        live({ backgroundOpacity: transparencyToOpacity(v) }),
      ),
    );

    this.label('Typography');
    this.panelBody.appendChild(
      this.select(
        'Font family',
        FONT_CHOICES.map((f) => ({ value: f.value, label: f.label })),
        style.fontFamily,
        (v) => live({ fontFamily: v }),
      ),
    );
    this.panelBody.appendChild(
      this.segmented(
        'Weight',
        [
          { value: 400, label: 'Reg' },
          { value: 500, label: 'Med' },
          { value: 600, label: 'Semi' },
          { value: 700, label: 'Bold' },
          { value: 800, label: 'Xtra' },
        ],
        style.fontWeight,
        (v) => live({ fontWeight: v }),
      ),
    );
    this.panelBody.appendChild(this.toggle('Italic', style.italic, (v) => live({ italic: v })));
    this.panelBody.appendChild(this.toggle('UPPERCASE', style.uppercase, (v) => live({ uppercase: v })));

    this.label('Edge & Shadow');
    this.panelBody.appendChild(this.toggle('Outline', style.outline, (v) => live({ outline: v })));
    if (style.outline) {
      this.panelBody.appendChild(this.color('Outline color', style.outlineColor, (c) => live({ outlineColor: c })));
      this.panelBody.appendChild(this.slider('Outline width', style.outlineWidth, 0, 6, 0.5, 'px', (v) => live({ outlineWidth: v })));
    }
    this.panelBody.appendChild(this.toggle('Drop shadow', style.shadow, (v) => live({ shadow: v })));
    if (style.shadow) {
      this.panelBody.appendChild(this.slider('Shadow blur', style.shadowBlur, 0, 12, 1, 'px', (v) => live({ shadowBlur: v })));
    }

    this.label('Position');
    this.panelBody.appendChild(
      this.segmented(
        'Edge',
        [
          { value: 'bottom', label: 'Bottom' },
          { value: 'top', label: 'Top' },
        ],
        style.edge,
        (v) => live({ edge: v as SubtitleStyle['edge'] }),
      ),
    );

    const actions = el('div', 'elf-panel-actions');
    const reset = el('button', '', 'Reset') as HTMLButtonElement;
    reset.onclick = () => {
      this.player.resetSubtitleStyle();
      this.renderPanelBody();
    };
    const done = el('button', '', 'Done') as HTMLButtonElement;
    done.dataset.primary = 'true';
    done.onclick = () => this.closePanel();
    actions.append(reset, done);
    this.panelBody.appendChild(actions);
  }

  /* --------------------------- Field Helpers ------------------------ */

  private drawerHeading(label: string, icon: string): HTMLElement {
    const heading = el('div', 'elf-col-heading elf-col-heading-with-icon');
    heading.innerHTML = `<span class="elf-col-heading-ico">${icon}</span><span>${esc(label)}</span>`;
    return heading;
  }

  private label(text: string): void {
    const icons: Record<string, string> = {
      'Color & Opacity': I.paletteDuotone,
      Typography: I.textFieldDuotone,
      'Edge & Shadow': I.textFieldDuotone,
      Position: I.positionDuotone,
    };
    const icon = icons[text];
    const heading = el('div', icon ? 'elf-section-label elf-section-label-with-icon' : 'elf-section-label');
    if (icon) {
      heading.innerHTML = `<span class="elf-section-label-ico">${icon}</span><span>${esc(text)}</span>`;
    } else {
      heading.textContent = text;
    }
    this.panelBody.appendChild(heading);
  }

  private slider(
    label: string,
    value: number,
    min: number,
    max: number,
    step: number,
    unit: string,
    onChange: (v: number) => void,
  ) {
    const wrap = el('div', 'elf-field');
    const head = el('div', 'elf-field-head');
    head.append(el('span', 'elf-field-label', esc(label)));
    const out = el('span', 'elf-field-value', `${trim(value)}${unit}`);
    head.appendChild(out);
    const input = el('input') as HTMLInputElement;
    input.type = 'range';
    input.setAttribute('aria-label', label);
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    input.oninput = () => {
      const v = Number(input.value);
      out.textContent = `${trim(v)}${unit}`;
      onChange(v);
    };
    wrap.append(head, input);
    return wrap;
  }

  private toggle(label: string, value: boolean, onChange: (v: boolean) => void) {
    const row = el('div', 'elf-toggle-row');
    row.appendChild(el('span', '', esc(label)));
    const sw = el('label', 'elf-switch');
    const input = el('input') as HTMLInputElement;
    input.type = 'checkbox';
    input.checked = value;
    input.setAttribute('aria-label', label);
    input.onchange = () => onChange(input.checked);
    sw.append(input, el('i'));
    row.appendChild(sw);
    return row;
  }

  private segmented<T extends string | number>(
    label: string,
    opts: { value: T; label: string }[],
    value: T,
    onChange: (v: T) => void,
  ) {
    const wrap = el('div', 'elf-field');
    wrap.appendChild(el('div', 'elf-field-head', `<span class="elf-field-label">${esc(label)}</span>`));
    const group = el('div', 'elf-seg-group');
    const activeIndex = Math.max(0, opts.findIndex((option) => option.value === value));
    group.style.setProperty('--seg-count', String(Math.max(1, opts.length)));
    group.style.setProperty('--seg-idx', String(activeIndex));

    const glider = el('span', 'elf-pill-glider');
    glider.setAttribute('aria-hidden', 'true');
    group.appendChild(glider);

    const syncGliderPosition = () => {
      const selected = group.querySelector<HTMLButtonElement>("button[data-on='true']");
      if (!selected) return;
      // offset* values stay in the group's untransformed CSS coordinate space,
      // unlike client rects captured while the spring panel is still scaling in.
      group.style.setProperty('--glider-x', `${selected.offsetLeft}px`);
      group.style.setProperty('--glider-width', `${selected.offsetWidth}px`);
    };
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(syncGliderPosition);
      observer.observe(group);
      this.segmentObservers.push(observer);
    }

    opts.forEach((option, index) => {
      const button = el('button', '', esc(option.label)) as HTMLButtonElement;
      button.type = 'button';
      button.dataset.on = String(index === activeIndex);
      button.setAttribute('aria-pressed', String(index === activeIndex));
      button.onclick = () => {
        group.style.setProperty('--seg-idx', String(index));
        group.querySelectorAll<HTMLButtonElement>('button').forEach((item, itemIndex) => {
          const selected = itemIndex === index;
          item.dataset.on = String(selected);
          item.setAttribute('aria-pressed', String(selected));
        });
        syncGliderPosition();
        onChange(option.value);
      };
      group.appendChild(button);
    });

    window.requestAnimationFrame(syncGliderPosition);
    wrap.appendChild(group);
    return wrap;
  }

  private color(
    label: string,
    value: string,
    onChange: (hex: string) => void,
    swatches: readonly { label: string; value: string }[] = SUBTITLE_COLOR_SWATCHES,
  ) {
    const row = el('div', 'elf-color-row');
    row.appendChild(el('span', 'elf-color-label', esc(label)));
    const palette = el('div', 'elf-color-swatches');
    palette.setAttribute('role', 'group');
    palette.setAttribute('aria-label', `${label} color choices`);

    const normalize = (hex: string) => /^#[0-9a-f]{6}$/i.test(hex) ? hex.toLowerCase() : '#ffffff';
    const selectedColor = normalize(value);
    const presetButtons: { button: HTMLButtonElement; color: string }[] = [];
    for (const swatch of swatches) {
      const color = normalize(swatch.value);
      const button = el('button', 'elf-color-swatch') as HTMLButtonElement;
      button.type = 'button';
      button.style.setProperty('--elf-swatch-color', color);
      button.title = `${label}: ${swatch.label}`;
      button.setAttribute('aria-label', `${label}: ${swatch.label}`);
      button.setAttribute('aria-pressed', String(color === selectedColor));
      button.dataset.selected = String(color === selectedColor);
      button.onclick = () => {
        setSelected(color);
        onChange(color);
      };
      presetButtons.push({ button, color });
      palette.appendChild(button);
    }

    const customWrap = el('span', 'elf-color-custom-wrap');
    const customButton = el('button', 'elf-color-custom') as HTMLButtonElement;
    customButton.type = 'button';
    customButton.innerHTML = '<span aria-hidden="true">+</span>';
    customButton.title = `${label}: Choose a custom color`;
    customWrap.appendChild(customButton);
    const input = el('input', 'elf-color-custom-input') as HTMLInputElement;
    input.type = 'color';
    input.value = selectedColor;
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');
    customWrap.appendChild(input);
    palette.appendChild(customWrap);

    const setSelected = (rawColor: string) => {
      const color = normalize(rawColor);
      const isPreset = presetButtons.some((item) => item.color === color);
      for (const item of presetButtons) {
        const selected = item.color === color;
        item.button.dataset.selected = String(selected);
        item.button.setAttribute('aria-pressed', String(selected));
      }
      customButton.dataset.selected = String(!isPreset);
      customButton.setAttribute('aria-pressed', String(!isPreset));
      customButton.setAttribute('aria-label', `${label}: Custom color ${color.toUpperCase()}`);
      input.value = color;
    };
    customButton.onclick = () => {
      try {
        const pickerInput = input as HTMLInputElement & { showPicker?: () => void };
        if (typeof pickerInput.showPicker === 'function') pickerInput.showPicker();
        else input.click();
      } catch {
        input.click();
      }
    };
    input.oninput = () => {
      setSelected(input.value);
      onChange(input.value);
    };
    setSelected(selectedColor);
    row.appendChild(palette);
    return row;
  }

  private select(label: string, opts: { value: string; label: string }[], value: string, onChange: (v: string) => void) {
    const wrap = el('div', 'elf-field');
    wrap.appendChild(el('div', 'elf-field-head', `<span class="elf-field-label">${esc(label)}</span>`));
    const sel = el('select') as HTMLSelectElement;
    for (const o of opts) {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      opt.selected = o.value === value;
      sel.appendChild(opt);
    }
    sel.onchange = () => onChange(sel.value);
    wrap.appendChild(sel);
    return wrap;
  }

  /* ------------------------------------------------------------------ */
  /* Right-Hand Curved/Fading Scroll-Wheel Episode Selector (TV Only)    */
  /* ------------------------------------------------------------------ */

  private toggleEpisodeWheel(): void {
    if (this.locked) return;
    if (this.epWheelOpen) {
      this.closeEpisodeWheel();
    } else {
      void this.openEpisodeWheel();
    }
  }

  private async openEpisodeWheel(targetSeason?: number): Promise<void> {
    const dm = this.resolveDisplayMedia();
    if (dm.mediaType !== 'tv') return;

    if (this.panel.dataset.open === 'true') this.closePanel();
    clearTimeout(this.hideTimer);
    clearTimeout(this.pauseIdleTimer);

    this.epWheelOpen = true;
    this.triggerBtnPop(this.episodesBtn);
    this.epWheelSeason = Math.max(1, targetSeason ?? dm.season ?? this.player.config.season ?? 1);
    this.epWheelOverlay.dataset.open = 'true';
    this.episodesBtn.dataset.active = 'true';
    this.episodesBtn.setAttribute('aria-expanded', 'true');
    this.player.shell.dataset.pauseScreen = 'false';
    this.player.shell.dataset.epWheel = 'true';

    const cached = this.player.getSeasonCatalog(this.epWheelSeason);
    if (cached) {
      this.epWheelSeasons = cached.seasons;
      this.epWheelEpisodes = cached.episodes;
      this.renderEpisodeWheelDOM();
    } else {
      this.epWheelList.innerHTML = '<div class="elf-ep-wheel-loading">Loading episodes…</div>';
      const cat = await this.player.fetchSeasonEpisodes(this.epWheelSeason);
      if (!this.epWheelOpen) return;
      this.epWheelSeasons = cat.seasons;
      this.epWheelEpisodes = cat.episodes;
      this.renderEpisodeWheelDOM();
    }
  }

  private closeEpisodeWheel(): void {
    if (!this.epWheelOpen && this.epWheelOverlay.dataset.open !== 'true') return;
    this.epWheelOpen = false;
    this.epWheelOverlay.dataset.open = 'false';
    this.episodesBtn.dataset.active = 'false';
    this.episodesBtn.setAttribute('aria-expanded', 'false');
    this.player.shell.dataset.epWheel = 'false';
    if (this.player.video.paused && this.hasStartedPlayback) {
      this.schedulePauseScreen(2600);
    } else {
      this.scheduleHide();
    }
  }

  private renderEpisodeWheelDOM(): void {
    const dm = this.resolveDisplayMedia();
    const activePlaySeason = dm.season ?? this.player.config.season ?? 1;
    const activePlayEpisode = dm.episode ?? this.player.config.episode ?? 1;

    this.epWheelSeasonsEl.replaceChildren();
    if (this.epWheelSeasons.length > 1) {
      for (const s of this.epWheelSeasons) {
        const pill = el('button', 'elf-ep-season-pill', `S${s.seasonNumber}`) as HTMLButtonElement;
        pill.dataset.on = String(s.seasonNumber === this.epWheelSeason);
        pill.title = s.name;
        pill.onclick = (e) => {
          e.stopPropagation();
          if (s.seasonNumber !== this.epWheelSeason) {
            void this.openEpisodeWheel(s.seasonNumber);
          }
        };
        this.epWheelSeasonsEl.appendChild(pill);
      }
      this.epWheelSeasonsEl.hidden = false;
    } else {
      this.epWheelSeasonsEl.hidden = true;
    }

    this.epWheelList.replaceChildren();
    const topSpacer = el('div', 'elf-ep-wheel-pad');
    const bottomSpacer = el('div', 'elf-ep-wheel-pad');
    this.epWheelList.appendChild(topSpacer);

    let activeItemEl: HTMLElement | null = null;

    for (const ep of this.epWheelEpisodes) {
      const isPlaying =
        this.epWheelSeason === activePlaySeason && ep.episodeNumber === activePlayEpisode;

      const item = el('button', 'elf-ep-wheel-item') as HTMLButtonElement;
      item.dataset.playing = String(isPlaying);
      item.dataset.ep = String(ep.episodeNumber);

      const thumb = el('span', 'elf-epw-thumb');
      const thumbFallback = el('span', 'elf-epw-thumb-fallback', String(ep.episodeNumber));
      thumb.appendChild(thumbFallback);
      if (ep.still) {
        const image = document.createElement('img');
        image.src = ep.still;
        image.alt = '';
        image.loading = 'lazy';
        image.decoding = 'async';
        image.onerror = () => {
          image.remove();
          thumb.dataset.missing = 'true';
        };
        thumb.appendChild(image);
      } else {
        thumb.dataset.missing = 'true';
      }
      const copy = el('span', 'elf-epw-copy');
      const titleLine = el('span', 'elf-epw-title', `Episode ${ep.episodeNumber}`);
      const cleanName =
        ep.name && !/^episode\s+\d+$/i.test(ep.name.trim())
          ? ep.name.trim()
          : ep.runtime
            ? `${ep.runtime} min`
            : `Season ${this.epWheelSeason}`;
      const subLine = el('span', 'elf-epw-sub', esc(cleanName));

      const statusLine = el(
        'span',
        'elf-epw-status',
        isPlaying
          ? `<span class="elf-epw-live">Playing</span><span class="elf-epw-ico">${I.check}</span>`
          : `<span class="elf-epw-queue">Queue</span><span class="elf-epw-dash">—</span>`,
      );

      copy.append(titleLine, subLine, statusLine);
      item.append(thumb, copy);
      item.onclick = (e) => {
        e.stopPropagation();
        if (isPlaying) {
          this.closeEpisodeWheel();
          return;
        }
        const chosenS = this.epWheelSeason;
        const chosenE = ep.episodeNumber;
        this.closeEpisodeWheel();
        void this.player.loadEpisode(chosenS, chosenE);
      };

      this.epWheelList.appendChild(item);
      if (isPlaying || (!activeItemEl && ep.episodeNumber === 1)) {
        activeItemEl = item;
      }
    }

    this.epWheelList.appendChild(bottomSpacer);

    requestAnimationFrame(() => {
      if (activeItemEl) {
        const listH = this.epWheelList.clientHeight;
        const targetTop =
          activeItemEl.offsetTop - listH / 2 + activeItemEl.offsetHeight / 2;
        this.epWheelList.scrollTop = Math.max(0, targetTop);
      }
      this.syncWheelCurve();
    });
  }

  private syncWheelCurve(): void {
    if (!this.epWheelOpen) return;
    const listRect = this.epWheelList.getBoundingClientRect();
    if (!listRect.height) return;
    const centerY = listRect.top + listRect.height * 0.5;
    const halfSpan = Math.max(120, listRect.height * 0.48);

    const items = this.epWheelList.querySelectorAll<HTMLElement>('.elf-ep-wheel-item');
    items.forEach((item) => {
      const r = item.getBoundingClientRect();
      const itemCenter = r.top + r.height * 0.5;
      const norm = Math.min(1, Math.abs(itemCenter - centerY) / halfSpan);
      const scale = 1 - norm * 0.17;
      const opacity = 1 - norm * 0.78;
      const shiftX = norm * norm * 16;
      item.style.opacity = opacity.toFixed(2);
      item.style.transform = `translate3d(${shiftX.toFixed(1)}px, 0, 0) scale(${scale.toFixed(3)})`;
      item.dataset.focus = String(norm < 0.24);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Visibility & Toasts                                                 */
  /* ------------------------------------------------------------------ */

  private showUI(): void {
    if (this.locked) return;
    this.player.shell.dataset.pauseScreen = 'false';
    this.player.shell.dataset.ui = 'visible';
    if (this.player.video.paused && this.hasStartedPlayback) {
      this.schedulePauseScreen(3500);
    } else {
      this.scheduleHide();
    }
  }

  private scheduleHide(): void {
    clearTimeout(this.hideTimer);
    if (
      this.player.video.paused ||
      this.panel.dataset.open === 'true' ||
      this.epWheelOpen ||
      this.locked
    ) {
      return;
    }
    this.hideTimer = window.setTimeout(() => {
      if (
        this.player.video.paused ||
        this.panel.dataset.open === 'true' ||
        this.epWheelOpen ||
        this.locked ||
        this.player.shell.contains(document.activeElement) && document.activeElement !== this.player.shell
      ) {
        return;
      }
      this.player.shell.dataset.ui = 'hidden';
    }, 3000);
  }

  showToast(msg: string, ms = 2200, kind: 'info' | 'warn' = 'info'): void {
    const now = Date.now();
    const message = msg.trim();
    if (!message) return;
    if (kind === 'info' && now < this.toastWarnUntil) return;

    // Several failure/recovery paths can emit the same event repeatedly while
    // a source is still failing over. Show that identical notice once per
    // cooldown, rather than restarting the toast timer and nagging the viewer.
    const lastShownAt = this.recentToastMessages.get(`${kind}:${message}`);
    if (lastShownAt !== undefined && now - lastShownAt < 30_000) return;
    this.recentToastMessages.set(`${kind}:${message}`, now);
    if (this.recentToastMessages.size > 64) {
      for (const [key, shownAt] of this.recentToastMessages) {
        if (now - shownAt >= 30_000 || this.recentToastMessages.size > 64) {
          this.recentToastMessages.delete(key);
        }
      }
    }

    if (kind === 'warn') this.toastWarnUntil = now + ms;
    this.toastEl.textContent = message;
    this.toastEl.dataset.kind = kind;
    this.toastEl.dataset.show = 'true';
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.dataset.show = 'false';
      this.toastEl.dataset.kind = 'info';
    }, ms);
  }

  destroy(): void {
    clearTimeout(this.playbackUiTimer);
    this.playbackUiTimer = 0;
    for (const { event, listener } of this.playbackUiListeners) {
      this.player.video.removeEventListener(event, listener);
    }
    this.playbackUiListeners = [];
    if (this.playbackUiVisibilityListener) {
      document.removeEventListener('visibilitychange', this.playbackUiVisibilityListener);
      this.playbackUiVisibilityListener = null;
    }
    clearTimeout(this.hideTimer);
    clearTimeout(this.pauseIdleTimer);
    clearTimeout(this.startWindowTimer);
    clearTimeout(this.toastTimer);
    clearTimeout(this.searchingTimer);
    clearTimeout(this.flashTimer);
    for (const timer of this.skipTwistTimers.values()) clearTimeout(timer);
    this.skipTwistTimers.clear();
    this.clearSegmentObservers();
    clearTimeout(this.singleTapTimer);
    clearTimeout(this.dtapResetTimer);
    clearTimeout(this.dtapHideLeftTimer);
    clearTimeout(this.dtapHideRightTimer);
    clearTimeout(this.holdTimer);
    clearTimeout(this.lockPeekTimer);
    clearTimeout(this.ratingIntroTimer);
    this.hideInitialLoading();
    this.previewRenderer?.destroy();
  }
}

const trim = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, ''));

const formatRuntime = (minutes: number | null): string => {
  if (!minutes || !Number.isFinite(minutes) || minutes <= 0) return '';
  const total = Math.round(minutes);
  const hours = Math.floor(total / 60);
  const remainder = total % 60;
  if (hours && remainder) return `${hours}h ${remainder}m`;
  if (hours) return `${hours}h`;
  return `${remainder}m`;
};
