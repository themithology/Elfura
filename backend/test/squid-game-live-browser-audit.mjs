// Live, real-upstream browser comparison for Squid Game S1E1.
// Runs the current branch's built player twice against the same local backend:
// no language URL preference, then ?lang=hi. Reports only safe source metadata.
import { appendFile, writeFile } from 'node:fs/promises';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const expectedSourceIds = ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6'];
const cases = [
  { name: 'no-language-preference', lang: null, query: '' },
  { name: 'hindi-url-preference', lang: 'hi', query: '?lang=hi' },
];
const report = {
  title: 'Squid Game S1E1',
  type: 'tv',
  tmdbId: '93405',
  season: 1,
  episode: 1,
  cases: [],
};
const config = loadBackendConfig();
const { server } = createBackendServer({
  ...config,
  host: '127.0.0.1',
  port: 0,
  isProd: true,
  resolveTimeoutMs: Math.max(config.resolveTimeoutMs, 18_000),
});
let browser;
let exitCode = 0;

async function snapshot(page) {
  return page.evaluate((expected) => {
    const player = window.__elfura?.player;
    const video = player?.video;
    if (!player || !video) return null;
    const summarize = (source) => source ? {
      id: source.id || null,
      sourceId: source.sourceId || null,
      label: String(source.label || '').slice(0, 80),
      type: source.type || null,
      quality: source.quality || 'auto',
      qualityOptions: Number.isFinite(source.qualityOptions) ? source.qualityOptions : null,
      qualityLadder: Array.isArray(source.qualityLadder) ? source.qualityLadder.slice(0, 12) : [],
      adaptiveLadder: Array.isArray(source.qualityLadder) && source.qualityLadder.length > 1,
      audioLang: source.audioLang || null,
      availableAudioLangs: Array.isArray(source.availableAudioLangs) ? source.availableAudioLangs.slice(0, 8) : [],
      reportedAudioLangs: Array.isArray(source.reportedAudioLangs) ? source.reportedAudioLangs.slice(0, 8) : [],
      multiAudio: source.multiAudio === true,
      measuredMultiAudio: source.multiAudio === true && Array.isArray(source.availableAudioLangs) && source.availableAudioLangs.length > 1,
      hindiAvailable: /^hi(?:-|$)/i.test(source.audioLang || '') ||
        (Array.isArray(source.availableAudioLangs) && source.availableAudioLangs.some((lang) => /^hi(?:-|$)/i.test(lang))),
      livenessUnverified: source.livenessUnverified === true,
    } : null;
    const sources = (player.getSources?.() || []).map(summarize);
    const returnedSourceIds = [...new Set(sources.map((source) => source?.sourceId).filter(Boolean))];
    const hlsTracks = Array.isArray(player.hls?.audioTracks)
      ? player.hls.audioTracks.slice(0, 16).map((track, index) => ({
          lang: track.lang || null,
          label: String(track.name || track.label || '').slice(0, 48),
          selected: index === player.hls.audioTrack,
        }))
      : [];
    const state = player.getState?.() || {};
    const videoQuality = video.getVideoPlaybackQuality?.();
    const grouped = Object.fromEntries(expected.map((id) => [id, sources.filter((source) => source?.sourceId === id)]));
    return {
      playback: {
        timeSec: Number.isFinite(video.currentTime) ? Number(video.currentTime.toFixed(2)) : null,
        durationSec: Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : null,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        readyState: video.readyState,
        frames: videoQuality?.totalVideoFrames ?? 0,
        paused: video.paused,
        error: video.error?.code ?? null,
      },
      engine: player.engineKind ?? null,
      selectedSource: summarize(player.currentSource),
      selectedAudioLanguage: state.audioLang || player.currentAudio?.lang || null,
      qualityMode: state.qualityMode || null,
      effectiveHeight: state.effectiveHeight || null,
      hlsAudioTracks: hlsTracks,
      sourceIds: returnedSourceIds,
      notReturnedSourceIds: expected.filter((id) => !returnedSourceIds.includes(id)),
      pendingSourceIds: Array.isArray(player.pendingSourceGroups) ? [...player.pendingSourceGroups] : [],
      failedSourceIds: player.failedSourceIds instanceof Set ? [...player.failedSourceIds].slice(0, 16) : [],
      sources,
      bySource: grouped,
    };
  }, expectedSourceIds);
}

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
  });

  for (const test of cases) {
    const result = {
      scenario: test.name,
      requestedLanguage: test.lang,
      playbackRequests: [],
      snapshots: [],
      errors: [],
    };
    let context;
    let page;
    try {
      context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      });
      page = await context.newPage();
      await page.route('https://4xfreedom.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
      page.on('request', (request) => {
        try {
          const url = new URL(request.url());
          if (url.pathname !== '/api/v1/playback') return;
          result.playbackRequests.push({
            language: url.searchParams.get('lang') || null,
            type: url.searchParams.get('type') || null,
            tmdbId: url.searchParams.get('tmdb') || null,
            season: url.searchParams.get('s') || null,
            episode: url.searchParams.get('e') || null,
          });
        } catch {}
      });
      page.on('response', (response) => {
        try {
          const url = new URL(response.url());
          if (url.pathname.startsWith('/api/')) result.apiResponses = [
            ...(result.apiResponses || []),
            { path: url.pathname === '/api/v1/playback' ? url.pathname : '/api/[other]', status: response.status() },
          ].slice(-40);
        } catch {}
      });
      page.on('pageerror', (error) => result.errors.push({ step: 'page', error: error.name }));

      const path = `/embed/tv/93405/1/1${test.query}`;
      await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForFunction(() => !!window.__elfura?.player, null, { timeout: 20_000 });
      try {
        await page.waitForFunction(() => (window.__elfura?.player?.getSources?.() || []).length > 0, null, { timeout: 45_000 });
      } catch (error) {
        result.errors.push({ step: 'source-resolution', error: error.name });
      }
      // Let late source waves and manifest evidence settle before taking the
      // first comparison snapshot. Adapter candidates are cached across the two
      // cases, so the language parameter is the meaningful variable.
      await page.waitForTimeout(6_000);
      result.snapshots.push({ phase: 'before-play', ...(await snapshot(page)) });

      const play = await page.evaluate(async () => {
        const video = window.__elfura?.player?.video;
        if (!video) return { accepted: false, error: 'video-missing' };
        video.muted = true;
        try {
          await video.play();
          return { accepted: true, paused: video.paused };
        } catch (error) {
          return { accepted: false, error: error instanceof Error ? error.name : 'Error' };
        }
      });
      result.playRequest = play;
      await page.waitForTimeout(18_000);
      result.snapshots.push({ phase: 'after-play', ...(await snapshot(page)) });
      result.playbackAdvanced = Number(result.snapshots[1]?.playback?.timeSec || 0) >
        Number(result.snapshots[0]?.playback?.timeSec || 0);
      const requestLanguages = result.playbackRequests.map((request) => request.language);
      result.urlLanguageForwarded = test.lang
        ? requestLanguages.includes(test.lang)
        : requestLanguages.length > 0 && requestLanguages.every((lang) => !lang);
      console.log(`[case] ${test.name}: ${JSON.stringify({
        requestedLanguage: result.requestedLanguage,
        forwardedLanguages: requestLanguages,
        selectedSource: result.snapshots[1]?.selectedSource?.sourceId || result.snapshots[0]?.selectedSource?.sourceId || null,
        selectedAudioLanguage: result.snapshots[1]?.selectedAudioLanguage || result.snapshots[0]?.selectedAudioLanguage || null,
        sourceIds: result.snapshots[1]?.sourceIds || result.snapshots[0]?.sourceIds || [],
        notReturnedSourceIds: result.snapshots[1]?.notReturnedSourceIds || result.snapshots[0]?.notReturnedSourceIds || [],
        pendingSourceIds: result.snapshots[1]?.pendingSourceIds || result.snapshots[0]?.pendingSourceIds || [],
        playbackAdvanced: result.playbackAdvanced,
      })}`);
    } catch (error) {
      result.errors.push({ step: 'browser', error: error.name });
      exitCode = 1;
      console.error(`[case-failed] ${test.name}: ${error.name}`);
    } finally {
      try { await page?.close(); } catch {}
      try { await context?.close(); } catch {}
    }
    report.cases.push(result);
  }
} catch (error) {
  exitCode = 1;
  report.fatalError = error.name;
  console.error(`[audit-failed] ${error.name}`);
} finally {
  try { await browser?.close(); } catch {}
  try { server.close(); } catch {}
}

