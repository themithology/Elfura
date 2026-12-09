import { normalizeLang } from './lang.js';
import { candidateEvidence } from './liveness.js';
import type { RawStreamCandidate, SourceAdapter } from './types.js';

export interface CandidateEntry { adapter: SourceAdapter; candidate: RawStreamCandidate }
/**
 * Coverage-first listing: preserve usable lanes from every responding source
 * instead of allowing a small presentation cap to hide whole adapters. The
 * response bound is a safety limit, not an upstream-discovery or probe limit.
 */
/**
 * Maximum ordinary single-track options retained by one response. Verified
 * multi-audio and separately labelled anime variants also use their dedicated
 * output paths below. Five hundred keeps the list broad without making an
 * unbounded upstream advertisement dictate response size.
 */
export const MAX_LISTED_SOURCES = 500;
export const MAX_SINGLE_TRACK_FALLBACKS = MAX_LISTED_SOURCES;
export const MAX_SEPARATE_DUBS = 24;

export interface PlaybackPriorityOption {
  sourceId?: string;
  audioLang?: string;
  availableAudioLangs?: string[];
  reportedAudioLangs?: string[];
  multiAudio?: boolean;
  quality?: string;
  qualityLadder?: number[];
  qualityLabelsUnreliable?: boolean;
}

function measuredLanguageCodes(option: PlaybackPriorityOption): string[] {
  return [...new Set([option.audioLang, ...(option.availableAudioLangs ?? [])]
    .filter((language): language is string => typeof language === 'string')
    .map(language => normalizeLang(language).code)
    .filter(language => language !== 'und' && language !== 'mul'))];
}

/** Only a manifest-measured language set qualifies as a multi-language source tier. */
export function isMeasuredMultiLanguageOption(option: PlaybackPriorityOption): boolean {
  return option.multiAudio === true && new Set(measuredLanguageCodes(option)).size > 1;
}

/** The source must have a real, distinct-height ladder; provider counts/labels are insufficient. */
export function hasRealQualityLadder(option: PlaybackPriorityOption): boolean {
  if (option.qualityLabelsUnreliable) return false;
  const heights = (option.qualityLadder ?? []).filter(height => Number.isFinite(height) && height > 0);
  return new Set(heights).size > 1;
}

/** Highest measured ladder height or an explicitly labelled fixed quality; unknown/auto is zero. */
export function playbackQualityRank(option: PlaybackPriorityOption): number {
  if (option.qualityLabelsUnreliable) return 0;
  const heights = (option.qualityLadder ?? []).filter(height => Number.isFinite(height) && height > 0);
  if (heights.length) return Math.max(...heights);
  const label = String(option.quality ?? '').trim().toLowerCase();
  if (!label || label === 'auto') return 0;
  if (label.includes('8k') || label.includes('4320')) return 4320;
  if (label.includes('4k') || label.includes('2160')) return 2160;
  for (const height of [1440, 1080, 960, 720, 576, 540, 480, 360, 240]) {
    if (label.includes(String(height))) return height;
  }
  return 0;
}

/** True only when a single measured rendition or fixed-quality label identifies 480p. */
function isOnly480pOption(option: PlaybackPriorityOption): boolean {
  if (option.qualityLabelsUnreliable) return false;
  const heights = (option.qualityLadder ?? []).filter(height => Number.isFinite(height) && height > 0);
  if (heights.length) return heights.every(height => height === 480);
  return playbackQualityRank(option) === 480;
}

/**
 * Whether the option can safely be treated as one audio-language source for
 * the single-audio quality tier. A provider's multi-language claim is not
 * measured evidence, but it still prevents the lane from being mislabeled as a
 * known solo source until its manifest has been inspected.
 */
function isSingleAudioOption(option: PlaybackPriorityOption): boolean {
  if (option.multiAudio === true || measuredLanguageCodes(option).length > 1) return false;
  const reported = [...new Set((option.reportedAudioLangs ?? [])
    .map(language => normalizeLang(language).code)
    .filter(language => language !== 'und' && language !== 'mul'))];
  return reported.length <= 1;
}

