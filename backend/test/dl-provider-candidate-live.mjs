import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { lookup } from 'node:dns/promises';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDownloadMirror } from '../../dist/backend/dl/providers/fourkhdhub.js';

const providerPath = process.argv[2];
assert(providerPath, 'pinned provider module path is required');
const providerName = String(process.env.DL_CANDIDATE_NAME || 'unknown').slice(0, 48);
const MAX_REQUESTS = 140;
const MAX_REDIRECTS = 5;
const MAX_CANDIDATES_PER_TITLE = 8;
const MAX_RESOLVER_TARGETS_PER_CANDIDATE = 4;
const requestCounts = { count: 0, blocked: 0, errors: 0, statuses: {}, hosts: {} };
const originalFetch = globalThis.fetch;
const originalConsole = { log: console.log, warn: console.warn, error: console.error };
console.log = console.warn = console.error = () => {};

function privateAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) {
    const value = address.toLowerCase();
    return value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') || /^fe[89ab]/.test(value) || value.startsWith('ff') || value.startsWith('::ffff:');
  }
  return true;
}
async function safeUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const addresses = await lookup(url.hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => privateAddress(address))) return null;
    return url;
  } catch { return null; }
}
async function guardedFetch(input, init = {}) {
  let current = input instanceof Request ? input.url : String(input);
  const baseHeaders = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('candidate request timed out')), 12_000);
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  let previousOrigin = '';
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const url = await safeUrl(current);
      if (!url) { requestCounts.blocked++; throw new Error('blocked public HTTPS destination'); }
      if (requestCounts.count >= MAX_REQUESTS) throw new Error('candidate request cap reached');
      requestCounts.count++;
      requestCounts.hosts[url.hostname] = (requestCounts.hosts[url.hostname] || 0) + 1;
      const headers = new Headers(baseHeaders);
      if (previousOrigin && previousOrigin !== url.origin) {
        headers.delete('authorization'); headers.delete('cookie'); headers.delete('proxy-authorization');
      }
      const response = await originalFetch(url, { ...init, headers, redirect: 'manual', signal });
      requestCounts.statuses[response.status] = (requestCounts.statuses[response.status] || 0) + 1;
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) return response;
      previousOrigin = url.origin;
      current = new URL(location, url).href;
    }
    throw new Error('redirect limit reached');
  } catch (error) {
    if (error.name !== 'AbortError' && !String(error.message).includes('blocked') && !String(error.message).includes('cap')) requestCounts.errors++;
    throw error;
  } finally { clearTimeout(timeout); }
}
globalThis.fetch = guardedFetch;

const require = createRequire(pathToFileURL(path.resolve(providerPath)));
let providerModule;
try { providerModule = require(path.resolve(providerPath)); }
catch (error) {
  console.log = originalConsole.log;
  const missingModule = /Cannot find module '([^']+)'/.exec(String(error?.message || ''))?.[1] || '';
  const report = { provider: providerName, load_error: error?.code || error?.name || 'Error', missing_module: missingModule.slice(0, 80) };
  console.log(JSON.stringify(report));
  console.log(`::warning title=DL candidate ${providerName}::${JSON.stringify(report)}`);
  if (process.env.DL_CANDIDATE_REPORT) await writeFile(process.env.DL_CANDIDATE_REPORT, `${JSON.stringify(report, null, 2)}\n`);
  process.exit(0);
}
const getStreams = providerModule?.getStreams;
if (typeof getStreams !== 'function') {
  console.log = originalConsole.log;
  const report = { provider: providerName, load_error: 'no-getStreams-export', exports: Object.keys(providerModule || {}).slice(0, 20) };
  console.log(JSON.stringify(report));
  console.log(`::warning title=DL candidate ${providerName}::${JSON.stringify(report)}`);
  if (process.env.DL_CANDIDATE_REPORT) await writeFile(process.env.DL_CANDIDATE_REPORT, `${JSON.stringify(report, null, 2)}\n`);
  process.exit(0);
}

