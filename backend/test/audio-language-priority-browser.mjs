// Live combined-resolver browser regression: choose a verified measured
// multi-quality source ahead of fixed-quality sources, retain Hindi ranking
// within the eligible ladder class, compare decoded Hindi/alternate audio at a
// shared playhead, and honor manual quality on the real HLS multi-audio lane.
import assert from 'node:assert/strict';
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
const { server } = createBackendServer({ ...config, isProd: false });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const reportPath = process.env.AUDIO_PRIORITY_BROWSER_AUDIT_OUTPUT;
let browser;
let page;
let step = 'open-combined-title';
const startedAt = Date.now();
let report = { success: false, step };
let lateExplicitAudioUpgrade = null;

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
      audioLang: source.audioLang ?? null,
      multiAudio: source.multiAudio === true,
      qualityLabelsUnreliable: source.qualityLabelsUnreliable === true,
      runtimeMatch: source.runtimeMatch ?? null,
      fourKCapable: source.fourKCapable === true,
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
        nativeChoices: (player?.getAudioTracks?.() ?? [])
          .filter(track => track.kind === 'native')
          .map(track => ({
            id: track.id,
            ref: typeof track.ref === 'number' ? track.ref : null,
            language: String(track.lang ?? 'und'),
            label: track.label,
          })),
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
        type: option.type,
        quality: option.quality,
        audioLang: option.audioLang ?? null,
        multiAudio: option.multiAudio === true,
        languages: Array.isArray(option.availableAudioLangs)
          ? [...new Set(option.availableAudioLangs.map(String))].slice(0, 12)
          : [],
        qualityLadder: Array.isArray(option.qualityLadder)
          ? [...new Set(option.qualityLadder.filter(height => Number.isFinite(height) && height > 0))]
              .sort((a, b) => b - a).slice(0, 12)
          : [],
        livenessUnverified: option.livenessUnverified === true,
        animeUnverified: option.animeUnverified === true,
        runtimeMatch: option.runtimeMatch ?? null,
        fourKCapable: option.fourKCapable === true,
      })),
    };
  });
}

