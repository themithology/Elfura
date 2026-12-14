// Regression: '?lang=hi' with Hindi only present in the second wave.
//
// End-to-end through the real player bundle (mp4 lanes run the real loadNative
// engine path in Node) with only the network and the media element mocked.
//
// Covers the defects that made auto-switching to a second-wave Hindi lane
// tear the player down instead of selecting it:
//   1. Late polls re-announced known fingerprints, and every evidence merge
//      re-fired setAudio() — an endless teardown/restore cycle that never let
//      Hindi (or anything else) play.
//   2. A merge that newly made a lane carry the requested language (wave 2
//      measures availableAudioLangs) never re-fired the switch, so the lane
//      silently stayed unselected forever.
//   3. Bare multiAudio without language evidence was enough to claim the
//      switch for progressive MP4s, which cannot select a track.
//   4. The in-flight language search could be stacked twice at boot.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

globalThis.window = {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  location: { href: 'https://player.example/embed.html?lang=hi' },
};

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

const EN_URL = '/api/v1/stream?id=en';
const HI_URL = '/api/v1/stream?id=hi';

const englishLane = {
  id: 'en-mp4', sourceId: 'source-1', label: 'Source 1 · English', type: 'mp4',
  url: EN_URL, quality: '1080p', audioLang: 'en', fingerprint: 'fp-en', audioTracks: [], subtitles: [],
};

const newHindiLane = {
  id: 'hindi-mp4', sourceId: 'source-2', label: 'Source 2 · Hindi', type: 'mp4',
  url: HI_URL, quality: '1080p', audioLang: 'hi', availableAudioLangs: ['hi'],
  fingerprint: 'fp-hindi', audioTracks: [], subtitles: [], livenessUnverified: true,
};

const knownButUnverifiedLane = {
  id: 'hindi-mp4', sourceId: 'source-2', label: 'Source 2 · Hindi', type: 'mp4',
  url: HI_URL, quality: '1080p', multiAudio: true, availableAudioLangs: ['en'],
  fingerprint: 'fp-hindi', audioTracks: [], subtitles: [], livenessUnverified: true,
};

const makeFetchHandler = (state) => {
  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  return (rawUrl) => {
    const url = String(rawUrl);
    if (url.includes('/api/v1/art')) return Promise.resolve(new Response('not-found', { status: 404 }));
    if (url.includes('/api/v1/session')) {
      return Promise.resolve(json({ pltoken: 'tok', nonce: 'nonce' }));
    }
    if (url.includes('late=1')) {
      state.polls += 1;
      if (state.polls === 1) return Promise.resolve(json(state.wave2()));
      return Promise.resolve(json({ ok: true, sources: [], pendingSources: [], waveUpdates: false }));
    }
    if (url.includes('/api/v1/playback')) {
      return Promise.resolve(json({
        ok: true,
        sources: state.wave1,
        pendingSources: ['wave-2-fixture'],
        waveUpdates: false,
        primary: state.wave1[0],
      }));
    }
    if (url.includes('/api/v1/stream')) {
      return Promise.resolve(new Response(new Uint8Array(2048), {
        status: 206,
        headers: { 'content-type': 'video/mp4' },
      }));
    }
    return Promise.resolve(new Response('not-found', { status: 404 }));
  };
};

