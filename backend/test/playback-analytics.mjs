import assert from 'node:assert/strict';
import { shouldReportPlaybackFailure } from '../../src/core/playback-analytics.ts';

assert.equal(shouldReportPlaybackFailure('play-failed', false), false,
  'a play-button request rejected before a source is attached is not a playback failure');
assert.equal(shouldReportPlaybackFailure('play-failed', true), false,
  'a browser play() rejection is not the same as an exhausted stream');
assert.equal(shouldReportPlaybackFailure('autoplay:blocked', false), false);
assert.equal(shouldReportPlaybackFailure('fatal', false), false,
  'non-terminal engine errors are not reported as final playback failures');
assert.equal(shouldReportPlaybackFailure('subtitle-load-failed', true), false,
  'a subtitle sidecar failure is not a playback failure');
assert.equal(shouldReportPlaybackFailure('all-sources-failed', false), false,
  'an empty-player button tap cannot produce a counted exhausted-source failure');
assert.equal(shouldReportPlaybackFailure('all-sources-failed', true), true,
  'exhaustion after a source was selected is a real playback failure');
assert.equal(shouldReportPlaybackFailure('no-sources', false), true,
  'an explicit empty resolver result remains a real lookup failure');
assert.equal(shouldReportPlaybackFailure('resolve-503', false), true,
  'an explicit resolver HTTP error remains reportable');
assert.equal(shouldReportPlaybackFailure('resolve-failed', false), true,
  'an exception from the resolver remains reportable');
assert.equal(shouldReportPlaybackFailure(undefined, true), false);

console.log('✓ Playback analytics: button/play() errors are ignored; terminal source and resolver failures are reported.');
