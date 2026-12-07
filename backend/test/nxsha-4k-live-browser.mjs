// Real Source 3 UHD qualification. This test resolves current Nxsha options in
// Elfura, explicitly selects a 2160p-capable option, and only passes after the
// browser decodes moving 3840x2160 (or greater) video through the app's relay.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const DEFAULT_MOVIE_IDS = '872585,693134,157336,76600,414906,335984,299534,361743';
const movieIds = [...new Set(String(process.env.NXSHA_4K_MOVIE_IDS || DEFAULT_MOVIE_IDS)
  .split(',').map(value => value.trim()).filter(value => /^\d{1,9}$/.test(value)))].slice(0, 12);
if (!movieIds.length) throw new Error('no-valid-movie-ids');

const config = loadBackendConfig();
const { server } = createBackendServer({ ...config, isProd: false, resolveTimeoutMs: 20_000 });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const reportPath = process.env.NXSHA_4K_BROWSER_AUDIT_OUTPUT;
let browser;
let page;
const caseResults = [];
const report = { success: false, triedMovieCount: movieIds.length, movieIds, caseResults };

function summarizeOption(option) {
  const claimedHeight = Number(String(option.quality ?? '').match(/\b(\d{3,4})p\b/i)?.[1] ?? 0);
  const ladder = Array.isArray(option.qualityLadder)
    ? option.qualityLadder.filter(height => Number.isFinite(height) && height > 0)
    : [];
  return {
    id: option.id,
    type: option.type,
    quality: option.quality ?? 'auto',
    qualityLadder: ladder.slice(0, 12),
    qualityOptions: option.qualityOptions ?? null,
    maxHeight: Math.max(claimedHeight, ...ladder, 0),
  };
}

async function snapshot() {
  if (!page) return null;
  return page.evaluate(() => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    if (hls && window.__nxsha4kObservedHls !== hls) {
      window.__nxsha4kObservedHls = hls;
      window.__nxsha4kErrors = [];
      hls.on('hlsError', (_event, data) => {
        window.__nxsha4kErrors.push({
          detail: data.details ?? null,
          fatal: !!data.fatal,
          httpStatus: data.response?.code ?? null,
        });
        if (window.__nxsha4kErrors.length > 12) window.__nxsha4kErrors.shift();
      });
    }
    const levels = player?.getQualityLevels?.() ?? [];
    const current = player?.currentSource;
    const frameQuality = video?.getVideoPlaybackQuality?.();
    return {
      source: current ? {
        id: current.id ?? null,
        sourceId: current.sourceId ?? null,
        type: current.type ?? null,
        quality: current.quality ?? null,
      } : null,
      playback: video ? {
        timeSec: Number.isFinite(video.currentTime) ? Math.round(video.currentTime * 10) / 10 : null,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        readyState: video.readyState,
        paused: video.paused,
        decodedFrames: frameQuality?.totalVideoFrames ?? video.webkitDecodedFrameCount ?? 0,
        errorCode: video.error?.code ?? null,
      } : null,
      selectedQuality: player?.getState?.().qualityMode ?? null,
      levels: levels.map(level => ({ id: level.id, height: level.height })).slice(0, 12),
      hlsErrors: window.__nxsha4kErrors ?? [],
      source3OptionCount: player?.getSources?.().filter(option => option.sourceId === 'source-3').length ?? 0,
    };
  });
}

