// Research-only, bounded probe for HindiAnime's owner-authorized API.
// All live requests run in GitHub Actions; this script uses only fixed AniList
// IDs and the four API replicas published by the provider's own frontend.
// Reports omit stream URLs, query strings, headers, and response bodies.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import net from 'node:net';

const API_BASES = [
  'https://beat-anime-api.onrender.com/api/v1',
  'https://beat-anime-api-2.onrender.com/api/v1',
  'https://beat-anime-api-3.onrender.com/api/v1',
  'https://beat-anime-api-4.onrender.com/api/v1',
];
const API_HOSTS = new Set(API_BASES.map((base) => new URL(base).hostname));
const MAX_BODY_BYTES = 512 * 1024;
const TIMEOUT_MS = 20_000;
const REPORT_PATH = process.env.HINDIANIME_REPORT_PATH;
let currentStage = 'startup';
let partialReport = null;
let fatalHandled = false;
async function saveFatal(error) {
  if (fatalHandled) return;
  fatalHandled = true;
  const fatal = { stage: currentStage, errorName: String(error?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'Error' };
  if (partialReport) partialReport.fatal = fatal;
  console.error(`HindiAnime probe stopped at ${fatal.stage} (${fatal.errorName}).`);
  if (REPORT_PATH) {
    await writeFile(REPORT_PATH, JSON.stringify(partialReport || { candidate: 'HindiAnime', fatal }, null, 2)).catch(() => {});
  }
  process.exit(1);
}
process.on('unhandledRejection', (error) => { void saveFatal(error); });
process.on('uncaughtException', (error) => { void saveFatal(error); });
const CANARIES = [
  { title: 'Naruto', tmdbId: '46260', anilistId: '20', season: 1, episode: 1 },
  { title: 'Demon Slayer: Kimetsu no Yaiba', tmdbId: '85937', anilistId: '101922', season: 1, episode: 1 },
  { title: 'Jujutsu Kaisen', tmdbId: '95479', anilistId: '113415', season: 1, episode: 1 },
];
const ALLOWED_PROVIDER_NAMES = new Set(['StreamHG', 'EarnVids']);

function privateIp(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2)) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113);
  }
  if (family === 6) {
    const normalized = address.toLowerCase();
    return normalized === '::' || normalized === '::1' || normalized.startsWith('fc') ||
      normalized.startsWith('fd') || /^fe[89ab]/.test(normalized) ||
      normalized.startsWith('ff') || normalized.startsWith('::ffff:');
  }
  return true;
}

async function publicHttps(raw) {
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.hostname === 'localhost' || url.hostname.endsWith('.localhost') ||
      url.hostname.endsWith('.local')) return false;
  try {
    const addresses = await lookup(url.hostname, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every(({ address }) => !privateIp(address));
  } catch { return false; }
}

async function boundedBody(response, maxBytes = MAX_BODY_BYTES) {
  if (!response.body) return { text: '', bytes: 0, truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const keep = value.subarray(0, Math.max(0, maxBytes - bytes));
      chunks.push(Buffer.from(keep));
      bytes += keep.byteLength;
      if (keep.byteLength !== value.byteLength) { truncated = true; break; }
    }
    if (bytes >= maxBytes) truncated = true;
  } finally {
    if (truncated) await reader.cancel().catch(() => {});
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes, truncated };
}

function sourceList(payload) {
  const rows = payload?.data?.streams || payload?.data?.sources || payload?.data?.servers || [];
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const provider = String(row?.provider || row?.serverName || row?.name || 'Unknown').slice(0, 48);
    const rawUrl = row?.dhls || row?.streamUrl || row?.url || '';
    const mediaType = String(row?.type || row?.format || '').slice(0, 24).toLowerCase();
    const isHls = Boolean(row?.isM3U8 || row?.dhls || /m3u8/i.test(String(rawUrl)) || mediaType.includes('hls'));
    const reported = [row?.language, row?.lang, row?.audio, row?.category, provider]
      .filter((item) => typeof item === 'string')
      .join(' ')
      .toLowerCase();
    return {
      provider,
      supportedProvider: ALLOWED_PROVIDER_NAMES.has(provider),
      isHls,
      hasUrl: typeof rawUrl === 'string' && rawUrl.length > 0,
      reportedHindiHint: /hindi|\bhi\b/.test(reported),
      rawUrl: typeof rawUrl === 'string' ? rawUrl : '',
    };
  });
}

