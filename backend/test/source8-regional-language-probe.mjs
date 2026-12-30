// Research-only live probe for one community provider. This is deliberately not
// registered in APPROVED_SOURCES. The module is pinned by the workflow to a
// reviewed MIT-licensed upstream commit, loaded in a clean, secret-free runner,
// and all output is sanitized: no URLs, hosts, headers, or response bodies.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { lookup } from 'node:dns/promises';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const providerPath = process.argv[2];
assert(providerPath, 'provider module path is required');
const MAX_BODY = 64 * 1024;
const MAX_REQUESTS = 100;
const FETCH_TIMEOUT_MS = 12_000;
const candidateName = String(process.env.SOURCE8_CANDIDATE || 'Play4u').slice(0, 32);
const originalConsole = { log: console.log, warn: console.warn, error: console.error };
// Community provider debug output can contain upstream details; keep it out of CI.
console.log = console.warn = console.error = () => {};
const counts = { requests: 0, byStatus: {}, byClass: {}, networkErrors: 0, blockedTargets: 0 };
const originalFetch = globalThis.fetch;

function category(host) {
  const h = String(host || '').toLowerCase();
  if (h === 'api.themoviedb.org' || h === 'api.tmdb.org') return 'metadata';
  if (h === 'api.wing.st' || h === 'api.shegu.st' || h === 'promox.vidnest.fun') return 'provider-api';
  if (h === 'play4u.org' || h.endsWith('.play4u.org') || h === 'vidlink.pro' || h.endsWith('.vidlink.pro')) return 'provider';
  if (h === 'enc-dec.app' || h.endsWith('.enc-dec.app')) return 'id-encoding-service';
  return 'media-or-other';
}
function isPrivateAddress(ip) {
  const version = net.isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) {
    const h = ip.toLowerCase();
    return h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') ||
      /^fe[89ab]/.test(h) || h.startsWith('ff') || h.startsWith('::ffff:');
  }
  return true;
}
async function publicHttps(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    const addresses = await lookup(u.hostname, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every(({ address }) => !isPrivateAddress(address));
  } catch { return false; }
}

// Apply a single bounded timeout and reject private/non-HTTPS destinations,
// including URLs returned by the candidate. No retries are made on 403/429.
globalThis.fetch = async (input, init = {}) => {
  let current = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const originalHeaders = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  let previousOrigin = '';
  try {
    for (let hop = 0; hop <= 5; hop++) {
      let u;
      try { u = new URL(current); } catch { counts.blockedTargets++; throw new Error('blocked-target'); }
      if (!(await publicHttps(current))) { counts.blockedTargets++; throw new Error('blocked-target'); }
      if (counts.requests >= MAX_REQUESTS) {
        counts.requestCapReached = true;
        throw new Error('request-cap');
      }
      const headers = new Headers(originalHeaders);
      if (previousOrigin && previousOrigin !== u.origin) {
        headers.delete('authorization'); headers.delete('cookie'); headers.delete('proxy-authorization');
      }
      counts.requests++;
      const response = await originalFetch(current, { ...init, headers, redirect: 'manual', signal });
      const key = String(response.status);
      counts.byStatus[key] = (counts.byStatus[key] || 0) + 1;
      const group = category(u.hostname);
      counts.byClass[group] ??= {};
      counts.byClass[group][key] = (counts.byClass[group][key] || 0) + 1;
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || hop === 5) return response;
      previousOrigin = u.origin;
      current = new URL(location, u).href;
    }
    throw new Error('redirect-limit');
  } catch (error) {
    if (error.message !== 'blocked-target' && error.message !== 'request-cap') counts.networkErrors++;
    throw error;
  }
};

