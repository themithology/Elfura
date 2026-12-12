/**
 * Elfura Player — Dynamic Audio Track Layer
 * =========================================
 * Zero hardcoded audio tracks, zero hardcoded language dictionaries.
 *
 * Audio tracks are discovered strictly at runtime from:
 *  A) NATIVE tracks — parsed from the active HLS/DASH manifest (`#EXT-X-MEDIA`
 *     or `<AdaptationSet contentType="audio">`). Switching is instant in-band.
 *  B) EXTERNAL tracks — sidecar audio files attached to the active stream.
 *  C) SOURCE tracks — additional audio languages dynamically reported across
 *     the resolved raw stream candidates for this specific title. Selecting
 *     one searches all raw sources carrying that language in rank order.
 *
 * Language canonicalization (ISO 639-1, ISO 639-2 3-letter codes like `hin`,
 * `jpn`, `kan`, `tam`, `tel`, and BCP-47 tags like `es-419`, `pt-BR`) uses the
 * platform's built-in `Intl.Locale` and `Intl.DisplayNames` APIs.
 */

export type TrackKind = 'native' | 'external' | 'source';

export interface AudioTrack {
  /** Stable id for the API. Prefixed by kind so ids never collide. */
  id: string;
  kind: TrackKind;
  /** Canonical BCP-47 tag (e.g. 'hi', 'en', 'ja', 'es-419', 'und'). */
  lang: string;
  /** Human label derived dynamically from Intl.DisplayNames or manifest metadata. */
  label: string;
  /** Native: index into hls.audioTracks. External: media URL. Source: canonical lang tag. */
  ref: number | string;
  default?: boolean;
  /** Provider metadata only; it cannot confirm the language of the audible track. */
  reported?: boolean;
  codec?: string;
  channels?: number;
}

/* ------------------------------------------------------------------ */
/* Runtime BCP-47 / ISO 639-1 / ISO 639-2 canonicalization via Intl    */
/* ------------------------------------------------------------------ */

const displayDialect =
  typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { type: 'language' })
    : null;

const displayStandard =
  typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { type: 'language', languageDisplay: 'standard' })
    : null;

const LANGUAGE_NAME_LOCALES = [
  // Prioritize common South Asian endonyms before the broader fallback set;
  // Hindi/Bengali labels are common in HLS manifests and should resolve fast.
  'hi', 'bn', 'gu', 'kn', 'ml', 'mr', 'ne', 'pa', 'ta', 'te',
  'ar', 'de', 'es', 'fa', 'fr', 'id', 'it', 'ja', 'ko', 'ms', 'nl',
  'pl', 'pt', 'ru', 'si', 'th', 'tr', 'uk', 'ur', 'vi', 'zh', 'am',
  'el', 'he', 'km', 'lo', 'my', 'or', 'sw',
];

const LANGUAGE_NAME_TAGS = (() => {
  const tags: string[] = [];
  for (let a = 97; a <= 122; a++) {
    for (let b = 97; b <= 122; b++) tags.push(String.fromCharCode(a, b));
  }
  tags.push('es-419', 'pt-BR', 'zh-Hans', 'zh-Hant', 'fil');
  return tags;
})();

// Reverse lookup is needed only for free-form labels such as "Hindi". Avoid
// building a 40-locale × 681-tag table on the playback startup path: scan
// providers lazily, stop at the first match, and cache both hits and misses.
const languageNameLookupCache = new Map<string, string | null>();
function lookupTagByLanguageName(name: string): string | undefined {
  if (!displayDialect) return undefined;
  const key = name.normalize('NFKC').trim().toLowerCase();
  if (!key) return undefined;
  if (languageNameLookupCache.has(key)) return languageNameLookupCache.get(key) ?? undefined;

  const findIn = (provider: Intl.DisplayNames): string | undefined => {
    for (const tag of LANGUAGE_NAME_TAGS) {
      try {
        const rendered = provider.of(tag)?.normalize('NFKC').trim().toLowerCase();
        if (!rendered || rendered === tag.toLowerCase() || rendered !== key) continue;
        return new Intl.Locale(tag).baseName.toLowerCase();
      } catch {
        /* ignore unassigned or unsupported tags */
      }
    }
    return undefined;
  };

  // English names are most recognizable, so try them before localized aliases.
  let result = findIn(displayDialect) ??
    (displayStandard ? findIn(displayStandard) : undefined);
  if (!result) {
    for (const locale of LANGUAGE_NAME_LOCALES) {
      try {
        result = findIn(new Intl.DisplayNames([locale], { type: 'language' }));
        if (result) break;
      } catch {
        /* optional runtime locale */
      }
    }
  }

  if (languageNameLookupCache.size >= 512) languageNameLookupCache.clear();
  languageNameLookupCache.set(key, result ?? null);
  return result;
}

