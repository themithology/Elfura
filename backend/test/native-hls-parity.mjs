// Parity: TypeScript HLS manifest core vs the optional native (Rust) accelerator.
//
// Tickets contain a random 12-byte IV, so byte equality of outputs is not
// attainable. Instead every `?t=<ticket>` in both outputs is OPENED with the
// shared test secret and replaced by its canonicalized payload (sorted keys,
// `exp` dropped) before comparing. Non-ticket bytes must match exactly; an
// unopenable ticket fails via the <INVALID> marker.
//
// Modes:
//   default (no binary present) — refactor self-check: TS core vs TS wrapper
//   ELFURA_FAST_NATIVE=path.node — additionally cross-check TS core vs Rust core
//   node_modules/@elfura/fast-relay present — the wrapper dispatches to Rust,
//                                            and this test cross-checks as above
//
// CI sets ELFURA_FAST_NATIVE and requires this to pass. Locally the native
// half is skipped and the run still exercises the full TS path.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  rewriteHlsManifest,
  rewriteHlsCore,
  prepareHlsManifestLines,
  coreOptionsFrom,
} from '../../dist/backend/relay.js';
import { openStreamTicket } from '../../dist/backend/security.js';

const require = createRequire(import.meta.url);

const secret = Buffer.alloc(32, 7);
const STREAM = '/api/v1/stream';
const nowSec = Math.floor(Date.now() / 1000);

const normalizeTickets = (text) =>
  text.replace(/([?&]t=)([A-Za-z0-9\-_%]+)/g, (m, pre, enc) => {
    let ticket;
    try {
      ticket = decodeURIComponent(enc);
    } catch {
      return `${pre}<BAD-ENC>`;
    }
    const payload = openStreamTicket(secret, ticket);
    if (!payload) return `${pre}<INVALID>`;
    if (typeof payload.exp !== 'number' || payload.exp < nowSec - 5) return `${pre}<EXPIRED>`;
    const { exp: _exp, ...rest } = payload;
    // Deep-canonicalize: key order must not matter at ANY level (h:{...} too).
    const canon = (v) => {
      if (Array.isArray(v)) return v.map(canon);
      if (v && typeof v === 'object') {
        return Object.fromEntries(
          Object.entries(v).map(([k, x]) => [k, canon(x)]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      }
      return v;
    };
    return `${pre}${JSON.stringify(canon(rest))}`;
  });

const mkCase = (name, manifestText, baseUrl, headers, hintAudioLang, options) => ({
  name, manifestText, baseUrl, headers, hintAudioLang, options,
});

const seg = (i, ext = 'ts') => `#EXTINF:6.006,\nseg_${String(i).padStart(4, '0')}.${ext}`;
const playlist80 = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:0']
  .concat(Array.from({ length: 80 }, (_, i) => seg(i)))
  .join('\n');
const master = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Hindi",LANGUAGE="hi",URI="audio/hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2"',
  '360/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',
  '720/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
  '1080/index.m3u8',
].join('\n');
const masterNoCodecs = master
  .replace(',CODECS="avc1.42c01e,mp4a.40.2"', '')
  .replace('360/index.m3u8', 'hevc-360/index.m3u8');
const withSubtitles = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs/en.vtt"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2",SUBTITLES="subs"',
  'v/index.m3u8',
].join('\n');
const audioVariants = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g1",NAME="1. Hindi [forced]",LANGUAGE="hin",URI="a/hin.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g1",NAME="2. English SDH",LANGUAGE="eng",URI="a/eng.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g1",NAME="und track",URI="a/und.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="avc1.42c01e,mp4a.40.2"',
  'v/index.m3u8',
].join('\n');
const keyAndMap = [
  '#EXTM3U',
  '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin",IV=0x0000',
  '#EXT-X-MAP:URI="init.mp4"',
  seg(0, 'm4s'),
  seg(1, 'm4s'),
].join('\n');
const crlf = master.replace(/\n/g, '\r\n');
const dupHeader = '#EXTM3U\n#EXTM3U\n#EXT-X-VERSION:3\n' + Array.from({ length: 6 }, (_, i) => seg(i)).join('\n');
const escapedRefs = '#EXTM3U\n' + ['#EXTINF:1,', '\\/media\\/seg_1.ts'].join('\n');
const bigHeaders = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`X-Custom-${String(i).padStart(2, '0')}`, 'x'.repeat(40)]));
const base = 'https://cdn.example.com/movie/70000/master.m3u8';
const rousavBase = 'https://vault.rousav.tech/anime/42/master.m3u8?api_key=secretkey123&x=1';
const hevcBase = 'https://cdn.example.com/h265/movie/master.m3u8';
const nestedQuery = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nplaylist.m3u8?type=mpegts&m=1\n#EXT-X-STREAM-INF:BANDWIDTH=2\nseg.m4s?s=1\nplain.m3u8?s=0';