/**
 * Priority class for a playback source:
 *   0 = selected-language, manifest-measured multi-language with a real quality ladder;
 *   1 = a real quality ladder in the selected language (or any language without a preference);
 *   2 = selected-language multi-language without a real quality ladder;
 *   3 = the best known fixed-quality single-audio source across providers;
 *   4 = everything else, including multilingual lanes that lack the preference.
 */
export function playbackOptionTier(option: PlaybackPriorityOption, preferredLang?: string | null): number {
  const hasPreferredLanguage = !!preferredLang && normalizeLang(preferredLang).code !== 'und';
  const languageTier = hasPreferredLanguage ? playbackLanguageTier(option, preferredLang) : 0;
  const languageMatches = !hasPreferredLanguage || languageTier < 2;
  const measuredLanguageMatches = !hasPreferredLanguage || languageTier === 0;
  const multiLanguage = isMeasuredMultiLanguageOption(option);
  const qualityLadder = hasRealQualityLadder(option);

  if (multiLanguage && qualityLadder && measuredLanguageMatches) return 0;
  if (qualityLadder && languageMatches) return 1;
  if (multiLanguage && measuredLanguageMatches) return 2;
  if (playbackQualityRank(option) > 0 && isSingleAudioOption(option)) return 3;
  return 4;
}

/** Measured language match outranks a provider-reported source-level choice. */
export function playbackLanguageTier(option: PlaybackPriorityOption, preferredLang?: string | null): number {
  const preferred = preferredLang ? normalizeLang(preferredLang).code : 'und';
  if (preferred === 'und') return 0;
  const wantedBase = preferred.split('-')[0];
  const measured = measuredLanguageCodes(option);
  if (measured.some(language => language.split('-')[0] === wantedBase)) return 0;
  if (!measured.length && (option.reportedAudioLangs ?? []).some(language =>
    normalizeLang(language).code.split('-')[0] === wantedBase)) return 1;
  return 2;
}

/**
 * Shared source order: a selected-language multi-language source with a real
 * quality ladder first, a selected-language quality ladder second, then a
 * selected-language multi-language source without a ladder. Fixed-quality and
 * unrelated fallbacks follow. Source 1 stays last among matching-language
 * options; the final source-list pass positions 480p-only options after Source 1.
 */
export function comparePlaybackOptionPriority(
  a: PlaybackPriorityOption,
  b: PlaybackPriorityOption,
  preferredLang?: string | null,
): number {
  const hasPreferredLanguage = !!preferredLang && normalizeLang(preferredLang).code !== 'und';
  if (hasPreferredLanguage) {
    const languageTierA = playbackLanguageTier(a, preferredLang);
    const languageTierB = playbackLanguageTier(b, preferredLang);
    // Keep Source 1 available as a fallback when it is the only matching lane,
    // but place every other selected-language option ahead of it.
    if (languageTierA < 2 && languageTierB < 2) {
      const sourceOneDiff = Number(a.sourceId === 'source-1') - Number(b.sourceId === 'source-1');
      if (sourceOneDiff) return sourceOneDiff;
    }
  }
  const tierA = playbackOptionTier(a, preferredLang);
  const tierB = playbackOptionTier(b, preferredLang);
  const tierDiff = tierA - tierB;
  if (tierDiff) return tierDiff;
  const qualityDiff = playbackQualityRank(b) - playbackQualityRank(a);
  const languageDiff = playbackLanguageTier(a, preferredLang) - playbackLanguageTier(b, preferredLang);
  return tierA === 3 ? qualityDiff || languageDiff : languageDiff || qualityDiff;
}

/** Preserve the normal source order, but place every 480p-only row after Source 1. */
export function move480pOnlyOptionsBelowSourceOne<T>(
  entries: T[],
  optionOf: (entry: T) => PlaybackPriorityOption,
): T[] {
  let lastSourceOneIndex = -1;
  for (let index = 0; index < entries.length; index++) {
    if (optionOf(entries[index]!).sourceId === 'source-1') lastSourceOneIndex = index;
  }
  if (lastSourceOneIndex < 0) return entries;

  const demoted: T[] = [];
  const retained: T[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const option = optionOf(entry);
    if (index < lastSourceOneIndex && option.sourceId !== 'source-1' && isOnly480pOption(option)) {
      demoted.push(entry);
    } else {
      retained.push(entry);
    }
  }
  if (!demoted.length) return entries;

  let insertAt = 0;
  for (let index = 0; index < retained.length; index++) {
    if (optionOf(retained[index]!).sourceId === 'source-1') insertAt = index + 1;
  }
  retained.splice(insertAt, 0, ...demoted);
  return retained;
}

