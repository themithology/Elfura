import assert from 'node:assert/strict';
import { diagnoseCandidatePlayback } from '../../dist/backend/sources/liveness.js';

const originalFetch = globalThis.fetch;
const calls = [];
const media = Buffer.from([0x47, 0x40, 0x00, 0x10, 0x00, 0x01, 0x02, 0x03]);

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const headers = new Headers(init.headers);
  calls.push({ path: url.pathname, range: headers.get('range'), origin: headers.get('origin') });
  if (url.pathname === '/media/master.m3u8') {
    return new Response([
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Hindi",LANGUAGE="hi",DEFAULT=YES,URI="audio-hi.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio-en.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,AUDIO="aud"',
      'video.m3u8',
      '',
    ].join('\n'), { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
  }
  if (url.pathname === '/media/video.m3u8' || url.pathname === '/media/audio-hi.m3u8' || url.pathname === '/media/audio-en.m3u8') {
    const seg = url.pathname.includes('video') ? 'video-001.ts' : `${url.pathname.includes('hi') ? 'audio-hi' : 'audio-en'}-001.ts`;
    return new Response(`#EXTM3U\n#EXTINF:4,\n${seg}\n#EXT-X-ENDLIST\n`, {
      status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
    });
  }
  if (url.pathname.endsWith('.ts')) {
    return new Response(media, {
      status: headers.has('range') ? 206 : 200,
      headers: {
        'Content-Type': 'video/mp2t',
        'Content-Range': `bytes 0-${media.length - 1}/${media.length}`,
        'Access-Control-Allow-Origin': '*',
      },
    });
  }
  throw new Error(`Unexpected diagnostic request ${url.pathname}`);
};

try {
  const result = await diagnoseCandidatePlayback({
    key: 'fixture',
    url: 'https://cdn.example.com/media/master.m3u8',
    type: 'hls',
    quality: '720p',
    multiAudio: true,
    availableAudioLangs: ['hi', 'en'],
    rank: 0,
  }, 'hybrid');

  assert.deepEqual(result.manifestLanguages, ['hi', 'en']);
  assert.deepEqual(result.manifest, { status: 'ok', kind: 'hls-master' });
  assert.equal(result.media.status, 'ok');
  assert.equal(result.media.checks, 3, 'diagnostics probes video and both listed audio segment samples');
  assert.equal(result.browserPlaybackChecked, false);
  assert.equal(result.delivery.route, 'browser-cdn-offload');
  assert.equal(result.delivery.corsOffloadPreflight, 'passed');
  assert(calls.some(call => call.path.endsWith('.ts') && call.range === 'bytes=0-1023'));
  assert(calls.some(call => call.path.endsWith('.ts') && call.origin === 'https://player.elfura.invalid'));
  assert(!JSON.stringify(result).includes('cdn.example.com'));

  // Nxsha's playback ticket retries a root manifest with the provider site's
  // Referer after a 403. Diagnostics must follow the same path and carry the
  // successful header into the exposed audio playlists and segment probes.
  const fallbackCalls = [];
  const fallbackMaster = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio-en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="ja",URI="audio-ja.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,AUDIO="aud"',
    'video.m3u8',
    '',
  ].join('\n');
  const fallbackSegment = Buffer.alloc(188 * 3);
  for (let offset = 0; offset < fallbackSegment.length; offset += 188) fallbackSegment[offset] = 0x47;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const requestHeaders = new Headers(init.headers);
    const referer = requestHeaders.get('referer');
    fallbackCalls.push({ path: url.pathname, referer, origin: requestHeaders.get('origin') });
    if (url.pathname === '/marker/master.m3u8') {
      return referer === 'https://nxsha.fixture/'
        ? new Response(fallbackMaster, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } })
        : new Response('forbidden', { status: 403 });
    }
    if (url.pathname === '/marker/video.m3u8' || url.pathname === '/marker/audio-en.m3u8' || url.pathname === '/marker/audio-ja.m3u8') {
      assert.equal(referer, 'https://nxsha.fixture/', 'child playlists inherit the successful provider-site Referer');
      const segmentName = url.pathname.includes('video') ? 'video.ts' : `${url.pathname.includes('audio-en') ? 'audio-en' : 'audio-ja'}.ts`;
      return new Response(`#EXTM3U\n#EXTINF:4,\n${segmentName}\n#EXT-X-ENDLIST\n`, {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
      });
    }
    if (url.pathname.endsWith('.ts')) {
      return new Response(fallbackSegment, {
        status: requestHeaders.has('range') ? 206 : 200,
        headers: { 'Content-Type': 'video/mp2t', 'Access-Control-Allow-Origin': '*' },
      });
    }
    throw new Error(`Unexpected fallback diagnostic request ${url.pathname}`);
  };
  const fallbackDiagnostic = await diagnoseCandidatePlayback({
    key: 'nxsha-marker-fixture',
    url: 'https://cdn-marker.example/marker/master.m3u8',
    type: 'hls',
    quality: '720p',
    headers: { 'User-Agent': 'nxsha-fixture-agent' },
    fallbackReferer: 'https://nxsha.fixture/',
    rank: 0,
  }, 'hybrid');
  assert.deepEqual(fallbackDiagnostic.manifestLanguages, ['en', 'ja']);
  assert.equal(fallbackDiagnostic.refererFallbackUsed, true);
  assert.equal(fallbackDiagnostic.manifest.status, 'ok');
  assert.equal(fallbackDiagnostic.media.status, 'ok');
  assert.equal(fallbackDiagnostic.delivery.route, 'backend-relay',
    'a successful provider-site Referer fallback keeps child requests on the relay');
  assert.equal(fallbackDiagnostic.delivery.mode, 'hybrid');
  assert.equal(fallbackCalls[0].path, '/marker/master.m3u8');
  assert.equal(fallbackCalls[0].referer, null, 'the first request uses the row headers as advertised');
  assert.equal(fallbackCalls[1].path, '/marker/master.m3u8');
  assert.equal(fallbackCalls[1].referer, 'https://nxsha.fixture/', 'only the 403 retry adds the provider-site Referer');
  assert(fallbackCalls.some(call => call.path === '/marker/audio-ja.m3u8' && call.referer === 'https://nxsha.fixture/'));
  assert(fallbackCalls.some(call => call.path.endsWith('.ts') && call.referer === 'https://nxsha.fixture/'));
  assert(!JSON.stringify(fallbackDiagnostic).includes('nxsha.fixture'), 'diagnostics do not disclose the fallback URL');

  let redirectCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    redirectCalls++;
    assert.equal(new Headers(init.headers).get('authorization'), 'secret-fixture');
    return new Response(null, { status: 302, headers: { Location: 'https://other.example/media.m3u8' } });
  };
  const redirected = await diagnoseCandidatePlayback({
    key: 'auth-redirect-fixture', url: 'https://cdn.example.com/private/master.m3u8', type: 'hls', quality: 'auto',
    headers: { Authorization: 'secret-fixture' }, rank: 0,
  }, 'hybrid');
  assert.equal(redirectCalls, 1, 'credential-bearing headers must never be sent to a redirected origin');
  assert(redirected.checks.some(step => step.status === 'blocked-auth-redirect'));
  assert(!JSON.stringify(redirected).includes('secret-fixture'));

  const mp4Calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const headers = new Headers(init.headers);
    mp4Calls.push({ path: url.pathname, range: headers.get('range') });
    return new Response(media, { status: 206, headers: { 'Content-Type': 'video/mp4' } });
  };
  const mp4 = await diagnoseCandidatePlayback({
    key: 'mp4-fixture', url: 'https://cdn.example.com/movie.mp4', type: 'mp4', quality: 'auto', rank: 0,
  }, 'full');
  assert.equal(mp4.media.status, 'ok');
  assert.equal(mp4.delivery.route, 'backend-relay');
  assert(mp4Calls.some(call => call.range === 'bytes=0-1023'));

  // A genuine 1x1 poster/error image: still rejected, and never offloaded.
  const jpegBody = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  globalThis.fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    return new Response(jpegBody, { status: headers.has('range') ? 206 : 200, headers: {
      'Content-Type': 'image/jpeg', 'Access-Control-Allow-Origin': '*',
    } });
  };
  const imageResponse = await diagnoseCandidatePlayback({
    key: 'image-fixture', url: 'https://cdn.example.com/not-a-stream.mp4', type: 'mp4', quality: 'auto', rank: 0,
  }, 'hybrid');
  assert.equal(imageResponse.media.status, 'unexpected-content-type');
  assert.equal(imageResponse.delivery.route, 'backend-relay', 'image responses must not be accepted for browser offload');
  assert(imageResponse.checks.some(step => step.status === 'unexpected-content-type' && step.contentType === 'image/jpeg'));

  // The same header over real transport bytes (some CDNs mislabel TS as JPEG):
  // the bytes decide, not the header.
  globalThis.fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    return new Response(media, { status: headers.has('range') ? 206 : 200, headers: {
      'Content-Type': 'image/jpeg', 'Access-Control-Allow-Origin': '*',
    } });
  };
  const disguised = await diagnoseCandidatePlayback({
    key: 'disguised-fixture', url: 'https://cdn.example.com/disguised.mp4', type: 'mp4', quality: 'auto', rank: 0,
  }, 'hybrid');
  assert.equal(disguised.media.status, 'ok', 'transport bytes under an image content-type are playable media');

  // PNG-wrapped transport stream (1x1 PNG carrying the TS in a `tsDa` chunk).
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, payload) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(payload.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, payload, Buffer.alloc(4)]);
  };
  const wrapped = Buffer.concat([
    PNG_SIG,
    chunk('IHDR', Buffer.alloc(13)),
    chunk('tsDa', media),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  globalThis.fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    return new Response(wrapped, { status: headers.has('range') ? 206 : 200, headers: {
      'Content-Type': 'image/png', 'Access-Control-Allow-Origin': '*',
    } });
  };
  const pngWrapped = await diagnoseCandidatePlayback({
    key: 'png-wrapped-fixture', url: 'https://cdn.example.com/wrapped.ts', type: 'mp4', quality: 'auto', rank: 0,
  }, 'hybrid');
  assert.equal(pngWrapped.media.status, 'ok', 'PNG-wrapped transport segments are playable media');
  assert(
    pngWrapped.checks.some(step => step.mediaEncoding === 'png-wrapped-ts'),
    'the diagnostic reports that the segment was PNG-wrapped',
  );

  console.log('✓ Playback diagnostics test manifests, 403 Referer fallback, child tracks, media byte-ranges, relay policy, and image rejection');
} finally {
  globalThis.fetch = originalFetch;
}
