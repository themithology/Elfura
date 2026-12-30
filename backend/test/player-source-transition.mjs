// Regression for late capability upgrades: keep the active stream running while
// the candidate's HLS fragment is warmed, then reattach at the latest playhead
// without issuing a redundant seek after the engine honored its start hint.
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

const oldWindow = globalThis.window;
const oldFetch = globalThis.fetch;
globalThis.window = {
  location: { href: 'https://player.example/embed.html' },
  setTimeout,
  clearTimeout,
};

function makeVideo() {
  const listeners = new Map();
  return {
    currentTime: 8.5,
    duration: 3600,
    paused: false,
    ended: false,
    readyState: 4,
    clientHeight: 720,
    playCount: 0,
    addEventListener(type, listener, options) {
      const items = listeners.get(type) ?? new Set();
      items.add({ listener, once: Boolean(options?.once) });
      listeners.set(type, items);
    },
    removeEventListener(type, listener) {
      const items = listeners.get(type);
      if (!items) return;
      for (const item of items) if (item.listener === listener) items.delete(item);
    },
    dispatchEvent(event) {
      const items = listeners.get(event.type);
      if (!items) return;
      for (const item of [...items]) {
        item.listener(event);
        if (item.once) items.delete(item);
      }
    },
    async play() { this.playCount += 1; this.paused = false; },
  };
}

const playlist = (segments) => [
  '#EXTM3U',
  '#EXT-X-VERSION:7',
  '#EXT-X-MAP:URI="init.mp4"',
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
  ...segments.flatMap((name) => ['#EXTINF:5,', name]),
  '#EXT-X-ENDLIST',
].join('\n');

