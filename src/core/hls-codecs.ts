const HEVC_CODEC = /^(?:hvc1|hev1)(?:\.|$)/i;
const VIDEO_CODEC = /^(?:avc1|avc2|avc3|avc4|avcp|av01|dav1|drac|dva1|dvav|dvh1|dvhe|encv|hev1|hvc1|mjp2|mp4v|mvc[1-4]|resv|rv60|s263|svc[12]|vc-1|vp08|vp09)(?:\.|$)/i;
const AUDIO_CODEC = /^(?:a3ds|ac-3|ac-4|alac|alaw|dra1|dts[+\-cehl]|ec-3|enca|fLaC|flac|g719|g726|m4ae|mha[12]|mhm[12]|mlpa|mp4a|Opus|opus|raw\s|samr|sawb|sawp|sevc|sqcp|ssmv|twos|ulaw)(?:\.|$)/i;
const SAFE_CODEC = /^[a-z0-9._+\-]{1,96}$/i;

function splitCodecSet(rawCodecs: string): string[] {
  return rawCodecs.split(',').map(codec => codec.trim()).filter(Boolean);
}

/**
 * HLS.js asks MediaSource about each video and audio codec separately. Return
 * those exact MIME probes for a codec set only when every token is classified.
 * Unknown tokens stay inconclusive rather than being guessed as HEVC/audio.
 */
export function hlsHevcCodecMimeTypes(rawCodecs: string): string[] | null {
  const codecs = splitCodecSet(rawCodecs);
  if (!codecs.length || codecs.some(codec => !SAFE_CODEC.test(codec))) return null;

  const video = codecs.filter(codec => VIDEO_CODEC.test(codec));
  if (!video.length || video.some(codec => !HEVC_CODEC.test(codec))) return null;

  const audio = codecs.filter(codec => AUDIO_CODEC.test(codec));
  if (codecs.length !== video.length + audio.length) return null;

  return [
    ...video.map(codec => `video/mp4;codecs=${codec}`),
    ...audio.map(codec => `audio/mp4;codecs=${codec}`),
  ];
}

/** True only for a fully classified codec set whose video codecs are all HEVC. */
export function hlsCodecSetIsHevcOnly(rawCodecs: string): boolean {
  return hlsHevcCodecMimeTypes(rawCodecs) !== null;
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
    if (!codecs || !hlsHevcCodecMimeTypes(codecs)) return null;
    codecSets.push(splitCodecSet(codecs).join(','));
  }
  return [...new Set(codecSets)];
}

/**
 * A definitive negative requires every advertised variant to be HEVC-only and
 * every variant to contain at least one codec rejected by the active playback
 * engine. The caller supplies MSE probes for hls.js/dash.js and native probes
 * only when it will actually use native playback.
 */
export function hlsHevcDefinitelyUnsupported(
  master: string,
  supports: (mime: string) => boolean,
): boolean {
  const sets = hlsHevcCodecSets(master);
  if (!sets) return false;
  try {
    return sets.every(codecs => {
      const mimes = hlsHevcCodecMimeTypes(codecs);
      return !!mimes && mimes.some(mime => !supports(mime));
    });
  } catch {
    // Capability APIs may be absent or throw; an unknown is not a rejection.
    return false;
  }
}
