// Regression coverage for provider-reported source-language choices. Claims
// remain selectable separately from measured audio, but do not steer automatic ranking.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { handleStreamRelay } from '../../dist/backend/relay.js';
import { openStreamTicket } from '../../dist/backend/security.js';
import { selectPlaybackCandidates } from '../../dist/backend/sources/selection.js';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { rewriteHlsManifest } from '../../dist/backend/relay.js';

// Generic candidate fixtures keep this language-picker contract independent of
// any one provider's catalogue parser or URL shape.
const rows = {
  languages: ['hi', 'en', 'te'],
  candidates: [
    { key: 'solo-hindi', url: 'https://media.fixture.example/watch?fixture=hindi', type: 'hls', quality: '1080p', rank: 0, claimedAudioLang: 'hi' },
    { key: 'solo-english', url: 'https://media.fixture.example/watch?fixture=english', type: 'hls', quality: '1080p', rank: 1, claimedAudioLang: 'en' },
    { key: 'solo-telugu', url: 'https://media.fixture.example/watch?fixture=telugu', type: 'hls', quality: '720p', rank: 2, claimedAudioLang: 'te' },
    { key: 'solo-unknown', url: 'https://media.fixture.example/watch?fixture=unlabelled', type: 'hls', quality: '480p', rank: 3 },
  ],
};
assert.deepEqual([...rows.languages].sort(), ['en', 'hi', 'te']);
assert.deepEqual(rows.candidates.map(row => row.claimedAudioLang), ['hi', 'en', 'te', undefined]);
assert(rows.candidates.every(row => !row.availableAudioLangs?.length && !row.multiAudio),
  'title-wide languages must not be attached to individual single-language streams');

const adapter = { id: 'source-3', label: 'Source 3', traits: [] };
const selected = selectPlaybackCandidates(rows.candidates.map(candidate => ({ adapter, candidate })), 'hi');
const selectedHindiClaim = selected.find(entry => entry.candidate.url === rows.candidates[0].url)?.candidate;
assert(selectedHindiClaim, 'a provider-reported source choice remains available');
const sameTierReportComparison = selectPlaybackCandidates([
  { adapter, candidate: {
    key: 'unknown-same-tier', url: 'https://media.fixture.example/watch?fixture=unknown-same-tier',
    type: 'hls', quality: '1080p', rank: 0,
  } },
  { adapter, candidate: { ...rows.candidates[0], rank: 1 } },
], 'hi');
assert.equal(sameTierReportComparison[0].candidate.key, 'unknown-same-tier',
  'a report-only Hindi claim does not displace an otherwise equal unknown source automatically');
assert.equal(selectedHindiClaim.audioLang, undefined);
assert.equal(selectedHindiClaim.availableAudioLangs, undefined);
assert.equal(selectedHindiClaim.multiAudio, false);
assert.equal(selectedHindiClaim.claimedAudioLang, undefined,
  'provider claims remain separate from measured audio fields');
assert.deepEqual(selectedHindiClaim.reportedAudioLangs, ['hi'],
  'the normalized report is carried to the player as a source-language choice');
assert(selected.some(entry => entry.candidate.url === rows.candidates[3].url),
  'the unlabeled raw stream remains available as an unknown-language fallback');
const untaggedClaim = { ...rows.candidates[0], audioLang: 'und' };
const unmeasuredSelection = selectPlaybackCandidates([{ adapter, candidate: untaggedClaim }], 'hi')[0].candidate;
assert.equal(unmeasuredSelection.availableAudioLangs, undefined);
assert.equal(unmeasuredSelection.claimedAudioLang, undefined,
  'catalog language hints are stripped even when an adapter supplied an `und` audio field');