const GENERIC_PLACEHOLDER_NAME_RE =
  /^(?:audio\s*\d*|track\s*\d*|sound\s*\d*|stream\s*\d*|stereo|mono|aac|ac-?3|eac-?3|main|default|und|unknown)$/i;

export function canonLang(raw?: string | null): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return 'und';
  const lower = trimmed.normalize('NFKC').toLowerCase();
  if (lower === 'original' || lower === 'default' || lower === 'und' || lower === 'unknown') {
    return 'und';
  }
  if (lower === 'mul' || lower === 'multi' || lower === 'multi-audio') {
    return 'mul';
  }

  // Some HLS encoders put a provider qualifier in LANGUAGE as well as NAME,
  // e.g. "hindi-(ms)" / "Hindi (MS)". It is not a BCP-47 subtag. Resolve
  // the language before the qualifier rather than treating the track as unknown.
  const unqualified = trimmed.replace(/[-_\s]*(?:\([^()]+\)|\[[^\[\]]+\])\s*$/, '').trim();
  if (unqualified && unqualified !== trimmed) {
    const base = canonLang(unqualified);
    if (base !== 'und') return base;
  }

  const candidateTag = trimmed.replace(/_/g, '-');
  if (typeof Intl !== 'undefined' && typeof Intl.Locale === 'function' && /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(candidateTag)) {
    try {
      const loc = new Intl.Locale(candidateTag);
      const base = loc.baseName.toLowerCase();
      if (!base || base === 'und') return 'und';
      // Guard against invalid 2-letter tags that Intl.DisplayNames cannot resolve
      if (displayDialect && loc.language.length === 2) {
        const check = displayDialect.of(loc.language);
        if (!check || check.toLowerCase() === loc.language) return 'und';
      }
      return base;
    } catch {
      /* fall through */
    }
  }

  // Build the CLDR reverse index only for free-form names; ordinary ISO/BCP-47
  // HLS LANGUAGE attributes stay on the fast path above.
  const byLanguageName = lookupTagByLanguageName(lower);
  if (byLanguageName) return byLanguageName;
  return 'und';
}

