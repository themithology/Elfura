// Absolute loading cap: a loading episode must never outlive its ceiling,
// even when the attempt pretends to progress forever (fresh pulses, running
// probe, readyState >= 2) and the slow notice claim is already consumed —
// the field-reported "Finding available sources… forever" bug class.
// Runtime TS `private` is ordinary JS at runtime, so the cap field is
// reachable here by design (same harness pattern as player-stall-watchdog).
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
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
);

globalThis.window = { setTimeout, clearTimeout, setInterval, clearInterval };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeUi({ progressing = true } = {}) {
  const ui = Object.create(PlayerUI.prototype);
  const shell = { dataset: {} };
  let cancelled = 0;
  Object.assign(ui, {
    player: {
      shell,
      cancelStartup: () => { cancelled += 1; },
      startupAttemptProgressing: () => progressing,
      startupAttemptAlive: () => progressing,
    },
    loadingScreen: { dataset: {} },
    unavailableScreen: { dataset: {} },
    loadingStatus: { textContent: '' },
    loadingQuote: { textContent: '' },
    loadingQuoteAuthor: { textContent: '' },
    loadingQuoteHistory: new Set(),
    loadingQuoteIndex: 0,
    loadingQuoteSession: 0,
    loadingActive: false,
    slowLoadingActive: false,
    slowNoticeShown: false,
    // DOM-heavy helpers are out of scope for this pin.
    hideAudioStartPicker() {},
    syncStateArtwork() {},
    resolveDisplayMedia() { return null; },
    startDvdBounce() {},
    fetchLoadingQuote: async () => {},
    loadingAbsoluteCapMs: 60,
  });
  return { ui, cancelled: () => cancelled, shell };
}

// 1) Forever-progressing attempt: the cap still cancels the startup.
{
  const { ui, cancelled } = makeUi({ progressing: true });
  ui.showInitialLoading();
  assert.equal(ui.loadingActive, true, 'episode is live');
  await sleep(140);
  assert.equal(cancelled(), 1, 'absolute cap cancels a forever-progressing attempt');
  // The error path is what surfaces the unavailable screen in production:
  // cancelStartup emits all-sources-failed, which PlayerUI maps to it.
  ui.hideInitialLoading();
}

// 2) A healthy episode that ends before the cap is never cancelled.
{
  const { ui, cancelled } = makeUi({ progressing: true });
  ui.showInitialLoading();
  ui.hideInitialLoading(); // playback started / source found
  await sleep(140);
  assert.equal(cancelled(), 0, 'ended episode must not fire the cap');
}

// 3) A non-progressing attempt is likewise bounded by the cap even if the
//    20 s deadline path never gets a chance to run (short test window).
{
  const { ui, cancelled } = makeUi({ progressing: false });
  ui.showInitialLoading();
  await sleep(140);
  assert.equal(cancelled(), 1, 'cap applies regardless of progress signals');
  ui.hideInitialLoading();
}

console.log('loading-absolute-cap: all assertions passed');