const canaries = [
  { type: 'movie', id: '27205', title: 'Inception', year: '2010', language: 'English' },
  { type: 'movie', id: '872906', title: 'Jawan', year: '2023', language: 'Hindi' },
  { type: 'movie', id: '579974', title: 'RRR', year: '2022', language: 'Telugu' },
  { type: 'movie', id: '852046', title: 'Ponniyin Selvan: Part I', year: '2022', language: 'Tamil' },
  { type: 'movie', id: '587682', title: 'K.G.F: Chapter 2', year: '2022', language: 'Kannada' },
  { type: 'movie', id: '34712', title: 'Premam', year: '2015', language: 'Malayalam' },
  { type: 'tv', id: '1399', title: 'Game of Thrones S01E01', year: '2011', language: 'English', season: 1, episode: 1 },
  { type: 'tv', id: '83100', title: 'Mirzapur S01E01', year: '2018', language: 'Hindi', season: 1, episode: 1 },
];
const languageWords = ['hindi', 'telugu', 'tamil', 'kannada', 'malayalam', 'bengali', 'punjabi', 'marathi', 'urdu', 'english', 'japanese', 'korean', 'arabic', 'spanish', 'french'];
function languageEvidence(stream) {
  const text = `${stream?.name || ''} ${stream?.title || ''} ${stream?.quality || ''} ${stream?.language || ''}`.toLowerCase();
  return languageWords.filter((word) => text.includes(word));
}
function normalizeIdentity(value) { return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' '); }
function identityEvidence(row, sample) {
  const labels = [row?.name, row?.title, row?.filename, row?.fileName].filter((value) => typeof value === 'string').join(' ');
  const fileField = [row?.filename, row?.fileName, row?.file_name, row?.releaseFilename].find((value) => typeof value === 'string' && value.trim());
  const fileLine = /📄\s*(.+?)(?=\s+(?:🌐|💎|📦|🏷️|🔗)\s|$)/u.exec(labels)?.[1] || '';
  const evidence = String(fileField || fileLine).trim();
  const wanted = normalizeIdentity(sample.type === 'tv' ? sample.title.replace(/\s+S\d{2}E\d{2}$/i, '') : sample.title);
  const yearPattern = /(?:^|[ ._[(])((?:19|20)\d{2})(?=$|[ ._\])])/;
  const yearMatchFound = yearPattern.exec(evidence);
  const year = yearMatchFound?.[1] || '';
  const yearMatch = year === sample.year;
  const episodePattern = new RegExp(`(?:s0*${sample.season}e0*${sample.episode}|season\\s*0*${sample.season}\\s*episode\\s*0*${sample.episode}|\\b${sample.season}x0*${sample.episode}\\b)`, 'i');
  const anyEpisode = /(?:s\d{1,3}e\d{1,4}|season\s*\d+\s*episode\s*\d+)/i.exec(evidence);
  const episodeMatch = sample.type !== 'tv' ? !anyEpisode : episodePattern.test(evidence);
  const titleSegment = sample.type === 'tv' && anyEpisode ? evidence.slice(0, anyEpisode.index) : yearMatchFound ? evidence.slice(0, yearMatchFound.index) : '';
  const titleMatch = Boolean(evidence && wanted && normalizeIdentity(titleSegment) === wanted);
  const explicitType = String(row?.type || row?.mediaType || row?.media_type || '').toLowerCase();
  const inferredType = sample.type === 'tv' ? Boolean(anyEpisode) : !anyEpisode;
  const typeMatch = explicitType ? explicitType === sample.type : inferredType;
  return { verified: titleMatch && yearMatch && episodeMatch && typeMatch, title_match: titleMatch, year_match: yearMatch, type_match: typeMatch, episode_match: episodeMatch, evidence: evidence.slice(0, 160) };
}
async function readMkvPrefix(raw) {
  let response;
  try {
    response = await guardedFetch(raw, { headers: { range: 'bytes=0-3', 'user-agent': 'Mozilla/5.0 (compatible; ElfuraDlCandidateResearch/1.0)' } });
    const finalUrl = response.url ? await safeUrl(response.url) : null;
    const contentType = String(response.headers.get('content-type') || '').split(';')[0].slice(0, 80);
    if (![200, 206].includes(response.status) || !finalUrl || (response.status === 206 && !/^bytes\s+0-/i.test(response.headers.get('content-range') || ''))) {
      await response.body?.cancel().catch(() => {});
      return { verified: false, result: 'http_or_redirect_rejected', status: response.status, host: finalUrl?.hostname || '', contentType };
    }
    const reader = response.body?.getReader();
    if (!reader) return { verified: false, result: 'empty_body', status: response.status, host: finalUrl.hostname, contentType };
    const chunks = []; let length = 0;
    try {
      while (length < 4) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value.subarray(0, 4 - length));
        length += Math.min(value.byteLength, 4 - length);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const prefix = Buffer.concat(chunks).subarray(0, 4);
    const isMkv = prefix.equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    return { verified: isMkv, result: isMkv ? 'mkv_ebml_header_confirmed' : 'not_mkv_bytes', status: response.status, host: finalUrl.hostname, contentType, bytesRead: prefix.length };
  } catch (error) {
    await response?.body?.cancel().catch(() => {});
    return { verified: false, result: error.name === 'AbortError' ? 'timeout' : 'fetch_failed', error: error.name || 'Error' };
  }
}