export function languageLabel(lang: string, explicit?: string): string {
  const cleanExplicit = explicit?.trim();
  const strippedExplicit = cleanExplicit?.replace(/\s*[\(\[\-–—].*$/, '').trim();
  const canon = canonLang(lang) !== 'und'
    ? canonLang(lang)
    : canonLang(cleanExplicit) !== 'und'
      ? canonLang(cleanExplicit)
      : canonLang(strippedExplicit);

  if (canon === 'mul') return 'Multi-Audio';

  if (canon !== 'und' && displayDialect) {
    try {
      const loc = new Intl.Locale(canon);
      const intlName = displayDialect.of(loc.baseName);
      if (intlName && intlName.toLowerCase() !== canon) {
        // Preserve helpful qualifiers like "(Forced)" or "(SDH)" from manifest NAME
        if (cleanExplicit && /\((?:forced|sdh|cc|commentary)\)/i.test(cleanExplicit)) {
          const qual = cleanExplicit.match(/\((?:forced|sdh|cc|commentary)\)/i)?.[0] ?? '';
          return `${intlName} ${qual}`.trim();
        }
        return intlName;
      }
    } catch {
      /* fall through */
    }
  }

  // Never render arbitrary encoder/provider watermarks when `canon === 'und'`;
  // only fall back to `cleanExplicit` if `canon` resolved to a known language code.
  if (canon !== 'und' && cleanExplicit && !GENERIC_PLACEHOLDER_NAME_RE.test(cleanExplicit)) {
    return cleanExplicit;
  }

  return canon !== 'und' ? canon.toUpperCase() : 'Original';
}

/**
 * Resolve the language of one manifest track. Engines often report an explicit
 * `und` language even when the track NAME contains a useful label such as
 * `1. English Audio`; prefer a real language attribute, then conservatively
 * recover one unambiguous language name from that label. Mixed labels remain
 * unknown rather than being guessed as either track.
 */
export function trackLanguage(lang?: string | null, label?: string | null): string {
  const declared = canonLang(lang);
  if (declared !== 'und') return declared;

  const text = String(label ?? '').normalize('NFKC').trim();
  if (!text) return 'und';
  const direct = canonLang(text);
  if (direct !== 'und') return direct;

  const unnumbered = text.replace(/^\s*\d+\s*[.)\-:]\s*/, '');
  const candidates = new Set<string>();
  const add = (candidate: string) => {
    const code = canonLang(candidate);
    if (code !== 'und' && code !== 'mul') candidates.add(code);
  };
  add(unnumbered);
  // HLS/DASH names commonly include channel or provider words around a
  // language ("English Audio", "Hindi 5.1"). Only accept a single distinct
  // recognized language; "Hindi / English" is ambiguous and stays `und`.
  for (const token of unnumbered.split(/[^\p{L}\p{M}\p{N}_-]+/u)) {
    if (token.length >= 4) add(token);
  }
  return candidates.size === 1 ? [...candidates][0] : 'und';
}

export interface HlsAudioRenditionMetadata {
  lang: string;
  name: string;
  uri?: string;
  default: boolean;
}

function hlsAttributeValue(line: string, name: string): string | undefined {
  const colon = line.indexOf(':');
  if (colon < 0) return undefined;
  const wanted = name.toUpperCase();
  let cursor = colon + 1;
  while (cursor < line.length) {
    while (cursor < line.length && (line[cursor] === ',' || line[cursor].trim() === '')) cursor++;
    const start = cursor;
    while (cursor < line.length && /[A-Za-z0-9-]/.test(line[cursor])) cursor++;
    if (cursor === start) {
      while (cursor < line.length && line[cursor] !== ',') cursor++;
      continue;
    }
    const key = line.slice(start, cursor).toUpperCase();
    while (cursor < line.length && line[cursor].trim() === '') cursor++;
    if (line[cursor] !== '=') {
      while (cursor < line.length && line[cursor] !== ',') cursor++;
      continue;
    }
    cursor++;
    while (cursor < line.length && line[cursor].trim() === '') cursor++;
    let value = '';
    const quote = line[cursor] === '"' || line[cursor] === "'" ? line[cursor] : '';
    if (quote) {
      cursor++;
      while (cursor < line.length && line[cursor] !== quote) value += line[cursor++];
      if (line[cursor] === quote) cursor++;
      while (cursor < line.length && line[cursor] !== ',') cursor++;
    } else {
      const valueStart = cursor;
      while (cursor < line.length && line[cursor] !== ',') cursor++;
      value = line.slice(valueStart, cursor).trim();
    }
    if (key === wanted) return value;
  }
  return undefined;
}

/** Parse actual HLS AUDIO rendition attributes using the same language-label rules as engine tracks. */
export function extractHlsAudioRenditions(manifestText: string): HlsAudioRenditionMetadata[] {
  const tracks: HlsAudioRenditionMetadata[] = [];
  for (const rawLine of manifestText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.toUpperCase().startsWith('#EXT-X-MEDIA:') ||
        hlsAttributeValue(line, 'TYPE')?.toUpperCase() !== 'AUDIO') continue;
    const name = hlsAttributeValue(line, 'NAME')?.trim() ?? '';
    const declaredLanguage = hlsAttributeValue(line, 'LANGUAGE');
    const uri = hlsAttributeValue(line, 'URI')?.trim() || undefined;
    tracks.push({
      lang: trackLanguage(declaredLanguage, name),
      name,
      ...(uri ? { uri } : {}),
      default: hlsAttributeValue(line, 'DEFAULT')?.toUpperCase() === 'YES',
    });
  }
  return tracks;
}

/**
 * Compact language badge for a source row. Measured manifest/media languages
 * take precedence; provider hints keep their normal language name so the menu
 * stays readable. Provenance remains in `reportedAudioLangs` and never counts
 * as active audio or an automatic-ranking advantage.
 */
