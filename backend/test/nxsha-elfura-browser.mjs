// Live Source 3 browser qualification: resolve Nxsha from the live provider,
// play its real stream through the local relay, and compare two engine-confirmed
// audio renditions at the same playhead. The report contains no media URLs,
// tickets, or request data.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
import {
  compareAudioTracksAtAnchors,
  installAudioOutputMeter,
} from './audio-output-audit.mjs';

const config = loadBackendConfig();
const { server } = createBackendServer({ ...config, isProd: false, resolveTimeoutMs: 20_000 });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const reportPath = process.env.NXSHA_BROWSER_AUDIT_OUTPUT;
let browser;
let page;
let step = 'open';
let resolutionRetryCount = 0;
let report = { success: false, step, resolutionRetryCount };

async function browserSnapshot() {
  return page.evaluate(() => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    const language = value => {
      const text = String(value ?? '').trim();
      return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(text) ? text : 'und';
    };
    const tracks = hls?.audioTracks ?? [];
    const selectedTrack = tracks[hls?.audioTrack];
    const current = player?.currentSource;
    const options = player?.getSources?.() ?? [];
    return {
      playback: video ? {
        timeSec: Number.isFinite(video.currentTime) ? Math.round(video.currentTime * 10) / 10 : null,
        durationSec: Number.isFinite(video.duration) ? Math.round(video.duration) : null,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        readyState: video.readyState,
        frames: video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
        paused: video.paused,
      } : null,
      engine: player?.engineKind ?? null,
      currentSource: current ? {
        id: current.id ?? null,
        sourceId: current.sourceId ?? null,
        type: current.type ?? null,
        quality: current.quality ?? null,
        multiAudio: current.multiAudio === true,
        availableAudioLangs: Array.isArray(current.availableAudioLangs)
          ? [...new Set(current.availableAudioLangs.map(language))]
          : [],
      } : null,
      audio: {
        trackCount: tracks.length,
        selectedTrackId: Number.isInteger(hls?.audioTrack) ? hls.audioTrack : null,
        selectedLanguage: selectedTrack ? language(selectedTrack.lang) : null,
        languages: [...new Set(tracks.map(track => language(track.lang)))],
        nativeChoices: (player?.getAudioTracks?.() ?? [])
          .filter(track => track.kind === 'native')
          .map(track => ({
            id: track.id,
            ref: typeof track.ref === 'number' ? track.ref : null,
            language: language(track.lang),
            label: track.label,
          })),
        audioFragmentsBuffered: Number(window.__audioFragmentsBuffered ?? 0),
      },
      sourceOptions: options.map(option => ({
        language: option.audioLang ? language(option.audioLang) : null,
        multiAudio: !!option.multiAudio,
        languages: Array.isArray(option.availableAudioLangs)
          ? [...new Set(option.availableAudioLangs.map(language))]
          : [],
      })),
    };
  });
}