function isAudioDiscoveryHint(candidate: RawStreamCandidate): boolean {
  return candidate.audioLayoutHint === 'multi' || candidate.multiAudio === true ||
    candidate.audioLabel === 'Multi-Audio' || (candidate.claimedAudioLangs?.length ?? 0) > 1 ||
    (candidate.reportedAudioLangs?.length ?? 0) > 1 || (candidate.availableAudioLangs?.length ?? 0) > 1;
}

/**
 * Interleave catalog-hinted layouts with broad candidates so a provider's own
 * labels can prioritize inspection without monopolizing it. Buckets rotate by
 * declared/measured language and host to maximize independent manifest checks.
 */
export function orderCandidatesForAudioDiscovery(candidates: RawStreamCandidate[]): RawStreamCandidate[] {
  const byUrl = new Map<string, RawStreamCandidate>();
  for (const candidate of candidates) {
    const previous = byUrl.get(candidate.url);
    if (!previous) {
      byUrl.set(candidate.url, { ...candidate });
      continue;
    }
    // Duplicate catalogue rows may attach different language hints to the same
    // media URL. Merge those hints for inspection only; none become evidence.
    const claimed = [...new Set([
      ...(previous.claimedAudioLangs ?? []),
      ...(previous.claimedAudioLang ? [previous.claimedAudioLang] : []),
      ...(candidate.claimedAudioLangs ?? []),
      ...(candidate.claimedAudioLang ? [candidate.claimedAudioLang] : []),
    ])];
    if (claimed.length > 1) {
      previous.claimedAudioLangs = claimed;
      previous.claimedAudioLang = undefined;
    } else if (claimed.length === 1) {
      previous.claimedAudioLang = claimed[0];
      previous.claimedAudioLangs = undefined;
    }
    if (isAudioDiscoveryHint(candidate)) previous.audioLayoutHint = 'multi';
    if (candidate.audioLabel === 'Multi-Audio') previous.audioLabel = candidate.audioLabel;
  }
  const hinted: RawStreamCandidate[] = [];
  const broad: RawStreamCandidate[] = [];
  for (const candidate of byUrl.values()) {
    (isAudioDiscoveryHint(candidate) ? hinted : broad).push(candidate);
  }

  const roundRobin = (entries: RawStreamCandidate[]): RawStreamCandidate[] => {
    const buckets = new Map<string, RawStreamCandidate[]>();
    for (const candidate of entries) {
      const languages = candidate.claimedAudioLangs?.length
        ? candidate.claimedAudioLangs
        : candidate.claimedAudioLang
          ? [candidate.claimedAudioLang]
          : candidate.audioLang
            ? [candidate.audioLang]
            : [];
      let host = 'unknown-host';
      try { host = new URL(candidate.url).hostname.toLowerCase(); } catch { /* invalid URLs are rejected later */ }
      const key = `${languages.map(lang => normalizeLang(lang).code).filter(lang => lang !== 'und').sort().join('+') || 'unknown'}|${host}`;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(candidate);
      else buckets.set(key, [candidate]);
    }
    const queues = [...buckets.values()];
    const ordered: RawStreamCandidate[] = [];
    for (let index = 0; queues.some(queue => index < queue.length); index++) {
      for (const queue of queues) if (queue[index]) ordered.push(queue[index]);
    }
    return ordered;
  };

  const hintedOrder = roundRobin(hinted);
  const broadOrder = roundRobin(broad);
  const ordered: RawStreamCandidate[] = [];
  for (let index = 0; index < Math.max(hintedOrder.length, broadOrder.length); index++) {
    if (hintedOrder[index]) ordered.push(hintedOrder[index]);
    if (broadOrder[index]) ordered.push(broadOrder[index]);
  }
  return ordered;
}

