// Keep multiple ordinary subtitle releases per language and choose the one
// whose last cue best fits the active stream. A source switch must re-run the
// match using that stream's own runtime, while explicit Off remains respected.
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

const [{ ElfuraPlayer }, { fetchOpenSubtitlesFallback }] = await Promise.all([
  buildModule('src/core/player.ts'),
  buildModule('backend/src/subtitles.ts'),
]);
const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
globalThis.window = { location: { href: 'https://player.example/embed.html' }, setTimeout, clearTimeout };

const subtitleEntry = (url, file, extra = {}) => ({
  url: `https://subs.example.test/${url}`,
  lang: 'en',
  subtitleFileName: file,
  SubEncoding: 'UTF-8',
  ...extra,
});

function makePlayer() {
  const events = [];
  const renderer = {
    enabled: false,
    cues: [],
    setEnabled(value) { this.enabled = value; },
    setCues(value) { this.cues = [...value]; },
    refresh() {},
  };
  const assRenderer = {
    async clear() {},
    async setTrack() { return true; },
  };
  const player = Object.create(ElfuraPlayer.prototype);
  Object.assign(player, {
    subtitleTracks: [],
    currentSubtitle: null,
    subtitleRequestSeq: 0,
    subtitlePreferredLang: null,
    subtitleExplicitlyOff: false,
    subtitleManualTrackId: null,
    subtitleManualSourceKey: null,
    subtitleSourceKey: 'source-a',
    subtitleMatchSeq: 0,
    subtitleDurationLoadSeq: 1,
    subtitleDurationSec: 1_800,
    subtitleTimelineEndByUrl: new Map(),
    subtitleTimelinePendingByUrl: new Map(),
    engineLoadSeq: 1,
    currentSource: { id: 'source-a' },
    cues: [],
    renderer,
    assRenderer,
    input: {
      config: {
        subtitles: true,
        persistSubs: false,
        subsrc: [],
      },
    },
    hls: null,
    destroyed: false,
    emittedEvents: events,
    emit(name, data) { events.push({ name, data }); },
    video: { duration: 1_800 },
  });
  return player;
}

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  async text() { return body; },
});

try {
  // The OpenSubtitles fallback now keeps several distinct candidates for the
  // same language (bounded to three) and gives each a safe, readable label.
  {
    const entries = [
      subtitleEntry('english-a.srt', 'Movie.A.srt'),
      subtitleEntry('english-b.srt', 'Movie.B.srt', { SubEncoding: 'UTF-16' }),
      subtitleEntry('english-c.srt', 'Movie.C.srt', { SubEncoding: 'ASCII' }),
      subtitleEntry('english-d.srt', 'Movie.D.srt'),
      subtitleEntry('english-a.srt', 'duplicate.srt'),
    ];
    let calls = 0;
    globalThis.fetch = async (url) => {
      calls++;
      assert.match(String(url), /subtitles\/movie\/tt7654321\.json$/);
      return { ok: true, async json() { return { subtitles: entries }; } };
    };
    const tracks = await fetchOpenSubtitlesFallback(
      { enabled: true, openSubtitlesBase: 'https://subs.example.test', timeoutMs: 2_000 },
      { type: 'movie', imdbId: 'tt7654321' },
    );
    assert.equal(calls, 1);
    assert.equal(tracks.length, 3, 'duplicate URLs are removed and variant count is bounded');
    assert.deepEqual(tracks.map((track) => track.label), [
      'English',
      'English · Alternative 2',
      'English · Alternative 3',
    ]);
    assert.equal(tracks[0].default, true);
    assert.equal(tracks[1].default, false);
  }

  // The new multi-variant matching remains limited to normal SRT/WebVTT. An
  // ASS/SSA-only catalogue still gets the existing single subtitle fallback.
  {
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return {
          subtitles: [
            subtitleEntry('only-a.ass', 'Only.A.ass'),
            subtitleEntry('only-b.ssa', 'Only.B.ssa'),
          ],
        };
      },
    });
    const tracks = await fetchOpenSubtitlesFallback(
      { enabled: true, openSubtitlesBase: 'https://subs.example.test', timeoutMs: 2_000 },
      { type: 'movie', imdbId: 'tt7654322' },
    );
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].format, 'ass');
  }

  // Runtime matching is source-specific. Source A is 30 minutes and selects
  // the short release; Source B is 60 minutes and selects the long release
  // without losing the viewer's chosen language.
  {
    const player = makePlayer();
    const shortUrl = 'https://subs.example.test/short.srt';
    const longUrl = 'https://subs.example.test/long.srt';
    const shortBody = '1\n00:29:48,000 --> 00:29:50,000\nShort release\n';
    const longBody = '1\n00:59:48,000 --> 00:59:50,000\nLong release\n';
    const requests = [];
    globalThis.fetch = async (url) => {
      requests.push(String(url));
      if (url === shortUrl) return response(shortBody);
      if (url === longUrl) return response(longBody);
      throw new Error(`unexpected subtitle request: ${url}`);
    };

    player.input.config.subsrc = [
      { lang: 'en', label: 'English', url: shortUrl },
      { lang: 'en', label: 'English · Alternative 2', url: longUrl },
    ];
    player.mergeExternalSubs();
    assert.deepEqual(player.subtitleTracks.map((track) => track.label), [
      'English',
      'English · Alternative 2',
    ], 'the UI can distinguish same-language releases');

    player.subtitlePreferredLang = 'en';
    await player.refreshSubtitleForCurrentSource();
    assert.equal(player.currentSubtitle?.url, shortUrl, 'the first source chooses the 30-minute match');
    assert.equal(player.cues[0].text, 'Short release');
    assert.deepEqual(requests.sort(), [shortUrl, longUrl].sort(), 'candidate timing is inspected once');

    // A new engine load resets only the per-source exact-track lock and duration.
    // Rebuilding the active source list triggers a fresh comparison against the
    // second stream length; the cached cue endpoints avoid redundant downloads.
    player.engineLoadSeq = 2;
    player.currentSource = { id: 'source-b' };
    player.subtitleSourceKey = 'source-b';
    player.subtitleDurationLoadSeq = 2;
    player.subtitleDurationSec = 3_600;
    player.video.duration = 3_600;
    player.subtitleManualTrackId = null;
    player.subtitleManualSourceKey = null;
    player.currentSubtitle = null;
    player.cues = [];
    player.subtitleTracks = [];
    player.mergeExternalSubs();
    await player.refreshSubtitleForCurrentSource();
    assert.equal(player.currentSubtitle?.url, longUrl, 'source changes re-match against the new stream runtime');
    assert.equal(player.cues[0].text, 'Long release');
    assert.equal(requests.length, 3, 're-search reuses cached cue-end metadata and only fetches the winning track for playback');
    assert.equal(requests.filter((url) => url === shortUrl).length, 1);
    assert.equal(requests.filter((url) => url === longUrl).length, 2);

    await player.setSubtitle(null);
    player.engineLoadSeq = 3;
    player.currentSource = { id: 'source-c' };
    player.subtitleSourceKey = 'source-c';
    player.subtitleDurationLoadSeq = 3;
    player.subtitleDurationSec = 1_800;
    player.currentSubtitle = null;
    player.subtitleTracks = [];
    player.mergeExternalSubs();
    await player.refreshSubtitleForCurrentSource();
    assert.equal(player.currentSubtitle, null, 'explicit Off is not undone by a later source switch');
  }

  console.log('✓ Multiple subtitle releases are retained and the best runtime match is recalculated for every source.');
} finally {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
}
