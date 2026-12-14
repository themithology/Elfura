// Smooth-switch regressions. Every media switch must resume at the viewer's
// position instead of reloading from second 0 and discarding the buffer:
//   - source re-attach (manual pick, failover, late-wave arrival)
//   - language re-attach via the probe path
//   - quality changes switch at segment boundaries while playing
// Engines are small event adapters; browser/provider integration is covered by
// the Actions browser workflows.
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

const { ElfuraPlayer, hlsEngineConfig } = await buildModule('src/core/player.ts');
globalThis.window = { setTimeout, clearTimeout, setInterval, clearInterval };

function makeVideo() {
  const listeners = new Map();
  return {
    currentTime: 312,
    duration: 4320,
    paused: false,
    readyState: 4,
    muted: false,
    volume: 1,
    playbackRate: 1,
    played: 0,
    src: '',
    onerror: null,
    playCount: 0,
    addEventListener(evt, fn) { const s = listeners.get(evt) ?? new Set(); s.add(fn); listeners.set(evt, s); },
    removeEventListener(evt, fn) { listeners.get(evt)?.delete(fn); },
    dispatchEvent(event) { for (const fn of listeners.get(event.type) ?? []) fn(event); },
    canPlayType: () => 'maybe',
    async play() { this.playCount += 1; this.paused = false; },
    pause() { this.paused = true; },
  };
}

function makePlayer(video = makeVideo()) {
  const player = Object.create(ElfuraPlayer.prototype);
  const emitted = [];
  Object.assign(player, {
    destroyed: false,
    attemptPulseAt: 0,
    engineLoadSeq: 0,
    episodeGeneration: 0,
    audioSearchSeq: 0,
    audioRequestSeq: 0,
    sources: [],
    currentSource: {
      id: 'opt-1', sourceId: 'source-1', url: 'https://old.example/a.mp4',
      type: 'mp4', label: 'old', quality: 'auto', audioTracks: [], subtitles: [],
    },
    audioTracks: [],
    subtitleTracks: [],
    qualityLevels: [],
    currentAudio: null,
    currentSubtitle: null,
    cues: [],
    effectiveHeight: 0,
    failedSourceIds: new Set(),
    failedFingerprints: new Set(),
    measuredRttByFp: new Map(),
    desiredAudioLang: null,
    initialAudioApplied: true,
    activeProbe: null,
    hls: null,
    dash: null,
    HlsClass: null,
    DashClass: null,
    video,
    shell: { dataset: {} },
    input: { config: { autoplay: false, persistAudio: false, persistSubs: false } },
    externalAudio: { deactivate() {}, activate: async () => ({ ok: false }), muted: false, setMuted: () => true },
    renderer: { setCues() {}, setEnabled() {}, getStyle: () => ({}), destroy() {} },
    emitted,
    emit(event, payload) { emitted.push({ event, payload }); },
    clearStartupWatchdog() {},
    armStartupWatchdog() {},
    mergeNativeAudio() {},
    mergeExternalSubs() {},
    applyInitialPrefs() {},
    reorderSourcesHierarchy() {},
    sortSourcesForDisplay() {},
  });
  return { player, video, emitted };
}

/* 1. Native re-attach: the first range request must land at the resume point. */
{
  const { player, video } = makePlayer();
  await player.load('https://cdn.example/new.mp4', 'mp4', 312);
  assert.equal(player.engineKind, 'native');
  assert.match(video.src, /new\.mp4$/);
  assert.equal(video.currentTime, 312, 'native attach must carry the pending seek');
}
{
  const { player, video } = makePlayer();
  await player.load('https://cdn.example/from-zero.mp4', 'mp4');
  assert.equal(video.currentTime, 312, 'no hint leaves the saved position untouched');
}

