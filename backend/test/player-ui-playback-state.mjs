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
  external: ['hls.js', 'dashjs', '@jellyfin/libass-wasm'],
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

// A source's measured language and a pending preference are not the active
// audio track. Keep the playback chrome neutral until the engine confirms one;
// clean language choices remain available in the picker.
let audioState = { audioId: null, audioLang: null, preferredAudioLang: 'hi', source: 'active' };
let audioTracks = [];
const audioAttributes = new Map();
const quickButton = {
  dataset: {},
  setAttribute(name, value) { audioAttributes.set(name, value); },
};
const currentLabel = { textContent: '', dataset: {} };
const labelUi = Object.create(PlayerUI.prototype);
Object.assign(labelUi, {
  player: {
    getState: () => audioState,
    getAudioTracks: () => audioTracks,
    getSources: () => [{ id: 'active', audioLang: 'hi' }],
  },
  audioQuickBtn: quickButton,
  audioCurrentLabel: currentLabel,
  syncAudioStartPicker() {},
});
labelUi.syncAudioQuickLabel();
assert.equal(currentLabel.textContent, 'Audio',
  'the current playback label stays neutral until an engine track is confirmed');
assert.equal(quickButton.dataset.langKnown, 'false');
assert.equal(audioAttributes.get('aria-label'), 'Open audio selector');

audioTracks = [{
  id: 'source:hi', kind: 'source', lang: 'hi', label: 'Hindi', reported: true,
}];
labelUi.syncAudioQuickLabel();
assert.equal(currentLabel.textContent, 'Audio',
  'a provider hint does not change the current playback label');
assert.equal(quickButton.dataset.langKnown, 'false',
  'a provider report does not mark the audible language as known');
assert.doesNotMatch(currentLabel.textContent, /reported/i,
  'production playback chrome does not expose provenance jargon');

audioTracks = [{ id: 'native:1', kind: 'native', lang: 'hi', label: 'Hindi' }];
audioState = { audioId: 'native:1', audioLang: 'hi', preferredAudioLang: 'hi', source: 'active' };
labelUi.syncAudioQuickLabel();
assert.equal(currentLabel.textContent, 'Hindi', 'the label updates once the active engine track is confirmed');
assert.equal(quickButton.dataset.langKnown, 'true');

console.log('✓ Playback controls follow live media state, and audio labels require a confirmed track.');
