// End-to-end SSA/ASS rendering regression: the real libass worker must parse
// the authored script, paint pixels, honor positioning/movement, and clear by time.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer as createNetServer } from 'node:net';
import { chromium } from 'playwright-core';
import chromiumBinary, { inflate } from '@sparticuz/chromium';
import { createServer as createViteServer } from 'vite';

const ASS_FIXTURE = String.raw`[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Fredoka,32,&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,1,2,24,24,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.50,0:00:03.00,Default,,0,0,0,,{\an7\pos(80,80)\bord3\shad2\1c&H0000FF&\i1}Positioned\Nstyled
Dialogue: 1,0:00:00.50,0:00:03.00,Default,,0,0,0,,{\an5\move(320,180,500,180,0,2000)\t(0,1000,\fscx150\fscy150)\fad(100,100)}Moved and animated
Dialogue: 0,0:00:00.50,0:00:03.00,Default,,0,0,0,,{\an2\k30}Ka{\k30}raoke
Dialogue: 0,0:00:00.50,0:00:03.00,Default,,0,0,0,,{\p1\pos(520,80)\c&H00FF00&}m 0 0 l 36 0 36 24 0 24{\p0}
`;

// The Sparticuz Chromium archive carries the NSPR/NSS runtime libraries that
// are absent on some CI images. Extract them locally and expose them only to the
// child browser process so this pixel test is self-contained on Linux.
if (process.platform === 'linux') {
  const require = createRequire(import.meta.url);
  const chromiumBin = resolve(dirname(require.resolve('@sparticuz/chromium')), '../bin');
  const chromiumLibDir = join(tmpdir(), 'al2023', 'lib');
  const nsprLibrary = join(chromiumLibDir, 'libnspr4.so');
  const libraryArchive = join(chromiumBin, 'al2023.tar.br');
  if (!existsSync(nsprLibrary) && existsSync(libraryArchive)) await inflate(libraryArchive);
  if (existsSync(nsprLibrary)) {
    process.env.LD_LIBRARY_PATH = [chromiumLibDir, process.env.LD_LIBRARY_PATH]
      .filter(Boolean).join(delimiter);
  }
}
const browserExecutablePath = await chromiumBinary.executablePath();

const portProbe = createNetServer();
await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
const testPort = portProbe.address().port;
await new Promise((resolve) => portProbe.close(resolve));
process.env.ELFURA_VITE_TEST_PORT = String(testPort);

