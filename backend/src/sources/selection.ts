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

function singleAudioLanguage(candidate: RawStreamCandidate): string {
  const verified = candidate.audioLang;
  if (verified && normalizeLang(verified).code !== 'und') return verified;
  return candidate.claimedAudioLang || verified || 'und';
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
    // Manifest truth about the audio layout beats provider metadata: a measured
    // single-language probe means single-language, however the source labelled
    // itself. Only when nothing was measured may the provider claim stand.
    const measuredLangs = evidence?.discoveredAudioLangs;
    const providerLangs = c.availableAudioLangs ?? [];
    const providerClaims = [...new Set([
      ...(c.claimedAudioLangs ?? []),
      ...providerLangs,
    ].map(lang => normalizeLang(lang).code).filter(lang => lang !== 'und'))];
    const langs = measuredLangs !== undefined
      ? [...new Set(measuredLangs)]
      : evidence?.alive
        ? []
        : [...new Set(providerLangs)];
    if (measuredLangs !== undefined && langs.length > 1) {
      const measuredMulti = {
        adapter: entry.adapter,
        candidate: {
          ...c,
          multiAudio: true,
          availableAudioLangs: langs,
          audioLang: undefined,
          claimedAudioLang: undefined,
          claimedAudioLangs: undefined,
          audioLabel: undefined,
        },
      };
      if (evidence?.alive) multi.push(measuredMulti);
      else unverifiedMulti.push(measuredMulti);
      continue;
    }
    // Never promote upstream metadata, a timed-out probe, or multiple copies of
    // the same language into a supposedly multilingual source.
    let host = '';
    try { host = new URL(c.url).hostname.toLowerCase(); } catch { continue; }
    // A provider multi-audio flag that no measurement backs never survives into
    // the response as a selectable layout: that false promise makes a language
    // switch look available while the audio never changes. Explicit language
    // names can survive separately as display-only `claimedAudioLangs`.
    const keepProviderClaims = measuredLangs === undefined || langs.length === 0;
    single.push({
      adapter: entry.adapter,
      candidate: {
        ...c,
        multiAudio: false,
        availableAudioLangs: langs.length === 1 ? langs : undefined,
        claimedAudioLangs: keepProviderClaims && providerClaims.length ? providerClaims : undefined,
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
        [...(item.candidate.availableAudioLangs ?? []), ...(item.candidate.claimedAudioLangs ?? [])].some(lang =>
          normalizeLang(lang).code.split('-')[0] === preferredBase);
    }
    matchCache.set(item, value);
    return value;
  };
  const variantOrder: ('sub' | 'dub')[] = preferred.split('-')[0] === 'en' ? ['dub', 'sub'] : ['sub', 'dub'];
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
  // Variant-labelled streams are separate lanes, not manufactured manifest
  // audio. Preserve all sources' verified and unproven variants, not just one
  // sub/dub pair across the whole board. Never reinstate confirmed-dead lanes.
  const animeVariants: typeof single = [];
  for (const alive of [true, false]) for (const variant of variantOrder) {
    for (const item of single) {
      if (item.alive !== alive || item.candidate.audioVariant !== variant) continue;
      if (animeVariants.length >= MAX_LISTED_SOURCES) break;
      animeVariants.push(item);
    }
  }
  // A parsed HLS master is enough to describe its tracks, even if a child
  // playlist timed out. Keep those options after verified lanes and never let
  // them displace a playable source; the registry marks them animeUnverified.
  return [...multi,...selected,...unverifiedMulti,...animeVariants].map(({adapter,candidate})=>({adapter,candidate}));
}
