// Synthetic but realistic "rewrite-per-request" workload used by the Rust-port
// pipeline: `fast-anything scan/port`, and the CI replay verifier benchmark.
// Pure string/crypto work — no network, no timers, no fetch.
// Run from the repo root AFTER `npm run build:backend`:
//   node scripts/scan-hls-workload.mjs
import { rewriteHlsManifest } from '../dist/backend/relay.js';

const secret = Buffer.alloc(32, 7);
const streamPath = '/api/v1/stream';
const bigHeaders = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`X-Custom-${i}`, 'x'.repeat(40)]));
const seg = (i) => `#EXTINF:6.006,\nhttps://cdn.example.com/movie/70000/720/seg_${String(i).padStart(4, '0')}.ts`;
const child80 = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:0']
  .concat(Array.from({ length: 80 }, (_, i) => seg(i))).join('\n');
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
const childUrl = 'https://cdn.example.com/movie/70000/720/index.m3u8';
const masterUrl = 'https://cdn.example.com/movie/70000/master.m3u8';
const deadline = Date.now() + (Number(process.env.HLS_WORKLOAD_MS) || 6000);
let n = 0;
let sink = 0;
while (Date.now() < deadline) {
  sink += rewriteHlsManifest(child80, childUrl, bigHeaders, secret, streamPath).length;
  sink += rewriteHlsManifest(master, masterUrl, undefined, secret, streamPath, undefined, { forceProxy: true }).length;
  sink += rewriteHlsManifest(child80, childUrl, undefined, secret, streamPath, undefined, { restrictedOrigin: 'https://cdn.example.com', restrictedExpiry: 2000000000 }).length;
  n += 3;
}
console.log(`rewrote ${n} manifests, checksum ${sink}`);