const server = await createViteServer({
  configFile: 'vite.config.ts',
  logLevel: 'error',
  server: { host: '127.0.0.1', port: testPort, strictPort: true },
});
let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  if (!address || typeof address === 'string') throw new Error('Vite did not expose a local test port');

  browser = await chromium.launch({
    executablePath: browserExecutablePath,
    args: chromiumBinary.args,
  });
  const page = await browser.newPage({ viewport: { width: 900, height: 650 } });
  const pageErrors = [];
  const pageConsoleErrors = [];
  const failedRequests = [];
  const requests = [];
  const responses = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') pageConsoleErrors.push({ text: message.text(), location: message.location() }); });
  page.on('requestfailed', (request) => failedRequests.push(`${request.url()}: ${request.failure()?.errorText ?? 'failed'}`));
  page.on('request', (request) => requests.push(new URL(request.url()).pathname));
  page.on('response', (response) => responses.push({
    path: new URL(response.url()).pathname,
    status: response.status(),
  }));
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({
    status: 200, contentType: 'text/css', body: '',
  }));
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
  // The static pop-under ships in embed.html; keep tests offline-deterministic
  // by stubbing the provider instead of letting the real network answer.
  await page.route('**qz.eringosanfract.com/**', (route) => route.fulfill({
    status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */',
  }));
  await page.goto(`http://127.0.0.1:${address.port}/embed.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__elfura?.player), null, { timeout: 20_000 });

  let result;
  try {
    result = await page.evaluate(async (script) => {
    const { AssSubtitleRenderer } = await import('/src/subs/ass-renderer.ts');
    const host = document.createElement('div');
    host.style.cssText = 'position:relative;width:640px;height:360px;overflow:hidden';
    const video = document.createElement('video');
    video.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain';
    Object.defineProperties(video, {
      videoWidth: { configurable: true, get: () => 640 },
      videoHeight: { configurable: true, get: () => 360 },
    });
    host.appendChild(video);
    document.body.appendChild(host);

    const renderer = new AssSubtitleRenderer({ host, video });
    try {
      const selected = await renderer.setTrack(script);
      if (!selected) throw new Error('ASS track was unexpectedly cancelled');
      const canvas = host.querySelector('canvas.elf-ass-canvas');
      if (!canvas || canvas.dataset.assState !== 'ready') throw new Error('libass canvas did not become ready');
      const active = renderer.active;
      const events = await new Promise((resolve, reject) => active.instance.getEvents(resolve, reject));
      const alphaBounds = () => {
        const { width, height } = canvas;
        const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
        let count = 0, minX = width, minY = height, maxX = -1, maxY = -1;
        let centerCount = 0, centerSumX = 0;
        for (let i = 3; i < pixels.length; i += 4) {
          const alpha = pixels[i];
          if (alpha === 0) continue;
          const index = (i - 3) / 4;
          const x = index % width;
          const y = Math.floor(index / width);
          count++;
          minX = Math.min(minX, x); minY = Math.min(minY, y);
          maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
          // The authored \move event is isolated in this vertical band.
          if (y >= height * 0.3 && y <= height * 0.7) {
            centerCount += alpha;
            centerSumX += x * alpha;
          }
        }
        return {
          count, minX, minY, maxX, maxY,
          movingTextCenterX: centerCount ? centerSumX / centerCount : null,
          width, height,
        };
      };
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const renderAt = async (time, accept, description) => {
        active.instance.setCurrentTime(time);
        const deadline = performance.now() + 5_000;
        let bounds;
        do {
          await delay(40);
          bounds = alphaBounds();
          if (accept(bounds)) return bounds;
        } while (performance.now() < deadline);
        throw new Error(`${description}: raster did not reach expected state (${JSON.stringify(bounds)})`);
      };

      const before = await renderAt(0.2, (bounds) => bounds.count === 0, 'pre-event blank frame');
      const early = await renderAt(0.75, (bounds) => bounds.count > 100 && bounds.movingTextCenterX !== null,
        'active positioned/moving ASS frame');
      const late = await renderAt(2.75, (bounds) => bounds.count > 100 && bounds.movingTextCenterX > early.movingTextCenterX + 70,
        'time-varying \\move output');
      const after = await renderAt(3.5, (bounds) => bounds.count === 0, 'post-event blank frame');
      const eventText = events.map((event) => event.Text ?? '').join('\n');
      return {
        eventCount: events.length,
        eventText,
        before,
        early,
        late,
        after,
        crossOriginIsolated: window.crossOriginIsolated,
      };
    } finally {
      await renderer.clear();
      renderer.destroy();
      host.remove();
    }
    }, ASS_FIXTURE);
  } catch (error) {
    console.error('ASS browser diagnostics:', JSON.stringify({ pageErrors, pageConsoleErrors, failedRequests, requests }, null, 2));
    throw error;
  }

  assert.equal(result.eventCount, 4, 'libass parses all events in the original ASS track');
  assert.match(result.eventText, /\\move/, 'the original movement override reaches libass');
  assert.match(result.eventText, /\\k30/, 'karaoke timing reaches libass');
  assert.ok(result.early.count > 100, `libass paints actual visible pixels (${result.early.count})`);
  assert.ok(result.early.minX < 180 && result.early.minY < 140,
    `ASS \\pos layout appears near its authored top-left position (${result.early.minX}, ${result.early.minY})`);
  assert.ok(result.late.movingTextCenterX > result.early.movingTextCenterX + 70,
    `ASS \\move changes raster position over time (${result.early.movingTextCenterX} → ${result.late.movingTextCenterX})`);
  assert.equal(result.before.count, 0, 'libass paints no pixels before event start');
  assert.equal(result.after.count, 0, 'libass clears pixels after event end');
  assert.equal(result.crossOriginIsolated, false, 'the renderer works without cross-origin isolation');
  assert.ok(requests.includes('/libass/subtitles-octopus-worker.js'), 'the bundled libass worker loaded');
  assert.ok(requests.includes('/libass/subtitles-octopus-worker.wasm'), 'the WebAssembly module loaded');
  const fontPath = '/src/assets/fredoka-latin-500-normal.woff';
  assert.ok(requests.includes(fontPath), 'libass requested the bundled Fredoka Medium font');
  assert.ok(responses.some((response) => response.path === fontPath && response.status === 200),
    'the libass worker received the Fredoka Medium WOFF successfully');
  assert.deepEqual(pageErrors, [], `browser runtime errors: ${pageErrors.join('; ')}`);
  assert.deepEqual(pageConsoleErrors, [], `browser console errors: ${JSON.stringify(pageConsoleErrors)}`);
  console.log('ASS browser: libass paints positioned, animated, time-bounded ASS output without COI');
} finally {
  await browser?.close();
  await server.close();
}
