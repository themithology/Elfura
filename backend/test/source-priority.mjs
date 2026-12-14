// Regression coverage for audio-aware source ordering across registry and player.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import {
  comparePlaybackOptionPriority,
  hasRealQualityLadder,
  is4KPlaybackOption,
  isMeasuredMultiLanguageOption,
  playbackPriorityTier,
  selectPlaybackCandidates,
} from '../../dist/backend/sources/selection.js';

const originalFetch = globalThis.fetch;
const keepAlive = setInterval(() => {}, 1000);
const multiLanguageMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio-en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="ja",NAME="Japanese",URI="audio-ja.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360,AUDIO="aud"',
  'video-360.m3u8',
].join('\n');
const wrongRuntimeMultiLanguageMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio-en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="ja",NAME="Japanese",URI="audio-ja.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360,AUDIO="aud"',
  'wrong-runtime-video.m3u8',
].join('\n');
const multiQualityMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hi",NAME="Hindi",DEFAULT=YES,URI="audio-hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=1280x720,AUDIO="aud"',
  'video-720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1920x1080,AUDIO="aud"',
  'video-1080.m3u8',
].join('\n');
const screenshotSource2Master = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1920x1080',
  'source-2-1080.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=950000,RESOLUTION=1280x720',
  'source-2-720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=854x480',
  'source-2-480.m3u8',
].join('\n');
const screenshotSource6Master = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1920x1080',
  'source-6-1080.m3u8',
].join('\n');
const hindiMultiAudioMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio-en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hi",NAME="Hindi",URI="audio-hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360,AUDIO="aud"',
  'hindi-multiaudio-video.m3u8',
].join('\n');
const multiLanguageQualityMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio-en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hi",NAME="Hindi",URI="audio-hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=1280x720,AUDIO="aud"',
  'multilang-video-720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1920x1080,AUDIO="aud"',
  'multilang-video-1080.m3u8',
].join('\n');
const fixedHindiMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hi",NAME="Hindi",DEFAULT=YES,URI="audio-hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=3840x2160,AUDIO="aud"',
  'fixed-hindi-video.m3u8',
].join('\n');
const measuredHindiMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hi",NAME="Hindi",DEFAULT=YES,URI="audio-hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=640x360,AUDIO="aud"',
  'video-hi-360.m3u8',
].join('\n');
const partialQualityMaster = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1920x1080',
  'slow-child.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=1280x720',
  'video-720.m3u8',
].join('\n');
const mediaPlaylist = '#EXTM3U\n#EXTINF:300,\nsegment.ts\n#EXT-X-ENDLIST\n';
const wrongRuntimePlaylist = '#EXTM3U\n#EXTINF:120,\nsegment.ts\n#EXT-X-ENDLIST\n';

const fixtureCandidates = [
  { key: 'multilang', path: '/rank/multilang.m3u8', quality: '360p' },
  { key: 'wrong-runtime-multilang', path: '/rank/wrong-runtime-multilang.m3u8', quality: 'auto' },
  { key: 'multiquality', path: '/rank/multiquality.m3u8', quality: 'auto' },
  { key: 'multi-audio-hindi', path: '/rank/multi-audio-hindi.m3u8', quality: 'auto' },
  { key: 'multi-language-quality', path: '/rank/multilang-quality.m3u8', quality: 'auto' },
  { key: 'fixed-2160', path: '/rank/fixed-2160.m3u8', quality: '2160p', qualityOptions: 4 },
  { key: 'fixed-hindi', path: '/rank/fixed-hindi.m3u8', quality: '2160p', qualityOptions: 8 },
  { key: 'fixed-1080', path: '/rank/fixed-1080.m3u8', quality: '1080p' },
  { key: 'fixed-720', path: '/rank/fixed-720.m3u8', quality: '720p', qualityOptions: 4 },
  { key: 'reported-hi', path: '/rank/reported-hi.m3u8', quality: '480p', claimedAudioLang: 'hi' },
  { key: 'reported-ja', path: '/rank/reported-ja.m3u8', quality: '480p', claimedAudioLang: 'ja' },
  { key: 'measured-hi', path: '/rank/measured-hi.m3u8', quality: 'auto' },
  { key: 'unknown', path: '/rank/unknown.m3u8', quality: 'auto' },
  {
    key: 'partial-provider-ladder',
    path: '/rank/partial-ladder.m3u8',
    quality: '2160p',
    qualityOptions: 2,
    qualityLadder: [2160, 1080],
  },
  {
    key: 'unverified-provider-ladder',
    path: '/rank/unverified-ladder.m3u8',
    quality: 'auto',
    qualityOptions: 2,
    qualityLadder: [2160, 1080],
  },
];

const config = loadBackendConfig({
  ELFURA_SECRET: 'source-priority-regression',
  TMDB_API_BASE: 'http://localhost:42424',
  OPENSUBTITLES_ENABLED: '0',
});
const adapter = {
  id: 'fixture-priority',
  label: 'Fixture Priority',
  enabled: () => true,
  resolve: async () => ({
    candidates: fixtureCandidates.map(({ key, path, ...fields }, rank) => ({
      key,
      url: `https://priority-fixture.example${path}`,
      type: 'hls',
      rank,
      ...fields,
    })),
  }),
};
const screenshotAdapters = [
  {
    id: 'source-2',
    label: 'Source 2',
    enabled: () => true,
    resolve: async () => ({
      candidates: [{
        key: 'source-2-three-qualities',
        url: 'https://priority-fixture.example/rank/screenshot-source-2.m3u8',
        type: 'hls', quality: '1080p',
      }],
    }),
  },
  {
    id: 'source-6',
    label: 'Source 6',
    enabled: () => true,
    resolve: async () => ({
      candidates: [{
        key: 'source-6-reported-languages',
        url: 'https://priority-fixture.example/rank/screenshot-source-6.m3u8',
        type: 'hls', quality: '1080p', claimedAudioLangs: ['en', 'hi', 'te'],
      }],
    }),
  },
];

function sourceKey(option) {
  if (option.livenessUnverified) return option.quality === '2160p'
    ? 'partial-provider-ladder'
    : 'unverified-provider-ladder';
  if (option.multiAudio) {
    if (option.availableAudioLangs?.includes('hi')) {
      if ((option.qualityLadder?.length ?? 0) > 1) return 'multi-language-quality';
      return 'multi-audio-hindi';
    }
    return option.quality === 'auto' ? 'wrong-runtime-multilang' : 'multi-language';
  }
  if ((option.qualityLadder?.length ?? 0) > 1) return 'multi-quality';
  if (option.audioLang === 'hi') return option.quality === '2160p' ? 'fixed-hindi' : 'measured-hi';
  if (option.reportedAudioLangs?.includes('hi')) return 'reported-hi';
  if (option.reportedAudioLangs?.includes('ja')) return 'reported-ja';
  if (option.quality === '2160p') return 'fixed-2160';
  if (option.quality === '1080p') return 'fixed-1080';
  if (option.quality === '720p') return 'fixed-720';
  return 'unknown';
}