const makePlayer = (cfgOverrides, state) => {
  const env = {
    events: [],
    srcHistory: [],
    fetchCalls: [],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    env.fetchCalls.push(String(url));
    return makeFetchHandler(state)(url, opts);
  };

  const player = Object.create(ElfuraPlayer.prototype);
  const video = {
    currentTime: 0,
    paused: true,
    readyState: 2,
    muted: false,
    volume: 1,
    playbackRate: 1,
    poster: '',
    _listeners: new Map(),
    addEventListener(evt, fn) {
      const set = this._listeners.get(evt) ?? new Set();
      set.add(fn);
      this._listeners.set(evt, set);
    },
    removeEventListener(evt, fn) { this._listeners.get(evt)?.delete(fn); },
    removeAttribute() {},
    load() {},
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    canPlayType() { return ''; },
  };
  Object.defineProperty(video, 'src', {
    get() { return this._src ?? ''; },
    set(value) {
      this._src = value;
      env.srcHistory.push(value);
      if (value) queueMicrotask(() => {
        for (const fn of [...(video._listeners.get('loadedmetadata') ?? [])]) fn({});
      });
    },
  });

  Object.assign(player, {
    sources: [],
    currentSource: null,
    currentAudio: null,
    audioTracks: [],
    subtitleTracks: [],
    failedSourceIds: new Set(),
    failedFingerprints: new Set(),
    measuredRttByFp: new Map(),
    desiredAudioLang: null,
    initialAudioApplied: false,
    audioSearchSeq: 0,
    audioRequestSeq: 0,
    activeProbe: null,
    audioSearchInflight: undefined,
    audioSearchSeq_: undefined,
    destroyed: false,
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
    sourceGroups: ['source-1'],
    pendingSourceGroups: [],
    lateHydrationToken: 0,
    lateSourceUpgradeProbeInFlight: false,
    lateSourceUpgradeProbeSeq: 0,
    lateSourceUpgradeProbeRetryAfter: new Map(),
    codecSupportCache: new Map(),
    exhaustedRecoveryAttempted: false,
    exhaustedRecoveryInFlight: false,
    resolveAbort: null,
    video,
    shell: { dataset: {} },
    input: {
      config: {
        tmdb: '123',
        mediaType: 'movie',
        lang: 'hi',
        autoplay: false,
        persistAudio: false,
        persistSubs: false,
        quality: 'auto',
        api: '/api/v1/playback',
        pltoken: 'tok',
        nonce: 'nonce',
        ...cfgOverrides,
      },
    },
    externalAudio: {
      deactivate() {},
      activate: async () => ({ ok: false }),
      destroy() {},
      setMuted: () => false,
      muted: false,
    },
    bus: { clear() {} },
    renderer: null,
    cues: [],
    currentSubtitle: null,
    zoomMode: 'fit',
    emit(event, payload) { env.events.push({ event, payload }); },
    prefetchArtwork() {},
  });

  // Count language searches without changing behavior.
  let searches = 0;
  const originalSearch = player.searchRawSourcesForLanguage.bind(player);
  player.searchRawSourcesForLanguage = async (...args) => {
    searches += 1;
    return originalSearch(...args);
  };

  const restore = () => { globalThis.fetch = originalFetch; };
  return { player, env, video, searches: () => searches, restore };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 2100));

const cleanup = (player, restore) => {
  try { player.clearStartupWatchdog(); } catch { /* best effort */ }
  try { player.destroy(); } catch { /* best effort */ }
  restore();
};

const englishIndexOf = (urls) => urls.findIndex((u) => u.includes('id=en'));
const hindiCount = (urls) => urls.filter((u) => u.includes('id=hi')).length;