export function sourceLanguageLabel(source: {
  audioLang?: string | null;
  availableAudioLangs?: readonly string[];
  reportedAudioLangs?: readonly string[];
  multiAudio?: boolean;
}): string {
  const normalizeList = (values: readonly string[] | undefined) => [...new Set(
    (values ?? []).map(canonLang).filter((lang) => lang !== 'und' && lang !== 'mul'),
  )];
  const available = normalizeList(source.availableAudioLangs);
  if (available.length > 1) return available.map((lang) => languageLabel(lang)).join(' + ');

  const measuredSingle = source.audioLang ? canonLang(source.audioLang) : 'und';
  const single = measuredSingle !== 'und' && measuredSingle !== 'mul'
    ? source.audioLang
    : available[0];
  if (single) return languageLabel(single);

  const reported = normalizeList(source.reportedAudioLangs);
  return reported.map((lang) => languageLabel(lang)).join(' + ');
}

/**
 * Rank how well `candidate` satisfies `wanted`. Lower is better. -1 = no match.
 *   0 exact canonical tag  hi-in == hi-in  or  hi == hin
 *   1 primary subtag       hi    == hi-in
 */
export function matchScore(wanted: string, candidate: string): number {
  const w = canonLang(wanted);
  const c = canonLang(candidate);
  if (!w || !c) return -1;
  if (w === 'und' || c === 'und') return w === 'und' && c === 'und' ? 0 : -1;
  if (w === c) return 0;
  if (w.split('-')[0] === c.split('-')[0]) return 1;
  return -1;
}

export function pickTrack(
  tracks: AudioTrack[],
  wantedLang?: string | null,
  storedLang?: string | null,
): AudioTrack | null {
  if (!tracks.length) return null;
  for (const pref of [wantedLang, storedLang]) {
    if (!pref) continue;
    let best: AudioTrack | null = null;
    let bestScore = Infinity;
    for (const t of tracks) {
      const s = matchScore(pref, t.lang);
      if (s >= 0 && s < bestScore) {
        bestScore = s;
        best = t;
      }
    }
    if (best) return best;
  }
  return tracks.find((t) => t.default) ?? tracks[0];
}

/* ------------------------------------------------------------------ */
/* External-audio sync engine                                          */
/* ------------------------------------------------------------------ */

const HARD_SEEK_THRESHOLD = 0.35;
const SOFT_DRIFT_THRESHOLD = 0.06;
const NUDGE = 0.04;

export class ExternalAudioSync {
  private audio = new Audio();
  private attached: AudioTrack | null = null;
  private timer = 0;
  private activationSeq = 0;
  private video: HTMLVideoElement | null = null;
  private videoMutedBeforeExternal: boolean | null = null;

  constructor() {
    this.audio.preload = 'auto';
    this.audio.crossOrigin = 'anonymous';
  }

  bind(video: HTMLVideoElement): void {
    this.video = video;
    const sync = () => this.syncOnce();
    video.addEventListener('seeking', sync);
    video.addEventListener('seeked', sync);
    video.addEventListener('play', () => void this.audio.play().catch(() => {}));
    video.addEventListener('pause', () => this.audio.pause());
    video.addEventListener('ratechange', () => {
      this.audio.playbackRate = video.playbackRate;
    });
    video.addEventListener('volumechange', () => {
      this.audio.volume = video.volume;
      this.audio.muted = this.attached ? (this.videoMutedBeforeExternal ?? video.muted) : video.muted;
    });
    this.audio.volume = video.volume;
    this.audio.muted = video.muted;
    this.audio.playbackRate = video.playbackRate;
  }

