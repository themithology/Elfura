// Live Source 3 browser qualification: resolve Nxsha from the live provider,
// play its real stream through the local relay, then switch to a real Hindi
// audio rendition. The report contains no media URLs, tickets, or request data.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const config = loadBackendConfig();
const { server } = createBackendServer({ ...config, isProd: false, resolveTimeoutMs: 10_000 });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const reportPath = process.env.NXSHA_BROWSER_AUDIT_OUTPUT;
let browser;
let page;
let step = 'open';
let report = { success: false, step };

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
        sourceId: current.sourceId ?? null,
        type: current.type ?? null,
        quality: current.quality ?? null,
      } : null,
      audio: {
        trackCount: tracks.length,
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
        hindiFragmentsBuffered: Number(window.__hiAudioFragmentsBuffered ?? 0),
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

async function installAudioOutputMeter() {
  return page.evaluate(async () => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!player || !video || !AudioContextClass) return { supported: false };

    // Unmute before wiring the analyser; Chromium may keep a source created
    // from a muted media element silent for the lifetime of that node.
    video.volume = 1;
    video.muted = false;
    const context = new AudioContextClass();
    const source = context.createMediaElementSource(video);
    const analyser = context.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0;
    const silentOutput = context.createGain();
    // Keep the analyser connected to the browser's audio graph so it measures
    // decoded media samples, but never send the audit stream to speakers.
    silentOutput.gain.value = 0;
    source.connect(analyser);
    analyser.connect(silentOutput);
    silentOutput.connect(context.destination);
    await context.resume();
    window.__elfuraAudioMeter = { context, analyser };
    return {
      supported: true,
      state: context.state,
      sampleRate: context.sampleRate,
      videoMuted: video.muted,
      videoVolume: video.volume,
      videoReadyState: video.readyState,
    };
  });
}

async function sampleAudioOutput(durationMs = 2_600, silenceGraceMs = 5_000) {
  return page.evaluate(async ({ duration, silenceGrace }) => {
    const meter = window.__elfuraAudioMeter;
    const video = window.__elfura?.player?.video;
    if (!meter || !video) return { activeFrames: 0, rms: 0, spectrum: [], reason: 'meter-or-video-missing' };
    const { context, analyser } = meter;
    const timeData = new Float32Array(analyser.fftSize);
    const frequencyData = new Float32Array(analyser.frequencyBinCount);
    const bands = 48;
    const bandPower = Array(bands).fill(0);
    const binHz = context.sampleRate / analyser.fftSize;
    const firstBin = Math.max(1, Math.floor(80 / binHz));
    const lastBin = Math.min(analyser.frequencyBinCount - 1, Math.floor(9_000 / binHz));
    let activeFrames = 0;
    let rmsTotal = 0;
    let firstActiveAt = null;
    let sampleUntil = null;
    const startedAt = performance.now();
    const mediaTimeStartSec = Math.round(video.currentTime * 10) / 10;
    const deadline = startedAt + silenceGrace + duration;

    while (performance.now() < deadline) {
      analyser.getFloatTimeDomainData(timeData);
      let squareTotal = 0;
      for (const sample of timeData) squareTotal += sample * sample;
      const rms = Math.sqrt(squareTotal / timeData.length);
      if (rms > 0.00015) {
        firstActiveAt ??= performance.now();
        sampleUntil ??= firstActiveAt + duration;
        analyser.getFloatFrequencyData(frequencyData);
        for (let band = 0; band < bands; band++) {
          const low = Math.max(firstBin, Math.floor(firstBin * (lastBin / firstBin) ** (band / bands)));
          const high = Math.min(lastBin + 1, Math.max(low + 1,
            Math.floor(firstBin * (lastBin / firstBin) ** ((band + 1) / bands))));
          let power = 0;
          let count = 0;
          for (let bin = low; bin < high; bin++) {
            const decibels = frequencyData[bin];
            if (!Number.isFinite(decibels)) continue;
            power += 10 ** (decibels / 10);
            count++;
          }
          bandPower[band] += Math.sqrt(power / Math.max(1, count));
        }
        activeFrames++;
        rmsTotal += rms;
      }
      if (sampleUntil !== null && performance.now() >= sampleUntil) break;
      await new Promise(resolve => setTimeout(resolve, 90));
    }

    const averaged = bandPower.map(value => value / Math.max(1, activeFrames));
    const total = averaged.reduce((sum, value) => sum + value, 0);
    const spectrum = total > 0 ? averaged.map(value => value / total) : averaged;
    const buffered = [];
    for (let index = 0; index < Math.min(video.buffered.length, 8); index++) {
      buffered.push([
        Number(video.buffered.start(index).toFixed(2)),
        Number(video.buffered.end(index).toFixed(2)),
      ]);
    }
    return {
      activeFrames,
      rms: activeFrames ? rmsTotal / activeFrames : 0,
      mediaTimeStartSec,
      mediaTimeEndSec: Math.round(video.currentTime * 10) / 10,
      sampleWaitMs: Math.round(performance.now() - startedAt),
      audioContextState: context.state,
      videoMuted: video.muted,
      videoVolume: video.volume,
      videoPaused: video.paused,
      videoReadyState: video.readyState,
      buffered,
      spectrum: spectrum.map(value => Number(value.toFixed(5))),
    };
  }, { duration: durationMs, silenceGrace: silenceGraceMs });
}

