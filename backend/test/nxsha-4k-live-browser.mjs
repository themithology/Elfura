// Real Source 3 UHD qualification. This test resolves current Nxsha options in
// Elfura, explicitly selects a 2160p-capable option, and only passes after the
// browser decodes moving 3840x2160 (or greater) video through the app's relay.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const DEFAULT_MOVIE_IDS = '872585,414906,299534,157336,27205,603692,579974,801688,872906,350312,864692,361743';
const DEFAULT_TV_EPISODES = '94997:1:1,82856:1:1,100088:1:1,106379:1:1';
const movieIdInput = process.env.NXSHA_4K_MOVIE_IDS ?? DEFAULT_MOVIE_IDS;
const tvEpisodeInput = process.env.NXSHA_4K_TV_EPISODES ?? DEFAULT_TV_EPISODES;
const movieIds = [...new Set(String(movieIdInput)
  .split(',').map(value => value.trim()).filter(value => /^\d{1,9}$/.test(value)))].slice(0, 12);
const tvEpisodes = [...new Set(String(tvEpisodeInput)
  .split(',').map(value => value.trim()).filter(value => /^\d{1,9}:\d{1,3}:\d{1,3}$/.test(value)))].slice(0, 12)
  .map(value => {
    const [tmdbId, season, episode] = value.split(':');
    return { tmdbId, season: Number(season), episode: Number(episode) };
  });
const playbackCases = [
  ...movieIds.map(tmdbId => ({ mediaType: 'movie', tmdbId })),
  ...tvEpisodes.map(episode => ({ mediaType: 'tv', ...episode })),
].slice(0, 12);
if (!playbackCases.length) throw new Error('no-valid-playback-cases');

const config = loadBackendConfig();
const { server } = createBackendServer({ ...config, isProd: false, resolveTimeoutMs: 20_000 });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const reportPath = process.env.NXSHA_4K_BROWSER_AUDIT_OUTPUT;
let browser;
let page;
const caseResults = [];
let activeCandidateId = null;
let relayResponseEvents = [];
const relayRequestAttributions = new WeakMap();
const pendingRelayAttributions = new Set();
const report = {
  success: false,
  triedCaseCount: playbackCases.length,
  movieIds,
  tvEpisodes,
  caseResults,
};

