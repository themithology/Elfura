import assert from 'node:assert/strict';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { MAX_LISTED_SOURCES, selectPlaybackCandidates } from '../../dist/backend/sources/selection.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import {
  advertisedLanes,
  createNxshaAdapter,
  nxCandidatesDetailed,
  qualityOf,
  openAny,
  seal,
} from '../../dist/backend/sources/nxsha.js';

const historical = [
  'nitro', 'castle', 'watchout', 'awsind', 'vixolity', 'purstream', 'ophim', 'zoko',
  'k4khdhub', 'k4khdhub-direct', 'movone', 'em-8',
];
const advertisedNames = [
  ...historical,
  'rive-citadel', 'rive-fixture', 'streamflix', 'k4khdhub-extra',
  'throw-lane', 'http-403-lane', 'bad-envelope-lane', 'invalid-payload-lane',
  'raw-lane', 'same-url-lane', 'empty-lane',
  'unknown-dub-lane', 'unknown-sub-lane', 'unknown-dub-later-lane',
  ...Array.from({ length: 18 }, (_, index) => `new-server-${index + 1}`),
];
assert(advertisedNames.length > 34);
const serverAds = [
  ...advertisedNames.map(scraper => ({ scraper })),
  { scraper: 'nitro' }, // Exact duplicate: queried once and counted.
  {},
  { scraper: '' },
  { scraper: `bad\u0000lane` },
];
const expectedListing = advertisedLanes(serverAds);
assert.equal(expectedListing.lanes.length, advertisedNames.length);
assert.equal(expectedListing.duplicates.find(item => item.lane === 'nitro')?.count, 2);
assert.equal(expectedListing.invalid.length, 3);

assert.deepEqual(
  ['2160p', '3840x2160', '4096×2160', '4K', '4K UHD', 'Ultra HD', '8K', '4320p', '1080p'].map(qualityOf),
  ['2160p', '2160p', '2160p', '2160p', '2160p', '2160p', '4320p', '4320p', '1080p'],
  'provider shorthand must normalize to the actual playback height rather than silently becoming auto',
);

const sourceRows = [
  {
    url: 'https://cdn.nxsha-fixture.example/multi/master.m3u8',
    type: 'hls',
    label: 'Pulse | 1080p | Multi-Audio | Hindi | English | Tamil',
  },
  { url: 'https://cdn.nxsha-fixture.example/unknown/master.m3u8', type: 'hls' },
  {
    url: 'https://cdn.nxsha-fixture.example/naruto-dvd.mp4',
    type: 'mp4',
    label: 'Naruto - S01E01 - Enter - Naruto Uzumaki! DVD [EN+JA].mkv',
    quality: 'Naruto - S01E01 - Enter - Naruto Uzumaki! DVD [EN+JA].mkv',
  },
  { url: 'https://cdn.nxsha-fixture.example/unknown-dub/master.m3u8', type: 'hls', label: '1080p | Dub' },
  { url: 'https://cdn.nxsha-fixture.example/shared/master.m3u8', type: 'hls', label: 'Hindi' },
  { url: 'https://cdn.nxsha-fixture.example/shared/master.m3u8', type: 'hls', label: 'English' },
  { url: 'https://cdn.nxsha-fixture.example/bad-embed', type: 'embed', label: 'Hindi' },
  { url: 'http://cdn.nxsha-fixture.example/insecure/master.m3u8', type: 'hls', label: 'Hindi' },
  { url: 'https://drive.google.com/file/d/abc', type: 'mp4', label: 'English' },
  { url: 'https://cdn.nxsha-fixture.example/poster.jpg', type: 'image', label: 'Hindi' },
  { url: 'https://user:pass@cdn.nxsha-fixture.example/private/master.m3u8', type: 'hls' },
  { url: 'https://[invalid-url/master.m3u8', type: 'hls' },
  { type: 'hls', label: 'Hindi' },
  null,
];
const parsed = nxCandidatesDetailed({ sources: sourceRows }, 'https://nxsha.fixture');
assert.equal(parsed.rawRows, sourceRows.length);
assert.equal(parsed.candidates.length, 6, 'multilingual, unlabeled, compact-language filename, unknown-language dub, duplicate-URL, and Drive-labeled media rows survive parsing');
assert.equal(parsed.unlabelled, 2, 'missing and unknown-language dub labels stay unknown instead of excluding their media rows');
assert.equal(parsed.duplicateRows, 1, 'same-lane duplicate URLs are merged, not silently lost');
const multi = parsed.candidates.find(candidate => candidate.url.endsWith('/multi/master.m3u8'));
assert.deepEqual(multi.claimedAudioLangs, ['hi', 'en', 'ta']);
assert.equal(multi.availableAudioLangs, undefined,
  'provider multi-language labels stay unmeasured while their report list remains available as source choices');
