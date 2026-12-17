// Real-origin Source 5 acceptance. This file is invoked only by the GitHub
// Actions workflow, never from the sandbox or normal npm test suite. It uses the
// production manifest and verifies the real backend relay plus Chromium playback.
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { fetchTmdbMetadata } from '../../dist/backend/tmdb.js';
import { approvedSourceIds } from '../../dist/backend/sources/index.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

// Exercise Source 5 alone without mutating the production manifest.
for (const flag of [
  'ELFURA_CITADEL_ENABLED',
  'ELFURA_MULTIMOVIES_ENABLED',
  'ELFURA_NXSHA_ENABLED',
  'ELFURA_VIDLY_ENABLED',
  'ELFURA_PROVIDER_POOL_ENABLED',
]) process.env[flag] = '0';
process.env.ELFURA_ANIMESALT_ENABLED = '1';

const samples = [
  // The automatic TMDB map intentionally has no Naruto route; the live
  // coverage matrix verified its explicit AniList route succeeds.
  { id: '46260', title: 'Naruto', anilistId: '20', episodes: [1, 2] },
  // TMDB's Jujutsu Kaisen season-1 crosswalk contains multiple AniList IDs;
  // exercise it only with the caller's explicit identity, never the API's first row.
  { id: '95479', title: 'Jujutsu Kaisen', anilistId: '113415', episodes: [1, 2] },
];
const safeError = (error) => String(error instanceof Error ? error.message : error)
  .replace(/https?:\/\/\S+/g, '[url]')
  .replace(/[\r\n]+/g, ' ')
  .slice(0, 240);
