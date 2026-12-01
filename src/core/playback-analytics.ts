/**
 * Classify only terminal playback/resolution errors for Roxy analytics.
 * UI gestures and browser play() rejections (for example `play-failed` when
 * the viewer taps before a stream is attached) are not playback failures.
 */
export function shouldReportPlaybackFailure(code: unknown, sourceAttempted: boolean): boolean {
  if (typeof code !== 'string') return false;
  if (code === 'no-sources' || code.startsWith('resolve-')) return true;
  return code === 'all-sources-failed' && sourceAttempted;
}