try {
  // A delayed background schedule must not reserve probe keys before it runs;
  // opening the source menu should expedite those same checks immediately.
  {
    const player = Object.create(ElfuraPlayer.prototype);
    const candidate = {
      id: 'inactive-hls', sourceId: 'inactive-hls', type: 'hls',
      url: 'https://player.example/inactive.m3u8', quality: 'auto', audioTracks: [], subtitles: [],
    };
    let probes = 0;
    Object.assign(player, {
      destroyed: false,
      resolveGeneration: 3,
      episodeGeneration: 1,
      currentSource: { id: 'active' },
      sources: [{ id: 'active', url: 'https://player.example/active.m3u8', type: 'hls' }, candidate],
      sourceMetadataProbeKeys: new Set(),
      isCandidateFailed: () => false,
      canPreProbeViaFetch: () => true,
      async probeCandidateViaFetch() {
        probes += 1;
        return { metadata: { audioLangs: ['en', 'ja'], qualityLadder: [90, 180, 270] } };
      },
      recordSourceManifestMetadata: () => true,
      emit() {},
      maybeUpgradeToBetterLateSource() {},
    });
    player.scheduleSourceMetadataHydration(40);
    assert.equal(player.sourceMetadataProbeKeys.size, 0, 'delayed probes are not prematurely marked in-flight');
    player.discoverSourceMetadata();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(probes, 1, 'opening the source menu starts metadata discovery immediately');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(probes, 1, 'the delayed background task does not duplicate an expedited probe');
  }

  // Cache the correct video and selected-language fragments from the master
  // playlist at the current playhead, not just the manifest/first fragment.
  {
    const video = makeVideo();
    const player = Object.create(ElfuraPlayer.prototype);
    Object.assign(player, {
      video,
      input: { config: { api: 'https://player.example/api/v1/playback', pltoken: 'fixture-token' } },
      decorate: (url) => url,
    });
    const requests = [];
    const bodies = new Map([
      ['/fixture/master.m3u8', [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio-en.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hi",DEFAULT=NO,URI="audio-hi.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180,AUDIO="audio"',
        'video-low.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,AUDIO="audio"',
        'video-high.m3u8',
      ].join('\n')],
      ['/fixture/video-low.m3u8', playlist(['v0.ts', 'v1.ts', 'v2.ts'])],
      ['/fixture/video-high.m3u8', playlist(['vh0.ts', 'vh1.ts', 'vh2.ts'])],
      ['/fixture/audio-en.m3u8', playlist(['en0.ts', 'en1.ts', 'en2.ts'])],
      ['/fixture/audio-hi.m3u8', playlist(['hi0.ts', 'hi1.ts', 'hi2.ts'])],
      ['/fixture/v1.ts', 'video-fragment-at-eight-seconds'],
      ['/fixture/hi1.ts', 'hindi-fragment-at-eight-seconds'],
      ['/fixture/init.mp4', 'initialization-segment'],
      ['/fixture/key.bin', 'encryption-key'],
    ]);
    globalThis.fetch = async (rawUrl, init = {}) => {
      const url = new URL(String(rawUrl));
      requests.push({ path: url.pathname, cache: init.cache, headers: init.headers });
      const body = bodies.get(url.pathname);
      return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(body, { status: 200, headers: { 'Cache-Control': 'public, max-age=3600' } });
    };

    const candidate = {
      id: 'better-hls', sourceId: 'source-3', type: 'hls',
      url: 'https://player.example/fixture/master.m3u8',
    };
    const warmed = await player.prewarmSourceSwitch(candidate, 'hi');
    assert.equal(warmed, true, 'the fixture candidate should be warmed successfully');
    const paths = requests.map((request) => request.path);
    assert(paths.includes('/fixture/master.m3u8'));
    assert(paths.includes('/fixture/video-low.m3u8'), 'warm the conservative startup rendition');
    assert(paths.includes('/fixture/v1.ts'), 'warm the video fragment covering the current playhead');
    assert(paths.includes('/fixture/audio-hi.m3u8'), 'warm the requested language playlist');
    assert(paths.includes('/fixture/hi1.ts'), 'warm the requested language fragment at the same playhead');
    assert(paths.includes('/fixture/init.mp4'), 'warm the HLS initialization map when present');
    assert(paths.includes('/fixture/key.bin'), 'warm the applicable HLS encryption key');
    assert(!paths.includes('/fixture/v0.ts'), 'do not waste bandwidth on the beginning of the movie');
    assert(requests.every((request) => request.cache === 'default'));
    assert(requests.every((request) => request.headers?.['X-Playback-Token'] === 'fixture-token'));
  }

  // The same bounded prewarm works for a CORS-enabled external HLS origin, the
  // transport used by manual source selection. No backend playback token leaks
  // to that media host.
  {
    const video = makeVideo();
    const player = Object.create(ElfuraPlayer.prototype);
    const requests = [];
    Object.assign(player, {
      video,
      input: { config: { api: 'https://player.example/api/v1/playback', pltoken: 'private-token' } },
      decorate: url => url,
    });
    const externalBodies = new Map([
      ['/fixture/master.m3u8', [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180',
        'video.m3u8',
      ].join('\n')],
      ['/fixture/video.m3u8', playlist(['v0.ts', 'v1.ts', 'v2.ts'])],
      ['/fixture/v1.ts', 'external-video-fragment-at-playhead'],
      ['/fixture/init.mp4', 'external-init'],
      ['/fixture/key.bin', 'external-key'],
    ]);
    globalThis.fetch = async (rawUrl, init = {}) => {
      const url = new URL(String(rawUrl));
      requests.push({ origin: url.origin, path: url.pathname, headers: init.headers ?? {} });
      const body = externalBodies.get(url.pathname);
      return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(body, { status: 200, headers: { 'Cache-Control': 'public, max-age=3600' } });
    };
    const candidate = {
      id: 'external-better-hls', sourceId: 'source-test', type: 'hls',
      url: 'https://media.example/fixture/master.m3u8', quality: 'auto', audioTracks: [], subtitles: [],
    };
    assert.equal(player.canPreProbeViaFetch(candidate), false,
      'general metadata fetch probes remain limited to trusted origins');
    assert.equal(player.canPrewarmSourceSwitch(candidate), true,
      'automatic activation can use bounded CORS prewarm for the same external HLS source');
    assert.equal(await player.prewarmSourceSwitch(candidate, null), true,
      'the external source manifest, rendition, and playhead fragment are reachable');
    assert(requests.some(request => request.origin === 'https://media.example' && request.path === '/fixture/v1.ts'));
    assert(requests.every(request => request.headers['X-Playback-Token'] === undefined),
      'backend playback credentials are never sent to an external media origin');
  }

  // Automatic promotion must wait off-stream for warm-up. The fallback keeps
  // advancing during that time, and the new engine receives the freshest time.
  {
    const video = makeVideo();
    video.currentTime = 418;
    const fallback = {
      id: 'fallback', sourceId: 'source-1', type: 'mp4', url: 'https://player.example/fallback.mp4',
      quality: '720p', audioTracks: [], subtitles: [],
    };
    const candidate = {
      id: 'better', sourceId: 'source-3', type: 'hls', url: 'https://player.example/better.m3u8',
      quality: 'auto', qualityLadder: [1080, 720], multiAudio: true,
      availableAudioLangs: ['en', 'hi'], audioTracks: [], subtitles: [],
    };
    const player = Object.create(ElfuraPlayer.prototype);
    const calls = [];
    let releaseWarmup;
    Object.assign(player, {
      destroyed: false,
      qualityMode: 'auto',
      lateSourceUpgradeInFlight: false,
      lateSourceUpgradeLoadSeq: 0,
      lateSourceUpgradePending: false,
      lateSourceUpgradeDeferredAt: 0,
      lateSourceUpgradeTimer: null,
      lateSourceUpgradeProbeInFlight: false,
      lateSourceUpgradeProbeSeq: 0,
      lateSourceUpgradeProbeRetryAfter: new Map(),
      audioSelectionInFlight: 0,
      activeProbe: null,
      exhaustedRecoveryInFlight: false,
      manualSourceGroup: null,
      input: { config: { api: 'https://player.example/api/v1/playback', audioTracks: [], subsrc: [] } },
      sources: [fallback, candidate],
      currentSource: fallback,
      currentAudio: null,
      desiredAudioLang: null,
      pendingSourceGroups: [],
      engineLoadSeq: 11,
      episodeGeneration: 2,
      failedSourceIds: new Set(),
      failedFingerprints: new Set(),
      measuredRttByFp: new Map(),
      video,
      shell: { dataset: { buffering: 'false' } },
      emit() {},
      isCandidateFailed: () => false,
      selectedLanguageTier: () => 0,
      compareSourcePriority: (a, b) => (a === candidate ? -1 : b === candidate ? 1 : 0),
      async prewarmSourceSwitch() {
        calls.push('warmup');
        return new Promise((resolve) => { releaseWarmup = resolve; });
      },
      async load(url, type, startHint) {
        calls.push({ url, type, startHint, time: video.currentTime });
        this.engineLoadSeq += 1;
        video.currentTime = startHint;
        video.paused = true;
        video.dispatchEvent({ type: 'canplay' });
      },
    });

    player.maybeUpgradeToBetterLateSource();
    await Promise.resolve();
    assert.deepEqual(calls, ['warmup']);
    assert.equal(player.currentSource.id, fallback.id, 'active source stays in place during warm-up');
    assert.equal(video.paused, false, 'active playback is not paused to prepare the candidate');
    video.currentTime = 421;
    releaseWarmup(true);
    await new Promise((resolve) => setImmediate(resolve));
    const attach = calls.find((entry) => typeof entry === 'object');
    assert.equal(player.currentSource.id, candidate.id);
    assert.equal(attach.startHint, 421, 'the switch resumes from the latest playhead, not the stale probe start');
    assert.equal(attach.time, 421);
    assert.equal(video.currentTime, 421);
    assert.equal(video.paused, false, 'playback resumes once the warmed source is playable');
  }

  {
    const requested = {
      id: 'requested-primary', sourceId: 'source-requested', type: 'hls',
      url: 'https://player.example/requested-primary.m3u8', quality: 'auto',
    };
    const unrelated = {
      id: 'unrelated-better', sourceId: 'source-other', type: 'hls',
      url: 'https://player.example/other.m3u8', quality: 'auto',
    };
    const requestedFallback = {
      id: 'requested-fallback', sourceId: 'source-requested', type: 'hls',
      url: 'https://player.example/requested-fallback.m3u8', quality: 'auto',
    };
    const player = Object.create(ElfuraPlayer.prototype);
    const activated = [];
    Object.assign(player, {
      destroyed: false,
      hasStartedPlayback: false,
      noStartFailoverStreak: 0,
      failedSourceIds: new Set(),
      failedFingerprints: new Set(),
      sources: [requested, unrelated, requestedFallback],
      currentSource: requested,
      input: { config: { source: 'source-requested', audioTracks: [], subsrc: [] } },
      desiredAudioLang: 'hi',
      manualSourceGroup: null,
      activeProbe: null,
      languageSearchDeadended: false,
      exhaustedRecoveryInFlight: false,
      clearLateSourceUpgradeInFlight() {},
      hasInitialOnlyUrlAudioPreference: () => false,
      searchRawSourcesForLanguage() { throw new Error('explicit source selection must not start a cross-provider language search'); },
      compareSourcePriority: (a, b) => a === unrelated ? -1 : b === unrelated ? 1 : 0,
      emit() {},
      activateSourceOption(option) { activated.push(option); },
      recoverExhaustedSources() { throw new Error('unexpected exhausted recovery'); },
    });

    player.failover();
    assert.equal(activated[0], requestedFallback,
      'an explicit source query prefers another ready lane in its requested provider family before crossing providers');
    assert(player.failedSourceIds.has(requested.id), 'the failing selected lane is still marked failed');
  }

  console.log('✓ Source upgrades preserve warmed playhead time; explicit source families remain preferred during failover.');
} finally {
  globalThis.fetch = oldFetch;
  if (oldWindow === undefined) delete globalThis.window;
  else globalThis.window = oldWindow;
}