const require = createRequire(pathToFileURL(path.resolve(providerPath)));
let getStreams;
try { ({ getStreams } = require(path.resolve(providerPath))); }
catch (error) {
  const report = { loadError: error?.name || 'Error' };
  if (process.env.SOURCE8_REPORT_PATH) await writeFile(process.env.SOURCE8_REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`::error title=Source8RegionalLanguageProviderLoad::${report.loadError}`);
  process.exitCode = 1;
}
if (typeof getStreams !== 'function') {
  const report = { loadError: 'missing-getStreams-export' };
  if (process.env.SOURCE8_REPORT_PATH) await writeFile(process.env.SOURCE8_REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`::error title=Source8RegionalLanguageProviderLoad::${report.loadError}`);
  process.exit(1);
}

// Regional-language catalog coverage chosen for the Hindi/Tamil/Telugu/
// Malayalam/Kannada/Bengali screen; IDs are fixed and never title-searched here.
const allCanaries = [
  { type: 'movie', id: '872906' }, // Jawan (Hindi)
  { type: 'movie', id: '579974' }, // RRR (Telugu)
  { type: 'movie', id: '852046' }, // Ponniyin Selvan: Part I (Tamil)
  { type: 'movie', id: '587682' }, // K.G.F: Chapter 2 (Kannada)
  { type: 'movie', id: '34712' },  // Premam (Malayalam)
  { type: 'movie', id: '5801' },   // Pather Panchali (Bengali)
];
const canaryLimit = Number.parseInt(process.env.SOURCE8_CANARY_COUNT || '', 10);
const canaries = Number.isInteger(canaryLimit) && canaryLimit > 0
  ? allCanaries.slice(0, canaryLimit)
  : allCanaries;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const langCodes = [
  ['hindi', 'hi'], ['tamil', 'ta'], ['telugu', 'te'], ['malayalam', 'ml'],
  ['kannada', 'kn'], ['bengali', 'bn'], ['urdu', 'ur'], ['punjabi', 'pa'],
  ['marathi', 'mr'], ['gujarati', 'gu'], ['english', 'en'], ['japanese', 'ja'],
  ['korean', 'ko'], ['spanish', 'es'], ['french', 'fr'], ['arabic', 'ar'],
];
function languageHints(text) {
  const value = String(text || '').toLowerCase();
  return [...new Set(langCodes.filter(([name]) => value.includes(name)).map(([, code]) => code))];
}
function ebmlVint(bytes, offset, keepMarker) {
  if (offset >= bytes.length || bytes[offset] === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(bytes[offset] & mask)) { length++; mask >>= 1; }
  if (length > 8 || offset + length > bytes.length) return null;
  let value = keepMarker ? BigInt(bytes[offset]) : BigInt(bytes[offset] & (mask - 1));
  for (let i = 1; i < length; i++) value = (value << 8n) | BigInt(bytes[offset + i]);
  return { value, length };
}
function matroskaAudioLanguages(bytes) {
  const found = new Set();
  const ID_SEGMENT = 0x18538067n, ID_TRACKS = 0x1654AE6Bn, ID_TRACK_ENTRY = 0xAEn;
  const ID_TRACK_TYPE = 0x83n, ID_LANGUAGE = 0x22B59Cn, ID_LANGUAGE_IETF = 0x22B59Dn;
  const readElements = (start, end, parentId) => {
    let offset = start;
    while (offset < end) {
      const id = ebmlVint(bytes, offset, true);
      if (!id) break;
      const size = ebmlVint(bytes, offset + id.length, false);
      if (!size) break;
      const body = offset + id.length + size.length;
      const unknownSize = size.value === (1n << BigInt(7 * size.length)) - 1n;
      const elementEnd = unknownSize ? end : body + Number(size.value);
      if (elementEnd > end || elementEnd > bytes.length) break;
      if (id.value === ID_TRACK_ENTRY) {
        let type = 0;
        const langs = [];
        let child = body;
        while (child < elementEnd) {
          const childId = ebmlVint(bytes, child, true);
          if (!childId) break;
          const childSize = ebmlVint(bytes, child + childId.length, false);
          if (!childSize) break;
          const childBody = child + childId.length + childSize.length;
          const childEnd = childBody + Number(childSize.value);
          if (childEnd > elementEnd || childEnd > bytes.length) break;
          if (childId.value === ID_TRACK_TYPE && childSize.value > 0n && childSize.value <= 4n) {
            for (let i = childBody; i < childEnd; i++) type = (type << 8) | bytes[i];
          } else if (childId.value === ID_LANGUAGE || childId.value === ID_LANGUAGE_IETF) {
            const language = new TextDecoder().decode(bytes.subarray(childBody, childEnd)).trim().toLowerCase();
            if (language) langs.push(language);
          }
          child = childEnd;
        }
        if (type === 2) langs.forEach(language => found.add(language));
      } else if (id.value === ID_SEGMENT || id.value === ID_TRACKS) {
        readElements(body, elementEnd, id.value);
      }
      offset = elementEnd;
    }
  };
  readElements(0, bytes.length, 0n);
  return [...found].sort();
}
function parsePlaylist(text) {
  const heights = [], bitrates = [], audio = [];
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const resolution = /RESOLUTION=\d+x(\d+)/i.exec(line);
      const bandwidth = /(?:AVERAGE-BANDWIDTH|BANDWIDTH)=(\d+)/i.exec(line);
      if (resolution) heights.push(Number(resolution[1]));
      if (bandwidth) bitrates.push(Number(bandwidth[1]));
    }
    if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(line)) {
      const language = /LANGUAGE="([^"]+)"/i.exec(line)?.[1];
      if (language) audio.push(language.toLowerCase());
    }
  }
  return { isHls: /^\s*#EXTM3U/m.test(text), heights: [...new Set(heights)].sort((a,b)=>b-a),
    maxBitrate: Math.max(0, ...bitrates), audioTrackCount: audio.length,
    manifestLanguages: [...new Set(audio)] };
}
async function readLimitedBytes(response, max = MAX_BODY) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, Math.max(0, max - size));
      chunks.push(chunk); size += chunk.length;
      if (chunk.length !== value.length) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
