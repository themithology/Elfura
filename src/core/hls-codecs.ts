const HEVC_CODEC = /^(?:hvc1|hev1)(?:\.|$)/i;
const VIDEO_CODEC = /^(?:hvc1|hev1|avc1|avc3|av01|vp08|vp09|dvh1|dvhe)(?:\.|$)/i;

/**
 * True only when every recognized video codec in a codec set is HEVC.
 * Unknown codecs deliberately stay eligible; this is a compatibility hint, not
 * a reason to discard a stream we cannot confidently classify.
 */
export function hlsCodecSetIsHevcOnly(rawCodecs: string): boolean {
  const codecs = rawCodecs.split(',').map(codec => codec.trim()).filter(Boolean);
  if (!codecs.length) return false;
  const video = codecs.filter(codec => VIDEO_CODEC.test(codec));
  return video.length > 0 && video.every(codec => HEVC_CODEC.test(codec));
}

/**
 * Return complete CODECS sets for an HLS master only when every variant is
 * explicitly HEVC-only. Missing, unknown, or mixed codec metadata returns null
 * so the caller preserves the option and lets the media engine decide.
 */
export function hlsHevcCodecSets(master: string): string[] | null {
  if (!master.trimStart().startsWith('#EXTM3U')) return null;
  const variants = master.split(/\r?\n/).filter(line => /^#EXT-X-STREAM-INF\b/i.test(line.trim()));
  if (!variants.length) return null;

  const codecSets: string[] = [];
  for (const line of variants) {
    const match = line.match(/\bCODECS\s*=\s*(?:"([^"]{1,512})"|'([^']{1,512})')/i);
    const codecs = (match?.[1] ?? match?.[2] ?? '').trim();
    if (!codecs || !hlsCodecSetIsHevcOnly(codecs)) return null;
    codecSets.push(codecs.split(',').map(codec => codec.trim()).join(','));
  }
  return [...new Set(codecSets)];
}

/**
 * A definitive negative requires every advertised variant to be HEVC-only and
 * every exact codec set to be rejected by the browser's capability API.
 */
export function hlsHevcDefinitelyUnsupported(
  master: string,
  supports: (mime: string) => boolean,
): boolean {
  const sets = hlsHevcCodecSets(master);
  if (!sets) return false;
  try {
    return sets.every(codecs => !supports(`video/mp4; codecs="${codecs}"`));
  } catch {
    // Capability APIs may be absent or throw; an unknown is not a rejection.
    return false;
  }
}