assert.equal(multi.audioLayoutHint, 'multi',
  'catalogue multi-audio wording prioritizes inspection without becoming a display label');
assert.equal(multi.audioLabel, undefined);
const unknown = parsed.candidates.find(candidate => candidate.url.endsWith('/unknown/master.m3u8'));
assert.equal(unknown.claimedAudioLang, undefined);
const nxshaFilename = parsed.candidates.find(candidate => candidate.url.endsWith('/naruto-dvd.mp4'));
assert.deepEqual(nxshaFilename.claimedAudioLangs, ['en', 'ja'],
  'the live Nxsha filename label [EN+JA] yields explicit provider language claims');
assert.equal(nxshaFilename.availableAudioLangs, undefined,
  'filename language claims are not misrepresented as measured/native audio tracks');
const nxshaFilenameSelected = selectPlaybackCandidates([
  { adapter: { id: 'source-3', label: 'Source 3' }, candidate: nxshaFilename },
], 'ja');
assert.equal(nxshaFilenameSelected.length, 1);
assert.equal(nxshaFilenameSelected[0].candidate.claimedAudioLangs, undefined,
  'raw provider filename language fields are stripped before the client-facing selection');
assert.deepEqual(nxshaFilenameSelected[0].candidate.reportedAudioLangs, ['en', 'ja'],
  'normalized report languages reach the client as source-level choices');
assert.equal(nxshaFilenameSelected[0].candidate.availableAudioLangs, undefined);
assert.equal(nxshaFilenameSelected[0].candidate.audioLang, undefined);
assert.equal(nxshaFilenameSelected[0].candidate.multiAudio, false,
  'unmeasured filename claims do not promise a selectable multi-audio layout');
const verifiedNxshaFilename = selectPlaybackCandidates([{
  adapter: { id: 'source-3', label: 'Source 3' },
  candidate: {
    ...nxshaFilename,
    measuredThisRequest: { alive: true, discoveredAudioLangs: ['en', 'ja'] },
  },
}], 'ja')[0].candidate;
assert.equal(verifiedNxshaFilename.multiAudio, true);
assert.deepEqual(verifiedNxshaFilename.availableAudioLangs, ['en', 'ja']);
assert.equal(verifiedNxshaFilename.claimedAudioLangs, undefined,
  'measured audio-track metadata replaces the provider claim in the player payload');
// A current GitHub Actions live row carried this exact filename label but
// declared `type: mkv`. The parser can understand the provider claim without
// making an unsupported Matroska download look like a playable/selectable lane.
const observedLiveMkv = nxCandidatesDetailed({ sources: [{
  url: 'https://cdn.nxsha-fixture.example/naruto-dvd.mkv',
  type: 'mkv',
  label: 'Naruto - S01E01 - Enter - Naruto Uzumaki! DVD [EN+JA].mkv',
  quality: 'Naruto - S01E01 - Enter - Naruto Uzumaki! DVD [EN+JA].mkv',
}] }, 'https://nxsha.fixture');
assert.equal(observedLiveMkv.candidates.length, 0,
  'the live MKV marker row is rejected rather than exposed as a selectable stream');
assert.deepEqual(observedLiveMkv.rejected, { 'unknown-media-type': 1 });
const unknownDub = parsed.candidates.find(candidate => candidate.url.endsWith('/unknown-dub/master.m3u8'));
assert(unknownDub, 'an unknown-language dub remains available for manifest inspection');
assert.equal(unknownDub.claimedAudioLang, undefined, 'a bare Dub label is not guessed to mean English');
assert.equal(unknownDub.audioLabel, 'Dub', 'the explicit provider mode remains visible without inventing a language');
const unknownDubSelected = selectPlaybackCandidates([
  { adapter: { id: 'source-3', label: 'Source 3' }, candidate: unknownDub },
], 'hi');
assert.equal(unknownDubSelected.length, 1, 'selection does not remove an unknown-language dub');
assert.equal(unknownDubSelected[0].candidate.claimedAudioLang, undefined);
assert.equal(unknownDubSelected[0].candidate.audioLabel, undefined,
  'a provider mode label remains an internal probe hint and is not exposed to playback UI');
