// Regression coverage for audio-aware source ordering across registry and player.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';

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
  '#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=1280x720',
  'video-720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1920x1080',
  'video-1080.m3u8',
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
].join('\n');
const mediaPlaylist = '#EXTM3U\n#EXTINF:300,\nsegment.ts\n#EXT-X-ENDLIST\n';
const wrongRuntimePlaylist = '#EXTM3U\n#EXTINF:120,\nsegment.ts\n#EXT-X-ENDLIST\n';

const fixtureCandidates = [
  { key: 'multilang', path: '/rank/multilang.m3u8', quality: '360p' },
  { key: 'wrong-runtime-multilang', path: '/rank/wrong-runtime-multilang.m3u8', quality: 'auto' },
  { key: 'multiquality', path: '/rank/multiquality.m3u8', quality: 'auto' },
  { key: 'fixed-2160', path: '/rank/fixed-2160.m3u8', quality: '2160p', qualityOptions: 4 },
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

function sourceKey(option) {
  if (option.livenessUnverified) return option.quality === '2160p'
    ? 'partial-provider-ladder'
    : 'unverified-provider-ladder';
  if (option.multiAudio) return option.quality === 'auto' ? 'wrong-runtime-multilang' : 'multi-language';
  if ((option.qualityLadder?.length ?? 0) > 1) return 'multi-quality';
  if (option.audioLang === 'hi') return 'measured-hi';
  if (option.reportedAudioLangs?.includes('hi')) return 'reported-hi';
  if (option.reportedAudioLangs?.includes('ja')) return 'reported-ja';
  if (option.quality === '2160p') return 'fixed-2160';
  if (option.quality === '1080p') return 'fixed-1080';
  if (option.quality === '720p') return 'fixed-720';
  return 'unknown';
}

async function resolve(preferredLang, tmdbId) {
  const registry = new SourceRegistry(config);
  registry.adapters = [adapter];
  return registry.resolvePlayback({
    type: 'movie',
    tmdbId,
    ...(preferredLang ? { preferredLang } : {}),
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
  const orderedNeutral = [
    'multi-language',
    'multi-quality',
    'fixed-2160',
    'fixed-1080',
    'fixed-720',
    'reported-hi',
    'measured-hi',
    'unknown',
    'wrong-runtime-multilang',
    'partial-provider-ladder',
    'unverified-provider-ladder',
  ];
  for (const key of orderedNeutral) {
    assert(neutralKeys.includes(key), `${key} should be present in the resolved fixture`);
  }
  for (let index = 1; index < orderedNeutral.length; index++) {
    assert(
      neutralKeys.indexOf(orderedNeutral[index - 1]) < neutralKeys.indexOf(orderedNeutral[index]),
      `expected ${orderedNeutral[index - 1]} before ${orderedNeutral[index]}, got ${neutralKeys.join(' → ')}`,
    );
  }
  assert(
    neutralKeys.indexOf('fixed-720') < neutralKeys.indexOf('reported-ja') &&
    neutralKeys.indexOf('reported-ja') < neutralKeys.indexOf('measured-hi'),
    `reported Japanese stays in the fixed-quality tier: ${neutralKeys.join(' → ')}`,
  );
  const measuredMulti = neutral.sources.find(option => sourceKey(option) === 'multi-language');
  assert.equal(measuredMulti?.runtimeMatch, true, 'measured title-matching duration stays primary');
  const wrongRuntimeMulti = neutral.sources.find(option => sourceKey(option) === 'wrong-runtime-multilang');
  assert.equal(wrongRuntimeMulti?.runtimeMatch, false, 'known runtime mismatch is marked as a fallback');
  assert.equal(measuredMulti?.multiAudio, true);
  assert.deepEqual(measuredMulti?.availableAudioLangs, ['en', 'ja']);
  const multiQuality = neutral.sources.find(option => sourceKey(option) === 'multi-quality');
  assert.deepEqual(multiQuality?.qualityLadder, [1080, 720], 'the multi-quality tier needs a measured rendition ladder');
  const fixed = neutral.sources.find(option => sourceKey(option) === 'fixed-2160');
  assert.equal(fixed?.quality, '2160p');
  assert.equal(fixed?.qualityOptions, 1, 'a fixed-quality label remains single-quality after manifest measurement');
  assert.equal(fixed?.qualityLadder, undefined);
  const partialProviderLadder = neutral.sources.find(option => sourceKey(option) === 'partial-provider-ladder');
  assert(partialProviderLadder?.livenessUnverified, 'a slow child stays an unverified fallback');
  assert.equal(partialProviderLadder.qualityLadder, undefined, 'a provider ladder claim is not a measured ladder');
  assert.equal(partialProviderLadder.qualityOptions, undefined, 'a provider option count is not measured quality evidence');
  const providerLadder = neutral.sources.find(option => sourceKey(option) === 'unverified-provider-ladder');
  assert(providerLadder?.livenessUnverified);
  assert.equal(providerLadder.qualityLadder, undefined, 'unverified provider quality claims are not promoted to a real ladder');
  assert.equal(providerLadder.qualityOptions, undefined);
  const reported = neutral.sources.find(option => sourceKey(option) === 'reported-hi');
  assert.equal(reported?.multiAudio, undefined, 'a provider-reported language version is not a measured multi-audio stream');
  assert.equal(reported?.audioLang, 'und');
  assert.deepEqual(reported?.reportedAudioLangs, ['hi']);

  // A selected audio choice is considered before the structural quality tiers.
  // Measured single-language evidence outranks a provider report; a reported
  // version still outranks unrelated languages, while a measured Multi-Audio
  // stream leads when it actually contains the requested language.
  const hindi = await resolve('hi', 'priority-hindi');
  const hindiKeys = hindi.sources.map(sourceKey);
  assert.equal(hindiKeys[0], 'measured-hi', `measured Hindi should lead: ${hindiKeys.join(' → ')}`);
  assert.equal(hindiKeys[1], 'reported-hi', `reported Hindi should follow measured Hindi: ${hindiKeys.join(' → ')}`);
  assert(hindiKeys.indexOf('reported-hi') < hindiKeys.indexOf('multi-language'),
    'the selected language choice must outrank a measured Multi-Audio source that does not contain Hindi');
  assert(hindiKeys.indexOf('unknown') < hindiKeys.indexOf('wrong-runtime-multilang'),
    'runtime-mismatched multi-language content remains behind title-matched sources');

  const japanese = await resolve('ja', 'priority-japanese');
  const japaneseKeys = japanese.sources.map(sourceKey);
  assert.equal(japaneseKeys[0], 'multi-language', `measured Multi-Audio Japanese should lead: ${japaneseKeys.join(' → ')}`);
  assert.equal(japaneseKeys[1], 'reported-ja', `provider-reported Japanese stays a separate source choice: ${japaneseKeys.join(' → ')}`);
  assert(japaneseKeys.indexOf('reported-ja') < japaneseKeys.indexOf('wrong-runtime-multilang'),
    'title-matched provider language choices still precede runtime-mismatched Japanese');

  // Exercise the live player comparator used by initial ordering, display
  // refreshes, audio-search candidates, and failover.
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
    option('fixed-2160', { quality: '2160p', qualityOptions: 8 }),
    option('multi-quality', { qualityLadder: [1080, 720], qualityOptions: 2 }),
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
  });

  player.reorderSourcesHierarchy();
  const playerNeutral = player.sources.map(source => source.id);
  assert.deepEqual(playerNeutral.slice(0, 7), [
    'multi-language',
    'multi-quality',
    'fixed-2160',
    'fixed-720',
    'reported-hi',
    'measured-hi',
    'unknown',
  ]);
  assert.equal(playerNeutral.at(-1), 'unverified-multi', 'unverified audio claims remain behind confirmed sources');
  assert.equal(playerNeutral.at(-2), 'wrong-runtime-multilang', 'runtime-mismatched sources remain fallbacks even when multilingual');
  assert(playerNeutral.indexOf('fixed-720') < playerNeutral.indexOf('count-only'),
    'a quality-option count without measured heights does not create an ABR ladder');
  assert(playerNeutral.indexOf('unknown') < playerNeutral.indexOf('count-only'));

  player.sources = [...playerOptions];
  player.reorderSourcesHierarchy('hi');
  const playerHindi = player.sources.map(source => source.id);
  assert.equal(playerHindi[0], 'measured-hi');
  assert.equal(playerHindi[1], 'reported-hi');
  assert(playerHindi.indexOf('reported-hi') < playerHindi.indexOf('multi-language'),
    'the selected audio choice wins over an unmatched measured Multi-Audio source');
  assert.equal(playerHindi.at(-2), 'wrong-runtime-multilang', 'runtime mismatch remains a fallback under a language preference');
  assert.equal(playerHindi.at(-1), 'unverified-multi');

  player.sources = [...playerOptions];
  player.sortSourcesForDisplay('ja');
  const playerJapanese = player.sources.map(source => source.id);
  assert.equal(playerJapanese[0], 'multi-language', 'a measured Japanese track leads the same-language source list');
  assert(playerJapanese.indexOf('multi-language') < playerJapanese.indexOf('wrong-runtime-multilang'),
    'runtime-mismatched Japanese remains a fallback behind the verified source');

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

  console.log('✓ source priority: selected audio, measured multi-language, real quality ladders, fixed quality, and fallbacks');
} finally {
  globalThis.fetch = originalFetch;
  clearInterval(keepAlive);
}
