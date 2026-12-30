// Provider claims stay distinct from measured evidence, but are selectable
// source-language choices whenever the manifest/media has no language result.
import assert from 'node:assert/strict';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { candidateEvidence, verifyAndFilterCandidatesDetailed } from '../../dist/backend/sources/liveness.js';
import { orderCandidatesForAudioDiscovery, selectPlaybackCandidates } from '../../dist/backend/sources/selection.js';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';

const adapter = { id: 'fixture-audio', label: 'Fixture Source', traits: ['hardSubtitle'] };
const claimedOnly = {
  key: 'claimed-only',
  url: 'https://audio-evidence.example/claim.m3u8',
  type: 'hls',
  quality: 'auto',
  rank: 0,
  claimedAudioLang: 'hi',
  claimedAudioLangs: ['hi', 'en'],
  audioLayoutHint: 'multi',
  audioLabel: 'Multi-Audio',
  multiAudio: true,
  availableAudioLangs: ['hi', 'en'],
  audioVariant: 'dub',
};

const claimSelection = selectPlaybackCandidates([{ adapter, candidate: claimedOnly }], 'hi');
assert.equal(claimSelection.length, 1);
assert.equal(claimSelection[0].candidate.audioLang, undefined);
assert.equal(claimSelection[0].candidate.availableAudioLangs, undefined);
assert.equal(claimSelection[0].candidate.multiAudio, false);
assert.equal(claimSelection[0].candidate.claimedAudioLang, undefined);
assert.equal(claimSelection[0].candidate.claimedAudioLangs, undefined);
assert.equal(claimSelection[0].candidate.audioLabel, undefined);
assert.deepEqual(claimSelection[0].candidate.reportedAudioLangs, ['hi', 'en'],
  'normalized provider claims remain distinct while being available to the source-language picker');
assert.equal(claimSelection[0].candidate.availableAudioLangs, undefined,
  'reported languages are not mislabeled as manifest-measured audio tracks');
assert.equal(claimSelection[0].candidate.multiAudio, false);

const genericFallback = {
  ...claimedOnly,
  key: 'generic-fallback',
  url: 'https://generic-evidence.example/stream.m3u8',
  claimedAudioLang: undefined,
  claimedAudioLangs: undefined,
  availableAudioLangs: undefined,
  audioLayoutHint: undefined,
  audioLabel: undefined,
  multiAudio: undefined,
  audioVariant: undefined,
};
const reportedPreference = {
  ...claimedOnly,
  url: 'https://claimed-evidence.example/stream.m3u8',
  audioVariant: undefined,
};
const preferredOrder = selectPlaybackCandidates([
  { adapter, candidate: genericFallback },
  { adapter, candidate: reportedPreference },
], 'hi');
assert.equal(preferredOrder[0].candidate.url, genericFallback.url,
  'a provider-reported language choice does not outrank an otherwise equal unknown source automatically');
assert.equal(preferredOrder[1].candidate.url, reportedPreference.url,
  'report-only choices remain available after automatic ranking without gaining a language-match advantage');

const measuredSingle = {
  ...claimedOnly,
  measuredThisRequest: {
    alive: true,
    confirmedDead: false,
    manifestKind: 'hls-master',
    manifestAudioRenditions: 1,
    discoveredAudioLangs: ['en'],
  },
};
const singleSelection = selectPlaybackCandidates([{ adapter, candidate: measuredSingle }], 'hi');
assert.equal(singleSelection[0].candidate.audioLang, 'en');
assert.deepEqual(singleSelection[0].candidate.availableAudioLangs, ['en']);
assert.equal(singleSelection[0].candidate.multiAudio, false);
assert.equal(singleSelection[0].candidate.claimedAudioLangs, undefined);
assert.equal(singleSelection[0].candidate.reportedAudioLangs, undefined,
  'measured language evidence supersedes conflicting provider claims');

const measuredMulti = {
  ...claimedOnly,
  claimedAudioLang: 'fr',
  claimedAudioLangs: ['fr', 'ja'],
  measuredThisRequest: {
    alive: true,
    confirmedDead: false,
    manifestKind: 'hls-master',
    manifestAudioRenditions: 2,
    discoveredAudioLangs: ['hi', 'en'],
  },
};
const multiSelection = selectPlaybackCandidates([{ adapter, candidate: measuredMulti }], 'hi');
assert.equal(multiSelection[0].candidate.multiAudio, true);
assert.deepEqual(multiSelection[0].candidate.availableAudioLangs, ['hi', 'en']);
assert.equal(multiSelection[0].candidate.claimedAudioLangs, undefined);
assert.equal(multiSelection[0].candidate.reportedAudioLangs, undefined,
  'manifest-measured languages are presented as measured, not duplicated as provider claims');