const duplicateUnknownDub = nxCandidatesDetailed({ sources: [
  { url: 'https://cdn.nxsha-fixture.example/duplicate-unknown-dub/master.m3u8', type: 'hls' },
  { url: 'https://cdn.nxsha-fixture.example/duplicate-unknown-dub/master.m3u8', type: 'hls', label: '1080p | Dub' },
] }, 'https://nxsha.fixture');
assert.equal(duplicateUnknownDub.duplicateRows, 1);
assert.equal(duplicateUnknownDub.candidates.length, 1);
assert.equal(duplicateUnknownDub.candidates[0].claimedAudioLang, undefined);
assert.equal(duplicateUnknownDub.candidates[0].audioLabel, 'Dub',
  'a duplicate unlabeled row must not erase a later explicit unknown-language Dub mode');
const duplicateUnknownDubSelected = selectPlaybackCandidates([
  { adapter: { id: 'source-3', label: 'Source 3' }, candidate: duplicateUnknownDub.candidates[0] },
], 'hi');
assert.equal(duplicateUnknownDubSelected.length, 1, 'a merged unknown-language dub remains selectable');
assert.equal(duplicateUnknownDubSelected[0].candidate.audioLabel, undefined,
  'a duplicate provider mode claim is stripped before selection output');
const conflictingUnknownModes = nxCandidatesDetailed({ sources: [
  { url: 'https://cdn.nxsha-fixture.example/conflicting-unknown-mode/master.m3u8', type: 'hls', label: 'Dub' },
  { url: 'https://cdn.nxsha-fixture.example/conflicting-unknown-mode/master.m3u8', type: 'hls', label: 'Sub' },
  { url: 'https://cdn.nxsha-fixture.example/conflicting-unknown-mode/master.m3u8', type: 'hls', label: 'Dub' },
] }, 'https://nxsha.fixture');
assert.equal(conflictingUnknownModes.candidates.length, 1, 'conflicting mode claims do not discard the safe unknown candidate');
assert.equal(conflictingUnknownModes.candidates[0].claimedAudioLang, undefined);
assert.equal(conflictingUnknownModes.candidates[0].audioLabel, undefined,
  'conflicting duplicate Dub/Sub hints do not falsely label one mode');
const googleHostMedia = parsed.candidates.find(candidate => candidate.url.includes('drive.google.com'));
assert.equal(googleHostMedia.type, 'mp4');
assert.equal(googleHostMedia.probeMp4Audio, true, 'hostname/path heuristics do not discard a declared media stream');
const shared = parsed.candidates.find(candidate => candidate.url.endsWith('/shared/master.m3u8'));
assert.deepEqual(shared.claimedAudioLangs, ['hi', 'en'], 'same URL with separate language labels retains both claims for manifest verification');
assert.deepEqual(parsed.rejected, {
  embed: 1,
  'non-https': 1,
  'unknown-media-type': 1,
  'credentialed-url': 1,
  'invalid-url': 1,
  'missing-url': 1,
  'invalid-row': 1,
});

const nxshaQualityFixture = nxCandidatesDetailed({ sources: [
  {
    url: 'https://cdn.nxsha-fixture.example/four-k/master.m3u8',
    type: 'hls', quality: 'auto', label: '4K UHD | Hindi',
  },
  {
    url: 'https://cdn.nxsha-fixture.example/1080/master.m3u8',
    type: 'hls', quality: '1080p', label: 'Hindi',
  },
] }, 'https://nxsha.fixture');
const nxsha4k = nxshaQualityFixture.candidates.find(candidate => candidate.url.includes('/four-k/'));
assert.equal(nxsha4k.quality, '2160p',
  'an `auto` API field must not hide the 4K resolution in the provider label');
