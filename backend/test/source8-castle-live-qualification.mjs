// GitHub Actions live probe for the local Castle adapter and the complete
// production path (registry -> manifest verification -> sealed relay -> player).
// Emits only canary IDs, counts, language codes, and sanitized HTTP status data.
import { writeFile } from 'node:fs/promises';
import { createBackendServer } from '../../dist/backend/index.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
import { publicUpstreamFetchWithRedirects } from '../../dist/backend/restricted-fetch.js';
import { createCastleAdapter } from '../../dist/backend/sources/castle.js';
import { fetchTmdbMetadata } from '../../dist/backend/tmdb.js';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const CANARIES = [
  { type: 'movie', tmdbId: '550', title: 'Fight Club', year: '1999' },
  { type: 'movie', tmdbId: '693134', title: 'Dune: Part Two', year: '2024' },
  { type: 'movie', tmdbId: '872906', title: 'Jawan', year: '2023' },
  { type: 'movie', tmdbId: '579974', title: 'RRR', year: '2022' },
  { type: 'tv', tmdbId: '1399', title: 'Game of Thrones', year: '2011', season: 1, episode: 1 },
  { type: 'tv', tmdbId: '37854', title: 'One Piece', year: '1999', season: 1, episode: 1 },
];
const MAX_MANIFEST_BYTES = 160 * 1024;
const MAX_SEGMENT_BYTES = 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function readPrefix(response, limit) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, Math.min(value.byteLength, limit - size));
      chunks.push(part); size += part.byteLength;
      if (part.byteLength !== value.byteLength) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function audioEvidence(text) {
  const languages = new Set();
  let renditions = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!/^#EXT-X-MEDIA:/i.test(line) || !/\bTYPE=AUDIO\b/i.test(line)) continue;
    renditions++;
    const match = /(?:^|,)LANGUAGE="([^"]+)"/i.exec(line.slice(line.indexOf(':') + 1));
    if (match) languages.add(match[1].toLowerCase());
  }
  return { renditions, languages: [...languages].sort() };
}

