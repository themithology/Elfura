import { normalizeLang } from './lang.js';
import { candidateEvidence } from './liveness.js';
import type { RawStreamCandidate, SourceAdapter } from './types.js';

export interface CandidateEntry { adapter: SourceAdapter; candidate: RawStreamCandidate }
/**
 * Coverage first: every adapter that answered contributes its usable lanes, so
 * a title shows as many streams as the sources actually returned. Two is the
 * old value, and it silently hid whole sources: twenty adapters resolved, two
 * streams listed, and the player looked like it had lost most of them.
 * The cap exists only as a sanity bound on the response size.
 */
/**
 * How many stream options one response may list.
 *
 * This is a presentation ceiling, not a safety valve: every lane here has been
 * either verified alive or left unproven rather than disproven, and the player
 * picks from the top. Raising it costs a few KB of JSON and gives the viewer
 * more chances of finding one that plays, which is the whole point — a source
 * dropped here is one they never get to try.
 */
export const MAX_LISTED_SOURCES = 200;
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
    const langs = measuredLangs !== undefined
      ? [...new Set(measuredLangs)]
      : evidence?.alive
        ? []
        : [...new Set(providerLangs)];
    if (measuredLangs !== undefined && langs.length > 1) {
      const measuredMulti = {
        adapter: entry.adapter,
        candidate: { ...c, multiAudio: true, availableAudioLangs: langs, audioLang: undefined, audioLabel: undefined },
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
    // the response: an unproven claim is what makes a language switch look
    // available while the audio never changes.
    single.push({adapter:entry.adapter,candidate:{...c,multiAudio:false,availableAudioLangs:langs.length===1?langs:undefined},
      alive:!!evidence?.alive,latency:evidence?.rttMs ?? c.latencyMs ?? Number.POSITIVE_INFINITY,host,order:single.length,
      tier:rankHint ? rankHint(c.url) : 0});
  }
  const preferred = preferredLang ? normalizeLang(preferredLang).code : 'und';
  const matches = (item: typeof single[number]) => {
    if (preferred === 'und') return false;
    const direct = singleAudioLanguage(item.candidate);
    return (!!direct && normalizeLang(direct).code.split('-')[0] === preferred.split('-')[0]) ||
      (item.candidate.availableAudioLangs ?? []).some(lang =>
        normalizeLang(lang).code.split('-')[0] === preferred.split('-')[0]);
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
  // Reserve one representative from each contributing Nxsha lane before a
  // prolific early lane or another source fills the response ceiling. A merged
  // URL can satisfy several lanes; leftover places remain confidence-ranked.
  const selected: typeof single = [];
  const selectedItems = new Set<typeof single[number]>();
  const coveredNxshaLanes = new Set<string>();
  const lanesOf = (item: { adapter: SourceAdapter; candidate: RawStreamCandidate }) =>
    item.adapter.id === 'source-3'
      ? item.candidate.diagnosticLanes ?? (item.candidate.diagnosticLane ? [item.candidate.diagnosticLane] : [])
      : [];
  for (const item of [...multi, ...unverifiedMulti]) {
    for (const lane of lanesOf(item)) coveredNxshaLanes.add(lane);
  }
  const remainingNxshaLanes = new Set<string>();
  for (const item of ordinarySingle) for (const lane of lanesOf(item)) {
    if (!coveredNxshaLanes.has(lane)) remainingNxshaLanes.add(lane);
  }
  const deferred: typeof single = [];
  for (const item of ordered) {
    const lanes = lanesOf(item);
    if (lanes.length) {
      const missing = lanes.filter(lane => !coveredNxshaLanes.has(lane));
      if (!missing.length) {
        deferred.push(item);
        continue;
      }
      for (const lane of missing) {
        coveredNxshaLanes.add(lane);
        remainingNxshaLanes.delete(lane);
      }
    } else if (selected.length >= MAX_LISTED_SOURCES - remainingNxshaLanes.size) {
      deferred.push(item);
      continue;
    }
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