function audioProfileDistance(a, b) {
  if (a?.activeFrames < 4 || b?.activeFrames < 4 || !a?.spectrum?.length || a.spectrum.length !== b?.spectrum?.length) return 1;
  return 0.5 * a.spectrum.reduce((sum, value, index) => sum + Math.abs(value - b.spectrum[index]), 0);
}

async function captureTrackOutput(track, anchorSec) {
  const selection = await page.evaluate(async ({ trackId, expectedLanguage, expectedEngineTrackId, anchor }) => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    if (!player || !video || !hls) return { ok: false, reason: 'missing-hls-player' };
    video.pause();
    if (Math.abs(video.currentTime - anchor) > 0.12) {
      await new Promise(resolve => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          video.removeEventListener('seeked', done);
          resolve();
        };
        video.addEventListener('seeked', done, { once: true });
        window.setTimeout(done, 15_000);
        video.currentTime = anchor;
      });
    }
    if (Math.abs(video.currentTime - anchor) > 0.35) {
      return { ok: false, reason: 'playhead-not-anchored', mediaTimeSec: Math.round(video.currentTime * 10) / 10 };
    }
    const ok = await player.setAudio(trackId);
    const selectedNative = player.getAudioTracks().find(track => track.id === trackId);
    const selectedEngineTrack = hls.audioTracks[hls.audioTrack];
    const selectedLanguage = selectedNative?.lang ?? null;
    const selectedEngineTrackId = Number(selectedEngineTrack?.id ?? hls.audioTrack);
    if (!ok || selectedLanguage !== expectedLanguage || selectedEngineTrackId !== expectedEngineTrackId) {
      return { ok: false, reason: 'requested-track-not-active', selectedLanguage, selectedEngineTrackId };
    }
    try {
      await video.play();
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.name : 'play-rejected', selectedLanguage };
    }
    const deadline = performance.now() + 10_000;
    while (video.currentTime < anchor + 0.8 && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    const buffered = [];
    for (let index = 0; index < Math.min(video.buffered.length, 8); index++) {
      buffered.push([
        Number(video.buffered.start(index).toFixed(2)),
        Number(video.buffered.end(index).toFixed(2)),
      ]);
    }
    return {
      ok: video.currentTime >= anchor + 0.75 && !video.paused,
      selectedLanguage,
      audioTrack: hls.audioTrack,
      mediaTimeSec: Math.round(video.currentTime * 10) / 10,
      readyState: video.readyState,
      muted: video.muted,
      volume: video.volume,
      buffered,
    };
  }, {
    trackId: track.id,
    expectedLanguage: track.language,
    expectedEngineTrackId: track.ref,
    anchor: anchorSec,
  });
  if (!selection.ok) {
    await page.evaluate(() => window.__elfura?.player?.video?.pause());
    throw new Error(`real ${track.language} audio track could not be activated (${selection.reason ?? 'no playback advance'})`);
  }
  const output = await sampleAudioOutput();
  await page.evaluate(() => window.__elfura?.player?.video?.pause());
  return { selection, output };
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
  page = await browser.newPage();
  await page.goto(`${base}/embed/tv/93405/1/1?source=source-3&lang=hi`, {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });

  step = 'live-source-resolution';
  await page.waitForFunction(() => window.__elfura?.player?.getSources?.().length > 0, null, { timeout: 45_000 });

  step = 'live-media-ready';
  await page.waitForFunction(() => {
    const player = window.__elfura?.player;
    return player?.currentSource?.sourceId === 'source-3' && player.video?.readyState >= 2;
  }, null, { timeout: 45_000 });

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

  step = 'Hindi-track-discovery';
  await page.waitForFunction(
    () => window.__elfura?.player?.hls?.audioTracks?.some(track => /^(hi|hin)(-|$)/i.test(track.lang || '')),
    null,
    { timeout: 20_000 },
  );

  // Inspect startup before the explicit switch below: the URL preference
  // should already be active on the HLS engine while real frames advance.
  step = 'Hindi URL startup selection';
  await page.waitForFunction(() => {
    const player = window.__elfura?.player;
    const selected = player?.hls?.audioTracks?.[player.hls.audioTrack];
    return /^(hi|hin)(-|$)/i.test(selected?.lang || '') &&
      /^(hi|hin)(-|$)/i.test(player?.getState?.().audioLang || '');
  }, null, { timeout: 20_000 });
  const hindiStartup = await browserSnapshot();
  if (!/^(hi|hin)(-|$)/i.test(hindiStartup.audio.selectedLanguage || '')) {
    throw new Error('URL-selected Hindi did not select a Hindi rendition at playback startup');
  }

  step = 'Hindi-track-switch';
  const switched = await page.evaluate(async () => {
    const player = window.__elfura.player;
    window.__hiAudioFragmentsBuffered = 0;
    player.hls.on('hlsFragBuffered', (_event, data) => {
      if (data.frag?.type === 'audio' && data.frag.level === player.hls.audioTrack) {
        window.__hiAudioFragmentsBuffered++;
      }
    });
    const ok = await player.setAudio('hi');
    return { ok, language: player.hls.audioTracks[player.hls.audioTrack]?.lang ?? null };
  });
  if (!switched.ok || !/^(hi|hin)(-|$)/i.test(switched.language || '')) {
    throw new Error('requested audio rendition was not selected');
  }

  step = 'Hindi-audio-fragment';
  await page.waitForFunction(() => window.__hiAudioFragmentsBuffered > 0, null, { timeout: 35_000 });
  const state = await browserSnapshot();
  if (state.currentSource?.sourceId !== 'source-3') throw new Error('playback did not use Source 3');

  // Track metadata and fragment requests alone do not prove that the element's
  // decoded audio changed. Capture the real media-element output through a
  // silent Web Audio analyser, compare a non-Hindi rendition with Hindi at the
  // same playhead, then repeat Hindi to estimate same-track measurement noise.
  step = 'real decoded audio output';
  const meter = await installAudioOutputMeter();
  if (!meter.supported || meter.state !== 'running') {
    throw new Error('Chromium could not capture decoded Source 3 audio output');
  }
  const hindiChoice = state.audio.nativeChoices.find(choice => /^(hi|hin)(-|$)/i.test(choice.language) && Number.isInteger(choice.ref));
  const alternateChoice = state.audio.nativeChoices.find(choice =>
    choice.language !== 'und' && !/^(hi|hin)(-|$)/i.test(choice.language) && Number.isInteger(choice.ref));
  if (!hindiChoice || !alternateChoice) {
    throw new Error('Source 3 did not expose both Hindi and a distinct labelled audio rendition for acoustic comparison');
  }
  // Early episode audio can be the same opening score in both language tracks.
  // Try a later shared playhead first, and a post-opening sample if that window
  // is still acoustically ambiguous. Each comparison is anchored identically
  // for Hindi, the alternative, and repeated Hindi to estimate measurement noise.
  const audioAnchors = await page.evaluate(() => {
    const video = window.__elfura.player.video;
    const latestSafeAnchor = Number.isFinite(video.duration) && video.duration > 10
      ? Math.floor(video.duration - 10)
      : 120;
    return [...new Set([30, 120].map(anchor => Math.min(anchor, latestSafeAnchor)))];
  });
  const summarizeCapture = capture => ({
    language: capture.selection.selectedLanguage,
    engineTrackId: capture.selection.audioTrack,
    selectionReadyState: capture.selection.readyState,
    selectionMuted: capture.selection.muted,
    selectionVolume: capture.selection.volume,
    selectionBuffered: capture.selection.buffered,
    activeFrames: capture.output.activeFrames,
    rms: Number(capture.output.rms.toFixed(5)),
    sampleWaitMs: capture.output.sampleWaitMs,
    sampleTimesSec: [capture.output.mediaTimeStartSec, capture.output.mediaTimeEndSec],
    meterState: capture.output.audioContextState,
    videoMuted: capture.output.videoMuted,
    videoVolume: capture.output.videoVolume,
    videoPaused: capture.output.videoPaused,
    videoReadyState: capture.output.videoReadyState,
    buffered: capture.output.buffered,
  });
  const captureWindow = async anchorSec => {
    const hindiFirst = await captureTrackOutput(hindiChoice, anchorSec);
    const alternate = await captureTrackOutput(alternateChoice, anchorSec);
    const hindiAgain = await captureTrackOutput(hindiChoice, anchorSec);
    const sameTrackNoise = audioProfileDistance(hindiFirst.output, hindiAgain.output);
    const switchedOutputDistance = audioProfileDistance(hindiFirst.output, alternate.output);
    const requiredDistance = Math.max(0.015, sameTrackNoise * 1.5 + 0.005);
    const measurable = [hindiFirst, alternate, hindiAgain].every(capture =>
      capture.output.activeFrames >= 4 && capture.output.rms >= 0.00015);
    return {
      anchorSec,
      measurable,
      passes: measurable && switchedOutputDistance > requiredDistance,
      sameTrackNoise: Number(sameTrackNoise.toFixed(4)),
      switchedOutputDistance: Number(switchedOutputDistance.toFixed(4)),
      requiredDistance: Number(requiredDistance.toFixed(4)),
      selectedEngineTrackIds: [hindiFirst.selection.audioTrack, alternate.selection.audioTrack, hindiAgain.selection.audioTrack],
      captures: {
        hindiFirst: summarizeCapture(hindiFirst),
        comparison: summarizeCapture(alternate),
        hindiAgain: summarizeCapture(hindiAgain),
      },
    };
  };
  const windows = [];
  for (const anchorSec of audioAnchors) {
    try {
      const evidence = await captureWindow(anchorSec);
      windows.push(evidence);
      if (evidence.passes) break;
    } catch (error) {
      windows.push({
        anchorSec,
        measurable: false,
        passes: false,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 180),
      });
    }
  }
  const passingWindow = windows.find(window => window.passes);
  const bestWindow = windows.filter(window => window.measurable)
    .sort((a, b) =>
      (b.switchedOutputDistance - b.requiredDistance) -
      (a.switchedOutputDistance - a.requiredDistance),
    )[0];
  const acousticSwitch = {
    selectedAnchorSec: passingWindow?.anchorSec ?? bestWindow?.anchorSec ?? null,
    candidateAnchorsSec: audioAnchors,
    meterSampleRate: meter.sampleRate,
    meterState: meter.state,
    meterVideoMuted: meter.videoMuted,
    meterVideoVolume: meter.videoVolume,
    hindiTrack: hindiChoice.language,
    comparisonTrack: alternateChoice.language,
    hindiTrackId: hindiChoice.id,
    comparisonTrackId: alternateChoice.id,
    engineTrackRefs: [hindiChoice.ref, alternateChoice.ref],
    windows,
  };
  report = { success: false, step, requestedLanguage: 'hi', hindiStartup, switched, acousticSwitch, ...state };
  if (!bestWindow) {
    throw new Error('Hindi and comparison tracks produced no measurable decoded output at the sampled playheads');
  }
  if (!passingWindow) {
    throw new Error(
      `Source 3's selected audio did not measurably change decoded output at either sampled playhead ` +
      `(best distance ${bestWindow.switchedOutputDistance}, same-track noise ${bestWindow.sameTrackNoise})`,
    );
  }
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