try {
  const chromiumArgs = chromiumBinary.args.filter(argument => argument !== '--mute-audio');
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumArgs, '--autoplay-policy=no-user-gesture-required'],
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
  // require the late-wave path to surface the best measured Hindi option while
  // retaining a real HLS multi-audio/adaptive choice in the source list.
  step = 'multi-quality-source-priority';
  await page.waitForFunction(() => {
    const options = window.__elfura?.player?.getSources?.() ?? [];
    const languages = option => [...new Set(
      [option?.audioLang, ...(option?.availableAudioLangs ?? [])]
        .filter(language => typeof language === 'string')
        .map(language => language.toLowerCase())
        .filter(language => language !== 'und' && language !== 'mul'),
    )];
    const heights = option => option?.qualityLabelsUnreliable ? [] : [...new Set(
      (Array.isArray(option?.qualityLadder) ? option.qualityLadder : [])
        .filter(height => Number.isFinite(height) && height > 0),
    )];
    const is4K = option => option?.fourKCapable === true || heights(option).some(height => height >= 2160) ||
      /(?:^|[^a-z0-9])(?:4k|8k|uhd|2160p?|4320p?)(?:$|[^a-z0-9])/i.test(String(option?.quality ?? ''));
    const hindiAdaptiveHls = options.some(option => option.type === 'hls' &&
      option.livenessUnverified !== true && option.animeUnverified !== true &&
      option.runtimeMatch !== false && option.multiAudio === true &&
      languages(option).some(language => /^(hi|hin)(-|$)/i.test(language)) && heights(option).length > 1);
    const top = options[0];
    const eligible = options.filter(option => option.livenessUnverified !== true &&
      option.animeUnverified !== true && option.runtimeMatch !== false);
    const ordinary = eligible.filter(option => !is4K(option));
    const rankedCandidates = ordinary.length ? ordinary : eligible;
    const adaptive = rankedCandidates.filter(option => heights(option).length > 1);
    return !!top && top.livenessUnverified !== true && top.animeUnverified !== true &&
      (!ordinary.length || !is4K(top)) && (!adaptive.length || heights(top).length > 1) && hindiAdaptiveHls;
  }, null, { timeout: 60_000, polling: 100 });
  const priorityResolutionElapsedMs = Date.now() - startedAt;
  const priorityResolutionAfterFirstFrameMs = priorityResolutionElapsedMs - firstFrameElapsedMs;
  const discovery = await page.evaluate(() => {
    const player = window.__elfura?.player;
    const options = player?.getSources?.() ?? [];
    const languages = option => [...new Set(
      [option?.audioLang, ...(option?.availableAudioLangs ?? [])]
        .filter(language => typeof language === 'string')
        .map(language => language.toLowerCase())
        .filter(language => language !== 'und' && language !== 'mul'),
    )];
    const heights = option => option?.qualityLabelsUnreliable ? [] : [...new Set(
      (Array.isArray(option?.qualityLadder) ? option.qualityLadder : [])
        .filter(height => Number.isFinite(height) && height > 0),
    )].sort((a, b) => b - a);
    const quality = option => {
      const measured = heights(option);
      if (measured.length) return measured[0];
      if (option?.qualityLabelsUnreliable) return 0;
      const label = String(option?.quality ?? '').toLowerCase();
      for (const height of [4320, 2160, 1440, 1080, 960, 720, 576, 540, 480, 360, 240]) {
        if (label.includes(String(height)) || (height === 4320 && label.includes('8k')) ||
            (height === 2160 && label.includes('4k'))) return height;
      }
      return 0;
    };
    const hindiMeasured = option => languages(option).some(language => /^(hi|hin)(-|$)/i.test(language));
    const is4K = option => option?.fourKCapable === true ||
      (Array.isArray(option?.qualityLadder) && option.qualityLadder.some(height => Number.isFinite(height) && height >= 2160)) ||
      /(?:^|[^a-z0-9])(?:4k|8k|uhd|2160p?|4320p?)(?:$|[^a-z0-9])/i.test(String(option?.quality ?? ''));
    const priorityTier = option => {
      if (is4K(option)) return 7;
      const qualityCount = heights(option).length;
      const languageCount = languages(option).length;
      if (qualityCount < 2) return 6;
      if (qualityCount === 2 && languageCount > 1) return 0;
      if (qualityCount === 3 && languageCount > 1) return 1;
      if (languageCount === 1) return 2;
      if (languageCount > 1 && qualityCount === 5) return 4;
      if (languageCount > 1) return 3;
      return 5;
    };
    const languageTier = option => {
      const measured = languages(option);
      if (measured.some(language => /^(hi|hin)(-|$)/i.test(language))) return 0;
      const reported = Array.isArray(option?.reportedAudioLangs) ? option.reportedAudioLangs : [];
      if (!measured.length && reported.some(language => /^(hi|hin)(-|$)/i.test(String(language)))) return 1;
      return 2;
    };
    const is480p = option => quality(option) === 480;
    const comparePriority = (a, b) =>
      priorityTier(a) - priorityTier(b) ||
      Number(is480p(a)) - Number(is480p(b)) ||
      languageTier(a) - languageTier(b) ||
      quality(b) - quality(a) ||
      Number(heights(b).length > 0) - Number(heights(a).length > 0) ||
      heights(b).length - heights(a).length ||
      languages(b).length - languages(a).length ||
      Number(a.sourceId === 'source-1') - Number(b.sourceId === 'source-1');
    const safe = option => option ? {
      id: option.id,
      sourceId: option.sourceId,
      type: option.type,
      quality: option.quality ?? null,
      audioLang: option.audioLang ?? null,
      multiAudio: option.multiAudio === true,
      fourKCapable: option.fourKCapable === true,
      animeUnverified: option.animeUnverified === true,
      languages: languages(option),
      qualityLadder: heights(option),
      qualityRank: quality(option),
      livenessUnverified: option.livenessUnverified === true,
      runtimeMatch: option.runtimeMatch ?? null,
    } : null;
    const top = options[0];
    const eligible = options.filter(option => option.livenessUnverified !== true &&
      option.animeUnverified !== true && option.runtimeMatch !== false);
    const expectedTop = eligible.slice().sort(comparePriority)[0];
    const ordinary = eligible.filter(option => !is4K(option));
    const adaptiveClass = ordinary.length ? ordinary : eligible;
    const eligibleAdaptive = adaptiveClass.filter(option => heights(option).length > 1);
    const bestTier = expectedTop ? priorityTier(expectedTop) : Infinity;
    const topTierOptions = eligible.filter(option => priorityTier(option) === bestTier);
    const non480TierOptions = topTierOptions.filter(option => !is480p(option));
    const languagePriorityClass = non480TierOptions.length ? non480TierOptions : topTierOptions;
    const bestLanguageTier = languagePriorityClass.length
      ? Math.min(...languagePriorityClass.map(languageTier))
      : Infinity;
    const preferredLanguageClass = languagePriorityClass.filter(option => languageTier(option) === bestLanguageTier);
    const preferredHindi = preferredLanguageClass.filter(hindiMeasured);
    const hindiAdaptiveHls = options.find(option => option.type === 'hls' &&
      option.livenessUnverified !== true && option.animeUnverified !== true &&
      option.runtimeMatch !== false && option.multiAudio === true && hindiMeasured(option) &&
      heights(option).length > 1);
    const bestHindiQuality = preferredHindi.length
      ? Math.max(...preferredHindi.map(quality))
      : 0;
    return {
      top: safe(top),
      expectedTop: safe(expectedTop),
      hindiAdaptiveHls: safe(hindiAdaptiveHls),
      hasEligibleAdaptive: eligibleAdaptive.length > 0,
      hasPriorityHindi: preferredHindi.length > 0,
      bestHindiQuality,
      count: options.length,
    };
  });
  assert.ok(discovery.top, 'combined resolver returned no source options');
  assert.ok(discovery.expectedTop, 'no runtime-eligible source is available for priority comparison');
  assert.equal(discovery.top.id, discovery.expectedTop.id,
    'the active top source must match the measured capability, language, 4K, and quality priority order');
  assert.ok(discovery.hindiAdaptiveHls, 'a verified Hindi HLS source with a measured adaptive ladder must remain available');
  const topHasHindi = discovery.top.languages.some(language => /^(hi|hin)(-|$)/i.test(String(language)));
  const topHasAdaptiveLadder = discovery.top.qualityLadder.length > 1;
  assert.equal(discovery.top.livenessUnverified, false, 'the top source must be live-verified');
  assert.notEqual(discovery.top.runtimeMatch, false, 'runtime-mismatched streams must remain fallbacks');
  if (discovery.hasEligibleAdaptive) {
    assert.equal(topHasAdaptiveLadder, true,
      'an eligible multi-quality source must lead every fixed-quality source');
  }
  if (discovery.hasPriorityHindi) {
    assert.equal(topHasHindi, true, 'Hindi remains the language priority within the chosen ladder class');
    assert.equal(discovery.top.qualityRank, discovery.bestHindiQuality,
      'the top Hindi source offers the maximum quality within the highest-priority ladder class');
  }
  assert.ok(priorityResolutionAfterFirstFrameMs < 25_000,
    `measured Hindi adaptive-source discovery took ${priorityResolutionAfterFirstFrameMs}ms after first playback ` +
      `(25s limit; end-to-end ${priorityResolutionElapsedMs}ms)`);

  step = 'real-startup-source-audio-and-quality';
  await page.waitForFunction(expectedId => {
    const player = window.__elfura?.player;
    const video = player?.video;
    return player?.currentSource?.id === expectedId &&
      player.currentSource?.sourceId === player.getSources()?.[0]?.sourceId &&
      video?.videoWidth > 0 && video?.videoHeight > 0 && video.currentTime > 1 &&
      video.getVideoPlaybackQuality().totalVideoFrames > 0 && !video.paused;
  }, discovery.top.id, { timeout: 45_000, polling: 100 });
  const automatic = await snapshot();
  const priorityPlaybackElapsedMs = Date.now() - startedAt;
  assert.equal(automatic.source?.id, discovery.top.id, 'the player must actually activate the top-ranked source');
  const automaticHindi = discovery.top.multiAudio
    ? automatic.audio.selectedLanguage ?? automatic.audio.stateLanguage
    : automatic.audio.stateLanguage ?? automatic.source?.audioLang ??
      automatic.source?.availableAudioLangs?.find(language => /^(hi|hin)(-|$)/i.test(language));
  if (discovery.hasPriorityHindi) {
    assert.match(String(automaticHindi ?? ''), /^(hi|hin)(-|$)/i,
      'automatic playback must retain Hindi when an eligible top-priority source provides it');
  }
  const priorityPlaybackAfterFirstFrameMs = priorityPlaybackElapsedMs - firstFrameElapsedMs;
  assert.ok(priorityPlaybackAfterFirstFrameMs < 25_000,
    `higher-ranked selected-language playback took ${priorityPlaybackAfterFirstFrameMs}ms after first playback ` +
      `(25s limit; end-to-end ${priorityPlaybackElapsedMs}ms)`);

  // Stage a real source discovered by the live resolver until after an explicit
  // viewer language choice. The lower-ranked fallback and promoted candidate
  // are both real streams; Chromium must play the fallback, request Hindi, then
  // prewarm and reattach the adaptive multilingual source at the same playhead.
  step = 'explicit-hindi-late-source-promotion';
  await page.waitForFunction(() => {
    const player = window.__elfura?.player;
    return player && player.lateSourceUpgradeInFlight !== true &&
      player.lateSourceUpgradeProbeInFlight !== true && player.audioSelectionInFlight === 0;
  }, null, { timeout: 20_000, polling: 100 });
  const lateUpgradeSetup = await page.evaluate(async () => {
    const player = window.__elfura?.player;
    if (!player) return { available: false, reason: 'player-unavailable' };
    const originalSources = player.getSources();
    const measuredHeights = source => source?.qualityLabelsUnreliable ? [] : [...new Set(
      (Array.isArray(source?.qualityLadder) ? source.qualityLadder : [])
        .filter(height => Number.isFinite(height) && height > 0),
    )];
    const is4K = source => source?.fourKCapable === true || measuredHeights(source).some(height => height >= 2160) ||
      /(?:^|[^a-z0-9])(?:4k|8k|uhd|2160p?|4320p?)(?:$|[^a-z0-9])/i.test(String(source?.quality ?? ''));
    const measuredLanguages = source => [...new Set(
      [source?.audioLang, ...(source?.availableAudioLangs ?? [])]
        .filter(language => typeof language === 'string')
        .map(language => language.toLowerCase())
        .filter(language => language !== 'und' && language !== 'mul'),
    )];
    const hasMeasuredHindi = source => measuredLanguages(source)
      .some(language => /^(hi|hin)(-|$)/i.test(language));
    const adaptiveHindiCandidates = originalSources.filter(source =>
      source.type === 'hls' && source.livenessUnverified !== true && source.animeUnverified !== true &&
      source.runtimeMatch !== false && source.multiAudio === true && hasMeasuredHindi(source) &&
      measuredHeights(source).length > 1 && !is4K(source) && !player.isCandidateFailed(source),
    ).sort((a, b) => player.compareSourcePriority(a, b, 'hi'));
    let candidate;
    let fallbacks;
    for (const possibleCandidate of adaptiveHindiCandidates) {
      const possibleFallbacks = originalSources.filter(source =>
        source.id !== possibleCandidate.id && source.sourceId !== possibleCandidate.sourceId &&
        !(source.fingerprint && possibleCandidate.fingerprint && source.fingerprint === possibleCandidate.fingerprint) &&
        (source.type === 'hls' || source.type === 'mp4') &&
        source.livenessUnverified !== true && source.animeUnverified !== true && source.runtimeMatch !== false &&
        source.multiAudio !== true && measuredHeights(source).length < 2 && !is4K(source) &&
        player.compareSourcePriority(source, possibleCandidate, 'hi') > 0,
      ).sort((a, b) =>
        player.compareSourcePriority(a, b, 'hi') ||
        measuredHeights(b).length - measuredHeights(a).length,
      );
      if (possibleFallbacks.length) {
        candidate = possibleCandidate;
        fallbacks = possibleFallbacks.slice(0, 4);
        break;
      }
    }
    if (!candidate || !fallbacks?.length) {
      return { available: false, reason: 'no-verified-fixed-fallback-below-non-4k-adaptive-hindi-candidate' };
    }

    window.__lateAudioUpgradeRestore = {
      sources: originalSources,
      pendingSourceGroups: player.pendingSourceGroups,
      desiredAudioLang: player.desiredAudioLang,
      configLang: player.input.config.lang,
      initialAudioApplied: player.initialAudioApplied,
      urlAudioPreferenceOverridden: player.urlAudioPreferenceOverridden,
      manualSourceGroup: player.manualSourceGroup,
      manualSourceAutoUpgradeBlocked: player.manualSourceAutoUpgradeBlocked,
      qualityMode: player.qualityMode,
      fetch: window.fetch,
    };
    // Stop any remaining resolver work from reintroducing the staged candidate
    // outside the deliberately delayed browser response below.
    player.resolveAbort?.abort();
    player.resolveGeneration++;
    player.lateHydrationToken++;
    player.clearLateSourceUpgradeProbe?.();
    player.clearLateSourceUpgradeInFlight?.();
    player.pendingSourceGroups = [];
    player.sources = [];
    player.clearLateSourceUpgradeWait?.();
    player.manualSourceGroup = null;
    player.manualSourceAutoUpgradeBlocked = false;
    player.qualityMode = 'auto';
    player.lateSourceUpgradePending = false;
    player.lateSourceUpgradeAttempted = false;
    player.desiredAudioLang = null;
    player.currentAudio = null;
    player.initialAudioApplied = true;
    player.urlAudioPreferenceOverridden = true;
    delete player.input.config.lang;
    return {
      available: true,
      fallbacks: fallbacks.map(fallback => ({
        id: fallback.id,
        sourceId: fallback.sourceId,
        quality: fallback.quality,
        audioLang: fallback.audioLang ?? null,
        availableAudioLangs: fallback.availableAudioLangs ?? [],
        multiAudio: fallback.multiAudio === true,
        qualityLadder: measuredHeights(fallback),
      })),
      candidate: {
        id: candidate.id,
        sourceId: candidate.sourceId,
        quality: candidate.quality,
        audioLang: candidate.audioLang ?? null,
        multiAudio: candidate.multiAudio === true,
        availableAudioLangs: candidate.availableAudioLangs ?? [],
        qualityLadder: measuredHeights(candidate),
      },
    };
  });
  assert.equal(lateUpgradeSetup.available, true,
    `live late-promotion setup unavailable: ${lateUpgradeSetup.reason ?? 'unknown reason'}`);

  const fallbackAttempts = [];
  let explicitLanguageChoice = null;
  for (const fallback of lateUpgradeSetup.fallbacks) {
    try {
      await page.evaluate(async fallbackId => {
        const player = window.__elfura?.player;
        const restore = window.__lateAudioUpgradeRestore;
        if (!player || !restore) throw new Error('late-upgrade browser state was lost');
        const source = restore.sources.find(option => option.id === fallbackId);
        if (!source) throw new Error('verified fallback source was not retained');
        player.sources = [source];
        player.pendingSourceGroups = [];
        player.clearLateSourceUpgradeWait?.();
        player.manualSourceGroup = null;
        player.manualSourceAutoUpgradeBlocked = false;
        player.qualityMode = 'auto';
        player.lateSourceUpgradePending = false;
        player.desiredAudioLang = null;
        player.currentAudio = null;
        await player.activateSourceOption(source, true, false);
      }, fallback.id);
      await page.waitForFunction(fallbackId => {
        const player = window.__elfura?.player;
        const video = player?.video;
        return player?.currentSource?.id === fallbackId && video?.readyState >= 2 &&
          video.videoWidth > 0 && video.currentTime > 1 &&
          video.getVideoPlaybackQuality().totalVideoFrames > 0 && !video.paused;
      }, fallback.id, { timeout: 18_000, polling: 100 });
      const choice = await page.evaluate(async () => {
        const player = window.__elfura?.player;
        if (!player) return null;
        const accepted = await player.setAudio('hi');
        const state = player.getState();
        return {
          accepted,
          requestedLanguage: state.preferredAudioLang ?? null,
          confirmedLanguage: state.audioLang ?? null,
          activeSourceId: player.currentSource?.id ?? null,
          measuredLanguages: [...new Set(
            (player.currentSource?.availableAudioLangs ?? [])
              .filter(language => typeof language === 'string')
              .map(language => language.toLowerCase())
              .filter(language => language !== 'und' && language !== 'mul'),
          )],
          timeSec: Number.isFinite(player.video.currentTime) ? player.video.currentTime : null,
        };
      });
      fallbackAttempts.push({ id: fallback.id, accepted: choice?.accepted, confirmedLanguage: choice?.confirmedLanguage });
      if (choice?.accepted && /^(hi|hin)(-|$)/i.test(choice.confirmedLanguage ?? '') &&
          choice.activeSourceId === fallback.id) {
        explicitLanguageChoice = choice;
        lateUpgradeSetup.fallback = fallback;
        break;
      }
    } catch (error) {
      fallbackAttempts.push({ id: fallback.id, error: String(error).slice(0, 240) });
    }
  }
  assert.ok(explicitLanguageChoice,
    `no live verified fallback exposed a Hindi track: ${JSON.stringify(fallbackAttempts)}`);
  assert.equal(explicitLanguageChoice.activeSourceId, lateUpgradeSetup.fallback.id,
    'the explicit language request must not replace the healthy fallback before the late source arrives');
  assert.equal(explicitLanguageChoice.requestedLanguage, 'hi',
    'Hindi remains the desired language across the viewer\'s explicit choice');
  assert.match(explicitLanguageChoice.confirmedLanguage ?? '', /^(hi|hin)(-|$)/i,
    'the fallback reports Hindi only after confirming its active track');
  lateUpgradeSetup.fallback.measuredLanguages = explicitLanguageChoice.measuredLanguages;
  const fallbackBeforeChoice = await snapshot();

  await page.evaluate(({ candidateId }) => {
    const player = window.__elfura?.player;
    const restore = window.__lateAudioUpgradeRestore;
    if (!player || !restore) throw new Error('late-upgrade browser state was lost');
    const candidate = restore.sources.find(source => source.id === candidateId);
    if (!candidate) throw new Error('live adaptive source was not retained for delayed arrival');
    player.pendingSourceGroups = [candidate.sourceId];
    let delivered = false;
    const originalFetch = restore.fetch;
    const interceptLateSource = async (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input?.url ?? String(input);
      const url = new URL(rawUrl, window.location.href);
      if (!delivered && url.searchParams.get('late') === '1') {
        delivered = true;
        return new Response(JSON.stringify({
          sources: [candidate], pendingSources: [], waveUpdates: false,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch.call(window, input, init);
    };
    window.fetch = interceptLateSource;
    // Use the player's real delayed-wave merger. The HTTP response carries the
    // live source option we staged out above, not a synthetic stream fixture.
    player.scheduleLateSourceHydration(option => option, false, false);
  }, { candidateId: lateUpgradeSetup.candidate.id });
  await page.waitForFunction(({ candidateId, beforeTime }) => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    const selected = hls?.audioTracks?.[hls.audioTrack];
    const state = player?.getState?.();
    return player?.currentSource?.id === candidateId &&
      player?.currentSource?.multiAudio === true &&
      (player.currentSource?.qualityLadder?.length ?? 0) > 1 &&
      video?.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 &&
      Math.abs(video.currentTime - beforeTime) < 20 &&
      video.getVideoPlaybackQuality().totalVideoFrames > 0 && !video.paused &&
      /^(hi|hin)(-|$)/i.test(selected?.lang ?? '') &&
      /^(hi|hin)(-|$)/i.test(state?.audioLang ?? '') &&
      state?.preferredAudioLang === 'hi' && state?.qualityMode === 'auto';
  }, {
    candidateId: lateUpgradeSetup.candidate.id,
    beforeTime: explicitLanguageChoice?.timeSec ?? fallbackBeforeChoice.playback.timeSec,
  }, { timeout: 60_000, polling: 100 });
  const afterLateUpgrade = await snapshot();
  assert.equal(afterLateUpgrade.source?.id, lateUpgradeSetup.candidate.id,
    'the real adaptive multilingual source arriving after selection must become active');
  assert.match(afterLateUpgrade.audio.selectedLanguage ?? '', /^(hi|hin)(-|$)/i,
    'the promoted HLS engine must confirm the explicitly requested Hindi audio');
  assert.match(afterLateUpgrade.audio.stateLanguage ?? '', /^(hi|hin)(-|$)/i,
    'the player must not report Hindi until the promoted engine confirms it');
  assert.ok(Math.abs(afterLateUpgrade.playback.timeSec -
    (explicitLanguageChoice?.timeSec ?? fallbackBeforeChoice.playback.timeSec)) < 20,
  'late automatic promotion preserves the real playback playhead');
  assert.equal(await page.evaluate(() => window.__elfura?.player?.manualSourceAutoUpgradeBlocked), false,
    'an audio-language choice must not become a manual source pin');
  assert.equal(await page.evaluate(() => window.__elfura?.player?.lateSourceUpgradeAttempted), true,
    'the live source must pass the off-stream upgrade preflight before attachment');
  lateExplicitAudioUpgrade = {
    fallback: lateUpgradeSetup.fallback,
    candidate: lateUpgradeSetup.candidate,
    choice: explicitLanguageChoice,
    playbackBefore: fallbackBeforeChoice.playback,
    playbackAfter: afterLateUpgrade.playback,
    confirmedLanguage: afterLateUpgrade.audio.selectedLanguage,
  };
  await page.evaluate(() => {
    const player = window.__elfura?.player;
    const restore = window.__lateAudioUpgradeRestore;
    if (!player || !restore) return;
    if (restore.fetch) window.fetch = restore.fetch;
    player.sources = restore.sources;
    player.pendingSourceGroups = restore.pendingSourceGroups;
    player.desiredAudioLang = 'hi';
    player.input.config.lang = restore.configLang;
    player.initialAudioApplied = true;
    player.urlAudioPreferenceOverridden = true;
    player.manualSourceGroup = restore.manualSourceGroup;
    player.manualSourceAutoUpgradeBlocked = false;
    player.qualityMode = 'auto';
    player.reorderSourcesHierarchy('hi');
    player.maybeUpgradeToBetterLateSource();
    delete window.__lateAudioUpgradeRestore;
  });

  // The maximum-quality Hindi source may be a fixed stream. Exercise manual
  // quality on the best retained real HLS multi-audio ladder without changing
  // the automatic-selection assertion above.
  const topHasAdaptiveHindi = discovery.top.type === 'hls' && discovery.top.multiAudio &&
    discovery.top.languages.some(language => /^(hi|hin)(-|$)/i.test(language)) &&
    discovery.top.qualityLadder.length > 1;
  const qualityTestSource = topHasAdaptiveHindi ? discovery.top : discovery.hindiAdaptiveHls;
  step = 'manual-hindi-adaptive-source';
  if (qualityTestSource.id !== discovery.top.id) {
    const activated = await page.evaluate(async id => {
      const player = window.__elfura?.player;
      return player ? await player.setSource(id) : false;
    }, qualityTestSource.id);
    assert.equal(activated, true, 'the measured adaptive Hindi source must remain manually selectable');
    await page.evaluate(async () => window.__elfura?.player?.setAudio('hi'));
  }
  await page.waitForFunction(expectedId => {
    const player = window.__elfura?.player;
    const video = player?.video;
    const hls = player?.hls;
    const tracks = hls?.audioTracks ?? [];
    const selected = tracks[hls?.audioTrack];
    const levels = player?.getQualityLevels?.() ?? [];
    const state = player?.getState?.();
    return player?.currentSource?.id === expectedId && tracks.length > 1 &&
      /^(hi|hin)(-|$)/i.test(selected?.lang ?? '') &&
      /^(hi|hin)(-|$)/i.test(state?.audioLang ?? '') &&
      new Set(levels.map(level => level.height).filter(height => height > 0)).size > 1 &&
      (state?.effectiveHeight ?? 0) > 0 && video?.videoWidth > 0 && video?.videoHeight > 0 &&
      video.currentTime > 1 && video.getVideoPlaybackQuality().totalVideoFrames > 0 && !video.paused;
  }, qualityTestSource.id, { timeout: 45_000, polling: 100 });
  const qualityPlayback = await snapshot();
  assert.ok(qualityPlayback.audio.trackCount > 1, 'the real HLS engine must expose multiple audio tracks');
  assert.match(qualityPlayback.audio.selectedLanguage ?? '', /^(hi|hin)(-|$)/i,
    'the HLS engine must have Hindi selected, not just list it');
  assert.ok(qualityPlayback.quality.levels.length > 1, 'the real HLS engine must expose multiple quality levels');
  assert.ok(qualityPlayback.quality.effectiveHeight > 0, 'the browser must report a rendered HLS quality level');

  step = 'decoded-hindi-audio-output';
  const meter = await installAudioOutputMeter(page);
  assert.ok(meter.supported && meter.state === 'running',
    `Chromium could not capture decoded audio output (${meter.reason ?? meter.state ?? 'unsupported'})`);
  const hindiChoice = qualityPlayback.audio.nativeChoices.find(choice =>
    /^(hi|hin)(-|$)/i.test(choice.language) && Number.isInteger(choice.ref));
  const alternateChoice = qualityPlayback.audio.nativeChoices.find(choice =>
    choice.language !== 'und' && !/^(hi|hin)(-|$)/i.test(choice.language) && Number.isInteger(choice.ref));
  assert.ok(hindiChoice && alternateChoice,
    'the active HLS engine must expose Hindi and a distinct labelled comparison track');
  const audioAnchorsSec = await page.evaluate(() => {
    const video = window.__elfura.player.video;
    const latestSafeAnchor = Number.isFinite(video.duration) && video.duration > 12
      ? Math.floor(video.duration - 10)
      : 300;
    return [...new Set([90, 180, 300]
      .map(anchor => Math.min(anchor, latestSafeAnchor))
      .filter(anchor => anchor > 0))];
  });
  const acousticSwitch = await compareAudioTracksAtAnchors({
    page,
    primaryTrack: { id: hindiChoice.id, lang: hindiChoice.language, ref: hindiChoice.ref },
    comparisonTrack: { id: alternateChoice.id, lang: alternateChoice.language, ref: alternateChoice.ref },
    anchorsSec: audioAnchorsSec,
    sourceId: qualityTestSource.id,
  });
  report = {
    success: false,
    step,
    title: 'Inception',
    tmdbId: '27205',
    requestedLanguage: 'hi',
    qualityTestSource,
    qualityPlayback,
    acousticSwitch,
  };
  assert.ok(acousticSwitch.passed,
    `decoded Hindi-versus-${alternateChoice.language} output did not differ measurably at a shared playhead ` +
      `(windows: ${JSON.stringify(acousticSwitch.windows.map(window => ({
        anchorSec: window.anchorSec,
        measurable: window.measurable,
        aligned: window.aligned,
        switchedOutputDistance: window.switchedOutputDistance,
        sameTrackNoise: window.sameTrackNoise,
        requiredDistance: window.requiredDistance,
      })))})`);
  await page.evaluate(async () => window.__elfura?.player?.video?.play());

  step = 'manual-quality-change-playback';
  const activeHeight = qualityPlayback.quality.videoHeight || qualityPlayback.quality.effectiveHeight ||
    qualityPlayback.quality.currentLevelHeight;
  const manualHeight = Math.max(...qualityPlayback.quality.levels.filter(height => height !== activeHeight));
  assert.ok(Number.isFinite(manualHeight) && manualHeight !== activeHeight,
    `the HLS player must offer a measured quality different from its active ${activeHeight}p level`);
  const beforeSwitch = qualityPlayback.playback;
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
    expectedSourceId: qualityTestSource.id,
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
  assert.equal(manualQuality.source?.id, qualityTestSource.id, 'quality switching must keep the selected adaptive source');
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
    priorityResolutionAfterFirstFrameMs,
    priorityPlaybackElapsedMs,
    priorityPlaybackAfterFirstFrameMs,
    optionCount: discovery.count,
    priorityTop: discovery.top,
    qualityTestSource,
    firstResponse,
    firstPlayback,
    automatic,
    lateExplicitAudioUpgrade,
    qualityPlayback,
    acousticSwitch,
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
      `### Real multi-quality priority browser ${report.success ? 'passed' : 'failed'}\n\n\`\`\`json\n${serialized}\`\`\`\n`,
    );
  }
}