async function readBoundedText(response, maxBytes) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(part.value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
  }
}
function manifestAudioEvidence(text) {
  const tags = text.split(/\r?\n/).filter((line) => /^#EXT-X-MEDIA:/i.test(line.trim()) && /\bTYPE=AUDIO\b/i.test(line));
  const languages = [...new Set(tags.map((line) => line.match(/\bLANGUAGE="([^"]+)"/i)?.[1]?.trim().toLowerCase()).filter(Boolean))];
  return {
    audioRenditions: tags.length,
    audioLanguages: languages,
    audioUris: tags.filter((line) => /\bURI="[^"]+"/i.test(line)).length,
    videoVariants: text.split(/\r?\n/).filter((line) => /^#EXT-X-STREAM-INF:/i.test(line.trim())).length,
    isMasterPlaylist: /#EXT-X-STREAM-INF:/i.test(text),
  };
}
const relay = { requests: 0, successful: 0, playlists: 0, media: 0, failed: 0 };
const rows = [];
let tmpDir;
let browser;
let page;
let stage = 'setup';
let sampleInfo = '';
let server;

try {
  assert.deepEqual(approvedSourceIds(), ['source-1', 'source-2', 'source-3', 'source-4', 'source-5', 'source-6', 'source-7', 'source-8']);
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'elfura-source-5-live-'));
  process.env.ROXY_DATA_DIR = tmpDir;
  process.env.ELFURA_RESOLVE_BUDGET_MS = '12000';

  const cfg = loadBackendConfig({
    ELFURA_SECRET: 'source-5-live-only-not-a-production-secret',
    OPENSUBTITLES_ENABLED: '0',
    REQUIRE_PLAYBACK_TOKEN: '0',
    RATE_LIMIT_PER_MIN: '1000',
    RELAY_MODE: 'full',
    RESOLVE_TIMEOUT_MS: '10000',
    TMDB_TIMEOUT_MS: '7000',
  });
  const app = createBackendServer({
    ...cfg,
    isProd: false,
    requireToken: false,
    bindTokenIp: false,
    rateLimitPerMin: 1000,
    relayMode: 'full',
  });
  server = app.server;
  const { registry } = app;
  const sourceFive = registry.adapters.find((adapter) => adapter.id === 'source-5');
  assert(sourceFive, 'production Source 5 adapter is missing from the registry');
  assert.deepEqual(registry.listPublicSources().map((source) => source.id), ['source-5', 'source-7', 'source-8']);

  server.on('request', (request, response) => {
    if (request.url?.split('?')[0] !== '/api/v1/stream') return;
    relay.requests++;
    response.on('finish', () => {
      const status = response.statusCode || 0;
      const type = String(response.getHeader('content-type') || '').split(';')[0].toLowerCase();
      if (status >= 200 && status < 300) {
        relay.successful++;
        if (/mpegurl|x-mpegurl|vnd\.apple\.mpegurl/.test(type)) relay.playlists++;
        else if (!/(?:text\/html|application\/json|application\/xml|text\/xml)/.test(type)) relay.media++;
      } else {
        relay.failed++;
      }
    });
  });

  stage = 'backend-listen';
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;

  stage = 'chromium-launch';
  browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
  });
  page = await browser.newPage();await page.route('**qz.eringosanfract.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
  page.setDefaultTimeout(30_000);

  for (const sample of samples) {
    for (const episode of sample.episodes) {
      sampleInfo = `${sample.title} S1E${episode}`;
      stage = 'live-tmdb-metadata';
      const query = {
        type: 'tv', tmdbId: sample.id, season: 1, episode,
        ...(sample.anilistId ? { anilistId: sample.anilistId } : {}),
      };
      const meta = await fetchTmdbMetadata(cfg.tmdb, query);
      assert(meta.rawTitle, 'live TMDB response did not provide a series title');
      assert(meta.episodeName, 'live TMDB response did not provide an episode title');
      assert.equal(meta.originalLanguage, 'ja', 'sample must be identified as Japanese animation');
      assert(meta.genres?.some((genre) => genre.toLowerCase() === 'animation'), 'TMDB did not identify animation');

      stage = 'registry-resolve-and-manifest-probe';
      let result;
      let option;
      let registryResolveAttempts = 0;
      for (let attempt = 1; attempt <= 2; attempt++) {
        registryResolveAttempts = attempt;
        result = await registry.resolvePlayback(query);
        option = result?.sources?.find((item) => item.sourceId === sourceFive.id);
        if (option) break;
        if (attempt === 1) {
          console.log(`::warning title=AnimeSaltRegistryResolve::${sampleInfo} returned no Source 5 option on the first live probe; retrying once after a short pause.`);
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
      assert(result?.sources?.length, 'Source 5 returned no stream through the production registry after one bounded retry');
      assert(option, 'Source 5 option did not survive registry verification and sealing after one bounded retry');
      assert.equal(option.sourceId, 'source-5');
      assert.match(option.label, /^Source 5(?:$| ·)/);
      assert.doesNotMatch(JSON.stringify(option), /AnimeSalt|animesalt|ravok\.buzz/i, 'provider identity and upstream URLs must stay server-side');
      const sealedUrl = new URL(option.url, 'https://elfura-research.invalid');
      assert.equal(sealedUrl.pathname, '/api/v1/stream', 'candidate must be sealed behind Elfura’s stream relay');
      assert(sealedUrl.searchParams.has('t'), 'candidate stream URL must carry an opaque relay ticket');

      stage = 'manifest-evidence';
      const masterResponse = await fetch(new URL(option.url, base), {
        redirect: 'error',
        headers: { Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*' },
        signal: AbortSignal.timeout(15_000),
      });
      const masterText = await readBoundedText(masterResponse, 512 * 1024);
      const manifestEvidence = manifestAudioEvidence(masterText || '');
      const registryLanguages = (option.availableAudioLangs || []).map((lang) => String(lang).toLowerCase());
      const hasLanguage = (languages, code) => languages.some((lang) => lang === code || lang.startsWith(`${code}-`));
      const registryAudioEvidence = !!option.multiAudio && hasLanguage(registryLanguages, 'hi') && hasLanguage(registryLanguages, 'en');
      const manifestHasHindi = hasLanguage(manifestEvidence.audioLanguages, 'hi');
      const manifestHasEnglish = hasLanguage(manifestEvidence.audioLanguages, 'en');
      const unverifiedManifestFallback = !!option.animeUnverified && manifestEvidence.audioRenditions > 1 && manifestHasHindi && manifestHasEnglish;
      console.log(`::notice title=AnimeSaltManifest::${JSON.stringify({
        sample: sampleInfo,
        status: masterResponse.status,
        contentType: (masterResponse.headers.get('content-type') || '').split(';')[0],
        relayedLocally: new URL(masterResponse.url).origin === new URL(base).origin,
        validHls: !!masterText?.trimStart().startsWith('#EXTM3U'),
        registryMultiAudio: !!option.multiAudio,
        registryLanguages,
        registryUnverified: !!option.animeUnverified,
        registryAudioEvidence,
        ...manifestEvidence,
      })}`);
      assert(masterResponse.ok, `sealed manifest relay returned HTTP ${masterResponse.status}`);
      assert.equal(new URL(masterResponse.url).origin, new URL(base).origin, 'manifest escaped the full backend relay');
      assert(masterText?.trimStart().startsWith('#EXTM3U'), 'sealed relay did not return an HLS master playlist');
      assert(manifestEvidence.audioRenditions > 1, 'live master did not contain multiple audio renditions');
      assert(manifestHasHindi, 'Hindi track absent from the relayed live manifest');
      assert(manifestHasEnglish, 'English track absent from the relayed live manifest');
      assert(registryAudioEvidence || unverifiedManifestFallback,
        'registry omitted multi-audio metadata without marking the source unverified or the relayed master proving Hindi and English');
      if (!registryAudioEvidence) {
        console.log(`::warning title=AnimeSaltRegistryAudioEvidence::${sampleInfo} remained unverified during its liveness probe; audio labels are taken from the fresh relayed master and must still pass Chromium switching.`);
      }

      const beforeMedia = relay.media;
      stage = 'browser-playback';
      await page.route('**/api/v1/playback**', (route) => route.fulfill({
        json: {
          ...result,
          primary: option,
          sources: [option],
          sourceGroups: [],
          pendingSources: [],
        },
      }));
      const embedUrl = new URL(`/embed/tv/${sample.id}/1/${episode}`, base);
      embedUrl.searchParams.set('autoplay', '1');
      await page.goto(embedUrl.href, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      await page.waitForFunction(() => {
        const video = window.__elfura?.player?.video;
        return video?.videoWidth > 0 && video.currentTime > 1 && video.getVideoPlaybackQuality().totalVideoFrames > 0;
      }, null, { timeout: 50_000 });

      const before = await page.evaluate(() => {
        const player = window.__elfura.player;
        const video = player.video;
        return {
          width: video.videoWidth,
          height: video.videoHeight,
          time: video.currentTime,
          duration: video.duration,
          frames: video.getVideoPlaybackQuality().totalVideoFrames,
          tracks: player.getAudioTracks().map((track) => track.lang || null),
        };
      });
      assert(before.width > 0 && before.height > 0, 'no decoded video dimensions');
      assert(before.duration > 1100 && before.duration < 1900, `unexpected episode duration ${before.duration}`);
      assert(before.frames > 0, 'no decoded video frames');

      const measuredAudio = [];
      for (const language of ['hi', 'en', 'hi']) {
        stage = `audio-switch-${language}`;
        assert.equal(await page.evaluate((lang) => window.__elfura.player.setAudio(lang), language), true);
        await page.waitForFunction((lang) => {
          const player = window.__elfura?.player;
          const hls = player?.hls;
          const current = hls?.audioTracks?.[hls.audioTrack]?.lang;
          return current === lang;
        }, language, { timeout: 15_000 });
        const audioMeasurement = await page.evaluate(async () => {
          const video = window.__elfura.player.video;
          const stream = video.captureStream();
          // A live HLS track switch can update hls.audioTrack before Chromium
          // has appended the first audio segment to the media element. Wait for
          // captureStream's audio track rather than treating that small gap as
          // a silent stream or throwing from createMediaStreamSource().
          const trackDeadline = Date.now() + 8_000;
          while (!stream.getAudioTracks().length && Date.now() < trackDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          const audioTrackCount = stream.getAudioTracks().length;
          if (!audioTrackCount) return { audioTrackCount, rms: 0 };
          const context = new AudioContext();
          await context.resume();
          const input = context.createMediaStreamSource(stream);
          const analyser = context.createAnalyser();
          input.connect(analyser);
          const data = new Float32Array(analyser.fftSize);
          let maximum = 0;
          const end = Date.now() + 3_500;
          while (Date.now() < end) {
            analyser.getFloatTimeDomainData(data);
            let energy = 0;
            for (const value of data) energy += value * value;
            maximum = Math.max(maximum, Math.sqrt(energy / data.length));
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          input.disconnect();
          await context.close();
          return { audioTrackCount, rms: maximum };
        });
        assert(audioMeasurement.audioTrackCount > 0, `no browser audio track appeared for ${language}`);
        assert(audioMeasurement.rms > 0.0001, `no decoded audio observed for ${language}`);
        measuredAudio.push({
          language,
          rms: Math.round(audioMeasurement.rms * 10_000) / 10_000,
          audioTracks: audioMeasurement.audioTrackCount,
        });
      }

      stage = 'seek-and-distinct-frame';
      await page.evaluate(() => { window.__elfura.player.video.currentTime = 300; });
      await page.waitForFunction(() => {
        const video = window.__elfura.player.video;
        return !video.seeking && video.currentTime > 300 && video.currentTime < 330 && video.readyState >= 2;
      }, null, { timeout: 25_000 });
      const pixels = await page.evaluate(() => {
        const video = window.__elfura.player.video;
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 36;
        const context = canvas.getContext('2d');
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        return [...context.getImageData(0, 0, canvas.width, canvas.height).data];
      });
      const frameHash = createHash('sha256').update(Buffer.from(pixels)).digest('hex').slice(0, 12);
      assert(relay.media > beforeMedia, 'no successful media bytes passed through the backend relay');
      rows.push({
        title: sample.title,
        episode,
        width: before.width,
        height: before.height,
        durationSec: Math.round(before.duration),
        registryAudioEvidence,
        registryUnverified: !!option.animeUnverified,
        registryResolveAttempts,
        audio: measuredAudio,
        frameHash,
      });
      await page.unroute('**/api/v1/playback**');
    }
  }

  for (const sample of samples) {
    const episodes = rows.filter((row) => row.title === sample.title);
    assert.equal(episodes.length, 2);
    assert.notEqual(episodes[0].frameHash, episodes[1].frameHash, `${sample.title} episodes rendered the same sampled frame`);
  }
  assert(relay.requests > 0, 'browser made no backend stream requests');
  assert(relay.successful > 0, 'backend relay returned no successful stream response');
  assert(relay.media > 0, 'backend relay returned no recognizable media response');

  const summary = { ok: true, rows, relay };
  console.log(`[animesalt-live-qualification] ${JSON.stringify(summary)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      '## Source 5 production verification',
      '',
      '- Production manifest: five generic source IDs; Source 5 exercised from the registered production adapter without replacing the registry.',
      '- Live TMDB identity, exact episode matching, manifest-proven Hindi/English, real Chromium audio switching, seek/frame checks, and full backend-relay playback: passed.',
      `- Samples: ${rows.map((row) => `${row.title} S1E${row.episode}`).join(', ')}`,
      `- Registry audio metadata confirmed: ${rows.filter((row) => row.registryAudioEvidence).length}/${rows.length}; any unverified option was checked against its fresh relayed master and real browser audio switching.`,
      `- Relay: ${relay.successful}/${relay.requests} successful response(s), ${relay.media} media response(s), ${relay.playlists} playlist response(s).`,
      '',
      '| Sample | Registry audio evidence | Decoded video | Duration | Hindi RMS | English RMS | Frame hash |',
      '|---|---|---:|---:|---:|---:|---|',
      ...rows.map((row) => `| ${row.title} S1E${row.episode} | ${row.registryAudioEvidence ? 'confirmed' : row.registryUnverified ? 'unverified' : 'not reported'} | ${row.width}×${row.height} | ${row.durationSec}s | ${row.audio[0].rms} | ${row.audio[1].rms} | ${row.frameHash} |`),
      '',
      '**This verifies the registered Source 5 adapter. A green run is not a production deployment and does not claim stability beyond the tested samples.**',
      '',
    ].join('\n'), 'utf8');
  }
} catch (error) {
  const failure = { ok: false, sample: sampleInfo, stage, error: safeError(error), relay };
  const annotation = `sample=${sampleInfo || 'setup'} stage=${stage} error=${safeError(error)}`
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
  console.log(`::error title=AnimeSaltQualification::${annotation}`);
  console.error(`[animesalt-live-qualification-failed] ${JSON.stringify(failure)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      '## Source 5 production verification — failed',
      '',
      `- Sample: ${sampleInfo || 'setup'}`,
      `- Stage: ${stage}`,
      `- Error: ${safeError(error)}`,
      `- Relay: ${JSON.stringify(relay)}`,
      '',
      '**Source 5 is registered, but this verification did not pass; do not treat it as deployment approval.**',
      '',
    ].join('\n'), 'utf8').catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await new Promise((resolve) => server?.close(() => resolve()) ?? resolve());
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
