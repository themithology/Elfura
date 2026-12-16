// Source-ranking case study: how the current build RANKS live sources, which
// one it PICKS, and what quality it actually DECODES over time. This is the
// before/after instrument for "ranking gives the worst quality" reports.
// Never logs media URLs, tickets or headers.
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const type = process.env.TEST_TYPE || 'movie';
const id = process.env.TEST_TMDB || '807';

// Mirror of src/core/player.ts sourcePriorityTier + sourceHas4KCapability for
// display only — the authoritative order is whatever getSources() returns
// (the player's own sort). canonLang is approximated to its first subtag.
function canonLangMirror(raw) {
  const t = String(raw ?? '').trim().toLowerCase();
  if (!t || t === 'und' || t === 'unknown' || t === 'original' || t === 'default') return 'und';
  if (t === 'mul' || t === 'multi' || t === 'multi-audio') return 'mul';
  return t.split('-')[0];
}
function tierMirror(s) {
  const heights = [...new Set((s.qualityLabelsUnreliable ? [] : (s.qualityLadder ?? []))
    .filter(h => Number.isFinite(h) && h > 0))];
  const langs = [...new Set([s.audioLang, ...(s.availableAudioLangs ?? [])]
    .filter(l => typeof l === 'string').map(canonLangMirror)
    .filter(l => l !== 'und' && l !== 'mul'))];
  const fourK = s.fourKCapable === true ||
    heights.some(h => h >= 2160) ||
    /(?:^|[^a-z0-9])(?:4k|8k|uhd|2160p?|4320p?)(?:$|[^a-z0-9])/i.test(String(s.quality ?? ''));
  if (fourK) return 7;
  if (heights.length < 2) return 6;
  if (heights.length === 2 && langs.length > 1) return 0;
  if (heights.length === 3 && langs.length > 1) return 1;
  if (langs.length === 1) return 2;
  if (langs.length > 1 && heights.length === 5) return 4;
  if (langs.length > 1) return 3;
  return 5;
}
function ceiling(s) {
  const heights = (s.qualityLabelsUnreliable ? [] : (s.qualityLadder ?? [])).filter(h => Number.isFinite(h) && h > 0);
  if (heights.length) return Math.max(...heights);
  const label = String(s.quality || '').trim().toLowerCase();
  if (!label || label === 'auto') return 0;
  for (const h of [4320, 2160, 1440, 1080, 960, 720, 576, 540, 480, 360, 240]) {
    if (label.includes(String(h))) return h;
  }
  return 0;
}
function rankRow(s, index) {
  const heights = [...new Set((s.qualityLabelsUnreliable ? [] : (s.qualityLadder ?? [])).filter(h => Number.isFinite(h) && h > 0))].sort((a, b) => b - a);
  return {
    i: index,
    src: s.sourceId,
    tier: tierMirror(s),
    ladder: heights.slice(0, 6),
    ceil: ceiling(s),
    rt: s.runtimeMatch === false ? false : s.runtimeMatch === true ? true : null,
    lv: Boolean(s.livenessUnverified || s.animeUnverified),
    fourK: s.fourKCapable === true,
    multi: Boolean(s.multiAudio),
    langs: (s.availableAudioLangs ?? []).slice(0, 4),
    qUnrel: Boolean(s.qualityLabelsUnreliable),
  };
}

