import assert from 'node:assert/strict';

import { extractLanguageCodes, normalizeLang } from '../../dist/backend/sources/lang.js';
import { rowLanguage as citadelRowLanguage, citadelCandidates, citadelCandidatesDetailed } from '../../dist/backend/sources/citadel.js';
import { rowLanguages as nxshaRowLanguages } from '../../dist/backend/sources/nxsha.js';
import { vidlyCandidates } from '../../dist/backend/sources/vidly.js';
import { candidateEvidence, extractDashAudioEvidence, extractDashAudioLangs, verifyAndFilterCandidatesDetailed } from '../../dist/backend/sources/liveness.js';
import { selectPlaybackCandidates } from '../../dist/backend/sources/selection.js';
import { extractManifestAudioLangs, extractManifestAudioRenditions, rewriteHlsManifest } from '../../dist/backend/relay.js';

const extractionCases = [
  ['1080p Hindi Audio', ['hi']],
  ['English-2', ['en']],
  ['[Japanese] | 720p', ['ja']],
  ['hguider | 1080P | Hindi | English', ['hi', 'en']],
  ['Naruto - S01E01 - Enter - Naruto Uzumaki! DVD [EN+JA].mkv', ['en', 'ja']],
  ['Movie copy [PT-BR + EN].mkv', ['pt-br', 'en']],
  ['Spanish (Latin America)', ['es-419']],
  ['Portuguese (BR)', ['pt-br']],
  ['Hindi 5.1 / English Stereo', ['hi', 'en']],
  ['eng 1080p', ['en']],
  ['pt-BR', ['pt-br']],
  ['हिन्दी 1080p', ['hi']],
  ['বাংলা', ['bn']],
  ['भोजपुरी 1080p', ['bho']],
  ['मैथिली', ['mai']],
  ['ತುಳು', ['tcy']],
  ['Deutsch | 720p', ['de']],
  ['日本語', ['ja']],
  ['unknown lane 1080p', []],
  ['FHD 1080p x7', []],
  ['xx', []],
  ['und', []],
];
for (const [label, expected] of extractionCases) {
  assert.deepEqual(extractLanguageCodes(label), expected, `language extraction: ${label}`);
}
assert.equal(normalizeLang('xx').code, 'und', 'an unknown two-letter tag is not emitted as a language');
assert.equal(normalizeLang('fhd').code, 'und', 'quality shorthand is not emitted as a language');
assert.equal(normalizeLang('und').code, 'und');

assert.deepEqual(nxshaRowLanguages({ label: '[Portuguese (BR)] FHD 1080P' }), ['pt-br']);
assert.deepEqual(nxshaRowLanguages({ label: 'hguider | 1080p | Hindi | English' }), ['hi', 'en']);
assert.deepEqual(nxshaRowLanguages({
  label: 'Naruto - S01E01 - Enter - Naruto Uzumaki! DVD [EN+JA].mkv',
  quality: 'Naruto - S01E01 - Enter - Naruto Uzumaki! DVD [EN+JA].mkv',
}), ['en', 'ja'], 'the observed Nxsha API row stores its compact language pair in label/quality text');
assert.deepEqual(nxshaRowLanguages({ label: 'FHD 1080p' }), [], 'quality and lane labels remain unknown');
assert.equal(citadelRowLanguage('1080p Hindi Audio')?.code, 'hi');
assert.equal(citadelRowLanguage('Hindi / English'), null, 'an ambiguous mixed-language row is not claimed as either one');

// More than the former 16-row output limit, plus unknown and conflicting rows.
const now = Date.now();
let signatureNumber = 0;
const signedRow = (path, language, quality = '1080p') => {
  const url = new URL(`https://img1.fcxmb.com/hls_mps/movie/index_${path}.m3u8`);
  url.searchParams.set('Expires', String(Math.floor(now / 1000) + 3600));
  url.searchParams.set('KeyName', 'Signature');
  url.searchParams.set('Signature', `signature-${signatureNumber++}-abcdefghijklmnop`);
  return { format: 'hls', quality, ...(language ? { language } : {}), url: url.href };
};
const citadelRows = Array.from({ length: 18 }, (_, index) => signedRow(`bulk-${index}`, 'Hindi'));
citadelRows.push(
  signedRow('unknown', undefined, '720p'),
  signedRow('ambiguous', 'Hindi / English', '720p'),
  signedRow('conflict', 'Hindi'),
  signedRow('conflict', 'English'),
  signedRow('distinct-hindi', 'Hindi'),
  signedRow('distinct-english', 'English'),
);
const citadel = citadelCandidates({ data: { sources: citadelRows } }, now);
assert.equal(citadel.length, 23, 'all safe distinct rows in the input window survive the former candidate cap');
assert.equal(citadel.filter(candidate => candidate.url.includes('index_bulk-')).length, 18);
const citadelUnknown = citadel.find(candidate => candidate.url.includes('index_unknown.'));
assert(citadelUnknown, 'a signed row with no language label remains available for manifest inspection');
assert.equal(citadelUnknown.claimedAudioLang, undefined);
const citadelAmbiguous = citadel.find(candidate => candidate.url.includes('index_ambiguous.'));
assert(citadelAmbiguous);
assert.equal(citadelAmbiguous.claimedAudioLang, undefined);
const citadelConflict = citadel.find(candidate => candidate.url.includes('index_conflict.'));
assert(citadelConflict, 'conflicting metadata for a shared signed path becomes one candidate, not a dropped stream');
assert.equal(citadelConflict.claimedAudioLang, undefined);
assert.deepEqual(citadelConflict.claimedAudioLangs, ['hi', 'en'],
  'conflicting provider languages stay available as source-level reports, not measured tracks');
