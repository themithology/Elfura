// Regression: a Hindi-preference failover must not re-run the full language
// gauntlet on EVERY lane death.
//
// With a requested language pending, a lane failure used to divert into
// searchRawSourcesForLanguage — which sequentially re-probes every candidate
// (4-12 s each). When lanes merely answer slowly at peak, nothing ever
// verifies, the gauntlet dead-ends, a fallback is restored — and when THAT
// lane dies, the gauntlet fired again. The player hopped through the source
// list forever without playing anything ("keeps switching like all of them
// are failing").
//
// Now: after one gauntlet dead-end, failover takes the plain language-ranked
// chain of measured source lanes, so the viewer gets another playable option
// instead of another verification cycle.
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
const JA_URL = '/api/v1/stream?id=ja';
const MULTI_URL = '/api/v1/stream?id=multi';

const enLane = {
  id: 'en-mp4', sourceId: 'source-1', label: 'Source 1 · English', type: 'mp4',
  url: EN_URL, quality: '1080p', audioLang: 'en', fingerprint: 'fp-en',
  audioTracks: [], subtitles: [], latencyHintMs: 600,
};
const hiLane = {
  id: 'hi-mp4', sourceId: 'source-2', label: 'Source 2 · Hindi', type: 'mp4',
  url: HI_URL, quality: '1080p', audioLang: 'hi', availableAudioLangs: ['hi'], fingerprint: 'fp-hi',
  audioTracks: [], subtitles: [], latencyHintMs: 650,
};
const japaneseLane = {
  id: 'ja-mp4', sourceId: 'source-3', label: 'Source 3 · Japanese', type: 'mp4',
  url: JA_URL, quality: '1080p', audioLang: 'ja', availableAudioLangs: ['ja'], fingerprint: 'fp-ja',
  audioTracks: [], subtitles: [], latencyHintMs: 700,
};
const multiLane = {
  id: 'multi-mp4', sourceId: 'source-3', label: 'Source 3 · Multi-Audio', type: 'mp4',
  url: MULTI_URL, quality: '1080p', multiAudio: true, availableAudioLangs: ['en', 'hi'], fingerprint: 'fp-multi',
  audioTracks: [], subtitles: [], latencyHintMs: 700,
};
const adaptiveLane = {
  ...enLane,
  id: 'adaptive-mp4', sourceId: 'source-adaptive', label: 'Source 4 · Adaptive',
  type: 'hls', quality: '1080p', qualityLadder: [1080, 720], fingerprint: 'fp-adaptive',
  availableAudioLangs: ['en'],
};

const makeFetchHandler = () => {
  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  return (rawUrl) => {
    const url = String(rawUrl);
    if (url.includes('/api/v1/art')) return Promise.resolve(new Response('not-found', { status: 404 }));
    if (url.includes('/api/v1/session')) {
      return Promise.resolve(json({ pltoken: 'tok', nonce: 'nonce' }));
    }
    if (url.includes('/api/v1/playback') && url.includes('source=')) {
      return Promise.resolve(json({ ok: true, sources: [], primary: undefined }));
    }
    if (url.includes('/api/v1/playback')) {
      return Promise.resolve(json({ ok: true, sources: [enLane, hiLane], primary: enLane, pendingSources: [], waveUpdates: false }));
    }
    if (url.includes('id=hi')) return Promise.resolve(new Response('gone', { status: 404 }));
    if (url.includes('/api/v1/stream')) {
      return Promise.resolve(new Response(new Uint8Array(2048), {
        status: 206,
        headers: { 'content-type': 'video/mp4' },
      }));
    }
    return Promise.resolve(new Response('not-found', { status: 404 }));
  };
};

const makePlayer = (includeHindiMulti = true) => {
  const env = { events: [], srcHistory: [] };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => makeFetchHandler()(url, opts);

  const player = Object.create(ElfuraPlayer.prototype);
  const video = {
    currentTime: 42,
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
    sources: [enLane, hiLane, includeHindiMulti ? multiLane : japaneseLane],
    currentSource: hiLane,
    currentAudio: null,
    audioTracks: [],
    subtitleTracks: [],
    failedSourceIds: new Set(),
    failedFingerprints: new Set(),
    measuredRttByFp: new Map(),
    desiredAudioLang: 'hi',
    initialAudioApplied: true,
    audioSearchSeq: 0,
    audioRequestSeq: 0,
    activeProbe: null,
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
    sourceGroups: ['source-1', 'source-2', 'source-3'],
    pendingSourceGroups: [],
    lateHydrationToken: 0,
    codecSupportCache: new Map(),
    exhaustedRecoveryAttempted: false,
    exhaustedRecoveryInFlight: false,
    resolveAbort: null,
    languageSearchDeadended: false,
    attemptPulseAt: 0,
    video,
    shell: { dataset: {} },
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
      },
    },
    emit(event, payload) { env.events.push({ event, payload }); },
    prefetchArtwork() {},
  });

  // Count gauntlet invocations.
  let searches = 0;
  const originalSearch = player.searchRawSourcesForLanguage.bind(player);
  player.searchRawSourcesForLanguage = async (...args) => {
    searches += 1;
    return originalSearch(...args);
  };

  const restore = () => { globalThis.fetch = originalFetch; };
  return { player, env, video, searches: () => searches, restore };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