const cfg = loadBackendConfig();
const { server } = createBackendServer({ ...cfg, isProd: false });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let browser, page;
const started = Date.now();
try {
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
  });
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.route('https://4xfreedom.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
  const media = type === 'tv' ? `tv/${id}/1/1` : `movie/${id}`;
  await page.goto(`${base}/embed/${media}?autoplay=1&muted=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => window.__elfura?.player, null, { timeout: 15000 });

  // Capture every player event (source changes, quality, upgrades) with timestamps.
  await page.evaluate(() => {
    const p = window.__elfura.player;
    window.__caseEvents = [];
    const orig = p.emit?.bind(p);
    if (orig) {
      p.emit = (ev, data) => {
        try {
          if (typeof ev === 'string' && /source|quality|server/.test(ev)) {
            window.__caseEvents.push({ t: Math.round(performance.now()), ev, d: JSON.stringify(data ?? null).slice(0, 260) });
          }
        } catch { /* diagnostics never break playback */ }
        return orig(ev, data);
      };
    }
  });

  // Sources arrive async (first wave) — wait for the ranking to exist.
  await page.waitForFunction(() => (window.__elfura.player.getSources()?.length ?? 0) > 0, null, { timeout: 30000 });
  await page.waitForTimeout(1500); // let the first wave settle The helpers are
  // serialized into the page because tier/ceiling logic lives in module scope.
  const rankSrc = [canonLangMirror.toString(), tierMirror.toString(), ceiling.toString(), rankRow.toString()].join('\n');
  const boot = await page.evaluate((src) => {
    // eslint-disable-next-line no-new-func
    const rankRowFn = new Function(`${src}; return rankRow;`)();
    const p = window.__elfura.player;
    return {
      ranked: p.getSources().map((s, i) => rankRowFn(s, i)),
      chosenNow: p.currentSource?.sourceId ?? null,
    };
  }, rankSrc);

  // Stall/switch counters for the whole session.
  await page.evaluate(() => {
    const w = { stalls: 0, lastSrc: null, switches: 0 };
    window.__caseStudy = w;
    const p = window.__elfura.player;
    p.video.addEventListener('waiting', () => { w.stalls += 1; });
    p.video.addEventListener('playing', () => { w.lastSrc = p.currentSource?.sourceId ?? null; });
  });

  await page.evaluate(() => { const p = window.__elfura.player; p.video.muted = true; void p.play(); });

  // Timeline: dense for the first 6s (ABR ramp), then sparse to 30s.
  const t0 = Date.now();
  let firstFrameMs = null;
  const trajectory = [];
  let prevSrc = null;
  while (Date.now() - t0 < 30000) {
    const elapsed = Date.now() - t0;
    const tick = await page.evaluate(() => {
      const p = window.__elfura.player;
      const v = p.video;
      const h = p.hls;
      const st = p.getState();
      return {
        vw: v.videoWidth, vh: v.videoHeight,
        eh: st.effectiveHeight, qm: st.qualityMode,
        time: +v.currentTime.toFixed(2), ready: v.readyState, paused: v.paused,
        src: p.currentSource?.sourceId ?? null,
        bw: h ? Math.round(h.bandwidthEstimate) : null,
        lvl: h ? h.currentLevel : null,
        lvls: h ? h.levels.map(l => l.height) : [],
        qlv: (p.qualityLevels ?? []).map(q => q.height),
        stalled: document.querySelector('.elf-shell')?.dataset.buffering === 'true',
      };
    });
    if (tick && !firstFrameMs && tick.ready >= 2 && tick.vw > 0 && tick.time > 0.05) firstFrameMs = elapsed;
    if (tick && tick.src && tick.src !== prevSrc) { prevSrc = tick.src; }
    if (tick && (elapsed < 6000 ? elapsed % 400 < 120 : elapsed % 1500 < 120)) {
      trajectory.push({ t: elapsed, ...tick });
    }
    if (firstFrameMs !== null && tick && tick.time >= 12) break; // 12s of real playback is enough story
    if (tick && tick.paused && elapsed > 8000 && !firstFrameMs) break;
    await page.waitForTimeout(200);
  }

  const summary = await page.evaluate(() => {
    const p = window.__elfura.player;
    const w = window.__caseStudy;
    const h = p.hls;
    const cur = p.currentSource;
    return {
      stalls: w.stalls,
      final: {
        src: p.currentSource?.sourceId ?? null,
        vw: p.video.videoWidth, vh: p.video.videoHeight,
        eh: p.getState().effectiveHeight, qm: p.getState().qualityMode,
        bw: h ? Math.round(h.bandwidthEstimate) : null,
        lvl: h ? h.currentLevel : null,
        lvls: h ? h.levels.map(l => l.height) : [],
      },
      currentMeta: cur ? {
        ladder: cur.qualityLadder ?? null,
        qUnrel: Boolean(cur.qualityLabelsUnreliable),
        quality: String(cur.quality ?? ''),
        rt: cur.runtimeMatch ?? null,
        multi: Boolean(cur.multiAudio),
        langs: (cur.availableAudioLangs ?? []).slice(0, 4),
      } : null,
      qualityLevels: (p.qualityLevels ?? []).map(q => q.height),
      lateAttempted: Boolean(p.lateSourceUpgradeAttempted),
      events: (window.__caseEvents ?? []).slice(0, 30),
      rankedEnd: p.getSources().map((s, i) => ({ i, src: s.sourceId })),
      unavailable: document.querySelector('.elf-shell')?.dataset.unavailable === 'true',
    };
  });

  const trajectorySlim = trajectory.filter((_, i) => i % 1 === 0).slice(0, 40)
    .map(s => [s.t, s.src, s.vw, s.vh, s.eh, s.bw, s.lvl, s.ready, s.stalled ? 1 : 0]);
  console.log('::notice title=RankingCaseStudy::' + JSON.stringify({
    type, id, ok: firstFrameMs !== null && !summary.unavailable, firstFrameMs,
    chosen: boot.chosenNow,
    rankedBoot: boot.ranked.slice(0, 10),
    rankedEndOrder: summary.rankedEnd.slice(0, 10).map(r => r.src),
    final: summary.final,
    currentMeta: summary.currentMeta ? { ...summary.currentMeta, ceil: ceiling(summary.currentMeta) } : null,
    qualityLevels: summary.qualityLevels,
    lateAttempted: summary.lateAttempted,
    events: summary.events,
    stalls: summary.stalls,
    unavailable: summary.unavailable,
    // tuple: [ms, sourceId, videoW, videoH, effectiveH, bandwidthEstimate, levelIdx, readyState, buffering]
    trajectory: trajectorySlim,
    elapsedMs: Date.now() - started,
  }));
  if (firstFrameMs === null || summary.unavailable) process.exitCode = 1;
} catch (e) {
  console.log('::notice title=RankingCaseStudy::' + JSON.stringify({ type, id, ok: false, error: e.name, msg: String(e.message).slice(0, 200), elapsedMs: Date.now() - started }));
  process.exitCode = 1;
} finally {
  await browser?.close();
  await new Promise(r => server.close(r));
}