try {
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
  });
  page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.setDefaultTimeout(25_000);
  let attemptBudget = 8;

  for (const tmdbId of movieIds) {
    const caseResult = { tmdbId, discovery: 'pending', source3OptionCount: 0, candidates: [], attempts: [] };
    caseResults.push(caseResult);
    try {
      await page.goto(`${base}/embed/movie/${tmdbId}?source=source-3&lang=hi&autoplay=1&muted=1`, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      await page.waitForFunction(() => typeof window.__elfura?.player?.getSources === 'function', null, { timeout: 25_000 });
      try {
        await page.waitForFunction(
          () => window.__elfura.player.getSources().some(option => option.sourceId === 'source-3'),
          null,
          { timeout: 50_000 },
        );
        caseResult.discovery = 'source-3-options-found';
      } catch {
        caseResult.discovery = 'source-3-options-not-found';
      }
      // Allow measured master-manifest ladders and late resolver waves to land
      // before concluding that a title has no usable UHD option.
      await page.waitForTimeout(8_000);
      const discovery = await page.evaluate(() => {
        const player = window.__elfura?.player;
        const options = player?.getSources?.().filter(option => option.sourceId === 'source-3') ?? [];
        return options.map(option => ({
          id: option.id,
          type: option.type,
          quality: option.quality ?? 'auto',
          qualityLadder: Array.isArray(option.qualityLadder) ? option.qualityLadder.slice(0, 12) : [],
          qualityOptions: option.qualityOptions ?? null,
        }));
      });
      const normalized = discovery.map(option => summarizeOption(option));
      const uhdCandidates = normalized
        .filter(option => option.maxHeight >= 2160)
        .sort((a, b) => b.maxHeight - a.maxHeight);
      caseResult.source3OptionCount = normalized.length;
      caseResult.candidates = uhdCandidates.slice(0, 8).map(({ maxHeight, ...option }) => option);
      if (!uhdCandidates.length) {
        caseResult.discovery = caseResult.discovery === 'source-3-options-found'
          ? 'no-uhd-option'
          : caseResult.discovery;
        continue;
      }

      for (const candidate of uhdCandidates.slice(0, 2)) {
        if (attemptBudget <= 0) break;
        attemptBudget--;
        const attempt = { option: candidate, success: false, stage: 'select-option' };
        caseResult.attempts.push(attempt);
        try {
          const selected = await page.evaluate(async id => {
            const player = window.__elfura?.player;
            const option = player?.getSources?.().find(item => item.id === id);
            if (!player || !option) return { ok: false, reason: 'option-disappeared' };
            player.video.muted = true;
            player.video.volume = 0;
            const ok = await player.setSource(id);
            return { ok, type: option.type, quality: option.quality ?? 'auto' };
          }, candidate.id);
          if (!selected.ok) {
            attempt.failure = selected.reason ?? 'source-selection-rejected';
            continue;
          }

          attempt.stage = 'engine-load';
          await page.waitForFunction(id => {
            const player = window.__elfura?.player;
            return player?.currentSource?.id === id && player.video?.readyState >= 1;
          }, candidate.id, { timeout: 45_000 });

          // Wait until either the real browser exposes a 2160p engine level or
          // the direct media has already rendered at UHD. A browser can report
          // readyState before HLS has finished publishing its level list.
          await page.waitForFunction(id => {
            const player = window.__elfura?.player;
            return player?.currentSource?.id === id && (
              player.currentSource.type === 'mp4' ||
              (player.getQualityLevels?.() ?? []).some(level => level.height >= 2160) ||
              player.video?.videoHeight >= 2160
            );
          }, candidate.id, { timeout: 30_000 }).catch(() => {});

          // Override Auto's player-size cap with an explicit UHD choice when
          // the actual engine exposes a 2160p level. This tests the same
          // manual-quality path that must preserve the upstream 4K candidate.
          const levelResult = await page.evaluate(() => {
            const player = window.__elfura?.player;
            const level = (player?.getQualityLevels?.() ?? [])
              .filter(item => item.height >= 2160)
              .sort((a, b) => a.height - b.height)[0];
            if (!level) return { found: false };
            player.setQuality(level.height);
            return { found: true, height: level.height, id: level.id };
          });
          attempt.selectedLevel = levelResult.found ? levelResult.height : null;
          attempt.stage = 'decoded-2160p-playback';
          await page.evaluate(async () => {
            const video = window.__elfura?.player?.video;
            if (!video) return;
            video.muted = true;
            try { await video.play(); } catch { /* readiness assertions report the actual result */ }
          });
          await page.waitForFunction(id => {
            const player = window.__elfura?.player;
            const video = player?.video;
            const frames = video?.getVideoPlaybackQuality?.().totalVideoFrames ?? video?.webkitDecodedFrameCount ?? 0;
            return player?.currentSource?.id === id && player.currentSource.sourceId === 'source-3' &&
              video?.videoWidth >= 3840 && video?.videoHeight >= 2160 &&
              video.currentTime >= 3 && frames > 0;
          }, candidate.id, { timeout: 75_000 });
          attempt.success = true;
          attempt.stage = '4k-video-decoded';
          attempt.finalState = await snapshot();
          report.success = true;
          report.confirmed = { tmdbId, option: candidate, selectedLevel: attempt.selectedLevel, state: attempt.finalState };
          break;
        } catch (error) {
          attempt.failure = error instanceof Error ? error.name : 'Error';
          attempt.finalState = await snapshot().catch(() => null);
        }
      }
      if (report.success) break;
    } catch (error) {
      caseResult.discovery = 'browser-resolution-error';
      caseResult.failure = error instanceof Error ? error.name : 'Error';
      caseResult.finalState = await snapshot().catch(() => null);
    }
  }

  const summary = {
    success: report.success,
    triedMovieCount: report.triedMovieCount,
    moviesWithSource3Options: caseResults.filter(result => result.source3OptionCount > 0).length,
    moviesWithUhdOptions: caseResults.filter(result => result.candidates.length > 0).length,
    confirmed: report.confirmed ?? null,
    caseResults: caseResults.map(result => ({
      tmdbId: result.tmdbId,
      discovery: result.discovery,
      source3OptionCount: result.source3OptionCount,
      candidates: result.candidates,
      attempts: result.attempts.map(attempt => ({
        option: attempt.option,
        success: attempt.success,
        stage: attempt.stage,
        selectedLevel: attempt.selectedLevel ?? null,
        failure: attempt.failure ?? null,
        finalState: attempt.finalState ?? null,
      })),
      ...(result.failure ? { failure: result.failure, finalState: result.finalState } : {}),
    })),
  };
  console.log(`::${report.success ? 'notice' : 'error'} title=Nxsha4KPlayback::${JSON.stringify(summary)}`);
  if (!report.success) process.exitCode = 1;
} catch (error) {
  report.fatalError = error instanceof Error ? error.name : 'Error';
  console.log(`::error title=Nxsha4KPlayback::${JSON.stringify({ success: false, fatalError: report.fatalError, caseResults })}`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await new Promise(resolve => server.close(resolve));
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (reportPath) {
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, serialized);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `### Nxsha actual 4K browser playback ${report.success ? 'confirmed' : 'not confirmed'}\n\n\`\`\`json\n${serialized}\`\`\`\n`);
  }
}