// Probe order can use catalogue hints without granting them language status.
const ordered = orderCandidatesForAudioDiscovery([
  { ...claimedOnly, url: 'https://host-a.example/hinted.m3u8' },
  { ...claimedOnly, url: 'https://host-a.example/hinted.m3u8', claimedAudioLang: 'ja', claimedAudioLangs: undefined },
  { key: 'generic-a', url: 'https://host-a.example/generic.m3u8', type: 'hls', quality: 'auto', rank: 1 },
  { ...claimedOnly, key: 'hinted-b', url: 'https://host-b.example/hinted.m3u8', claimedAudioLangs: ['ja', 'en'] },
  { key: 'generic-b', url: 'https://host-b.example/generic.m3u8', type: 'hls', quality: 'auto', rank: 2 },
  { key: 'reported-hint', url: 'https://host-c.example/reported.m3u8', type: 'hls', quality: 'auto', rank: 3, reportedAudioLangs: ['fr', 'de'] },
  { key: 'generic-c', url: 'https://host-c.example/generic.m3u8', type: 'hls', quality: 'auto', rank: 4 },
]);
assert.deepEqual(ordered.map(candidate => candidate.url), [
  'https://host-a.example/hinted.m3u8',
  'https://host-a.example/generic.m3u8',
  'https://host-b.example/hinted.m3u8',
  'https://host-b.example/generic.m3u8',
  'https://host-c.example/reported.m3u8',
  'https://host-c.example/generic.m3u8',
], 'reported/layout hints are interleaved with broad samples rather than consuming the probe wave');
assert.deepEqual(ordered[0].claimedAudioLangs, ['hi', 'en', 'ja'],
  'duplicate catalog rows merge language hints for inspection only');
assert.deepEqual(ordered[4].reportedAudioLangs, ['fr', 'de'],
  'provider-reported languages can trigger a source probe without becoming measured evidence');