async function fetchApi(index, url) {
  const started = Date.now();
  const result = { apiReplica: index + 1, status: 0, elapsedMs: 0, outcome: 'network-error', sourceCount: 0, providers: [] };
  if (!API_HOSTS.has(new URL(url).hostname)) throw new Error('API host escaped fixed allowlist');
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json', 'User-Agent': 'Elfura-HindiAnime-Qualification/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    result.status = response.status;
    result.elapsedMs = Date.now() - started;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      result.outcome = 'redirect-not-followed';
      return { result, sources: [] };
    }
    const { text, bytes, truncated } = await boundedBody(response);
    result.responseBytes = bytes;
    result.truncated = truncated;
    if (!response.ok) {
      result.outcome = `http-${response.status}`;
      return { result, sources: [] };
    }
    let payload;
    try { payload = JSON.parse(text); } catch {
      result.outcome = 'invalid-json';
      return { result, sources: [] };
    }
    const sources = sourceList(payload);
    result.sourceCount = sources.length;
    result.providers = [...new Set(sources.map((source) => source.provider))].slice(0, 8);
    result.outcome = payload?.status === 200 && sources.some((source) => source.supportedProvider)
      ? 'supported-provider-result'
      : sources.length ? 'other-provider-result' : 'empty-result';
    return { result, sources };
  } catch (error) {
    result.elapsedMs = Date.now() - started;
    result.outcome = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network-error';
    return { result, sources: [] };
  }
}

