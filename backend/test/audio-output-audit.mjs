const ACTIVE_RMS_THRESHOLD = 0.00015;
const MIN_ACTIVE_SAMPLES = 8;
const DEFAULT_ALIGNMENT_TOLERANCE_SEC = 0.65;
const SAMPLE_OFFSET_SEC = 2;

function languageCode(value) {
  const language = String(value ?? '').trim();
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(language) ? language.toLowerCase() : 'und';
}

export function audioProfileDistance(a, b) {
  if (
    !a?.spectrum?.length ||
    a.spectrum.length !== b?.spectrum?.length ||
    !Number.isFinite(a.activeSamples) ||
    !Number.isFinite(b.activeSamples)
  ) return 0;
  return 0.5 * a.spectrum.reduce((sum, value, index) => sum + Math.abs(value - b.spectrum[index]), 0);
}

export async function installAudioOutputMeter(page) {
  return page.evaluate(async () => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!player || !video || !AudioContextClass) return { supported: false, reason: 'audio-context-unavailable' };

    video.volume = 1;
    video.muted = false;
    let context;
    let analyser;
    try {
      context = new AudioContextClass();
      const source = context.createMediaElementSource(video);
      analyser = context.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      const silentOutput = context.createGain();
      // Keep decoded samples on a running Web Audio graph for measurement, but
      // never send this test stream to the runner's speakers.
      silentOutput.gain.value = 0;
      source.connect(analyser);
      analyser.connect(silentOutput);
      silentOutput.connect(context.destination);
      await context.resume();
    } catch (error) {
      await context?.close().catch(() => {});
      return {
        supported: false,
        reason: error instanceof Error ? error.name : 'audio-meter-setup-failed',
      };
    }

    window.__elfuraAudioMeter = { context, analyser };
    return {
      supported: true,
      state: context.state,
      sampleRate: context.sampleRate,
      videoMuted: video.muted,
      videoVolume: video.volume,
    };
  });
}

