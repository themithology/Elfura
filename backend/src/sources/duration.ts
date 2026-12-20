/**
 * Runtime guard.
 *
 * Some sources happily serve a 40-second intro, a trailer, a 12-minute recap or
 * a double-episode bundle for the requested title. They are "alive" and they
 * play — they are just the wrong video. Comparing the measured playlist runtime
 * with the runtime TMDB reports for this movie/episode can flag a mismatch;
 * metadata and playlist durations are not proof of a wrong video.
 *
 * Tolerance: ±20 minutes for a movie, ±10 minutes for one TV episode. Provider
 * episode cuts can differ from TMDB runtime by several minutes (the live Castle
 * Game of Thrones S1E1 probe measured 53m08s against TMDB's 62m). The wider
 * episode window still rejects clips and double episodes. Short content (< 10
 * minutes) gets its own runtime as the window so a genuine short is not rejected.
 */

export const DURATION_TOLERANCE_SEC = { movie: 20 * 60, tv: 10 * 60 } as const;

export function durationToleranceSec(type: 'movie' | 'tv', expectedSec: number | null | undefined): number {
  const base = DURATION_TOLERANCE_SEC[type] ?? DURATION_TOLERANCE_SEC.movie;
  if (!expectedSec || expectedSec <= 0) return base;
  // Short content must not inherit a ±20 min window: half its own runtime, with
  // a 1-minute floor, keeps a 4-minute short judged on a 4-minute scale.
  if (expectedSec < 600) return Math.max(60, Math.round(expectedSec / 2));
  return base;
}

/**
 * `true` means "keep it". An unmeasurable stream (live, MP4, playlist without
 * `#EXT-X-ENDLIST`) or an unknown expected runtime always fits. A mismatch is
 * only a heuristic; it cannot prove which video the stream actually contains.
 */
export function durationFits(
  measuredSec: number | null | undefined,
  expectedSec: number | null | undefined,
  toleranceSec: number,
): boolean {
  if (!expectedSec || expectedSec <= 0) return true;
  if (!measuredSec || measuredSec <= 0) return true;
  return Math.abs(measuredSec - expectedSec) <= toleranceSec;
}
