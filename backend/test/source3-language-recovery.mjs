import assert from 'node:assert/strict';
import {
  extractMp4AudioEvidence,
  extractMp4AudioEvidenceByRanges,
  extractMp4AudioLanguages,
  extractMp4AudioLanguagesByRanges,
  extractMp4SingleAudioLanguage,
} from '../../dist/backend/sources/mp4-audio.js';
import { candidateEvidence, verifyAndFilterCandidatesDetailed } from '../../dist/backend/sources/liveness.js';
import { selectPlaybackCandidates } from '../../dist/backend/sources/selection.js';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { loadBackendConfig } from '../../dist/backend/config.js';

function box(type, payload) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + header.length, 0);
  header.write(type, 4, 'ascii');
  return Buffer.concat([header, payload]);
}
function audioTrack(language) {
  const handler = Buffer.alloc(12);
  handler.write('soun', 8, 'ascii');
  const mdhd = Buffer.alloc(24);
  const [a, b, c] = [...language].map(letter => letter.charCodeAt(0) - 0x60);
  mdhd.writeUInt16BE((a << 10) | (b << 5) | c, 20);
  return box('trak', box('mdia', Buffer.concat([box('hdlr', handler), box('mdhd', mdhd)])));
}
function fixtureMp4(...languages) {
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom')),
    box('moov', Buffer.concat(languages.map(audioTrack))),
    box('mdat', Buffer.alloc(16)),
  ]);
}

// MP4 previously returned a language only when exactly one audio track existed.
// Every explicitly tagged track is now reliable evidence; a partly untagged set
// remains unknown rather than being misrepresented as a complete language list.
const multilingualMp4 = fixtureMp4('eng', 'hin');
assert.deepEqual(extractMp4AudioLanguages(multilingualMp4), ['en', 'hi']);
assert.deepEqual(extractMp4AudioEvidence(multilingualMp4), { trackCount: 2, languages: ['en', 'hi'] });
assert.deepEqual(await extractMp4AudioEvidenceByRanges(multilingualMp4, multilingualMp4.length, async () => null), {
  trackCount: 2, languages: ['en', 'hi'],
});
assert.equal(extractMp4SingleAudioLanguage(multilingualMp4), null,
  'a multi-track file is not misclassified as a single-audio MP4');
assert.deepEqual(await extractMp4AudioLanguagesByRanges(multilingualMp4, multilingualMp4.length, async () => null), ['en', 'hi']);
assert.equal(extractMp4SingleAudioLanguage(fixtureMp4('eng')), 'en');
assert.deepEqual(extractMp4AudioLanguages(fixtureMp4('eng', 'und')), [],
  'a known track is not presented as the complete audio set when another track is untagged');

const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/fixture.mp4');
    return new Response(multilingualMp4, {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-range': `bytes 0-${multilingualMp4.length - 1}/${multilingualMp4.length}`,
      },
    });
  };
  const candidate = {
    key: 'mp4-multilingual',
    url: 'https://cdn.fixture.example/fixture.mp4',
    type: 'mp4',
    quality: 'auto',
    rank: 0,
    probeMp4Audio: true,
    audioLabel: 'Multi-Audio',
  };
  const probed = await verifyAndFilterCandidatesDetailed([candidate], AbortSignal.timeout(2500));
  const checked = probed.candidates[0];
  assert.deepEqual(candidateEvidence(checked)?.discoveredAudioLangs, ['en', 'hi']);
  const selected = selectPlaybackCandidates([
    { adapter: { id: 'source-3', label: 'Source 3' }, candidate: checked },
  ], 'hi');
  assert.equal(selected[0].candidate.multiAudio, true);
  assert.deepEqual(selected[0].candidate.availableAudioLangs, ['en', 'hi']);
  const registry = new SourceRegistry(loadBackendConfig({ ELFURA_SECRET: 'source3-language-recovery', OPENSUBTITLES_ENABLED: '0' }));
  const sealed = registry.sealCandidate({ id: 'source-3', label: 'Source 3' }, selected[0].candidate, 1, new Map(), '/api/v1/stream');
  assert.equal(sealed.multiAudio, true);
  assert.deepEqual(sealed.availableAudioLangs, ['en', 'hi']);
} finally {
  globalThis.fetch = originalFetch;
}