async function sampleAudioOutput(page, anchorSec, { offsetSec = SAMPLE_OFFSET_SEC, durationSec = 3, timeoutMs = 12_000 } = {}) {
  return page.evaluate(async ({ anchor, offset, duration, timeout }) => {
    const meter = window.__elfuraAudioMeter;
    const video = window.__elfura?.player?.video;
    if (!meter || !video) {
      return { activeSamples: 0, rms: 0, spectrum: [], reachedEnd: false, reason: 'meter-or-video-missing' };
    }
    const { context, analyser } = meter;
    const timeData = new Float32Array(analyser.fftSize);
    const frequencyData = new Float32Array(analyser.frequencyBinCount);
    const bands = 48;
    const bandPower = Array(bands).fill(0);
    const binHz = context.sampleRate / analyser.fftSize;
    const firstBin = Math.max(1, Math.floor(80 / binHz));
    const lastBin = Math.min(analyser.frequencyBinCount - 1, Math.floor(9_000 / binHz));
    const sampleStartSec = anchor + offset;
    const sampleEndSec = sampleStartSec + duration;
    const startedAt = performance.now();
    const deadline = startedAt + timeout;
    let activeSamples = 0;
    let rmsTotal = 0;
    let mediaTimeStartSec = null;

    while (video.currentTime < sampleStartSec && performance.now() < deadline && !video.paused) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (video.currentTime >= sampleStartSec && video.currentTime < sampleEndSec) {
      mediaTimeStartSec = Number(video.currentTime.toFixed(2));
    }

    while (video.currentTime < sampleEndSec && performance.now() < deadline && !video.paused) {
      analyser.getFloatTimeDomainData(timeData);
      let squareTotal = 0;
      for (const sample of timeData) squareTotal += sample * sample;
      const rms = Math.sqrt(squareTotal / timeData.length);
      if (rms > 0.00015) {
        activeSamples++;
        rmsTotal += rms;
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
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    const averaged = bandPower.map(value => value / Math.max(1, activeSamples));
    const total = averaged.reduce((sum, value) => sum + value, 0);
    const spectrum = total > 0 ? averaged.map(value => value / total) : averaged;
    return {
      activeSamples,
      rms: activeSamples ? rmsTotal / activeSamples : 0,
      requestedWindowSec: [Number(sampleStartSec.toFixed(2)), Number(sampleEndSec.toFixed(2))],
      mediaTimeStartSec,
      mediaTimeEndSec: Number(video.currentTime.toFixed(2)),
      sampleWaitMs: Math.round(performance.now() - startedAt),
      reachedEnd: video.currentTime >= sampleEndSec,
      audioContextState: context.state,
      videoMuted: video.muted,
      videoVolume: video.volume,
      videoPaused: video.paused,
      videoReadyState: video.readyState,
      spectrum: spectrum.map(value => Number(value.toFixed(5))),
    };
  }, { anchor: anchorSec, offset: offsetSec, duration: durationSec, timeout: timeoutMs });
}

export async function captureAudioTrackOutput(page, track, anchorSec, expectedSourceId) {
  const selection = await page.evaluate(async ({ trackId, expectedLanguage, expectedEngineTrackId, anchor, sourceId, sampleOffset }) => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    if (!player || !video || !hls) return { ok: false, reason: 'missing-hls-player' };
    if (sourceId && player.currentSource?.id !== sourceId) {
      return { ok: false, reason: 'active-source-changed', currentSourceId: player.currentSource?.id ?? null };
    }

    video.pause();
    if (Math.abs(video.currentTime - anchor) > 0.12) {
      let timer;
      await new Promise(resolve => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          video.removeEventListener('seeked', done);
          if (timer) window.clearTimeout(timer);
          resolve();
        };
        video.addEventListener('seeked', done, { once: true });
        timer = window.setTimeout(done, 15_000);
        try {
          video.currentTime = anchor;
        } catch {
          done();
        }
      });
    }
    if (Math.abs(video.currentTime - anchor) > 0.35) {
      return { ok: false, reason: 'playhead-not-anchored', mediaTimeSec: Number(video.currentTime.toFixed(2)) };
    }

    let switched = false;
    try {
      switched = await player.setAudio(trackId);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.name : 'audio-selection-failed' };
    }
    const selectedNative = player.getAudioTracks().find(item => item.id === trackId);
    const selectedEngineTrack = hls.audioTracks[hls.audioTrack];
    const normalizeLanguage = value => {
      const language = String(value ?? '').trim();
      return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(language) ? language.toLowerCase() : 'und';
    };
    const selectedLanguage = normalizeLanguage(selectedNative?.lang);
    const actualEngineTrackId = Number(selectedEngineTrack?.id ?? hls.audioTrack);
    if (
      !switched ||
      selectedLanguage !== normalizeLanguage(expectedLanguage) ||
      actualEngineTrackId !== expectedEngineTrackId ||
      (sourceId && player.currentSource?.id !== sourceId)
    ) {
      return {
        ok: false,
        reason: 'requested-engine-track-not-active',
        selectedLanguage,
        selectedEngineTrackId: actualEngineTrackId,
      };
    }

    try {
      await video.play();
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.name : 'play-rejected', selectedLanguage };
    }
    const sampleStartSec = anchor + sampleOffset;
    const deadline = performance.now() + 10_000;
    while (video.currentTime < sampleStartSec && performance.now() < deadline && !video.paused) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return {
      ok: video.currentTime >= sampleStartSec && !video.paused,
      reason: video.currentTime < sampleStartSec ? 'playback-did-not-reach-sample-window' : null,
      selectedLanguage,
      selectedEngineTrackId: actualEngineTrackId,
      mediaTimeSec: Number(video.currentTime.toFixed(2)),
      readyState: video.readyState,
      muted: video.muted,
      volume: video.volume,
    };
  }, {
    trackId: track.id,
    expectedLanguage: track.lang,
    expectedEngineTrackId: track.ref,
    anchor: anchorSec,
    sourceId: expectedSourceId ?? null,
    sampleOffset: SAMPLE_OFFSET_SEC,
  });

  if (!selection.ok) {
    await page.evaluate(() => window.__elfura?.player?.video?.pause()).catch(() => {});
    throw new Error(`real ${track.language ?? track.lang} audio track could not be activated (${selection.reason ?? 'selection-failed'})`);
  }

  try {
    const output = await sampleAudioOutput(page, anchorSec);
    return { selection, output };
  } finally {
    await page.evaluate(() => window.__elfura?.player?.video?.pause()).catch(() => {});
  }
}