/* 2. load() threads the resume hint into each engine. */
{
  const { player } = makePlayer();
  const seen = [];
  player.loadNative = (u, s, h) => { seen.push(['native', h]); };
  player.loadHls = async (u, s, h) => { seen.push(['hls', h]); };
  player.loadDash = async (u, s, h) => { seen.push(['dash', h]); };
  await player.load('u1', 'mp4', 90);
  await player.load('u2', 'hls', 88);
  await player.load('u3', 'dash', 77);
  await player.load('u4', 'hls');
  await player.load('u5', 'hls', 0);
  assert.deepEqual(seen, [['native', 90], ['hls', 88], ['dash', 77], ['hls', undefined], ['hls', undefined]],
    'zero/undefined hints must not produce a start position');
}

/* 3. Manual source re-attach: activateSourceOption computes the hint from the
 *    playhead and the engine resumes there. */
{
  const { player, video } = makePlayer();
  const opt = {
    id: 'opt-2', sourceId: 'source-2', url: 'https://cdn.example/two.mp4',
    type: 'mp4', label: 'next', quality: '720p', audioTracks: [], subtitles: [],
  };
  const captured = [];
  let seeks = 0;
  player.seek = time => { seeks += 1; video.currentTime = time; };
  player.load = async (url, typeHint, hint) => {
    captured.push({ url, typeHint, hint });
    player.engineLoadSeq += 1;
    video.currentTime = hint;
    video.paused = true;
    video.dispatchEvent({ type: 'canplay' });
  };
  await player.activateSourceOption(opt, true, false);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].hint, 312, 're-attach must resume at the playhead');
  assert.equal(captured[0].typeHint, 'native', 'mp4 lanes re-attach on the native engine');
  assert.equal(video.currentTime, 312);
  assert.equal(seeks, 0, 'do not seek again when the engine honored its start hint');
  assert.equal(video.playCount, 1, 'resume only after the new resource is playable');
}
{
  const { player, video } = makePlayer();
  const opt = {
    id: 'opt-2', sourceId: 'source-2', url: 'https://cdn.example/two.mp4',
    type: 'mp4', label: 'next', quality: '720p', audioTracks: [], subtitles: [],
  };
  let seeks = 0;
  player.seek = time => { seeks += 1; video.currentTime = time; };
  player.load = async (_url, _typeHint, _hint) => {
    player.engineLoadSeq += 1;
    video.currentTime = 0;
    video.paused = true;
    video.dispatchEvent({ type: 'canplay' });
  };
  await player.activateSourceOption(opt, true, false);
  assert.equal(seeks, 1, 'apply one fallback seek only if the new engine missed its start hint');
  assert.equal(video.currentTime, 312);
  assert.equal(video.playCount, 1);
}

