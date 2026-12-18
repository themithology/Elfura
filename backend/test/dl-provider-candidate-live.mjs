import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { lookup } from 'node:dns/promises';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const providerPath = process.argv[2];
assert(providerPath, 'pinned provider module path is required');
const providerName = String(process.env.DL_CANDIDATE_NAME || 'unknown').slice(0, 48);
const MAX_REQUESTS = 100;
const MAX_REDIRECTS = 5;
const MAX_CANDIDATES_PER_TITLE = 3;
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
      checked.push({ name: String(row.name || row.title || '').slice(0, 120), language_evidence: languageEvidence(row), verification: await readMkvPrefix(raw) });
    }
    results.push({ ...sample, result: checked.some((item) => item.verification.verified) ? 'verified_direct_mkv' : rows.length ? 'streams_without_verified_mkv' : 'no_candidates', stream_count: rows.length, checked });
  } catch (error) {
    results.push({ ...sample, result: 'upstream_unavailable', stream_count: 0, error: error.name || 'provider-error' });
  }
  results.at(-1).resolve_ms = Date.now() - started;
}
globalThis.fetch = originalFetch;
console.log = originalConsole.log; console.warn = originalConsole.warn; console.error = originalConsole.error;
const verifiedCount = results.filter((row) => row.result === 'verified_direct_mkv').length;
const report = { provider: providerName, tested_at: new Date().toISOString(), title_count: canaries.length, verified_title_count: verifiedCount, verified_direct_mkv: verifiedCount > 0, requests: requestCounts, results };
console.log(JSON.stringify(report, null, 2));
console.log(`::warning title=DL candidate ${providerName}::${JSON.stringify({ verified_title_count: verifiedCount, results: results.map(({ title, result, stream_count, checked }) => ({ title, result, stream_count, verified_bytes: checked?.some((item) => item.verification.verified) || false, media_types: [...new Set((checked || []).map((item) => item.verification.contentType).filter(Boolean))], http_results: [...new Set((checked || []).map((item) => item.verification.result))], languages: [...new Set((checked || []).flatMap((item) => item.language_evidence))] })) }).replaceAll('%', '%25').replaceAll('\\r', '%0D').replaceAll('\\n', '%0A')}`);
if (process.env.DL_CANDIDATE_REPORT) await writeFile(process.env.DL_CANDIDATE_REPORT, `${JSON.stringify(report, null, 2)}\n`);