// CloudStream's pinned VegaMovies implementation returns V-Cloud pages, not
// file URLs. Follow the public V-Cloud page's documented double-base64 target,
// then test its server links and the shared HubCloud/HubDrive resolver.
function cheerioLoad(html) { return globalThis.cheerio.load(html); }
function htmlText(html) { const $ = cheerioLoad(html); $('script,style').remove(); return $('body').text().replace(/\s+/g, ' ').trim(); }
function linksFromHtml(html, baseUrl) {
  const $ = cheerioLoad(html); const out = [];
  $('a[href]').each((_index, element) => {
    const raw = $(element).attr('href');
    if (!raw) return;
    try { out.push({ url: new URL(raw.replace(/&amp;/gi, '&'), baseUrl).toString(), text: $(element).text().replace(/\s+/g, ' ').trim().slice(0, 120) }); } catch { /* malformed */ }
  });
  return out;
}
async function boundedHtml(raw, referer = '') {
  let response;
  try {
    response = await guardedFetch(raw, { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.5', 'user-agent': 'Mozilla/5.0 (compatible; ElfuraDlCandidateResearch/1.0)', ...(referer ? { referer } : {}) } });
    const type = String(response.headers.get('content-type') || '').split(';')[0].slice(0, 80);
    if (!response.ok || !response.body || !/html|text/i.test(type)) { await response.body?.cancel().catch(() => {}); return null; }
    const reader = response.body.getReader(); const chunks = []; let size = 0;
    try {
      while (size <= 1_000_000) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1_000_000) { await reader.cancel().catch(() => {}); return null; }
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return { text: Buffer.concat(chunks, size).toString('utf8'), url: response.url || raw };
  } catch { await response?.body?.cancel().catch(() => {}); return null; }
}
async function vcloudTargets(raw) {
  const start = await safeUrl(raw);
  if (!start || !/(?:vcloud|v-cloud)/i.test(start.hostname)) return [];
  const first = await boundedHtml(raw);
  if (!first) return [];
  let next = '';
  const $first = cheerioLoad(first.text);
  if (start.pathname.includes('/video/')) next = $first('div.vd > center > a[href]').first().attr('href') || '';
  if (!next) {
    const script = $first('script').toArray().map((element) => $first(element).html() || '').find((text) => text.includes('atob')) || '';
    const encoded = /atob\s*\(\s*atob\s*\(\s*['"]([^'"]+)['"]/i.exec(script)?.[1] || '';
    if (/^[A-Za-z0-9+/=_-]{8,4096}$/.test(encoded)) {
      try {
        const once = Buffer.from(encoded, 'base64').toString('utf8');
        const decoded = Buffer.from(once, 'base64').toString('utf8');
        if (decoded.startsWith('https://')) next = decoded;
        else if (decoded.startsWith('/')) next = new URL(decoded, first.url).toString();
      } catch { /* malformed V-Cloud payload */ }
    }
  }
  if (!next) return [];
  try { next = new URL(next, first.url).toString(); } catch { return []; }
  if (!await safeUrl(next)) return [];
  const second = await boundedHtml(next, first.url);
  if (!second) return [next];
  const targets = linksFromHtml(second.text, second.url).filter(({ url, text }) => /(?:download|fsl|mega|buzz|pixeldrain|gofile|hubcloud|hubdrive|\.mkv\b)/i.test(`${text} ${url}`)).map(({ url }) => {
    try {
      const u = new URL(url); const parts = u.pathname.split('/').filter(Boolean);
      const id = (parts[0] === 'u' || parts[0] === 'file') ? parts[1] : '';
      return id && /pixeldrain\.(?:com|dev)$/i.test(u.hostname) ? `https://${u.hostname}/api/file/${id}?download` : u.toString();
    } catch { return ''; }
  }).filter(Boolean);
  const pxl = /var\s+pxl\s*=\s*['"]([^'"]+)['"]/i.exec(second.text)?.[1];
  if (pxl) {
    try {
      const u = new URL(pxl.replace(/&amp;/gi, '&'), second.url); const parts = u.pathname.split('/').filter(Boolean);
      const id = (parts[0] === 'u' || parts[0] === 'file') ? parts[1] : '';
      if (id && /pixeldrain\.(?:com|dev)$/i.test(u.hostname)) targets.push(`https://${u.hostname}/api/file/${id}?download`);
    } catch { /* malformed PixelDrain hint */ }
  }
  return [...new Set(targets)].slice(0, MAX_RESOLVER_TARGETS_PER_CANDIDATE);
}
async function resolveAndVerify(raw) {
  const direct = await readMkvPrefix(raw);
  if (direct.verified) return { verified: true, stage: 'provider_url_is_mkv', primary: direct, final_checks: [] };
  const start = await safeUrl(raw);
  const targets = await vcloudTargets(raw);
  if (start && /(?:hubcloud|hubdrive|greenmotors|greenmountmotors)/i.test(start.hostname)) {
    try { targets.push(...await resolveDownloadMirror(raw, guardedFetch)); } catch { /* bounded native resolver can fail independently */ }
  }
  const uniqueTargets = [...new Set(targets)];
  const finalChecks = [];
  for (const target of uniqueTargets.slice(0, MAX_RESOLVER_TARGETS_PER_CANDIDATE)) {
    let mirrors = [];
    try { mirrors = await resolveDownloadMirror(target, guardedFetch); } catch { /* continue bounded resolver traversal */ }
    for (const finalUrl of (mirrors.length ? mirrors : [target]).slice(0, MAX_RESOLVER_TARGETS_PER_CANDIDATE)) {
      const verification = await readMkvPrefix(finalUrl);
      finalChecks.push({ host: (await safeUrl(finalUrl))?.hostname || '', verification });
      if (verification.verified) return { verified: true, stage: 'vcloud_or_mirror_resolved_to_mkv', primary: direct, final_checks: finalChecks };
    }
  }
  return { verified: false, stage: targets.length ? 'resolver_targets_not_mkv' : direct.contentType === 'text/html' ? 'html_intermediate_not_resolved' : 'provider_url_not_mkv', primary: direct, target_count: uniqueTargets.length, final_checks: finalChecks };
}
const results = [];
for (const sample of canaries) {
  const started = Date.now();
  try {
    const streams = await Promise.race([
      getStreams(sample.id, sample.type, sample.season, sample.episode),
      new Promise((_, reject) => setTimeout(() => reject(new Error('provider title timeout')), 22_000)),
    ]);
    const rows = Array.isArray(streams) ? streams : [];
    const seen = new Set(); const candidates = [];
    for (const row of rows) {
      const raw = typeof row?.url === 'string' ? row.url : '';
      if (!raw || seen.has(raw)) continue;
      seen.add(raw);
      candidates.push({ row, raw });
      if (candidates.length >= MAX_CANDIDATES_PER_TITLE) break;
    }
    const checked = [];
    for (const { row, raw } of candidates) {
      checked.push({ name: String(row.name || row.title || row.filename || row.fileName || '').slice(0, 120), identity: identityEvidence(row, sample), language_evidence: languageEvidence(row), verification: await resolveAndVerify(raw) });
    }
    const verifiedIdentityMkv = checked.some((item) => item.identity.verified && item.verification.verified);
    const verifiedBytes = checked.some((item) => item.verification.verified);
    results.push({ ...sample, result: verifiedIdentityMkv ? 'verified_direct_mkv' : verifiedBytes ? 'mkv_bytes_identity_unverified' : rows.length ? 'streams_without_verified_mkv' : 'no_candidates', stream_count: rows.length, checked });
  } catch (error) {
    results.push({ ...sample, result: 'upstream_unavailable', stream_count: 0, error: error.name || 'provider-error' });
  }
  results.at(-1).resolve_ms = Date.now() - started;
}
globalThis.fetch = originalFetch;
console.log = originalConsole.log; console.warn = originalConsole.warn; console.error = originalConsole.error;
const verifiedCount = results.filter((row) => row.result === 'verified_direct_mkv').length;
const bytesOnlyCount = results.filter((row) => row.result === 'mkv_bytes_identity_unverified').length;
const report = { provider: providerName, tested_at: new Date().toISOString(), title_count: canaries.length, verified_title_count: verifiedCount, mkv_bytes_without_identity_count: bytesOnlyCount, verified_direct_mkv: verifiedCount > 0, requests: requestCounts, results };
console.log(JSON.stringify(report, null, 2));
console.log(`::warning title=DL candidate ${providerName}::${JSON.stringify({ verified_title_count: verifiedCount, mkv_bytes_without_identity_count: bytesOnlyCount, requests: requestCounts.count, results: results.map(({ title, result, stream_count, checked }) => ({ title, result, stream_count, verified_bytes: checked?.some((item) => item.verification.verified) || false, identity_verified: checked?.some((item) => item.identity.verified && item.verification.verified) || false, identity_signals: [...new Set((checked || []).map((item) => `${item.identity.title_match ? 'title' : ''}${item.identity.year_match ? '+year' : ''}${item.identity.type_match ? '+type' : ''}${item.identity.episode_match ? '+episode' : ''}`))], resolver_stages: [...new Set((checked || []).map((item) => item.verification.stage))], media_types: [...new Set((checked || []).flatMap((item) => [item.verification.primary?.contentType, ...(item.verification.final_checks || []).map((check) => check.verification.contentType)]).filter(Boolean))], http_results: [...new Set((checked || []).flatMap((item) => [item.verification.primary?.result, ...(item.verification.final_checks || []).map((check) => check.verification.result)]).filter(Boolean))], languages: [...new Set((checked || []).flatMap((item) => item.language_evidence))] })) }).replaceAll('%', '%25').replaceAll('\\r', '%0D').replaceAll('\\n', '%0A')}`);
for (const row of results) {
  const evidence = { provider: providerName, title: row.title, year: row.year, type: row.type, season: row.season || null, episode: row.episode || null, result: row.result, candidates: (row.checked || []).map((item) => ({ name: item.name, title_match: item.identity.title_match, year_match: item.identity.year_match, type_match: item.identity.type_match, episode_match: item.identity.episode_match, file_evidence: item.identity.evidence, mkv_bytes: item.verification.verified, resolver_stage: item.verification.stage, primary_result: item.verification.primary?.result || '', language: item.language_evidence })) };
  console.log(`::notice title=DL candidate title evidence::${JSON.stringify(evidence).replaceAll('%', '%25').replaceAll('\\r', '%0D').replaceAll('\\n', '%0A')}`);
}
if (process.env.DL_CANDIDATE_REPORT) await writeFile(process.env.DL_CANDIDATE_REPORT, `${JSON.stringify(report, null, 2)}\n`);