// A real Nxsha edge can refuse the bare manifest but return its HLS master
// with the provider site's Referer. Liveness must learn those actual track
// languages and carry the successful header into the child-playlist checks.
const nxshaReferer = 'https://nxsha.fixture/';
const nxshaMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio-en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="ja",URI="audio-ja.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="aud"',
  'video.m3u8',
  '',
].join('\n');
const nxshaProbeCalls = [];
try {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const referer = new Headers(init.headers).get('referer');
    nxshaProbeCalls.push({ path: url.pathname, referer });
    if (url.pathname === '/nxsha/master.m3u8') {
      return referer === nxshaReferer
        ? new Response(nxshaMaster, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
        : new Response('forbidden', { status: 403 });
    }
    if (url.pathname === '/nxsha/video.m3u8' || url.pathname === '/nxsha/audio-en.m3u8') {
      assert.equal(referer, nxshaReferer, 'liveness child checks inherit the successful Referer');
      return new Response('#EXTM3U\n#EXTINF:4,\nsegment.ts\n#EXT-X-ENDLIST\n', {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    throw new Error(`Unexpected Nxsha liveness request ${url.pathname}`);
  };
  const nxshaCandidate = {
    key: 'nxsha-referer-multiaudio',
    url: 'https://cdn.nxsha-fixture.example/nxsha/master.m3u8',
    type: 'hls',
    quality: 'auto',
    rank: 0,
    fallbackReferer: nxshaReferer,
  };
  const nxshaProbe = await verifyAndFilterCandidatesDetailed([nxshaCandidate], AbortSignal.timeout(2500));
  assert(nxshaProbe.probedAlive.has(nxshaCandidate.url));
  const nxshaChecked = nxshaProbe.candidates[0];
  assert.deepEqual(candidateEvidence(nxshaChecked)?.discoveredAudioLangs, ['en', 'ja']);
  assert.equal(nxshaProbeCalls[0].path, '/nxsha/master.m3u8');
  assert.equal(nxshaProbeCalls[0].referer, null, 'the first liveness request uses the row headers');
  assert.equal(nxshaProbeCalls[1].path, '/nxsha/master.m3u8');
  assert.equal(nxshaProbeCalls[1].referer, nxshaReferer, 'the 403 retry uses the provider-site Referer');
  assert(nxshaProbeCalls.some(call => call.path === '/nxsha/audio-en.m3u8' && call.referer === nxshaReferer));
} finally {
  globalThis.fetch = originalFetch;
}

// Put moov after a 72 KiB mdat so the initial 64 KiB probe cannot see it.
// Exercise both the bounded parser directly and the liveness probe's real
// Range-header/Content-Range validation path.
const rangedMp4 = Buffer.concat([
  box('ftyp', Buffer.from('isom\0\0\0\0isom')),
  box('mdat', Buffer.alloc(72 * 1024)),
  box('moov', Buffer.concat([audioTrack('eng'), audioTrack('hin')])),
]);
const rangedHead = rangedMp4.subarray(0, 64 * 1024);
assert.deepEqual(extractMp4AudioLanguages(rangedHead), [], 'the head range alone does not contain moov');
const directRangeReads = [];
assert.deepEqual(await extractMp4AudioLanguagesByRanges(
  rangedHead,
  rangedMp4.length,
  async (offset, length) => {
    directRangeReads.push([offset, length]);
    return rangedMp4.subarray(offset, offset + length);
  },
), ['en', 'hi']);
assert(directRangeReads.length > 0, 'the bounded range parser fetched metadata outside the initial head');

const rangeFetches = [];
try {
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/range.mp4');
    const range = new Headers(init?.headers).get('range');
    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    assert(match, 'MP4 probe and metadata reads use explicit byte ranges');
    const start = Number(match[1]);
    const end = Number(match[2]);
    rangeFetches.push([start, end]);
    return new Response(rangedMp4.subarray(start, end + 1), {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-range': `bytes ${start}-${end}/${rangedMp4.length}`,
      },
    });
  };
  const rangeCandidate = {
    key: 'mp4-range-multilingual',
    url: 'https://cdn.fixture.example/range.mp4',
    type: 'mp4',
    quality: 'auto',
    rank: 0,
    probeMp4Audio: true,
  };
  const rangedProbe = await verifyAndFilterCandidatesDetailed([rangeCandidate], AbortSignal.timeout(2500));
  assert.deepEqual(candidateEvidence(rangedProbe.candidates[0])?.discoveredAudioLangs, ['en', 'hi']);
  assert(rangeFetches.length > 1, 'the liveness probe made a bounded metadata range request beyond the initial 64 KiB');
  assert.deepEqual(rangeFetches[0], [0, 65535]);
} finally {
  globalThis.fetch = originalFetch;
}

// Simulate the 84-candidate breadth pass. The one explicit Multi-Audio claim is
// deliberately after its adapter's 16-row share; it must be pulled into probing,
// and manifest evidence must survive through the final sealed playback list.
const mediaMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hin",DEFAULT=YES,URI="audio-hi.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="eng",URI="audio-en.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="audio"',
  'video.m3u8',
].join('\n');
const makeCandidate = (id, type = 'mp4', more = {}) => ({
  key: id,
  url: `https://bulk.fixture.example/${id}.${type === 'hls' ? 'm3u8' : 'mp4'}`,
  type,
  quality: 'auto',
  rank: 0,
  ...(type === 'mp4' ? {} : {}),
  ...more,
});
const sourceAdapter = (id, candidates, traits = []) => ({
  id,
  label: `Source ${id.slice(-1)}`,
  traits,
  enabled: () => true,
  async resolve() { return { candidates }; },
});
const bulkSources = ['source-1', 'source-2', 'source-4', 'source-5'].map(id => sourceAdapter(
  id,
  Array.from({ length: 20 }, (_, index) => makeCandidate(`${id}-${index}`)),
  id === 'source-5' ? ['animeEpisode'] : [],
));
const nxshaRows = [
  ...Array.from({ length: 20 }, (_, index) => makeCandidate(`source-3-${index}`)),
  makeCandidate('source-3-multi-claim', 'hls', { audioLabel: 'Multi-Audio' }),
];
const nxshaAdapter = sourceAdapter('source-3', nxshaRows);
const cfg = loadBackendConfig({
  ELFURA_SECRET: 'source3-first-wave-recovery',
  TMDB_API_BASE: 'http://localhost:42424',
  OPENSUBTITLES_ENABLED: '0',
});
const registry = new SourceRegistry(cfg);
registry.adapters = [bulkSources[0], bulkSources[1], nxshaAdapter, bulkSources[2], bulkSources[3]];
try {
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.hostname === 'localhost') {
      return Response.json({ title: 'Fixture', original_language: 'en', genres: [{ name: 'Drama' }, { id: 18, name: 'Drama' }] });
    }
    if (url.pathname === '/source-3-multi-claim.m3u8') {
      return new Response(mediaMaster, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    }
    if (url.pathname.startsWith('/audio-') || url.pathname === '/video.m3u8') {
      return new Response('', { status: 503 });
    }
    if (url.pathname.endsWith('.mp4')) {
      return new Response(new Uint8Array(2048), {
        status: 206,
        headers: { 'content-type': 'video/mp4' },
      });
    }
    throw new Error(`unexpected fixture request ${url.pathname}`);
  };
  const payload = await registry.resolvePlayback({ type: 'movie', tmdbId: '555555' });
  const recovered = payload?.sources.find(source => source.sourceId === 'source-3' && source.fingerprint && source.multiAudio);
  assert(recovered, 'the late provider Multi-Audio row is probed inside Source 3’s first-wave breadth');
  assert.deepEqual(recovered.availableAudioLangs, ['hi', 'en']);
  assert.equal(recovered.livenessUnverified, true,
    'readable manifest labels survive a transient child-playlist response without overstating liveness');
} finally {
  globalThis.fetch = originalFetch;
}

console.log('✓ Source 3 language recovery: complete MP4 audio tracks and first-wave Multi-Audio manifest evidence reach playback without guessing.');