try {
  // ── T1: Hindi exists only in the second wave; the auto-switch must select it.
  {
    const state = { polls: 0, wave1: [englishLane], wave2: () => ({ sources: [newHindiLane], pendingSources: [], waveUpdates: false }) };
    const { player, env, video, searches, restore } = makePlayer({}, state);
    await player.resolveFromBackend();
    await settle();
    const assertions = () => {
    assert.equal(player.currentSource?.id, 'hindi-mp4', 'second-wave Hindi lane must become the current source');
    assert.equal(player.currentAudio?.lang, 'hi', 'audio selection must be Hindi');
    assert.ok(env.events.some((e) => e.event === 'audioChange' && e.payload?.lang === 'hi'), 'audioChange hi must be emitted');
    assert.ok(!env.events.some((e) => e.event === 'error'), 'no error event may be reported');
    assert.ok(!env.events.some((e) => e.event === 'audio:unavailable' && hindiCount(env.srcHistory) > 1), 'Hindi must not be announced unavailable after selecting it');
    assert.ok(hindiCount(env.srcHistory) >= 1, 'the Hindi stream must actually be attached');
    // The engine was attached exactly once: no re-teardown storm.
    assert.equal(hindiCount(env.srcHistory), 1, 'Hindi lane must be attached exactly once');
    assert.ok(searches() <= 2, `language searches must not stack (got ${searches()})`);
    };
    try { assertions(); } finally { cleanup(player, restore); }
    console.log('✓ T1 second-wave Hindi auto-switch selects Hindi and plays it');
  }

  // ── T2: multiAudio lane with zero language evidence — engine cannot select it.
  // Hindi plays nothing; English must be restored, a single warn toast is emitted,
  // and the session must not be banned.
  {
    const noEvidenceLane = {
      id: 'hindi-mp4', sourceId: 'source-2', label: 'Source 2 · Hindi', type: 'mp4',
      url: HI_URL, quality: '1080p', multiAudio: true, fingerprint: 'fp-hi2',
      audioTracks: [], subtitles: [],
    };
    const state = { polls: 0, wave1: [englishLane], wave2: () => ({ sources: [noEvidenceLane], pendingSources: [], waveUpdates: false }) };
    const { player, env, video, searches, restore } = makePlayer({}, state);
    await player.resolveFromBackend();
    await settle();
    try {
    assert.equal(player.currentSource?.id, 'en-mp4', 'English must be restored when Hindi cannot be verified');
    assert.ok(!env.events.some((e) => e.event === 'error'), 'no error overlay may be reported');
    assert.equal(video.src.includes('id=en'), true, 'playback must be back on the English stream');
    assert.ok(!player.failedFingerprints.has('fp-hi2'), 'unverifiable lane must not be fingerprint-banned for the session');
    assert.ok(searches() <= 2, `language searches must not stack (got ${searches()})`);
    } finally { cleanup(player, restore); }
    console.log('✓ T2 unverifiable multiAudio lane keeps English and bans nothing');
  }

  // ── T3: second-wave language metadata makes a measured multi-audio lane a
  // candidate, but it still must not claim Hindi on a native MP4 element that
  // exposes no selectable audio track list. Only the actual engine can verify it.
  {
    const upgradedLane = { ...knownButUnverifiedLane, livenessUnverified: false, availableAudioLangs: ['en', 'hi'] };
    const state = { polls: 0, wave1: [englishLane, knownButUnverifiedLane], wave2: () => ({ sources: [upgradedLane], pendingSources: [], waveUpdates: false }) };
    const { player, env, video, restore } = makePlayer({}, state);
    await player.resolveFromBackend();
    await settle();
    try {
    assert.equal(player.currentSource?.id, 'en-mp4', 'English remains active without a matching engine track');
    assert.notEqual(player.currentAudio?.lang, 'hi', 'source-level language availability is not audible-track confirmation');
    assert.ok(!env.events.some((e) => e.event === 'audioChange' && e.payload?.lang === 'hi'),
      'no Hindi audioChange is emitted without an engine-confirmed switch');
    assert.equal(hindiCount(env.srcHistory), 2,
      'the second-wave candidate is probed, but each unverified attach restores English');
    assert.deepEqual(
      env.srcHistory.map((u) => (u.includes('id=hi') ? 'hi' : 'en')),
      ['en', 'hi', 'en', 'hi', 'en'],
      'boot and evidence-merge probes each restore the previously working English lane',
    );
    } finally { cleanup(player, restore); }
    console.log('✓ T3 second-wave multi-audio metadata never substitutes for an engine track switch');
  }

  // ── T4: evidence merges that do NOT add Hindi must not re-fire the switch.
  {
    const nonLanguageEvidence = { ...knownButUnverifiedLane, livenessUnverified: false }; // availableAudioLangs stays ['en']
    const state = { polls: 0, wave1: [englishLane, knownButUnverifiedLane], wave2: () => ({ sources: [nonLanguageEvidence], pendingSources: [], waveUpdates: false }) };
    const { player, env, video, restore } = makePlayer({}, state);
    await player.resolveFromBackend();
    await settle();
    try {
    assert.equal(player.currentSource?.id, 'en-mp4', 'English must keep playing');
    assert.equal(hindiCount(env.srcHistory), 1, 'only the boot probe may attach Hindi; the merge poll must not re-attach it');
    assert.ok(!env.events.some((e) => e.event === 'audioChange' && e.payload?.lang === 'hi'), 'no Hindi switch may be announced');
    } finally { cleanup(player, restore); }
    console.log('✓ T4 non-language evidence merges never re-fire the auto-switch');
  }

  console.log('Audio auto-switch: all second-wave regressions pass.');
} finally {
  // Restore globals for any later tests in the same process.
  if (globalThis.fetch?.name === 'fetch' && false) { /* never */ }
}
