// Keep fullscreen discoverable on compact iPhone layouts, including Safari's
// native video fullscreen API when element fullscreen is unavailable.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const buildModule = async (entry) => {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    external: ['hls.js', 'dashjs', '@jellyfin/libass-wasm'],
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
};

const [{ ElfuraPlayer }, { PlayerUI }] = await Promise.all([
  buildModule('src/core/player.ts'),
  buildModule('src/ui/controls.ts'),
]);
const originalDocument = globalThis.document;

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    dispatch(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
  };
}

function makePlayer({ elementFullscreen = false, webkitFullscreen = false, fullscreenEnabled = true } = {}) {
  const document = Object.assign(eventTarget(), {
    fullscreenElement: null,
    fullscreenEnabled,
    async exitFullscreen() {
      this.fullscreenElement = null;
      this.dispatch('fullscreenchange');
    },
  });
  globalThis.document = document;

  const shell = { dataset: {} };
  if (elementFullscreen) {
    shell.requestFullscreen = async function requestFullscreen() {
      document.fullscreenElement = shell;
      document.dispatch('fullscreenchange');
    };
  }

  const video = Object.assign(eventTarget(), {
    paused: true,
    ended: false,
    currentTime: 0,
    duration: Number.NaN,
    buffered: { length: 0 },
    volume: 1,
    playbackRate: 1,
    webkitDisplayingFullscreen: false,
  });
  if (webkitFullscreen) {
    video.webkitEnterFullscreen = function webkitEnterFullscreen() {
      this.webkitDisplayingFullscreen = true;
      this.dispatch('webkitbeginfullscreen');
    };
    video.webkitExitFullscreen = function webkitExitFullscreen() {
      this.webkitDisplayingFullscreen = false;
      this.dispatch('webkitendfullscreen');
    };
  }

  const events = [];
  const player = Object.create(ElfuraPlayer.prototype);
  Object.assign(player, {
    video,
    shell,
    externalAudio: { muted: false },
    qualityMode: 'auto',
    effectiveHeight: 0,
    currentAudio: null,
    currentSubtitle: null,
    renderer: null,
    input: { config: {} },
    zoomMode: 'fit',
    audioBoostPct: 100,
    subtitleOffsetSec: 0,
    nativeVideoFullscreen: false,
    emit(name, payload) { events.push({ name, payload }); },
    lockLandscapeOrientation() {},
    unlockLandscapeOrientation() {},
  });
  player.bindMediaEvents();
  return { player, document, events };
}

function syncUiCapabilities(player) {
  const ui = Object.create(PlayerUI.prototype);
  Object.assign(ui, {
    player,
    pipBtn: { hidden: false },
    fsBtn: { hidden: true },
    qualityTopBtn: { hidden: true },
    audioQuickBtn: { hidden: true },
    subtitleQuickBtn: { hidden: true },
    endsAtBtn: { hidden: false },
    back10: { hidden: false },
    fwd10: { hidden: false },
    syncAudioQuickLabel() {},
    syncSubtitleQuickLabel() {},
    syncQualityBadge() {},
    syncSourceToggle() {},
    syncVolume() {},
  });
  ui.syncCapabilities();
  return ui;
}

try {
  // Desktop and modern iOS use the standard shell API.
  {
    const { player, document } = makePlayer({ elementFullscreen: true });
    assert.equal(player.getState().canFullscreen, true);
    assert.equal(syncUiCapabilities(player).fsBtn.hidden, false);
    await player.fullscreen(true);
    assert.equal(document.fullscreenElement, player.shell);
    assert.equal(player.getState().fullscreen, true);
    await player.fullscreen(false);
    assert.equal(document.fullscreenElement, null);
    assert.equal(player.getState().fullscreen, false);
  }

  // Older iPhone Safari lacks shell.requestFullscreen but supports native video
  // fullscreen. Capability sync must keep the button visible and its state must
  // follow WebKit's begin/end events so the same button can exit fullscreen.
  {
    const { player, document, events } = makePlayer({
      elementFullscreen: false,
      webkitFullscreen: true,
      fullscreenEnabled: false,
    });
    assert.equal(player.getState().canFullscreen, true, 'native iOS video fullscreen counts as a capability');
    assert.equal(syncUiCapabilities(player).fsBtn.hidden, false, 'compact iPhone UI must not hide fullscreen');
    await player.fullscreen(true);
    assert.equal(player.getState().fullscreen, true);
    assert.equal(events.some((event) => event.name === 'fullscreen' && event.payload.on === true), true);
    await player.fullscreen(false);
    assert.equal(player.getState().fullscreen, false);
    assert.equal(events.some((event) => event.name === 'fullscreen' && event.payload.on === false), true);
    assert.equal(document.fullscreenElement, null, 'native video fullscreen does not use document.fullscreenElement');
  }

  // A method stub is not enough when fullscreen is explicitly disabled by the
  // document's permissions policy, and there is no native-video fallback.
  {
    const { player } = makePlayer({ elementFullscreen: true, fullscreenEnabled: false });
    assert.equal(player.getState().canFullscreen, false);
    assert.equal(syncUiCapabilities(player).fsBtn.hidden, true);
  }

  const controls = readFileSync(new URL('../../src/ui/controls.ts', import.meta.url), 'utf8');
  assert.equal(
    controls.match(/fullscreen\(!this\.player\.getState\(\)\.fullscreen\)/g)?.length,
    3,
    'the button, mouse gesture, and keyboard shortcut must all toggle native fullscreen state',
  );
  assert.match(
    controls,
    /barEnd\.append\([\s\S]*?this\.settingsBtn,\s*this\.fsBtn,\s*\)/,
    'fullscreen remains the final, far-right action in its established position',
  );

  const styles = readFileSync(new URL('../../src/ui/styles.css', import.meta.url), 'utf8');
  assert.ok(
    styles.includes('.elf-bar-end > .elf-btn:not(.elf-episodes-btn):not(.elf-audio-quick):not(.elf-fs-btn) { display: none; }'),
    'the compact mobile hide rule must keep fullscreen exempt',
  );
  const priorityRule = styles.slice(styles.lastIndexOf('/* Prioritize fullscreen on phone-sized players'));
  assert.match(priorityRule, /@container elf-player \(max-width: 420px\)/);
  assert.match(priorityRule, /\.elf-bar-end > \.elf-settings-trigger \{[\s\S]*?flex: 0 0 30px;[\s\S]*?width: 30px;/);
  assert.match(priorityRule, /\.elf-bar-end > \.elf-fs-btn \{[\s\S]*?flex: 0 0 40px;[\s\S]*?width: 40px;/);
  assert.doesNotMatch(priorityRule, /\.elf-fs-btn\s*\{[^}]*display:\s*none/);
  assert.doesNotMatch(priorityRule, /order:/, 'compact CSS must not reorder fullscreen');
  assert.doesNotMatch(priorityRule, /\.elf-settings-trigger\s*\{[^}]*display:\s*none/);

  console.log('✓ Fullscreen stays prioritized in compact layouts and works through iOS native video fullscreen.');
} finally {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
}