const selectedLanguagePriority = [
  { sourceId: 'source-1', quality: '2160p', audioLang: 'en', availableAudioLangs: ['en'] },
  { sourceId: 'source-2', multiAudio: true, availableAudioLangs: ['en', 'hi'], qualityLadder: [1080, 720] },
  { sourceId: 'source-3', qualityLadder: [1080, 720], audioLang: 'hi', availableAudioLangs: ['hi'] },
  { sourceId: 'source-4', multiAudio: true, availableAudioLangs: ['en', 'hi'] },
  { sourceId: 'source-5', quality: '480p', reportedAudioLangs: ['hi'] },
  { sourceId: 'source-6', multiAudio: true, availableAudioLangs: ['en', 'ja'] },
  { sourceId: 'source-7', quality: '480p', audioLang: 'hi', availableAudioLangs: ['hi'] },
  { sourceId: 'source-8', qualityLadder: [480], multiAudio: true, availableAudioLangs: ['en', 'hi'] },
  { sourceId: 'source-9', qualityLadder: [480, 360], multiAudio: true, availableAudioLangs: ['en', 'hi'] },
].sort((a, b) => comparePlaybackOptionPriority(a, b, 'hi')).map(option => option.sourceId);
const measuredLadderIds = new Set(['source-2', 'source-3', 'source-9']);
const firstSingleQuality = selectedLanguagePriority.findIndex(sourceId => !measuredLadderIds.has(sourceId));
assert(firstSingleQuality > 0 && selectedLanguagePriority.slice(0, firstSingleQuality).every(sourceId => measuredLadderIds.has(sourceId)),
  'every real multi-quality source leads every single-quality option, including 480p and mismatched-language choices');
assert.equal(selectedLanguagePriority[0], 'source-2',
  'multilingual evidence still breaks a tie between equal-height adaptive sources');
assert(selectedLanguagePriority.indexOf('source-9') < firstSingleQuality,
  'a measured ladder capped at 480p still leads every single-quality source');
assert(comparePlaybackOptionPriority(
  { quality: '480p', qualityLadder: [480, 360], multiAudio: true, availableAudioLangs: ['en', 'hi'] },
  { quality: '2160p', audioLang: 'hi', availableAudioLangs: ['hi'] },
  'hi',
) < 0, 'a real 480p multilingual ladder outranks a higher-resolution single-quality Hindi source');
assert(comparePlaybackOptionPriority(
  { quality: 'auto', qualityLadder: [1080, 720], audioLang: 'en', availableAudioLangs: ['en'] },
  { quality: '2160p', audioLang: 'hi', availableAudioLangs: ['hi'] },
  'hi',
) < 0, 'a standalone multi-quality source leads despite a language mismatch and lower maximum resolution');
const neutral480Priority = [
  { sourceId: 'source-1', quality: '1080p' },
  { sourceId: 'source-7', quality: '480p', audioLang: 'en', availableAudioLangs: ['en'] },
  { sourceId: 'source-8', qualityLadder: [480], multiAudio: true, availableAudioLangs: ['en', 'ja'] },
].sort((a, b) => comparePlaybackOptionPriority(a, b)).map(option => option.sourceId);
assert.deepEqual(neutral480Priority, ['source-1', 'source-8', 'source-7'],
  'a 1080p source leads, while measured 480p language/quality choices remain distinct options');
const equalQualitySourceOrder = [
  { sourceId: 'source-1', quality: '1080p', audioLang: 'en', availableAudioLangs: ['en'] },
  { sourceId: 'source-2', quality: '1080p', audioLang: 'en', availableAudioLangs: ['en'] },
].sort((a, b) => comparePlaybackOptionPriority(a, b)).map(option => option.sourceId);
assert.deepEqual(equalQualitySourceOrder, ['source-2', 'source-1'],
  'Source 1 is the lower-ranked fallback when existing media-priority evidence ties, even without a language preference');
assert(comparePlaybackOptionPriority(
  { sourceId: 'source-1', quality: '2160p' },
  { sourceId: 'source-2', quality: '1080p' },
) > 0, 'any 4K-capable source stays in the absolute last capability tier');
const measuredMultilingualWithoutFlag = {
  qualityLadder: [1080, 720],
  availableAudioLangs: ['en', 'hi'],
};
const measuredSingleLanguage = {
  qualityLadder: [1080, 720],
  availableAudioLangs: ['hi'],
};
const providerOnlyMultilingualClaim = {
  qualityLadder: [1080, 720],
  multiAudio: true,
  reportedAudioLangs: ['en', 'hi'],
};
assert.equal(isMeasuredMultiLanguageOption(measuredMultilingualWithoutFlag), true,
  'measured language codes are authoritative even if the convenience flag is missing');
assert.equal(isMeasuredMultiLanguageOption(providerOnlyMultilingualClaim), false,
  'provider claims and the multiAudio flag alone do not establish a measured multilingual stream');
assert(comparePlaybackOptionPriority(measuredMultilingualWithoutFlag, measuredSingleLanguage) < 0,
  'measured language breadth breaks a quality tie even without the multiAudio flag');
assert(comparePlaybackOptionPriority(measuredSingleLanguage, providerOnlyMultilingualClaim) < 0,
  'provider language claims do not outrank measured single-language evidence');
assert.equal(hasRealQualityLadder({ qualityOptions: 8, qualityLadder: [2160] }), false,
  'a provider count and one measured rendition do not establish adaptive quality');
assert.equal(hasRealQualityLadder({ qualityLadder: [1080, 720] }), true,
  'distinct measured heights establish a genuine quality ladder');
assert.equal(hasRealQualityLadder({ qualityLadder: [1080, 720], qualityLabelsUnreliable: true }), false,
  'unreliable provider labels do not establish a real quality ladder');
assert.equal(playbackPriorityTier({ qualityLadder: [2160, 1080], multiAudio: true, availableAudioLangs: ['en', 'hi'] }), 7,
  'an adaptive multi-audio ladder containing 2160p is assigned the absolute-last 4K tier');
assert.equal(is4KPlaybackOption({ qualityLadder: [1080, 2160] }), true,
  'measured 2160p in any position of an adaptive ladder is 4K-capable');
assert.equal(is4KPlaybackOption({ quality: 'auto', fourKCapable: true }), true,
  'a provider-advertised 4K ladder stays identifiable after its unverified quality labels are discarded');
const hardTierFixtures = [
  ['two-quality-multilingual', {
    qualityLadder: [1080, 720], multiAudio: true, availableAudioLangs: ['en', 'hi'], quality: '720p',
  }],
  ['three-quality-multilingual', {
    qualityLadder: [1080, 720, 480], multiAudio: true, availableAudioLangs: ['en', 'hi'], quality: '1080p',
  }],
  ['other-multi-quality-single-audio', {
    qualityLadder: [1080, 720, 480, 360], audioLang: 'hi', availableAudioLangs: ['hi'], quality: '1080p',
  }],
  ['other-multi-quality-multi-audio', {
    qualityLadder: [1080, 720, 480, 360], multiAudio: true, availableAudioLangs: ['en', 'hi'], quality: '1080p',
  }],
  ['five-quality-multi-audio', {
    qualityLadder: [1080, 960, 720, 480, 360], multiAudio: true, availableAudioLangs: ['en', 'hi'], quality: '360p',
  }],
  ['source-2-three-qualities-no-audio-metadata', {
    sourceId: 'source-2', quality: '1080p', qualityLadder: [1080, 720, 480],
  }],
  ['remaining', { quality: '1080p', audioLang: 'hi', availableAudioLangs: ['hi'] }],
  ['adaptive-4k', {
    qualityLadder: [2160, 1080], multiAudio: true, availableAudioLangs: ['en', 'hi'], runtimeMatch: true,
  }],
].map(([id, option]) => ({ id, ...option }));
assert.deepEqual(hardTierFixtures.map(playbackPriorityTier), [0, 1, 2, 3, 4, 5, 6, 7],
  'all eight explicit capability classes distinguish an unknown-audio measured ladder from fixed-quality fallback and keep 4K last');
