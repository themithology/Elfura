// A better source arriving in later discovery waves may replace the active
// stream once per episode, preserve the playhead, and must not keep interrupting
// playback when an even better candidate arrives in a subsequent wave.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/core/player.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  external: ['hls.js', 'dashjs'],
});
const { ElfuraPlayer } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`,
);

globalThis.window = {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  location: { href: 'https://player.example/embed.html' },
};

const lane = (id, sourceId, quality) => ({
  id,
  sourceId,
  label: `${sourceId} · ${quality}`,
  type: 'mp4',
  url: `/api/v1/stream?id=${id}`,
  quality,
  fingerprint: `fp-${id}`,
  audioTracks: [],
  subtitles: [],
});

const active720 = lane('active-720', 'source-1', '720p');
const late1080 = lane('late-1080', 'source-2', '1080p');
const later2160 = lane('later-2160', 'source-3', '2160p');

const emitted = [];
const loadCalls = [];
const video = {
  currentTime: 418,
  duration: 7_200,
  paused: false,
  ended: false,
  readyState: 4,
  muted: false,
  volume: 1,
  playbackRate: 1,
  addEventListener() {},
  removeEventListener() {},
  removeAttribute() {},
  load() {},
  async play() { this.paused = false; },
  pause() { this.paused = true; },
};
const player = Object.create(ElfuraPlayer.prototype);
Object.assign(player, {
  sources: [active720],
  currentSource: active720,
  currentAudio: null,
  audioTracks: [],
  subtitleTracks: [],
  failedSourceIds: new Set(),
  failedFingerprints: new Set(),
  measuredRttByFp: new Map(),
  desiredAudioLang: null,
  initialAudioApplied: true,
  audioSelectionInFlight: 0,
  audioSearchSeq: 0,
  audioRequestSeq: 0,
  activeProbe: null,
  audioSearchInflight: undefined,
  hls: null,
  dash: null,
  HlsClass: null,
  DashClass: null,
  qualityLevels: [],
  qualityMode: 'auto',
  effectiveHeight: 0,
  fatalCount: 0,
  engineLoadSeq: 0,
  engineKind: null,
  episodeGeneration: 0,
  resolveGeneration: 0,
  manualSourceGroup: null,
  sourceGroups: ['source-1', 'source-2', 'source-3'],
  pendingSourceGroups: ['source-2'],
  lateHydrationToken: 0,
  lateSourceUpgradeUsed: false,
  lateSourceUpgradePending: false,
  codecSupportCache: new Map(),
  exhaustedRecoveryAttempted: false,
  exhaustedRecoveryInFlight: false,
  resolveAbort: null,
  destroyed: false,
  video,
  shell: { dataset: { buffering: 'false' } },
  input: {
    config: {
      tmdb: '123',
      mediaType: 'movie',
      api: '/api/v1/playback',
      persistAudio: false,
      persistSubs: false,
    },
  },
  externalAudio: { deactivate() {}, destroy() {}, muted: false, setMuted: () => false },
  bus: { clear() {} },
  renderer: null,
  cues: [],
  currentSubtitle: null,
  zoomMode: 'fit',
  attemptPulseAt: 0,
  emit(event, payload) { emitted.push({ event, payload }); },
  mergeNativeAudio() {},
  resolveSourceOption(option) { return option; },
  async load(url, typeHint, startHint) {
    loadCalls.push({ url, typeHint, startHint });
    this.engineLoadSeq += 1;
  },
});

let wave = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (rawUrl) => {
  const url = String(rawUrl);
  assert.match(url, /late=1/, 'the test must exercise a late discovery wave');
  wave += 1;
  if (wave === 1) {
    return Response.json({
      ok: true,
      sources: [late1080],
      pendingSources: ['source-3'],
      waveUpdates: false,
    });
  }
  if (wave === 2) {
    return Response.json({
      ok: true,
      sources: [later2160],
      pendingSources: [],
      waveUpdates: false,
    });
  }
  throw new Error(`unexpected late wave ${wave}`);
};

try {
  player.scheduleLateSourceHydration((option) => option);
  // The first wave arrives after 800 ms; its pending group causes the second
  // wave 1.6 s later. Give both bounded requests time to settle.
  await new Promise((resolve) => setTimeout(resolve, 2_800));

  assert.equal(wave, 2, 'two successive discovery waves should be consumed');
  assert.ok(player.sources.some((source) => source.id === late1080.id), 'the first late lane must be merged');
  assert.ok(player.sources.some((source) => source.id === later2160.id), 'the later, better lane must be merged');
  assert.equal(player.currentSource?.id, late1080.id,
    'the first strictly better verified lane should become active');
  assert.equal(player.lateSourceUpgradeUsed, true, 'the episode upgrade guard must be consumed');
  assert.equal(loadCalls.length, 1, 'only one automatic source re-attach may occur in an episode');
  assert.equal(loadCalls[0].url, late1080.url);
  assert.equal(loadCalls[0].startHint, 418, 'the one automatic switch must resume at the saved playhead');
  assert.equal(video.currentTime, 418, 'the viewer position must remain unchanged');
  assert.equal(emitted.filter((entry) => entry.event === 'sourceChange').length, 1);
  assert.equal(emitted.find((entry) => entry.event === 'sourceChange')?.payload?.manual, false);

  // A genuinely new TV episode resets the one-shot guard, but selecting the
  // current episode again does not constitute a new playback episode.
  Object.assign(player, {
    resolveAbort: null,
    prewarmedNext: null,
    mediaInfo: null,
    skipLookupKey: '',
    prewarmedKeyTriggered: '',
    exhaustedRecoveryInFlight: false,
    recomputeNextEpisodeTarget() {},
    anilistEpisodeForTarget() { return undefined; },
    teardownEngine() {},
    async resolveFromBackend() {},
    playSelectedEpisode() {},
  });
  player.input.config.mediaType = 'tv';
  player.input.config.season = 1;
  player.input.config.episode = 1;
  await player.loadEpisode(1, 2);
  assert.equal(player.lateSourceUpgradeUsed, false, 'a new episode gets its own one-shot upgrade');
  player.lateSourceUpgradeUsed = true;
  await player.loadEpisode(1, 2);
  assert.equal(player.lateSourceUpgradeUsed, true, 'same-episode selection must not reset the guard');

  console.log('✓ late source upgrade switches once, preserves position, and resets only on a new episode');
} finally {
  globalThis.fetch = originalFetch;
}
