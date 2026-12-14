// Subtitle loading must recover valid sidecars, reject unusable tracks without
// changing playback state, and never export caption errors as player failures.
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

const [{ ElfuraPlayer }, { EventBus, PostMessageBridge }] = await Promise.all([
  buildModule('src/core/player.ts'),
  buildModule('src/core/events.ts'),
]);
const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
globalThis.window = { location: { href: 'https://player.example/embed.html' }, setTimeout, clearTimeout };

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  async text() { return body; },
});

function makePlayer(tracks) {
  const events = [];
  const renderer = {
    enabled: false,
    cues: [],
    setEnabled(value) { this.enabled = value; },
    setCues(value) { this.cues = [...value]; },
    setStyle(patch) { this.style = { ...this.style, ...patch }; },
    refresh() {},
  };
  const assRenderer = {
    content: null,
    clearCount: 0,
    timeOffset: 0,
    async setTrack(content, isCurrent) {
      if (!isCurrent()) return false;
      this.content = content;
      return true;
    },
    async clear() { this.content = null; this.clearCount++; },
    setTimeOffset(value) { this.timeOffset = value; },
  };
  const player = Object.create(ElfuraPlayer.prototype);
  Object.assign(player, {
    subtitleTracks: tracks,
    currentSubtitle: null,
    subtitleRequestSeq: 0,
    subtitlePreferredLang: null,
    subtitleExplicitlyOff: false,
    subtitleManualTrackId: null,
    subtitleManualSourceKey: null,
    subtitleSourceKey: null,
    subtitleMatchSeq: 0,
    subtitleDurationLoadSeq: -1,
    subtitleDurationSec: null,
    subtitleTimelineEndByUrl: new Map(),
    subtitleTimelinePendingByUrl: new Map(),
    engineLoadSeq: 0,
    cues: [],
    renderer,
    assRenderer,
    input: { config: { subtitles: true, persistSubs: false } },
    hls: null,
    destroyed: false,
    emittedEvents: events,
    emit(name, data) { events.push({ name, data }); },
  });
  return player;
}

