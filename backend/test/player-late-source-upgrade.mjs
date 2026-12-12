// A better source already listed or arriving in a later discovery wave may
// replace the active stream once per episode, preserve the playhead, and choose
// the best candidate when a still-pending source group reports shortly after.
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

const lane = (id, sourceId, quality, qualityLadder, extra = {}) => ({
  id,
  sourceId,
  label: `${sourceId} · ${quality}`,
  type: qualityLadder ? 'hls' : 'mp4',
  url: `/api/v1/stream?id=${id}`,
  quality,
  ...(qualityLadder ? { qualityLadder } : {}),
  fingerprint: `fp-${id}`,
  audioTracks: [],
  subtitles: [],
  ...extra,
});

const active720 = lane('active-720', 'source-1', '720p');
const late1080 = lane('late-1080', 'source-2', '1080p', [1080, 720]);
const later2160 = lane('later-2160', 'source-3', '2160p', [2160, 1080]);

const emitted = [];
const loadCalls = [];
const preparationCalls = [];
const mediaListeners = new Map();
const video = {
  currentTime: 418,
  duration: 7_200,
  paused: false,
  ended: false,
  readyState: 4,
  muted: false,
  volume: 1,
  playbackRate: 1,
  addEventListener(type, listener) { mediaListeners.set(type, listener); },
  removeEventListener(type) { mediaListeners.delete(type); },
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
  lateSourceUpgradeInFlight: false,
  lateSourceUpgradeAttempted: false,
  lateSourceUpgradeLoadSeq: 0,
  lateSourceUpgradePending: false,
  lateSourceUpgradeDeferredAt: 0,
  lateSourceUpgradeTimer: null,
  lateSourceUpgradeProbeInFlight: false,
  lateSourceUpgradeProbeSeq: 0,
  lateSourceUpgradeProbeRetryAfter: new Map(),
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
  async prewarmSourceSwitch(option, preferredLang) {
    preparationCalls.push({ id: option.id, preferredLang });
    return true;
  },
  async load(url, typeHint, startHint) {
    loadCalls.push({ url, typeHint, startHint });
    this.engineLoadSeq += 1;
    const loadSeq = this.engineLoadSeq;
    if (this.lateSourceUpgradeInFlight) {
      setImmediate(() => {
        if (this.engineLoadSeq !== loadSeq) return;
        this.video.readyState = 4;
        mediaListeners.get('playing')?.();
      });
    }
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
const hadDocument = Object.hasOwn(globalThis, 'document');
const originalDocument = globalThis.document;
globalThis.document = { addEventListener() {} };

try {
  player.bindMediaEvents();
  player.scheduleLateSourceHydration((option) => option);
  // The first wave arrives after 800 ms; its pending group causes the second
  // wave 1.6 s later. Give both bounded requests time to settle.
  await new Promise((resolve) => setTimeout(resolve, 2_800));

  assert.equal(wave, 2, 'two successive discovery waves should be consumed');
  assert.ok(player.sources.some((source) => source.id === late1080.id), 'the first late lane must be merged');
  assert.ok(player.sources.some((source) => source.id === later2160.id), 'the later, better lane must be merged');
  assert.equal(player.currentSource?.id, later2160.id,
    'the best verified lane from the pending source wave should become active');
  assert.equal(player.lateSourceUpgradeAttempted, true, 'the episode records its one automatic cutover');
  assert.equal(loadCalls.length, 1, 'the best candidate from pending source waves is attached once');
  assert.equal(loadCalls[0].url, later2160.url);
  assert.equal(preparationCalls.length, 1, 'the best candidate is prepared before it can be attached');
  assert.equal(preparationCalls[0].id, later2160.id);
  assert.equal(preparationCalls[0].preferredLang, null);
  assert.equal(loadCalls[0].startHint, 418, 'the automatic switch must resume at the saved playhead');
  assert.equal(video.currentTime, 418, 'the viewer position must remain unchanged');
  assert.equal(emitted.filter((entry) => entry.event === 'sourceChange').length, 1);
  assert.equal(emitted.find((entry) => entry.event === 'sourceChange')?.payload?.manual, false);

  // Stronger metadata arriving after the one automatic cutover must update the
  // source list without causing a second disruptive engine replacement.
  const lateCombined = lane('late-combined', 'source-4', 'auto', [2160, 1080], {
    multiAudio: true,
    availableAudioLangs: ['en', 'ja'],
  });
  player.sources.push(lateCombined);
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.video.readyState = 4;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, later2160.id,
    'later source metadata must not replace a source already promoted in this episode');
  assert.equal(loadCalls.length, 1, 'only one automatic source cutover is allowed per episode');
  assert.equal(preparationCalls.length, 1, 'later candidates are listed but not warmed for another cutover');

  // A source already present in the initial list is considered when playback
  // becomes healthy, even if no source-hydration update happens afterwards.
  player.sources = [active720, later2160];
  player.currentSource = active720;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeAttempted = false; // isolated new episode
  player.qualityMode = 'auto';
  // The core's playing listener runs before the UI listener clears this flag.
  player.shell.dataset.buffering = 'true';
  video.readyState = 4;
  video.ended = false;
  video.currentTime = 418;
  loadCalls.length = 0;
  mediaListeners.get('playing')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, later2160.id,
    'the playing event promotes the best source even while the UI buffering flag is not cleared yet');
  assert.equal(loadCalls.length, 1);

  // A URL audio language affects initial resolution only; later automatic
  // source upgrades use the normal ladder-first ranking instead of treating
  // that URL hint as a persistent hard language tier.
  const urlHintHighEnglish = lane('url-hint-high-en', 'source-4', '2160p', [2160, 1080], {
    audioLang: 'en', availableAudioLangs: ['en'],
  });
  const urlHintLowerHindi = lane('url-hint-lower-hi', 'source-5', '1080p', [1080, 720], {
    audioLang: 'hi', availableAudioLangs: ['hi'],
  });
  player.sources = [active720, urlHintLowerHindi, urlHintHighEnglish];
  player.currentSource = active720;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeAttempted = false;
  player.lateSourceUpgradeInFlight = false;
  player.qualityMode = 'auto';
  player.desiredAudioLang = 'hi';
  player.currentAudio = null;
  player.input.provenance = { lang: 'url' };
  player.urlAudioPreferenceOverridden = false;
  player.shell.dataset.buffering = 'false';
  video.readyState = 4;
  loadCalls.length = 0;
  mediaListeners.get('playing')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, urlHintHighEnglish.id,
    'later automatic upgrades rank quality before the initial URL language hint');
  assert.equal(preparationCalls.at(-1)?.preferredLang, '',
    'the URL hint is not passed to a later automatic cutover preflight');

  // A multilingual 480p-only source has no adaptive ladder and remains a
  // single-quality fallback, so it does not replace a stronger active stream.
  const multilingual480Fallback = lane('multilingual-480-fallback', 'source-8', '480p', undefined, {
    type: 'hls',
    multiAudio: true,
    availableAudioLangs: ['en', 'hi'],
  });
  player.sources = [active720, multilingual480Fallback];
  player.currentSource = active720;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeAttempted = false;
  player.lateSourceUpgradeInFlight = false;
  player.qualityMode = 'auto';
  player.desiredAudioLang = null;
  player.currentAudio = null;
  video.readyState = 4;
  loadCalls.length = 0;
  preparationCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, active720.id,
    'a measured multi-language claim without a real ladder cannot lift a fixed 480p lane over Source 1');
  assert.equal(loadCalls.length, 0);
  assert.equal(preparationCalls.length, 0);

  // Real ladders are different: even a 480p adaptive lane beats a 2160p
  // single-quality stream during automatic late-source promotion.
  const fixed2160 = lane('fixed-2160-single', 'source-6', '2160p', undefined, {
    animePriority: true,
    measuredBytes: 9_000_000,
    audioLang: 'en',
    availableAudioLangs: ['en'],
  });
  const adaptive480 = lane('adaptive-480', 'source-7', '480p', [480, 360], {
    audioLang: 'en',
    availableAudioLangs: ['en'],
  });
  player.sources = [fixed2160, adaptive480];
  player.currentSource = fixed2160;
  player.manualSourceGroup = null;
  player.manualSourceAutoUpgradeBlocked = false;
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeAttempted = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.qualityMode = 'auto';
  player.desiredAudioLang = null;
  player.currentAudio = null;
  video.readyState = 4;
  video.paused = false;
  loadCalls.length = 0;
  preparationCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, adaptive480.id,
    'automatic promotion selects the real multi-quality ladder ahead of fixed quality, language, provider and byte-size ranking');
  assert.equal(preparationCalls[0]?.id, adaptive480.id);
  assert.equal(loadCalls.length, 1);

  // A URL/stored language tier must not block an otherwise eligible ladder
  // from a single-audio source. Warm it with its own default track instead of
  // falsely rejecting it for lacking the requested language.
  const fixedHindi = lane('fixed-hindi-2160', 'source-8', '2160p', undefined, {
    audioLang: 'hi',
    availableAudioLangs: ['hi'],
  });
  const adaptiveEnglish = lane('adaptive-english-720', 'source-9', '720p', [720, 480], {
    audioLang: 'en',
    availableAudioLangs: ['en'],
  });
  player.sources = [fixedHindi, adaptiveEnglish];
  player.currentSource = fixedHindi;
  player.manualSourceGroup = null;
  player.manualSourceAutoUpgradeBlocked = false;
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeAttempted = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.qualityMode = 'auto';
  player.desiredAudioLang = 'hi';
  player.currentAudio = null;
  player.urlAudioPreferenceOverridden = true;
  player.input.provenance = undefined;
  video.readyState = 4;
  video.paused = false;
  loadCalls.length = 0;
  preparationCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, adaptiveEnglish.id,
    'a single-audio ladder upgrades even when an automatic language preference matches only the fixed source');
  assert.equal(preparationCalls[0]?.id, adaptiveEnglish.id);
  assert.equal(preparationCalls[0]?.preferredLang, null,
    'the mismatched language preference does not veto prewarming the adaptive source');
  assert.equal(loadCalls.length, 1);

  // An explicit rendition choice must not be overridden by source ranking.
  player.currentSource = active720;
  player.lateSourceUpgradeAttempted = false;
  player.qualityMode = '720';
  loadCalls.length = 0;
  mediaListeners.get('playing')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, active720.id);
  assert.equal(loadCalls.length, 0, 'manual quality mode keeps the selected stream in place');

  // An unverified capability row cannot displace healthy playback unless the
  // browser can inspect its own-origin/backend-owned manifest first.
  player.lateSourceUpgradeAttempted = false;
  player.qualityMode = 'auto';
  const unverified2160 = {
    ...later2160,
    id: 'unverified-2160',
    sourceId: 'source-4',
    url: '/api/v1/stream?id=unverified-2160',
    fingerprint: 'fp-unverified-2160',
    livenessUnverified: true,
  };
  player.sources = [active720, unverified2160];
  player.currentSource = active720;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.canPreProbeViaFetch = () => false;
  loadCalls.length = 0;
  mediaListeners.get('playing')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, active720.id);
  assert.equal(loadCalls.length, 0, 'an unverified cross-origin candidate is not activated blindly');

  // If the candidate can be safely preflighted, a positive manifest response
  // verifies it and automatically promotes playback while preserving position.
  const preflight2160 = { ...unverified2160, id: 'preflight-2160', url: '/api/v1/stream?id=preflight-2160', fingerprint: 'fp-preflight-2160' };
  player.sources = [active720, preflight2160];
  player.currentSource = active720;
  player.lateSourceUpgradeAttempted = false;
  player.canPreProbeViaFetch = () => true;
  let preflightCalls = 0;
  player.probeCandidateViaFetch = async (option, _targetLang, _signal, _timeoutMs, applyMetadata) => {
    preflightCalls += 1;
    assert.equal(option.id, preflight2160.id);
    assert.equal(applyMetadata, true, 'the preflight records any fresh manifest evidence');
    return { ok: true, loadFailed: false, rttMs: 1 };
  };
  loadCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(preflightCalls, 1, 'the unverified best candidate is checked off-stream exactly once');
  assert.equal(preflight2160.livenessUnverified, undefined, 'a positive browser preflight upgrades the liveness evidence');
  assert.equal(player.currentSource?.id, preflight2160.id, 'verified higher-priority playback replaces the single-quality source');
  assert.equal(loadCalls.length, 1);
  assert.equal(loadCalls[0].startHint, 418, 'preflight and promotion preserve the viewer position');

  // A reachable manifest is not enough: failed fragment warm-up must veto the
  // cutover and repeated metadata events must not retry it during this episode.
  player.currentSource = active720;
  player.sources = [active720, later2160];
  player.lateSourceUpgradeAttempted = false;
  let failedWarmups = 0;
  player.prewarmSourceSwitch = async () => {
    failedWarmups += 1;
    return false;
  };
  loadCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, active720.id, 'a candidate that is not ready stays out of the active media element');
  assert.equal(loadCalls.length, 0, 'no engine replacement starts after a failed warm-up');
  assert.equal(failedWarmups, 1);
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failedWarmups, 1, 'failed preparation does not trigger repeated auto-switch attempts');

  player.currentSource = active720;
  player.sources = [active720];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeAttempted = false; // isolated new episode
  player.lateSourceUpgradeProbeInFlight = false;
  player.lateSourceUpgradeProbeRetryAfter.clear();
  player.prewarmSourceSwitch = async () => true;

  player.sources = [active720, {
    ...later2160,
    id: 'unreliable-2160',
    sourceId: 'source-4',
    url: '/api/v1/stream?id=unreliable-2160',
    fingerprint: 'fp-unreliable-2160',
    qualityLabelsUnreliable: true,
  }];
  loadCalls.length = 0;
  mediaListeners.get('playing')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, active720.id);
  assert.equal(loadCalls.length, 0, 'unreliable quality labels do not trigger an automatic upgrade');

  // In a fresh episode, measured language breadth can improve a source when
  // the maximum available resolution ties; it must not trigger a quality drop.
  const active720WithEnglish = {
    ...active720,
    audioLang: 'en',
    availableAudioLangs: ['en'],
  };
  const multilingualOnly = lane('late-multilingual-only', 'source-5', '720p', undefined, {
    type: 'hls',
    multiAudio: true,
    availableAudioLangs: ['en', 'ja'],
  });
  player.sources = [active720WithEnglish, multilingualOnly];
  player.currentSource = active720WithEnglish;
  player.currentAudio = null;
  player.desiredAudioLang = null;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.qualityMode = 'auto';
  player.video.readyState = 4;
  loadCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, multilingualOnly.id,
    'measured language breadth can promote an equal-resolution source when no language is requested');
  assert.equal(loadCalls.length, 1, 'the eligible source is prepared and attached once');

  // Manifest metadata discovered after startup must re-rank and promote a
  // source that was initially indistinguishable from another single-quality lane.
  const measuredLater = lane('metadata-later', 'source-6', '720p', undefined, { type: 'hls' });
  player.sources = [active720, measuredLater];
  player.currentSource = active720;
  player.lateSourceUpgradeAttempted = false; // isolated new episode
  player.currentAudio = null;
  player.desiredAudioLang = null;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.qualityMode = 'auto';
  player.video.readyState = 4;
  player.sourceMetadataProbeKeys = new Set();
  player.canPreProbeViaFetch = () => true;
  player.probeCandidateViaFetch = async () => ({
    metadata: { audioLangs: ['en', 'ja'], qualityLadder: [1080, 720], qualityOptions: 2 },
  });
  loadCalls.length = 0;
  player.scheduleSourceMetadataHydration(0);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(measuredLater.multiAudio, true, 'background manifest inspection measures the extra audio languages');
  assert.deepEqual(measuredLater.qualityLadder, [1080, 720]);
  assert.equal(player.currentSource?.id, measuredLater.id,
    'new multi-language/multi-quality evidence can promote a source after startup');
  assert.equal(loadCalls.length, 1);

  if (hadDocument) globalThis.document = originalDocument;
  else delete globalThis.document;

  // A genuinely new TV episode clears a stale in-flight promotion, but
  // selecting the current episode again does not reset playback state.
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
  player.lateSourceUpgradeAttempted = true;
  player.lateSourceUpgradeInFlight = true;
  player.lateSourceUpgradeLoadSeq = 10;
  player.lateSourceUpgradePending = true;
  const manualBasic = lane('manual-basic', 'source-7', '720p');
  const manualAdaptive = lane('manual-adaptive', 'source-7', '1080p', [1080, 720]);
  const manualMultilingual = lane('manual-multilingual', 'source-7', '720p', undefined, {
    multiAudio: true,
    availableAudioLangs: ['en', 'hi'],
  });
  player.sources = [manualBasic, manualAdaptive, manualMultilingual];
  player.currentSource = manualBasic;
  player.manualSourceGroup = null;
  player.manualSourceAutoUpgradeBlocked = false;
  player.lateSourceUpgradeAttempted = false;
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.pendingSourceGroups = [];
  player.qualityMode = 'auto';
  player.desiredAudioLang = null;
  player.video.readyState = 4;
  player.shell.dataset.buffering = 'false';
  loadCalls.length = 0;
  preparationCalls.length = 0;
  await player.setSource(manualBasic.id);
  assert.equal(player.manualSourceAutoUpgradeBlocked, true,
    'a manually selected fixed-quality, single-language source pins the automatic choice for this episode');
  loadCalls.length = 0;
  preparationCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, manualBasic.id,
    'a same-provider multi-quality candidate must not silently replace the viewer\'s lower-capability pick');
  assert.equal(loadCalls.length, 0);
  assert.equal(preparationCalls.length, 0);

  await player.setSource(manualAdaptive.id);
  assert.equal(player.manualSourceAutoUpgradeBlocked, true,
    'a deliberate multi-quality source pick also pins that exact source against auto-promotion');
  await player.setSource(manualMultilingual.id);
  assert.equal(player.manualSourceAutoUpgradeBlocked, true,
    'a deliberate multilingual source pick remains pinned even without a quality ladder');

  player.input.config.mediaType = 'tv';
  player.input.config.season = 1;
  player.input.config.episode = 1;
  player.manualSourceGroup = 'source-7';
  player.manualSourceAutoUpgradeBlocked = true;
  player.lateSourceUpgradeAttempted = true;
  player.lateSourceUpgradeInFlight = true;
  player.lateSourceUpgradeLoadSeq = 10;
  player.lateSourceUpgradePending = true;
  await player.loadEpisode(1, 2);
  assert.equal(player.manualSourceGroup, null, 'a real episode change clears the previous manual provider preference');
  assert.equal(player.manualSourceAutoUpgradeBlocked, false, 'the priority rule is re-enabled on the next episode');
  assert.equal(player.lateSourceUpgradeInFlight, false, 'a new episode clears any old source switch lock');
  assert.equal(player.lateSourceUpgradeAttempted, false, 'a new episode gets one fresh automatic cutover');
  assert.equal(player.lateSourceUpgradeLoadSeq, 0);
  assert.equal(player.lateSourceUpgradePending, false);
  player.manualSourceGroup = 'source-7';
  player.manualSourceAutoUpgradeBlocked = true;
  player.lateSourceUpgradeAttempted = true;
  player.lateSourceUpgradeInFlight = true;
  player.lateSourceUpgradeLoadSeq = 11;
  player.lateSourceUpgradePending = true;
  await player.loadEpisode(1, 2);
  assert.equal(player.manualSourceAutoUpgradeBlocked, true, 'reselecting the same episode must preserve the viewer\'s manual pin');
  assert.equal(player.lateSourceUpgradeInFlight, true, 'reselecting the same episode must not clear its active source switch');
  assert.equal(player.lateSourceUpgradeAttempted, true, 'reselecting the same episode keeps its automatic-cutover budget');
  assert.equal(player.lateSourceUpgradeLoadSeq, 11);
  assert.equal(player.lateSourceUpgradePending, true);

  console.log('✓ One capability-ranked source cutover per episode is preflighted, warmed before activation, preserves position, and respects manual quality and source picks.');
} finally {
  globalThis.fetch = originalFetch;
  if (hadDocument) globalThis.document = originalDocument;
  else delete globalThis.document;
}