assert.deepEqual(
  [...hardTierFixtures].reverse().sort((a, b) => comparePlaybackOptionPriority(a, b, 'hi')).map(option => option.id),
  hardTierFixtures.map(option => option.id),
  'ordinary language and quality preferences cannot reorder capability classes, and 4K stays last',
);
assert(comparePlaybackOptionPriority(
  { qualityLadder: [2160, 1080], multiAudio: true, availableAudioLangs: ['en', 'hi'], runtimeMatch: true },
  { quality: '720p', runtimeMatch: false },
  'hi',
) > 0, 'a runtime match cannot pull a 4K-capable source ahead of any non-4K source');

const screenshotSource2 = {
  sourceId: 'source-2', quality: '1080p', qualityOptions: 3, qualityLadder: [1080, 720, 480],
};
const screenshotSource6 = {
  sourceId: 'source-6', quality: '1080p', reportedAudioLangs: ['en', 'hi', 'te'],
};
assert.equal(playbackPriorityTier(screenshotSource2), 5,
  'Source 2 enters the measured multi-quality class even before its audio layout is known');
assert.equal(playbackPriorityTier(screenshotSource6), 6,
  'Source 6 provider-reported languages do not establish a measured audio or quality tier');
assert.deepEqual(
  [screenshotSource6, screenshotSource2]
    .sort((a, b) => comparePlaybackOptionPriority(a, b, 'hi'))
    .map(option => option.sourceId),
  ['source-2', 'source-6'],
  'the screenshot case keeps Source 2 with three measured qualities above Source 6 based only on reported English/Hindi/Telugu claims',
);

// A measured multi-quality ladder leads regardless of language preference or
// fixed-stream resolution; the remaining language and quality rules apply only
// within the same ladder class.
const hindiAdaptive720 = {
  sourceId: 'adaptive-720', quality: 'auto', qualityLadder: [720, 480],
  audioLang: 'hi', availableAudioLangs: ['hi'],
};
const hindiMultilingualFixed2160 = {
  sourceId: 'multilingual-fixed-2160', quality: '2160p', qualityLadder: [2160],
  multiAudio: true, availableAudioLangs: ['en', 'hi'],
};
const hindiFixed1080 = {
  sourceId: 'fixed-1080', quality: '1080p', qualityLadder: [1080],
  audioLang: 'hi', availableAudioLangs: ['hi'],
};
const hindiProviderCountOnly720 = {
  sourceId: 'provider-count-only-720', quality: '720p', qualityOptions: 8,
  audioLang: 'hi', availableAudioLangs: ['hi'],
};
const hindiUnreliableLadder720 = {
  sourceId: 'unreliable-ladder-720', quality: '720p', qualityLadder: [720, 480],
  qualityLabelsUnreliable: true, audioLang: 'hi', availableAudioLangs: ['hi'],
};
const requestedHindiOrder = [
  hindiAdaptive720,
  hindiMultilingualFixed2160,
  hindiFixed1080,
  hindiProviderCountOnly720,
  hindiUnreliableLadder720,
].sort((a, b) => comparePlaybackOptionPriority(a, b, 'hi')).map(option => option.sourceId);
assert.deepEqual(requestedHindiOrder, [
  'adaptive-720', 'fixed-1080', 'provider-count-only-720', 'unreliable-ladder-720', 'multilingual-fixed-2160',
  ], 'measured capability tiers lead, and the 4K multilingual source remains absolutely last');
const neutralRequestedHindiOrder = [
  hindiAdaptive720,
  hindiMultilingualFixed2160,
  hindiFixed1080,
].sort((a, b) => comparePlaybackOptionPriority(a, b)).map(option => option.sourceId);
assert.deepEqual(neutralRequestedHindiOrder, [
  'adaptive-720', 'fixed-1080', 'multilingual-fixed-2160',
], 'a non-4K multi-quality source leads, while the 4K option stays last');

const selectedCandidates = selectPlaybackCandidates([
  ['source-1', 'slow-source-1', '2160p', ['en'], undefined],
  ['source-2', 'hindi-multilang-ladder', 'auto', ['en', 'hi'], [1080, 720]],
  ['source-3', 'hindi-ladder', 'auto', ['hi'], [1080, 720]],
  ['source-4', 'hindi-multi', 'auto', ['en', 'hi'], undefined],
  ['source-5', 'reported-hindi', '480p', [], undefined],
  ['source-6', 'unrelated-multi', 'auto', ['en', 'ja'], undefined],
  ['source-7', 'single-480', '480p', ['hi'], undefined],
  ['source-8', 'multilang-480', 'auto', ['en', 'hi'], [480]],
  ['source-9', 'multilang-480-ladder', 'auto', ['en', 'hi'], [480, 360]],
].map(([sourceId, key, quality, languages, qualityLadder]) => ({
  adapter: { id: sourceId, label: sourceId },
  candidate: {
    key,
    url: `https://${sourceId}.priority.example/${key}.m3u8`,
    type: 'hls',
    quality,
    ...(languages.length > 1 ? { multiAudio: true } : {}),
    ...(key === 'reported-hindi' ? { reportedAudioLangs: ['hi'] } : {}),
    measuredThisRequest: {
      alive: true,
      confirmedDead: false,
      discoveredAudioLangs: languages,
      ...(qualityLadder ? { qualityLadder, qualityOptions: qualityLadder.length } : {}),
    },
  },
})), 'hi').map(entry => entry.adapter.id);
const selectedCandidateLadders = new Set(['source-2', 'source-3', 'source-9']);
const firstSelectedCandidateSingle = selectedCandidates.findIndex(sourceId => !selectedCandidateLadders.has(sourceId));
assert(firstSelectedCandidateSingle > 0 &&
  selectedCandidates.slice(0, firstSelectedCandidateSingle).every(sourceId => selectedCandidateLadders.has(sourceId)),
  'backend candidate selection puts standalone, multilingual, and 480p ladders before every single-quality candidate');