for (const result of report.cases) {
  const final = result.snapshots.find((item) => item.phase === 'after-play') || result.snapshots.at(-1);
  if (result.requestedLanguage && !result.urlLanguageForwarded) exitCode = 1;
  const rows = final?.sources || [];
  result.capabilityCounts = {
    options: rows.length,
    measuredMultiAudio: rows.filter((source) => source.measuredMultiAudio).length,
    adaptiveQualityLadders: rows.filter((source) => source.adaptiveLadder).length,
    HindiCapable: rows.filter((source) => source.hindiAvailable).length,
  };
}

const finalSnapshot = (result) =>
  result.snapshots.find((item) => item.phase === 'after-play') || result.snapshots.at(-1) || null;
const comparison = report.cases.map((result) => {
  const final = finalSnapshot(result);
  const hlsAudio = final?.hlsAudioTracks?.find((track) => track.selected)?.lang || null;
  const appAudio = final?.selectedAudioLanguage || null;
  return {
    scenario: result.scenario,
    requestedLanguage: result.requestedLanguage,
    playbackRequestLanguages: result.playbackRequests.map((request) => request.language),
    languageForwarded: result.urlLanguageForwarded ?? false,
    selectedSource: final?.selectedSource ? {
      sourceId: final.selectedSource.sourceId,
      label: final.selectedSource.label,
      type: final.selectedSource.type,
      quality: final.selectedSource.quality,
      qualityOptions: final.selectedSource.qualityOptions,
      qualityLadder: final.selectedSource.qualityLadder,
    } : null,
    playerAudioState: appAudio,
    selectedHlsAudioTrack: hlsAudio,
    audioStateMatchesHls: appAudio && hlsAudio ? appAudio === hlsAudio : null,
    engine: final?.engine || null,
    qualityMode: final?.qualityMode || null,
    effectiveHeight: final?.effectiveHeight || null,
    returnedSourceIds: final?.sourceIds || [],
    notReturnedSourceIds: final?.notReturnedSourceIds || [],
    pendingSourceIds: final?.pendingSourceIds || [],
    capabilityCounts: result.capabilityCounts || null,
    playbackAdvanced: result.playbackAdvanced ?? false,
    playback: final?.playback ? {
      timeSec: final.playback.timeSec,
      width: final.playback.width,
      height: final.playback.height,
      readyState: final.playback.readyState,
      frames: final.playback.frames,
      paused: final.playback.paused,
      error: final.playback.error,
    } : null,
  };
});
const optionReports = report.cases.map((result) => {
  const final = finalSnapshot(result);
  const grouped = new Map();
  for (const source of final?.sources || []) {
    if (!source?.sourceId) continue;
    if (!grouped.has(source.sourceId)) grouped.set(source.sourceId, { sourceId: source.sourceId, optionCount: 0, modes: new Map() });
    const group = grouped.get(source.sourceId);
    group.optionCount += 1;
    const mode = {
      type: source.type,
      quality: source.quality,
      qualityLadder: source.qualityLadder,
      audioLang: source.audioLang,
      availableAudioLangs: source.availableAudioLangs,
      reportedAudioLangs: source.reportedAudioLangs,
      multiAudio: source.multiAudio,
      hindiAvailable: source.hindiAvailable,
    };
    group.modes.set(JSON.stringify(mode), mode);
  }
  return {
    scenario: result.scenario,
    optionsBySource: [...grouped.values()].map((group) => ({
      sourceId: group.sourceId,
      optionCount: group.optionCount,
      distinctQualityAudioModes: [...group.modes.values()].slice(0, 10),
    })),
  };
});
const encodeWorkflowMessage = (value) => JSON.stringify(value)
  .replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
