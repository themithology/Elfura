// Reproduce the real deployment, using default player settings (not isolated adapters).
// Never print tokens, query strings, raw media URLs, or provider headers.
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
const base = 'https://embed.theogpiratebot.online';
const clean = (v) => String(v).replace(/[\r\n]+/g, ' ');
const notice = (title, msg) => console.log(`::notice title=${clean(title)}::${clean(msg).slice(0, 900)}`);
const errNote = (step, err) => console.log(`::error title=Probe::step=${clean(step)} ${clean(String(err?.name ?? 'Error'))}: ${clean(String(err?.message ?? err)).slice(0, 300)}`);
process.on('uncaughtException', (e) => { errNote('uncaught', e); process.exitCode = 1; });
process.on('unhandledRejection', (e) => { errNote('unhandled', e); process.exitCode = 1; });

const test = { path: process.env.TEST_PATH || 'movie/807', query: process.env.TEST_QUERY || '' };

let browser;
try {
  browser = await chromium.launch({ executablePath: await chromiumBinary.executablePath(), args: chromiumBinary.args });
  notice('Probe', 'phase=launched');
} catch (e) {
  errNote('launch', e);
  process.exit(1);
}

let page;
try {
  page = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' });
  await page.setDefaultTimeout(15000);
  notice('Probe', 'phase=newpage');
} catch (e) {
  errNote('newpage', e);
  await browser.close();
  process.exit(1);
}

const events = [];
const pending = [];
function target(u) {
  try {
    const x = new URL(u);
    return { host: x.hostname, path: x.pathname.startsWith('/api/v1/stream') ? '/api/v1/stream' : x.pathname.startsWith('/api/v1/playback') ? '/api/v1/playback' : x.pathname.startsWith('/assets/') ? '/assets/[asset]' : x.pathname };
  } catch { return { host: 'invalid', path: 'invalid' }; }
}
page.on('response', (r) => {
  const u = target(r.url());
  if (u.path.startsWith('/api/') || r.status() >= 400) {
    const event = { kind: 'response', ...u, status: r.status() };
    events.push(event);
    if (r.status() >= 400 && u.path === '/api/v1/stream') {
      pending.push(r.json().then((x) => {
        const e = String(x.error || '');
        event.body = /^(stream relay interrupted|invalid upstream manifest payload|upstream returned HTML instead of media segment|upstream responded [0-9]{3})$/.test(e) ? e : 'other';
      }).catch(() => { event.body = 'non-json'; }));
    }
  }
});
page.on('requestfailed', (r) => { const u = target(r.url()); events.push({ kind: 'failed', ...u, error: r.failure()?.errorText }); });
page.on('pageerror', (e) => events.push({ kind: 'pageerror', error: e.name, message: String(e.message ?? '').slice(0, 150) }));

let step = 'open';
try {
  await page.goto(`${base}/embed/${test.path}${test.query}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  notice('Probe', `phase=navigated path=${test.path}`);
  await page.waitForFunction(() => !!window.__elfura?.player, null, { timeout: 15000 });
  notice('Probe', 'phase=player-up');
  await page.waitForTimeout(10000);

  const before = await page.evaluate(() => { const p = window.__elfura.player, v = p.video; return { time: v.currentTime, ready: v.readyState, network: v.networkState, paused: v.paused, source: p.currentSource && { id: p.currentSource.sourceId, type: p.currentSource.type, multi: p.currentSource.multiAudio }, sources: p.getSources().map(s => ({ id: s.sourceId, type: s.type, multi: s.multiAudio, lang: s.audioLang })), error: v.error?.code, loading: document.querySelector('.elf-loading-status')?.textContent, body: document.body.innerText.slice(0, 350) }; });
  notice('Probe', `before sources=${JSON.stringify(before.sources).slice(0, 700)} source=${JSON.stringify(before.source)} err=${before.error ?? 'none'} loading=${JSON.stringify(before.loading ?? '')}`);

  step = 'play';
  await page.evaluate(() => { const p = window.__elfura.player; p.video.muted = true; void p.play(); return 'requested'; });
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(10000);
    const snap = await page.evaluate(() => { const p = window.__elfura.player, v = p.video; return { time: v.currentTime, ready: v.readyState, source: p.currentSource?.id, sourceGroup: p.currentSource?.sourceId, failed: [...p.failedSourceIds], desired: p.desiredAudioLang, probe: !!p.activeProbe, searchSeq: p.audioSearchSeq, watchdog: !!p.startupWatchdogTimer, loading: document.querySelector('.elf-loading-screen')?.dataset.visible, unavailable: document.querySelector('.elf-unavailable-screen')?.dataset.visible }; });
    notice('Probe', `poll=${i} ${JSON.stringify(snap).slice(0, 800)}`);
    const failures = events.filter(e => (e.status >= 400 || e.kind === 'failed')).slice(-8);
    notice('Probe', `errs@${i} ${JSON.stringify(failures).slice(0, 850)}`);
  }
  const after = await page.evaluate(() => { const p = window.__elfura.player, v = p.video; return { time: v.currentTime, ready: v.readyState, network: v.networkState, paused: v.paused, source: p.currentSource && { id: p.currentSource.sourceId, type: p.currentSource.type, multi: p.currentSource.multiAudio }, error: v.error?.code, loading: document.querySelector('.elf-loading-status')?.textContent, body: document.body.innerText.slice(0, 300) }; });
  notice('Probe', `after time=${after.time} ready=${after.ready} source=${JSON.stringify(after.source)} err=${after.error ?? 'none'} body=${JSON.stringify(String(after.body).slice(0, 200))}`);
  await Promise.race([Promise.allSettled(pending), new Promise(r => setTimeout(r, 3000))]);
  const streamErrors = events.filter(e => e.path === '/api/v1/stream' && (e.status >= 400 || e.kind === 'failed')).slice(0, 12);
  notice('Probe', `stream-errors=${JSON.stringify(streamErrors).slice(0, 850)}`);
  notice('Probe', 'phase=done');
} catch (e) {
  errNote(step, e);
  const tail = events.slice(-12);
  errNote('events', { name: `count=${events.length}`, message: JSON.stringify(tail).slice(0, 300) });
}
try { await page.close(); } catch {}
try { await browser.close(); } catch {}
