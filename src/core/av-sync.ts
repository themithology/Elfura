// A/V resync policy: after a decoder wedge (video frames freeze while the
// media clock — and therefore the audio — keeps advancing) the presented frame
// can lag the clock indefinitely; the viewer only recovers by manually
// seeking. This module decides, from pure inputs, when an automatic tiny
// seek is justified. Kept dependency-free so the policy is unit-testable.

export interface AvResyncState {
  /** Media clock of the <video> element (shared with the audio renderer). */
  currentTime: number;
  /** Media time of the last frame the browser actually presented, if any. */
  lastFrameMediaTime: number | null;
  /** Wall-clock ms when that frame was presented. */
  lastFrameAtMs: number | null;
  nowMs: number;
  paused: boolean;
  ended: boolean;
  /** True while the element reports a real buffer stall (watchdog's domain). */
  buffering: boolean;
  seeking: boolean;
  /** Background tabs throttle frame callbacks; never resync while hidden. */
  hidden: boolean;
  lastResyncAtMs: number;
  lastSeekAtMs: number;
}

/** A presented frame this old, with the clock still moving, is a frozen decoder. */
export const AV_FRAME_STALL_MS = 2_500;
/** Presented frames lagging the clock by this much are visibly out of sync. */
export const AV_LAG_RESYNC_SEC = 0.7;
/** Never pulse-seek more often than this. */
export const AV_RESYNC_COOLDOWN_MS = 4_000;
/** Leave the viewer's own seek alone for this long afterwards. */
export const AV_SEEK_GRACE_MS = 1_500;
/** The clock must be this far past the last presented frame to count as motion. */
export const AV_CLOCK_ADVANCED_SEC = 0.3;

/**
 * True when a tiny recovery seek should flush the decoder queue so the
 * presented video catches up with the (already advancing) media clock.
 */
export function evaluateAvResync(state: AvResyncState): boolean {
  if (state.paused || state.ended || state.buffering || state.seeking || state.hidden) return false;
  if (!Number.isFinite(state.currentTime) || state.currentTime <= 0) return false;
  if (state.nowMs - state.lastResyncAtMs < AV_RESYNC_COOLDOWN_MS) return false;
  if (state.nowMs - state.lastSeekAtMs < AV_SEEK_GRACE_MS) return false;
  if (state.lastFrameMediaTime === null || state.lastFrameAtMs === null) return false;

  const clockAhead = state.currentTime - state.lastFrameMediaTime >= AV_LAG_RESYNC_SEC;
  const framesFrozen =
    state.nowMs - state.lastFrameAtMs >= AV_FRAME_STALL_MS &&
    state.currentTime - state.lastFrameMediaTime >= AV_CLOCK_ADVANCED_SEC;
  return clockAhead || framesFrozen;
}
