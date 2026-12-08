// Live combined-resolver browser regression: a requested Hindi stream must
// start on the top measured Hindi multi-audio + multi-quality option, select
// Hindi in the actual HLS engine, decode real video, and honor a manual quality
// choice. Inception has repeatedly exposed a live Source 2 lane with both Hindi
// audio and a measured 1080/720/480 ladder.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const config = loadBackendConfig();
const { server } = createBackendServer({ ...config, isProd: false });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const reportPath = process.env.AUDIO_PRIORITY_BROWSER_AUDIT_OUTPUT;
let browser;
let page;
let step = 'open-combined-title';
const startedAt = Date.now();
let report = { success: false, step };

async function snapshot() {
  return page.evaluate(() => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    const tracks = hls?.audioTracks ?? [];
    const selectedAudio = tracks[hls?.audioTrack];
    const levels = player?.getQualityLevels?.() ?? [];
    const currentLevel = Number.isInteger(hls?.currentLevel) ? hls.currentLevel : null;
    const currentLevelHeight = currentLevel === null
      ? null
      : levels.find(level => level.id === currentLevel)?.height ?? null;
    const state = player?.getState?.();
    const source = player?.currentSource;
    const safeSource = source ? {
      id: source.id ?? null,
      sourceId: source.sourceId ?? null,
      type: source.type ?? null,
      quality: source.quality ?? null,
      multiAudio: source.multiAudio === true,
      availableAudioLangs: Array.isArray(source.availableAudioLangs)
        ? [...new Set(source.availableAudioLangs.map(String))].slice(0, 12)
        : [],
      qualityLadder: Array.isArray(source.qualityLadder)
        ? [...new Set(source.qualityLadder.filter(height => Number.isFinite(height) && height > 0))]
            .sort((a, b) => b - a).slice(0, 12)
        : [],
      livenessUnverified: source.livenessUnverified === true,
    } : null;
    return {
      source: safeSource,
      audio: {
        requested: 'hi',
        stateLanguage: state?.audioLang ?? null,
        selectedLanguage: selectedAudio?.lang ?? null,
        selectedTrackId: Number.isInteger(hls?.audioTrack) ? hls.audioTrack : null,
        trackCount: tracks.length,
        availableLanguages: [...new Set(tracks.map(track => String(track.lang ?? 'und')))].slice(0, 12),
      },
      quality: {
        mode: state?.qualityMode ?? null,
        effectiveHeight: state?.effectiveHeight ?? 0,
        currentLevel,
        currentLevelHeight,
        levels: [...new Set(levels.map(level => level.height).filter(height => height > 0))]
          .sort((a, b) => b - a).slice(0, 12),
        videoWidth: video?.videoWidth ?? 0,
        videoHeight: video?.videoHeight ?? 0,
      },
      playback: {
        timeSec: video && Number.isFinite(video.currentTime) ? Math.round(video.currentTime * 10) / 10 : 0,
        readyState: video?.readyState ?? 0,
        decodedFrames: video?.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
        paused: video?.paused ?? true,
      },
      options: (player?.getSources?.() ?? []).slice(0, 12).map(option => ({
        id: option.id,
        sourceId: option.sourceId,
        multiAudio: option.multiAudio === true,
        languages: Array.isArray(option.availableAudioLangs)
          ? [...new Set(option.availableAudioLangs.map(String))].slice(0, 12)
          : [],
        qualityLadder: Array.isArray(option.qualityLadder)
          ? [...new Set(option.qualityLadder.filter(height => Number.isFinite(height) && height > 0))]
              .sort((a, b) => b - a).slice(0, 12)
          : [],
        livenessUnverified: option.livenessUnverified === true,
      })),
    };
  });
}