const tiedSourceCandidates = ['source-1', 'source-2'].map(sourceId => ({
  adapter: { id: sourceId, label: sourceId },
  candidate: {
    key: `tie-${sourceId}`,
    url: `https://${sourceId}.priority.example/tie.m3u8`,
    type: 'hls',
    quality: '1080p',
    measuredThisRequest: { alive: true, confirmedDead: false, discoveredAudioLangs: ['en'] },
  },
}));
assert.deepEqual(
  selectPlaybackCandidates(tiedSourceCandidates).map(entry => entry.adapter.id),
  ['source-2', 'source-1'],
  'backend candidate ordering does not let Source 1 registration order win when media evidence ties',
);
const screenshotCandidateEntries = [
  {
    adapter: { id: 'source-6', label: 'Source 6' },
    candidate: {
      key: 'source-6-reported-languages', url: 'https://source-6.priority.example/reported.m3u8',
      type: 'hls', quality: '1080p', reportedAudioLangs: ['en', 'hi', 'te'],
      measuredThisRequest: { alive: true, confirmedDead: false, discoveredAudioLangs: [], qualityLadder: [1080], qualityOptions: 1 },
    },
  },
  {
    adapter: { id: 'source-2', label: 'Source 2' },
    candidate: {
      key: 'source-2-three-qualities', url: 'https://source-2.priority.example/three-qualities.m3u8',
      type: 'hls', quality: '1080p',
      measuredThisRequest: {
        alive: true, confirmedDead: false, discoveredAudioLangs: [],
        qualityLadder: [1080, 720, 480], qualityOptions: 3,
      },
    },
  },
];
assert.deepEqual(
  selectPlaybackCandidates(screenshotCandidateEntries, 'hi').map(entry => entry.adapter.id),
  ['source-2', 'source-6'],
  'the backend selector ranks Source 2 above Source 6 despite Source 6 reporting the requested Hindi among three languages',
);

async function resolve(preferredLang, tmdbId) {
  const registry = new SourceRegistry(config);
  registry.adapters = [adapter];
  return registry.resolvePlayback({
    type: 'movie',
    tmdbId,
    ...(preferredLang ? { preferredLang } : {}),
  });
}

async function resolveScreenshotCase() {
  const registry = new SourceRegistry(config);
  registry.adapters = screenshotAdapters;
  return registry.resolvePlayback({
    type: 'movie',
    tmdbId: 'source-6-versus-source-2',
    preferredLang: 'hi',
  });
}