const nxshaQualityOrder = selectPlaybackCandidates(nxshaQualityFixture.candidates.map(candidate => ({
  adapter: { id: 'source-3', label: 'Source 3' }, candidate,
})), 'hi');
assert.equal(nxshaQualityOrder[0].candidate.url, nxshaQualityFixture.candidates.find(candidate => candidate.quality === '1080p').url,
  'a fixed Nxsha 1080p fallback ranks ahead of its 4K candidate');
assert.equal(nxshaQualityOrder.at(-1).candidate.url, nxsha4k.url,
  'a fixed Nxsha 4K candidate is last in the player list');
assert.equal(nxshaQualityOrder.at(-1).candidate.quality, '2160p',
  'the normalized 4K quality survives language-aware source selection');

const requests = [];
const adapter = createNxshaAdapter({
  origin: 'https://nxsha.fixture',
  requestTimeoutMs: 1000,
  fetchImpl: async (input) => {
    const url = new URL(String(input));
    const opened = openAny(url.searchParams.get('q'));
    assert(opened, 'every request body is correctly sealed');
    if (url.pathname === '/api/servers') {
      return Response.json({ _hash: seal({ servers: serverAds }) });
    }
    assert.equal(url.pathname, '/api/sources');
    const lane = opened.payload.provider;
    requests.push(lane);
    if (lane === 'throw-lane') throw new Error('fixture network reset');
    if (lane === 'http-403-lane') return new Response('forbidden', { status: 403 });
    if (lane === 'bad-envelope-lane') return Response.json({ _hash: 'not-a-valid-site-envelope' });
    if (lane === 'invalid-payload-lane') return Response.json({ _hash: seal({ rows: [] }) });
    if (lane === 'raw-lane') return Response.json({ _hash: seal({ sources: sourceRows }) });
    if (lane === 'same-url-lane') return Response.json({ _hash: seal({ sources: [
      { url: 'https://cdn.nxsha-fixture.example/shared/master.m3u8', type: 'hls', label: 'Telugu' },
    ] }) });
    if (lane === 'unknown-dub-lane') return Response.json({ _hash: seal({ sources: [
      { url: 'https://cdn.nxsha-fixture.example/cross-lane-mode/master.m3u8', type: 'hls', label: 'Dub' },
    ] }) });
    if (lane === 'unknown-sub-lane') return Response.json({ _hash: seal({ sources: [
      { url: 'https://cdn.nxsha-fixture.example/cross-lane-mode/master.m3u8', type: 'hls', label: 'Sub' },
    ] }) });
    if (lane === 'unknown-dub-later-lane') return Response.json({ _hash: seal({ sources: [
      { url: 'https://cdn.nxsha-fixture.example/cross-lane-mode/master.m3u8', type: 'hls', label: 'Dub' },
    ] }) });
    if (lane === 'streamflix') return Response.json({ _hash: seal({ sources: [
      { url: 'https://streamflix-edge.workers.dev/title/movie.mp4', type: 'mp4', label: 'Hindi' },
    ] }) });
    return Response.json({ _hash: seal({ sources: [] }) });
  },
});

const diag = [];
const resolved = await adapter.resolve({ type: 'movie', tmdbId: '579974', diag });
assert.deepEqual(new Set(requests), new Set(advertisedNames), 'every distinct advertised lane is requested, including Rive, former non-allowlist, and newly advertised lanes');
assert.equal(requests.length, advertisedNames.length, 'duplicates are queried once, and no advertised lane is dropped by a cap');
assert.equal(resolved.candidates.length, 8, 'cross-lane duplicate media is merged while the different-language MP4, compact-language filename, unknown dub, and all raw-lane options remain');