async function readLimited(response, max = MAX_BODY) {
  return new TextDecoder().decode(await readLimitedBytes(response, max));
}
async function inspectStream(stream) {
  const result = { type: stream?.type || 'unknown', qualityHint: String(stream?.quality || '').slice(0, 24),
    languageHints: languageHints(`${stream?.name || ''} ${stream?.title || ''} ${stream?.quality || ''}`),
    manifestStatus: 0, isHls: false, heights: [], maxBitrate: 0, audioTrackCount: 0, manifestLanguages: [],
    directMediaBytes: 0, directMediaType: '', directMediaRange: false, directMediaAudioLanguages: [],
    segmentStatus: 0, segmentBytes: 0 };
  if (!stream || typeof stream.url !== 'string') return result;
  let manifestUrl;
  try { manifestUrl = new URL(stream.url); } catch { return { ...result, invalidUrl: true }; }
  if (manifestUrl.searchParams.has('type')) manifestUrl.searchParams.set('type', '.m3u8');
  const headers = { ...(stream.headers || {}), Range: 'bytes=0-65535' };
  let response, text, sampled;
  try {
    response = await globalThis.fetch(manifestUrl.href, { headers });
    result.manifestStatus = response.status;
    const contentType = String(response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase().slice(0, 80);
    const contentRange = response.headers.get('content-range') || '';
    sampled = await readLimitedBytes(response);
    text = new TextDecoder().decode(sampled);
    result.directMediaType = contentType;
    result.directMediaRange = response.status === 206 && /^bytes\s+0-/i.test(contentRange);
  } catch (error) { result.error = error.name === 'TimeoutError' ? 'timeout' : error.message === 'blocked-target' ? 'blocked-target' : 'network-error'; return result; }
  const parsed = parsePlaylist(text);
  result.isHls = parsed.isHls; result.heights = parsed.heights;
  result.maxBitrate = parsed.maxBitrate; result.audioTrackCount = parsed.audioTrackCount;
  result.manifestLanguages = parsed.manifestLanguages;
  if (!parsed.isHls && response.status === 206 && result.directMediaRange && sampled.length > 0 &&
      (/^video\//.test(result.directMediaType) || ['application/octet-stream', 'application/vnd.apple.mpegurl'].includes(result.directMediaType))) {
    result.directMediaBytes = sampled.length;
    if (result.directMediaType === 'video/matroska' || result.directMediaType === 'application/octet-stream') {
      result.directMediaAudioLanguages = matroskaAudioLanguages(sampled);
    }
  }
  if (!response.ok || !parsed.isHls) return result;
  let mediaUrl = manifestUrl.href;
  const lines = text.split(/\r?\n/).map(line => line.trim());
  let candidate = '';
  const master = lines.some(line => line.startsWith('#EXT-X-STREAM-INF:'));
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
      candidate = lines.slice(i + 1).find(line => line && !line.startsWith('#')) || '';
      if (candidate) break;
    }
  }
  if (!candidate) candidate = lines.find(line => line && !line.startsWith('#')) || '';
  if (!candidate) return result;
  try { mediaUrl = new URL(candidate, manifestUrl).href; } catch { return result; }
  try {
    let segmentUrl = mediaUrl;
    if (master) {
      const child = await globalThis.fetch(mediaUrl, { headers });
      const childText = await readLimited(child);
      if (!child.ok || !/^\s*#EXTM3U/m.test(childText)) return result;
      const childLines = childText.split(/\r?\n/).map(line => line.trim());
      const segment = childLines.find(line => line && !line.startsWith('#'));
      if (!segment) return result;
      segmentUrl = new URL(segment, mediaUrl).href;
    }
    const media = await globalThis.fetch(segmentUrl, { headers: { ...(stream.headers || {}), Range: 'bytes=0-1023' } });
    result.segmentStatus = media.status;
    result.segmentBytes = (await readLimitedBytes(media, 1024)).byteLength;
  } catch (error) { result.segmentError = error.name === 'TimeoutError' ? 'timeout' : error.message === 'blocked-target' ? 'blocked-target' : 'network-error'; }
  return result;
}

const cases = [];
try {
  for (let index = 0; index < canaries.length; index++) {
    const c = canaries[index];
    const started = Date.now();
    let streams = [];
    try { streams = await getStreams(c.id, c.type, c.season, c.episode); }
    catch (error) { cases.push({ type: c.type, id: c.id, resolveMs: Date.now() - started, error: error.name }); continue; }
    const rows = Array.isArray(streams) ? streams : [];
    const uniqueCount = new Set(rows.map(row => row?.url).filter(Boolean)).size;
    const probes = [];
    // Inspect up to three distinct URLs per title. Provider labels are only
    // used for the separate advertised-language summary; measured languages
    // come exclusively from each fetched HLS manifest.
    const picked = [];
    const seenHints = new Set();
    const seenUrls = new Set();
    for (const row of rows) {
      if (!row?.url || seenUrls.has(row.url)) continue;
      seenUrls.add(row.url);
      picked.push(row);
      languageHints(`${row?.name || ''} ${row?.title || ''} ${row?.quality || ''}`).forEach(code => seenHints.add(code));
      if (picked.length >= 3) break;
    }
    for (const row of picked) probes.push(await inspectStream(row));
    cases.push({ type: c.type, id: c.id, resolveMs: Date.now() - started, streamCount: rows.length,
      distinctUrlCount: uniqueCount, advertisedLanguageCodes: [...seenHints].sort(),
      qualityHints: [...new Set(rows.map(row => String(row?.quality || '').slice(0, 24)))].slice(0, 8), probes });
    if (index + 1 < canaries.length) await sleep(2500);
  }
} finally { globalThis.fetch = originalFetch; }

const allProbes = cases.flatMap(row => row.probes || []);
const providerApiStatuses = counts.byClass['provider-api'] || {};
const providerPageFetches = Object.values(providerApiStatuses).reduce((sum, count) => sum + count, 0);
const summaries = {
  candidate: `${candidateName} research-only; not registered in production`,
  canaryCount: cases.length,
  hlsManifestCount: allProbes.filter(probe => probe.isHls && probe.manifestStatus >= 200 && probe.manifestStatus < 300).length,
  mediaSegmentByteCount: allProbes.filter(probe => probe.segmentStatus >= 200 && probe.segmentStatus < 300 && probe.segmentBytes > 0).length,
  directMediaByteRangeCount: allProbes.filter(probe => probe.directMediaBytes > 0).length,
  directMediaSampledBytes: allProbes.reduce((sum, probe) => sum + (probe.directMediaBytes || 0), 0),
  directMediaTypes: [...new Set(allProbes.filter(probe => probe.directMediaBytes > 0).map(probe => probe.directMediaType))].sort(),
  directMediaAudioTrackLanguages: [...new Set(allProbes.flatMap(probe => probe.directMediaAudioLanguages || []))].sort(),
  directMediaAudioTrackCount: allProbes.reduce((sum, probe) => sum + (probe.directMediaAudioLanguages || []).length, 0),
  measuredAudioTrackCount: allProbes.reduce((sum, probe) => sum + (probe.audioTrackCount || 0), 0),
  measuredLanguages: [...new Set(allProbes.flatMap(probe => probe.manifestLanguages || []))].sort(),
  advertisedOptionLanguages: [...new Set(cases.flatMap(row => row.advertisedLanguageCodes || []))].sort(),
  advertisedOptionLanguageCount: [...new Set(cases.flatMap(row => row.advertisedLanguageCodes || []))].length,
  measuredMultiQualityCount: cases.filter(row => row.probes?.some(probe => probe.heights.length > 1)).length,
  measuredManifestLanguageCount: cases.filter(row => row.probes?.some(probe => probe.manifestLanguages.length > 1)).length,
  maxMeasuredHeight: Math.max(0, ...cases.flatMap(row => (row.probes || []).flatMap(probe => probe.heights || []))),
  maxMeasuredBitrate: Math.max(0, ...cases.flatMap(row => (row.probes || []).map(probe => probe.maxBitrate || 0))),
  providerPageFetches,
  providerPage403: providerApiStatuses['403'] || 0,
  providerPage429: providerApiStatuses['429'] || 0,
  providerPage5xx: Object.entries(providerApiStatuses).filter(([status]) => Number(status) >= 500).reduce((sum,[,count])=>sum+count,0),
  status403: counts.byStatus['403'] || 0,
  status429: counts.byStatus['429'] || 0,
  status5xx: Object.entries(counts.byStatus).filter(([status]) => Number(status) >= 500).reduce((sum,[,count])=>sum+count,0),
  requests: counts.requests, requestCapReached: Boolean(counts.requestCapReached),
  byStatus: counts.byStatus, byClass: counts.byClass,
  networkErrors: counts.networkErrors, blockedTargets: counts.blockedTargets,
};
console.log = originalConsole.log; console.warn = originalConsole.warn; console.error = originalConsole.error;
const report = { summaries, cases };
if (process.env.SOURCE8_REPORT_PATH) await writeFile(process.env.SOURCE8_REPORT_PATH, JSON.stringify(report, null, 2));
console.log(`::notice title=Source8RegionalLanguageSummary::${JSON.stringify(summaries)}`);
console.log(`::notice title=Source8RegionalLanguageCases::${JSON.stringify(cases)}`);
console.log(`SOURCE8-REGIONAL-LANGUAGE-RESULT ${JSON.stringify(summaries)}`);
