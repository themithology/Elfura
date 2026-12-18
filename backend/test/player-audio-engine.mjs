// Focused regressions for engine-confirmed audio switching. The media engines
// are small event adapters here; real browser/provider integration is covered
// separately by the opt-in browser diagnostics.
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

const { ElfuraPlayer } = await buildModule('src/core/player.ts');
const { ExternalAudioSync } = await buildModule('src/core/audio.ts');
globalThis.window = {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
};

function makeEventBus() {
  const listeners = new Map();
  return {
    on(event, fn) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
  };
}

function makePlayer({ audioTracks, hls = null, dash = null, HlsClass = null, DashClass = null }) {
  const player = Object.create(ElfuraPlayer.prototype);
  Object.assign(player, {
    sources: [],
    currentSource: { id: 'fixture-source', sourceId: 'source-1', multiAudio: true },
    currentAudio: audioTracks[0] ?? null,
    audioTracks,
    failedSourceIds: new Set(),
    failedFingerprints: new Set(),
    measuredRttByFp: new Map(),
    desiredAudioLang: null,
    initialAudioApplied: false,
    audioSearchSeq: 0,
    audioRequestSeq: 0,
    activeProbe: null,
    destroyed: false,
    hls,
    dash,
    HlsClass,
    DashClass,
    video: { currentTime: 0, paused: true, readyState: 2, muted: false, volume: 1 },
    shell: { dataset: {} },
    input: { config: { persistAudio: false } },
    externalAudio: { deactivate() {}, muted: false },
    emittedEvents: [],
    emit(event, payload) { this.emittedEvents.push({ event, payload }); },
    reorderSourcesHierarchy() {},
    recordDiscoveredAudioLangs() {},
  });
  return player;
}

// A report-only source choice may express intent, but getState never exposes it
// as the engine-confirmed active language or track.
{
  const player = makePlayer({ audioTracks: [] });
  const reportedTrack = {
    id: 'source:hi', kind: 'source', lang: 'hi', label: 'Hindi',
    ref: 'hi', reported: true,
  };
  Object.assign(player, {
    currentAudio: reportedTrack,
    desiredAudioLang: 'hi',
    input: { config: { lang: 'hi', persistAudio: false } },
    video: {
      currentTime: 0, duration: 0, paused: true, ended: false,
      buffered: { length: 0 }, volume: 1, playbackRate: 1,
    },
    effectiveHeight: 0,
    qualityMode: 'auto',
    zoomMode: 'fit',
    audioBoostPct: 100,
    subtitleOffsetSec: 0,
    currentSubtitle: null,
    renderer: null,
    isFullscreenActive: () => false,
    canRequestFullscreen: () => false,
  });
  const state = player.getState();
  assert.equal(state.audioId, null);
  assert.equal(state.audioLang, null,
    'provider-reported language is not presented as confirmed playback');
  assert.equal(state.preferredAudioLang, 'hi',
    'the requested Hindi preference remains available independently');
}

// Repeated HTTP or playlist/fragment request errors from a playing HLS lane
// must escape the retry loop even when hls.js reports each error as non-fatal.
{
  const player = Object.create(ElfuraPlayer.prototype);
  player.recentHlsRequestFailures = [];
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadError', 403, 1_000), false);
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadError', 403, 2_000), false,
    'a single transient pair does not immediately abandon a source');
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadError', 403, 3_000), true,
    'three repeated forbidden media responses in the rolling window demote the source');
  player.recentHlsRequestFailures = [];
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadError', 404, 1_000), false,
    'one missing media fragment stays below the fast-fail threshold');
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadError', 404, 2_000), true,
    'a repeated missing media fragment triggers fast source failover');
  player.recentHlsRequestFailures = [];
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadError', 502, 1_000), false,
    'the relay retries one known-bad upstream response before the player reacts');
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadError', 502, 2_000), true,
    'repeated relay 502 responses trigger fast source failover after bounded relay retries');
  player.recentHlsRequestFailures = [];
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('subtitleTrackLoadError', 404, 1_000), false,
    'a missing optional resource is not treated as an authorization/rate-limit burst');
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('audioTrackLoadTimeOut', 429, 2_000), false);
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('levelLoadTimeOut', 503, 3_000), false);
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadError', 403, 23_001), false,
    'old failures outside the rolling window do not accumulate');
  player.recentHlsRequestFailures = [];
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('levelLoadTimeOut', Number.NaN, 30_000), false);
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('audioTrackLoadTimeOut', Number.NaN, 31_000), false);
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('fragLoadTimeOut', Number.NaN, 32_000), true,
    'repeated playlist/fragment timeouts also escape a dead lane without HTTP status metadata');
  assert.equal(player.shouldFailoverRepeatedHlsRequestFailure('bufferStalledError', Number.NaN, 33_000), false,
    'buffer/decoder errors are handled by stall recovery, not request-failure counting');
}

