// Playback stalls are learned per provider, persisted locally, and used to
// demote a source only after meaningful evidence.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/core/player.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  external: ['hls.js', 'dashjs', '@jellyfin/libass-wasm'],
});
const { ElfuraPlayer } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`,
);

const persisted = new Map();
const localStorage = {
  getItem(key) { return persisted.get(key) ?? null; },
  setItem(key, value) { persisted.set(key, value); },
};
globalThis.window = { location: { href: 'https://player.example/embed.html' }, localStorage };
globalThis.document = { addEventListener() {} };

const poor2160 = {
  id: 'poor-2160', sourceId: 'source-1', label: 'Source 1 · 2160p', type: 'hls',
  url: '/poor.m3u8', quality: '2160p', audioTracks: [], subtitles: [],
};
const healthy1080 = {
  id: 'healthy-1080', sourceId: 'source-2', label: 'Source 2 · 1080p', type: 'hls',
  url: '/healthy.m3u8', quality: '1080p', audioTracks: [], subtitles: [],
};
const listeners = new Map();
const video = {
  paused: false,
  ended: false,
  seeking: false,
  readyState: 2,
  currentTime: 20,
  duration: 900,
  addEventListener(name, callback) { listeners.set(name, callback); },
  removeAttribute() {},
  load() {},
};
const events = [];
const player = Object.create(ElfuraPlayer.prototype);
Object.assign(player, {
  sources: [poor2160, healthy1080],
  currentSource: poor2160,
  currentAudio: null,
  desiredAudioLang: null,
  input: { config: { source: null } },
  failedSourceIds: new Set(),
  failedFingerprints: new Set(),
  measuredRttByFp: new Map(),
  sourceBufferingHistory: new Map(),
  sourceBufferingObservation: null,
  engineLoadSeq: 1,
  lateSourceUpgradeInFlight: false,
  video,
  destroyed: false,
  emit(name, data) { events.push({ name, data }); },
  clearStartupWatchdog() {},
  markSourceLivenessVerified() {},
  maybeUpgradeToBetterLateSource() {},
  clearLateSourceUpgradeInFlight() {},
  failoverCalls: 0,
  failover() { this.failoverCalls += 1; },
});

const originalNow = Date.now;
let now = 1_000_000;
Date.now = () => now;
try {
  player.bindMediaEvents();
  assert.deepEqual(player.sources.map(source => source.id), ['poor-2160', 'healthy-1080'],
    'one isolated stall does not reorder a higher-quality source');

  listeners.get('waiting')();
  now += 4_000;
  listeners.get('playing')();
  assert.equal(player.isSourceBufferingProne('source-1'), false,
    'a single ordinary stall is not enough to label a source');
  assert.deepEqual(player.sources.map(source => source.id), ['poor-2160', 'healthy-1080']);

  listeners.get('waiting')();
  now += 4_000;
  listeners.get('playing')();
  await Promise.resolve();
  assert.equal(player.isSourceBufferingProne('source-1'), true,
    'repeated multi-second stalls identify a buffering-prone provider');
  assert.equal(player.failoverCalls, 1,
    'once a playing source accumulates repeated severe stalls, the player promptly tries an alternative');
  assert.deepEqual(player.sources.map(source => source.id), ['healthy-1080', 'poor-2160'],
    'a known buffering-prone provider moves below healthy alternatives');
  assert(events.some(event => event.name === 'sourcesUpdated'),
    'the source picker is notified when a provider becomes buffering-prone');
  assert(persisted.has('elfura:source-buffering:v1'), 'stall evidence is saved in browser-local storage');

  const persistedRecords = JSON.parse(persisted.get('elfura:source-buffering:v1'));
  assert.equal(persistedRecords['source-1'].stallCount, 2);
  assert.equal(persistedRecords['source-1'].totalStallMs, 8_000);

  assert.equal(player.chooseInitialSource(poor2160)?.id, healthy1080.id,
    'a learned buffering issue can override the backend primary on the next selection');
  player.input.config.source = 'source-1';
  assert.equal(player.chooseInitialSource(poor2160)?.id, poor2160.id,
    'an explicit source preference still wins over local buffering history');

  // Clean progress halves historical evidence every five minutes; stale stalls
  // should stop affecting ranking and the picker badge after recovery.
  player.input.config.source = null;
  listeners.get('playing')();
  for (let second = 0; second < 600; second++) {
    now += 1_000;
    video.currentTime += 1;
    player.recordSourceBufferingCleanProgress();
  }
  const decayed = player.sourceBufferingHistory.get('source-1');
  assert.equal(decayed.stallCount, 0);
  assert.equal(decayed.totalStallMs, 2_000);
  assert.equal(player.isSourceBufferingProne('source-1'), false,
    'clean playback clears the badge within ten minutes');
  assert(events.filter(event => event.name === 'sourcesUpdated').length >= 2,
    'the source picker receives an update when clean playback clears the stale badge');

  // A replacement source's seek back to the outgoing playhead is still part of
  // the new lane's startup/buffering health, unlike an ordinary viewer scrub.
  const transitionSource = { ...healthy1080, id: 'transition', sourceId: 'source-4' };
  player.currentSource = transitionSource;
  player.sourceBufferingHistory.set('source-4', { stallCount: 0, totalStallMs: 0, updatedAt: now });
  player.sourceSwitchBufferingGraceOptionId = 'transition';
  video.seeking = false;
  player.beginSourceBufferingObservation();
  assert.ok(player.sourceBufferingObservation,
    'a buffering wait while the replacement source opens is observed');
  video.seeking = true;
  listeners.get('seeking')();
  assert.ok(player.sourceBufferingObservation,
    'the replacement lane observation survives its playhead-restoration seek');
  assert.equal(player.sourceSwitchBufferingGraceOptionId, 'transition',
    'replacement seek grace remains active until the new lane actually plays');
  now += 3_000;
  video.seeking = false;
  player.finishSourceBufferingObservation();
  assert.equal(player.sourceBufferingHistory.get('source-4').stallCount, 1);
  assert.equal(player.sourceBufferingHistory.get('source-4').totalStallMs, 3_000);
  listeners.get('playing')();
  assert.equal(player.sourceSwitchBufferingGraceOptionId, null,
    'confirmed playback closes the replacement-seek exception');

  // User seeks and pauses are not counted as source stalls.
  player.input.config.source = null;
  player.sourceBufferingHistory.set('source-3', { stallCount: 0, totalStallMs: 0, updatedAt: now });
  player.currentSource = { ...healthy1080, id: 'seek-test', sourceId: 'source-3' };
  listeners.get('waiting')();
  now += 5_000;
  listeners.get('seeking')();
  listeners.get('playing')();
  assert.equal(player.sourceBufferingHistory.get('source-3').stallCount, 0);
  listeners.get('waiting')();
  now += 5_000;
  listeners.get('pause')();
  listeners.get('playing')();
  assert.equal(player.sourceBufferingHistory.get('source-3').stallCount, 0);

  // Regression from the production mid-playback sample: one ~7.4s stall plus
  // a second ~0.9s wait produced >8s aggregate waiting, but the old 2s per-wait
  // floor discarded the short event and never learned to fail over Source 5.
  const source5Option = { ...poor2160, id: 'source-5-option', sourceId: 'source-5' };
  player.sources = [source5Option, healthy1080];
  player.currentSource = source5Option;
  player.sourceBufferingObservation = null;
  player.sourceBufferingHistory.set('source-5', { stallCount: 0, totalStallMs: 0, updatedAt: now });
  const failoversBeforeSource5 = player.failoverCalls;
  listeners.get('waiting')();
  now += 7_369;
  listeners.get('playing')();
  assert.equal(player.isSourceBufferingProne('source-5'), false,
    'one substantial stall alone still does not demote a source');
  listeners.get('waiting')();
  now += 871;
  listeners.get('playing')();
  await Promise.resolve();
  assert.equal(player.sourceBufferingHistory.get('source-5').stallCount, 2,
    'a second short recovery wait is counted toward cumulative buffering');
  assert.equal(player.sourceBufferingHistory.get('source-5').totalStallMs, 8_240);
  assert.equal(player.isSourceBufferingProne('source-5'), true,
    'repeated waits over eight seconds identify the source as buffer-prone');
  assert.equal(player.failoverCalls, failoversBeforeSource5 + 1,
    'the player promptly leaves Source 5 after the observed repeated-wait pattern');

  // Production can enter a later episode with persisted history already above
  // the prone threshold. The old edge-only transition guard never retried
  // failover in that state, so each recovered stall could leave playback on the
  // same known-bad source indefinitely.
  player.currentSource = source5Option;
  player.sourceBufferingHistory.set('source-5', { stallCount: 2, totalStallMs: 8_000, updatedAt: now });
  const failoversBeforeKnownProneStall = player.failoverCalls;
  listeners.get('waiting')();
  now += 700;
  listeners.get('playing')();
  await Promise.resolve();
  assert.equal(player.failoverCalls, failoversBeforeKnownProneStall + 1,
    'a new real stall on a source already known to be prone also triggers failover');

  console.log('✓ player buffering history: repeated stalls trigger failover even when the source was already known-prone');
} finally {
  Date.now = originalNow;
}
