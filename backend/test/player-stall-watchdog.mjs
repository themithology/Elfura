// Stall watchdog: after a source/language/quality switch delivers some bytes
// and then wedges, `waiting` must arm a bounded recovery timer — previously
// the startup watchdog died on `loadeddata` and nothing ever recovered, which
// is the field-reported "infinite buffering after switching" bug.
// Runtime TS `private` is ordinary JS at runtime, so the timer methods are
// reachable here by design.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const result = await build({
  entryPoints: ['src/core/player.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  external: ['hls.js', 'dashjs', '@jellyfin/libass-wasm'],
});
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);
const { ElfuraPlayer } = mod;

globalThis.window = { setTimeout, clearTimeout, setInterval, clearInterval };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makePlayer() {
  const listeners = new Map();
  const video = {
    currentTime: 10,
    duration: 600,
    paused: false,
    ended: false,
    readyState: 4,
    muted: false,
    volume: 1,
    playbackRate: 1,
    addEventListener(evt, fn) {
      const s = listeners.get(evt) ?? new Set();
      s.add(fn);
      listeners.set(evt, s);
    },
    removeEventListener(evt, fn) { listeners.get(evt)?.delete(fn); },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) ?? []) fn(event);
    },
    canPlayType: () => 'maybe',
    async play() { this.paused = false; },
    pause() { this.paused = true; },
  };
  const player = Object.create(ElfuraPlayer.prototype);
  Object.assign(player, {
    destroyed: false,
    activeProbe: null,
    engineLoadSeq: 1,
    attemptPulseAt: 0,
    lastPlayingAt: Date.now(), // these cases model a player that has already played
    shell: { dataset: { buffering: 'true' } },
    video,
    sources: [
      { id: 'a:1', sourceId: 'a', label: 'A', type: 'hls', url: 'http://x/a.m3u8' },
      { id: 'b:1', sourceId: 'b', label: 'B', type: 'hls', url: 'http://x/b.m3u8' },
    ],
    currentSource: { id: 'a:1', sourceId: 'a', label: 'A', type: 'hls', url: 'http://x/a.m3u8' },
    failoverCalls: 0,
    failover() { this.failoverCalls += 1; },
  });
  return { player, video };
}

// ── 0. Repeatedly stall-prone sources get a shorter post-playback budget ──
{
  const { player } = makePlayer();
  player.sourceBufferingHistory = new Map([['a', {
    stallCount: 3, totalStallMs: 18_000, updatedAt: Date.now(),
  }]]);
  assert.equal(player.stallWatchdogEpisodeMs(), 12_000,
    'verified repeated stalls cap the next buffering episode at 12 seconds');
  assert.equal(player.stallWatchdogInterval(), 5_000,
    'known-prone sources are checked frequently enough to honor the shorter cap');
  player.sourceBufferingHistory = new Map([['a', {
    stallCount: 1, totalStallMs: 3_000, updatedAt: Date.now(),
  }]]);
  assert.equal(player.stallWatchdogEpisodeMs(), 45_000,
    'one brief stall retains the patient recovery budget');
}

// ── 1. A wedged post-switch stall failovers after the startup budget ──────
{
  const { player } = makePlayer();
  player.shell.dataset.buffering = 'true';
  player.attemptPulseAt = 0; // no recent bytes
  player.stallWatchdogMs = 600; // test seam
  player.armStallWatchdog();
  await sleep(750);
  assert.equal(player.failoverCalls, 1, 'a stalled, byte-silent player failovers instead of spinning forever');
  assert.equal(player.stallWatchdogTimer, null, 'timer consumed');
}

// ── 2. Resuming playback disarms the watchdog (no spurious failover) ──────
{
  const { player } = makePlayer();
  player.shell.dataset.buffering = 'true';
  player.armStallWatchdog();
  player.shell.dataset.buffering = 'false';
  player.clearStallWatchdog();
  player.stallWatchdogDeadline = 0;
  player.stallWatchdogMs = 600;
  await sleep(750);
  assert.equal(player.failoverCalls, 0, 'a recovered stall never failovers');
}