// HLS: a property assignment is not success; the engine must emit the matching
// AUDIO_TRACK_SWITCHED event. A missing acknowledgement rolls the index back.
{
  const events = makeEventBus();
  const hls = {
    ...events,
    audioTracks: [
      { id: 0, lang: 'en', name: 'English' },
      { id: 1, lang: 'hi', name: 'Hindi' },
    ],
    _audioTrack: 0,
    suppressSwitch: false,
    get audioTrack() { return this._audioTrack; },
    set audioTrack(id) {
      this._audioTrack = id;
      if (!this.suppressSwitch) queueMicrotask(() => this.emit('audioTrackSwitched', 'audioTrackSwitched', { id }));
    },
  };
  const native = [
    { id: 'native:0', kind: 'native', lang: 'en', label: 'English', ref: 0 },
    { id: 'native:1', kind: 'native', lang: 'hi', label: 'Hindi', ref: 1 },
  ];
  const player = makePlayer({
    audioTracks: native,
    hls,
    HlsClass: { Events: { AUDIO_TRACK_SWITCHED: 'audioTrackSwitched' } },
  });

  assert.equal(await player.setAudio('native:1'), true);
  assert.equal(hls.audioTrack, 1);
  assert.equal(player.currentAudio.lang, 'hi');
  assert.equal(player.emittedEvents.filter(({ event }) => event === 'audioChange').length, 1);

  hls.suppressSwitch = true;
  const requestSeq = player.audioRequestSeq;
  assert.equal(await player.switchHlsAudioTrack(0, requestSeq, 10), false);
  assert.equal(hls.audioTrack, 1, 'failed HLS switch should restore the last confirmed rendition');

  player.currentAudio = null;
  assert.equal(await player.switchHlsAudioTrack(1, requestSeq, 10), false,
    'a selected HLS index without the switched event is not confirmed');
  assert.equal(player.currentAudio, null);

  player.currentAudio = native[1];
  player.switchHlsAudioTrack = async () => false;
  assert.equal(await player.setAudio('native:0'), false, 'an unconfirmed native switch is not reported as successful');
  assert.equal(player.currentAudio.lang, 'hi', 'failed switch preserves the last confirmed selection');
  assert.equal(player.emittedEvents.filter(({ event }) => event === 'audioChange').length, 1, 'failed switch emits no audioChange event');
}

// Source 3 can carry provider-reported languages without proving that its
// active, unlabelled audio stream is actually one of them. Selecting that same
// report-only source must not change the selected-language label or emit a
// successful audioChange without an engine switch.
{
  const claimedSource = {
    id: 'source-3:reported',
    sourceId: 'source-3',
    type: 'hls',
    url: '/fixture/source-3-reported.m3u8',
    quality: '1080p',
    multiAudio: false,
    reportedAudioLangs: ['hi'],
    audioTracks: [],
    subtitles: [],
  };
  const nativeTrack = { id: 'native:0', kind: 'native', lang: 'und', label: 'Audio', ref: 0 };
  const reportedChoice = { id: 'source:hi', kind: 'source', lang: 'hi', label: 'Hindi', ref: 'hi' };
  const player = makePlayer({ audioTracks: [nativeTrack, reportedChoice] });
  Object.assign(player, {
    sources: [claimedSource],
    currentSource: claimedSource,
    currentAudio: nativeTrack,
    video: { currentTime: 12, paused: true, readyState: 2, muted: false, volume: 1 },
    shell: { dataset: {} },
    input: { config: { persistAudio: false, audioTracks: [], subsrc: [] } },
  });
  let engineProbeCount = 0;
  player.canPreProbeViaFetch = () => false;
  player.probeRawCandidateForLanguage = async () => {
    engineProbeCount++;
    return { ok: true };
  };

  assert.equal(await player.setAudio('source:hi'), false,
    'a provider report cannot confirm the already-active unlabelled stream as Hindi');
  assert.equal(engineProbeCount, 0,
    'the exact same report-only media is not reattached as if it were a different language');
  assert.equal(player.currentAudio.id, 'native:0', 'the active audio label remains unchanged');
  assert.equal(player.emittedEvents.filter(({ event }) => event === 'audioChange').length, 0,
    'no successful audioChange is emitted without an audible switch');
  const unavailable = player.emittedEvents.filter(({ event }) => event === 'audio:unavailable');
  assert.equal(unavailable.length, 1,
    'a manual unverified same-source language choice reports that it did not switch');
  assert.equal(unavailable[0].payload.manual, true,
    'unavailable feedback is explicitly associated with the manual choice');
}