const citadelAdapter = { id: 'source-1', label: 'Source 1' };
const citadelReported = selectPlaybackCandidates([{ adapter: citadelAdapter, candidate: citadelConflict }])[0].candidate;
assert.deepEqual(citadelReported.reportedAudioLangs, ['hi', 'en']);
assert.equal(citadelReported.multiAudio, false);
assert.equal(citadelReported.availableAudioLangs, undefined,
  'catalogue conflicts are selectable reports, never a fabricated multi-audio manifest');
// Conflicting provider labels for one signed rendition remain reported until its
// own HLS master identifies the actual tracks; measured evidence then supersedes them.
const originalFetch = globalThis.fetch;
try {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hin",DEFAULT=YES,URI="audio-hi.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="eng",URI="audio-en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="audio"',
    'video.m3u8',
  ].join('\n');
  const media = ['#EXTM3U', '#EXTINF:4,', 'segment.ts', '#EXT-X-ENDLIST'].join('\n');
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/index_conflict.m3u8')) {
      return new Response(master, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    }
    if (url.pathname.endsWith('/audio-hi.m3u8') || url.pathname.endsWith('/video.m3u8')) {
      return new Response(media, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    }
    throw new Error(`unexpected Citadel manifest request ${url.pathname}`);
  };
  const result = await verifyAndFilterCandidatesDetailed([citadelConflict], AbortSignal.timeout(2000));
  const recovered = result.candidates[0];
  assert.deepEqual(candidateEvidence(recovered)?.discoveredAudioLangs, ['hi', 'en']);
  assert.equal(recovered.multiAudio, true);
  assert.deepEqual(recovered.availableAudioLangs, ['hi', 'en']);
  const citadelMeasured = selectPlaybackCandidates([{ adapter: citadelAdapter, candidate: recovered }])[0].candidate;
  assert.equal(citadelMeasured.multiAudio, true);
  assert.deepEqual(citadelMeasured.availableAudioLangs, ['hi', 'en']);
  assert.equal(citadelMeasured.reportedAudioLangs, undefined,
    'manifest-measured languages replace conflicting provider reports for the same rendition');
} finally {
  globalThis.fetch = originalFetch;
}
assert(citadel.some(candidate => candidate.url.includes('index_distinct-hindi.')));
assert(citadel.some(candidate => candidate.url.includes('index_distinct-english.')),
  'separate rendition paths are not collapsed merely because they share a provider identity');

// Source 1's former 40-row slice silently hid later safe renditions. Keep all
// rows within the already bounded response body, including an unknown-language
// Dub after the old cutoff so it can be inspected rather than dropped.
const beyondCapRows = Array.from({ length: 42 }, (_, index) =>
  signedRow(`beyond-${index}`, index % 2 ? 'Hindi' : 'English', '720p'),
);
beyondCapRows.push(signedRow('beyond-unknown-dub', undefined, '1080p Dub'));
const expandedCitadelRows = [...citadelRows, ...beyondCapRows];
const expandedCitadel = citadelCandidatesDetailed({ data: { sources: expandedCitadelRows } }, now);
assert(expandedCitadel.rawRows > 40);
assert.equal(expandedCitadel.candidates.length, 66, 'all unique safe Source 1 rows are retained, not capped at the first 40');
assert.equal(expandedCitadel.rowsBeyondFormerCap, 27);
assert.equal(expandedCitadel.candidatesAddedBeyondFormerCap, 27,
  'the audit counts safe renditions that the former prefix limit would have hidden');
const citadelUnknownDub = expandedCitadel.candidates.find(candidate => candidate.url.includes('index_beyond-unknown-dub.'));
assert(citadelUnknownDub, 'an unknown-language Dub after row 40 remains available for manifest inspection');
assert.equal(citadelUnknownDub.claimedAudioLang, undefined, 'a bare Dub label is not guessed as English');