async function settleRelayAttributions() {
  while (pendingRelayAttributions.size) {
    await Promise.all([...pendingRelayAttributions]);
  }
}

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
    const mediaEvents = window.__nxsha4kMediaEvents ??= [];
    const recordEvent = (kind, extra = {}) => {
      const current = player?.currentSource;
      mediaEvents.push({
        kind,
        id: current?.id ?? null,
        sourceId: current?.sourceId ?? null,
        timeMs: Date.now(),
        ...extra,
      });
      if (mediaEvents.length > 60) mediaEvents.shift();
    };
    if (player && !window.__nxsha4kObserversInstalled) {
      window.__nxsha4kObserversInstalled = true;
      if (typeof player.emit === 'function') {
        const originalEmit = player.emit.bind(player);
        player.emit = function (type, payload) {
          if (type === 'sourceChange') {
            recordEvent('player:sourceChange', {
              id: payload?.id ?? null,
              sourceId: payload?.sourceId ?? null,
              quality: payload?.quality ?? null,
              manual: !!payload?.manual,
            });
          } else if (type === 'error') {
            recordEvent('player:error', { code: payload?.code ?? null });
          }
          return originalEmit(type, payload);
        };
      }
      if (video) {
        for (const name of ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'error', 'stalled', 'abort', 'waiting']) {
          video.addEventListener(name, () => recordEvent(`video:${name}`, {
            readyState: video.readyState,
            networkState: video.networkState,
            timeSec: Number.isFinite(video.currentTime) ? Math.round(video.currentTime * 10) / 10 : null,
            errorCode: video.error?.code ?? null,
          }));
        }
        if (typeof video.requestVideoFrameCallback === 'function') {
          window.__nxsha4kFrameObserver = true;
          const recordFrame = (_now, metadata) => {
            const current = player?.currentSource;
            const frames = window.__nxsha4kDecodedFrames ??= [];
            frames.push({
              id: current?.id ?? null,
              sourceId: current?.sourceId ?? null,
              width: video.videoWidth || 0,
              height: video.videoHeight || 0,
              mediaTimeSec: Number.isFinite(metadata.mediaTime) ? Math.round(metadata.mediaTime * 10) / 10 : null,
            });
            if (frames.length > 80) frames.shift();
            video.requestVideoFrameCallback(recordFrame);
          };
          video.requestVideoFrameCallback(recordFrame);
        }
      }
    }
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
      mediaEvents: mediaEvents.slice(-24),
      decodedFrameEvents: (window.__nxsha4kDecodedFrames ?? []).slice(-12),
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
  page.on('request', request => {
    try {
      const url = new URL(request.url());
      if (url.origin !== base || url.pathname !== '/api/v1/stream') return;
      const attemptContextCandidateId = activeCandidateId;
      const attribution = page.evaluate(requestUrl => {
        try {
          const request = new URL(requestUrl);
          const ticket = request.searchParams.get('t');
          if (!ticket) return null;
          const player = window.__elfura?.player;
          const options = player?.getSources?.() ?? [];
          const matchingOptions = options.filter(option => {
            try {
              const optionUrl = new URL(option.url, location.href);
              return optionUrl.origin === request.origin && optionUrl.pathname === request.pathname &&
                optionUrl.searchParams.get('t') === ticket;
            } catch { return false; }
          });
          const current = player?.currentSource;
          const matchingCurrent = matchingOptions.find(option => option.id === current?.id);
          if (matchingCurrent) {
            return { candidateId: matchingCurrent.id ?? null, sourceId: matchingCurrent.sourceId ?? null, method: 'candidate-ticket-and-current-source' };
          }
          if (matchingOptions.length === 1) {
            return { candidateId: matchingOptions[0].id ?? null, sourceId: matchingOptions[0].sourceId ?? null, method: 'candidate-ticket' };
          }
          if (matchingOptions.length > 1) {
            return { candidateId: null, sourceId: null, method: 'ambiguous-candidate-ticket' };
          }
          if (current?.id && current?.sourceId) {
            return { candidateId: current.id, sourceId: current.sourceId, method: 'request-start-current-source' };
          }
          return null;
        } catch { return null; }
      }, request.url()).catch(() => null);
      relayRequestAttributions.set(request, { attribution, attemptContextCandidateId });
      pendingRelayAttributions.add(attribution);
      void attribution.then(
        () => pendingRelayAttributions.delete(attribution),
        () => pendingRelayAttributions.delete(attribution),
      );
    } catch { /* diagnostic-only; never report request URLs or tickets */ }
  });
  page.on('response', response => {
    try {
      const request = response.request();
      const requestUrl = new URL(request.url());
      if (requestUrl.origin !== base || requestUrl.pathname !== '/api/v1/stream') return;
      const requestAttribution = relayRequestAttributions.get(request);
      const headers = response.headers();
      const length = headers['content-length'];
      const event = (async () => {
        const attribution = await requestAttribution?.attribution.catch(() => null) ?? null;
        relayResponseEvents.push({
          candidateId: attribution?.candidateId ?? null,
          sourceId: attribution?.sourceId ?? null,
          attribution: attribution?.method ?? 'unmatched',
          attemptContextCandidateId: requestAttribution?.attemptContextCandidateId ?? null,
          status: response.status(),
          contentType: (headers['content-type'] ?? '').split(';', 1)[0].slice(0, 80) || null,
          contentLength: /^\d+$/.test(length ?? '') ? Number(length) : null,
          contentRange: (headers['content-range'] ?? '').slice(0, 80) || null,
          resourceType: request.resourceType(),
        });
        if (relayResponseEvents.length > 256) relayResponseEvents.shift();
      })().catch(() => {});
      pendingRelayAttributions.add(event);
      void event.then(
        () => pendingRelayAttributions.delete(event),
        () => pendingRelayAttributions.delete(event),
      );
    } catch { /* diagnostic-only; never report response URLs or bodies */ }
  });
  const MAX_CANDIDATE_ATTEMPTS_PER_CASE = 2;

  for (const testCase of playbackCases) {
    const { mediaType, tmdbId, season, episode } = testCase;
    if (caseResults.length) {
      activeCandidateId = null;
      await page.goto('about:blank').catch(() => {});
    }
    await settleRelayAttributions();
    relayResponseEvents = [];
    const caseResult = {
      mediaType,
      tmdbId,
      ...(mediaType === 'tv' ? { season, episode } : {}),
      discovery: 'pending',
      source3OptionCount: 0,
      candidates: [],
      attempts: [],
      relayResponses: [],
    };
    caseResults.push(caseResult);
    try {
      const embedPath = mediaType === 'tv'
        ? `/embed/tv/${tmdbId}/${season}/${episode}`
        : `/embed/movie/${tmdbId}`;
      await page.goto(`${base}${embedPath}?source=source-3&lang=hi&autoplay=1&muted=1`, {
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
        await settleRelayAttributions();
        caseResult.relayResponses = relayResponseEvents.slice(-80);
        continue;
      }
      await snapshot();

      for (const candidate of uhdCandidates.slice(0, MAX_CANDIDATE_ATTEMPTS_PER_CASE)) {
        const attempt = { option: candidate, success: false, stage: 'select-option' };
        caseResult.attempts.push(attempt);
        const attemptResponseStart = relayResponseEvents.length;
        activeCandidateId = candidate.id;
        try {
          const selected = await page.evaluate(async id => {
            const player = window.__elfura?.player;
            const option = player?.getSources?.().find(item => item.id === id);
            if (!player || !option) return { ok: false, reason: 'option-disappeared' };
            player.video.muted = true;
            player.video.volume = 0;
            const ok = await player.setSource(id);
            return {
              ok,
              currentSourceId: player.currentSource?.id ?? null,
              type: option.type,
              quality: option.quality ?? 'auto',
            };
          }, candidate.id);
          if (!selected.ok) {
            attempt.failure = selected.reason ?? 'source-selection-rejected';
            continue;
          }
          if (candidate.type === 'mp4') {
            attempt.relayPrefix = await page.evaluate(async id => {
              const option = window.__elfura?.player?.getSources?.().find(item => item.id === id);
              if (!option?.url) return { result: 'source-url-unavailable' };
              let response;
              let reader;
              let prefix = new Uint8Array(0);
              try {
                response = await fetch(option.url, {
                  headers: { Range: 'bytes=0-63' },
                  signal: AbortSignal.timeout(10_000),
                });
                reader = response.body?.getReader();
                if (reader) {
                  const first = await reader.read();
                  if (first.value) prefix = first.value.subarray(0, 16);
                }
              } catch (error) {
                return { result: error instanceof Error ? error.name : 'probe-error' };
              } finally {
                await reader?.cancel().catch(() => {});
              }
              const bytes = Array.from(prefix);
              const prefixKind = bytes.length >= 12 && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp'
                ? 'iso-bmff'
                : bytes.length >= 4 && bytes.slice(0, 4).map(value => value.toString(16).padStart(2, '0')).join('') === '1a45dfa3'
                  ? 'ebml-container'
                  : bytes.length >= 1 && bytes[0] === 0x47
                    ? 'transport-stream-like'
                    : 'other';
              const contentLength = response.headers.get('content-length') ?? '';
              return {
                status: response.status,
                contentType: (response.headers.get('content-type') ?? '').split(';', 1)[0].slice(0, 80) || null,
                contentRange: (response.headers.get('content-range') ?? '').slice(0, 80) || null,
                contentLength: /^\d+$/.test(contentLength) ? Number(contentLength) : null,
                prefixKind,
              };
            }, candidate.id).catch(error => ({ result: error instanceof Error ? error.name : 'probe-error' }));
          }

          attempt.stage = 'engine-load';
          await page.waitForFunction(id => {
            const player = window.__elfura?.player;
            const changedSource = player?.currentSource?.id !== id || player.currentSource.sourceId !== 'source-3';
            const mediaStarted = (window.__nxsha4kMediaEvents ?? []).some(event =>
              event.id === id && event.kind.startsWith('video:'));
            return changedSource || mediaStarted;
          }, candidate.id, { timeout: 25_000 });
          const engineState = await snapshot();
          attempt.startingDecodedFrames = engineState?.playback?.decodedFrames ?? 0;
          if (engineState?.source?.id !== candidate.id || engineState.source.sourceId !== 'source-3') {
            attempt.failure = 'player-fell-back-before-candidate-playback';
            attempt.finalState = engineState;
            continue;
          }
          const mediaError = engineState.mediaEvents?.find(event =>
            event.id === candidate.id && event.kind === 'video:error');
          if (mediaError) {
            attempt.failure = `media-error-${mediaError.errorCode ?? 'unknown'}`;
            attempt.finalState = engineState;
            continue;
          }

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
          const playbackOutcome = await page.waitForFunction(({ id, startingFrames }) => {
            const player = window.__elfura?.player;
            const video = player?.video;
            const mediaEvents = window.__nxsha4kMediaEvents ?? [];
            const frameEvents = window.__nxsha4kDecodedFrames ?? [];
            if (player?.currentSource?.id !== id || player.currentSource.sourceId !== 'source-3') return 'source-changed';
            const mediaError = mediaEvents.some(event => event.id === id && event.kind === 'video:error');
            if (mediaError) return 'media-error';
            const loaded = mediaEvents.some(event => event.id === id &&
              ['video:loadedmetadata', 'video:loadeddata', 'video:playing'].includes(event.kind));
            const targetFrames = frameEvents.filter(frame => frame.id === id && frame.sourceId === 'source-3');
            const uhdFrames = targetFrames.filter(frame => frame.width >= 3840 && frame.height >= 2160);
            const visibleFrames = targetFrames.filter(frame => frame.width > 0 && frame.height > 0);
            const currentFrames = video?.getVideoPlaybackQuality?.().totalVideoFrames ?? video?.webkitDecodedFrameCount ?? 0;
            const frameProgress = currentFrames > startingFrames || (startingFrames === 0 && currentFrames > 0);
            const loadedAt = mediaEvents.find(event => event.id === id && event.kind === 'video:loadedmetadata')?.timeSec;
            const timeProgress = Number.isFinite(loadedAt)
              ? video?.currentTime >= loadedAt + 2
              : video?.currentTime >= 3;
            if (loaded && !video?.paused && timeProgress && uhdFrames.length >= 2) return 'uhd-decoded';
            if (loaded && !video?.paused && timeProgress && visibleFrames.length >= 2 &&
              visibleFrames.every(frame => frame.height < 2160)) return 'decoded-below-2160p';
            if (loaded && !video?.paused && timeProgress && video?.videoWidth >= 3840 &&
              video?.videoHeight >= 2160 && frameProgress) return 'uhd-decoded';
            return false;
          }, { id: candidate.id, startingFrames: attempt.startingDecodedFrames }, { timeout: 45_000 })
            .then(handle => handle.jsonValue())
            .catch(() => 'playback-timeout');
          const finalState = await snapshot();
          if (playbackOutcome !== 'uhd-decoded') {
            attempt.failure = playbackOutcome;
            attempt.finalState = finalState;
            continue;
          }
          attempt.success = true;
          attempt.stage = '4k-video-decoded';
          attempt.finalState = finalState;
          report.success = true;
          report.confirmed = {
            mediaType,
            tmdbId,
            ...(mediaType === 'tv' ? { season, episode } : {}),
            option: candidate,
            selectedLevel: attempt.selectedLevel,
            state: attempt.finalState,
          };
          break;
        } catch (error) {
          attempt.failure = error instanceof Error ? error.name : 'Error';
          attempt.finalState = await snapshot().catch(() => null);
        } finally {
          await settleRelayAttributions();
          const attemptResponses = relayResponseEvents.slice(attemptResponseStart)
            .filter(response => response.attemptContextCandidateId === candidate.id);
          attempt.relayResponses = attemptResponses.filter(response => response.candidateId === candidate.id).slice(-24);
          attempt.otherSourceRelayResponses = attemptResponses
            .filter(response => response.candidateId && response.candidateId !== candidate.id).slice(-24);
          attempt.unattributedRelayResponses = attemptResponses
            .filter(response => !response.candidateId).slice(-24);
          if (!attempt.success) {
            const mediaError = attempt.finalState?.mediaEvents?.find(event =>
              event.id === candidate.id && event.kind === 'video:error');
            const rejectedContainer = attempt.relayResponses.some(response => response.status === 415);
            const matroskaResponse = attempt.relayResponses.some(response =>
              response.contentType === 'video/mkv' || response.contentType === 'video/x-matroska' ||
              response.contentType === 'application/x-matroska');
            if (rejectedContainer || (mediaError && matroskaResponse)) attempt.failure = 'unsupported-matroska-container';
            else if (mediaError) attempt.failure = `media-error-${mediaError.errorCode ?? 'unknown'}`;
          }
          activeCandidateId = null;
        }
      }
      await settleRelayAttributions();
      caseResult.relayResponses = relayResponseEvents.slice(-80);
      if (report.success) break;
    } catch (error) {
      caseResult.discovery = 'browser-resolution-error';
      caseResult.failure = error instanceof Error ? error.name : 'Error';
      caseResult.finalState = await snapshot().catch(() => null);
      await settleRelayAttributions();
      caseResult.relayResponses = relayResponseEvents.slice(-80);
    }
  }

  const caseSummaries = caseResults.map(result => ({
    mediaType: result.mediaType,
    tmdbId: result.tmdbId,
    ...(result.mediaType === 'tv' ? { season: result.season, episode: result.episode } : {}),
    discovery: result.discovery,
    source3OptionCount: result.source3OptionCount,
    candidates: result.candidates.slice(0, 4).map(option => `${option.id}:${option.type}:${option.quality}`),
    attempts: result.attempts.map(attempt => ({
      id: attempt.option.id,
      success: attempt.success,
      failure: attempt.failure ?? null,
      prefixProbe: attempt.relayPrefix ?? null,
      relay: (attempt.relayResponses ?? []).slice(-3).map(response => ({
        candidateId: response.candidateId,
        status: response.status,
        contentType: response.contentType,
        contentLength: response.contentLength,
        contentRange: response.contentRange,
      })),
      otherSource: (attempt.otherSourceRelayResponses ?? []).slice(-3).map(response => ({
        candidateId: response.candidateId,
        status: response.status,
        contentType: response.contentType,
      })),
      final: attempt.finalState ? {
        source: attempt.finalState.source ? {
          id: attempt.finalState.source.id,
          type: attempt.finalState.source.type,
          quality: attempt.finalState.source.quality,
        } : null,
        playback: attempt.finalState.playback ? {
          timeSec: attempt.finalState.playback.timeSec,
          width: attempt.finalState.playback.width,
          height: attempt.finalState.playback.height,
          decodedFrames: attempt.finalState.playback.decodedFrames,
          errorCode: attempt.finalState.playback.errorCode,
        } : null,
        mediaErrorCode: (attempt.finalState.mediaEvents ?? []).find(event =>
          event.id === attempt.option.id && event.kind === 'video:error')?.errorCode ?? null,
        levels: (attempt.finalState.levels ?? []).map(level => level.height),
        decodedFrameEvents: (attempt.finalState.decodedFrameEvents ?? []).slice(-2).map(frame => ({
          width: frame.width,
          height: frame.height,
          mediaTimeSec: frame.mediaTimeSec,
        })),
      } : null,
    })),
    ...(result.failure ? { failure: result.failure } : {}),
  }));
  for (const caseSummary of caseSummaries) {
    console.log(`::notice title=Nxsha4KCase-${caseSummary.mediaType}-${caseSummary.tmdbId}::${JSON.stringify(caseSummary)}`);
  }
  const summary = {
    success: report.success,
    triedCaseCount: report.triedCaseCount,
    movieCaseCount: caseResults.filter(result => result.mediaType === 'movie').length,
    tvEpisodeCount: caseResults.filter(result => result.mediaType === 'tv').length,
    casesWithSource3Options: caseResults.filter(result => result.source3OptionCount > 0).length,
    casesWithUhdOptions: caseResults.filter(result => result.candidates.length > 0).length,
    confirmed: report.confirmed ? {
      mediaType: report.confirmed.mediaType,
      tmdbId: report.confirmed.tmdbId,
      ...(report.confirmed.mediaType === 'tv'
        ? { season: report.confirmed.season, episode: report.confirmed.episode }
        : {}),
      option: {
        id: report.confirmed.option.id,
        type: report.confirmed.option.type,
        quality: report.confirmed.option.quality,
      },
      selectedLevel: report.confirmed.selectedLevel,
      playback: report.confirmed.state?.playback ?? null,
      decodedFrameEvents: report.confirmed.state?.decodedFrameEvents?.slice(-2) ?? [],
    } : null,
  };
  console.log(`::${report.success ? 'notice' : 'error'} title=Nxsha4KPlayback::${JSON.stringify(summary)}`);
  if (!report.success) process.exitCode = 1;
} catch (error) {
  report.fatalError = error instanceof Error ? error.name : 'Error';
  console.log(`::error title=Nxsha4KPlayback::${JSON.stringify({ success: false, fatalError: report.fatalError, caseResults })}`);
  process.exitCode = 1;
} finally {
  await settleRelayAttributions().catch(() => {});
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
