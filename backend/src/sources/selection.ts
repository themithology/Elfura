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

function isAudioDiscoveryHint(candidate: RawStreamCandidate): boolean {
  return candidate.audioLayoutHint === 'multi' || candidate.multiAudio === true ||
    candidate.audioLabel === 'Multi-Audio' || (candidate.claimedAudioLangs?.length ?? 0) > 1 ||
    (candidate.availableAudioLangs?.length ?? 0) > 1;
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

function singleAudioLanguage(candidate: RawStreamCandidate): string {
  const verified = candidate.audioLang;
  if (verified && normalizeLang(verified).code !== 'und') return verified;
  return verified || 'und';
}

/** Provider language claims may be shown as reported labels, never as evidence. */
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
    // Keep provider claims only as an explicitly reported display fallback
    // when the manifest has not identified any language. A real measured
    // language set always replaces contradictory claims.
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
        audioLabel: undefined,
        audioLayoutHint: undefined,
      };
      const entryWithEvidence = { adapter: entry.adapter, candidate: measuredCandidate };
      if (evidence?.alive) multi.push(entryWithEvidence);
      else unverifiedMulti.push(entryWithEvidence);
      continue;
    }

    // A source claim never becomes measured audio or a selectable track and
    // never affects language ranking. If no language was measured, keep only a
    // normalized, explicitly reported source-row hint while the lane remains a
    // generic stream for any later manifest inspection.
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
  const preferred = preferredLang ? normalizeLang(preferredLang).code : 'und';
  // Compute once per lane; the old version ran this inside the comparator,
  // paying the normalization work O(n log n) times per resolve.
  const matchCache = new Map<object, boolean>();
  const matches = (item: typeof single[number]) => {
    const hit = matchCache.get(item);
    if (hit !== undefined) return hit;
    let value = false;
    if (preferred !== 'und') {
      const direct = singleAudioLanguage(item.candidate);
      const preferredBase = preferred.split('-')[0];
      value = (!!direct && normalizeLang(direct).code.split('-')[0] === preferredBase) ||
        (item.candidate.availableAudioLangs ?? []).some(lang =>
          normalizeLang(lang).code.split('-')[0] === preferredBase);
    }
    matchCache.set(item, value);
    return value;
  };
  // Correctness before speed: a duration-verified lane outranks an unmeasured
  // one, and latency only decides between lanes of equal standing.
  single.sort((a,b)=>Number(b.alive)-Number(a.alive)||Number(matches(b))-Number(matches(a))||a.tier-b.tier||a.latency-b.latency||a.order-b.order);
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
  // A parsed HLS master can preserve measured language data even when a child
  // playlist timed out. Keep such fallbacks behind fully reachable candidates.
  return [...multi, ...selected, ...unverifiedMulti, ...separateVariants]
    .map(({ adapter, candidate }) => ({ adapter, candidate }));
}