console.log(`[audit-summary] ${JSON.stringify({ comparison, optionsByScenario: optionReports })}`);
// Split concise actual-selection evidence from compact option inventories so
// neither GitHub's annotation size limit nor inaccessible artifact storage can
// hide the second scenario's result.
console.log(`::notice title=SquidGamePlayerSummary::${encodeWorkflowMessage(comparison)}`);
for (const optionReport of optionReports) {
  const suffix = optionReport.scenario === 'hindi-url-preference' ? 'Hindi' : 'Default';
  console.log(`::notice title=SquidGameOptions${suffix}::${encodeWorkflowMessage(optionReport)}`);
}
if (process.env.AUDIT_REPORT_PATH) {
  await writeFile(process.env.AUDIT_REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}
if (process.env.GITHUB_STEP_SUMMARY) {
  const markdown = [
    '## Squid Game S1E1 live browser source comparison (TMDB 93405)',
    '',
    '| Scenario | Request lang | Selected source | Player audio state / HLS track | Returned sources | Not returned | Pending | Multi-audio options | Adaptive ladders | Playback advanced / frames |',
    '|---|---|---|---|---|---|---|---:|---:|---|',
    ...comparison.map((row) => `| ${row.scenario} | ${row.requestedLanguage || '(none)'} | ${row.selectedSource?.sourceId || 'none'} | ${row.playerAudioState || 'unknown'} / ${row.selectedHlsAudioTrack || 'unknown'} | ${row.returnedSourceIds.join(', ') || 'none'} | ${row.notReturnedSourceIds.join(', ') || 'none'} | ${row.pendingSourceIds.join(', ') || 'none'} | ${row.capabilityCounts?.measuredMultiAudio ?? 0} | ${row.capabilityCounts?.adaptiveQualityLadders ?? 0} | ${row.playbackAdvanced} / ${row.playback?.frames ?? 0} |`),
    '',
  ].join('\n');
  await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown, 'utf8');
}

if (exitCode) process.exitCode = exitCode;