// ── 3. A fresh byte pulse re-arms inside the deadline (slow ≠ dead) ───────
{
  const { player } = makePlayer();
  player.shell.dataset.buffering = 'true';
  // Simulate a genuinely trickling lane: bytes keep arriving (fragment loads
  // refresh attemptPulseAt in the real player).
  const trickle = setInterval(() => { player.attemptPulseAt = Date.now(); }, 100);
  player.attemptPulseAt = Date.now();
  player.stallWatchdogMs = 600;
  player.armStallWatchdog();
  await sleep(750);
  assert.equal(player.failoverCalls, 0, 'a trickling lane is not condemned while bytes keep moving');
  // The lane goes fully silent: stale pulse, deadline spent.
  clearInterval(trickle);
  player.attemptPulseAt = Date.now() - 9_000;
  player.stallWatchdogDeadline = Date.now() - 1;
  await sleep(750);
  assert.equal(player.failoverCalls, 1, 'once the pulse goes silent, failover takes over');
}

// ── 4. A paused player is never failed over ───────────────────────────────
{
  const { player, video } = makePlayer();
  video.paused = true;
  player.shell.dataset.buffering = 'true';
  player.attemptPulseAt = 0;
  player.stallWatchdogMs = 600;
  player.armStallWatchdog();
  await sleep(750);
  assert.equal(player.failoverCalls, 0, 'pause mid-stall keeps the budget, never switches under the viewer');
  player.clearStallWatchdog();
  player.stallWatchdogDeadline = 0;
}

// ── 5. Never-played players: startup watchdog owns first joins ───────────
{
  const { player } = makePlayer();
  player.lastPlayingAt = 0; // page fresh load, playback never started
  player.shell.dataset.buffering = 'true';
  player.attemptPulseAt = 0;
  player.stallWatchdogMs = 600;
  player.armStallWatchdog();
  await sleep(750);
  assert.equal(player.failoverCalls, 0, 'first joins keep the pre-existing startup-watchdog semantics untouched');
}

// ── 6. Startup watchdog: byte pulses cannot pin a wedged join at 00:00 ───
// The Hindi-storm report: every source sits at 00:00 while the lane keeps
// fetching. The readyState>=2 wedge branch used to re-arm on every byte
// pulse forever; bytes may now earn only ONE grace window.
{
  const { player, video } = makePlayer();
  player.lastPlayingAt = 0;
  player.hasStartedPlayback = false;
  player.startupWatchdogMs = 600; // test seam
  player.attemptPulseAt = Date.now(); // bytes still "moving" — the old infinite re-arm
  video.currentTime = 10;
  video.readyState = 4;
  video.paused = false;
  player.armStartupWatchdog('a:1');
  await sleep(700);
  assert.equal(player.failoverCalls, 0, 'the first window grants one grace period');
  await sleep(700);
  assert.equal(player.failoverCalls, 1,
    'a clock that never moves fails over even while bytes keep pulsing');
  player.clearStartupWatchdog();
}

// ── 7. A join whose clock advances is never condemned ─────────────────────
{
  const { player, video } = makePlayer();
  player.lastPlayingAt = 0;
  player.hasStartedPlayback = false;
  player.startupWatchdogMs = 600; // test seam
  player.attemptPulseAt = Date.now();
  video.currentTime = 10;
  video.readyState = 4;
  video.paused = false;
  player.armStartupWatchdog('a:1');
  const bump = setInterval(() => { video.currentTime += 1; }, 250);
  await sleep(1500);
  clearInterval(bump);
  assert.equal(player.failoverCalls, 0, 'an advancing clock keeps re-arming the join watchdog');
  player.clearStartupWatchdog();
}

// ── 8. startupAttemptProgressing: what the loading UI may trust ──────────
{
  const { player, video } = makePlayer();
  video.readyState = 0;
  player.activeProbe = null;
  player.attemptPulseAt = Date.now() - 30_000;
  assert.equal(player.startupAttemptProgressing(), false,
    'a silent, probe-less, data-less attempt is not progressing (the slow notice may show)');
  player.attemptPulseAt = Date.now();
  assert.equal(player.startupAttemptProgressing(), true,
    'fresh bytes count as progress');
  player.attemptPulseAt = Date.now() - 30_000;
  video.readyState = 4;
  assert.equal(player.startupAttemptProgressing(), true,
    'decoded data counts as progress');
  video.readyState = 0;
  player.activeProbe = { targetLang: 'hi' };
  assert.equal(player.startupAttemptProgressing(), true,
    'a running language probe counts as progress');
}

console.log('✓ stall watchdog: wedged switches recover, resumed/paused/trickling states never spuriously failover');
