// A rejected HTMLMediaElement.play() promise is not a terminal stream error.
// In particular, a stale rejection must never tell an embedding host to skip a
// player whose later play request is already succeeding.
import assert from 'node:assert/strict';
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

const [{ ElfuraPlayer }, { EventBus, PostMessageBridge }] = await Promise.all([
  buildModule('src/core/player.ts'),
  buildModule('src/core/events.ts'),
]);
const originalWindow = globalThis.window;
const parentMessages = [];
const fakeWindow = {
  parent: { postMessage(message, targetOrigin) { parentMessages.push({ message, targetOrigin }); } },
  addEventListener() {},
};
globalThis.window = fakeWindow;

const bus = new EventBus();
const bridge = new PostMessageBridge({
  sessionId: 'play-rejection-fixture',
  targetOrigin: 'https://embed.example',
  enabled: true,
});
bridge.bind(bus, fakeWindow);

function namedError(name) {
  const error = new Error(name);
  error.name = name;
  return error;
}

function makePlayer({ paused, play, loadSeq = 7 }) {
  const emitted = [];
  const player = Object.create(ElfuraPlayer.prototype);
  Object.assign(player, {
    engineLoadSeq: loadSeq,
    destroyed: false,
    video: {
      paused,
      ended: false,
      play,
    },
    emitted,
    emit(name, payload) {
      emitted.push({ name, payload });
      bus.emit(name, payload);
    },
  });
  return player;
}

try {
  // The first play request is rejected after a subsequent request has started
  // playback. This is the reported bug: an obsolete promise must not broadcast
  // `error` while video.paused is already false.
  {
    let rejectPlay;
    let playWasCalledSynchronously = false;
    const player = makePlayer({
      paused: true,
      play() {
        playWasCalledSynchronously = true;
        return new Promise((_resolve, reject) => { rejectPlay = reject; });
      },
    });
    const attempt = player.play();
    assert.equal(playWasCalledSynchronously, true, 'preserve browser user activation');
    player.video.paused = false;
    rejectPlay(namedError('NotAllowedError'));
    await attempt;
    assert.deepEqual(player.emitted, [], 'a rejected request while playback is active is silent');
    assert.equal(parentMessages.length, 0, 'the host must not be told to skip active playback');
  }

  // A normally fulfilled play() request produces no failure signal.
  {
    const player = makePlayer({ paused: false, play: () => Promise.resolve() });
    await player.play();
    assert.deepEqual(player.emitted, [], 'successful playback emits no failure event');
    assert.equal(parentMessages.length, 0);
  }

  // Browser policy blocks while paused: expose a local, non-terminal signal so
  // the player UI can ask the viewer to retry, but do not publish `error`.
  {
    const player = makePlayer({ paused: true, play: () => Promise.reject(namedError('NotAllowedError')) });
    await player.play();
    assert.deepEqual(player.emitted, [{ name: 'playRejected', payload: { reason: 'blocked' } }]);
    assert.equal(parentMessages.length, 0, 'playRejected is local-only, not a host playback failure');
  }

  // Expected interruptions and rejections from a superseded source are silent.
  {
    const interrupted = makePlayer({ paused: true, play: () => Promise.reject(namedError('AbortError')) });
    await interrupted.play();
    assert.deepEqual(interrupted.emitted, []);

    let rejectPlay;
    const stale = makePlayer({
      paused: true,
      play: () => new Promise((_resolve, reject) => { rejectPlay = reject; }),
    });
    const attempt = stale.play();
    stale.engineLoadSeq++;
    rejectPlay(namedError('NotAllowedError'));
    await attempt;
    assert.deepEqual(stale.emitted, [], 'a rejection from an old source is ignored');
  }

  // Real terminal playback errors remain bridged, proving the fix does not hide
  // exhausted-source failures from host integrations.
  bus.emit('error', { code: 'all-sources-failed' });
  assert.equal(parentMessages.length, 1);
  assert.equal(parentMessages[0].message.name, 'error');
  assert.equal(parentMessages[0].message.data.code, 'all-sources-failed');

  console.log('✓ Rejected play promises are non-fatal: active playback, aborts, and stale loads cannot emit or bridge a playback error.');
} finally {
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
}