try {
  // T1: the gauntlet dead-ends once, then lane deaths take the plain chain.
  {
    const { player, env, video, searches, restore } = makePlayer(false);
    try {
      player.failover(); // Hindi lane died -> gauntlet runs (once)
      await settle();
      assert.equal(searches(), 1, 'first death runs the language gauntlet exactly once');
      assert.equal(player.currentSource?.id, 'en-mp4', 'the fallback (English lane) is restored and attached');
      assert.ok(video._src.includes('id=en'), 'the fallback lane is actually attached to the element');
      assert.equal(player.languageSearchDeadended, true, 'a dead-end gauntlet arms the failover circuit-breaker');

      player.failover(); // the restored fallback dies too -> plain chain, no gauntlet
      await settle();
      assert.equal(searches(), 1, 'a dead-ended episode must not re-run the gauntlet');
      assert.equal(player.currentSource?.id, 'ja-mp4',
        'the plain chain must move on to the next playable lane instead of re-probing');

      player.failover(); // the Japanese lane dies too -> recovery, still no gauntlet
      await settle();
      assert.equal(searches(), 1, 'the gauntlet stays disarmed until a user gesture');
      assert.ok(env.events.some((e) => e.event === 'error' && e.payload?.code === 'all-sources-failed'),
        'with no lanes left, the honest terminal state is reported');
    } finally {
      try { player.destroy(); } catch { /* best effort */ }
      restore();
    }
    console.log('✓ T1 a dead-ended Hindi gauntlet does not re-run on later lane deaths');
  }

  // T2: a manual server pick is honored — the failover chain does not hijack
  // it for the Hindi gauntlet. The stored Hindi preference reasserts one lane
  // later (it outranks English in the plain chain while the manual group is
  // exhausted) and always after the manual group is set aside.
  {
    const { player, env, searches, restore } = makePlayer();
    try {
      player.failover(); // Hindi lane dies with no manual choice -> gauntlet (once)
      await settle();
      assert.equal(searches(), 1);

      await player.setSource('multi-mp4'); // user taps a measured multi-audio lane in Sources
      player.failover(); // the manual pick dies -> plain chain, NO gauntlet
      await settle();
      assert.equal(searches(), 1, 'a manual pick must not be hijacked by the stored language preference');
      assert.equal(player.currentSource?.id, 'hi-mp4',
        'the measured Hindi lane outranks the English one in the plain chain');

      player.failover(); // the Hindi lane dies too -> manual group spent, preference reasserts
      await settle();
      assert.equal(searches(), 2, 'once the manual group is set aside the gauntlet may run again');
    } finally {
      try { player.destroy(); } catch { /* best effort */ }
      restore();
    }
    console.log('✓ T2 a manual server pick is honored; stored Hindi preference reasserts afterwards');
  }

  // T3: URL audio language only biases the initial selection. Once a lane
  // fails, automatic failover uses the normal priority chain instead of
  // re-running the requested-language gauntlet or keeping the URL hint as a hard tier.
  {
    const { player, searches, restore } = makePlayer(false);
    try {
      const highQualityEnglish = {
        ...enLane, id: 'best-en-mp4', fingerprint: 'fp-best-en', quality: '1440p',
      };
      const lowerQualityJapanese = {
        ...japaneseLane, id: 'lower-ja-mp4', fingerprint: 'fp-lower-ja', quality: '720p',
      };
      player.sources = [hiLane, highQualityEnglish, lowerQualityJapanese];
      player.currentSource = hiLane;
      player.currentAudio = null;
      player.desiredAudioLang = 'hi';
      player.input.provenance = { lang: 'url' };

      player.failover();
      await settle();
      assert.equal(searches(), 0, 'URL audio must not start a later failover language search');
      assert.equal(player.currentSource?.id, 'best-en-mp4',
        'later URL-origin failover uses the measured ladder-first priority order');
    } finally {
      try { player.destroy(); } catch { /* best effort */ }
      restore();
    }
    console.log('✓ T3 URL audio is initial-only; later failover uses the normal priority chain');
  }

  // T4: an eligible measured adaptive lane wins the failover race before a
  // fixed-quality Hindi lane, even with a stored Hindi preference. This must
  // also bypass the exhaustive language gauntlet on the automatic path.
  {
    const { player, searches, restore } = makePlayer(false);
    try {
      const fixedHindi = {
        ...hiLane, id: 'fixed-hindi-mp4', fingerprint: 'fp-fixed-hindi',
      };
      player.sources = [hiLane, fixedHindi, adaptiveLane];
      player.currentSource = hiLane;
      player.currentAudio = null;
      player.desiredAudioLang = 'hi';
      player.input.provenance = undefined;
      player.activateSourceOption = async (option) => { player.currentSource = option; };

      player.failover();
      await settle();
      assert.equal(searches(), 0,
        'an eligible adaptive fallback bypasses language re-probing');
      assert.equal(player.currentSource?.id, adaptiveLane.id,
        'a measured adaptive lane outranks a fixed Hindi failover choice');
    } finally {
      try { player.destroy(); } catch { /* best effort */ }
      restore();
    }
    console.log('✓ T4 measured adaptive failover outranks a fixed Hindi lane without a language gauntlet');
  }

  // T5: after a dead-end, an AUTOMATIC re-application of the preference
  // (boot re-apply, track discovery, late evidence) must not re-enter the
  // gauntlet or resurrect failed lanes — that restart loop was the
  // "switching through sources for minutes at 00:00" storm on Hindi.
  {
    const { player, env, video, restore } = makePlayer();
    try {
      player.failover(); // gauntlet dead-ends once, English fallback restored
      await settle();
      assert.equal(player.languageSearchDeadended, true, 'precondition: breaker armed');
      const srcBefore = video._src;
      const currentBefore = player.currentSource?.id;

      const applied = await player.setInitialAudioPreference('hi');
      await settle();

      // The storm bounds: the sticky breaker blocks automatic gauntlet
      // re-entry and nothing switches. (Failure-set clearing stays allowed —
      // display ranking depends on that self-heal; the chain itself is
      // bounded by the no-start failover cap.)
      assert.equal(applied, false, 'the automatic application finds nothing new to switch to');
      assert.equal(player.languageSearchDeadended, true,
        'automatic dispatch never re-arms the dead-end breaker');
      assert.equal(video._src, srcBefore, 'no background source switch happened');
      assert.equal(player.currentSource?.id, currentBefore, 'the fallback keeps playing');
      assert.ok(!env.events.some((e) => e.event === 'audio:searching'),
        'no new language search was announced');
    } finally {
      try { player.destroy(); } catch { /* best effort */ }
      restore();
    }
    console.log('✓ T5 automatic preference re-application cannot restart the gauntlet after a dead-end');
  }

  // T6: the viewer's explicit request after a dead-end is still a fresh
  // attempt — it re-probes (clearing failure marks) and dead-ends cleanly.
  {
    const { player, env, restore } = makePlayer();
    try {
      player.failover();
      await settle();
      assert.equal(player.languageSearchDeadended, true, 'precondition: breaker armed');

      const failedBefore = player.failedSourceIds.size;
      await player.setAudio('hi'); // viewer taps Hindi again
      await settle();

      assert.ok(env.events.some((e) => e.event === 'audio:searching'),
        'an explicit request re-runs the language search despite the dead-end breaker');
      assert.ok(player.failedSourceIds.size <= failedBefore,
        'the explicit request starts from a clean failure set (fresh attempt)');
    } finally {
      try { player.destroy(); } catch { /* best effort */ }
      restore();
    }
    console.log('✓ T6 an explicit Hindi request after a dead-end re-probes as a fresh attempt and dead-ends cleanly');
  }

  // T7: four consecutive failovers without a single started stream take the
  // recovery/terminal path instead of walking the whole padded source list
  // (the minute-scale hopping at 00:00).
  {
    const { player, env, searches, restore } = makePlayer(false);
    try {
      // Pad the list so the plain chain would happily keep walking past four.
      for (let i = 0; i < 4; i++) {
        player.sources.push({ ...enLane, id: `pad-en-${i}`, fingerprint: `fp-pad-${i}` });
      }
      player.languageSearchDeadended = true; // gauntlet already spent
      player.hasStartedPlayback = false;
      let recovered = 0;
      player.recoverExhaustedSources = () => { recovered += 1; };

      for (let i = 0; i < 3; i++) {
        player.failover();
        await settle();
      }
      assert.equal(recovered, 0, 'three dead joins stay inside the plain chain');
      const switches = env.events.filter((e) => e.event === 'server:switch').length;
      assert.ok(switches >= 3, `the chain was actually walking lanes (switches=${switches})`);

      player.failover();
      await settle();
      assert.equal(recovered, 1,
        'four consecutive never-started failovers take the recovery/terminal path');
      assert.equal(searches(), 0, 'the cap never re-runs the language gauntlet');
    } finally {
      try { player.destroy(); } catch { /* best effort */ }
      restore();
    }
    console.log('✓ T7 a never-started storm is bounded: four dead joins, then recovery instead of endless hopping');
  }

  console.log('Failover language dead-end: all regressions pass.');
} finally {
  /* globals restored in each block */
}