try {
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'localhost') {
      return Response.json({
        title: 'Source Priority Fixture',
        original_title: 'Source Priority Fixture',
        original_language: 'en',
        runtime: 5,
        genres: [],
        images: { logos: [] },
        external_ids: {},
      });
    }
    if (url.pathname === '/rank/multilang.m3u8') return new Response(multiLanguageMaster);
    if (url.pathname === '/rank/wrong-runtime-multilang.m3u8') return new Response(wrongRuntimeMultiLanguageMaster);
    if (url.pathname === '/rank/wrong-runtime-video.m3u8') return new Response(wrongRuntimePlaylist);
    if (url.pathname === '/rank/multiquality.m3u8') return new Response(multiQualityMaster);
    if (url.pathname === '/rank/screenshot-source-2.m3u8') return new Response(screenshotSource2Master);
    if (url.pathname === '/rank/screenshot-source-6.m3u8') return new Response(screenshotSource6Master);
    if (url.pathname === '/rank/multi-audio-hindi.m3u8') return new Response(hindiMultiAudioMaster);
    if (url.pathname === '/rank/multilang-quality.m3u8') return new Response(multiLanguageQualityMaster);
    if (url.pathname === '/rank/fixed-hindi.m3u8') return new Response(fixedHindiMaster);
    if (url.pathname === '/rank/measured-hi.m3u8') return new Response(measuredHindiMaster);
    if (url.pathname === '/rank/partial-ladder.m3u8') return new Response(partialQualityMaster);
    if (url.pathname === '/rank/slow-child.m3u8') return new Response('', { status: 503 });
    if (url.pathname === '/rank/unverified-ladder.m3u8') throw new Error('fixture transport outage');
    if (url.pathname.endsWith('.m3u8')) return new Response(mediaPlaylist);
    throw new Error(`Unexpected source-priority fixture request: ${url.pathname}`);
  };

  // Exercise the actual registry, manifest liveness probes, candidate selection,
  // sealing, and final source sort—not just a hand-built comparator fixture.
  const neutral = await resolve(null, 'priority-neutral');
  assert(neutral?.sources?.length);
  const neutralKeys = neutral.sources.map(sourceKey);
  const expectedNeutral = [
    'multi-language-quality', 'multi-quality', 'fixed-1080', 'fixed-720', 'reported-hi', 'reported-ja',
    'multi-language', 'multi-audio-hindi', 'measured-hi', 'unknown', 'wrong-runtime-multilang',
    'fixed-hindi', 'fixed-2160', 'partial-provider-ladder', 'unverified-provider-ladder',
  ];
  for (const key of expectedNeutral) {
    assert(neutralKeys.includes(key), `${key} should be present in the resolved fixture: ${neutralKeys.join(' → ')}`);
  }
  const firstFourK = neutral.sources.findIndex(is4KPlaybackOption);
  assert(firstFourK >= 0 && neutral.sources.slice(firstFourK).every(is4KPlaybackOption),
    `all advertised or measured 4K-capable options must form the final block: ${neutralKeys.join(' → ')}`);
  const before = (first, second, reason) => assert(
    neutralKeys.indexOf(first) < neutralKeys.indexOf(second),
    `${reason}: ${neutralKeys.join(' → ')}`,
  );
  before('multi-language-quality', 'multi-quality', 'audio breadth breaks an equal-height ladder tie');
  before('multi-quality', 'fixed-hindi', 'a standalone 1080p ladder leads a higher fixed Hindi rendition');
  before('multi-quality', 'fixed-2160', 'a measured multi-quality source leads a higher fixed rendition');
  before('multi-quality', 'fixed-1080', 'a measured ladder leads a fixed 1080p label');
  before('fixed-1080', 'fixed-720', 'higher fixed quality leads');
  before('fixed-720', 'reported-ja', 'measured fixed quality outranks lower reported quality');
  before('measured-hi', 'reported-ja', 'a measured 360p source still outranks every source capped at 480p');
  before('unknown', 'wrong-runtime-multilang', 'runtime-mismatched playback remains a fallback');
  before('wrong-runtime-multilang', 'partial-provider-ladder', 'verified runtime-mismatched streams precede unverified lanes');
  before('fixed-1080', 'partial-provider-ladder', 'an unverified adaptive fallback does not outrank a verified source');
  before('partial-provider-ladder', 'unverified-provider-ladder', 'among unverified options, a measured ladder outranks a provider-only claim');
  const measuredMulti = neutral.sources.find(option => sourceKey(option) === 'multi-language');
  assert.equal(measuredMulti?.runtimeMatch, true, 'measured title-matching duration stays primary');
  const wrongRuntimeMulti = neutral.sources.find(option => sourceKey(option) === 'wrong-runtime-multilang');
  assert.equal(wrongRuntimeMulti?.runtimeMatch, false, 'known runtime mismatch is marked as a fallback');
  assert.equal(measuredMulti?.multiAudio, true);
  assert.deepEqual(measuredMulti?.availableAudioLangs, ['en', 'ja']);
  const measuredHindiMulti = neutral.sources.find(option => sourceKey(option) === 'multi-audio-hindi');
  assert.equal(measuredHindiMulti?.multiAudio, true);
  assert.deepEqual(measuredHindiMulti?.availableAudioLangs, ['en', 'hi'],
    'Hindi multi-audio eligibility comes from the measured manifest, not provider hints');
  const measuredMultiLanguageQuality = neutral.sources.find(option => sourceKey(option) === 'multi-language-quality');
  assert.equal(measuredMultiLanguageQuality?.multiAudio, true);
  assert.deepEqual(measuredMultiLanguageQuality?.availableAudioLangs, ['en', 'hi']);
  assert.deepEqual(measuredMultiLanguageQuality?.qualityLadder, [1080, 720],
    'multi-quality evidence comes from distinct manifest heights');
  const multiQuality = neutral.sources.find(option => sourceKey(option) === 'multi-quality');
  assert.deepEqual(multiQuality?.qualityLadder, [1080, 720], 'the multi-quality tier needs a measured rendition ladder');
  const fixed = neutral.sources.find(option => sourceKey(option) === 'fixed-2160');
  assert.equal(fixed?.quality, '2160p');
  assert.equal(fixed?.qualityOptions, 1, 'a fixed-quality label remains single-quality after manifest measurement');
  assert.equal(fixed?.qualityLadder, undefined);
  const fixedHindi = neutral.sources.find(option => sourceKey(option) === 'fixed-hindi');
  assert.equal(fixedHindi?.audioLang, 'hi');
  assert.equal(fixedHindi?.quality, '2160p');
  assert.equal(fixedHindi?.qualityOptions, 1, 'a high fixed-quality claim does not create multiple selectable qualities');
  assert.deepEqual(fixedHindi?.qualityLadder, [2160], 'a single measured rendition is not a real quality ladder');
  assert.equal(neutralKeys[0], 'multi-language-quality',
    'a multilingual multi-quality source leads neutral automatic selection');
  assert.equal(neutralKeys[1], 'multi-quality',
    'a standalone single-audio multi-quality source also leads every fixed-quality source');
  assert(neutralKeys.indexOf('multi-quality') < neutralKeys.indexOf('fixed-hindi') &&
    neutralKeys.indexOf('multi-quality') < neutralKeys.indexOf('fixed-2160'),
    'multi-quality priority beats higher fixed resolution and language matches');
  assert(neutralKeys.indexOf('multi-language-quality') < neutralKeys.indexOf('multi-quality'),
    'measured language breadth breaks ties between equal-height adaptive ladders');
  assert(neutralKeys.indexOf('multi-quality') < neutralKeys.indexOf('multi-audio-hindi') &&
    neutralKeys.indexOf('multi-quality') < neutralKeys.indexOf('multi-language'),
    'a multi-quality ladder beats multi-audio and other single-quality choices');
  const partialProviderLadder = neutral.sources.find(option => sourceKey(option) === 'partial-provider-ladder');
  assert(partialProviderLadder?.livenessUnverified, 'a slow child stays an unverified fallback');
  assert.deepEqual(partialProviderLadder.qualityLadder, [1080, 720],
    'the readable HLS master preserves its measured ladder when a child is slow');
  assert.equal(partialProviderLadder.qualityOptions, 2,
    'quality evidence from the parent master is independent of child-playlist liveness');
  const providerLadder = neutral.sources.find(option => sourceKey(option) === 'unverified-provider-ladder');
  assert(providerLadder?.livenessUnverified);
  assert.equal(providerLadder.qualityLadder, undefined, 'unverified provider quality claims are not promoted to a real ladder');
  assert.equal(providerLadder.fourKCapable, true,
    'a provider-advertised 2160p ladder remains flagged for absolute 4K-last sorting');
  assert.equal(providerLadder.qualityOptions, undefined);
  const reported = neutral.sources.find(option => sourceKey(option) === 'reported-hi');
  assert.equal(reported?.multiAudio, undefined, 'a provider-reported language version is not a measured multi-audio stream');
  assert.equal(reported?.audioLang, 'und');
  assert.deepEqual(reported?.reportedAudioLangs, ['hi']);

  // The selected-language registry order applies the hard capability classes
  // first, then the language/quality tie-breaks; every 4K source remains last.
  const hindi = await resolve('hi', 'priority-hindi');
  const hindiKeys = hindi.sources.map(sourceKey);
  assert.equal(hindiKeys[0], 'multi-language-quality',
    `the measured Hindi adaptive ladder with the broadest audio choice should lead: ${hindiKeys.join(' → ')}`);
  assert.equal(hindiKeys[1], 'multi-quality',
    `the equal-height Hindi ladder with fewer audio options follows: ${hindiKeys.join(' → ')}`);
  assert.equal(hindiKeys[2], 'multi-audio-hindi',
    `the requested Hindi multi-audio source leads non-4K single-quality fallbacks: ${hindiKeys.join(' → ')}`);
  const firstHindi4K = hindi.sources.findIndex(is4KPlaybackOption);
  assert(firstHindi4K >= 0 && hindi.sources.slice(firstHindi4K).every(is4KPlaybackOption),
    'all advertised/measured 4K options remain the final block with a language preference');
  assert(hindiKeys.indexOf('fixed-1080') < firstHindi4K,
    'non-4K fixed fallbacks stay ahead of every 4K source');
  assert(hindiKeys.indexOf('multi-quality') < hindiKeys.indexOf('fixed-hindi'),
    'a measured Hindi ladder outranks the fixed 4K Hindi rendition');
  assert(hindiKeys.indexOf('multi-quality') < hindiKeys.indexOf('multi-language'),
    'an unrelated multi-audio source must not outrank the requested-language quality ladder');
  assert(hindiKeys.indexOf('fixed-1080') < hindiKeys.indexOf('fixed-hindi') &&
    hindiKeys.indexOf('fixed-1080') < hindiKeys.indexOf('fixed-2160'),
    'every non-4K fallback stays before both fixed 4K sources');
  assert(hindiKeys.indexOf('measured-hi') < hindiKeys.indexOf('reported-hi'),
    'a measured Hindi source outranks a provider-reported Hindi claim');
  assert(hindiKeys.indexOf('unknown') < hindiKeys.indexOf('wrong-runtime-multilang'),
    'runtime-mismatched multi-language content remains behind title-matched sources');

  const japanese = await resolve('ja', 'priority-japanese');
  const japaneseKeys = japanese.sources.map(sourceKey);
  assert.equal(japaneseKeys[0], 'multi-language-quality',
    `the multilingual measured ladder leads even though it lacks the requested language: ${japaneseKeys.join(' → ')}`);
  assert(japaneseKeys.indexOf('multi-quality') < japaneseKeys.indexOf('multi-language'),
    'a standalone ladder in another language still leads a matching single-quality source');
  assert(japaneseKeys.indexOf('multi-quality') < japaneseKeys.indexOf('fixed-2160'),
    'the requested Japanese language and a higher fixed resolution cannot demote a measured ladder');
  assert(japaneseKeys.indexOf('reported-hi') < japaneseKeys.indexOf('reported-ja'),
    'report-only language claims remain separate and cannot break equal-quality automatic ties');
  assert(japaneseKeys.indexOf('reported-ja') < japaneseKeys.indexOf('wrong-runtime-multilang'),
    'runtime-mismatched multilingual content remains behind title-matched sources');

  // Reproduce the screenshot through the real registry, HLS manifest probe,
  // source selection, and final response sort using the actual Source 2/Source 6 IDs.
  const screenshotResolved = await resolveScreenshotCase();
  assert.deepEqual(screenshotResolved.sources.map(source => source.sourceId), ['source-2', 'source-6'],
    'the resolved Quality & Server order puts Source 2 ahead of Source 6 with Hindi preferred');
  assert.equal(screenshotResolved.primary?.sourceId, 'source-2',
    'initial backend playback selects Source 2 rather than the report-only Hindi candidate');
  const resolvedScreenshotSource2 = screenshotResolved.sources.find(source => source.sourceId === 'source-2');
  const resolvedScreenshotSource6 = screenshotResolved.sources.find(source => source.sourceId === 'source-6');
  assert.deepEqual(resolvedScreenshotSource2?.qualityLadder, [1080, 720, 480],
    'the regression Source 2 has three manifest-measured quality choices');
  assert.equal(resolvedScreenshotSource2?.availableAudioLangs, undefined,
    'Source 2 needs no measured audio-language metadata to outrank report-only claims');
  assert.deepEqual(resolvedScreenshotSource6?.reportedAudioLangs, ['en', 'hi', 'te'],
    'Source 6 keeps its provider language list distinct from measured tracks');
  assert.equal(resolvedScreenshotSource6?.availableAudioLangs, undefined,
    'Source 6 reported English/Hindi/Telugu are not treated as verified audio tracks');

  // Exercise the live player comparator used by initial ordering, display
  // refreshes, audio-search candidates, and failover.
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
  const option = (id, extra = {}) => ({
    id,
    sourceId: `fixture-${id}`,
    label: id,
    type: 'hls',
    url: `https://player-priority.example/${id}.m3u8`,
    quality: 'auto',
    audioTracks: [],
    subtitles: [],
    ...extra,
  });
  const playerOptions = [
    option('unknown'),
    option('fixed-720', { quality: '720p', qualityOptions: 4, animePriority: true }),
    option('fixed-2160', {
      quality: '2160p', qualityOptions: 8, audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('multi-quality', {
      qualityLadder: [1080, 720], qualityOptions: 2, audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('multi-language-quality', {
      multiAudio: true, availableAudioLangs: ['en', 'hi'], qualityLadder: [1080, 720], qualityOptions: 2,
    }),
    option('multi-audio-hindi', {
      multiAudio: true, availableAudioLangs: ['en', 'hi'],
    }),
    option('multi-language', { quality: '360p', multiAudio: true, availableAudioLangs: ['en', 'ja'] }),
    option('wrong-runtime-multilang', { multiAudio: true, availableAudioLangs: ['en', 'ja'], runtimeMatch: false }),
    option('reported-hi', { quality: '480p', reportedAudioLangs: ['hi'] }),
    option('measured-hi', { quality: '360p', audioLang: 'hi', availableAudioLangs: ['hi'] }),
    option('count-only', { qualityOptions: 8 }),
    option('unverified-multi', {
      multiAudio: true,
      availableAudioLangs: ['en', 'hi'],
      livenessUnverified: true,
      animeUnverified: true,
    }),
  ];
  Object.assign(player, {
    sources: playerOptions,
    failedSourceIds: new Set(),
    failedFingerprints: new Set(),
    measuredRttByFp: new Map(),
    currentSource: null,
    currentAudio: null,
    desiredAudioLang: null,
    emit: () => {},
    input: { config: {} },
  });

  const playerSource2ThreeQuality = option('source-2-three-qualities', {
    sourceId: 'source-2', quality: '1080p', qualityOptions: 3, qualityLadder: [1080, 720, 480],
  });
  const playerSource6Reported = option('source-6-reported-languages', {
    sourceId: 'source-6', quality: '1080p', reportedAudioLangs: ['en', 'hi', 'te'],
  });
  player.sources = [playerSource6Reported, playerSource2ThreeQuality];
  player.reorderSourcesHierarchy('hi');
  assert.deepEqual(player.getSources().map(source => source.sourceId), ['source-2', 'source-6'],
    'the Quality & Server list applies the Source 2 versus Source 6 reliability rule');
  assert.equal(player.chooseBestStartupSource(playerSource6Reported, 'hi')?.id, playerSource2ThreeQuality.id,
    'initial playback chooses Source 2 despite Source 6’s report-only Hindi match');

  // Screenshot-shaped automatic startup: Source 1 is only a report-only 480p
  // claim; Sources 2/6 advertise better quality but their Hindi lists are also
  // unverified. With repeated local stalls on Source 6, the healthy Source 2
  // lane starts instead of Source 1 or the apparently stronger buffer-prone lane.
  const startupSource1 = option('startup-source-1-report-480', {
    sourceId: 'source-1', quality: '480p', reportedAudioLangs: ['hi'],
  });
  const startupSource2 = option('startup-source-2-reported-two', {
    sourceId: 'source-2', quality: '1080p', qualityLadder: [1080, 720],
    reportedAudioLangs: ['en', 'hi'],
  });
  const startupSource6 = option('startup-source-6-reported-three', {
    sourceId: 'source-6', quality: '1080p', qualityLadder: [1080, 720, 480],
    reportedAudioLangs: ['en', 'hi', 'te'],
  });
  player.sources = [startupSource6, startupSource1, startupSource2];
  player.currentSource = null;
  player.desiredAudioLang = 'hi';
  player.sourceBufferingHistory = new Map();
  assert.equal(player.chooseBestStartupSource(startupSource1, 'hi')?.id, startupSource6.id,
    'without learned stalls, the measured three-quality ladder is the best ready startup source');
  player.sourceBufferingHistory.set('source-6', {
    stallCount: 2, totalStallMs: 8_000, updatedAt: Date.now(),
  });
  assert.equal(player.isSourceBufferingProne('source-6'), true);
  const screenshotStartup = player.chooseBestStartupSource(startupSource1, 'hi');
  assert.equal(screenshotStartup?.id, startupSource2.id,
    'learned buffering demotes Source 6 within the unknown-audio ladder tier, while Source 1 remains below both');
  assert.equal(player.chooseInitialSource(screenshotStartup, 'hi')?.id, startupSource2.id,
    'the startup health check preserves the combined ranking instead of re-selecting the report-only 480p primary');
  const sameQualityReport = option('same-quality-report-hi', {
    sourceId: 'source-3', quality: '1080p', reportedAudioLangs: ['hi'],
  });
  const sameQualityUnknown = option('same-quality-unknown', {
    sourceId: 'source-4', quality: '1080p',
  });
  assert.equal(player.compareSourcePriority(sameQualityReport, sameQualityUnknown, 'hi'), 0,
    'a provider-reported language does not gain an automatic ranking advantage over an equal unknown source');
  player.desiredAudioLang = null;
  player.currentSource = null;
  player.sourceBufferingHistory = new Map();

  const startupBestUnverified = option('startup-best-unverified', {
    qualityLadder: [1080, 720], multiAudio: true, availableAudioLangs: ['en', 'hi'],
    livenessUnverified: true,
  });
  const startupReadyLower = option('startup-ready-lower', {
    quality: '1080p', audioLang: 'hi', availableAudioLangs: ['hi'],
  });
  const startupReady4K = option('startup-ready-4k', { quality: '2160p', runtimeMatch: true });
  player.sources = [startupReady4K, startupBestUnverified, startupReadyLower];
  assert.equal(player.chooseBestStartupSource(startupReady4K, 'hi')?.id, startupReadyLower.id,
    'startup chooses the best ready non-4K option rather than a 4K primary or an unverified higher tier');
  player.sources = [startupReady4K, startupBestUnverified];
  assert.equal(player.chooseBestStartupSource(startupReady4K, 'hi')?.id, startupReady4K.id,
    'when no non-4K row is ready, startup can use the verified 4K fallback while leaving higher tiers available for preflight');

  const playerHardTierOptions = [
    option('two-quality-multilingual', {
      quality: '360p', qualityLadder: [1080, 720], multiAudio: true,
      availableAudioLangs: ['en', 'hi'], runtimeMatch: false,
    }),
    option('three-quality-multilingual', {
      quality: '480p', qualityLadder: [1080, 720, 480], multiAudio: true,
      availableAudioLangs: ['en', 'hi'],
    }),
    option('other-multi-quality-single-audio', {
      quality: '360p', qualityLadder: [1080, 720, 480, 360], audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('other-multi-quality-multi-audio', {
      quality: '1080p', qualityLadder: [1080, 720, 480, 360], multiAudio: true,
      availableAudioLangs: ['en', 'hi'],
    }),
    option('five-quality-multi-audio', {
      quality: '360p', qualityLadder: [1080, 960, 720, 480, 360], multiAudio: true,
      availableAudioLangs: ['en', 'hi'],
    }),
    option('remaining-high-resolution', { quality: '1440p', audioLang: 'hi', availableAudioLangs: ['hi'] }),
    option('advertised-adaptive-4k', {
      quality: 'auto', qualityLadder: [2160, 1080], fourKCapable: true,
      multiAudio: true, availableAudioLangs: ['en', 'hi'], runtimeMatch: true,
    }),
  ];
  player.sources = [...playerHardTierOptions];
  player.sortSourcesForDisplay('hi');
  assert.deepEqual(player.sources.map(source => source.id), [
    'two-quality-multilingual', 'three-quality-multilingual',
    'other-multi-quality-single-audio', 'other-multi-quality-multi-audio',
    'five-quality-multi-audio', 'remaining-high-resolution', 'advertised-adaptive-4k',
  ], 'player source ordering applies each hard capability class and keeps 4K last despite runtime/quality preferences');

  const tiedSourceOne = option('source-one-equal', {
    sourceId: 'source-1', quality: '1080p', audioLang: 'en', availableAudioLangs: ['en'],
  });
  const tiedSourceTwo = option('source-two-equal', {
    sourceId: 'source-2', quality: '1080p', audioLang: 'en', availableAudioLangs: ['en'],
  });
  player.sources = [tiedSourceOne, tiedSourceTwo];
  player.reorderSourcesHierarchy();
  assert.deepEqual(player.sources.map(source => source.sourceId), ['source-2', 'source-1'],
    'player hierarchy places Source 1 behind an equal source without a language preference');
  player.sources = [tiedSourceOne, tiedSourceTwo];
  player.reorderSourcesHierarchy('hi');
  assert.deepEqual(player.sources.map(source => source.sourceId), ['source-2', 'source-1'],
    'the same source fallback order holds when neither source matches the preferred language');
  player.sources = [
    option('source-one-better', { sourceId: 'source-1', quality: '2160p' }),
    option('source-two-lower', { sourceId: 'source-2', quality: '1080p' }),
  ];
  player.reorderSourcesHierarchy();
  assert.deepEqual(player.sources.map(source => source.sourceId), ['source-2', 'source-1'],
    'the unconditional 4K-last rule beats the Source 1 fallback and higher-resolution quality label');

  const playerHindiPriorityOptions = [
    option('adaptive-720', {
      qualityLadder: [720, 480], audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('multilingual-fixed-2160', {
      quality: '2160p', qualityLadder: [2160], multiAudio: true, availableAudioLangs: ['en', 'hi'],
    }),
    option('fixed-1080', {
      quality: '1080p', qualityLadder: [1080], audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('provider-count-only-720', {
      quality: '720p', qualityOptions: 8, audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('unreliable-ladder-720', {
      quality: '720p', qualityLadder: [720, 480], qualityLabelsUnreliable: true,
      audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
  ];
  player.sources = [...playerHindiPriorityOptions];
  player.sortSourcesForDisplay('hi');
  assert.deepEqual(player.sources.map(source => source.id), [
    'adaptive-720', 'fixed-1080', 'provider-count-only-720',
    'unreliable-ladder-720', 'multilingual-fixed-2160',
  ], 'the player applies measured tiers first and keeps 4K last regardless of language match');
  player.sources = [...playerHindiPriorityOptions];
  player.sortSourcesForDisplay();
  assert.deepEqual(player.sources.map(source => source.id), [
    'adaptive-720', 'fixed-1080', 'provider-count-only-720',
    'unreliable-ladder-720', 'multilingual-fixed-2160',
  ], 'a non-4K ladder leads without a language preference, while the 4K row stays last');

  player.sources = [...playerOptions];
  player.reorderSourcesHierarchy();
  const playerNeutral = player.sources.map(source => source.id);
  const playerBefore = (first, second, reason) => assert(
    playerNeutral.indexOf(first) < playerNeutral.indexOf(second),
    `${reason}: ${playerNeutral.join(' → ')}`,
  );
  playerBefore('multi-language-quality', 'multi-quality', 'audio breadth breaks an equal-height ladder tie');
  playerBefore('multi-quality', 'fixed-2160', 'a standalone ladder leads a higher fixed rendition');
  playerBefore('multi-quality', 'fixed-720', 'a measured ladder leads lower fixed quality');
  playerBefore('fixed-720', 'multi-language', '720p leads a measured 360p source');
  playerBefore('multi-language', 'measured-hi', 'measured audio breadth breaks an equal-height tie');
  playerBefore('multi-language', 'reported-hi', 'a measured 360p source outranks a source capped at 480p');
  assert.equal(playerNeutral.at(-1), 'fixed-2160', 'every 4K-capable source is absolutely last');
  assert.equal(playerNeutral.at(-2), 'wrong-runtime-multilang', 'runtime-mismatched sources remain fallbacks within their capability class');
  assert.equal(playerNeutral.at(-3), 'unverified-multi', 'unverified audio claims remain behind confirmed same-class sources');
  assert(playerNeutral.indexOf('fixed-720') < playerNeutral.indexOf('count-only'),
    'a quality-option count without measured heights does not create an ABR ladder');
  assert(playerNeutral.indexOf('unknown') < playerNeutral.indexOf('count-only'));

  player.sources = [...playerOptions];
  player.reorderSourcesHierarchy('hi');
  const playerHindi = player.sources.map(source => source.id);
  assert.equal(playerHindi[0], 'multi-language-quality',
    'the measured Hindi adaptive ladder with more audio options leads');
  assert.equal(playerHindi[1], 'multi-quality',
    'the equal-height Hindi ladder with fewer languages follows');
  assert.equal(playerHindi.at(-1), 'fixed-2160',
    'a multilingual 4K fixed rendition remains last even when it matches Hindi');
  assert(playerHindi.indexOf('measured-hi') < playerHindi.indexOf('multi-audio-hindi'),
    'a measured 360p Hindi stream beats an unknown-quality Hindi multi-audio option');
  assert(playerHindi.indexOf('measured-hi') < playerHindi.indexOf('reported-hi'),
    'a measured Hindi source outranks a provider-reported Hindi claim');
  assert(playerHindi.indexOf('multi-language') < playerHindi.indexOf('reported-hi'),
    'a source capped at 480p remains last even when it reports the requested language');
  assert(playerHindi.indexOf('fixed-2160') > playerHindi.indexOf('fixed-720'),
    'the 4K fixed-quality fallback stays behind every non-4K source');
  assert.equal(playerHindi.at(-1), 'fixed-2160');
  assert.equal(playerHindi.at(-2), 'wrong-runtime-multilang', 'runtime mismatch remains a fallback within the non-4K class');
  assert.equal(playerHindi.at(-3), 'unverified-multi');

  const selectedLanguageFallbacks = [
    option('missing-hindi-multi', {
      quality: '1080p', multiAudio: true, availableAudioLangs: ['en', 'te'],
    }),
    option('hindi-abr-480', {
      quality: '480p', qualityLadder: [360, 480], audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('hindi-fixed-1080', {
      quality: '1080p', audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('english-fixed-2160', {
      quality: '2160p', audioLang: 'en', availableAudioLangs: ['en'],
    }),
  ];
  player.sources = selectedLanguageFallbacks;
  player.sortSourcesForDisplay('hi');
  assert.deepEqual(player.sources.map(source => source.id), [
    'hindi-abr-480', 'hindi-fixed-1080', 'missing-hindi-multi', 'english-fixed-2160',
  ], 'the real 480p ladder leads, then every non-4K source stays ahead of the fixed 4K fallback');

  player.sources = [...playerOptions];
  player.sortSourcesForDisplay('ja');
  const playerJapanese = player.sources.map(source => source.id);
  assert.equal(playerJapanese[0], 'multi-language-quality',
    'a multilingual measured ladder leads despite lacking the requested Japanese language');
  assert(playerJapanese.indexOf('multi-quality') < playerJapanese.indexOf('multi-language'),
    'a standalone ladder leads a Japanese-matching single-quality source');
  assert(playerJapanese.indexOf('multi-quality') < playerJapanese.indexOf('fixed-2160'),
    'a Japanese language preference and higher fixed resolution cannot demote a ladder');
  assert(playerJapanese.indexOf('multi-language') < playerJapanese.indexOf('wrong-runtime-multilang'),
    'runtime-mismatched multilingual content remains a fallback behind the verified source');

  const audioEvidenceOptions = [
    option('measured-multilingual-unflagged', {
      qualityLadder: [1080, 720], availableAudioLangs: ['en', 'hi'], multiAudio: false,
    }),
    option('measured-single-language', {
      qualityLadder: [1080, 720], availableAudioLangs: ['hi'],
    }),
    option('provider-multilingual-claim', {
      qualityLadder: [1080, 720], multiAudio: true, reportedAudioLangs: ['en', 'hi'],
    }),
  ];
  player.sources = audioEvidenceOptions;
  player.sortSourcesForDisplay();
  assert.deepEqual(player.sources.map(source => source.id), [
    'measured-multilingual-unflagged', 'measured-single-language', 'provider-multilingual-claim',
  ], 'the client counts measured language codes, not the multiAudio flag or provider reports');
  player.sources = [...audioEvidenceOptions];
  player.sortSourcesForDisplay('hi');
  assert.deepEqual(player.sources.map(source => source.id), [
    'measured-multilingual-unflagged', 'measured-single-language', 'provider-multilingual-claim',
  ], 'measured language matches stay ahead of provider-only claims');

  const lateOption = option('late-upgrade', { qualityOptions: 1, runtimeMatch: false });
  const lateEvidence = option('late-upgrade', {
    qualityOptions: 2,
    qualityLadder: [720, 1080],
    runtimeMatch: true,
  });
  assert.equal(player.mergeSourceEvidence(lateOption, lateEvidence), true);
  assert.equal(lateOption.runtimeMatch, true, 'late runtime evidence promotes the verified source');
  assert.deepEqual(lateOption.qualityLadder, [1080, 720], 'late measured quality evidence reaches ranking');
  assert.equal(lateOption.qualityOptions, 2);
  const lateSingleQuality = option('late-upgrade', { qualityOptions: 1 });
  assert.equal(player.mergeSourceEvidence(lateOption, lateSingleQuality), true);
  assert.equal(lateOption.qualityLadder, undefined, 'a later single-quality measurement clears a stale ladder');
  assert.equal(lateOption.qualityOptions, 1);
  assert.equal(lateOption.runtimeMatch, true, 'a weaker late response never removes positive runtime evidence');

  const selectedLanguagePlayerOptions = [
    option('source-1-slow', {
      sourceId: 'source-1', quality: '2160p', audioLang: 'en', availableAudioLangs: ['en'],
    }),
    option('selected-language-multilang-quality', {
      sourceId: 'source-2', multiAudio: true, availableAudioLangs: ['en', 'hi'],
      qualityLadder: [1080, 720], qualityOptions: 2,
    }),
    option('selected-language-multi-quality', {
      sourceId: 'source-3', qualityLadder: [1080, 720], audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('selected-language-multi-audio', {
      sourceId: 'source-4', multiAudio: true, availableAudioLangs: ['en', 'hi'],
    }),
    option('reported-language-match', {
      sourceId: 'source-5', quality: '480p', reportedAudioLangs: ['hi'],
    }),
    option('unrelated-multi-audio', {
      sourceId: 'source-6', multiAudio: true, availableAudioLangs: ['en', 'ja'],
    }),
    option('single-language-480', {
      sourceId: 'source-7', quality: '480p', audioLang: 'hi', availableAudioLangs: ['hi'],
    }),
    option('multilingual-480', {
      sourceId: 'source-8', qualityLadder: [480], multiAudio: true, availableAudioLangs: ['en', 'hi'],
    }),
    option('multilingual-480-ladder', {
      sourceId: 'source-9', qualityLadder: [480, 360], multiAudio: true, availableAudioLangs: ['en', 'hi'],
    }),
  ];
  player.sources = selectedLanguagePlayerOptions;
  player.reorderSourcesHierarchy('hi');
  const playerLanguagePriority = player.sources.map(source => source.id);
  const playerLadderIds = new Set([
    'selected-language-multilang-quality', 'selected-language-multi-quality', 'multilingual-480-ladder',
  ]);
  const firstPlayerSingleQuality = playerLanguagePriority.findIndex(id => !playerLadderIds.has(id));
  assert(firstPlayerSingleQuality > 0 &&
    playerLanguagePriority.slice(0, firstPlayerSingleQuality).every(id => playerLadderIds.has(id)),
    'standalone, multilingual, and 480p multi-quality sources all precede single-quality sources');
  assert.equal(playerLanguagePriority[0], 'selected-language-multilang-quality',
    'language breadth still breaks ties between equal measured ladders');
  player.sources = [...selectedLanguagePlayerOptions];
  player.reorderSourcesHierarchy();
  const playerNeutral480 = player.sources.map(source => source.id);
  assert.equal(playerNeutral480[0], 'selected-language-multilang-quality',
    'a multilingual adaptive source leads a higher fixed 2160p source in neutral ranking');
  assert(playerNeutral480.indexOf('multilingual-480-ladder') < playerNeutral480.indexOf('source-1-slow'),
    'even a 480p-capped real ladder leads a single-quality 2160p source');
  assert(playerNeutral480.indexOf('multilingual-480-ladder') < playerNeutral480.indexOf('single-language-480'),
    'a measured 480p ladder remains distinct from a fixed 480p source');

  console.log('✓ source priority: hard capability tiers, advertised/measured 4K-last ordering, and ready startup selection pass in backend and player ranking');
} finally {
  globalThis.fetch = originalFetch;
  clearInterval(keepAlive);
}