function summarizeCapture(capture) {
  return {
    language: capture.selection.selectedLanguage,
    engineTrackId: capture.selection.selectedEngineTrackId,
    selectionReadyState: capture.selection.readyState,
    selectionMuted: capture.selection.muted,
    selectionVolume: capture.selection.volume,
    activeSamples: capture.output.activeSamples,
    rms: Number(capture.output.rms.toFixed(5)),
    sampleWaitMs: capture.output.sampleWaitMs,
    requestedWindowSec: capture.output.requestedWindowSec,
    sampleTimesSec: [capture.output.mediaTimeStartSec, capture.output.mediaTimeEndSec],
    meterState: capture.output.audioContextState,
    videoMuted: capture.output.videoMuted,
    videoVolume: capture.output.videoVolume,
    videoPaused: capture.output.videoPaused,
    videoReadyState: capture.output.videoReadyState,
    reachedEnd: capture.output.reachedEnd,
  };
}

export async function compareAudioTracksAtAnchors({
  page,
  primaryTrack,
  comparisonTrack,
  anchorsSec,
  sourceId,
  minDistance = 0.015,
  noiseMultiplier = 1.5,
  noiseOffset = 0.005,
  alignmentToleranceSec = DEFAULT_ALIGNMENT_TOLERANCE_SEC,
}) {
  const windows = [];
  for (const anchorSec of anchorsSec) {
    try {
      const first = await captureAudioTrackOutput(page, primaryTrack, anchorSec, sourceId);
      const comparison = await captureAudioTrackOutput(page, comparisonTrack, anchorSec, sourceId);
      const repeated = await captureAudioTrackOutput(page, primaryTrack, anchorSec, sourceId);
      const sameTrackNoise = audioProfileDistance(first.output, repeated.output);
      const switchedOutputDistance = audioProfileDistance(first.output, comparison.output);
      const requiredDistance = Math.max(minDistance, sameTrackNoise * noiseMultiplier + noiseOffset);
      const sampleStarts = [first, comparison, repeated].map(capture => capture.output.mediaTimeStartSec);
      const sampleEnds = [first, comparison, repeated].map(capture => capture.output.mediaTimeEndSec);
      const startSpreadSec = sampleStarts.every(Number.isFinite)
        ? Math.max(...sampleStarts) - Math.min(...sampleStarts)
        : Infinity;
      const endSpreadSec = sampleEnds.every(Number.isFinite)
        ? Math.max(...sampleEnds) - Math.min(...sampleEnds)
        : Infinity;
      const aligned = startSpreadSec <= alignmentToleranceSec && endSpreadSec <= alignmentToleranceSec;
      const measurable = [first, comparison, repeated].every(capture =>
        capture.output.reachedEnd &&
        capture.output.activeSamples >= MIN_ACTIVE_SAMPLES &&
        capture.output.rms >= ACTIVE_RMS_THRESHOLD &&
        capture.output.audioContextState === 'running' &&
        capture.output.videoMuted === false &&
        capture.output.videoVolume > 0 &&
        capture.output.videoPaused === false);
      windows.push({
        anchorSec,
        measurable,
        aligned,
        passes: measurable && aligned && switchedOutputDistance > requiredDistance,
        startSpreadSec: Number.isFinite(startSpreadSec) ? Number(startSpreadSec.toFixed(2)) : null,
        endSpreadSec: Number.isFinite(endSpreadSec) ? Number(endSpreadSec.toFixed(2)) : null,
        sameTrackNoise: Number(sameTrackNoise.toFixed(4)),
        switchedOutputDistance: Number(switchedOutputDistance.toFixed(4)),
        requiredDistance: Number(requiredDistance.toFixed(4)),
        selectedEngineTrackIds: [
          first.selection.selectedEngineTrackId,
          comparison.selection.selectedEngineTrackId,
          repeated.selection.selectedEngineTrackId,
        ],
        captures: {
          primaryFirst: summarizeCapture(first),
          comparison: summarizeCapture(comparison),
          primaryAgain: summarizeCapture(repeated),
        },
      });
      if (windows.at(-1).passes) break;
    } catch (error) {
      windows.push({
        anchorSec,
        measurable: false,
        aligned: false,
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
  return {
    passed: !!passingWindow,
    selectedAnchorSec: passingWindow?.anchorSec ?? bestWindow?.anchorSec ?? null,
    candidateAnchorsSec: anchorsSec,
    primaryTrack: { id: primaryTrack.id, language: languageCode(primaryTrack.lang) },
    comparisonTrack: { id: comparisonTrack.id, language: languageCode(comparisonTrack.lang) },
    windows,
  };
}