// An automatic startup language probe may finish silently when the requested
// dub is unavailable; only an explicit viewer choice raises a toast/event.
{
  const source = {
    id: 'boot-multi', sourceId: 'source-1', label: 'Source 1', type: 'hls',
    url: '/fixture/boot-multi.m3u8', quality: 'auto', multiAudio: true,
    audioTracks: [], subtitles: [],
  };
  const player = makePlayer({ audioTracks: [] });
  const events = [];
  Object.assign(player, {
    sources: [source],
    currentSource: source,
    currentAudio: null,
    desiredAudioLang: null,
    initialAudioApplied: false,
    initialAudioPreferenceDispatch: false,
    video: { currentTime: 0, paused: true, readyState: 2, muted: false, volume: 1 },
    shell: { dataset: {} },
    input: { config: { persistAudio: false, audioTracks: [], subsrc: [] } },
    emit(event, payload) { events.push({ event, payload }); },
    canPreProbeViaFetch: () => false,
    async probeRawCandidateForLanguage() { return { ok: false, loadFailed: false }; },
    async activateSourceOption(option) { this.currentSource = option; },
  });
  assert.equal(await player.setInitialAudioPreference('hi'), false,
    'an unavailable startup preference does not become a successful audio selection');
  assert.equal(events.some(({ event }) => event === 'audio:searching' || event === 'audio:unavailable'), false,
    'automatic startup probes do not surface noisy language-search notices');
}

// A measured single-language source can satisfy a boot preference before its
// first frame without advertising that language as active playback prematurely.
{
  const source = {
    id: 'single-hi', sourceId: 'source-4', type: 'mp4', url: '/fixture/single-hi.mp4',
    audioLang: 'hi', multiAudio: false, audioTracks: [], subtitles: [],
  };
  const track = { id: 'source:hi', kind: 'source', lang: 'hi', label: 'Hindi', ref: 'hi' };
  const player = makePlayer({ audioTracks: [track] });
  Object.assign(player, {
    currentSource: source,
    sources: [source],
    currentAudio: null,
    desiredAudioLang: 'hi',
    video: { currentTime: 0, paused: true, readyState: 0, muted: false, volume: 1 },
    input: { config: { persistAudio: false, audioTracks: [], subsrc: [] } },
  });
  assert.equal(await player.setAudio('hi'), true, 'the measured source does not need a redundant language probe');
  assert.equal(player.currentAudio, null, 'a boot preference does not become active before media is ready');
  assert.equal(player.emittedEvents.filter(({ event }) => event === 'audioChange').length, 0);
  player.video.readyState = 2;
  player.video.paused = false;
  player.confirmSingleSourceAudio();
  assert.equal(player.currentAudio?.lang, 'hi', 'ready single-language playback confirms the source-level track');

  player.currentAudio = { id: 'native:0', kind: 'native', lang: 'und', label: 'Audio', ref: 0, default: true };
  player.audioTracks = [player.currentAudio, track];
  player.engineKind = 'native';
  player.confirmSingleSourceAudio();
  assert.equal(player.currentAudio?.lang, 'hi', 'single-source evidence can refine an unknown one-track native label');
}

// Native HLS (notably Safari's fallback path): enumerate AudioTrackList
// language/name metadata, honor the requested language, and switch the enabled
// rendition when the viewer chooses another native track.
{
  const trackListeners = new Map();
  const nativeTracks = [
    { language: 'eng', label: 'English Stereo', enabled: true },
    { language: 'und', label: 'हिन्दी 5.1', enabled: false },
  ];
  const audioTrackList = {
    length: nativeTracks.length,
    addEventListener(event, fn) {
      const set = trackListeners.get(event) ?? new Set();
      set.add(fn);
      trackListeners.set(event, set);
    },
    removeEventListener(event, fn) { trackListeners.get(event)?.delete(fn); },
    dispatch(event) { for (const fn of [...(trackListeners.get(event) ?? [])]) fn({ type: event }); },
  };
  nativeTracks.forEach((track, index) => { audioTrackList[index] = track; });
  const videoListeners = new Map();
  const video = {
    audioTracks: audioTrackList,
    currentTime: 0,
    paused: true,
    readyState: 0,
    muted: false,
    volume: 1,
    playbackRate: 1,
    addEventListener(event, fn) {
      const set = videoListeners.get(event) ?? new Set();
      set.add(fn);
      videoListeners.set(event, set);
    },
    removeEventListener(event, fn) { videoListeners.get(event)?.delete(fn); },
    dispatch(event) { for (const fn of [...(videoListeners.get(event) ?? [])]) fn({ type: event }); },
    canPlayType: () => 'maybe',
    play: async () => {},
    pause() {},
    removeAttribute() {},
  };
  const player = makePlayer({ audioTracks: [] });
  Object.assign(player, {
    video,
    currentSource: { id: 'native-hls', sourceId: 'source-1', multiAudio: true, audioTracks: [], subtitles: [] },
    desiredAudioLang: 'hi',
    initialAudioApplied: true,
    engineKind: 'native',
    engineLoadSeq: 41,
    input: { config: { autoplay: false, lang: 'hi', audioTracks: [], persistAudio: false } },
  });
  player.recordDiscoveredAudioLangs = ElfuraPlayer.prototype.recordDiscoveredAudioLangs;

  player.loadNative('/hls/master.m3u8', 41);
  video.dispatch('loadedmetadata');
  assert.deepEqual(player.audioTracks.filter(track => track.kind === 'native').map(track => track.lang), ['hi', 'en'],
    'native HLS language tags and unambiguous rendition names must become native choices');
  assert.equal(player.currentAudio?.lang, 'hi', 'the requested native HLS language is selected');
  assert.equal(nativeTracks[0].enabled, false);
  assert.equal(nativeTracks[1].enabled, true, 'the native HLS rendition is actually enabled');

  assert.equal(await player.setAudio('native:0'), true);
  assert.equal(player.currentAudio?.lang, 'en');
  assert.equal(nativeTracks[0].enabled, true, 'setAudio switches the native HLS rendition');
  assert.equal(nativeTracks[1].enabled, false);
  nativeTracks[1].enabled = true;
  player.refreshNativeAudioTracks(41, true);
  assert.equal(player.currentAudio, null,
    'ambiguous multiple enabled native tracks do not produce a guessed active language');
  player.clearNativeAudioTrackListeners();
}