const bucketFor = (u) => {
  const x = new URL(u);
  return `${x.origin.toLowerCase()}/${(x.pathname.split('/').filter(Boolean)[0] || '')}`;
};
const offloadBuckets = [bucketFor('https://cdn.example.com/movie/70000/700/seg_0001.ts')];

const cases = [
  mkCase('master basic', master, base, undefined, undefined, undefined),
  mkCase('master no-codecs (hevc base)', masterNoCodecs, hevcBase, undefined, undefined, undefined),
  mkCase('child playlist 80 segments', playlist80, 'https://cdn.example.com/movie/70000/720/index.m3u8', { Referer: 'https://referers.example/embed/' }, undefined, undefined),
  mkCase('subtitles stripped', withSubtitles, base, undefined, undefined, undefined),
  mkCase('audio naming + groups', audioVariants, base, { Referer: 'https://r.example/' }, 'hi', undefined),
  mkCase('crlf line endings', crlf, base, undefined, undefined, undefined),
  mkCase('duplicate EXTM3U', dupHeader, base, undefined, undefined, undefined),
  mkCase('escaped slash refs', escapedRefs, 'https://cdn.example.com/esc/index.m3u8', undefined, undefined, undefined),
  mkCase('key + map lines', keyAndMap, 'https://cdn.example.com/fmp4/index.m3u8', { Referer: 'https://r.example/' }, undefined, undefined),
  mkCase('rousav api_key propagation', master, rousavBase, { Referer: 'https://r.example/' }, undefined, undefined),
  mkCase('forceProxy marks child manifests fp=1', master, base, undefined, undefined, { forceProxy: true }),
  mkCase('viewer binding seals every child and prevents direct CDN offload', playlist80,
    'https://cdn.example.com/movie/70000/720/index.m3u8', { Referer: 'https://r.example/' }, undefined,
    { viewerBinding: 'V'.repeat(43), allowedOffloadBuckets: offloadBuckets, offloadRequireHttps: true }),
  mkCase('restrictedOrigin allows same origin', master, base, undefined, undefined, { restrictedOrigin: 'https://cdn.example.com' }),
  mkCase('restrictedOrigin rejects foreign origin', '#EXTM3U\n#EXTINF:6,\nhttps://evil.example.com/seg.ts\n', base, undefined, undefined, { restrictedOrigin: 'https://cdn.example.com' }),
  mkCase('offload bucket eligible (binary direct)', playlist80, 'https://cdn.example.com/movie/70000/720/index.m3u8', undefined, undefined, { allowedOffloadBuckets: offloadBuckets, offloadRequireHttps: true }),
  mkCase('offload bucket with http allowed', playlist80, 'https://cdn.example.com/movie/70000/720/index.m3u8', undefined, undefined, { allowedOffloadBuckets: offloadBuckets, offloadRequireHttps: false }),
  mkCase('empty manifest', '', base, undefined, undefined, undefined),
  mkCase('only EXTM3U', '#EXTM3U', base, undefined, undefined, undefined),
  mkCase('windows newlines child', playlist80.replace(/\n/g, '\r\n'), 'https://cdn.example.com/movie/70000/720/index.m3u8', undefined, undefined, undefined),
  mkCase('large headers force deflate ticket path', master, base, bigHeaders, undefined, undefined),
  mkCase('nested query m=1 and s= params', nestedQuery, base, undefined, undefined, undefined),
  mkCase('data uri is left alone', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="data:application/octet-stream;base64,AQID"\nseg_0.ts\n', base, undefined, undefined, undefined),
  mkCase('javascript url blocked to empty', '#EXTM3U\n#EXTINF:6,\njavascript:alert(1)\n', base, undefined, undefined, undefined),
  mkCase('mixed case scheme and host', master.toLowerCase(), 'https://CDN.EXAMPLE.COM/movie/70000/master.m3u8', undefined, undefined, undefined),
  mkCase('cross-origin headers stripped', master, 'https://other.example.com/master.m3u8', { Referer: 'https://r.example/', Cookie: 'session=abc', Authorization: 'Bearer x', 'Proxy-Authorization': 'Basic y', 'X-Api-Key': 'z', 'X-Keep': '1' }, undefined, undefined),
  mkCase('hintAudioLang single-track und gets the hint', audioVariants, base, undefined, 'en', undefined),
];

// Native module resolution: ELFURA_FAST_NATIVE wins; otherwise the wrapper
// itself picks up node_modules/@elfura/fast-relay if present.
let native = null;
const nativePath = process.env.ELFURA_FAST_NATIVE;
try {
  native = nativePath ? require(nativePath) : require('@elfura/fast-relay');
} catch {
  native = null;
}
if (process.env.ELFURA_FAST_REQUIRE === '1' || nativePath) {
  assert.ok(native, 'ELFURA_FAST_NATIVE was set but the native module did not load');
}

let failures = 0;
let compared = 0;
for (const c of cases) {
  const lines = prepareHlsManifestLines(c.manifestText, c.hintAudioLang);
  const tsCore = rewriteHlsCore(lines, c.baseUrl, c.headers, secret, STREAM, c.options).join('\n');
  const wrapper = rewriteHlsManifest(c.manifestText, c.baseUrl, c.headers, secret, STREAM, c.hintAudioLang, c.options);
  const tsNorm = normalizeTickets(tsCore);
  const wrapperNorm = normalizeTickets(wrapper);
  if (tsNorm !== wrapperNorm) {
    failures++;
    console.error(`✗ ${c.name}: TS core output differs from the wrapper`);
    continue;
  }
  if (tsNorm.includes('<INVALID>') || tsNorm.includes('<EXPIRED>') || tsNorm.includes('<BAD-ENC>')) {
    failures++;
    console.error(`✗ ${c.name}: a ticket in the TypeScript output did not open`);
    continue;
  }
  if (native && c.options?.viewerBinding && native.supportsViewerBinding?.() !== true) {
    console.log(`✓ ${c.name} (native capability absent; binding case validated on TypeScript)`);
    continue;
  }
  if (native) {
    compared++;
    const nativeOut = native.rewriteHlsCore(
      lines,
      c.baseUrl,
      c.headers ?? null,
      secret,
      STREAM,
      coreOptionsFrom(c.options),
    );
    const nativeNorm = normalizeTickets(nativeOut);
    if (nativeNorm !== tsNorm) {
      failures++;
      let i = 0;
      const lim = Math.min(nativeNorm.length, tsNorm.length);
      while (i < lim && nativeNorm[i] === tsNorm[i]) i++;
      console.error(`✗ ${c.name}: native output diverges at byte ${i}`);
      console.error(`   native: ${JSON.stringify(nativeNorm.slice(Math.max(0, i - 60), i + 120))}`);
      console.error(`   ts    : ${JSON.stringify(tsNorm.slice(Math.max(0, i - 60), i + 120))}`);
      continue;
    }
  }
  console.log(`✓ ${c.name}`);
}

if (failures) {
  console.error(`native-hls parity: ${failures} failing case(s)`);
  process.exit(1);
}
console.log(`native-hls parity: ${cases.length} cases validated${native ? ` (${compared} cross-checked against Rust)` : ' (TS fallback only; CI runs the Rust cross-check)'}`);