function nextPlaylistOrSegment(text, base) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const audio = lines.find(line => /^#EXT-X-MEDIA:/i.test(line) && /\bTYPE=AUDIO\b/i.test(line));
  if (audio) {
    const uri = /(?:^|,)URI="([^"]+)"/i.exec(audio.slice(audio.indexOf(':') + 1))?.[1];
    if (uri) return { url: new URL(uri, base).href, manifest: true };
  }
  const plain = lines.filter(line => !line.startsWith('#'));
  const uri = plain[0];
  if (!uri) return null;
  return { url: new URL(uri, base).href, manifest: /\.m3u8(?:$|[?#])/i.test(uri) };
}

async function inspectCandidate(candidate) {
  let url = candidate.url;
  let headers = candidate.headers || {};
  const languages = new Set();
  let audioRenditions = 0;
  let manifestCount = 0;
  let segmentBytes = 0;
  const playlistDurationsSec = [];
  let completePlaylist = false;
  for (let depth = 0; depth < 3; depth++) {
    const response = await publicUpstreamFetchWithRedirects(url, {
      method: 'GET', headers, signal: AbortSignal.timeout(9000),
    }, { maxRedirects: 2 });
    if (!response.ok) { await response.body?.cancel().catch(() => {}); break; }
    const bytes = await readPrefix(response, MAX_MANIFEST_BYTES);
    const text = new TextDecoder().decode(bytes);
    if (!text.startsWith('#EXTM3U')) {
      segmentBytes = bytes.byteLength;
      break;
    }
    manifestCount++;
    const playlistDuration = text.split(/\r?\n/).reduce((sum, line) => {
      const match = /^#EXTINF:([0-9]+(?:\.[0-9]+)?)/i.exec(line.trim());
      return sum + (match ? Number(match[1]) : 0);
    }, 0);
    if (playlistDuration > 0) playlistDurationsSec.push(Math.round(playlistDuration));
    if (/^#EXT-X-ENDLIST\s*$/im.test(text)) completePlaylist = true;
    const evidence = audioEvidence(text);
    audioRenditions = Math.max(audioRenditions, evidence.renditions);
    for (const lang of evidence.languages) languages.add(lang);
    const next = nextPlaylistOrSegment(text, response.url || url);
    if (!next) break;
    url = next.url;
    headers = candidate.headers || {};
    if (!next.manifest) {
      const segment = await publicUpstreamFetchWithRedirects(url, {
        method: 'GET', headers: { ...headers, Range: `bytes=0-${MAX_SEGMENT_BYTES - 1}` },
        signal: AbortSignal.timeout(9000),
      }, { maxRedirects: 2 });
      segmentBytes = (await readPrefix(segment, MAX_SEGMENT_BYTES)).byteLength;
      break;
    }
  }
  return { manifestCount, audioRenditions, languages: [...languages].sort(), segmentBytes, playlistDurationsSec, completePlaylist };
}

async function probePlayer(mediaPath) {
  for (const key of [
    'ELFURA_CITADEL_ENABLED', 'ELFURA_MULTIMOVIES_ENABLED', 'ELFURA_NXSHA_ENABLED',
    'ELFURA_VIDLY_ENABLED', 'ELFURA_ANIMESALT_ENABLED', 'ELFURA_PROVIDER_POOL_ENABLED',
    'ELFURA_ANIXO_ENABLED',
  ]) process.env[key] = '0';
  process.env.ELFURA_CASTLE_ENABLED = '1';
  process.env.OPENSUBTITLES_ENABLED = '0';
  const config = loadBackendConfig({ ...process.env, ELFURA_SECRET: 'source8-live-probe-secret-2026' });
  const app = createBackendServer({ ...config, isProd: false, requireToken: false, resolveTimeoutMs: 30_000 });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let registryDiagnostic = null;
  const serverDiagnostics = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    const line = args.map(String).join(' ');
    if (/\[elfura-resolve\].*(?:NO STREAMS|runtime mismatch)/.test(line) && serverDiagnostics.length < 4) serverDiagnostics.push(line.slice(0, 240));
    originalWarn(...args);
  };
  if (mediaPath.startsWith('tv/')) {
    try {
      const diagnostics = await app.registry.diagnosePlayback({ type: 'tv', tmdbId: '1399', season: 1, episode: 1 });
      const castle = diagnostics.adapters.find(adapter => adapter.id === 'source-8');
      const episodeMeta = await fetchTmdbMetadata(config.tmdb, { type: 'tv', tmdbId: '1399', season: 1, episode: 1 });
      registryDiagnostic = castle ? {
        expectedRuntimeMin: episodeMeta.runtime ?? null,
        raw: castle.raw,
        retained: castle.retained,
        manifestReachable: castle.manifestReachable,
        types: castle.types,
        error: castle.error,
        claimedLanguages: [...new Set((castle.options || []).map(option => option.claimedAudio).filter(Boolean))].sort(),
        manifestStatuses: [...new Set((castle.options || []).map(option => option.manifestStatus).filter(Boolean))].sort(),
        measuredDurationsSec: [...new Set((castle.options || []).map(option => option.probe?.durationSec).filter(value => Number.isFinite(value)))].sort((a, b) => a - b),
      } : { missingAdapter: true };
    } catch (error) {
      registryDiagnostic = { error: error instanceof Error ? error.name : 'diagnostic-error' };
    }
  }
  const relay = [];
  const api = [];
  const pageErrors = [];
  let browser;
  let state = null;
  let documentStatus = null;
  let playback = false;
  try {
    browser = await chromium.launch({
      executablePath: await chromiumBinary.executablePath(),
      args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(15_000);
    await page.route('**qz.eringosanfract.com/**', route => route.fulfill({
      status: 200, contentType: 'application/javascript', body: '/* external ads stubbed for playback audit */',
    }));
    page.on('pageerror', error => { if (pageErrors.length < 12) pageErrors.push(error.name || 'page-error'); });
    page.on('response', async response => {
      let url;
      try { url = new URL(response.url()); } catch { return; }
      if (url.origin !== base) return;
      const item = { path: url.pathname, status: response.status(), contentType: response.headers()['content-type'] || '' };
      if (url.pathname.startsWith('/api/v1/') && api.length < 12) {
        try {
          const rawBody = await response.text();
          let body = {};
          try { body = JSON.parse(rawBody); } catch { /* keep only safe response metadata below */ }
          const options = Array.isArray(body.sources) ? body.sources : Array.isArray(body.options) ? body.options : [];
          api.push({
            ...item,
            queryKeys: [...new URL(response.url()).searchParams.keys()].sort(),
            responseHint: typeof body.reason === 'string' ? body.reason : typeof body.error === 'string' ? body.error : 'non-json-or-no-error',
            optionCount: options.length,
            sourceIds: [...new Set(options.map(option => option.sourceId).filter(Boolean))],
            reportedLanguages: [...new Set(options.flatMap(option => option.reportedAudioLangs || []).filter(Boolean))].sort(),
            measuredLanguages: [...new Set(options.flatMap(option => option.availableAudioLangs || []).filter(Boolean))].sort(),
          });
        } catch { api.push({ ...item, body: 'unreadable' }); }
      }
      /* Playback response detail is limited to path, query-key names, counts,
         source ids, language codes, and a short error hint. */
      if (url.pathname === '/api/v1/stream' && relay.length < 30) relay.push(item);
    });
    const documentResponse = await page.goto(`${base}/embed/${mediaPath}?source=source-8&autoplay=1&muted=1`, {
      waitUntil: 'domcontentloaded', timeout: 30_000,
    });
    documentStatus = documentResponse?.status() ?? null;
    try {
      await page.waitForFunction(() => {
        const video = window.__elfura?.player?.video;
        return video && video.currentTime >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
      }, null, { timeout: 75_000 });
      playback = true;
    } catch { /* preserve state and network diagnostics below */ }
    state = await page.evaluate(() => {
      const player = window.__elfura?.player;
      const video = player?.video;
      const options = typeof player?.getSources === 'function' ? player.getSources() : [];
      return {
        currentSourceId: player?.currentSource?.sourceId || null,
        currentTime: Number.isFinite(video?.currentTime) ? video.currentTime : 0,
        width: video?.videoWidth || 0,
        height: video?.videoHeight || 0,
        readyState: video?.readyState || 0,
        paused: video?.paused ?? true,
        candidateCount: Array.isArray(options) ? options.length : 0,
        sourceIds: [...new Set((Array.isArray(options) ? options : []).map(option => option?.sourceId).filter(Boolean))],
        reportedLanguages: [...new Set((Array.isArray(options) ? options : []).flatMap(option => option?.reportedAudioLangs || []).filter(Boolean))].sort(),
        measuredLanguages: [...new Set((Array.isArray(options) ? options : []).flatMap(option => option?.availableAudioLangs || []).filter(Boolean))].sort(),
      };
    }).catch(() => null);
  } catch (error) {
    state = { failure: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'browser-error' };
  } finally {
    console.warn = originalWarn;
    await browser?.close().catch(() => {});
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
  }
  return { playback, state, documentStatus, api, relay, pageErrors, registryDiagnostic, serverDiagnostics };
}

const adapter = createCastleAdapter({ enabled: () => true });
const results = [];
for (const canary of CANARIES) {
  const diag = [];
  const result = await adapter.resolve({ ...canary, diag, signal: AbortSignal.timeout(25_000) });
  const candidates = result.candidates.slice(0, 3);
  const inspections = [];
  for (const candidate of candidates) {
    try { inspections.push(await inspectCandidate(candidate)); }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      const category = /blocked/i.test(message) ? 'blocked-target'
        : /timeout|timed out/i.test(message) ? 'timeout' : 'fetch-error';
      inspections.push({ error: category });
    }
  }
  results.push({
    tmdbId: canary.tmdbId,
    type: canary.type,
    candidateCount: result.candidates.length,
    claimedLanguageCodes: [...new Set(result.candidates.map(candidate => candidate.claimedAudioLang).filter(Boolean))].sort(),
    inspections,
    diagnosticDetail: String(diag.at(-1)?.detail || '').slice(0, 160),
    diagnosticStatus: (() => {
      const status = String(diag.at(-1)?.status || 'no-diagnostic');
      return /^(?:disabled|invalid-query|aborted|metadata-unavailable|security-key-unavailable|no-exact-catalogue-match|episode-not-found|candidates|no-playable-hls|request-cap|api-rejected|empty-response|provider-error|http-\d+)$/.test(status)
        ? status : 'provider-error';
    })(),
  });
  await sleep(350);
}
const playbackRounds = [];
for (let round = 1; round <= 3; round++) {
  const movie = await probePlayer('movie/550');
  const tv = await probePlayer('tv/1399/1/1');
  playbackRounds.push({ movie, tv });
  if (round < 3) await sleep(15_000);
}
const playerMovie = playbackRounds[0].movie;
const playerTv = playbackRounds[0].tv;
const player = { movie: playerMovie, tv: playerTv };
const roundEvidence = playbackRounds.map(({ movie, tv }, index) => ({
  round: index + 1,
  moviePlayed: movie.playback,
  movieSource: movie.state?.currentSourceId ?? null,
  tvPlayed: tv.playback,
  tvSource: tv.state?.currentSourceId ?? null,
  tvSeconds: Number((tv.state?.currentTime ?? 0).toFixed(2)),
  movieRelay200: movie.relay.some(row => row.status === 200),
  tvRelay200: tv.relay.some(row => row.status === 200),
}));
const summary = {
  canaryCount: results.length,
  candidates: results.reduce((sum, row) => sum + row.candidateCount, 0),
  manifests: results.reduce((sum, row) => sum + row.inspections.reduce((n, item) => n + (item.manifestCount || 0), 0), 0),
  segmentBytes: results.reduce((sum, row) => sum + row.inspections.reduce((n, item) => n + (item.segmentBytes || 0), 0), 0),
  distinctClaimedLanguageCodes: [...new Set(results.flatMap(row => row.claimedLanguageCodes))].sort(),
  distinctMeasuredManifestLanguages: [...new Set(results.flatMap(row => row.inspections.flatMap(item => item.languages || [])))].sort(),
  player,
  playerRounds: roundEvidence,
  results,
};
if (process.env.SOURCE8_REPORT_PATH) {
  await writeFile(process.env.SOURCE8_REPORT_PATH, JSON.stringify(summary, null, 2));
}
console.log(`::notice title=CastleSource8Live::${JSON.stringify({
  adapter: {
    canaries: results.map(row => ({
      tmdbId: row.tmdbId, type: row.type, candidates: row.candidateCount,
      claimedLanguageCodes: row.claimedLanguageCodes,
      manifests: row.inspections.reduce((count, item) => count + (item.manifestCount || 0), 0),
      sampledSegmentBytes: row.inspections.reduce((count, item) => count + (item.segmentBytes || 0), 0),
      ...(row.tmdbId === '1399' ? {
        playlistDurationsSec: [...new Set(row.inspections.flatMap(item => item.playlistDurationsSec || []))].sort((a, b) => a - b),
        completePlaylists: row.inspections.filter(item => item.completePlaylist).length,
      } : {}),
      measuredManifestLanguages: [...new Set(row.inspections.flatMap(item => item.languages || []))].sort(),
      diagnosticStatus: row.diagnosticStatus,
      ...(row.tmdbId === '37854' ? { diagnosticDetail: row.diagnosticDetail } : {}),
    })),
    totalCandidates: summary.candidates,
    totalManifests: summary.manifests,
    totalSampledSegmentBytes: summary.segmentBytes,
    claimedLanguageCodes: summary.distinctClaimedLanguageCodes,
    measuredManifestLanguages: summary.distinctMeasuredManifestLanguages,
  },
    players: {
      movie: {
        playback: playerMovie.playback,
        documentStatus: playerMovie.documentStatus,
        state: { currentSourceId: playerMovie.state?.currentSourceId, candidateCount: playerMovie.state?.candidateCount, currentTime: playerMovie.state?.currentTime },
        relayStatuses: playerMovie.relay.map(row => row.status),
        pageErrorCount: playerMovie.pageErrors.length,
      },
      tv: {
        playback: playerTv.playback,
        documentStatus: playerTv.documentStatus,
        state: { currentSourceId: playerTv.state?.currentSourceId, candidateCount: playerTv.state?.candidateCount, currentTime: playerTv.state?.currentTime },
        playbackApi: playerTv.api.filter(row => row.path === '/api/v1/playback').map(row => ({ status: row.status, responseHint: row.responseHint })),
        relayStatuses: playerTv.relay.map(row => row.status),
        pageErrorCount: playerTv.pageErrors.length,
        registryDiagnostic: playerTv.registryDiagnostic,
      },
      rounds: roundEvidence,
    },
})}`);
const movieLanguageChoices = playerMovie.state?.reportedLanguages?.length || 0;
if (summary.candidates === 0 || summary.manifests === 0 || summary.segmentBytes === 0 ||
    !playbackRounds.every(({ movie, tv }) =>
      movie.playback && movie.state?.currentSourceId === 'source-8' &&
      movie.relay.some(row => row.status >= 200 && row.status < 300) &&
      tv.playback && tv.state?.currentSourceId === 'source-8' &&
      tv.relay.some(row => row.status >= 200 && row.status < 300)) ||
    movieLanguageChoices < 2) {
  process.exitCode = 1;
}