// Native media also refuses to equate a report/manifest language list with a
// specific rendition when the browser exposes multiple unlabelled AudioTracks.
{
  const listeners = new Map();
  const nativeTracks = [
    { language: 'und', label: 'Audio 1', enabled: true },
    { language: 'und', label: 'Audio 2', enabled: false },
  ];
  const audioTrackList = {
    length: nativeTracks.length,
    addEventListener(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    removeEventListener(event, listener) { listeners.get(event)?.delete(listener); },
  };
  nativeTracks.forEach((track, index) => { audioTrackList[index] = track; });
  const videoListeners = new Map();
  const video = {
    audioTracks: audioTrackList,
    currentTime: 0,
    paused: true,
    readyState: 0,
    muted: false,
    volume: 1,
    playbackRate: 1,
    addEventListener(event, listener) {
      const set = videoListeners.get(event) ?? new Set();
      set.add(listener);
      videoListeners.set(event, set);
    },
    removeEventListener(event, listener) { videoListeners.get(event)?.delete(listener); },
    dispatch(event) {
      for (const listener of [...(videoListeners.get(event) ?? [])]) listener({ type: event });
    },
    canPlayType: () => 'maybe',
    play: async () => {},
    pause() {},
    removeAttribute() {},
  };
  const source = {
    id: 'source-3:measured-multi', sourceId: 'source-3', type: 'mp4',
    url: '/fixture/source-3-measured.mp4', multiAudio: true,
    availableAudioLangs: ['en', 'hi'], audioTracks: [], subtitles: [],
  };
  const player = makePlayer({ audioTracks: [] });
  let settled;
  const probe = { seq: 9, targetLang: 'hi', opt: source, settle(result) { settled = result; } };
  Object.assign(player, {
    video,
    sources: [source],
    currentSource: source,
    activeProbe: probe,
    desiredAudioLang: 'hi',
    initialAudioApplied: true,
    engineKind: 'native',
    engineLoadSeq: 52,
    input: { config: { autoplay: false, lang: null, audioTracks: [], persistAudio: false } },
  });
  player.loadNative(source.url, 52);
  video.dispatch('loadedmetadata');
  assert.deepEqual(settled, { ok: false, loadFailed: false },
    'measured language availability does not pick an unknown native track index');
  player.clearNativeAudioTrackListeners();
}

// A matching native language tag is still not a successful source selection if
// the browser refuses to enable that AudioTrack. The label must be active, not
// merely present in the track list.
{
  const listeners = new Map();
  const disabledTrack = {
    language: 'hi',
    label: 'Hindi',
    _enabled: false,
    get enabled() { return this._enabled; },
    set enabled(value) { if (!value) this._enabled = false; },
  };
  const audioTrackList = {
    length: 1,
    0: disabledTrack,
    addEventListener(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    removeEventListener(event, listener) { listeners.get(event)?.delete(listener); },
  };
  const videoListeners = new Map();
  const video = {
    audioTracks: audioTrackList,
    currentTime: 0,
    paused: true,
    readyState: 0,
    muted: false,
    volume: 1,
    playbackRate: 1,
    addEventListener(event, listener) {
      const set = videoListeners.get(event) ?? new Set();
      set.add(listener);
      videoListeners.set(event, set);
    },
    removeEventListener(event, listener) { videoListeners.get(event)?.delete(listener); },
    dispatch(event) { for (const listener of [...(videoListeners.get(event) ?? [])]) listener({ type: event }); },
    canPlayType: () => 'maybe',
    play: async () => {},
    pause() {},
    removeAttribute() {},
  };
  const source = {
    id: 'native-disabled-hi', sourceId: 'source-3', type: 'mp4',
    url: '/fixture/native-disabled-hi.mp4', multiAudio: true,
    availableAudioLangs: ['en', 'hi'], audioTracks: [], subtitles: [],
  };
  const player = makePlayer({ audioTracks: [] });
  let settled;
  const probe = { seq: 10, targetLang: 'hi', opt: source, settle(result) { settled = result; } };
  Object.assign(player, {
    video,
    sources: [source],
    currentSource: source,
    activeProbe: probe,
    desiredAudioLang: 'hi',
    initialAudioApplied: true,
    engineKind: 'native',
    engineLoadSeq: 53,
    input: { config: { autoplay: false, lang: 'hi', audioTracks: [], persistAudio: false } },
  });
  player.loadNative(source.url, 53);
  video.dispatch('loadedmetadata');
  assert.deepEqual(settled, { ok: false, loadFailed: false },
    'a language-matching track that remains disabled is not an engine-confirmed selection');
  assert.equal(disabledTrack.enabled, false);
  assert.notEqual(player.currentAudio?.lang, 'hi',
    'native metadata and the requested preference cannot label a track the browser refused to enable');
  assert.equal(player.desiredAudioLang, 'hi');
  player.clearNativeAudioTrackListeners();
}

// hls.js: match a requested rendition from its manifest metadata even when the
// LANGUAGE field is und and NAME contains a localized, channel-qualified label.
{
  const player = makePlayer({ audioTracks: [] });
  const confirmedEnglish = { id: 'native:0', kind: 'native', lang: 'en', label: 'English', ref: 0 };
  const hls = { audioTrack: 0 };
  let dispatchedPreference = null;
  Object.assign(player, {
    currentSource: { id: 'hls-multi', sourceId: 'source-1', multiAudio: true, audioTracks: [], subtitles: [] },
    currentAudio: confirmedEnglish,
    desiredAudioLang: 'hi',
    initialAudioApplied: true,
    hls,
    video: {
      currentTime: 0, duration: 0, paused: true, ended: false, buffered: { length: 0 },
      volume: 1, playbackRate: 1,
    },
    input: { config: { lang: 'hi', audioTracks: [], persistAudio: false } },
  });
  player.isFullscreenActive = () => false;
  player.canRequestFullscreen = () => false;
  player.setInitialAudioPreference = lang => {
    dispatchedPreference = lang;
    hls.audioTrack = 1;
    return Promise.resolve(false);
  };
  const manifestTracks = [
    { id: 0, lang: 'eng', name: 'English Stereo', default: true },
    { id: 1, lang: 'und', name: 'हिन्दी 5.1', default: false },
  ];
  player.handleHlsAudioTracksUpdated(hls, manifestTracks);
  assert.equal(hls.audioTrack, 1, 'the requested Hindi rendition is selected before default English audio');
  assert.equal(dispatchedPreference, 'hi', 'automatic preference uses the same acknowledged selection path as a manual pick');
  assert.equal(player.currentAudio?.lang, 'en', 'setting the preferred HLS index alone does not relabel confirmed English playback');
  assert.equal(player.getState().audioLang, 'en');
  assert.equal(player.getState().preferredAudioLang, 'hi',
    'the requested language stays visible as intent, separate from the confirmed audio state');
  assert.equal(player.audioTracks.find(track => track.lang === 'hi')?.label, 'Hindi',
    'manifest labels become a canonical, user-facing language name');
  assert.equal(player.audioTracks.find(track => track.lang === 'en')?.label, 'English');

  player.handleHlsAudioTrackSwitched(hls, { id: 1 });
  assert.equal(player.currentAudio?.lang, 'hi', 'the engine switch acknowledgement updates confirmed playback');
  assert.equal(player.getState().audioLang, 'hi');

  const probeHls = { audioTrack: 0 };
  assert.equal(player.applyHlsProbeAudioSelection(
    { targetLang: 'hi', opt: player.currentSource }, manifestTracks, probeHls,
  ), true, 'language probes use the same manifest-label normalization');
  assert.equal(probeHls.audioTrack, 1);

  const reportOnlySource = {
    id: 'source-3:unlabelled', sourceId: 'source-3', type: 'hls',
    url: '/fixture/source-3-unlabelled.m3u8', multiAudio: false,
    reportedAudioLangs: ['hi'], audioTracks: [], subtitles: [],
  };
  const unlabelledTracks = [
    { id: 0, lang: 'und', name: 'Audio 1' },
    { id: 1, lang: 'und', name: 'Audio 2' },
  ];
  const ambiguousProbeHls = { audioTrack: 0 };
  assert.equal(player.applyHlsProbeAudioSelection(
    { targetLang: 'hi', opt: reportOnlySource }, unlabelledTracks, ambiguousProbeHls,
  ), false, 'a provider report cannot choose among multiple unlabelled HLS renditions');
  assert.equal(ambiguousProbeHls.audioTrack, 0,
    'an ambiguous report-only HLS selection leaves the active rendition untouched');
  assert.equal(player.applyHlsProbeAudioSelection(
    { targetLang: 'hi', opt: reportOnlySource, allowReportedSourceChoice: true },
    unlabelledTracks, ambiguousProbeHls,
  ), false, 'even a manual report cannot choose among multiple unlabelled HLS renditions');
  assert.equal(player.applyHlsProbeAudioSelection(
    { targetLang: 'hi', opt: reportOnlySource }, unlabelledTracks.slice(0, 1), { audioTrack: 0 },
  ), false, 'an automatic preference cannot use a report to identify an unlabelled HLS stream');
  assert.equal(player.applyHlsProbeAudioSelection(
    { targetLang: 'hi', opt: reportOnlySource, allowReportedSourceChoice: true },
    unlabelledTracks.slice(0, 1), { audioTrack: 0 },
  ), true, 'an explicit manual choice may use a report for one unlabelled HLS stream');
  assert.equal(player.applyHlsProbeAudioSelection(
    { targetLang: 'hi', opt: { ...reportOnlySource, audioLang: 'hi' } },
    unlabelledTracks.slice(0, 1), { audioTrack: 0 },
  ), true, 'measured single-language metadata may identify one unlabelled HLS stream');
}

// DASH: use a label when MediaInfo.lang is absent, select the exact track, and
// only resolve once TRACK_CHANGE_RENDERED reports that audio MediaInfo.
{
  const events = makeEventBus();
  const english = { id: 'en-track', index: 0, lang: 'en', labels: [{ text: 'English' }] };
  const hindi = { id: 'hi-track', index: 1, lang: null, labels: [{ text: 'Hindi' }] };
  const dash = {
    ...events,
    tracks: [english, hindi],
    current: english,
    suppressSwitch: false,
    getTracksFor(type) { return type === 'audio' ? this.tracks : []; },
    getCurrentTrackFor(type) { return type === 'audio' ? this.current : null; },
    setCurrentTrack(track) {
      const oldMediaInfo = this.current;
      this.current = track;
      if (!this.suppressSwitch) {
        queueMicrotask(() => this.emit('trackChangeRendered', { mediaType: 'audio', oldMediaInfo, newMediaInfo: track }));
      }
    },
  };
  const native = [
    { id: 'native:0', kind: 'native', lang: 'en', label: 'English', ref: 0 },
    { id: 'native:1', kind: 'native', lang: 'hi', label: 'Hindi', ref: 1 },
  ];
  const player = makePlayer({
    audioTracks: native,
    dash,
    DashClass: { events: { TRACK_CHANGE_RENDERED: 'trackChangeRendered' } },
  });

  const dashResult = await player.setAudio('hi');
  assert.equal(dashResult, true);
  assert.equal(dash.current.id, 'hi-track');
  assert.equal(player.currentAudio.lang, 'hi');
  assert.equal(player.emittedEvents.filter(({ event }) => event === 'audioChange').length, 1);

  dash.suppressSwitch = true;
  assert.equal(await player.switchDashAudioTrack(english, player.audioRequestSeq, 10), false);
  assert.equal(dash.current.id, 'hi-track', 'failed DASH switch should restore the last confirmed rendition');

  const notYetRendered = makePlayer({ audioTracks: native, dash: {
    ...makeEventBus(),
    tracks: [english, hindi],
    current: hindi,
    getTracksFor(type) { return type === 'audio' ? this.tracks : []; },
    getCurrentTrackFor(type) { return type === 'audio' ? this.current : null; },
    setCurrentTrack(track) { this.current = track; },
  }, DashClass: { events: { TRACK_CHANGE_RENDERED: 'trackChangeRendered' } } });
  notYetRendered.currentAudio = null;
  assert.equal(await notYetRendered.switchDashAudioTrack(hindi, 0, 10), false,
    'a DASH selection that is set but has no rendered acknowledgement is not confirmed');
  assert.equal(notYetRendered.currentAudio, null);
}

// External sidecar readiness and mute semantics: wait for canplay, preserve the
// viewer's mute setting, and fail/restore state on an audio-element error.
class FakeAudio {
  constructor() {
    this.listeners = new Map();
    this.readyState = 0;
    this.paused = true;
    this.currentTime = 0;
    this.duration = 600;
    this.volume = 1;
    this.muted = false;
    this._src = '';
    this.playCalls = 0;
  }
  addEventListener(event, fn) {
    const set = this.listeners.get(event) ?? new Set();
    set.add(fn);
    this.listeners.set(event, set);
  }
  removeEventListener(event, fn) { this.listeners.get(event)?.delete(fn); }
  dispatch(event) { for (const fn of [...(this.listeners.get(event) ?? [])]) fn({ type: event }); }
  set src(value) { this._src = value; this.load(); }
  get src() { return this._src; }
  removeAttribute(name) {
    if (name === 'src') {
      this._src = '';
      this.readyState = 0;
    }
  }
  load() {
    if (this._src.includes('audio-error')) queueMicrotask(() => this.dispatch('error'));
  }
  play() { this.playCalls++; this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

globalThis.Audio = FakeAudio;
function makeVideo() {
  const listeners = new Map();
  return {
    currentTime: 42,
    paused: true,
    muted: false,
    volume: 0.7,
    playbackRate: 1,
    addEventListener(event, fn) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
    },
    dispatch(event) { for (const fn of [...(listeners.get(event) ?? [])]) fn({ type: event }); },
  };
}

{
  const sync = new ExternalAudioSync();
  const video = makeVideo();
  sync.bind(video);
  let activationSettled = false;
  const activation = sync.activate({
    id: 'external:hi', kind: 'external', lang: 'hi', label: 'Hindi', ref: 'https://media.example/hindi.ogg',
  }).then((result) => {
    activationSettled = true;
    return result;
  });
  await Promise.resolve();
  assert.equal(activationSettled, false, 'load() returning is not sidecar readiness; activation waits for canplay');
  sync.audio.readyState = 3;
  sync.audio.dispatch('loadedmetadata');
  sync.audio.dispatch('canplay');
  const result = await activation;
  assert.equal(result.ok, true);
  assert.equal(sync.activeTrack?.lang, 'hi');
  assert.equal(sync.audio.readyState, 3);
  assert.equal(sync.audio.playCalls, 0, 'a paused video should preload but not start the sidecar');
  assert.equal(video.muted, true, 'the in-band video audio is suppressed while the sidecar is active');
  assert.equal(sync.audio.muted, false, 'forced video mute does not mute the external audio');
  assert.equal(sync.muted, false);

  video.dispatch('volumechange');
  assert.equal(sync.audio.muted, false, 'volumechange must not copy forced video mute to the sidecar');
  assert.equal(sync.audio.volume, 0.7);
  const sidecarController = Object.create(ElfuraPlayer.prototype);
  Object.assign(sidecarController, { video, externalAudio: sync, emittedEvents: [] });
  sidecarController.emit = (event, payload) => sidecarController.emittedEvents.push({ event, payload });
  sidecarController.setMuted(true);
  assert.equal(sync.audio.muted, true);
  assert.equal(sync.muted, true);
  assert.deepEqual(sidecarController.emittedEvents.at(-1), { event: 'volumechange', payload: { volume: 0.7, muted: true } });
  sidecarController.setMuted(false);
  assert.equal(sync.audio.muted, false);
  sync.deactivate();
  assert.equal(video.muted, false, "deactivation restores the user's original mute setting");
  sync.destroy();

  const failing = new ExternalAudioSync();
  const failedVideo = makeVideo();
  failing.bind(failedVideo);
  const failure = await failing.activate({
    id: 'external:hi:error', kind: 'external', lang: 'hi', label: 'Hindi', ref: 'https://media.example/audio-error.ogg',
  });
  assert.equal(failure.ok, false);
  assert.equal(failing.activeTrack, null);
  assert.equal(failedVideo.muted, false, 'load failure restores the original mute state');
  failing.destroy();
}

function makeEngineErrorPlayer(loadSeq = 1) {
  const video = Object.assign(makeVideo(), { src: '', error: null, onerror: null });
  const player = Object.create(ElfuraPlayer.prototype);
  Object.assign(player, {
    video,
    engineLoadSeq: loadSeq,
    destroyed: false,
    activeProbe: null,
    currentSource: { id: 'fixture-native', sourceId: 'source-1' },
    input: { config: { debug: false, autoplay: false } },
    emittedEvents: [],
    failoverCount: 0,
    decorate(url) { return url; },
    handleAutoplay() {},
    failover() { this.failoverCount += 1; },
    emit(event, payload) { this.emittedEvents.push({ event, payload }); },
  });
  return player;
}

// A native error can arrive after the source has been replaced. It must not
// poison the new source; MEDIA_ERR_ABORTED is an expected cancellation, not a
// failed stream. A real current error still enters normal failover silently.
{
  const player = makeEngineErrorPlayer();
  player.loadNative('https://media.example/first.mp4', 1);
  const firstErrorHandler = player.video.onerror;
  player.engineLoadSeq = 2;
  player.currentSource = { id: 'fixture-next', sourceId: 'source-2' };
  player.video.error = { code: 3, message: 'stale decode error' };
  firstErrorHandler();
  assert.equal(player.failoverCount, 0, 'stale native error must not fail the current source');
  assert.equal(player.emittedEvents.length, 0);

  const teardown = makeEngineErrorPlayer();
  teardown.loadNative('https://media.example/teardown.mp4', 1);
  teardown.engineLoadSeq = 2;
  teardown.clearStartupWatchdog = () => {};
  teardown.hls = null;
  teardown.dash = null;
  teardown.externalAudio = { deactivate() {} };
  teardown.audioTracks = [];
  teardown.subtitleTracks = [];
  teardown.qualityLevels = [];
  teardown.currentAudio = null;
  teardown.currentSubtitle = null;
  teardown.cues = [];
  teardown.renderer = { setCues() {} };
  teardown.teardownEngine();
  assert.equal(teardown.video.onerror, null, 'engine teardown must remove native handlers');

  const aborted = makeEngineErrorPlayer();
  aborted.loadNative('https://media.example/aborted.mp4', 1);
  aborted.video.error = { code: 1, message: 'aborted by source replacement' };
  aborted.video.onerror();
  assert.equal(aborted.failoverCount, 0, 'MEDIA_ERR_ABORTED must not start another failover');
  assert.equal(aborted.emittedEvents.length, 0);

  const current = makeEngineErrorPlayer();
  current.loadNative('https://media.example/current.mp4', 1);
  current.video.error = { code: 3, message: 'decode error' };
  current.video.onerror();
  assert.equal(current.failoverCount, 1, 'a genuine current native failure must still fail over');
  assert.equal(current.emittedEvents.length, 0, 'recoverable lane errors are not terminal player errors');
}

// Dash.js can report errors asynchronously after reset; only the owning engine
// may fail over, and timed-text failures must never take down video playback.
{
  const player = makeEngineErrorPlayer(4);
  const activeDash = {};
  player.dash = activeDash;
  player.handleDashError(activeDash, 3, { error: { code: 500 } });
  assert.equal(player.failoverCount, 0, 'stale DASH engine errors are ignored');
  player.handleDashError(activeDash, 4, { error: 'cc', message: 'caption parse error' });
  assert.equal(player.failoverCount, 0, 'timed-text errors do not fail over video');
  player.handleDashError(activeDash, 4, { error: { code: 500 }, message: 'manifest request failed' });
  assert.equal(player.failoverCount, 1, 'a current DASH playback error still fails over');
  assert.equal(player.emittedEvents.length, 0, 'recoverable DASH errors are not terminal player errors');
}

// Artwork is decorative and must not gate playback resolution. Keep the art
// response pending while the playback endpoint completes; normal SSR iframe
// boot data already has a token, so this also proves that path skips /session.
{
  const previousFetch = globalThis.fetch;
  const windowRef = globalThis.window;
  windowRef.location = { href: 'https://embed.example/embed/movie/550' };
  const calls = [];
  let finishArtwork;
  try {
    globalThis.fetch = (url) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path === '/api/v1/art') {
        return new Promise((resolve) => { finishArtwork = resolve; });
      }
      assert.equal(path, '/api/v1/playback');
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, sources: [] }),
      });
    };

    const player = Object.create(ElfuraPlayer.prototype);
    Object.assign(player, {
      input: { config: { tmdb: '550', mediaType: 'movie', pltoken: 'ssr-token', nonce: 'ssr-nonce' } },
      shell: { dataset: {} },
      destroyed: false,
      resolveGeneration: 0,
      episodeGeneration: 0,
      lateSourceUpgradeProbeInFlight: false,
      lateSourceUpgradeProbeSeq: 0,
      lateSourceUpgradeProbeRetryAfter: new Map(),
      desiredAudioLang: null,
      emittedEvents: [],
      emit(event, payload) { this.emittedEvents.push({ event, payload }); },
    });

    await player.resolveFromBackend();
    assert.deepEqual(calls, ['/api/v1/art', '/api/v1/playback']);
    assert.equal(player.shell.dataset.buffering, 'false');
    assert.ok(player.emittedEvents.some(({ event, payload }) => event === 'error' && payload.code === 'no-sources'));
    finishArtwork({ ok: false });
  } finally {
    globalThis.fetch = previousFetch;
    delete windowRef.location;
  }
}

// Fatal engine errors are source-local until failover and recovery are exhausted.
{
  const player = makeEngineErrorPlayer();
  player.HlsClass = { ErrorTypes: { MEDIA_ERROR: 'mediaError', NETWORK_ERROR: 'networkError' } };
  player.handleFatal('codecError', true);
  assert.equal(player.failoverCount, 1);
  assert.equal(player.emittedEvents.length, 0, 'HLS fatal event is not advertised as a terminal player error');
}

console.log('Artwork remains non-blocking; HLS/DASH/native failures are source-scoped and stale/cancelled errors cannot trigger extra failover.');