try {
  // The Sparticuz default includes --mute-audio. That is appropriate for a
  // visual browser smoke test but can suppress the very output this audit must
  // observe, so leave the browser unmuted and silence only the Web Audio sink.
  const chromiumArgs = chromiumBinary.args.filter(argument => argument !== '--mute-audio');
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumArgs, '--autoplay-policy=no-user-gesture-required'],
  });
  page = await browser.newPage();await page.route('**qz.eringosanfract.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
  await page.goto(`${base}/embed/tv/93405/1/1?source=source-3`, {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });

  step = 'live-source-resolution';
  const waitForSources = timeout => page.waitForFunction(
    () => window.__elfura?.player?.getSources?.().length > 0,
    null,
    { timeout },
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await waitForSources(attempt === 0 ? 25_000 : 45_000);
      break;
    } catch (resolutionError) {
      if (attempt === 2) throw resolutionError;
      const retried = await page.evaluate(async () => {
        const player = window.__elfura?.player;
        if (!player || typeof player.retrySources !== 'function') return false;
        await player.retrySources();
        return true;
      }).catch(() => false);
      if (!retried) throw resolutionError;
      resolutionRetryCount++;
      report.resolutionRetryCount = resolutionRetryCount;
    }
  }

  step = 'live-source-options';
  await page.waitForFunction(() =>
    (window.__elfura?.player?.getSources?.() ?? []).some(source => source.sourceId === 'source-3'),
    null,
    { timeout: 10_000 },
  );

  // The live catalog may rank DASH first and may include more than one
  // advertised HLS multi-audio URL. Advertised metadata is only a candidate:
  // keep trying the bounded candidate set until the actual HLS engine confirms
  // two distinct native tracks, or fail with evidence that every candidate
  // was unplayable/misreported.
  step = 'select-live-hls-source';
  const hlsCandidates = await page.evaluate(() => (window.__elfura?.player?.getSources?.() ?? [])
    .filter(source => source.sourceId === 'source-3' && source.type === 'hls' &&
      (source.multiAudio === true || (source.availableAudioLangs?.length ?? 0) > 1))
    .map(source => ({ id: source.id, sourceId: source.sourceId, type: source.type })));
  if (!hlsCandidates.length) throw new Error('Source 3 did not advertise a measured multi-audio HLS option');
  const hlsCandidateAttempts = [];
  let hlsSource = null;
  for (const candidate of hlsCandidates.slice(0, 3)) {
    step = `select-live-hls-source:${candidate.id}`;
    const selected = await page.evaluate(async id => {
      const player = window.__elfura?.player;
      if (!player) return false;
      if (player.currentSource?.id !== id) return await player.setSource(id);
      return true;
    }, candidate.id);
    if (!selected) {
      hlsCandidateAttempts.push({ ...candidate, selected: false });
      continue;
    }
    try {
      await page.waitForFunction(({ id }) => {
        const player = window.__elfura?.player;
        const nativeTracks = (player?.getAudioTracks?.() ?? [])
          .filter(track => track.kind === 'native' && track.lang && track.lang !== 'und');
        return player?.currentSource?.id === id && player.engineKind === 'hls' &&
          player.video?.readyState >= 2 && (player.hls?.audioTracks?.length ?? 0) > 1 &&
          nativeTracks.length > 1;
      }, { id: candidate.id }, { timeout: 20_000, polling: 100 });
      hlsSource = candidate;
      hlsCandidateAttempts.push({ ...candidate, selected: true, engineTracks: true });
      break;
    } catch {
      const state = await browserSnapshot();
      hlsCandidateAttempts.push({ ...candidate, selected: true, state });
    }
  }
  if (!hlsSource) {
    report.hlsCandidateAttempts = hlsCandidateAttempts;
    throw new Error(`No advertised Source 3 HLS candidate produced playable engine-confirmed multi-audio tracks: ${JSON.stringify(hlsCandidateAttempts)}`);
  }

  step = 'live-media-ready';
  await page.waitForFunction(({ id }) => {
    const player = window.__elfura?.player;
    return player?.currentSource?.id === id && player.currentSource.type === 'hls' && player.video?.readyState >= 2;
  }, { id: hlsSource.id }, { timeout: 45_000 });

  step = 'live-video-playback';
  const started = await page.evaluate(async () => {
    const video = window.__elfura.player.video;
    video.muted = true;
    try {
      await video.play();
      return { accepted: true, paused: video.paused };
    } catch (error) {
      return { accepted: false, paused: video.paused, error: error instanceof Error ? error.name : 'Error' };
    }
  });
  if (!started.accepted || started.paused) throw new Error(`video did not start (${started.error ?? 'paused'})`);
  await page.waitForFunction(() => {
    const video = window.__elfura?.player?.video;
    return video?.videoWidth > 0 && video.currentTime > 2 && video.getVideoPlaybackQuality().totalVideoFrames > 0;
  }, null, { timeout: 45_000 });

  step = 'multi-audio-engine-track-discovery';
  await page.waitForFunction(() => {
    const player = window.__elfura?.player;
    const nativeTracks = (player?.getAudioTracks?.() ?? [])
      .filter(track => track.kind === 'native' && track.lang && track.lang !== 'und');
    return player?.currentSource?.sourceId === 'source-3' &&
      player?.engineKind === 'hls' &&
      (player?.hls?.audioTracks?.length ?? 0) > 1 &&
      nativeTracks.length > 1;
  }, null, { timeout: 35_000, polling: 100 });

  const state = await browserSnapshot();
  if (state.currentSource?.sourceId !== 'source-3' || state.engine !== 'hls') {
    throw new Error('playback did not use the real Source 3 HLS engine');
  }
  const meter = await installAudioOutputMeter(page);
  if (!meter.supported || meter.state !== 'running') {
    throw new Error(`Chromium could not capture decoded Source 3 audio output (${meter.reason ?? meter.state ?? 'unsupported'})`);
  }

  // Source 3's live catalogue is episode-dependent. Do not treat a requested or
  // stored Hindi preference as evidence; compare two distinct labels actually
  // exposed by the active HLS engine. The separate Inception test enforces the
  // strict Hindi-versus-alternate decoded-output acceptance check.
  const primaryChoice = state.audio.nativeChoices.find(choice => /^(hi|hin)(-|$)/i.test(choice.language)) ??
    state.audio.nativeChoices.find(choice => choice.language !== 'und');
  const alternateChoice = state.audio.nativeChoices.find(choice =>
    choice.language !== 'und' && choice.language !== primaryChoice?.language && Number.isInteger(choice.ref));
  if (!primaryChoice || !alternateChoice || !Number.isInteger(primaryChoice.ref)) {
    throw new Error('Source 3 did not expose two distinct labelled native audio tracks for acoustic comparison');
  }

  const audioAnchorsSec = await page.evaluate(() => {
    const video = window.__elfura.player.video;
    const latestSafeAnchor = Number.isFinite(video.duration) && video.duration > 12
      ? Math.floor(video.duration - 10)
      : 300;
    return [...new Set([90, 180, 300]
      .map(anchor => Math.min(anchor, latestSafeAnchor))
      .filter(anchor => anchor > 0))];
  });
  step = 'engine-confirmed decoded audio comparison';
  const acousticSwitch = await compareAudioTracksAtAnchors({
    page,
    primaryTrack: { id: primaryChoice.id, lang: primaryChoice.language, ref: primaryChoice.ref },
    comparisonTrack: { id: alternateChoice.id, lang: alternateChoice.language, ref: alternateChoice.ref },
    anchorsSec: audioAnchorsSec,
    sourceId: state.currentSource.id,
  });
  report = {
    success: false,
    step,
    resolutionRetryCount,
    engine: state.engine,
    currentSource: state.currentSource,
    audio: state.audio,
    meter: {
      sampleRate: meter.sampleRate,
      state: meter.state,
      videoMuted: meter.videoMuted,
      videoVolume: meter.videoVolume,
    },
    acousticSwitch,
    playback: state.playback,
    sourceOptions: state.sourceOptions,
  };
  if (!acousticSwitch.passed) {
    const bestWindow = acousticSwitch.windows.filter(window => window.measurable)
      .sort((a, b) =>
        (b.switchedOutputDistance - b.requiredDistance) -
        (a.switchedOutputDistance - a.requiredDistance),
      )[0];
    throw new Error(
      `Source 3's ${primaryChoice.language}/${alternateChoice.language} engine tracks did not measurably change decoded output ` +
      `(best distance ${bestWindow?.switchedOutputDistance ?? 'unmeasured'}, ` +
      `same-track noise ${bestWindow?.sameTrackNoise ?? 'unmeasured'})`,
    );
  }

  step = 'Source 3 repeated scrub seeking';
  await page.locator('.elf-shell').hover({ position: { x: 24, y: 24 } });
  await page.waitForFunction(() => window.__elfura?.player?.shell?.dataset?.ui === 'visible', null, { timeout: 5_000 });
  const scrub = page.locator('.elf-scrub');
  const scrubBox = await scrub.boundingBox();
  if (!scrubBox || scrubBox.width < 20) throw new Error('Source 3 seek rail is not visible');
  const seekTimeline = await page.evaluate(async () => {
    const player = window.__elfura.player;
    const video = player.video;
    video.muted = true;
    if (video.paused) await player.play();
    return {
      duration: Number.isFinite(video.duration) ? video.duration : null,
      frames: video.getVideoPlaybackQuality().totalVideoFrames,
      paused: video.paused,
    };
  });
  if (!(seekTimeline.duration > 30) || seekTimeline.paused) {
    throw new Error('Source 3 was not advancing on a seekable VOD timeline');
  }
  const source3ScrubSeeks = [];
  for (const position of [0.36, 0.58]) {
    const targetTime = seekTimeline.duration * position;
    const startFrames = await page.evaluate(() => window.__elfura.player.video.getVideoPlaybackQuality().totalVideoFrames);
    const x = scrubBox.x + scrubBox.width * position;
    const y = scrubBox.y + scrubBox.height / 2;
    await page.mouse.move(scrubBox.x + scrubBox.width * 0.12, y);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(({ target, frames }) => {
      const video = window.__elfura?.player?.video;
      // A playing HLS element may advance past the exact target while the
      // remote rendition catches up. Accept a bounded post-seek window, but
      // require fresh decoded frames and data at the new position.
      return video && video.readyState >= 2 &&
        video.currentTime >= target - 3 && video.currentTime <= target + 45 &&
        video.getVideoPlaybackQuality().totalVideoFrames > frames;
    }, { target: targetTime, frames: startFrames }, { timeout: 25_000, polling: 100 });
    const state = await page.evaluate(() => ({
      time: window.__elfura.player.video.currentTime,
      frames: window.__elfura.player.video.getVideoPlaybackQuality().totalVideoFrames,
      seeking: window.__elfura.player.video.seeking,
      readyState: window.__elfura.player.video.readyState,
    }));
    source3ScrubSeeks.push({
      targetSec: Math.round(targetTime),
      actualSec: Math.round(state.time),
      decodedFrames: state.frames,
      seeking: state.seeking,
      readyState: state.readyState,
    });
  }
  report.seekRegression = { passed: true, attempts: source3ScrubSeeks };
  report.success = true;
  console.log(`::notice title=NxshaBrowser::${JSON.stringify(report)}`);
} catch (error) {
  const state = page ? await browserSnapshot().catch(() => null) : null;
  const message = error instanceof Error ? error.message : 'Unknown error';
  const safeDetail = message
    .replace(/https?:\/\/[^\s)]+/gi, '[redacted URL]')
    .replace(/\b(pltoken|token|nonce|ticket)=([^&\s]+)/gi, '$1=[redacted]')
    .slice(0, 300);
  report = {
    ...report,
    success: false,
    step,
    error: error instanceof Error ? error.name : 'Error',
    detail: safeDetail,
    ...(state ? { state } : {}),
  };
  console.log(`::error title=NxshaBrowser::${JSON.stringify(report)}`);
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
      `### Nxsha live browser ${report.success ? 'passed' : 'failed'}\n\n\`\`\`json\n${serialized}\`\`\`\n`,
    );
  }
}
