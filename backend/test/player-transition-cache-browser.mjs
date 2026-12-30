// Verify that a segment fetched by the automatic-source prewarmer is served
// from Chromium's HTTP cache when hls.js requests it over XHR for playback.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
import ffmpeg from '@ffmpeg-installer/ffmpeg';

const temp = mkdtempSync(path.join(tmpdir(), 'elfura-transition-cache-'));
const segmentPath = path.join(temp, 'segment.ts');
execFileSync(ffmpeg.path, [
  '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10',
  '-t', '8',
  '-an',
  '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  '-f', 'mpegts', segmentPath,
]);

const playerBundle = (await build({
  entryPoints: ['src/core/player.ts'],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  external: ['hls.js', 'dashjs', '@jellyfin/libass-wasm'],
  write: false,
})).outputFiles[0].text;
const hlsModule = readFileSync('node_modules/hls.js/dist/hls.mjs');
const hlsWorker = readFileSync('node_modules/hls.js/dist/hls.worker.js');
const segment = readFileSync(segmentPath);
const requests = new Map();
const master = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-STREAM-INF:BANDWIDTH=180000,RESOLUTION=160x90',
  'video.m3u8',
].join('\n');
const media = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:8',
  '#EXTINF:8.0,',
  'segment.ts',
  '#EXT-X-ENDLIST',
].join('\n');
const html = `<!doctype html>
<html><head><meta charset="utf-8"><script type="importmap">{"imports":{"hls.js":"/hls.mjs"}}</script></head>
<body><div id="player"></div><script type="module">
  import { ElfuraPlayer } from '/player.mjs';
  import Hls from 'hls.js';
  window.__ElfuraPlayer = ElfuraPlayer;
  window.__Hls = Hls;
  window.__ready = true;
</script></body></html>`;
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const pathname = url.pathname;
  requests.set(pathname, (requests.get(pathname) ?? 0) + 1);
  const cacheHeaders = {
    'Cache-Control': 'public, max-age=3600',
    'Access-Control-Allow-Origin': '*',
  };
  if (pathname === '/') {
    res.writeHead(200, { ...cacheHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
  } else if (pathname === '/player.mjs') {
    res.writeHead(200, { ...cacheHeaders, 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': Buffer.byteLength(playerBundle) });
    res.end(playerBundle);
  } else if (pathname === '/hls.mjs') {
    res.writeHead(200, { ...cacheHeaders, 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': hlsModule.byteLength });
    res.end(hlsModule);
  } else if (pathname === '/hls.worker.js') {
    res.writeHead(200, { ...cacheHeaders, 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': hlsWorker.byteLength });
    res.end(hlsWorker);
  } else if (pathname === '/master.m3u8') {
    res.writeHead(200, { ...cacheHeaders, 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': Buffer.byteLength(master) });
    res.end(master);
  } else if (pathname === '/video.m3u8') {
    res.writeHead(200, { ...cacheHeaders, 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': Buffer.byteLength(media) });
    res.end(media);
  } else if (pathname === '/segment.ts') {
    res.writeHead(200, { ...cacheHeaders, 'Content-Type': 'video/mp2t', 'Content-Length': segment.byteLength });
    res.end(segment);
  } else {
    res.writeHead(404, { 'Cache-Control': 'no-store', 'Content-Length': 0 });
    res.end();
  }
});

let browser;
let cacheEvidence = null;
let cacheHits = [];
let errors = [];
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
  });
  // This page is a purpose-built fixture and does not load embed.html's ad tag.
  // Playwright routing disables Chromium's HTTP cache, which would invalidate
  // the behavior under test, so keep network interception entirely off here.
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  cacheHits = [];
  const requestUrls = new Map();
  cdp.on('Network.requestWillBeSent', event => requestUrls.set(event.requestId, event.request.url));
  cdp.on('Network.requestServedFromCache', event => cacheHits.push(requestUrls.get(event.requestId) ?? 'unknown'));
  errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 10_000 });
  const playbackResult = await page.evaluate(async () => {
    const Hls = window.__Hls;
    const player = new window.__ElfuraPlayer({
      root: document.querySelector('#player'),
      api: '/api/v1/playback',
      autoplay: false,
      muted: true,
    }, '');
    window.__cacheTestPlayer = player;

    let resolveFragment;
    let rejectFragment;
    let fragmentTimeout;
    const fragmentLoaded = new Promise((resolve, reject) => {
      resolveFragment = resolve;
      rejectFragment = reject;
      fragmentTimeout = setTimeout(() => reject(new Error('hls.js never loaded the warmed media fragment')), 12_000);
    });
    const originalLoadSource = Hls.prototype.loadSource;
    Hls.prototype.loadSource = function (url, ...args) {
      this.on(Hls.Events.FRAG_LOADED, (_event, data) => resolveFragment(data?.frag?.url ?? url));
      this.on(Hls.Events.ERROR, (_event, data) => {
        if (data?.fatal) rejectFragment(new Error(`hls.js fatal error: ${data.details ?? data.type ?? 'unknown'}`));
      });
      return originalLoadSource.call(this, url, ...args);
    };

    const option = {
      id: 'cache-test', sourceId: 'cache-test', type: 'hls',
      url: '/master.m3u8', quality: 'auto', audioTracks: [], subtitles: [],
    };
    try { player.video.currentTime = 0.5; } catch { /* the VOD first fragment still covers time zero */ }
    const warmed = await player.prewarmSourceSwitch(option, null);
    if (!warmed) throw new Error('prewarm did not find and cache the first playhead fragment');
    player.currentSource = option;
    await player.load(option.url, 'hls', 0.5);
    const fragmentUrl = await fragmentLoaded;
    clearTimeout(fragmentTimeout);
    player.destroy();
    return { warmed, fragmentUrl };
  });

  cacheEvidence = {
    warmed: playbackResult.warmed,
    fragmentUrl: playbackResult.fragmentUrl,
    serverRequests: Object.fromEntries(requests),
    cacheHits: [...cacheHits],
    pageErrors: [...errors],
  };
  assert.equal(playbackResult.warmed, true, 'the prewarmer must fetch the manifest, rendition, and first fragment');
  assert.match(playbackResult.fragmentUrl, /segment\.ts$/,
    `hls.js loaded an unexpected resource; evidence=${JSON.stringify(cacheEvidence)}`);
  for (const pathname of ['/master.m3u8', '/video.m3u8', '/segment.ts']) {
    assert.equal(requests.get(pathname), 1,
      `${pathname} must be fetched once total (prewarm + playback cache reuse); evidence=${JSON.stringify(cacheEvidence)}`);
  }
  assert.deepEqual(errors, [], `the browser player should not emit uncaught errors; evidence=${JSON.stringify(cacheEvidence)}`);
  console.log('✓ Chromium hls.js reused the manifest, rendition, and playhead segment fetched by the source prewarmer.');
} catch (error) {
  cacheEvidence ??= { serverRequests: Object.fromEntries(requests), cacheHits: [...cacheHits], pageErrors: [...errors] };
  const detail = error instanceof Error ? {
    name: error.name,
    message: error.message.slice(0, 1600),
    ...(error && typeof error === 'object' ? {
      actual: 'actual' in error ? error.actual : undefined,
      expected: 'expected' in error ? error.expected : undefined,
      operator: 'operator' in error ? error.operator : undefined,
    } : {}),
  } : { name: 'Error', message: 'unknown failure' };
  console.log(`::error title=TransitionCacheBrowser::${JSON.stringify({ ...detail, evidence: cacheEvidence })}`);
  throw error;
} finally {
  await browser?.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
