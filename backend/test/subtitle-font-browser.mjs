// Browser regression for subtitle font styling, resizing and safe text rendering.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const fredokaWoff2 = await readFile('node_modules/@fontsource/fredoka/files/fredoka-latin-500-normal.woff2');
const built = await build({
  stdin: {
    contents: `import {SubtitleRenderer} from './src/subs/renderer.ts';
      import {parseCues} from './src/subs/parser.ts';
      window.subtitleTest = {SubtitleRenderer, parseCues};`,
    resolveDir: process.cwd(), sourcefile: 'subtitle-font-fixture.ts', loader: 'ts',
  },
  bundle: true, write: false, format: 'iife', platform: 'browser',
});
const browser = await chromium.launch({executablePath: await chromiumBinary.executablePath(), args: chromiumBinary.args});
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });await page.route('**qz.eringosanfract.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
  await page.setContent('<div id="host" style="position:relative;width:1280px;height:720px"></div>');
  await page.addStyleTag({content: `@font-face{font-family:Fredoka;font-style:normal;font-weight:500;font-display:swap;src:url(data:font/woff2;base64,${fredokaWoff2.toString('base64')}) format('woff2')}`});
  await page.addStyleTag({content: await readFile('src/ui/styles.css', 'utf8')});
  await page.evaluate(() => document.fonts.load('500 30px Fredoka'));
  await page.addScriptTag({content: built.outputFiles[0].text});
  await page.evaluate(() => {
    const {SubtitleRenderer, parseCues} = window.subtitleTest;
    const renderer = new SubtitleRenderer({host: document.getElementById('host'), draggable: false});
    renderer.bindClock(() => 1.5);
    renderer.setCues(parseCues('1\n00:00:01,000 --> 00:00:02,500\n<font face="Trebuchet MS" size="24" color="#ff8800">Mother?!</font> plain &lt;img src=x&gt;', 'x.srt').cues);
    window.testRenderer = renderer;
  });
  const style = await page.evaluate(() => {
    const spans = [...document.querySelectorAll('.elf-sub-span')];
    const styled = getComputedStyle(spans[0]);
    const fallback = getComputedStyle(document.querySelector('.elf-sub-cue'));
    return {text: document.querySelector('.elf-sub-cue').textContent, font: styled.fontFamily,
      fallbackFont: fallback.fontFamily, fallbackWeight: fallback.fontWeight,
      fontLoaded: document.fonts.check('500 30px Fredoka'),
      size: parseFloat(styled.fontSize), color: styled.color, count: spans.length,
      imgCount: document.querySelectorAll('.elf-sub-cue img').length};
  });
  assert.equal(style.text, 'Mother?! plain <img src=x>');
  assert.equal(style.imgCount, 0, 'subtitle content is text, not executable HTML');
  assert.match(style.font, /Trebuchet MS/, 'tagged custom fonts remain supported');
  assert.match(style.fallbackFont, /Fredoka/, 'unstyled VTT/SRT text uses the Fredoka default');
  assert.equal(style.fallbackWeight, '500', 'the default is Fredoka Medium');
  assert.equal(style.fontLoaded, true, 'the bundled Fredoka font is actually available to the browser');
  assert.ok(Math.abs(style.size - 30) < 0.1, `tagged size scales with default control: ${style.size}`);
  assert.equal(style.color, 'rgb(255, 136, 0)');
  assert.ok(style.count >= 2, 'font styling does not leak onto the following text');
  await page.evaluate(() => window.testRenderer.setStyle({fontSizePct: 200, textOpacity: 0.5}));
  const updated = await page.evaluate(() => {const s=getComputedStyle(document.querySelector('.elf-sub-span'));return {size:parseFloat(s.fontSize),color:s.color};});
  assert.ok(Math.abs(updated.size - 48) < 0.1, 'viewer size control still scales tagged text');
  assert.match(updated.color, /^rgba\(255, 136, 0, 0\.5\)$/, 'viewer text opacity applies to tagged colors');
  const clockResult = await page.evaluate(async () => {
    const {SubtitleRenderer, parseCues} = window.subtitleTest;
    const video = document.createElement('video');
    let currentTime = 0;
    let paused = true;
    Object.defineProperty(video, 'currentTime', {configurable: true, get: () => currentTime});
    Object.defineProperty(video, 'paused', {configurable: true, get: () => paused});
    const nativeRaf = window.requestAnimationFrame;
    let rafCalls = 0;
    window.requestAnimationFrame = ((callback) => {
      rafCalls++;
      return nativeRaf.call(window, callback);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const playbackRenderer = new SubtitleRenderer({host, draggable: false});
    playbackRenderer.bindClock(() => currentTime, video);
    playbackRenderer.setCues(parseCues(
      '1\n00:00:00,050 --> 00:00:00,150\nTimer boundary\n\n2\n00:00:01,000 --> 00:00:02,500\nMedia event',
      'clock.srt',
    ).cues);
    const cueStates = [];
    const root = host.querySelector('.elf-sub-root');
    const observer = new MutationObserver(() => cueStates.push(root.dataset.state));
    observer.observe(root, {attributes: true, attributeFilter: ['data-state']});
    paused = false;
    video.dispatchEvent(new Event('play'));
    const startedAt = performance.now();
    const clockAdvance = window.setInterval(() => { currentTime = (performance.now() - startedAt) / 1000; }, 5);
    await new Promise(resolve => setTimeout(resolve, 320));
    const framesWhilePlaying = rafCalls;
    const boundaryTimerShowedCue = host.querySelector('.elf-sub-cue')?.textContent === 'Timer boundary'
      || cueStates.includes('showing');
    const boundaryTimerClearedCue = cueStates.includes('showing') && cueStates.includes('empty');
    window.clearInterval(clockAdvance);
    currentTime = 1;
    video.dispatchEvent(new Event('seeked'));
    const cueStarted = host.querySelector('.elf-sub-cue')?.textContent === 'Media event';
    currentTime = 2.5;
    video.dispatchEvent(new Event('seeked'));
    const cueEnded = !host.querySelector('.elf-sub-cue');
    paused = true;
    video.dispatchEvent(new Event('pause'));
    observer.disconnect();
    playbackRenderer.destroy();
    host.remove();
    window.requestAnimationFrame = nativeRaf;
    return {framesWhilePlaying, boundaryTimerShowedCue, boundaryTimerClearedCue, cueStarted, cueEnded};
  });
  assert.equal(clockResult.framesWhilePlaying, 0, 'subtitle playback does not schedule a per-frame animation loop');
  assert.equal(clockResult.boundaryTimerShowedCue, true, 'scheduled cue boundaries still start captions');
  assert.equal(clockResult.boundaryTimerClearedCue, true, 'scheduled cue boundaries still clear captions');
  assert.equal(clockResult.cueStarted, true, 'media-time updates still show a cue at its start');
  assert.equal(clockResult.cueEnded, true, 'media-time updates still clear a cue at its end');
  await page.evaluate(() => {document.getElementById('host').style.height = '360px';});
  await page.waitForFunction(() => Math.abs(parseFloat(getComputedStyle(document.querySelector('.elf-sub-span')).fontSize) - 24) < 0.1);
  console.log('subtitle browser: font styles, resize, safe text, and boundary-driven cue timing work without per-frame rAF');
} finally {
  await browser.close();
}
