// Controlled real-site audit: one-viewer baseline versus a ten-viewer burst.
// The browser visits the deployed embed, resolves through its production API,
// loads media through the production relay, and requires decoded, advancing video.
// Keep this outside the offline test suite; GitHub Actions has provider egress.
import { appendFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const base = new URL(process.env.AUDIT_BASE_URL || 'https://embed.theogpiratebot.online');
if (base.protocol !== 'https:') throw new Error('AUDIT_BASE_URL must use HTTPS');
const highConcurrency = Number(process.env.AUDIT_HIGH_CONCURRENCY || '10');
const playbackSeconds = Number(process.env.AUDIT_PLAYBACK_SECONDS || '6');
const playerTimeoutMs = Number(process.env.AUDIT_PLAYER_TIMEOUT_MS || '20000');
const frameTimeoutMs = Number(process.env.AUDIT_FRAME_TIMEOUT_MS || '45000');
if (!Number.isInteger(highConcurrency) || highConcurrency < 2 || highConcurrency > 10) {
  throw new Error('AUDIT_HIGH_CONCURRENCY must be an integer from 2 to 10');
}
if (!Number.isInteger(playbackSeconds) || playbackSeconds < 4 || playbackSeconds > 15) {
  throw new Error('AUDIT_PLAYBACK_SECONDS must be an integer from 4 to 15');
}

const sources = [
  {
    id: 'source-1',
    titles: [
      { label: 'Fight Club', path: 'movie/550' },
      { label: 'Game of Thrones S1E1', path: 'tv/1399/1/1' },
    ],
  },
  {
    id: 'source-2',
    titles: [
      { label: 'Fight Club', path: 'movie/550' },
      { label: 'Game of Thrones S1E1', path: 'tv/1399/1/1' },
    ],
  },
  {
    id: 'source-3',
    titles: [
      { label: 'Fight Club', path: 'movie/550' },
      { label: 'Naruto S1E1', path: 'tv/46260/1/1' },
    ],
  },
  {
    id: 'source-4',
    titles: [
      { label: 'Fight Club', path: 'movie/550' },
      { label: 'Game of Thrones S1E1', path: 'tv/1399/1/1' },
    ],
  },
  {
    id: 'source-5',
    titles: [
      { label: 'Naruto S1E1', path: 'tv/46260/1/1' },
      { label: 'Jujutsu Kaisen S1E1', path: 'tv/95479/1/1', query: { anilist: '113415' } },
    ],
  },
];

const mobileUserAgent = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const allResults = [];
let browser;

function safeFailure(error, currentStage) {
  if (error?.name === 'TimeoutError') {
    if (currentStage === 'navigation') return 'navigation-timeout';
    if (currentStage === 'player') return 'player-init-timeout';
    if (currentStage === 'decoded-video') return 'decoded-video-timeout';
    return 'timeout';
  }
  const message = String(error?.message || error || 'unknown').toLowerCase();
  if (message.includes('err_name_not_resolved')) return 'navigation-dns-failure';
  if (message.includes('err_cert')) return 'navigation-tls-failure';
  if (message.includes('net::err') || message.includes('navigation')) return 'navigation-failure';
  if (currentStage === 'navigation') return 'navigation-failure';
  return 'test-error';
}

function newCounters() {
  return {
    playbackApi: [],
    pendingPlaybackBodies: [],
    relay: [],
    apiFailures: [],
    pageErrors: [],
  };
}

function safePlaybackErrorCategory(body, status, contentType) {
  if (!contentType.includes('json') || !body || typeof body !== 'object') return `http-${status}-non-json`;
  const knownReasons = new Set([
    'resolver-down', 'lookup-failed', 'no-sources', 'resolver-unavailable',
    'resolver-misconfigured', 'rate-limited', 'request-forbidden',
  ]);
  if (typeof body.reason === 'string' && knownReasons.has(body.reason)) return body.reason;
  const error = typeof body.error === 'string' ? body.error.toLowerCase() : '';
  if (/misconfigured/.test(error) && /resolver/.test(error)) return 'resolver-misconfigured';
  if (/source backend is down|resolver.{0,24}down/.test(error)) return 'resolver-down';
  if (/resolver.{0,24}unreachable/.test(error)) return 'resolver-unavailable';
  if (/could not be resolved|lookup-failed/.test(error)) return 'lookup-failed';
  if (/no playable streams|no sources/.test(error)) return 'no-sources';
  if (/rate limit/.test(error)) return 'rate-limited';
  if (/forbidden/.test(error)) return 'request-forbidden';
  return `http-${status}-json`;
}

async function snapshot(page) {
  return page.evaluate(() => {
    const player = window.__elfura?.player;
    const video = player?.video;
    if (!player || !video) return null;
    const current = player.currentSource || null;
    let currentSourceRelayed = false;
    try {
      const streamUrl = new URL(current?.url || '', window.location.href);
      currentSourceRelayed = streamUrl.origin === window.location.origin && streamUrl.pathname === '/api/v1/stream';
    } catch { /* current candidate is absent or not a URL */ }
    const sources = typeof player.getSources === 'function' ? player.getSources() : [];
    return {
      sourceId: current?.sourceId || null,
      sourceType: current?.type || null,
      currentSourceRelayed,
      candidateSourceIds: [...new Set((Array.isArray(sources) ? sources : [])
        .map((source) => source?.sourceId)
        .filter((sourceId) => typeof sourceId === 'string'))],
      time: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      readyState: video.readyState,
      networkState: video.networkState,
      paused: video.paused,
      frames: typeof video.getVideoPlaybackQuality === 'function'
        ? video.getVideoPlaybackQuality().totalVideoFrames
        : 0,
      videoError: video.error?.code || null,
      playError: window.__auditPlayError || null,
    };
  });
}

async function measureAudio(page) {
  return page.evaluate(async () => {
    const video = window.__elfura?.player?.video;
    if (!video || typeof video.captureStream !== 'function') return { available: false, tracks: 0, rms: null };
    try {
      const stream = video.captureStream();
      const deadline = Date.now() + 2500;
      while (!stream.getAudioTracks().length && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const tracks = stream.getAudioTracks().length;
      if (!tracks) return { available: true, tracks: 0, rms: 0 };
      const context = new AudioContext();
      await context.resume().catch(() => {});
      const input = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      input.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      let peakRms = 0;
      const until = Date.now() + 1200;
      while (Date.now() < until) {
        analyser.getFloatTimeDomainData(samples);
        let energy = 0;
        for (const value of samples) energy += value * value;
        peakRms = Math.max(peakRms, Math.sqrt(energy / samples.length));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      input.disconnect();
      await context.close();
      return { available: true, tracks, rms: Math.round(peakRms * 100000) / 100000 };
    } catch {
      return { available: false, tracks: 0, rms: null };
    }
  }).catch(() => ({ available: false, tracks: 0, rms: null }));
}

async function runViewer({ source, sample, profile, viewer, concurrentClients }) {
  const row = {
    source: source.id,
    title: sample.label,
    profile,
    viewer,
    concurrentClients,
    ok: false,
    failure: null,
    stage: 'context',
    actualSource: null,
    candidateSources: [],
    playerStartMs: null,
    playbackApiStatuses: [],
    relayStatuses: [],
    relayManifests: 0,
    relayMediaResponses: 0,
    relayFailures: 0,
    video: null,
    audio: null,
  };
  const startedAt = Date.now();
  let context;
  let page;
  const counters = newCounters();

  try {
    context = await browser.newContext({
      viewport: { width: 393, height: 873 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
      userAgent: mobileUserAgent,
    });
    page = await context.newPage();
    page.on('response', (response) => {
      try {
        const url = new URL(response.url());
        const status = response.status();
        const contentType = String(response.headers()['content-type'] || '').split(';')[0].toLowerCase();
        if (url.pathname === '/api/v1/playback') {
          const entry = { status, elapsedMs: Date.now() - startedAt, errorCategory: null };
          counters.playbackApi.push(entry);
          if (status >= 400) {
            const pending = response.json()
              .then((body) => { entry.errorCategory = safePlaybackErrorCategory(body, status, contentType); })
              .catch(() => { entry.errorCategory = safePlaybackErrorCategory(null, status, contentType); });
            counters.pendingPlaybackBodies.push(pending);
          }
        }
        if (url.pathname === '/api/v1/stream') {
          counters.relay.push({ status, contentType });
        }
        if (url.pathname.startsWith('/api/v1/') && status >= 400) {
          counters.apiFailures.push({ path: url.pathname.slice('/api/v1/'.length), status });
        }
      } catch { /* ignore non-URL browser responses */ }
    });
    page.on('requestfailed', (request) => {
      try {
        const url = new URL(request.url());
        if (url.pathname.startsWith('/api/v1/')) {
          counters.apiFailures.push({ path: url.pathname.slice('/api/v1/'.length), status: 0 });
        }
      } catch { /* omit malformed request details */ }
    });
    page.on('pageerror', (error) => {
      if (counters.pageErrors.length < 5) counters.pageErrors.push(error?.name || 'PageError');
    });

    const target = new URL(`/embed/${sample.path}`, base);
    target.searchParams.set('source', source.id);
    target.searchParams.set('autoplay', '1');
    for (const [key, value] of Object.entries(sample.query || {})) target.searchParams.set(key, value);

    row.stage = 'navigation';
    await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 30000 });

    row.stage = 'player';
    await page.waitForFunction(() => !!window.__elfura?.player?.video, null, { timeout: playerTimeoutMs });
    await page.evaluate(() => {
      window.__auditPlayError = null;
      const video = window.__elfura.player.video;
      video.volume = 1;
      video.muted = false;
      void video.play().catch((error) => { window.__auditPlayError = error?.name || 'play-rejected'; });
    });

    row.stage = 'decoded-video';
    await page.waitForFunction(() => {
      const video = window.__elfura?.player?.video;
      return video && video.videoWidth > 0 && video.videoHeight > 0 && video.currentTime > 0.5 &&
        typeof video.getVideoPlaybackQuality === 'function' && video.getVideoPlaybackQuality().totalVideoFrames > 0;
    }, null, { timeout: frameTimeoutMs });
    row.playerStartMs = Date.now() - startedAt;

    const before = await snapshot(page);
    row.actualSource = before?.sourceId || null;
    row.candidateSources = before?.candidateSourceIds || [];
    await page.waitForTimeout(playbackSeconds * 1000);
    row.audio = viewer === 1 ? await measureAudio(page) : null;
    const after = await snapshot(page);
    await Promise.all(counters.pendingPlaybackBodies);
    const progressSeconds = Math.round(Math.max(0, (after?.time || 0) - (before?.time || 0)) * 100) / 100;
    const streamResponses = counters.relay;
    const successResponses = streamResponses.filter((entry) => entry.status >= 200 && entry.status < 300);
    const manifestResponses = successResponses.filter((entry) => /mpegurl|x-mpegurl/.test(entry.contentType));
    const mediaResponses = successResponses.filter((entry) =>
      !/(?:text\/html|application\/json|application\/xml|text\/xml|mpegurl)/.test(entry.contentType));
    const relayFailures = streamResponses.filter((entry) => entry.status < 200 || entry.status >= 300);
    row.playbackApiStatuses = counters.playbackApi.map((entry) => entry.status);
    row.apiErrorCategories = counters.playbackApi.map((entry) => entry.errorCategory).filter(Boolean);
    row.relayStatuses = streamResponses.map((entry) => entry.status).slice(0, 20);
    row.relayManifests = manifestResponses.length;
    row.relayMediaResponses = mediaResponses.length;
    row.relayFailures = relayFailures.length;
    row.video = {
      width: after?.width || 0,
      height: after?.height || 0,
      frames: after?.frames || 0,
      progressSeconds,
      readyState: after?.readyState ?? null,
      error: after?.videoError ?? null,
      currentSourceRelayed: !!before?.currentSourceRelayed,
      sourceMatchesRequest: before?.sourceId === source.id,
    };
    row.apiFailures = counters.apiFailures.slice(0, 12);
    row.pageErrors = counters.pageErrors;

    const playbackApiOk = counters.playbackApi.some((entry) => entry.status >= 200 && entry.status < 300);
    const decodedAndAdvanced = row.video.width > 0 && row.video.height > 0 && row.video.frames > 0 && progressSeconds >= 3;
    const relayOk = successResponses.length > 0 && row.video.currentSourceRelayed;
    row.ok = playbackApiOk && decodedAndAdvanced && relayOk && row.video.sourceMatchesRequest;
    if (!row.ok) {
      if (!playbackApiOk) row.failure = 'playback-api-not-successful';
      else if (!row.video.sourceMatchesRequest) row.failure = 'requested-source-not-playing';
      else if (!relayOk) row.failure = 'relay-not-confirmed';
      else if (!decodedAndAdvanced) row.failure = 'video-did-not-advance';
      else row.failure = 'end-to-end-check-failed';
    }
  } catch (error) {
    await Promise.all(counters.pendingPlaybackBodies);
    row.apiFailures = counters.apiFailures.slice(0, 12);
    row.playbackApiStatuses = counters.playbackApi.map((entry) => entry.status);
    row.apiErrorCategories = counters.playbackApi.map((entry) => entry.errorCategory).filter(Boolean);
    row.relayStatuses = counters.relay.map((entry) => entry.status).slice(0, 20);
    const playbackHttpFailure = counters.playbackApi.find((entry) => entry.status >= 400);
    const relayHttpFailure = counters.relay.find((entry) => entry.status >= 400);
    if (playbackHttpFailure) row.failure = `playback-api-${playbackHttpFailure.status}`;
    else if (relayHttpFailure) row.failure = `relay-http-${relayHttpFailure.status}`;
    else if (row.stage === 'decoded-video' && counters.playbackApi.some((entry) => entry.status >= 200 && entry.status < 300) && counters.relay.length === 0) row.failure = 'no-playable-candidate-or-relay-request';
    else row.failure = safeFailure(error, row.stage);
    row.relayManifests = counters.relay.filter((entry) => entry.status >= 200 && entry.status < 300 && /mpegurl|x-mpegurl/.test(entry.contentType)).length;
    row.relayMediaResponses = counters.relay.filter((entry) => entry.status >= 200 && entry.status < 300 && !/(?:text\/html|application\/json|application\/xml|text\/xml|mpegurl)/.test(entry.contentType)).length;
    row.relayFailures = counters.relay.filter((entry) => entry.status < 200 || entry.status >= 300).length;
    row.pageErrors = counters.pageErrors;
    if (page) {
      row.video = await snapshot(page).catch(() => null);
      row.actualSource = row.video?.sourceId || null;
      row.candidateSources = row.video?.candidateSourceIds || [];
    }
  } finally {
    await context?.close().catch(() => {});
  }

  row.elapsedMs = Date.now() - startedAt;
  return row;
}

function statusCounts(values) {
  return values.reduce((counts, status) => {
    const key = String(status);
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}

function profileSummary(source, sample, profile, rows) {
  const playedRows = rows.filter((row) => row.ok);
  const starts = rows.map((row) => row.playerStartMs).filter(Number.isFinite).sort((a, b) => a - b);
  const progress = playedRows.map((row) => row.video?.progressSeconds).filter(Number.isFinite).sort((a, b) => a - b);
  const median = (values) => values.length ? values[Math.floor((values.length - 1) / 2)] : null;
  const apiFailures = rows.flatMap((row) => row.apiFailures || []);
  const audio = rows.filter((row) => row.audio?.available).map((row) => ({
    viewer: row.viewer,
    tracks: row.audio.tracks,
    rms: row.audio.rms,
  }));
  return {
    source: source.id,
    title: sample.label,
    profile,
    viewers: rows.length,
    played: playedRows.length,
    failed: rows.length - playedRows.length,
    medianPlayerStartMs: median(starts),
    medianPlaybackProgressSec: median(progress),
    actualSources: [...new Set(rows.map((row) => row.actualSource).filter(Boolean))],
    candidateSources: [...new Set(rows.flatMap((row) => row.candidateSources || []))],
    playbackApiStatusCounts: statusCounts(rows.flatMap((row) => row.playbackApiStatuses || [])),
    playbackApiErrorCategories: statusCounts(rows.flatMap((row) => row.apiErrorCategories || [])),
    relayStatusCounts: statusCounts(rows.flatMap((row) => row.relayStatuses || [])),
    relayManifests: rows.reduce((sum, row) => sum + (row.relayManifests || 0), 0),
    relayMediaResponses: rows.reduce((sum, row) => sum + (row.relayMediaResponses || 0), 0),
    relayFailures: rows.reduce((sum, row) => sum + (row.relayFailures || 0), 0),
    apiFailures: statusCounts(apiFailures.map((failure) => `${failure.path}:${failure.status}`)),
    audio,
    failures: rows.filter((row) => !row.ok).map((row) => ({
      viewer: row.viewer,
      failure: row.failure,
      stage: row.stage,
      playbackApiStatuses: row.playbackApiStatuses,
      playbackApiErrorCategories: row.apiErrorCategories,
      relayStatuses: row.relayStatuses,
      actualSource: row.actualSource,
      candidateSources: row.candidateSources,
      video: row.video,
    })),
    failureReasons: [...new Set(rows.filter((row) => !row.ok).map((row) => row.failure))],
  };
}

async function emitResult(result) {
  const level = result.failed === 0 ? 'notice' : 'error';
  const label = result.profile === 'aggregate'
    ? `${result.source} - all titles and loads`
    : `${result.source} - ${result.title} - ${result.profile}`;
  console.log(`::${level} title=${label}::${JSON.stringify(result)}`);
}

const summaries = [];
try {
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
  });

  for (const source of sources) {
    const sourceSummaries = [];
    // Capture the one-viewer baseline first, then apply the concurrent burst to
    // the same titles. This matches a ramp-up test and records warmed-cache load.
    for (const sample of source.titles) {
      const row = await runViewer({
        source, sample, profile: 'low-1', viewer: 1, concurrentClients: 1,
      });
      allResults.push(row);
      const summary = profileSummary(source, sample, 'low-1', [row]);
      summaries.push(summary);
      sourceSummaries.push(summary);
    }

    const firstTitleViewers = Math.max(1, Math.min(highConcurrency - 1, Math.ceil(highConcurrency * 0.6)));
    const viewerDistribution = [firstTitleViewers, highConcurrency - firstTitleViewers];
    const highJobs = source.titles.flatMap((sample, index) =>
      Array.from({ length: viewerDistribution[index] }, (_, clientIndex) => ({
        source, sample, profile: `high-${highConcurrency}`, viewer: clientIndex + 1, concurrentClients: highConcurrency,
      })),
    );
    const highRows = await Promise.all(highJobs.map(runViewer));
    allResults.push(...highRows);
    for (const sample of source.titles) {
      const rows = highRows.filter((row) => row.title === sample.label);
      const summary = profileSummary(source, sample, `high-${highConcurrency}`, rows);
      summaries.push(summary);
      sourceSummaries.push(summary);
    }

    await emitResult({
      source: source.id,
      title: 'all configured titles',
      profile: 'aggregate',
      viewers: sourceSummaries.reduce((sum, summary) => sum + summary.viewers, 0),
      played: sourceSummaries.reduce((sum, summary) => sum + summary.played, 0),
      failed: sourceSummaries.reduce((sum, summary) => sum + summary.failed, 0),
      profilesPassing: sourceSummaries.filter((summary) => summary.failed === 0).length,
      profilesTotal: sourceSummaries.length,
      results: sourceSummaries,
    });
  }
} finally {
  await browser?.close().catch(() => {});
}

const totals = {
  audit: 'five-source-live-player',
  target: base.origin,
  loadLevels: { low: '1 concurrent viewer per title', high: `${highConcurrency} simultaneous viewers per source, spread across two titles` },
  sources: sources.length,
  titles: sources.reduce((sum, source) => sum + source.titles.length, 0),
  browserSessions: allResults.length,
  profiles: summaries.length,
  passed: summaries.filter((summary) => summary.failed === 0).length,
  failed: summaries.filter((summary) => summary.failed > 0).length,
};
console.log(`::notice title=Five-source playback audit summary::${JSON.stringify(totals)}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = summaries.map((summary) => `| ${summary.source} | ${summary.title} | ${summary.profile} | ${summary.played}/${summary.viewers} | ${summary.medianPlayerStartMs ?? '—'} | ${summary.relayFailures} | ${summary.failureReasons.join(', ') || '—'} |`);
  const markdown = [
    '## Five-source live playback audit',
    '',
    `Target: ${base.origin}  ·  low: one viewer/title  ·  high: ${highConcurrency} simultaneous viewers/source (across both titles).`,
    '',
    '| Source | Title | Load | Played | Median player start (ms) | Relay failures | Failure reason |',
    '|---|---|---:|---:|---:|---:|---|',
    ...rows,
    '',
    `Overall profiles passing: ${totals.passed}/${totals.profiles}.`,
    '',
  ].join('\n');
  await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown).catch(() => {});
}

if (summaries.some((summary) => summary.failed > 0)) process.exitCode = 1;
