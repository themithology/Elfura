// Decoder-wedge resync policy and per-stream subtitle sync memory: the
// player must recover A/V mismatch without a manual seek, remember a viewer's
// subtitle dial-in per provider/language, and never let storage failures
// touch playback.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import {
  AV_FRAME_STALL_MS,
  AV_LAG_RESYNC_SEC,
  AV_RESYNC_COOLDOWN_MS,
  AV_SEEK_GRACE_MS,
  evaluateAvResync,
} from '../../src/core/av-sync.ts';
import {
  SUB_SYNC_MAX_ENTRIES,
  SUB_SYNC_STORAGE_KEY,
  learnSubtitleOffset,
  loadSubSyncMap,
  recallSubtitleOffset,
  subSyncKey,
} from '../../src/core/sub-sync.ts';

// ── A/V resync policy ──────────────────────────────────────────────────────
const NOW = 10_000_000;
const base = {
  currentTime: 120,
  lastFrameMediaTime: 119.5, // lags the clock by 0.5s: inside tolerance
  lastFrameAtMs: NOW - 400,  // and the frame was presented 400ms ago
  nowMs: NOW,
  paused: false,
  ended: false,
  buffering: false,
  seeking: false,
  hidden: false,
  lastResyncAtMs: 0,         // long ago
  lastSeekAtMs: 0,
};
const lagging = { ...base, lastFrameMediaTime: 119.0 }; // 1.0s behind the clock

assert.equal(evaluateAvResync(base), false, 'a sub-tolerance lag is left alone');
assert.equal(
  evaluateAvResync(lagging),
  true,
  `frames lagging the clock past ${AV_LAG_RESYNC_SEC}s trigger a resync`,
);
assert.equal(
  evaluateAvResync({
    ...base,
    lastFrameMediaTime: 119.6,
    lastFrameAtMs: NOW - AV_FRAME_STALL_MS - 1,
  }),
  true,
  'frozen decoder with the clock still advancing triggers a resync',
);
assert.equal(
  evaluateAvResync({ ...lagging, buffering: true }),
  false,
  'a real buffer stall belongs to the stall watchdog, not the resync',
);
assert.equal(
  evaluateAvResync({ ...lagging, paused: true }),
  false,
  'paused players are never pulse-seeked',
);
assert.equal(
  evaluateAvResync({ ...lagging, ended: true }),
  false,
  'ended playback is never resynced',
);
assert.equal(
  evaluateAvResync({ ...lagging, hidden: true }),
  false,
  'background tabs throttle frame callbacks; never resync while hidden',
);
assert.equal(
  evaluateAvResync({ ...lagging, seeking: true }),
  false,
  'an in-flight seek owns the timeline',
);
assert.equal(
  evaluateAvResync({ ...lagging, lastResyncAtMs: NOW - AV_RESYNC_COOLDOWN_MS + 500 }),
  false,
  'the resync cooldown prevents seek thrash',
);
assert.equal(
  evaluateAvResync({ ...lagging, lastSeekAtMs: NOW - AV_SEEK_GRACE_MS + 500 }),
  false,
  'the viewer\'s own recent seek is respected',
);
assert.equal(
  evaluateAvResync({ ...lagging, currentTime: 0 }),
  false,
  'a stream that never started is the startup watchdog\'s domain',
);
assert.equal(
  evaluateAvResync({ ...base, lastFrameMediaTime: null, lastFrameAtMs: null }),
  false,
  'without a presented frame there is nothing to compare against',
);
assert.equal(
  evaluateAvResync({ ...base, currentTime: Number.NaN }),
  false,
  'a broken clock never triggers a seek',
);

// ── Subtitle sync memory ───────────────────────────────────────────────────
const fakeStorage = () => {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    _map: map,
  };
};

const trackA = { lang: 'en', url: 'https://cdn.example.com/ani/1/en.vtt' };
const trackB = { lang: 'hi', url: 'https://cdn.example.com/ani/1/hi.vtt' };
const keyA = subSyncKey('source-7', trackA);
assert.equal(keyA, 'source-7::cdn.example.com::en', 'key pins provider host and language');
assert.notEqual(keyA, subSyncKey('source-7', trackB), 'languages never share a memory slot');
assert.notEqual(keyA, subSyncKey('source-3', trackA), 'providers never share a memory slot');
assert.equal(
  subSyncKey('source-7', { lang: 'en' }),
  'source-7::::en',
  'sidecars without an absolute URL still key safely',
);