const vidlyPage = Array.from({ length: 40 }, (_, index) =>
  `https://img.rousav.tech/hls/film/variant-${index}/master.m3u8`,
).join('\n');
assert.equal(vidlyCandidates(vidlyPage, 'https://vidly.pro/watch/movie/550').length, 32,
  'Vidly preserves more than the former eight options while retaining a bounded output ceiling');

const hls = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English Stereo",LANGUAGE="eng",URI="en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Portuguese (BR)",LANGUAGE="und",URI="pt.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="हिन्दी 5.1",URI="hi.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Hindi / English",LANGUAGE="und",URI="mixed.m3u8"',
].join('\n');
assert.deepEqual(extractManifestAudioLangs(hls), ['en', 'pt-br', 'hi'],
  'HLS labels and language attributes recover codes without treating one mixed label as two tracks');
const numberedHls = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="1. English Audio",URI="en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="2. Japanese Audio",URI="ja.m3u8"',
].join(String.fromCharCode(10));
assert.deepEqual(extractManifestAudioLangs(numberedHls), ['en', 'ja'],
  'numbered HLS rendition names are recoverable even when LANGUAGE is absent');
const flexibleAttributeMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA: TYPE = "AUDIO", GROUP-ID = "a", NAME = "1. English, Stereo", LANGUAGE = eng, URI="en.m3u8", DEFAULT = "YES"',
  '#EXT-X-MEDIA:LANGUAGE="und",TYPE="AUDIO",GROUP-ID="a",NAME="2. हिन्दी 5.1",URI="hi.m3u8",DEFAULT=NO',
  '#EXT-X-MEDIA:TYPE="AUDIO",GROUP-ID="a",NAME="Hindi / English",URI="mixed.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="a"',
  'video.m3u8',
].join('\n');
assert.deepEqual(extractManifestAudioLangs(flexibleAttributeMaster), ['en', 'hi'],
  'quoted types, whitespace around attributes, ISO codes, comma-bearing labels, and Unicode names are parsed');
const flexibleRenditions = extractManifestAudioRenditions(flexibleAttributeMaster);
assert.equal(flexibleRenditions.length, 3, 'unknown/mixed tracks remain renditions without fabricated languages');
assert.deepEqual(flexibleRenditions.slice(0, 2).map(track => [track.language, track.uri, track.default]), [
  ['en', 'en.m3u8', true],
  ['hi', 'hi.m3u8', false],
]);
const rewrittenFlexibleMaster = rewriteHlsManifest(
  flexibleAttributeMaster,
  'https://cdn.fixture.example/master.m3u8',
  undefined,
  Buffer.from('0123456789abcdef0123456789abcdef'),
);
assert.match(rewrittenFlexibleMaster, /LANGUAGE\s*=\s*"en"/i,
  'the relay normalizes a quoted/unquoted LANGUAGE attribute without dropping the rendition');
assert.match(rewrittenFlexibleMaster, /NAME\s*=\s*"English"/i,
  'the relay preserves and cleans the name of an audio rendition with a comma-bearing label');
assert.match(rewrittenFlexibleMaster, /DEFAULT\s*=\s*"YES"/i,
  'the relay recognizes an already-default quoted audio rendition');
assert.match(rewrittenFlexibleMaster, /Hindi \/ English/i,
  'a mixed language label is retained rather than guessed or removed');

const mpd = [
  '<MPD>',
  '<AdaptationSet contentType="audio" lang="eng" label="English Stereo"/>',
  '<AdaptationSet mimeType="audio/mp4" lang="und" label="Portuguese (BR)"/>',
  '<AdaptationSet contentType="audio" lang="und" label="Hindi / English"/>',
  '</MPD>',
].join('\n');
assert.deepEqual(extractDashAudioLangs(mpd), ['en', 'pt-br'],
  'DASH language attributes and labels use the same conservative extractor');
const representationMpd = [
  '<MPD>',
  '<Period>',
  '<AdaptationSet><Representation id="eng" contentType="audio" lang="eng"/></AdaptationSet>',
  '<AdaptationSet mimeType="video/mp4"><Representation id="hin" mimeType="audio/mp4" xml:lang="hin"/></AdaptationSet>',
  '<AdaptationSet contentType="audio"><Representation id="untagged"/></AdaptationSet>',
  '<AdaptationSet contentType="video" lang="fra"><Representation id="video" mimeType="video/mp4"/></AdaptationSet>',
  '</Period>',
  '</MPD>',
].join('');
assert.deepEqual(extractDashAudioEvidence(representationMpd), {
  renditionCount: 3,
  languages: ['en', 'hi'],
}, 'DASH evidence finds audio declared on AdaptationSets or Representations without treating video languages as audio');

console.log(`✓ Language extraction: ${extractionCases.length} labels, provider rows, and HLS/DASH manifests reduce unknowns without guessing mixed or junk tokens`);