try {
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
  });
  page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await page.goto(`${base}/embed/movie/27205?lang=hi&autoplay=1&muted=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });

  step = 'first-source-options';
  await page.waitForFunction(() => window.__elfura?.player?.getSources?.().length > 0, null, {
    timeout: 45_000,
    polling: 100,
  });
  const firstOptionsElapsedMs = Date.now() - startedAt;
  const firstResponse = await snapshot();
  assert.ok(firstResponse.options.length > 0, 'the first playback response must contain source options');
  assert.ok(firstResponse.source, 'the player must activate a source from the first response');
  assert.equal(firstResponse.source.livenessUnverified, false,
    'the first response must provide a live-verified playback fallback');

  step = 'first-useful-playback';
  await page.waitForFunction(() => {
    const player = window.__elfura?.player;
    const video = player?.video;
    return !!player?.currentSource?.id &&
      video?.videoWidth > 0 && video?.videoHeight > 0 && video.currentTime > 1 &&
      video.getVideoPlaybackQuality().totalVideoFrames > 0 && !video.paused;
  }, null, { timeout: 45_000, polling: 100 });
  const firstPlayback = await snapshot();
  const firstFrameElapsedMs = Date.now() - startedAt;
  assert.ok(firstFrameElapsedMs < 25_000,
    `first verified playback took ${firstFrameElapsedMs}ms (25s limit)`);

  // Partial first waves may contain a verified fallback before a slower
  // multilingual/quality-rich provider joins. Keep first playback fast, then
  // require the late-wave path to surface and rank the requested Hindi option.
  step = 'preferred-hindi-quality-resolution';
  await page.waitForFunction(() => {
    const top = window.__elfura?.player?.getSources?.()?.[0];
    if (!top || top.livenessUnverified === true || top.multiAudio !== true) return false;
    const languages = Array.isArray(top.availableAudioLangs) ? top.availableAudioLangs : [];
    const hasHindi = languages.some(language => /^(hi|hin)(-|$)/i.test(String(language)));
    const ladder = [...new Set((Array.isArray(top.qualityLadder) ? top.qualityLadder : [])
      .filter(height => Number.isFinite(height) && height > 0))];
    return hasHindi && ladder.length > 1;
  }, null, { timeout: 45_000, polling: 100 });
  const priorityResolutionElapsedMs = Date.now() - startedAt;
  const discovery = await page.evaluate(() => {
    const player = window.__elfura?.player;
    const options = player?.getSources?.() ?? [];
    const first = options[0];
    return {
      top: first ? {
        id: first.id,
        sourceId: first.sourceId,
        multiAudio: first.multiAudio === true,
        languages: Array.isArray(first.availableAudioLangs) ? first.availableAudioLangs : [],
        qualityLadder: Array.isArray(first.qualityLadder) ? first.qualityLadder : [],
        livenessUnverified: first.livenessUnverified === true,
      } : null,
      count: options.length,
    };
  });
  assert.ok(discovery.top, 'combined resolver returned no source options');
  const hasHindi = discovery.top.languages.some(language => /^(hi|hin)(-|$)/i.test(String(language)));
  const measuredLadder = [...new Set(discovery.top.qualityLadder
    .filter(height => Number.isFinite(height) && height > 0))];
  assert.equal(discovery.top.livenessUnverified, false, 'the top source must be live-verified');
  assert.equal(discovery.top.multiAudio, true, 'the top source must be measured multi-audio');
  assert.equal(hasHindi, true, 'the top multi-audio source must contain the requested Hindi language');
  assert.ok(measuredLadder.length > 1, `the top Hindi source must have a real quality ladder, got ${measuredLadder}`);
  assert.ok(priorityResolutionElapsedMs < 25_000,
    `preferred Hindi source resolution took ${priorityResolutionElapsedMs}ms (25s limit)`);

  step = 'real-startup-source-audio-and-quality';
  await page.waitForFunction(expectedId => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    const tracks = hls?.audioTracks ?? [];
    const selected = tracks[hls?.audioTrack];
    const levels = player?.getQualityLevels?.() ?? [];
    const state = player?.getState?.();
    return player?.currentSource?.id === expectedId &&
      player.currentSource?.sourceId === player.getSources()?.[0]?.sourceId &&
      tracks.length > 1 &&
      /^(hi|hin)(-|$)/i.test(selected?.lang ?? '') &&
      /^(hi|hin)(-|$)/i.test(state?.audioLang ?? '') &&
      new Set(levels.map(level => level.height).filter(height => height > 0)).size > 1 &&
      (state?.effectiveHeight ?? 0) > 0 &&
      video?.videoWidth > 0 && video?.videoHeight > 0 && video.currentTime > 1 &&
      video.getVideoPlaybackQuality().totalVideoFrames > 0 && !video.paused;
  }, discovery.top.id, { timeout: 45_000, polling: 100 });
  const automatic = await snapshot();
  const priorityPlaybackElapsedMs = Date.now() - startedAt;
  assert.equal(automatic.source?.id, discovery.top.id, 'the player must actually activate the top-ranked source');
  assert.ok(automatic.audio.trackCount > 1, 'the real HLS engine must expose multiple audio tracks');
  assert.match(automatic.audio.selectedLanguage ?? '', /^(hi|hin)(-|$)/i,
    'the HLS engine must have Hindi selected, not just list it');
  assert.ok(automatic.quality.levels.length > 1, 'the real HLS engine must expose multiple quality levels');
  assert.ok(automatic.quality.effectiveHeight > 0, 'the browser must report a rendered HLS quality level');
  assert.ok(priorityPlaybackElapsedMs < 25_000,
    `selected-language playback took ${priorityPlaybackElapsedMs}ms (25s limit)`);

  step = 'manual-quality-change-playback';
  const activeHeight = automatic.quality.videoHeight || automatic.quality.effectiveHeight ||
    automatic.quality.currentLevelHeight;
  const manualHeight = Math.max(...automatic.quality.levels.filter(height => height !== activeHeight));
  assert.ok(Number.isFinite(manualHeight) && manualHeight !== activeHeight,
    `the HLS player must offer a measured quality different from its active ${activeHeight}p level`);
  const beforeSwitch = automatic.playback;
  await page.evaluate(height => window.__elfura.player.setQuality(height), manualHeight);
  await page.waitForFunction(({ height, expectedSourceId, beforeTime, beforeFrames }) => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    const state = player?.getState?.();
    const levels = player?.getQualityLevels?.() ?? [];
    const selected = levels.find(level => level.id === hls?.currentLevel);
    return player?.currentSource?.id === expectedSourceId &&
      state?.qualityMode === String(height) &&
      state?.effectiveHeight === height &&
      selected?.height === height &&
      video?.videoHeight === height &&
      video.currentTime > beforeTime + 0.5 &&
      video.getVideoPlaybackQuality().totalVideoFrames > beforeFrames &&
      /^(hi|hin)(-|$)/i.test(hls?.audioTracks?.[hls.audioTrack]?.lang ?? '');
  }, {
    height: manualHeight,
    expectedSourceId: discovery.top.id,
    beforeTime: beforeSwitch.timeSec,
    beforeFrames: beforeSwitch.decodedFrames,
  }, { timeout: 30_000, polling: 100 });
  const manualQuality = await snapshot();
  assert.equal(manualQuality.quality.currentLevelHeight, manualHeight,
    'the HLS engine must render the manually selected different level');
  assert.equal(manualQuality.quality.effectiveHeight, manualHeight,
    'the player quality state must reflect the actual rendered level');
  assert.equal(manualQuality.quality.videoHeight, manualHeight,
    'decoded video dimensions must reflect the manually selected level');
  assert.equal(manualQuality.source?.id, discovery.top.id, 'quality switching must keep the selected priority source');
  assert.match(manualQuality.audio.selectedLanguage ?? '', /^(hi|hin)(-|$)/i,
    'quality switching must retain the selected Hindi audio track');

  report = {
    success: true,
    title: 'Inception',
    tmdbId: '27205',
    requestedLanguage: 'hi',
    firstOptionsElapsedMs,
    firstFrameElapsedMs,
    priorityResolutionElapsedMs,
    priorityPlaybackElapsedMs,
    optionCount: discovery.count,
    priorityTop: discovery.top,
    firstResponse,
    firstPlayback,
    automatic,
    manualQualityHeight: manualHeight,
    manualQualityChange: manualQuality,
  };
  console.log(`::notice title=AudioLanguagePriorityBrowser::${JSON.stringify(report)}`);
} catch (error) {
  const state = page ? await snapshot().catch(() => null) : null;
  report = {
    success: false,
    step,
    error: error instanceof Error ? error.name : 'Error',
    errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    elapsedMs: Date.now() - startedAt,
    ...(state ? { state } : {}),
  };
  console.log(`::error title=AudioLanguagePriorityBrowser::${JSON.stringify(report)}`);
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
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Real combined-priority browser ${report.success ? 'passed' : 'failed'}\n\n\`\`\`json\n${serialized}\`\`\`\n`,
    );
  }
}