async function inspectProxy(apiBase, candidate) {
  const mediaUrl = candidate.rawUrl;
  if (!candidate.isHls || !mediaUrl || !(await publicHttps(mediaUrl))) {
    return { attempted: false, reason: candidate.isHls ? 'unsafe-or-missing-media-url' : 'not-an-hls-candidate' };
  }
  const proxy = new URL(`${apiBase}/hindiapi/proxy`);
  proxy.searchParams.set('url', mediaUrl);
  proxy.searchParams.set('referer', 'https://megacloud.blog/');
  if (!API_HOSTS.has(proxy.hostname)) return { attempted: false, reason: 'proxy-host-not-allowlisted' };
  const started = Date.now();
  try {
    const response = await fetch(proxy, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*', 'User-Agent': 'Elfura-HindiAnime-Qualification/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const contentType = (response.headers.get('content-type') || '').split(';')[0].toLowerCase().slice(0, 80);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      return { attempted: true, status: response.status, elapsedMs: Date.now() - started, contentType, outcome: 'redirect-not-followed' };
    }
    const { text, bytes, truncated } = await boundedBody(response);
    if (!response.ok) return { attempted: true, status: response.status, elapsedMs: Date.now() - started, contentType, bytes, outcome: `http-${response.status}` };
    if (!text.trimStart().startsWith('#EXTM3U')) {
      return { attempted: true, status: response.status, elapsedMs: Date.now() - started, contentType, bytes, truncated, outcome: 'not-an-hls-manifest' };
    }
    const lines = text.split(/\r?\n/);
    const audio = lines.filter((line) => /^#EXT-X-MEDIA:/i.test(line) && /\bTYPE=AUDIO\b/i.test(line));
    const languages = [...new Set(audio.map((line) => line.match(/\bLANGUAGE="([^"]+)"/i)?.[1]?.trim().toLowerCase()).filter(Boolean))];
    const hlsHindiTag = languages.some((language) => language === 'hi' || language.startsWith('hi-'));
    return {
      attempted: true,
      status: response.status,
      elapsedMs: Date.now() - started,
      contentType,
      bytes,
      truncated,
      outcome: 'hls-master-or-playlist',
      validManifest: true,
      audioRenditions: audio.length,
      audioLanguages: languages.slice(0, 12),
      hindiLanguageTag: hlsHindiTag,
      videoVariants: lines.filter((line) => /^#EXT-X-STREAM-INF:/i.test(line)).length,
    };
  } catch (error) {
    return { attempted: true, elapsedMs: Date.now() - started, outcome: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network-error' };
  }
}

const report = {
  candidate: 'HindiAnime',
  repository: 'beatanime-hindidubbed/beat-anime-stream',
  identityMode: 'AniList ID + season + episode; numeric TMDB ID recorded only as crosswalk context',
  vantage: 'GitHub Actions runner; not deployed Elfura relay or physical TV',
  requestBudget: { maxApiRequests: CANARIES.length * API_BASES.length, maxProxyRequests: CANARIES.length },
  canaries: [],
};
partialReport = report;
if (REPORT_PATH) await writeFile(REPORT_PATH, JSON.stringify(report, null, 2));
console.log(`HindiAnime probe started: ${CANARIES.length} fixed AniList IDs, ${API_BASES.length} API replicas, at most ${CANARIES.length} proxy reads.`);

for (let canaryIndex = 0; canaryIndex < CANARIES.length; canaryIndex++) {
  const canary = CANARIES[canaryIndex];
  currentStage = `api-${canaryIndex + 1}`;
  const endpoint = (base) => `${base}/hindiapi/episode?anilistId=${encodeURIComponent(canary.anilistId)}&season=${canary.season}&episode=${canary.episode}&type=series`;
  const results = await Promise.all(API_BASES.map((base, index) => fetchApi(index, endpoint(base))));
  const canaryResult = {
    title: canary.title,
    tmdbId: canary.tmdbId,
    anilistId: canary.anilistId,
    season: canary.season,
    episode: canary.episode,
    replicas: results.map((entry) => entry.result),
    proxyManifest: null,
  };
  const preferred = results.find((entry) => entry.sources.some((source) => source.supportedProvider && source.hasUrl));
  const chosen = preferred?.sources.find((source) => source.supportedProvider && source.hasUrl);
  if (preferred && chosen) {
    currentStage = `proxy-${canaryIndex + 1}`;
    const index = preferred.result.apiReplica - 1;
    canaryResult.proxyManifest = await inspectProxy(API_BASES[index], chosen);
    canaryResult.selectedProvider = chosen.provider;
    canaryResult.selectedFormatHint = chosen.isHls ? 'hls' : 'non-hls-or-embed';
    canaryResult.providerReportedHindiHint = chosen.reportedHindiHint;
  }
  report.canaries.push(canaryResult);
  currentStage = `save-canary-${canaryIndex + 1}`;
  if (REPORT_PATH) await writeFile(REPORT_PATH, JSON.stringify(report, null, 2));
}

currentStage = 'finalize';
report.summary = {
  totalApiRequests: report.canaries.reduce((sum, canary) => sum + canary.replicas.length, 0),
  supportedReplicaResults: report.canaries.reduce((sum, canary) => sum + canary.replicas.filter((replica) => replica.outcome === 'supported-provider-result').length, 0),
  uniqueCanariesWithRows: report.canaries.filter((canary) => canary.proxyManifest !== null).length,
  hindiHlsLanguageTags: report.canaries.filter((canary) => canary.proxyManifest?.hindiLanguageTag).length,
};

assert.equal(report.summary.totalApiRequests, CANARIES.length * API_BASES.length, 'probe must stay inside its fixed API request budget');
if (REPORT_PATH) await writeFile(REPORT_PATH, JSON.stringify(report, null, 2));
const summary = [
  '# HindiAnime live qualification — research only',
  '',
  `- Fixed AniList-ID canaries with supported API rows: ${report.summary.uniqueCanariesWithRows}/${CANARIES.length}`,
  `- API replica responses with allowed HindiAnime providers: ${report.summary.supportedReplicaResults}/${report.summary.totalApiRequests}`,
  `- Relayed HLS manifests with an explicit Hindi audio LANGUAGE tag: ${report.summary.hindiHlsLanguageTags}/${CANARIES.length}`,
  '- Provider-reported Hindi hints are kept separate from manifest language metadata.',
  '- This run does not establish decoded spoken Hindi, deployed Elfura relay playback, or repeat-round reliability.',
  '',
  '| Canary | API outcomes (replicas 1–4) | Selected provider | Format | Proxy manifest | Hindi HLS tag |',
  '|---|---|---|---|---|---|',
  ...report.canaries.map((canary) => `| ${canary.title} | ${canary.replicas.map((row) => `${row.outcome}/${row.status || '—'}/${row.elapsedMs}ms`).join(', ')} | ${canary.selectedProvider || '—'} | ${canary.selectedFormatHint || '—'} | ${canary.proxyManifest?.outcome || '—'} (${canary.proxyManifest?.status || '—'}) | ${canary.proxyManifest?.hindiLanguageTag ? 'yes' : 'no/unverified'} |`),
].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFile } = await import('node:fs/promises');
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}
for (const canary of report.canaries) {
  const evidence = {
    title: canary.title,
    anilistId: canary.anilistId,
    replicas: canary.replicas.map(({ apiReplica, status, elapsedMs, outcome, sourceCount, providers }) =>
      ({ apiReplica, status, elapsedMs, outcome, sourceCount, providers })),
    selectedProvider: canary.selectedProvider || null,
    selectedFormatHint: canary.selectedFormatHint || null,
    providerReportedHindiHint: canary.providerReportedHindiHint ?? null,
    proxyManifest: canary.proxyManifest,
  };
  console.log(`::notice title=HindiAnime-${canary.anilistId}::${JSON.stringify(evidence)}`);
}
console.log(`::notice title=HindiAnime-summary::${JSON.stringify(report.summary)}`);
console.log(JSON.stringify(report, null, 2));
