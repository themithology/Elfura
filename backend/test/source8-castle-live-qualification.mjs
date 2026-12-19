// GitHub Actions live probe for the local Castle adapter. Emits only canary IDs,
// counts, language codes, and sanitized status; never writes provider URLs,
// headers, payloads, or security-key material into logs/artifacts.
import { writeFile } from 'node:fs/promises';
import { publicUpstreamFetchWithRedirects } from '../../dist/backend/restricted-fetch.js';
import { createCastleAdapter } from '../../dist/backend/sources/castle.js';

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
  return { manifestCount, audioRenditions, languages: [...languages].sort(), segmentBytes };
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
    diagnosticStatus: (() => {
      const status = String(diag.at(-1)?.status || 'no-diagnostic');
      return /^(?:disabled|invalid-query|aborted|metadata-unavailable|security-key-unavailable|no-exact-catalogue-match|episode-not-found|candidates|no-playable-hls|request-cap|api-rejected|empty-response|provider-error|http-\d+)$/.test(status)
        ? status : 'provider-error';
    })(),
  });
  await sleep(350);
}
const summary = {
  canaryCount: results.length,
  candidates: results.reduce((sum, row) => sum + row.candidateCount, 0),
  manifests: results.reduce((sum, row) => sum + row.inspections.reduce((n, item) => n + (item.manifestCount || 0), 0), 0),
  segmentBytes: results.reduce((sum, row) => sum + row.inspections.reduce((n, item) => n + (item.segmentBytes || 0), 0), 0),
  distinctMeasuredManifestLanguages: [...new Set(results.flatMap(row => row.inspections.flatMap(item => item.languages || [])))].sort(),
  results,
};
if (process.env.SOURCE8_REPORT_PATH) {
  await writeFile(process.env.SOURCE8_REPORT_PATH, JSON.stringify(summary, null, 2));
}
console.log(`::notice title=CastleLocalAdapterLive::${JSON.stringify({
  canaries: summary.canaryCount,
  candidates: summary.candidates,
  manifests: summary.manifests,
  segmentBytes: summary.segmentBytes,
  measuredManifestLanguages: summary.distinctMeasuredManifestLanguages,
})}`);
if (summary.candidates === 0 || summary.manifests === 0 || summary.segmentBytes === 0) process.exitCode = 1;