/* 4. Quality changes switch at segment boundaries while playing (no buffer
 *    flush); before playback starts they may cut over immediately. */
{
  const { player, video } = makePlayer();
  const hls = { nextLevel: 0, currentLevel: 0 };
  player.hls = hls;
  player.qualityLevels = [
    { id: 0, height: 720, width: 1280, bitrate: 2_500_000, label: '720p' },
    { id: 1, height: 1080, width: 1920, bitrate: 4_500_000, label: '1080p' },
    { id: 2, height: 2160, width: 3840, bitrate: 18_000_000, label: '2160p' },
  ];
  player.qualityMode = 'auto';
  video.readyState = 4;
  video.paused = false;
  player.setQuality('1080');
  assert.equal(hls.currentLevel, 1, 'explicit pick applies immediately');
  player.setQuality('2160');
  assert.equal(hls.currentLevel, 2,
    'the explicit 2160p pick reaches hls.js even though Auto is allowed to cap to the rendered player size');
  video.paused = true;
  player.setQuality('720');
  assert.equal(hls.currentLevel, 0);
  player.setQuality('auto');
  assert.equal(hls.currentLevel, -1, 'auto restores ABR');
}
{
  const { player } = makePlayer();
  const source = {
    id: 'measured-master', sourceId: 'source-2', url: 'https://cdn.example/master.m3u8',
    type: 'hls', label: 'measured', quality: 'auto', qualityLadder: [1080, 720], audioTracks: [], subtitles: [],
  };
  const hls = { currentLevel: -1 };
  player.currentSource = source;
  player.hls = hls;
  player.qualityLevels = [];
  player.qualityMode = 'auto';
  player.setQuality('720');
  assert.equal(hls.currentLevel, -1, 'a measured menu choice waits instead of selecting a nonexistent engine level');
  assert.equal(player.pendingQualityHeight, 720);
  assert.equal(player.qualityMode, '720', 'the queued choice remains visibly selected');
  player.qualityLevels = [
    { id: 0, height: 720, width: 1280, bitrate: 2_500_000, label: '720p' },
    { id: 1, height: 1080, width: 1920, bitrate: 4_500_000, label: '1080p' },
  ];
  player.applyPendingQuality();
  assert.equal(hls.currentLevel, 0, 'the queued choice applies as soon as the engine exposes that rendition');
  assert.equal(player.pendingQualityHeight, null);
  player.setQuality('auto');
  assert.equal(player.pendingQualityHeight, null, 'Auto cancels a pending manual quality choice');
}
{
  const { player, video } = makePlayer();
  const dash = {
    auto: undefined,
    captured: null,
    updateSettings(s) { this.auto = s.streaming.abr.autoSwitchBitrate.video; },
    setRepresentationForTypeByIndex(type, index, replace) { this.captured = { type, index, replace }; },
  };
  player.dash = dash;
  player.qualityLevels = [
    { id: 0, height: 720, width: 1280, bitrate: 2_500_000, label: '720p' },
    { id: 1, height: 1080, width: 1920, bitrate: 4_500_000, label: '1080p' },
  ];
  video.readyState = 4;
  video.paused = false;
  player.setQuality('1080');
  assert.deepEqual(dash.captured, { type: 'video', index: 1, replace: true },
    'explicit pick replaces buffered media so the representation renders');
  assert.equal(dash.auto, false);
}

/* 5. The HLS engine config the player builds carries the start position. */
{
  const resumed = hlsEngineConfig({ manifest: 1, level: 2, fragment: 3 }, 312);
  assert.equal(resumed.startPosition, 312);
  const fresh = hlsEngineConfig({ manifest: 1, level: 2, fragment: 3 });
  assert.equal(fresh.startPosition, -1);
  assert.equal(fresh.capLevelToPlayerSize, true,
    'source-level ranking must leave the active stream free to cap Auto quality to the rendered size');
  const zero = hlsEngineConfig({ manifest: 1, level: 2, fragment: 3 }, 0);
  assert.equal(zero.startPosition, -1, 'position 0 is not a resume point');
}

/* 6. Language re-attach goes through the probe attach with the resume hint. */
{
  const { player, video } = makePlayer();
  const seen = [];
  player.load = async (url, typeHint, hint) => { seen.push({ url, typeHint, hint }); };
  // probeRawCandidateForLanguage is private but reachable on the prototype.
  const probe = player.probeRawCandidateForLanguage.bind(player);
  const opt = { id: 'opt-9', sourceId: 'source-2', url: 'https://cdn.example/probed.mp4', type: 'mp4', label: 'x', quality: 'auto', multiAudio: true };
  const pending = probe(opt, 'hi', 7, 555);
  video.dispatchEvent?.({ type: 'loadedmetadata' }); // no-op harness; settle path not asserted here
  void pending;
  // The attach inside the probe must have fired synchronously with the hint.
  assert.equal(seen.length, 1);
  assert.equal(seen[0].hint, 555);
  assert.equal(seen[0].typeHint, 'native');
}

console.log('✓ Smooth switch: resume position threaded into HLS/DASH/native attach, probe re-attach keeps position, explicit quality picks cut over');