try {
  // A direct SRT sidecar loads and renders. A failed follow-up leaves the
  // working captions in place and produces only the non-fatal subtitle event.
  {
    const english = { id: 'external:en:0', lang: 'en', label: 'English', kind: 'external', url: 'https://player.example/subs/en' };
    const hindi = { id: 'external:hi:1', lang: 'hi', label: 'Hindi', kind: 'external', url: 'https://player.example/subs/hi' };
    const player = makePlayer([english, hindi]);
    globalThis.fetch = async (url, options) => {
      assert.equal(options.credentials, 'omit');
      if (url === english.url) {
        return response('1\n00:00:01,000 --> 00:00:02,000\nHello from English\n');
      }
      if (url === hindi.url) return response('', 503);
      throw new Error(`unexpected subtitle request: ${url}`);
    };

    assert.equal(await player.setSubtitle(english.id), true);
    assert.equal(player.currentSubtitle.id, english.id);
    assert.equal(player.renderer.enabled, true);
    assert.equal(player.cues.length, 1);
    assert.equal(player.renderer.cues[0].text, 'Hello from English');
    assert.equal(player.emittedEvents.filter((event) => event.name === 'subtitleChange').length, 1);

    assert.equal(await player.setSubtitle(hindi.id), false);
    assert.equal(player.currentSubtitle.id, english.id, 'a bad replacement must preserve the currently working track');
    assert.equal(player.renderer.cues[0].text, 'Hello from English');
    assert.equal(player.emittedEvents.some((event) => event.name === 'error'), false,
      'a subtitle HTTP failure is not a playback error');
    assert.deepEqual(player.emittedEvents.filter((event) => event.name === 'subtitleError').map((event) => event.data), [
      { code: 'subtitle-load-failed', lang: 'hi', message: 'Subtitle request failed (HTTP 503)' },
    ]);
  }

  // ASS must reach libass as the original script. A nonempty partial parser cue
  // list is not used as a substitute for styles, positioning, transforms, or
  // karaoke; the DOM cue renderer stays empty for this track.
  {
    const track = { id: 'external:ja:0', lang: 'ja', label: 'Japanese ASS', kind: 'external', url: 'https://player.example/subs/episode.ass' };
    const player = makePlayer([track]);
    const script = `[Script Info]\nScriptType: v4.00+\nPlayResX: 640\nPlayResY: 360\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Fredoka,36,&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,1,2,30,30,24,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.50,0:00:03.00,Default,,0,0,0,,{\\an7\\pos(80,80)\\t(0,500,\\fscx120)}Positioned and transformed\n`;
    globalThis.fetch = async () => response(script);

    assert.equal(await player.setSubtitle(track.id), true);
    assert.equal(player.assRenderer.content, script, 'the complete ASS script reaches the renderer intact');
    assert.equal(player.cues.length, 0, 'ASS is not flattened into partial DOM cues');
    assert.equal(player.renderer.cues.length, 0, 'the generic renderer cannot paint a second, lossy version');
    player.setSubtitleStyle({ fontFamily: 'Georgia, serif' });
    assert.equal(player.renderer.style.fontFamily, 'Georgia, serif', 'the VTT/SRT style control still updates the DOM renderer');
    assert.equal(player.assRenderer.content, script, 'user style changes never rewrite or flatten the ASS script');
    player.setSubtitleOffset(1.25);
    assert.equal(player.assRenderer.timeOffset, -1.25, 'ASS uses the same offset direction as VTT/SRT');

    assert.equal(await player.setSubtitle(null), true);
    assert.equal(player.assRenderer.content, null, 'turning subtitles off disposes the ASS track');
    assert.equal(player.renderer.enabled, false);
  }

  // Sidecar tracks can be HLS WebVTT media playlists. Resolve relative segment
  // URLs, check their HTTP status, and map each segment's local timestamps onto
  // the playlist timeline (including the standard MPEGTS timestamp map).
  {
    const playlistUrl = 'https://player.example/subs/playlist.m3u8';
    const firstUrl = 'https://player.example/subs/first.vtt';
    const secondUrl = 'https://player.example/subs/second.vtt';
    const track = { id: 'external:en:0', lang: 'en', label: 'English', kind: 'external', url: playlistUrl };
    const player = makePlayer([track]);
    const requests = [];
    globalThis.fetch = async (url) => {
      requests.push(url);
      if (url === playlistUrl) return response('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.0,\nfirst.vtt\n#EXTINF:5.0,\nsecond.vtt\n#EXT-X-ENDLIST\n');
      if (url === firstUrl) return response('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nFirst segment\n');
      if (url === secondUrl) return response('WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:450000\n\n00:00:00.500 --> 00:00:01.500\nSecond segment\n');
      throw new Error(`unexpected subtitle request: ${url}`);
    };

    assert.equal(await player.setSubtitle(track.id), true);
    assert.deepEqual(requests, [playlistUrl, firstUrl, secondUrl]);
    assert.deepEqual(player.cues.map(({ text, start, end }) => ({ text, start, end })), [
      { text: 'First segment', start: 1, end: 2 },
      { text: 'Second segment', start: 5.5, end: 6.5 },
    ]);
  }

  // If users switch tracks quickly, a late response from the older selection
  // must not replace the captions from the last selected track.
  {
    const english = { id: 'external:en:0', lang: 'en', label: 'English', kind: 'external', url: 'https://player.example/subs/en' };
    const hindi = { id: 'external:hi:1', lang: 'hi', label: 'Hindi', kind: 'external', url: 'https://player.example/subs/hi' };
    const player = makePlayer([english, hindi]);
    const pending = new Map();
    globalThis.fetch = (url) => new Promise((resolve) => pending.set(url, resolve));

    const englishLoad = player.setSubtitle(english.id);
    const hindiLoad = player.setSubtitle(hindi.id);
    pending.get(hindi.url)(response('1\n00:00:01,000 --> 00:00:02,000\nHindi wins\n'));
    assert.equal(await hindiLoad, true);
    pending.get(english.url)(response('1\n00:00:01,000 --> 00:00:02,000\nStale English\n'));
    assert.equal(await englishLoad, false);
    assert.equal(player.currentSubtitle.id, hindi.id);
    assert.equal(player.cues[0].text, 'Hindi wins');
  }

  // The parent bridge intentionally does not forward subtitleError, while real
  // terminal playback errors continue to reach the embedding site.
  {
    const messages = [];
    const fakeWindow = {
      parent: { postMessage(message, targetOrigin) { messages.push({ message, targetOrigin }); } },
      addEventListener() {},
    };
    globalThis.window = fakeWindow;
    const bus = new EventBus();
    const bridge = new PostMessageBridge({ sessionId: 'fixture', targetOrigin: 'https://embed.example', enabled: true });
    bridge.bind(bus, fakeWindow);
    bus.emit('subtitleError', { code: 'subtitle-load-failed', lang: 'en' });
    assert.equal(messages.length, 0, 'the embedding page must not receive a caption error as a player failure');
    bus.emit('error', { code: 'all-sources-failed' });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].message.name, 'error');
  }

  console.log('✓ Subtitle sidecars load, HLS WebVTT cues are time-mapped, stale requests are ignored, and caption failures stay out of playback error events.');
} finally {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
}