// The liveness probe can discover a multilingual playlist even when the row
// itself carried no useful language claims.
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/single/leaf.m3u8') {
      return new Response(['#EXTM3U', '#EXTINF:5,', 'segment.ts', '#EXT-X-ENDLIST'].join('\n'));
    }
    if (url.pathname === '/multi/master.m3u8') {
      return new Response([
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hi",NAME="Hindi",DEFAULT=YES,URI="audio-hi.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",URI="audio-en.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="aud"',
        'video.m3u8',
      ].join('\n'));
    }
    if (url.pathname === '/bitrate/master.m3u8') {
      return new Response([
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720',
        'low.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=7350000,RESOLUTION=1920x1080',
        'high.m3u8',
      ].join('\n'));
    }
    if (url.pathname.endsWith('.m3u8')) {
      return new Response('#EXTM3U\n#EXTINF:5,\nsegment.ts\n#EXT-X-ENDLIST');
    }
    throw new Error(`unexpected probe URL: ${url.pathname}`);
  };
  const raw = {
    key: 'measured-multi',
    url: 'https://audio-evidence.example/multi/master.m3u8',
    type: 'hls',
    quality: 'auto',
    rank: 0,
    claimedAudioLangs: ['fr'],
    audioLayoutHint: 'multi',
  };
  const verification = await verifyAndFilterCandidatesDetailed([raw]);
  assert.equal(verification.verifiedAliveCount, 1);
  const evidence = candidateEvidence(verification.candidates[0]);
  assert.deepEqual(evidence?.discoveredAudioLangs, ['hi', 'en']);
  const recovered = selectPlaybackCandidates(verification.candidates.map(candidate => ({ adapter, candidate })))[0];
  assert.equal(recovered.candidate.multiAudio, true);
  assert.deepEqual(recovered.candidate.availableAudioLangs, ['hi', 'en']);
  assert.equal(recovered.candidate.claimedAudioLangs, undefined);

  const config = loadBackendConfig({ ELFURA_SECRET: 'audio-evidence-provenance', OPENSUBTITLES_ENABLED: '0' });
  const registry = Object.create(SourceRegistry.prototype);
  registry.cfg = config;
  const reportedOption = registry.sealCandidate(adapter, claimSelection[0].candidate, 1, new Map(), '/api/v1/stream');
  assert.deepEqual(reportedOption.reportedAudioLangs, ['hi', 'en']);
  assert.equal(reportedOption.audioLang, undefined);
  assert.equal(reportedOption.availableAudioLangs, undefined);
  assert.equal(reportedOption.multiAudio, undefined);
  assert.equal(reportedOption.audioTracks.length, 0,
    'reported source choices do not fabricate sidecar or native engine tracks');
  const measuredWithReport = registry.sealCandidate(adapter, {
    ...singleSelection[0].candidate,
    reportedAudioLangs: ['fr'],
  }, 3, new Map(), '/api/v1/stream');
  assert.equal(measuredWithReport.reportedAudioLangs, undefined,
    'positive measured language evidence suppresses a contradictory provider report');
  const option = registry.sealCandidate(adapter, recovered.candidate, 2, new Map(), '/api/v1/stream');
  assert.match(option.label, /Multi-Audio/);
  assert.doesNotMatch(option.label, /provider|unverified/i);
  assert.equal(option.claimedAudioLang, undefined);
  assert.equal(option.claimedAudioLangs, undefined);
  assert.equal(option.audioVariant, undefined);
  assert(!option.traits?.includes('hardSubtitle'),
    'catalogue subtitle-mode claims do not leak into client traits or source labels');
  assert.doesNotMatch(JSON.stringify(option), /provider-labelled|unverified/i);

  // Keep a source's fixed quality descriptor visible even when the measured
  // HLS playlist is a single-rendition leaf with no selectable quality ladder.
  // The hint does not promote the stream into multiple quality choices.
  const fixedQualityCandidate = {
    key: 'fixed-quality',
    url: 'https://audio-evidence.example/single/leaf.m3u8',
    type: 'hls',
    quality: '720p',
    rank: 1,
  };
  const fixedQualityVerification = await verifyAndFilterCandidatesDetailed([fixedQualityCandidate]);
  const verifiedFixedQuality = fixedQualityVerification.candidates[0];
  assert.equal(verifiedFixedQuality.quality, '720p', 'manifest inspection must not erase the stream quality label');
  assert.equal(verifiedFixedQuality.qualityOptions, 1, 'a single measured HLS rendition stays a single quality');
  assert.equal(verifiedFixedQuality.qualityLadder, undefined, 'no manifest ladder means no fabricated quality menu');
  const fixedQualitySelected = selectPlaybackCandidates([
    { adapter, candidate: verifiedFixedQuality },
  ])[0].candidate;
  const fixedQualityOption = registry.sealCandidate(adapter, fixedQualitySelected, 2, new Map(), '/api/v1/stream');
  assert.equal(fixedQualityOption.quality, '720p');
  assert.match(fixedQualityOption.label, /720P/, 'the stream picker retains its fixed-quality badge');
  assert.equal(fixedQualityOption.qualityOptions, 1);
  assert.equal(fixedQualityOption.qualityLadder, undefined);

  // Manifest bitrate must survive request-local evidence, candidate selection,
  // and the public response contract even when persistent liveness caching is off.
  const measuredBitrate = await verifyAndFilterCandidatesDetailed([{
    key: 'measured-bitrate',
    url: 'https://audio-evidence.example/bitrate/master.m3u8',
    type: 'hls',
    quality: 'auto',
    rank: 0,
  }]);
  const bitrateEvidence = candidateEvidence(measuredBitrate.candidates[0]);
  assert.equal(bitrateEvidence?.maxBitrate, 7_350_000);
  const selectedBitrate = selectPlaybackCandidates([
    { adapter, candidate: measuredBitrate.candidates[0] },
  ])[0].candidate;
  assert.equal(selectedBitrate.maxBitrate, 7_350_000,
    'candidate selection preserves manifest-measured peak bitrate');
  const bitrateOption = registry.sealCandidate(adapter, selectedBitrate, 4, new Map(), '/api/v1/stream');
  assert.equal(bitrateOption.maxBitrate, 7_350_000,
    'serialized client options expose the measured peak bitrate');
  assert.equal(JSON.parse(JSON.stringify(bitrateOption)).maxBitrate, 7_350_000,
    'the response JSON contract retains manifest-measured bitrate');

  // Some enrichment paths attach a measured manifest peak directly to the
  // candidate while no liveness/cache evidence object is available. That value
  // must still reach the client and participate in same-tier source ordering.
  const directlyMeasured = (key, maxBitrate) => ({
    key,
    url: `https://audio-evidence.example/direct/${key}.m3u8`,
    type: 'hls',
    quality: 'auto',
    maxBitrate,
    rank: 0,
  });
  const directHigh = directlyMeasured('direct-high', 9_100_000);
  const directLow = directlyMeasured('direct-low', 2_400_000);
  assert.equal(candidateEvidence(directHigh), null, 'fixture has no hidden liveness record');
  const directSelection = selectPlaybackCandidates([
    { adapter, candidate: directLow },
    { adapter, candidate: directHigh },
  ]);
  assert.equal(directSelection[0].candidate.maxBitrate, 9_100_000,
    'same-tier ordering uses authentic candidate-carried measured bitrate');
  const directOption = registry.sealCandidate(adapter, directSelection[0].candidate, 5, new Map(), '/api/v1/stream');
  assert.equal(directOption.maxBitrate, 9_100_000,
    'candidate-carried measured bitrate survives response sealing');
} finally {
  globalThis.fetch = originalFetch;
}

console.log('✓ Audio provenance: provider reports stay separate source choices; measured HLS languages control native tracks.');
