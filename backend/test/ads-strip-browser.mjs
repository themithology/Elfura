import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { chromium } from 'playwright-core';
import chromiumBinary, { inflate } from '@sparticuz/chromium';

/**
 * Field-report reproduction (real browser, real cluster): marking a site
 * ad-free must strip the static pop-under WITHOUT blanking the embed.
 * Runs the actual `node cluster.js` egg entrypoint, drives the panel API,
 * then loads the embed through Chromium two ways:
 *   1. direct navigation with an embedding-page Referer, and
 *   2. inside an <iframe> on a local parent page (the partner-site shape).
 * The pop-under provider script is route-stubbed: deterministic and offline-safe.
 */

// Sparticuz Chromium runtime libs (same pattern as ass-subtitles-browser).
if (process.platform === 'linux') {
  const require = createRequire(import.meta.url);
  const chromiumBin = resolve(dirname(require.resolve('@sparticuz/chromium')), '../bin');
  const chromiumLibDir = join(tmpdir(), 'al2023', 'lib');
  const nsprLibrary = join(chromiumLibDir, 'libnspr4.so');
  const libraryArchive = join(chromiumBin, 'al2023.tar.br');
  if (!existsSync(nsprLibrary) && existsSync(libraryArchive)) await inflate(libraryArchive);
  if (existsSync(nsprLibrary)) {
    process.env.LD_LIBRARY_PATH = [chromiumLibDir, process.env.LD_LIBRARY_PATH]
      .filter(Boolean)
      .join(delimiter);
  }
}
const browserExecutablePath = await chromiumBinary.executablePath();

