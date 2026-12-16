// Reproduce the real deployment, using default player settings (not isolated adapters).
// Never print tokens, query strings, raw media URLs, or provider headers.
import { appendFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
const base = (process.env.AUDIT_BASE || 'https://embed.theogpiratebot.online').replace(/\/+$/, '');
const clean = (v) => String(v).replace(/[\r\n]+/g, ' ');
const notice = (title, msg) => console.log(`::notice title=${clean(title)}::${clean(msg).slice(0, 900)}`);
const errNote = (step, err) => console.log(`::error title=Probe::step=${clean(step)} ${clean(String(err?.name ?? 'Error'))}`);
process.on('uncaughtException', (e) => { errNote('uncaught', e); process.exitCode = 1; });
process.on('unhandledRejection', (e) => { errNote('unhandled', e); process.exitCode = 1; });

const test = { path: process.env.TEST_PATH || 'movie/807', query: process.env.TEST_QUERY || '' };
const query = new URLSearchParams(test.query.replace(/^\?/, ''));
const report = {
  base,
  path: test.path,
  requestedLanguage: query.get('lang') || null,
  playbackRequests: [],
  snapshots: [],
  events: [],
  errors: [],
};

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
  await page.route('https://4xfreedom.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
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
    if (x.pathname.startsWith('/api/v1/stream')) return { host: x.hostname, path: '/api/v1/stream' };
    if (x.pathname.startsWith('/api/v1/playback')) return { host: x.hostname, path: '/api/v1/playback' };
    if (x.pathname.startsWith('/api/')) return { host: x.hostname, path: '/api/[other]' };
    if (x.pathname.startsWith('/assets/')) return { host: x.hostname, path: '/assets/[asset]' };
    if (x.pathname.startsWith('/lib/')) return { host: x.hostname, path: '/lib/[asset]' };
    return { host: 'media', path: 'media-request' };
  } catch { return { host: 'invalid', path: 'invalid' }; }
}
page.on('request', (r) => {
  const u = target(r.url());
  if (u.path === '/api/v1/playback') {
    try {
      const requestUrl = new URL(r.url());
      report.playbackRequests.push({
        language: requestUrl.searchParams.get('lang') || null,
        type: requestUrl.searchParams.get('type') || requestUrl.searchParams.get('mediaType') || null,
        tmdb: requestUrl.searchParams.get('tmdb') || requestUrl.searchParams.get('tmdbId') || null,
        season: requestUrl.searchParams.get('s') || requestUrl.searchParams.get('season') || null,
        episode: requestUrl.searchParams.get('e') || requestUrl.searchParams.get('episode') || null,
      });
    } catch {}
  }
});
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
page.on('pageerror', (e) => events.push({ kind: 'pageerror', error: e.name }));