const laneResult = lane => diag.find(entry => entry.lane === lane);
assert.equal(laneResult('server-list').advertisedCount, serverAds.length);
assert.equal(laneResult('server-list').distinctLaneCount, advertisedNames.length);
assert.equal(laneResult('server-list').invalidAdvertisementCount, 3);
assert.equal(laneResult('server-list').duplicateAdvertisementCount, 1);
assert.equal(laneResult('throw-lane').status, 'request-failed');
assert.equal(laneResult('throw-lane').reason, 'Error');
assert.equal(laneResult('http-403-lane').reason, 'http=403');
assert.equal(laneResult('bad-envelope-lane').reason, 'key-rotated');
assert.equal(laneResult('invalid-payload-lane').reason, 'missing-sources-array');
assert.equal(laneResult('empty-lane').status, 'no-rows');
assert.equal(laneResult('rive-citadel').status, 'no-rows', 'Rive-family lanes are measured, not pre-excluded');
assert.equal(laneResult('streamflix').candidateCount, 1, 'a worker hostname and MP4 lane are not dropped by name heuristics');
assert.equal(laneResult('raw-lane').candidateCount, 6);
assert.equal(laneResult('raw-lane').unlabelledRows, 2, 'the bare Dub row remains unknown but eligible');
assert.equal(laneResult('raw-lane').duplicateRows, 1);
assert.equal(laneResult('raw-lane').rejectedRows, 7);
assert.equal(laneResult('same-url-lane').crossLaneDuplicateRows, 1);
assert.equal(laneResult('invalid-advertisement-45').reason, 'invalid-lane-identifier');
assert.equal(diag.filter(entry => entry.status === 'excluded-invalid-advertisement').length, 3);
const mergedShared = resolved.candidates.find(candidate => candidate.url.endsWith('/shared/master.m3u8'));
assert.deepEqual(mergedShared.diagnosticLanes, ['raw-lane', 'same-url-lane']);
assert.deepEqual(mergedShared.claimedAudioLangs, ['hi', 'en', 'te']);
assert.equal(mergedShared.availableAudioLangs, undefined,
  'cross-lane filename/provider claims stay unmeasured and separate from native tracks before manifest verification');
assert.equal(laneResult('unknown-dub-lane').crossLaneDuplicateRows, 0);
assert.equal(laneResult('unknown-sub-lane').crossLaneDuplicateRows, 1);
assert.equal(laneResult('unknown-dub-later-lane').crossLaneDuplicateRows, 1);
const crossLaneModeConflict = resolved.candidates.find(candidate => candidate.url.endsWith('/cross-lane-mode/master.m3u8'));
assert(crossLaneModeConflict, 'conflicting cross-lane mode claims keep the safe media candidate');
assert.equal(crossLaneModeConflict.claimedAudioLang, undefined);
assert.equal(crossLaneModeConflict.audioLabel, undefined,
  'a later duplicate Dub cannot override a prior conflicting Sub/Dub claim');
assert.deepEqual(crossLaneModeConflict.diagnosticLanes,
  ['unknown-dub-lane', 'unknown-sub-lane', 'unknown-dub-later-lane']);
assert.equal(selectPlaybackCandidates([
  { adapter: { id: 'source-3', label: 'Source 3' }, candidate: crossLaneModeConflict },
], 'hi').length, 1, 'conflicting language-free mode labels do not suppress the candidate');

// A prolific first server cannot fill the response ceiling before every
// advertised source and late Nxsha lane gets at least one playback option.
const source3 = { id: 'source-3', label: 'Source 3' };
const pressureEntries = Array.from({ length: MAX_LISTED_SOURCES + 5 }, (_, index) => ({
  adapter: source3,
  candidate: {
    key: `https://bulk.nxsha-fixture.example/${index}.m3u8`,
    url: `https://bulk.nxsha-fixture.example/${index}.m3u8`,
    type: 'hls', quality: '720p', claimedAudioLang: 'hi', rank: index,
    diagnosticLane: 'prolific-first-lane', diagnosticLanes: ['prolific-first-lane'],
  },
}));
pressureEntries.push({
  adapter: source3,
  candidate: {
    key: 'https://bulk.nxsha-fixture.example/late-advertised-lane.m3u8',
    url: 'https://bulk.nxsha-fixture.example/late-advertised-lane.m3u8',
    type: 'hls', quality: '720p', claimedAudioLang: 'hi', rank: MAX_LISTED_SOURCES + 6,
    diagnosticLane: 'late-advertised-lane', diagnosticLanes: ['late-advertised-lane'],
  },
});
const pressureSelection = selectPlaybackCandidates(pressureEntries, 'hi');
assert.equal(pressureSelection.length, MAX_LISTED_SOURCES);
assert(pressureSelection.some(entry => entry.candidate.diagnosticLane === 'late-advertised-lane'),
  'lane-aware coverage reserves a response slot for a later Nxsha server');