const probePort = () =>
  new Promise((res) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

const appPort = await probePort();
const parentPort = await probePort();
const dataDir = join(tmpdir(), `elfura-ads-browser-${process.pid}`);

const cluster = spawn(process.execPath, ['cluster.js'], {
  cwd: resolve(dirname(createRequire(import.meta.url).resolve('../../package.json'))),
  env: {
    ...process.env,
    PORT: String(appPort),
    HOST: '127.0.0.1',
    ELFURA_SECRET: 'ads-browser-secret',
    ALLOWED_ORIGINS: '*',
    ROXY_DATA_DIR: dataDir,
    OPENSUBTITLES_ENABLED: '0',
    ELFURA_SELF_TEST: '0',
    TMDB_API_BASE: 'https://tmdb.fake',
    TMDB_API_KEY: 'x',
    ELFURA_MEMORY_FLAGS_APPLIED: '1',
    ELFURA_SUPERVISE: '0',
    ELFURA_RESOLVER_AUTOSTART: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
});
let clusterLog = '';
cluster.stdout.on('data', (d) => { clusterLog += d; });
cluster.stderr.on('data', (d) => { clusterLog += d; });

const base = `http://127.0.0.1:${appPort}`;
const embedUrl = `${base}/embed/movie/550`;
let browser;
let parent;

try {
  // Wait for the cluster to serve.
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try {
      const r = await fetch(`${base}/`, { signal: AbortSignal.timeout(1000) });
      up = r.status === 200;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  assert.ok(up, `cluster did not come up:\n${clusterLog.slice(-2000)}`);

  // Panel login + helpers (same API the Roxy page uses).
  const login = await fetch(`${base}/roxy/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Host: `127.0.0.1:${appPort}` },
    body: JSON.stringify({ password: 'ads-browser-secret' }),
  });
  assert.equal(login.status, 200, 'panel login works');
  const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
  const setAdFree = (site, adFree) =>
    fetch(`${base}/roxy/api/ads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Host: `127.0.0.1:${appPort}`, Cookie: cookie },
      body: JSON.stringify({ site, adFree }),
    }).then((r) => r.json());

  // Parent page = the embedding partner site (its origin becomes the Referer
  // of the iframe request, exactly like the field report).
  parent = createHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><head><title>partner</title></head><body>` +
      `<h1>partner page</h1>` +
      `<iframe id="player" src="${embedUrl}" style="width:640px;height:360px;border:0"></iframe>` +
      `</body></html>`,
    );
  });
  await new Promise((r) => parent.listen(parentPort, '127.0.0.1', r));
  const parentUrl = `http://127.0.0.1:${parentPort}/`;

  browser = await chromium.launch({
    executablePath: browserExecutablePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  // Deterministic: stub the provider instead of letting CI hit the ad network.
  await page.route('https://4xfreedom.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
  await page.route('https://fonts.googleapis.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());

  const assertNotBlank = async (frameHandle, label) => {
    const state = await frameHandle.evaluate(() => ({
      boot: Boolean(window.__ELFURA_BOOT__),
      htmlLen: document.documentElement.outerHTML.length,
      bodyKids: document.body ? document.body.childElementCount : 0,
      hasHtml: !!document.querySelector('html'),
    }));
    assert.ok(state.hasHtml, `${label}: document has no <html>`);
    assert.ok(state.boot, `${label}: boot script did not execute (window.__ELFURA_BOOT__ missing)`);
    assert.ok(state.htmlLen > 1000, `${label}: document suspiciously small (${state.htmlLen} bytes)`);
    assert.ok(state.bodyKids > 0, `${label}: body is empty — page would render blank`);
    return state;
  };

  // ── 1. direct navigation, ads ON (site not marked yet) ──────────────────
  const onResp = await page.goto(embedUrl, { referer: 'https://partner.test/watch', waitUntil: 'domcontentloaded' });
  assert.equal(onResp.status(), 200, 'ads-on embed responds 200');
  let content = await page.content();
  assert.ok(content.includes('4xfreedom.com/1/120bbfb2641cdab678b85c4203ea372b'), 'ads-on embed carries the static tag');
  await assertNotBlank(page, 'ads-on direct');

  // ── 2. mark the site ad-free, reload — must strip, must NOT blank ───────
  const marked = await setAdFree('partner.test', true);
  assert.equal(marked.ok, true, 'panel accepted the ad-free mark');
  const offResp = await page.goto(embedUrl, { referer: 'https://partner.test/watch', waitUntil: 'domcontentloaded' });
  assert.equal(offResp.status(), 200, 'ads-off embed responds 200');
  content = await page.content();
  assert.ok(!content.includes('4xfreedom.com/1/120bbfb2641cdab678b85c4203ea372b'), 'ad-free site gets no tag');
  await assertNotBlank(page, 'ads-off direct');

  // ── 3. iframe flow (the field-report shape), ads OFF ────────────────────
  await setAdFree('127.0.0.1', true); // the parent page's host IS the referrer
  await page.goto(parentUrl, { waitUntil: 'domcontentloaded' });
  const frame = page.frameLocator('#player');
  await frame.locator('body').waitFor({ state: 'attached', timeout: 15_000 });
  const iframeFrame = page.frames().find((f) => f.url().includes('/embed/'));
  assert.ok(iframeFrame, 'iframe navigated to the embed');
  const iframeState = await assertNotBlank(iframeFrame, 'iframe ads-off');
  const iframeHtml = await iframeFrame.content();
  assert.ok(!iframeHtml.includes('4xfreedom.com/1/120bbfb2641cdab678b85c4203ea372b'), 'iframe on ad-free site gets no tag');

  // ── 4. unmark → same iframe shows the tag again (control) ───────────────
  await setAdFree('127.0.0.1', false);
  await page.goto(parentUrl, { waitUntil: 'domcontentloaded' });
  await page.frameLocator('#player').locator('body').waitFor({ state: 'attached', timeout: 15_000 });
  const onFrame = page.frames().find((f) => f.url().includes('/embed/'));
  assert.ok(onFrame, 'iframe navigated again');
  const onHtml = await onFrame.content();
  assert.ok(onHtml.includes('4xfreedom.com/1/120bbfb2641cdab678b85c4203ea372b'), 'unmarked site gets the tag back');
  await assertNotBlank(onFrame, 'iframe ads-on');

  await setAdFree('partner.test', false); // restore

  assert.deepEqual(pageErrors, [], `uncaught page errors: ${JSON.stringify(pageErrors)}`);
  console.log('✓ ads strip browser: ad-free strips the tag in direct + iframe loads without blanking the player');
  console.log(`  (iframe ads-off state: ${JSON.stringify(iframeState)})`);
} finally {
  try { await browser?.close(); } catch { /* already closed */ }
  try { parent?.close(); } catch { /* already closed */ }
  try { if (cluster.pid) process.kill(-cluster.pid, 'SIGTERM'); } catch { /* already gone */ }
  try { cluster.kill('SIGTERM'); } catch { /* already gone */ }
}
