// A source replacement can deliver media events out of order. Keep the custom
// transport icon and shell state synchronized to the actual media element.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/ui/controls.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  external: ['hls.js', 'dashjs'],
});
const { PlayerUI } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`,
);

const shell = { dataset: { playing: 'false', paused: 'true' } };
const video = { paused: false, ended: false, currentTime: 12 };
const attributes = new Map();
const playButton = {
  innerHTML: '',
  setAttribute(name, value) { attributes.set(name, value); },
};
const audioStartPicker = { dataset: {}, setAttribute() {} };
const effects = { start: 0, pause: 0, flash: 0 };
const ui = Object.create(PlayerUI.prototype);
Object.assign(ui, {
  player: { video, shell, getAudioTracks: () => [] },
  playBtn: playButton,
  audioStartPicker,
  hasStartedPlayback: true,
  locked: true,
  flashIcon() { effects.flash += 1; },
  scheduleHide() { effects.start += 1; },
  showRatingIntroIfReady() { effects.start += 1; },
  stopHold2x() { effects.pause += 1; },
  hideRatingIntro() { effects.pause += 1; },
});

ui.handleVideoPlay();
assert.equal(shell.dataset.playing, 'true');
assert.equal(shell.dataset.paused, 'false');
assert.equal(attributes.get('aria-label'), 'Pause');
const effectsAfterRealPlay = { ...effects };

// A late pause event from the outgoing engine must not leave a Play icon over
// a video that is currently running.
ui.handleVideoPause();
assert.equal(shell.dataset.playing, 'true', 'stale pause events follow video.paused, not their event name');
assert.equal(shell.dataset.paused, 'false');
assert.equal(attributes.get('aria-label'), 'Pause');
assert.deepEqual(effects, effectsAfterRealPlay, 'stale pause events do not run pause-screen side effects');

// Conversely, an old play event must not claim playback while a new source is
// still paused or buffering.
video.paused = true;
ui.handleVideoPlay();
assert.equal(shell.dataset.playing, 'false');
assert.equal(shell.dataset.paused, 'true');
assert.equal(attributes.get('aria-label'), 'Play');
assert.deepEqual(effects, effectsAfterRealPlay, 'stale play events do not run play-screen side effects');

ui.handleVideoPause();
assert.equal(shell.dataset.playing, 'false');
assert.equal(shell.dataset.paused, 'true');
assert.equal(attributes.get('aria-label'), 'Play');
assert.equal(effects.pause, effectsAfterRealPlay.pause + 2, 'a genuine pause still performs pause side effects');

video.paused = false;
video.ended = true;
ui.syncPlaybackStateFromMedia();
assert.equal(shell.dataset.playing, 'false', 'an ended element is not presented as playing');
assert.equal(attributes.get('aria-label'), 'Play');

console.log('✓ Play/pause controls stay aligned with the active media state across stale source-transition events.');