const cfg = loadBackendConfig({ ELFURA_SECRET: 'solo-language-regression-secret', OPENSUBTITLES_ENABLED: '0' });
const registry = Object.create(SourceRegistry.prototype);
registry.cfg = cfg;
const option = registry.sealCandidate(adapter, unmeasuredSelection, 1, new Map(), '/api/v1/stream');
assert.equal(option.claimedAudioLang, undefined);
assert.equal(option.claimedAudioLangs, undefined);
assert.deepEqual(option.reportedAudioLangs, ['hi']);
assert.equal(option.availableAudioLangs, undefined);
assert.equal(option.audioTracks.length, 0);
assert.doesNotMatch(option.label, /provider|unverified/i);
const ticketValue = new URL(option.url, 'https://elfura.test').searchParams.get('t');
const ticket = openStreamTicket(cfg.secret, ticketValue);
assert.equal(ticket?.l, undefined, 'an unverified catalogue hint never becomes a relay language annotation');
assert.equal(ticket?.lang, undefined, 'the ticket uses the relay schema key `l`');
assert.equal(ticket?.k, 'm', 'HLS choices must be marked as manifests so the relay rewrites query-shaped playlists');
const measuredOption = registry.sealCandidate(adapter, {
  ...rows.candidates[0], audioLang: 'hi', availableAudioLangs: ['hi'],
}, 4, new Map(), '/api/v1/stream');
const measuredTicket = openStreamTicket(cfg.secret, new URL(measuredOption.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(measuredTicket?.l, 'hi', 'measured single-language evidence may annotate an untagged rendition');

const unknownOption = registry.sealCandidate(adapter, rows.candidates[3], 2, new Map(), '/api/v1/stream');
const unknownTicket = openStreamTicket(cfg.secret, new URL(unknownOption.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(unknownTicket?.u, 'https://media.fixture.example/watch?fixture=unlabelled',
  'the otherwise-discarded generic row is retained behind the normal stream relay');
assert.equal(unknownTicket?.k, 'm', 'unlabelled HLS is still treated as a manifest, not passed through raw');
assert.equal(unknownTicket?.l, undefined, 'the relay does not invent a language for an unlabelled stream');

// Exercise the exact switching path: the provider URL has no `.m3u8` suffix
// and returns a generic content type. The ticket kind is what lets the relay
// recognize and rewrite it before the browser switches onto the candidate.
{
  const originalFetch = globalThis.fetch;
  const manifest = ['#EXTM3U', '#EXTINF:5,', 'segment.ts', '#EXT-X-ENDLIST'].join('\n');
  const relayServer = createServer((req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    void handleStreamRelay(req, res, {
      secret: cfg.secret,
      allowOrigin: '*',
      ticketParam: requestUrl.searchParams.get('t') || '',
      streamPath: '/api/v1/stream',
      relayMode: 'full',
      requireHttpsOffload: false,
    });
  });
  globalThis.fetch = async (input, init) => String(input) === ticket.u
    ? new Response(manifest, { headers: { 'content-type': 'application/octet-stream' } })
    : originalFetch(input, init);
  try {
    await new Promise((resolve, reject) => {
      relayServer.once('error', reject);
      relayServer.listen(0, '127.0.0.1', resolve);
    });
    const address = relayServer.address();
    const response = await originalFetch(`http://127.0.0.1:${address.port}${option.url}`);
    assert.equal(response.status, 200);
    const rewrittenManifest = await response.text();
    assert.match(response.headers.get('content-type') || '', /application\/vnd\.apple\.mpegurl/i);
    assert.match(rewrittenManifest, /\/api\/v1\/stream\?t=/, 'segment URLs must be proxied before switching');
    assert.doesNotMatch(rewrittenManifest, /segment\.ts/, 'the upstream segment path must not leak to the browser');
  } finally {
    globalThis.fetch = originalFetch;
    if (relayServer.listening) {
      await new Promise((resolve) => relayServer.close(resolve));
    }
  }
}

const typedCandidate = {
  ...rows.candidates[0],
  audioTracks: [{ lang: 'en', label: 'English', url: 'https://cdn.example/audio.m4a' }],
};
const mp4Option = registry.sealCandidate(adapter, { ...typedCandidate, type: 'mp4' }, 2, new Map(), '/api/v1/stream');
const mp4Ticket = openStreamTicket(cfg.secret, new URL(mp4Option.url, 'https://elfura.test').searchParams.get('t'));
assert.equal(mp4Ticket?.k, 'a', 'MP4 source choices must be marked as media assets');
const audioTicket = openStreamTicket(cfg.secret, new URL(mp4Option.audioTracks[0].url, 'https://elfura.test').searchParams.get('t'));
assert.equal(audioTicket?.k, 'a', 'external audio tickets must preserve range/asset handling');
const subtitleFixtureAdapter = { id: 'fixture-subtitle-lane', label: 'Fixture subtitle lane', traits: ['animeEpisode'] };
const subtitleOption = registry.sealCandidate(subtitleFixtureAdapter, {
  ...rows.candidates[0],
  subtitles: [{ lang: 'hi', label: 'Hindi', url: 'https://cdn.example/subtitles.vtt' }],
}, 3, new Map(), '/api/v1/stream');
const subtitleTicket = openStreamTicket(cfg.secret, new URL(subtitleOption.subtitles[0].url, 'https://elfura.test').searchParams.get('t'));
assert.equal(subtitleTicket?.k, 's', 'subtitle tickets must retain subtitle-specific relay handling');

const singleUntaggedMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="audio"',
  'video.m3u8',
].join('\n');
const rewritten = rewriteHlsManifest(singleUntaggedMaster, 'https://cdn.example/master.m3u8', undefined,
  cfg.secret, '/api/v1/stream', measuredTicket.l);
assert.match(rewritten, /LANGUAGE="hi"/i, 'the proxy should annotate its sole untagged rendition with the row language');
assert.match(rewritten, /NAME="Hindi"/i);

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
const player = Object.create(ElfuraPlayer.prototype);
const soloHindi = {
  id: 'solo-hi', sourceId: 'source-3', label: 'Source 3', type: 'hls', url: 'https://media.fixture.example/solo-hi.m3u8',
  audioLang: 'hi', quality: '1080p', audioTracks: [], subtitles: [], availableAudioLangs: ['hi'],
};
player.sources = [soloHindi];
player.currentSource = soloHindi;
player.currentAudio = null;
player.audioTracks = [];
player.failedSourceIds = new Set();
player.failedFingerprints = new Set();
player.measuredRttByFp = new Map();
player.desiredAudioLang = 'hi';
player.input = { config: { audioTracks: [], persistAudio: false } };
player.activeProbe = null;
player.emit = () => {};
player.applyInitialAudio = () => {};
player.isCandidateFailed = () => false;
player.mergeNativeAudio([{ id: 0, lang: 'und', label: 'Audio', default: true }]);
assert.equal(player.audioTracks[0]?.lang, 'hi', 'measured single-language evidence can label its untagged native track');

const tracks = [{ id: 0, lang: 'und', name: 'Audio' }];
assert.equal(player.applyHlsProbeAudioSelection(
  { targetLang: 'hi', opt: soloHindi }, tracks, { audioTrack: -1 },
), true, 'a measured Hindi row remains selectable when its sole manifest track is untagged');
assert.equal(player.applyHlsProbeAudioSelection(
  { targetLang: 'hi', opt: soloHindi }, [{ id: 0, lang: 'en', name: 'English' }], { audioTrack: -1 },
), false, 'an explicit conflicting manifest language must override an earlier measurement');
assert.equal(player.applyHlsProbeAudioSelection(
  { targetLang: 'hi', opt: { ...soloHindi, audioLang: undefined, multiAudio: true, availableAudioLangs: ['hi', 'en'] } }, tracks, { audioTrack: -1 },
), false, 'a measured multi-language source still requires an actual target track when probing');

const attempts = [];
const searchPlayer = Object.create(ElfuraPlayer.prototype);
Object.assign(searchPlayer, {
  sources: [soloHindi], currentSource: null, currentAudio: null, audioTracks: [],
  failedSourceIds: new Set(), failedFingerprints: new Set(), measuredRttByFp: new Map(),
  desiredAudioLang: null, initialAudioApplied: false, audioSearchSeq: 0, activeProbe: null,
  destroyed: false, video: { currentTime: 0, paused: true, readyState: 0 }, shell: { dataset: {} },
  input: { config: { persistAudio: false } },
  externalAudio: { deactivate() {}, activate: async () => ({ ok: true }) },
  emit: () => {}, canPreProbeViaFetch: () => false,
  reorderSourcesHierarchy: () => {}, recordDiscoveredAudioLangs: () => {},
});
searchPlayer.probeRawCandidateForLanguage = async (candidate, lang) => {
  attempts.push([candidate.id, lang]);
  searchPlayer.currentSource = candidate;
  return { ok: true };
};
searchPlayer.activateSourceOption = async candidate => { searchPlayer.currentSource = candidate; };
assert.equal(await searchPlayer.setAudio('hi'), true, 'selecting a measured solo language should succeed');
assert.deepEqual(attempts, [['solo-hi', 'hi']], 'the language switch must not fall through to another language row');

// A raw catalogue field is not a client-facing language choice. The backend
// must normalize it into `reportedAudioLangs` before prewarmed selection can use it.
const claimedOnlyHindi = { ...soloHindi, audioLang: undefined, availableAudioLangs: undefined, multiAudio: false, claimedAudioLang: 'hi' };
const fastestEnglish = {
  ...soloHindi, id: 'fast-en', sourceId: 'source-3', audioLang: 'en',
  availableAudioLangs: ['en'],
};
const prewarmedPlayer = Object.create(ElfuraPlayer.prototype);
const prewarmedConfig = { mediaType: 'tv', season: 1, episode: 1, tmdb: '123', lang: undefined };
let prewarmedChoice = null;
Object.assign(prewarmedPlayer, {
  input: { config: prewarmedConfig }, destroyed: false, episodeGeneration: 0,
  resolveGeneration: 0, resolveAbort: null, lateHydrationToken: 0, audioSearchSeq: 0,
  activeProbe: null, engineLoadSeq: 0, desiredAudioLang: 'hi', mediaInfo: null,
  sources: [], pendingSourceGroups: [], failedSourceIds: new Set(), failedFingerprints: new Set(),
  prewarmedKeyTriggered: '',
  prewarmedNext: {
    season: 1, episode: 2, sources: [fastestEnglish, claimedOnlyHindi],
    fastest: fastestEnglish,
  },
  video: { pause() {}, removeAttribute() {}, load() {} },
  emit: () => {}, recomputeNextEpisodeTarget: () => {}, teardownEngine: () => {},
  fetchSeasonEpisodes: () => {}, reorderSourcesHierarchy: () => {},
  scheduleLateSourceHydration: () => {}, resolveBackendMediaUrl: value => value,
  activateSourceOption: async candidate => { prewarmedChoice = candidate; },
  playSelectedEpisode: () => {},
});
const previousWindow = globalThis.window;
globalThis.window = { location: { pathname: '/watch' } };
try {
  await prewarmedPlayer.loadEpisode(1, 2);
  assert.equal(prewarmedChoice?.id, 'fast-en', 'prewarmed selection must ignore unmeasured provider language claims');
} finally {
  if (previousWindow === undefined) delete globalThis.window;
  else globalThis.window = previousWindow;
}

console.log('✓ Provider reports are selectable source choices, stay separate from relay annotations, and measured single-language evidence remains playable.');