async function browserSnapshot() {
  return page.evaluate((expectedSourceIds) => {
    const p = window.__elfura?.player;
    const video = p?.video;
    if (!p || !video) return null;
    const summarize = (source) => source ? {
      id: source.id || null,
      sourceId: source.sourceId || null,
      label: String(source.label || '').slice(0, 80),
      type: source.type || null,
      quality: source.quality || 'auto',
      qualityOptions: Number.isFinite(source.qualityOptions) ? source.qualityOptions : null,
      qualityLadder: Array.isArray(source.qualityLadder) ? source.qualityLadder.slice(0, 12) : [],
      audioLang: source.audioLang || null,
      availableAudioLangs: Array.isArray(source.availableAudioLangs) ? source.availableAudioLangs.slice(0, 8) : [],
      reportedAudioLangs: Array.isArray(source.reportedAudioLangs) ? source.reportedAudioLangs.slice(0, 8) : [],
      multiAudio: source.multiAudio === true,
      livenessUnverified: source.livenessUnverified === true,
    } : null;
    const sources = (p.getSources?.() || []).map(summarize);
    const returnedSourceIds = [...new Set(sources.map((source) => source?.sourceId).filter(Boolean))];
    const playerAudio = Array.isArray(p.audioTracks) ? p.audioTracks.slice(0, 16).map((track) => ({
      lang: track.lang || null,
      label: String(track.label || '').slice(0, 48),
      kind: track.kind || null,
      selected: track.selected === true,
    })) : [];
    const hlsAudio = Array.isArray(p.hls?.audioTracks) ? p.hls.audioTracks.slice(0, 16).map((track, index) => ({
      lang: track.lang || null,
      label: String(track.name || track.label || '').slice(0, 48),
      selected: index === p.hls.audioTrack,
    })) : [];
    const state = p.getState?.() || {};
    const quality = video.getVideoPlaybackQuality?.();
    return {
      playback: {
        timeSec: Number(video.currentTime.toFixed(2)),
        durationSec: Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : null,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        readyState: video.readyState,
        frames: quality?.totalVideoFrames ?? 0,
        paused: video.paused,
        error: video.error?.code ?? null,
      },
      engine: p.engineKind ?? p.engine ?? null,
      currentSource: summarize(p.currentSource),
      selectedAudioLanguage: state.audioLang || p.currentAudio?.lang || null,
      playerAudioTracks: playerAudio,
      hlsAudioTracks: hlsAudio,
      sources,
      returnedSourceIds,
      notReturnedSourceIds: expectedSourceIds.filter((id) => !returnedSourceIds.includes(id)),
      pendingSourceIds: Array.isArray(p.pendingSourceGroups) ? [...p.pendingSourceGroups] : [],
      failedSourceIds: p.failedSourceIds instanceof Set ? [...p.failedSourceIds].slice(0, 16) : [],
    };
  }, ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6']);
}

let step = 'open';
try {
  await page.goto(`${base}/embed/${test.path}${test.query}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  notice('Probe', `phase=navigated path=${test.path}`);
  await page.waitForFunction(() => !!window.__elfura?.player, null, { timeout: 15000 });
  notice('Probe', 'phase=player-up');
  const caps = await page.evaluate(() => {
    try {
      if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported) return 'no-mse';
      const t = (s) => MediaSource.isTypeSupported(s);
      return {
        avc640028: t('video/mp4; codecs="avc1.640028"'),
        avc420028: t('video/mp4; codecs="avc1.420028"'),
        hev1: t('video/mp4; codecs="hev1.1.6.L153.B0"'),
        hvc1: t('video/mp4; codecs="hvc1.2.4.L153.B0"'),
        av01: t('video/mp4; codecs="av01.0.08M.08"'),
        aacLc: t('audio/mp4; codecs="mp4a.40.2"'),
        aacLcAvc: t('video/mp4; codecs="avc1.640028,mp4a.40.2"'),
        opus: t('audio/mp4; codecs="opus"'),
      };
    } catch (e) { return 'mse-error'; }
  });
  notice('Probe', `mse-caps ${JSON.stringify(caps)}`);
  await page.evaluate(() => {
    const p = window.__elfura.player;
    window.__engineFailures = [];
    try {
      const orig = p.reportSourceFailure.bind(p);
      p.reportSourceFailure = (engine, code) => {
        window.__engineFailures.push({ engine, code: String(code).slice(0, 60) });
        return orig(engine, code);
      };
      window.__engineHook = 'ok';
    } catch (e) { window.__engineHook = 'wrap-failed'; }
  });
  notice('Probe', `engine-hook ${await page.evaluate(() => window.__engineHook)}`);
  await page.waitForTimeout(8000);

  const before = await browserSnapshot();
  report.snapshots.push({ phase: 'before-play', snapshot: before });
  notice('Probe', `before ${JSON.stringify(before)}`);

  step = 'play';
  await page.evaluate(() => { const p = window.__elfura.player; p.video.muted = true; void p.play(); return 'requested'; });
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(10000);
    const snap = await page.evaluate(() => { const p = window.__elfura.player, v = p.video; return { time: v.currentTime, ready: v.readyState, network: v.networkState, vError: v.error?.code, source: p.currentSource?.id, sourceGroup: p.currentSource?.sourceId, failed: [...p.failedSourceIds], watchdog: !!p.startupWatchdogTimer, loading: document.querySelector('.elf-loading-screen')?.dataset.visible, unavailable: document.querySelector('.elf-unavailable-screen')?.dataset.visible, eng: (window.__engineFailures || []).length }; });
    if (i % 2 === 0) notice('Probe', `poll=${i} ${JSON.stringify(snap).slice(0, 800)}`);
  }
  const after = await browserSnapshot();
  report.snapshots.push({ phase: 'after-play', snapshot: after });
  notice('Probe', `after ${JSON.stringify(after)}`);
  const engineFailures = await page.evaluate(() => (window.__engineFailures || []).slice(0, 14));
  notice('Probe', `engine-failures ${JSON.stringify(engineFailures)}`);
  await Promise.race([Promise.allSettled(pending), new Promise(r => setTimeout(r, 3000))]);
  const streamErrors = events.filter(e => e.path === '/api/v1/stream' && (e.status >= 400 || e.kind === 'failed')).slice(0, 12);
  notice('Probe', `stream-errors=${JSON.stringify(streamErrors).slice(0, 850)}`);
  notice('Probe', 'phase=done');
} catch (e) {
  errNote(step, e);
  report.errors.push({ step, error: String(e?.name ?? 'Error') });
  errNote('events', { name: `count=${events.length}` });
}
try { await page.close(); } catch {}
try { await browser.close(); } catch {}

report.events = events.slice(-200).map((event) => ({
  kind: event.kind,
  ...(event.host ? { host: event.host } : {}),
  ...(event.path ? { path: event.path } : {}),
  ...(Number.isFinite(event.status) ? { status: event.status } : {}),
  ...(event.error ? { error: String(event.error).slice(0, 80) } : {}),
  ...(event.body ? { body: event.body } : {}),
}));
const beforeSnapshot = report.snapshots.find((row) => row.phase === 'before-play')?.snapshot;
const afterSnapshot = report.snapshots.find((row) => row.phase === 'after-play')?.snapshot;
report.result = {
  selectedSource: afterSnapshot?.currentSource || beforeSnapshot?.currentSource || null,
  selectedAudioLanguage: afterSnapshot?.selectedAudioLanguage || beforeSnapshot?.selectedAudioLanguage || null,
  sourceIds: afterSnapshot?.returnedSourceIds || beforeSnapshot?.returnedSourceIds || [],
  notReturnedSourceIds: afterSnapshot?.notReturnedSourceIds || beforeSnapshot?.notReturnedSourceIds || [],
  pendingSourceIds: afterSnapshot?.pendingSourceIds || beforeSnapshot?.pendingSourceIds || [],
  playbackAdvanced: Number(afterSnapshot?.playback?.timeSec || 0) > Number(beforeSnapshot?.playback?.timeSec || 0),
  videoFrames: afterSnapshot?.playback?.frames ?? beforeSnapshot?.playback?.frames ?? 0,
};
const summaryLine = `requestedLang=${report.requestedLanguage || '(none)'} forwarded=${report.playbackRequests.map((row) => row.language || '(none)').join(',') || 'no playback request'} selected=${report.result.selectedSource?.sourceId || 'none'} audio=${report.result.selectedAudioLanguage || 'unknown'} sourceIds=${report.result.sourceIds.join(',') || 'none'} notReturned=${report.result.notReturnedSourceIds.join(',') || 'none'} pending=${report.result.pendingSourceIds.join(',') || 'none'} playbackAdvanced=${report.result.playbackAdvanced} frames=${report.result.videoFrames}`;
notice('ProbeSummary', summaryLine);
if (process.env.AUDIT_REPORT_PATH) {
  await writeFile(process.env.AUDIT_REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, [
    `## Live player audit — ${test.path}`,
    '',
    `- Requested URL language: ${report.requestedLanguage || '(none)'}`,
    `- Playback request language: ${report.playbackRequests.map((row) => row.language || '(none)').join(', ') || 'not observed'}`,
    `- Selected source: ${report.result.selectedSource?.sourceId || 'none'}`,
    `- Selected audio: ${report.result.selectedAudioLanguage || 'unknown'}`,
    `- Sources returned: ${report.result.sourceIds.join(', ') || 'none'}`,
    `- Sources not returned at final snapshot: ${report.result.notReturnedSourceIds.join(', ') || 'none'}`,
    `- Sources pending at final snapshot: ${report.result.pendingSourceIds.join(', ') || 'none'}`,
    `- Playback advanced: ${report.result.playbackAdvanced}; decoded frames: ${report.result.videoFrames}`,
    '',
  ].join('\n'), 'utf8');
}
