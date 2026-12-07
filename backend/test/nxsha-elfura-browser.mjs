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

try {
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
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

  step = 'observe URL-selected Hindi playback';
  await page.evaluate(() => {
    const player = window.__elfura.player;
    window.__hiStartupAudioFragmentsBuffered = 0;
    player.hls?.on('hlsFragBuffered', (_event, data) => {
      const selected = player.hls?.audioTracks?.[player.hls.audioTrack];
      if (data.frag?.type === 'audio' && /^(hi|hin)(-|$)/i.test(selected?.lang || '') &&
          data.frag.level === player.hls?.audioTrack) {
        window.__hiStartupAudioFragmentsBuffered++;
      }
    });
  });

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

  step = 'Hindi URL startup selection';
  await page.waitForFunction(() => {
    const player = window.__elfura?.player;
    const selected = player?.hls?.audioTracks?.[player.hls.audioTrack];
    return /^(hi|hin)(-|$)/i.test(selected?.lang || '') &&
      /^(hi|hin)(-|$)/i.test(player?.getState?.().audioLang || '');
  }, null, { timeout: 20_000 });
  await page.waitForFunction(() => window.__hiStartupAudioFragmentsBuffered > 0, null, { timeout: 35_000 });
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

  report = { success: true, requestedLanguage: 'hi', hindiStartup, switched, ...state };
  console.log(`::notice title=NxshaBrowser::${JSON.stringify(report)}`);
} catch (error) {
  const state = page ? await browserSnapshot().catch(() => null) : null;
  report = {
    success: false,
    step,
    error: error instanceof Error ? error.name : 'Error',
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