/**
 * Choose a bounded but representative slice of the ordered lanes for manifest
 * inspection. Taking only the prefix means an unlabelled multi-audio master
 * late in an adapter's catalogue can never be discovered. Keep explicit layout
 * hints in the sample, then spread remaining probes across the full broad list
 * (including its tail) without increasing the configured probe budget.
 */
export function sampleCandidatesForAudioDiscovery(
  ordered: RawStreamCandidate[],
  limit: number,
): RawStreamCandidate[] {
  const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (!count || !ordered.length) return [];
  if (ordered.length <= count) return ordered.slice();

  const hinted = ordered.filter(isAudioDiscoveryHint);
  const broad = ordered.filter(candidate => !isAudioDiscoveryHint(candidate));
  let hintedCount = Math.min(hinted.length, Math.ceil(count / 2));
  let broadCount = Math.min(broad.length, count - hintedCount);
  const remaining = count - hintedCount - broadCount;
  if (remaining > 0) {
    const extraHints = Math.min(remaining, hinted.length - hintedCount);
    hintedCount += extraHints;
    broadCount += Math.min(remaining - extraHints, broad.length - broadCount);
  }

  const evenlySpaced = <T>(entries: T[], sampleCount: number): T[] => {
    if (sampleCount <= 0 || !entries.length) return [];
    if (entries.length <= sampleCount) return entries.slice();
    if (sampleCount === 1) return [entries[0]];
    const selected: T[] = [];
    const last = entries.length - 1;
    for (let index = 0; index < sampleCount; index += 1) {
      selected.push(entries[Math.round(index * last / (sampleCount - 1))]);
    }
    return selected;
  };

  const chosen = new Set([
    ...evenlySpaced(hinted, hintedCount),
    ...evenlySpaced(broad, broadCount),
  ]);
  // Preserve the established adapter order inside the chosen sample. The
  // verifier independently raises hinted URLs to its first probe wave.
  return ordered.filter(candidate => chosen.has(candidate));
}

function singleAudioLanguage(candidate: RawStreamCandidate): string {
  const verified = candidate.audioLang;
  if (verified && normalizeLang(verified).code !== 'und') return verified;
  return verified || 'und';
}

/** Keep provider language claims separate from measured evidence; the client exposes these as source-level choices. */
function reportedAudioLanguages(candidate: RawStreamCandidate): string[] {
  return [...new Set([
    ...(candidate.reportedAudioLangs ?? []),
    ...(candidate.claimedAudioLangs ?? []),
    ...(candidate.claimedAudioLang ? [candidate.claimedAudioLang] : []),
  ].map(language => normalizeLang(language).code)
    .filter(language => language !== 'und' && language !== 'mul'))];
}

/** Keep manifest-proven multilingual streams, diverse generic fallbacks, and
 * separately labelled language streams (not claimed as multi-audio).
 * A manifest/child check is evidence of reachability, not proof of full playback. */
