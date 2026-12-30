// A better source already listed or arriving in a later discovery wave may
// replace the active stream, preserve the playhead, and keep promoting as higher
// priorities become ready—without ever promoting a 4K row ahead of non-4K lanes.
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
const laterMultilingual = lane('later-multilingual', 'source-3', '1080p', [1080, 720], {
  multiAudio: true,
  availableAudioLangs: ['en', 'ja'],
});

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
  seeking: false,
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
  lateSourceUpgradeRetryTimer: null,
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
      sources: [laterMultilingual],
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
  assert.ok(player.sources.some((source) => source.id === laterMultilingual.id), 'the later, better lane must be merged');
  assert.equal(player.currentSource?.id, laterMultilingual.id,
    'the best verified lane from the pending source wave should become active');
  assert.equal(player.lateSourceUpgradeAttempted, true, 'the diagnostic flag records a successful warm preflight');
  assert.equal(loadCalls.length, 1, 'the best candidate from pending source waves is attached once');
  assert.equal(loadCalls[0].url, laterMultilingual.url);
  assert.equal(preparationCalls.length, 1, 'the best candidate is prepared before it can be attached');
  assert.equal(preparationCalls[0].id, laterMultilingual.id);
  assert.equal(preparationCalls[0].preferredLang, null);
  assert.equal(loadCalls[0].startHint, 418, 'the automatic switch must resume at the saved playhead');
  assert.equal(video.currentTime, 418, 'the viewer position must remain unchanged');
  assert.equal(emitted.filter((entry) => entry.event === 'sourceChange').length, 1);
  assert.equal(emitted.find((entry) => entry.event === 'sourceChange')?.payload?.manual, false);

  // A 4K candidate stays behind the already selected non-4K source even when
  // it advertises adaptive quality and additional audio languages.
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
  assert.equal(player.currentSource?.id, laterMultilingual.id,
    'a 4K adaptive source cannot replace the higher-priority non-4K source');
  assert.equal(loadCalls.length, 1, 'a lower-priority 4K row never causes another automatic cutover');
  assert.equal(preparationCalls.length, 1, '4K-last candidates are not warmed while a non-4K source is active');

  // Regression for the Quality & Server screenshot: Source 6 reports Hindi,
  // but Source 2 has a measured three-quality ladder and no measured audio
  // metadata. The same hard priority must select Source 2 for a late upgrade.
  const screenshotSource6 = lane('source-6-reported', 'source-6', '1080p', undefined, {
    type: 'hls',
    reportedAudioLangs: ['en', 'hi', 'te'],
  });
  const screenshotSource2 = lane('source-2-three-qualities', 'source-2', '1080p', [1080, 720, 480]);
  player.sources = [screenshotSource6, screenshotSource2];
  player.currentSource = screenshotSource6;
  player.currentAudio = null;
  player.desiredAudioLang = 'hi';
  player.manualSourceGroup = null;
  player.manualSourceAutoUpgradeBlocked = false;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.lateSourceUpgradeAttempted = false;
  player.qualityMode = 'auto';
  player.video.readyState = 4;
  player.video.paused = false;
  player.canPreProbeViaFetch = () => true;
  loadCalls.length = 0;
  preparationCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, screenshotSource2.id,
    'Source 2’s measured multi-quality ladder outranks Source 6’s report-only Hindi match during a late upgrade');
  assert.deepEqual(preparationCalls.map(call => call.id), [screenshotSource2.id],
    'the Source 2 candidate is the only source warmed for the screenshot regression');
  assert.equal(preparationCalls[0]?.preferredLang, null,
    'reported Hindi is not passed as a verified target track on Source 2');
  assert.equal(loadCalls.length, 1, 'the ranked Source 2 source is activated once');

  // Screenshot-shaped startup: Source 1 is a 480p fallback with only a
  // provider-reported Hindi claim; Source 2 has a measured 2-quality bilingual
  // ladder; Source 6 has 3 qualities but this browser has learned it often
  // buffers. A playing mobile element can report HAVE_CURRENT_DATA (2) without
  // HAVE_FUTURE_DATA (3), and must not deadlock the off-stream promotion.
  const startupScreenshotSource1 = lane('screenshot-source-1', 'source-1', '480p', undefined, {
    type: 'hls',
    reportedAudioLangs: ['hi'],
  });
  const startupScreenshotSource2 = lane('screenshot-source-2', 'source-2', '1080p', [1080, 720], {
    multiAudio: true,
    availableAudioLangs: ['en', 'hi'],
  });
  const startupScreenshotSource6 = lane('screenshot-source-6', 'source-6', '1080p', [1080, 720, 480], {
    multiAudio: true,
    availableAudioLangs: ['en', 'hi'],
  });
  player.sources = [startupScreenshotSource6, startupScreenshotSource1, startupScreenshotSource2];
  player.currentSource = startupScreenshotSource1;
  player.currentAudio = null;
  player.desiredAudioLang = 'hi';
  player.manualSourceGroup = null;
  player.manualSourceAutoUpgradeBlocked = false;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.lateSourceUpgradeProbeRetryAfter.clear();
  player.qualityMode = 'auto';
  player.video.readyState = 2;
  player.video.paused = false;
  player.video.ended = false;
  player.video.seeking = false;
  player.sourceBufferingHistory = new Map([['source-6', {
    stallCount: 2,
    totalStallMs: 8_000,
    updatedAt: Date.now(),
  }]]);
  assert.equal(player.isSourceBufferingProne('source-6'), true,
    'the regression marks Source 6 as often buffering on this browser');
  player.reorderSourcesHierarchy('hi');
  preparationCalls.length = 0;
  loadCalls.length = 0;
  player.prewarmSourceSwitch = async (candidate, preferredLang) => {
    preparationCalls.push({ id: candidate.id, preferredLang });
    return true;
  };
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(player.currentSource?.id, startupScreenshotSource2.id,
    'Auto promotes the measured Source 2 ladder even when active playback only has HAVE_CURRENT_DATA');
  assert.deepEqual(preparationCalls.map(call => call.id), [startupScreenshotSource2.id],
    'Source 2 wins the hard hierarchy and the known-buffering Source 6 is not warmed');
  assert.equal(loadCalls.length, 1, 'the best screenshot source is attached once');
  assert.equal(player.getSources()[0]?.id, startupScreenshotSource2.id,
    'the displayed source order agrees with the automatic promotion');

  // Report-only HLS lanes remain eligible for a quality upgrade when they do
  // not displace a confirmed language choice; the claim is not passed to the
  // warmup as though it were an engine-confirmed target rendition.
  const activeEnglishHls = lane('active-english-hls', 'source-1', '720p', undefined, {
    type: 'hls', audioLang: 'en', availableAudioLangs: ['en'],
  });
  const reportOnlyHindiHls = lane('report-only-hindi-hls', 'source-2', '1080p', undefined, {
    type: 'hls', reportedAudioLangs: ['hi'],
  });
  player.sources = [activeEnglishHls, reportOnlyHindiHls];
  player.currentSource = activeEnglishHls;
  player.currentAudio = null;
  player.desiredAudioLang = 'hi';
  player.sourceBufferingHistory = new Map();
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.lateSourceUpgradeProbeRetryAfter.clear();
  player.lateSourceUpgradeAttempted = false;
  player.qualityMode = 'auto';
  player.video.readyState = 2;
  player.video.paused = false;
  preparationCalls.length = 0;
  loadCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(player.currentSource?.id, reportOnlyHindiHls.id,
    'the better report-only HLS quality lane is not filtered from automatic promotion');
  assert.deepEqual(preparationCalls.map(call => call.id), [reportOnlyHindiHls.id]);
  assert.equal(preparationCalls[0]?.preferredLang, null,
    'a report-only Hindi claim is not treated as a confirmed warmup rendition');

  // A source already present in the initial list is considered when playback
  // becomes healthy, even if no source-hydration update happens afterwards.
  player.sources = [active720, laterMultilingual];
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
  assert.equal(player.currentSource?.id, laterMultilingual.id,
    'the playing event promotes the best source even while the UI buffering flag is not cleared yet');
  assert.equal(loadCalls.length, 1);

  // A better lane discovered during a seek must wait for a stable playhead, then
  // retry automatically on `seeked` rather than remaining pending forever.
  player.sources = [active720, laterMultilingual];
  player.currentSource = active720;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.lateSourceUpgradeAttempted = false;
  player.lateSourceUpgradeProbeRetryAfter.clear();
  player.manualSourceGroup = null;
  player.manualSourceAutoUpgradeBlocked = false;
  player.qualityMode = 'auto';
  player.desiredAudioLang = null;
  player.currentAudio = null;
  video.readyState = 4;
  video.paused = false;
  video.ended = false;
  video.seeking = true;
  video.currentTime = 627;
  loadCalls.length = 0;
  preparationCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  assert.equal(player.currentSource?.id, active720.id, 'the source is not replaced while the viewer is seeking');
  assert.equal(player.lateSourceUpgradePending, true, 'the better-source request remains pending during the seek');
  assert.equal(loadCalls.length, 0, 'no source attaches while the playhead is moving');
  video.seeking = false;
  mediaListeners.get('seeked')?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.currentSource?.id, laterMultilingual.id,
    'the pending promotion resumes automatically when the seek completes');
  assert.equal(loadCalls.length, 1, 'the settled playhead triggers exactly one automatic source attach');
  assert.equal(loadCalls[0]?.startHint, 627, 'promotion after a seek resumes at the new playhead');
  video.currentTime = 418; // restore the common fixture position for later cases

  // A URL audio language affects initial resolution only; later automatic
  // source upgrades use the normal ladder-first ranking instead of treating
  // that URL hint as a persistent hard language tier.
  const urlHintHighEnglish = lane('url-hint-high-en', 'source-4', '1440p', [1440, 1080], {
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
  const multilingual480Fallback = lane('multilingual-480-fallback', 'source-test', '480p', undefined, {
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
  const fixedHindi = lane('fixed-hindi-2160', 'source-test', '2160p', undefined, {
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
  const unverifiedMultilingual = {
    ...laterMultilingual,
    id: 'unverified-multilingual',
    sourceId: 'source-4',
    url: '/api/v1/stream?id=unverified-multilingual',
    fingerprint: 'fp-unverified-multilingual',
    livenessUnverified: true,
  };
  player.sources = [active720, unverifiedMultilingual];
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
  const preflightMultilingual = { ...unverifiedMultilingual, id: 'preflight-multilingual', url: '/api/v1/stream?id=preflight-multilingual', fingerprint: 'fp-preflight-multilingual' };
  const current4KFallback = lane('current-4k-startup-fallback', 'source-9', '2160p', [2160, 1080]);
  player.sources = [current4KFallback, preflightMultilingual];
  player.currentSource = current4KFallback;
  player.lateSourceUpgradeAttempted = false;
  player.canPreProbeViaFetch = () => true;
  let preflightCalls = 0;
  player.probeCandidateViaFetch = async (option, _targetLang, _signal, _timeoutMs, applyMetadata) => {
    preflightCalls += 1;
    assert.equal(option.id, preflightMultilingual.id);
    assert.equal(applyMetadata, true, 'the preflight records any fresh manifest evidence');
    return { ok: true, loadFailed: false, rttMs: 1 };
  };
  loadCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(preflightCalls, 1, 'the unverified best candidate is checked off-stream exactly once');
  assert.equal(preflightMultilingual.livenessUnverified, undefined, 'a positive browser preflight upgrades the liveness evidence');
  assert.equal(player.currentSource?.id, preflightMultilingual.id,
    'a non-4K source is automatically promoted once it passes preflight over a 4K startup fallback');
  assert.equal(loadCalls.length, 1);
  assert.equal(loadCalls[0].startHint, 418, 'preflight and promotion preserve the viewer position');

  // A failed higher-ranked warm-up never cuts over, but another eligible
  // candidate is attempted immediately and the failed lane is cooled down.
  const failedWarmupCandidate = lane('warmup-fails-first', 'source-10', '1080p', [1080, 720], {
    multiAudio: true,
    availableAudioLangs: ['en', 'ja'],
  });
  const warmupFallback = lane('warmup-fallback', 'source-11', '1080p', [1080, 720], {
    audioLang: 'hi',
    availableAudioLangs: ['hi'],
  });
  player.clearLateSourceUpgradeProbe();
  player.clearLateSourceUpgradeInFlight();
  player.currentSource = active720;
  player.sources = [active720, failedWarmupCandidate, warmupFallback];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeAttempted = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.manualSourceGroup = null;
  player.manualSourceAutoUpgradeBlocked = false;
  player.pendingSourceGroups = [];
  player.qualityMode = 'auto';
  player.video.readyState = 4;
  player.video.paused = false;
  let failedWarmups = 0;
  player.prewarmSourceSwitch = async (candidate, preferredLang) => {
    preparationCalls.push({ id: candidate.id, preferredLang });
    if (candidate.id === failedWarmupCandidate.id) {
      failedWarmups += 1;
      return false;
    }
    return true;
  };
  loadCalls.length = 0;
  preparationCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(failedWarmups, 1, 'the highest-ranked candidate gets one failed warm-up');
  assert.equal(player.currentSource?.id, warmupFallback.id,
    'a lower-ranked but ready candidate is promoted rather than leaving playback stuck');
  assert.deepEqual(preparationCalls.map(call => call.id), [failedWarmupCandidate.id, warmupFallback.id],
    'the failed row is skipped while the next eligible priority is prepared');
  assert.equal(loadCalls.length, 1, 'only the successful fallback is attached');
  assert((player.lateSourceUpgradeProbeRetryAfter.get(player.lateSourceUpgradeKey(failedWarmupCandidate)) ?? 0) > Date.now(),
    'a failed warm-up receives a bounded retry cooldown');
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failedWarmups, 1, 'metadata events cannot immediately hammer the failed candidate');
  player.clearLateSourceUpgradeProbe();
  player.clearLateSourceUpgradeInFlight();

  // The cooldown is retried by its timer. The diagnostic flag is not a one-cutover
  // budget, so a candidate can be promoted after it becomes ready later.
  const retryCandidate = lane('retry-after-cooldown', 'source-12', '1080p', [1080, 720], {
    multiAudio: true,
    availableAudioLangs: ['en', 'hi'],
  });
  player.currentSource = active720;
  player.sources = [active720, retryCandidate];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeAttempted = true;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.qualityMode = 'auto';
  player.video.readyState = 4;
  player.video.paused = false;
  let retryWarmups = 0;
  player.prewarmSourceSwitch = async () => {
    retryWarmups += 1;
    return retryWarmups > 1;
  };
  loadCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retryWarmups, 1, 'the temporarily unready candidate is warmed once before cooldown');
  const retryKey = player.lateSourceUpgradeKey(retryCandidate);
  assert((player.lateSourceUpgradeProbeRetryAfter.get(retryKey) ?? 0) > Date.now());
  player.lateSourceUpgradeProbeRetryAfter.set(retryKey, Date.now() - 1);
  player.scheduleLateSourceUpgradeRetry(1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(retryWarmups, 2, 'the retry timer rechecks the candidate after cooldown');
  assert.equal(player.currentSource?.id, retryCandidate.id, 'a newly ready higher-ranked source is promoted on retry');
  assert.equal(loadCalls.length, 1);
  assert.equal(player.lateSourceUpgradeAttempted, true, 'later automatic upgrades remain permitted after a prior success');
  player.clearLateSourceUpgradeProbe();
  player.clearLateSourceUpgradeInFlight();

  // A better row that arrives during warm-up supersedes the stale candidate;
  // automatic upgrades can then continue to an even better later row.
  const warmingLower = lane('warming-lower-priority', 'source-13', '1080p', [1080, 720], {
    audioLang: 'hi',
    availableAudioLangs: ['hi'],
  });
  const arrivedBetter = lane('arrived-better-priority', 'source-14', '1080p', [1080, 720], {
    multiAudio: true,
    availableAudioLangs: ['en', 'hi'],
  });
  player.currentSource = active720;
  player.sources = [active720, warmingLower];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeAttempted = true;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.qualityMode = 'auto';
  player.video.readyState = 4;
  player.video.paused = false;
  let releaseLowerWarmup;
  player.prewarmSourceSwitch = (candidate, preferredLang) => {
    preparationCalls.push({ id: candidate.id, preferredLang });
    if (candidate.id === warmingLower.id) {
      return new Promise(resolve => { releaseLowerWarmup = resolve; });
    }
    return Promise.resolve(true);
  };
  preparationCalls.length = 0;
  loadCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(preparationCalls[0]?.id, warmingLower.id, 'the initially best available row starts warming');
  player.sources.push(arrivedBetter);
  releaseLowerWarmup(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(player.currentSource?.id, arrivedBetter.id,
    'the candidate list is re-ranked after warm-up and the newly arrived better row wins');
  assert.deepEqual(preparationCalls.map(call => call.id), [warmingLower.id, arrivedBetter.id]);
  assert.equal(loadCalls.length, 1, 'the stale, lower-ranked row is never attached');

  const arrivedBest = lane('arrived-best-1440', 'source-15', '1440p', [1440, 1080], {
    multiAudio: true,
    availableAudioLangs: ['en', 'hi'],
  });
  player.sources.push(arrivedBest);
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(player.currentSource?.id, arrivedBest.id,
    'a second strictly higher-ranked source may promote after the first automatic upgrade');
  assert.equal(loadCalls.length, 2, 'both upward-only automatic promotions occur');
  player.clearLateSourceUpgradeProbe();
  player.clearLateSourceUpgradeInFlight();

  player.currentSource = active720;
  player.sources = [active720];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeAttempted = false; // isolated new episode
  player.lateSourceUpgradeProbeInFlight = false;
  player.lateSourceUpgradeProbeRetryAfter.clear();
  player.prewarmSourceSwitch = async () => true;

  player.sources = [active720, {
    ...laterMultilingual,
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

  // A viewer can explicitly confirm Hindi on the first verified fallback while
  // a slower source group is still resolving. Recovery-group arrivals must run
  // the same automatic promotion check as the polling/wave hydration path.
  const recoveryFallback = lane('recovery-fallback', 'source-1', '480p', undefined, {
    type: 'hls', audioLang: 'hi', availableAudioLangs: ['hi'], runtimeMatch: true,
  });
  const recoveredAdaptiveHindi = lane('recovered-adaptive-hindi', 'source-2', '1080p', [1080, 720], {
    multiAudio: true, availableAudioLangs: ['en', 'hi'], runtimeMatch: true,
  });
  const recoveryVideoListeners = new Map();
  const recoveryVideo = {
    currentTime: 418, duration: 7_200, paused: false, ended: false, readyState: 4,
    seeking: false, muted: false, volume: 1, playbackRate: 1,
    addEventListener(type, listener) { recoveryVideoListeners.set(type, listener); },
    removeEventListener() {}, removeAttribute() {}, load() {},
    async play() { this.paused = false; }, pause() { this.paused = true; },
  };
  const recoveryEmitted = [];
  const recoveryLoads = [];
  const recoveryPreparations = [];
  const recoveryPlayer = Object.create(ElfuraPlayer.prototype);
  Object.assign(recoveryPlayer, {
    sources: [], sourceGroups: [], pendingSourceGroups: [], currentSource: null,
    currentAudio: null, audioTracks: [{
      id: 'native:hi', kind: 'native', lang: 'hi', label: 'Hindi', ref: 0, default: true,
    }], subtitleTracks: [], failedSourceIds: new Set(), failedFingerprints: new Set(),
    measuredRttByFp: new Map(), desiredAudioLang: null, initialAudioApplied: false,
    initialAudioPreferenceDispatch: false, urlAudioPreferenceOverridden: false,
    audioSelectionInFlight: 0, audioSearchSeq: 0, audioRequestSeq: 0,
    audioSearchInflight: new Map(), activeProbe: null, hls: { audioTrack: 0 }, dash: null,
    HlsClass: null, DashClass: null, qualityLevels: [], qualityMode: 'auto', effectiveHeight: 0,
    fatalCount: 0, engineLoadSeq: 0, engineKind: null, episodeGeneration: 0,
    resolveGeneration: 0, manualSourceGroup: null, manualSourceAutoUpgradeBlocked: false,
    lateHydrationToken: 0, lateSourceUpgradeInFlight: false, lateSourceUpgradeAttempted: false,
    lateSourceUpgradeLoadSeq: 0, lateSourceUpgradePending: false, lateSourceUpgradeDeferredAt: 0,
    lateSourceUpgradeTimer: null, lateSourceUpgradeRetryTimer: null,
    lateSourceUpgradeProbeInFlight: false, lateSourceUpgradeProbeSeq: 0,
    lateSourceUpgradeProbeRetryAfter: new Map(), codecSupportCache: new Map(),
    exhaustedRecoveryAttempted: false, exhaustedRecoveryInFlight: false,
    sourceMetadataProbeKeys: new Set(), resolveAbort: null, destroyed: false,
    video: recoveryVideo, shell: { dataset: { buffering: 'false' } },
    input: {
      config: {
        tmdb: '123', mediaType: 'movie', api: '/api/v1/playback',
        pltoken: 'fixture-token', persistAudio: false, persistSubs: false,
      },
      provenance: { lang: 'default' },
    },
    externalAudio: { deactivate() {}, destroy() {}, muted: false, setMuted: () => false },
    bus: { clear() {} }, renderer: null, cues: [], currentSubtitle: null, zoomMode: 'fit',
    attemptPulseAt: 0,
    emit(event, payload) { recoveryEmitted.push({ event, payload }); },
    mergeNativeAudio() {}, resolveSourceOption(option) { return option; },
    prefetchArtwork: async () => {}, scheduleSourceMetadataHydration() {},
    switchHlsAudioTrack: async trackId => trackId === 0,
    async prewarmSourceSwitch(option, preferredLang) {
      recoveryPreparations.push({ id: option.id, preferredLang });
      return true;
    },
    async load(url, typeHint, startHint) {
      recoveryLoads.push({ url, typeHint, startHint });
      this.engineLoadSeq += 1;
      // Engine teardown clears source-specific confirmations. The new source
      // must confirm its own active track before it is shown as selected.
      this.currentAudio = null;
    },
  });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async rawUrl => {
    const url = new URL(String(rawUrl));
    if (url.pathname === '/api/v1/playback' && url.searchParams.get('source') === 'source-2') {
      return Response.json({ ok: true, sources: [recoveredAdaptiveHindi] });
    }
    if (url.pathname === '/api/v1/playback') {
      return Response.json({
        ok: true, primary: recoveryFallback, sources: [recoveryFallback],
        sourceGroups: ['source-2'], pendingSources: [], waveUpdates: false,
      });
    }
    throw new Error(`unexpected recovery request ${url.pathname}`);
  };
  try {
    await recoveryPlayer.resolveFromBackend();
    assert.equal(recoveryPlayer.currentSource?.id, recoveryFallback.id,
      'the fast verified fallback starts before the slower source group');
    assert.equal(await recoveryPlayer.setAudio('hi'), true,
      'the viewer explicitly selects and confirms Hindi on the fallback');
    assert.equal(recoveryPlayer.currentAudio?.lang, 'hi');
    assert.equal(recoveryPlayer.desiredAudioLang, 'hi');

    const deadline = Date.now() + 5_000;
    while (!recoveryPlayer.sources.some(source => source.id === recoveredAdaptiveHindi.id) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(recoveryPlayer.sources.some(source => source.id === recoveredAdaptiveHindi.id),
      'the delayed recovery group adds its verified adaptive Hindi source');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(recoveryPlayer.currentSource?.id, recoveredAdaptiveHindi.id,
      'a late recovery-group source promotes playback even after explicit language selection');
    assert.equal(recoveryPreparations.at(-1)?.id, recoveredAdaptiveHindi.id,
      'the recovery candidate is prewarmed as an automatic language/source upgrade');
    assert.equal(recoveryPreparations.at(-1)?.preferredLang, 'hi',
      'late candidate preparation uses the explicit Hindi preference');
    assert.equal(recoveryPlayer.desiredAudioLang, 'hi',
      'the viewer\'s chosen language remains the desired track across promotion');
    assert.equal(recoveryPlayer.currentAudio, null,
      'a source-specific audio confirmation is not carried across the engine reattach');
    assert.equal(recoveryLoads.length, 2, 'the fallback and then the late adaptive source are attached once each');
    assert.equal(recoveryLoads[1]?.startHint, 418, 'late promotion preserves the viewer\'s playhead');
    assert.equal(recoveryVideo.currentTime, 418);
    assert.equal(recoveryPlayer.manualSourceAutoUpgradeBlocked, false,
      'an explicit audio-language choice does not pin the fallback source');
  } finally {
    recoveryPlayer.resolveAbort?.abort();
    recoveryPlayer.clearLateSourceUpgradeProbe();
    recoveryPlayer.clearLateSourceUpgradeWait();
    recoveryPlayer.clearLateSourceUpgradeInFlight();
    globalThis.fetch = previousFetch;
  }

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
  // Reproduce an automatic/manual mismatch for the exact same cross-origin HLS
  // option. Manual selection attaches it directly, while auto-promotion used to
  // discard it before prewarming because `canPreProbeViaFetch` was same-origin only.
  const crossOriginHls = lane('cross-origin-hls', 'source-20', '1080p', [1080, 720], {
    url: 'https://media.example/master.m3u8',
    multiAudio: true,
    availableAudioLangs: ['en', 'hi'],
  });
  player.sources = [active720, crossOriginHls];
  player.currentSource = active720;
  player.manualSourceGroup = null;
  player.manualSourceAutoUpgradeBlocked = false;
  player.pendingSourceGroups = [];
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeInFlight = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.lateSourceUpgradeProbeRetryAfter.clear();
  player.qualityMode = 'auto';
  player.desiredAudioLang = null;
  player.video.readyState = 4;
  player.video.paused = false;
  player.video.seeking = false;
  player.canPreProbeViaFetch = () => false;
  assert.equal(player.canPrewarmSourceSwitch(crossOriginHls), true,
    'CORS-capable external HLS remains eligible for bounded automatic warm-up');
  player.prewarmSourceSwitch = async (candidate, preferredLang) => {
    preparationCalls.push({ id: candidate.id, preferredLang });
    return true;
  };
  loadCalls.length = 0;
  preparationCalls.length = 0;
  player.maybeUpgradeToBetterLateSource();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(player.currentSource?.id, crossOriginHls.id,
    'automatic promotion can activate the same cross-origin source that is manually selectable');
  assert.deepEqual(preparationCalls.map(call => call.id), [crossOriginHls.id]);
  assert.equal(loadCalls.length, 1);
  const automaticActivation = { url: loadCalls[0].url, typeHint: loadCalls[0].typeHint };

  player.clearLateSourceUpgradeInFlight();
  player.currentSource = active720;
  player.lateSourceUpgradePending = false;
  player.lateSourceUpgradeProbeInFlight = false;
  player.failedSourceIds.clear();
  player.failedFingerprints.clear();
  loadCalls.length = 0;
  assert.equal(await player.setSource(crossOriginHls.id), true,
    'manual selection of the same option remains supported');
  assert.deepEqual(
    { url: loadCalls[0].url, typeHint: loadCalls[0].typeHint },
    automaticActivation,
    'automatic and manual activation use the same source URL and engine type',
  );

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
  assert.equal(player.lateSourceUpgradeAttempted, false, 'a new episode resets the diagnostic upgrade flag');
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
  assert.equal(player.lateSourceUpgradeAttempted, true, 'reselecting the same episode preserves the diagnostic upgrade flag');
  assert.equal(player.lateSourceUpgradeLoadSeq, 11);
  assert.equal(player.lateSourceUpgradePending, true);

  console.log('✓ Capability-ranked late upgrades preserve position, retry readiness safely, supersede stale warm-ups, keep 4K last, and respect manual picks.');
} finally {
  player.clearLateSourceUpgradeProbe();
  player.clearLateSourceUpgradeWait();
  player.clearLateSourceUpgradeInFlight();
  globalThis.fetch = originalFetch;
  if (hadDocument) globalThis.document = originalDocument;
  else delete globalThis.document;
}