{
  const storage = fakeStorage();
  assert.equal(recallSubtitleOffset(storage, keyA), null, 'nothing learned yet');
  learnSubtitleOffset(storage, keyA, 1.5);
  assert.equal(recallSubtitleOffset(storage, keyA), 1.5, 'learned offset recalls');
  learnSubtitleOffset(storage, keyA, -0.5);
  assert.equal(recallSubtitleOffset(storage, keyA), -0.5, 'a re-dial replaces the memory');
  learnSubtitleOffset(storage, subSyncKey('source-7', trackB), 2);
  assert.equal(recallSubtitleOffset(storage, keyA), -0.5, 'other slots stay untouched');
}

assert.deepEqual(loadSubSyncMap(null), {}, 'no storage degrades to an empty map');
assert.equal(recallSubtitleOffset(null, keyA), null, 'recall without storage is null');
learnSubtitleOffset(null, keyA, 1); // must not throw

{
  const storage = fakeStorage();
  storage.setItem(SUB_SYNC_STORAGE_KEY, '{corrupt');
  assert.deepEqual(loadSubSyncMap(storage), {}, 'corrupt payloads are ignored');
  storage.setItem(SUB_SYNC_STORAGE_KEY, JSON.stringify({ ok: 1.5, bad: 'x', nan: Number.NaN }));
  assert.deepEqual(loadSubSyncMap(storage), { ok: 1.5 }, 'only finite numbers survive');
}

{
  const storage = fakeStorage();
  for (let i = 0; i < SUB_SYNC_MAX_ENTRIES + 5; i++) {
    learnSubtitleOffset(storage, `source-3::::en::${i}`, i);
  }
  const map = loadSubSyncMap(storage);
  assert.equal(Object.keys(map).length, SUB_SYNC_MAX_ENTRIES, 'memory stays bounded');
  assert.equal(map['source-3::::en::0'], undefined, 'the oldest entry is evicted');
  assert.equal(map['source-3::::en::4'], undefined, 'eviction walks oldest-first');
  assert.equal(map['source-3::::en::5'], 5, 'recent entries survive the trim');
  assert.equal(map['source-3::::en::44'], SUB_SYNC_MAX_ENTRIES + 4, 'the newest entry survives');
}

// ── Player integration: learn on dial-in, re-apply on track activation ─────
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
const [{ ElfuraPlayer }] = await Promise.all([buildModule('src/core/player.ts')]);

function makePlayer({ storage, sourceId = 'source-7', track = trackA }) {
  const events = [];
  const player = Object.create(ElfuraPlayer.prototype);
  Object.assign(player, {
    subtitleOffsetSec: 0,
    currentSubtitle: { id: 'sub-1', kind: 'external', ...track },
    currentSource: { sourceId },
    subtitleSourceKey: sourceId,
    subSyncStorage: storage,
    renderer: { refresh() {}, setEnabled() {}, setCues() {} },
    assRenderer: { setTimeOffset() {} },
    emit(name, data) { events.push({ name, data }); },
    events,
  });
  return player;
}

{
  const storage = fakeStorage();
  const player = makePlayer({ storage });
  player.setSubtitleOffset(1.5);
  assert.equal(player.subtitleOffsetSec, 1.5, 'dial-in applies immediately');
  assert.equal(recallSubtitleOffset(storage, keyA), 1.5, 'the dial-in is remembered');
  assert.ok(player.events.some((e) => e.name === 'subtitleOffsetChange'), 'the UI hears every change');
}

{
  const storage = fakeStorage();
  learnSubtitleOffset(storage, keyA, -1);
  const player = makePlayer({ storage });
  player.applyLearnedSubtitleOffset();
  assert.equal(player.subtitleOffsetSec, -1, 'the learned offset re-applies on activation');
}

{
  const storage = fakeStorage();
  const player = makePlayer({ storage });
  player.applyLearnedSubtitleOffset();
  assert.equal(player.subtitleOffsetSec, 0, 'no memory means no surprise offset');
}

{
  const storage = fakeStorage();
  const player = makePlayer({ storage });
  player.currentSubtitle = null;
  player.setSubtitleOffset(2);
  assert.equal(recallSubtitleOffset(storage, keyA), null, 'offsets with no active track are not learned');
}

console.log('✓ A/V resync policy, subtitle sync memory, and player learn/reapply');