export function selectPlaybackCandidates(
  entries: CandidateEntry[],
  preferredLang?: string,
  /**
   * Optional correctness tier per URL, lower is better.
   *
   * Exists because "alive" only says the bytes arrived, not that they are the
   * right video. A lane whose runtime this request measured and matched must
   * outrank one whose runtime could not be measured at all — otherwise a
   * 2-minute trailer that answered fast beats the episode, and the winner is
   * decided by network jitter. Before this, a probe that timed out under load
   * put an unmeasured clip in the same tier as a verified episode, and the
   * latency tiebreak then picked whichever had the shorter RTT that second.
   */
  rankHint?: (url: string) => number,
): CandidateEntry[] {
  const unique = new Set<string>();
  const multi: CandidateEntry[] = [];
  const unverifiedMulti: CandidateEntry[] = [];
  const single: (CandidateEntry & { alive: boolean; latency: number; host: string; order: number; tier: number })[] = [];
  for (const entry of entries) {
    const c = entry.candidate;
    if (unique.has(c.url)) continue;
    unique.add(c.url);
    // One helper answers "what do we know about this lane", preferring what
    // this request measured over what an earlier one remembered. With payload
    // caching off nothing is remembered, and ranking must still work.
    const evidence = candidateEvidence(c);
    if (evidence?.confirmedDead) continue;
    // Only language codes parsed from this stream's measured manifest/media
    // evidence can enter the response. Adapter fields remain discovery hints.
    const langs = [...new Set((evidence?.discoveredAudioLangs ?? [])
      .map(lang => normalizeLang(lang).code)
      .filter(lang => lang !== 'und' && lang !== 'mul'))];
    const measuredMulti = langs.length > 1;
    // Keep provider claims separately when the manifest has not identified a
    // language. The player can expose them as source-level choices without
    // pretending they were measured native tracks. A measured language set
    // always replaces contradictory claims.
    const reportedAudioLangs = langs.length === 0 ? reportedAudioLanguages(c) : undefined;
    if (measuredMulti) {
      const measuredCandidate = {
        ...c,
        multiAudio: true,
        availableAudioLangs: langs.length ? langs : undefined,
        audioLang: undefined,
        claimedAudioLang: undefined,
        claimedAudioLangs: undefined,
        reportedAudioLangs: undefined,
        qualityLadder: evidence?.qualityLadder?.length ? [...evidence.qualityLadder] : undefined,
        qualityOptions: evidence?.qualityOptions,
        audioLabel: undefined,
        audioLayoutHint: undefined,
      };
      const entryWithEvidence = { adapter: entry.adapter, candidate: measuredCandidate };
      if (evidence?.alive) multi.push(entryWithEvidence);
      else unverifiedMulti.push(entryWithEvidence);
      continue;
    }

    // A source claim never becomes measured audio or a native in-manifest
    // track. If no language was measured, keep the normalized report as a
    // source-level choice that can participate in language ranking/search.
    let host = '';
    try { host = new URL(c.url).hostname.toLowerCase(); } catch { continue; }
    const singleLang = langs.length === 1 ? langs[0] : undefined;
    single.push({
      adapter: entry.adapter,
      candidate: {
        ...c,
        multiAudio: false,
        availableAudioLangs: singleLang ? [singleLang] : undefined,
        audioLang: singleLang ?? (evidence?.discoveredAudioLangs !== undefined ? 'und' : undefined),
        claimedAudioLang: undefined,
        claimedAudioLangs: undefined,
        reportedAudioLangs,
        qualityLadder: evidence?.qualityLadder?.length ? [...evidence.qualityLadder] : undefined,
        qualityOptions: evidence?.qualityOptions,
        audioLabel: undefined,
        audioLayoutHint: undefined,
      },
      alive: !!evidence?.alive,
      latency: evidence?.rttMs ?? c.latencyMs ?? Number.POSITIVE_INFINITY,
      host,
      order: single.length,
      tier: rankHint ? rankHint(c.url) : 0,
    });
  }
  const preferred = preferredLang ? normalizeLang(preferredLang).code : null;
  const priorityOption = (entry: CandidateEntry): PlaybackPriorityOption => ({
    ...entry.candidate,
    sourceId: entry.adapter.id,
  });
  // Correctness and liveness precede presentation priority. With a selected
  // language, a measured multi-language ladder ranks first, a selected-language
  // ladder second, and measured multi-language without a ladder third; fixed
  // quality and unmatched language layouts remain lower-priority choices.
  single.sort((a, b) =>
    Number(b.alive) - Number(a.alive) ||
    a.tier - b.tier ||
    comparePlaybackOptionPriority(priorityOption(a), priorityOption(b), preferred) ||
    a.latency - b.latency ||
    a.order - b.order,
  );
  const ordinarySingle = single.filter(item => !item.candidate.audioVariant);
  const ordered: typeof single = [];
  const orderedSet = new Set<typeof single[number]>();
  const hosts = new Set<string>();
  // A verified candidate always beats an unknown one. Within each confidence
  // class, independent hosts come first — but nothing is thrown away for being
  // on a host that already answered: max coverage, ordered by confidence.
  for (const alive of [true, false]) {
    const tier = ordinarySingle.filter(item => item.alive === alive);
    for (const item of tier) {
      if (hosts.has(item.host)) continue;
      ordered.push(item); orderedSet.add(item); hosts.add(item.host);
    }
    for (const item of tier) {
      if (!orderedSet.has(item)) { ordered.push(item); orderedSet.add(item); }
    }
  }
  // Reserve one ordinary option for every contributing adapter, plus one for
  // every contributing Nxsha lane, before a prolific early source fills the
  // response ceiling. Multi-audio candidates above already satisfy these
  // obligations; a merged Nxsha URL may satisfy multiple lane obligations.
  const selected: typeof single = [];
  const selectedItems = new Set<typeof single[number]>();
  const coverageTokensOf = (item: { adapter: SourceAdapter; candidate: RawStreamCandidate }) => [
    `source:${item.adapter.id}`,
    ...(item.adapter.id === 'source-3'
      ? (item.candidate.diagnosticLanes ?? (item.candidate.diagnosticLane ? [item.candidate.diagnosticLane] : []))
        .map(lane => `nxsha-lane:${lane}`)
      : []),
  ];
  const covered = new Set<string>();
  for (const item of [...multi, ...unverifiedMulti]) {
    for (const token of coverageTokensOf(item)) covered.add(token);
  }
  const deferred: typeof single = [];
  for (const item of ordered) {
    const missing = coverageTokensOf(item).filter(token => !covered.has(token));
    if (!missing.length) {
      deferred.push(item);
      continue;
    }
    for (const token of missing) covered.add(token);
    selected.push(item);
    selectedItems.add(item);
    if (selected.length >= MAX_LISTED_SOURCES) break;
  }
  // Fill remaining places with deferred candidates in their original order.
  for (const item of [...deferred, ...ordered]) {
    if (selected.length >= MAX_LISTED_SOURCES) break;
    if (selectedItems.has(item)) continue;
    selected.push(item);
    selectedItems.add(item);
  }
  // Preserve individually labelled dubs like the older working build. They
  // remain separate streams, never synthetic tracks in a multi-audio manifest.
  const languages = new Set(selected.map(item => normalizeLang(singleAudioLanguage(item.candidate)).code).filter(lang => lang !== 'und'));
  let dubsAdded = 0;
  for (const item of ordinarySingle) {
    if (!item.alive || selected.includes(item)) continue;
    const lang = normalizeLang(singleAudioLanguage(item.candidate)).code;
    if (lang === 'und' || languages.has(lang)) continue;
    selected.push(item); languages.add(lang);
    if (++dubsAdded >= MAX_SEPARATE_DUBS) break;
  }
  // Variant-labelled streams remain independent source choices, not synthetic
  // audio tracks. Their source-mode label does not rank or select a language.
  const separateVariants = single.filter(item => !!item.candidate.audioVariant);
  // Emit one consistent ranking across the verified multilingual set, ordinary
  // source versions, and unverified fallbacks. Provider reports remain source
  // choices; they never become measured multi-audio or quality-ladder evidence.
  const finalEntries = [...multi, ...selected, ...unverifiedMulti, ...separateVariants];
  const stableOrder = new Map(finalEntries.map((entry, index) => [entry, index]));
  const evidenceOf = (entry: CandidateEntry) => candidateEvidence(entry.candidate);
  const correctnessTier = (entry: CandidateEntry) => rankHint?.(entry.candidate.url) ?? 0;
  const latencyOf = (entry: CandidateEntry) =>
    evidenceOf(entry)?.rttMs ?? entry.candidate.latencyMs ?? Number.POSITIVE_INFINITY;
  finalEntries.sort((a, b) =>
    Number(!evidenceOf(a)?.alive) - Number(!evidenceOf(b)?.alive) ||
    correctnessTier(a) - correctnessTier(b) ||
    comparePlaybackOptionPriority(priorityOption(a), priorityOption(b), preferred) ||
    latencyOf(a) - latencyOf(b) ||
    (stableOrder.get(a) ?? 0) - (stableOrder.get(b) ?? 0),
  );
  return move480pOnlyOptionsBelowSourceOne(finalEntries, priorityOption)
    .map(({ adapter, candidate }) => ({ adapter, candidate }));
}
