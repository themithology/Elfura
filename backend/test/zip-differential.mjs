// Differential: serve a candidate zip's embed frontend over the LIVE production
// origin (API/media pass through to the real, currently-working backend) and
// classify the run: plays | bounded-fail (unavailable screen — correct) |
// STUCK-LOADING (the reported bug: neither playback nor an error, ever).
// Never prints URLs or tokens beyond the fixed production origin already
// present in sibling probes.
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const ZIP_REF = process.env.ZIP_REF || 'b6ce6dc';
const AD_MODE = process.env.AD_MODE || 'stub'; // stub | real
const SITE = 'https://embed.theogpiratebot.to';
const TYPE = process.env.TRACE_TYPE || 'movie';
const ID = process.env.TRACE_ID || '693134';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'zipdiff-'));
const zipPath = path.join(tmp, 'cand.zip');
writeFileSync(zipPath, execFileSync('git', ['show', `${ZIP_REF}:elfura-pterodactyl.zip`], { maxBuffer: 64 * 1024 * 1024 }));
execFileSync('unzip', ['-o', '-q', zipPath, 'dist/*', '-d', tmp]);
const distDir = path.join(tmp, 'dist');
const html = readFileSync(path.join(distDir, 'embed.html'), 'utf8');
const assetNames = new Set(readdirSync(path.join(distDir, 'assets')));

const mime = (p) => p.endsWith('.js') ? 'application/javascript'
  : p.endsWith('.css') ? 'text/css'
  : p.endsWith('.html') ? 'text/html'
  : p.endsWith('.wasm') ? 'application/wasm'
  : p.endsWith('.woff2') ? 'font/woff2'
  : p.endsWith('.map') ? 'application/json'
  : 'application/octet-stream';

const browser = await chromium.launch({
  executablePath: await chromiumBinary.executablePath(),
  args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({
  viewport: { width: 1280, height: 720 },
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
if (AD_MODE === 'stub') {
  await page.route('**qz.eringosanfract.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
}
// Candidate frontend over the production origin; everything else passes through.
await page.route(`${SITE}/embed/**`, (route) => {
  if (route.request().resourceType() === 'document') {
    return route.fulfill({ status: 200, contentType: 'text/html', body: html });
  }
  return route.fallback();
});
await page.route(`${SITE}/assets/*`, (route) => {
  const name = route.request().url().split('/assets/')[1].split('?')[0];
  if (assetNames.has(name)) {
    return route.fulfill({ status: 200, contentType: mime(name), body: readFileSync(path.join(distDir, 'assets', name)) });
  }
  return route.fallback();
});

const started = Date.now();
const consoleErrors = [];
const failedReqs = [];
page.on('pageerror', (e) => consoleErrors.push(String(e.message).slice(0, 200)));
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
page.on('requestfailed', (r) => failedReqs.push({ url: r.url().slice(0, 120), err: r.failure()?.errorText }));

const classify = async () => page.evaluate(() => {
  const p = window.__elfura?.player;
  return {
    mounted: !!p,
    time: p?.video?.currentTime ?? -1,
    ready: p?.video?.readyState ?? -1,
    source: p?.currentSource?.sourceId ?? null,
    loading: document.querySelector('.elf-loading-screen')?.dataset.visible ?? null,
    unavailable: document.querySelector('.elf-unavailable-screen')?.dataset.visible ?? null,
    shellUnavailable: document.querySelector('.elf-shell')?.dataset.unavailable ?? null,
    status: document.querySelector('.elf-loading-status')?.textContent ?? null,
  };
});

try {
  const route = TYPE === 'tv' ? `tv/${ID}/1/1` : `movie/${ID}`;
  const navStart = Date.now();
  await page.goto(`${SITE}/embed/${route}?autoplay=1&muted=1`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  const dclMs = Date.now() - navStart;
  const states = [];
  let verdict = 'STUCK-LOADING';
  for (let i = 0; i < 40; i++) {
    const s = await classify().catch(() => null);
    if (s) states.push({ ms: Date.now() - started, ...s });
    if (s?.time > 1) { verdict = 'plays'; break; }
    if (s?.unavailable === 'true' || s?.shellUnavailable === 'true') { verdict = 'bounded-fail'; break; }
    await page.waitForTimeout(2000);
  }
  console.log('::notice title=ZipDiff::' + JSON.stringify({
    zip: ZIP_REF, ad: AD_MODE, verdict, dclMs,
    first: states[0], last: states.at(-1),
    states: states.filter((s, i) => i === 0 || i === states.length - 1 || i % 6 === 0),
    consoleErrors: consoleErrors.slice(0, 6),
    failedReqs: failedReqs.slice(0, 6),
  }));
  if (verdict === 'STUCK-LOADING') process.exitCode = 1;
} catch (e) {
  console.log('::notice title=ZipDiff::' + JSON.stringify({ zip: ZIP_REF, ad: AD_MODE, error: e.name, message: String(e.message).slice(0, 200), ms: Date.now() - started, consoleErrors: consoleErrors.slice(0, 6), failedReqs: failedReqs.slice(0, 6) }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
