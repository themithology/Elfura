// End-to-end regression coverage for unlabelled multilingual manifests across
// Sources 3–5. Provider metadata is deliberately absent: only measured HLS
// tracks may promote a candidate to Multi-Audio.
import assert from 'node:assert/strict';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { nxCandidates } from '../../dist/backend/sources/nxsha.js';
import { vidlyCandidates } from '../../dist/backend/sources/vidly.js';
import { loadBackendConfig } from '../../dist/backend/config.js';

const originalFetch = globalThis.fetch;
const multiMaster = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio-en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="hi",NAME="Hindi",URI="audio-hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="audio"',
  'video.m3u8',
].join('\n');
const singleMaster = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nvideo.m3u8\n';
const mediaPlaylist = '#EXTM3U\n#EXTINF:5,\nsegment.ts\n#EXT-X-ENDLIST\n';
const source3Rows = Array.from({ length: 40 }, (_, index) => ({
  url: `https://cdn.nxsha-fixture.example/nxsha/row-${index}/master.m3u8`,
  type: 'hls',
}));
const source3Candidates = nxCandidates({ sources: source3Rows });
assert.equal(source3Candidates.length, 40);

const source4Page = Array.from({ length: 32 }, (_, index) =>
  `<script>const manifest${index}="https://gzip.rousav.tech/vidly/row-${index}/master.m3u8";</script>`,
).join('\n');
const source4Candidates = vidlyCandidates(source4Page, 'https://vidly.pro/watch/movie/550');
assert.equal(source4Candidates.length, 32);
assert.equal(source4Candidates[31].restrictedOrigin, 'https://gzip.rousav.tech');

const source5Candidate = {
  key: 'https://anime-salt-fixture.example/animesalt/episode/master.m3u8',
  url: 'https://anime-salt-fixture.example/animesalt/episode/master.m3u8',
  type: 'hls',
  quality: 'auto',
  rank: 0,
};
const multilingualUrls = new Set([
  source3Candidates.at(-1).url,
  source4Candidates.at(-1).url,
  source5Candidate.url,
]);
const probedRoots = new Set();
const candidatesByRoot = new Map([
  ...source3Candidates.map(candidate => [candidate.url, candidate]),
  ...source4Candidates.map(candidate => [candidate.url, candidate]),
  [source5Candidate.url, source5Candidate],
]);

const config = loadBackendConfig({
  ELFURA_SECRET: 'multilingual-source-coverage-regression',
  TMDB_API_BASE: 'https://tmdb.fixture.invalid/3',
  OPENSUBTITLES_ENABLED: '0',
});
const registry = new SourceRegistry(config);
registry.adapters = [
  {
    id: 'source-3', label: 'Source 3', enabled: () => true,
    resolve: async () => ({ candidates: source3Candidates }),
  },
  {
    id: 'source-4', label: 'Source 4', enabled: () => true,
    resolve: async () => ({ candidates: source4Candidates }),
  },
  {
    id: 'source-5', label: 'Source 5', traits: ['animeEpisode'], enabled: () => true,
    resolve: async () => ({ candidates: [source5Candidate] }),
  },
];

try {
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'tmdb.fixture.invalid') {
      return Response.json({ title: 'Multilingual fixture', original_language: 'en' });
    }
    if (candidatesByRoot.has(url.href)) {
      probedRoots.add(url.href);
      return new Response(multilingualUrls.has(url.href) ? multiMaster : singleMaster, {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    if (/\/(?:video|audio-en|audio-hi)\.m3u8$/.test(url.pathname)) {
      return new Response(mediaPlaylist, {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    throw new Error(`unexpected fixture fetch ${url.href}`);
  };

  const payload = await registry.resolvePlayback({ type: 'movie', tmdbId: '550' });
  assert(payload?.sources, 'the shared resolver should return source options');
  assert.equal(probedRoots.size, 33,
    'the probe budget stays at 16 per broad adapter plus the single Source 5 candidate');
  for (const sourceId of ['source-3', 'source-4', 'source-5']) {
    const option = payload.sources.find(source => source.sourceId === sourceId && source.multiAudio === true);
    assert(option, `${sourceId}'s unlabelled multi-audio master should survive discovery and selection`);
    assert.deepEqual(option.availableAudioLangs, ['en', 'hi']);
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('✓ multilingual coverage: measured unlabelled HLS audio tracks reach Sources 3, 4, and 5');