  async activate(track: AudioTrack): Promise<{ ok: boolean; error?: string }> {
    const url = String(track.ref);
    if (this.attached?.id === track.id) return { ok: true };

    const seq = ++this.activationSeq;
    const v = this.video;
    const t = v ? v.currentTime : 0;
    const wasPlaying = v ? !v.paused : false;

    this.audio.src = url;
    this.attached = track;
    if (v) {
      if (this.videoMutedBeforeExternal === null) this.videoMutedBeforeExternal = v.muted;
      this.audio.muted = this.videoMutedBeforeExternal;
      v.muted = true;
    }

    try {
      // HTMLMediaElement.load() returns void; wait for canplay rather than
      // treating the request to load as proof the sidecar is usable.
      await this.waitUntilPlayable();
      if (seq !== this.activationSeq || this.attached?.id !== track.id) {
        return { ok: false, error: 'External audio selection was superseded' };
      }
      const duration = this.audio.duration;
      const resumeAt = Number.isFinite(duration) && duration > 0 ? Math.min(t, Math.max(0, duration - 0.05)) : t;
      this.audio.currentTime = Number.isFinite(resumeAt) ? resumeAt : 0;
      if (wasPlaying) await this.audio.play();
      if (seq !== this.activationSeq || this.attached?.id !== track.id) {
        return { ok: false, error: 'External audio selection was superseded' };
      }
      this.startWatchdog();
      return { ok: true };
    } catch (err) {
      if (seq === this.activationSeq) {
        this.stopWatchdog();
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.attached = null;
        if (v && this.videoMutedBeforeExternal !== null) v.muted = this.videoMutedBeforeExternal;
        this.videoMutedBeforeExternal = null;
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private waitUntilPlayable(timeoutMs = 8_000): Promise<void> {
    const audio = this.audio;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = 0;
      const cleanup = () => {
        window.clearTimeout(timer);
        audio.removeEventListener('canplay', onCanPlay);
        audio.removeEventListener('error', onError);
      };
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const onCanPlay = () => finish();
      const onError = () => finish(new Error('External audio failed to load'));

      audio.addEventListener('canplay', onCanPlay);
      audio.addEventListener('error', onError);
      timer = window.setTimeout(() => finish(new Error('External audio readiness timed out')), timeoutMs);
      try {
        audio.load();
        if (audio.readyState >= 3) finish();
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  deactivate(): void {
    this.activationSeq++;
    this.stopWatchdog();
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.attached = null;
    if (this.video && this.videoMutedBeforeExternal !== null) {
      this.video.muted = this.videoMutedBeforeExternal;
    }
    this.videoMutedBeforeExternal = null;
  }

  get activeTrack(): AudioTrack | null {
    return this.attached;
  }

  get muted(): boolean {
    return this.attached ? this.audio.muted : (this.video?.muted ?? false);
  }

  setMuted(muted: boolean): boolean {
    if (!this.attached) return false;
    this.videoMutedBeforeExternal = muted;
    this.audio.muted = muted;
    // The video element must remain muted while the external track is mixed in;
    // the saved preference is applied to the separate audio element instead.
    if (this.video) this.video.muted = true;
    return true;
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.timer = window.setInterval(() => this.syncOnce(), 250);
  }

  private stopWatchdog(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = 0;
  }

  private syncOnce(): void {
    const v = this.video;
    if (!v || !this.attached) return;
    if (v.paused) {
      if (!this.audio.paused) this.audio.pause();
      return;
    }
    if (this.audio.paused) void this.audio.play().catch(() => {});

    const drift = this.audio.currentTime - v.currentTime;
    if (Math.abs(drift) > HARD_SEEK_THRESHOLD) {
      this.audio.currentTime = v.currentTime;
      this.audio.playbackRate = v.playbackRate;
    } else if (Math.abs(drift) > SOFT_DRIFT_THRESHOLD) {
      const dir = drift > 0 ? -1 : 1;
      this.audio.playbackRate = Math.min(2, Math.max(0.5, v.playbackRate * (1 + dir * NUDGE)));
    } else if (this.audio.playbackRate !== v.playbackRate) {
      this.audio.playbackRate = v.playbackRate;
    }
  }

  destroy(): void {
    this.deactivate();
    this.audio.src = '';
  }
}

/* ------------------------------------------------------------------ */
/* Preference persistence                                              */
/* ------------------------------------------------------------------ */

const AUDIO_KEY = 'elfura:audio-lang:v1';

export function loadPreferredAudio(): string | null {
  try {
    return localStorage.getItem(AUDIO_KEY);
  } catch {
    return null;
  }
}

export function savePreferredAudio(lang: string): void {
  try {
    localStorage.setItem(AUDIO_KEY, lang);
  } catch {
    /* storage disabled — non-fatal */
  }
}

/* ------------------------------------------------------------------ */
/* Dynamic Track Registry                                              */
/* ------------------------------------------------------------------ */

/**
 * Dynamically merges:
 *  - native manifest tracks,
 *  - external sidecar tracks, and
 *  - additional languages dynamically discovered across resolved raw sources
 *    for this title (never hardcoded).
 */
export function buildTrackList(input: {
  native?: { lang: string; label?: string; id: number; default?: boolean; codec?: string; channels?: number }[];
  external?: { lang: string; label?: string; url: string }[];
  discoveredSourceLangs?: { lang: string; label?: string; active?: boolean; reported?: boolean }[];
}): AudioTrack[] {
  const out: AudioTrack[] = [];
  const labelCounts = new Map<string, number>();

  const uniqueLabel = (base: string): string => {
    const k = base.toLowerCase();
    const count = (labelCounts.get(k) ?? 0) + 1;
    labelCounts.set(k, count);
    return count > 1 ? `${base} #${count}` : base;
  };

  for (const n of input.native ?? []) {
    const cLang = trackLanguage(n.lang, n.label);
    out.push({
      id: `native:${n.id}`,
      kind: 'native',
      lang: cLang,
      label: uniqueLabel(languageLabel(cLang, n.label)),
      ref: n.id,
      default: n.default,
      codec: n.codec,
      channels: n.channels,
    });
  }

  for (const [i, x] of (input.external ?? []).entries()) {
    const cLang = trackLanguage(x.lang, x.label);
    if (out.some((t) => t.kind === 'native' && matchScore(cLang, t.lang) === 0)) continue;
    out.push({
      id: `external:${cLang}:${i}`,
      kind: 'external',
      lang: cLang,
      label: uniqueLabel(languageLabel(cLang, x.label)),
      ref: x.url,
    });
  }

  const discovered = input.discoveredSourceLangs ?? [];
  if (discovered.length > 0) {
    // Measured source evidence must win deduplication against a report-only
    // claim for the same language, regardless of provider/list order.
    const orderedDiscovered = [
      ...discovered.filter((entry) => !entry.reported),
      ...discovered.filter((entry) => entry.reported),
    ];
    // Prefer a measured active source when one exists. A report-only active
    // source does not establish which language is audible.
    const activeSourceEntry = discovered.find((entry) => entry.active && !entry.reported) ??
      discovered.find((entry) => entry.active);
    if (out.length === 1 && out[0].lang === 'und' && activeSourceEntry) {
      const activeLang = trackLanguage(activeSourceEntry.lang, activeSourceEntry.label);
      // Only measured source metadata can relabel an engine-native track. A
      // provider report remains a separate, explicitly marked choice.
      if (activeLang !== 'und' && !activeSourceEntry.reported) {
        out[0].lang = activeLang;
        out[0].label = languageLabel(activeLang, activeSourceEntry.label);
        out[0].default = true;
      }
    } else if (out.length === 0 && activeSourceEntry && !activeSourceEntry.reported) {
      const activeLang = trackLanguage(activeSourceEntry.lang, activeSourceEntry.label);
      if (activeLang !== 'und') {
        out.push({
          id: `source:${activeLang}`,
          kind: 'source',
          lang: activeLang,
          label: uniqueLabel(languageLabel(activeLang, activeSourceEntry.label)),
          ref: activeLang,
          default: true,
        });
      }
    }

    for (const d of orderedDiscovered) {
      const cLang = trackLanguage(d.lang, d.label);
      if (cLang === 'und') continue;
      const alreadyCovered = out.some((t) => matchScore(cLang, t.lang) === 0);
      if (alreadyCovered) continue;
      const language = languageLabel(cLang, d.label);
      out.push({
        id: `source:${cLang}`,
        kind: 'source',
        lang: cLang,
        label: uniqueLabel(language),
        ref: cLang,
        default: !d.reported && !!d.active,
        ...(d.reported ? { reported: true } : {}),
      });
    }
  }

  const kindRank = (k: TrackKind) => (k === 'native' ? 0 : k === 'external' ? 1 : 2);
  return out.sort(
    (a, b) =>
      Number(!!b.default) - Number(!!a.default) ||
      kindRank(a.kind) - kindRank(b.kind) ||
      a.label.localeCompare(b.label),
  );
}