const otherSourcePressure = Array.from({ length: MAX_LISTED_SOURCES + 5 }, (_, index) => ({
  adapter: { id: 'source-1', label: 'Source 1' },
  candidate: {
    key: `https://other-source.fixture/${index}.m3u8`,
    url: `https://other-source.fixture/${index}.m3u8`,
    type: 'hls', quality: '720p', claimedAudioLang: 'hi', rank: index,
  },
}));
const reservedSelection = selectPlaybackCandidates([
  ...otherSourcePressure,
  pressureEntries[0],
  pressureEntries.at(-1),
], 'hi');
assert(reservedSelection.some(entry => entry.adapter.id === 'source-1'), 'an earlier contributing adapter receives an option');
assert(reservedSelection.some(entry => entry.candidate.diagnosticLane === 'prolific-first-lane'));
assert.equal(reservedSelection.length, MAX_LISTED_SOURCES);
assert(reservedSelection.some(entry => entry.candidate.diagnosticLane === 'late-advertised-lane'),
  'Nxsha receives response slots even when earlier sources have more than 500 rows');
const capRegistry = new SourceRegistry(loadBackendConfig({
  ELFURA_SECRET: 'nxsha-cap-test-secret',
  OPENSUBTITLES_ENABLED: '0',
}));
const sealedNxshaFilename = capRegistry.sealCandidate(
  source3,
  nxshaFilenameSelected[0].candidate,
  1,
  new Map(),
  '/api/v1/stream',
);
assert.equal(sealedNxshaFilename.claimedAudioLangs, undefined,
  'the Source 3 API response never exposes provider filename language claims');
assert.equal(sealedNxshaFilename.availableAudioLangs, undefined,
  'unmeasured claims do not advertise native multi-audio tracks; reported source choices remain separate');
assert.equal(sealedNxshaFilename.audioLang, undefined);
const sealedNxsha4k = capRegistry.sealCandidate(
  source3,
  nxshaQualityOrder.at(-1).candidate,
  2,
  new Map(),
  '/api/v1/stream',
);
assert.equal(sealedNxsha4k.quality, '2160p',
  'the normalized Nxsha 4K height is retained in the client playback option');
const lateWave = { expiresAt: Date.now() + 60_000, entries: new Map(), bytes: 0 };
capRegistry.finishedLate.set('nxsha-cap-fixture', lateWave);
capRegistry.recordWaveResult('nxsha-cap-fixture', lateWave, source3, {
  candidates: Array.from({ length: 205 }, (_, index) => ({
    url: `https://late-wave.nxsha-fixture.example/${index}.m3u8`,
    type: 'hls', quality: '720p', rank: index,
  })),
});
assert.equal(lateWave.entries.get('source-3').result.candidates.length, 205,
  'the registry late-wave merge does not reintroduce a 200-candidate Nxsha cap');

// The public operator diagnostics expose a stable pseudonymous lane key and
// outcome counts, never an Nxsha server name.
const registry = new SourceRegistry(loadBackendConfig({
  ELFURA_SECRET: 'nxsha-diagnostics-test-secret',
  OPENSUBTITLES_ENABLED: '0',
}));
registry.adapters = [{
  id: 'source-3',
  label: 'Source 3',
  enabled: () => true,
  async resolve(query) {
    query.diag.push({
      adapter: 'source-3', lane: 'private-upstream-server-name', ok: false,
      ms: 12, detail: 'http=403', status: 'request-failed', reason: 'http=403',
      advertised: true, rawRows: 0, candidateCount: 0, rejected: {}, rejectedRows: 0,
    });
    return { candidates: [] };
  },
}];
const diagnostics = await registry.diagnosePlayback({ type: 'movie', tmdbId: '579974' });
assert.match(diagnostics.lanes[0].lane, /^lane-[a-f0-9]{10}$/);
assert.equal(diagnostics.lanes[0].status, 'request-failed');
assert.equal(diagnostics.lanes[0].reason, 'http=403');
assert.equal(JSON.stringify(diagnostics).includes('private-upstream-server-name'), false);

console.log(`✓ Nxsha lane accounting: ${advertisedNames.length} advertised servers queried, ${resolved.candidates.length} URLs retained, every failed/rejected/deduplicated lane has an explicit result`);
