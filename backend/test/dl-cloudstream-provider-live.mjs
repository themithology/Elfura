import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeTitle, safePublicHttpsUrl } from '../../dist/backend/dl/helpers.js';
import { resolveDownloadMirror, verifyMkvBytes } from '../../dist/backend/dl/providers/fourkhdhub.js';

const require = createRequire(path.join(process.env.DL_RESEARCH_DEPS || process.cwd(), 'package.json'));
const cheerio = require('cheerio');
const reportPath = process.env.DL_CLOUDSTREAM_REPORT;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const requestTally = { requests: 0, blocked: 0, statuses: {} };

function privateIp(address) {
  const type = net.isIP(address);
  if (type === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (type === 6) {
    const ip = address.toLowerCase();
    return ip === '::' || ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || /^fe[89ab]/.test(ip) || ip.startsWith('ff') || ip.startsWith('::ffff:');
  }
  return true;
}
async function publicUrl(raw) {
  const url = safePublicHttpsUrl(String(raw));
  if (!url) return null;
  try {
    const addresses = await lookup(url.hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => privateIp(address))) return null;
    return url;
  } catch { return null; }
}
async function safeFetch(input, init = {}) {
  let current;
  try { current = input instanceof Request ? input.url : String(input); } catch { throw new Error('bad URL'); }
  let headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  let origin = '';
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const url = await publicUrl(current);
    if (!url || requestTally.requests >= 220) { requestTally.blocked += 1; throw new Error('public URL rejected or cap hit'); }
    requestTally.requests += 1;
    if (origin && origin !== url.origin) { headers.delete('authorization'); headers.delete('cookie'); }
    const response = await fetch(url, { ...init, headers, redirect: 'manual', signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(9000)]) : AbortSignal.timeout(9000) });
    requestTally.statuses[response.status] = (requestTally.statuses[response.status] || 0) + 1;
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location || hop === MAX_REDIRECTS) return response;
    origin = url.origin;
    current = new URL(location, url).toString();
  }
  throw new Error('redirect cap');
}
async function page(url) {
  const origin = new URL(url).origin;
  const response = await safeFetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', accept: 'text/html,application/xhtml+xml,*/*;q=0.5', referer: `${origin}/`, origin } });
  if (!response.ok || !response.body || Number(response.headers.get('content-length') || 0) > MAX_PAGE_BYTES) {
    await response.body?.cancel().catch(() => {}); return { html: '', url: response.url || url, status: response.status, error: 'http_or_size_rejected' };
  }
  const reader = response.body.getReader(); const chunks = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_PAGE_BYTES) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return { html: Buffer.concat(chunks.map((x) => Buffer.from(x)), length).toString('utf8'), url: response.url || url };
}
function stripType(title) {
  return String(title || '').replace(/\b(?:19|20)\d{2}\b/g, ' ').replace(/\b(?:season|series)\s*\d{0,3}\b/gi, ' ')
    .replace(/\bs\d{1,3}e\d{1,4}\b/gi, ' ').replace(/\b(?:360|480|576|720|1080|1440|2160)p\b/gi, ' ')
    .replace(/\b(?:hq|hdrip|webrip|web-dl|bluray|blu-ray|hdtc|camrip|dual[ -]?audio|multi[ -]?audio|x264|x265|hevc|h\.265|h\.264)\b/gi, ' ')
    .replace(/[\[\](){}]/g, ' ').replace(/\s+/g, ' ').trim();
}
function titleMatch(candidate, sample) {
  const wanted = new Set([sample.title, sample.originalTitle].filter(Boolean).map((x) => normalizeTitle(x)));
  const raw = String(candidate || '');
  const yearMatch = /\b(?:19|20)\d{2}\b/.exec(raw);
  const candidateYear = yearMatch?.[0] || '';
  const core = yearMatch ? raw.slice(0, yearMatch.index) : stripType(raw);
  const clean = normalizeTitle(stripType(core));
  const yearOk = sample.type === 'tv' || !sample.year || !candidateYear || candidateYear === String(sample.year);
  return wanted.has(clean) && yearOk;
}
function seasonMatch(candidate, sample) {
  if (sample.type !== 'tv') return true;
  const matches = [...String(candidate || '').matchAll(/\b(?:season\s*|s)0*(\d{1,3})\b/gi)].map((x) => Number(x[1]));
  return matches.length > 0 && matches.every((season) => season === sample.season);
}
function linksIn(html, baseUrl) {
  const $ = cheerio.load(html);
  const rows = [];
  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;
    try { rows.push({ href: new URL(href, baseUrl).toString(), text: $(element).text().replace(/\s+/g, ' ').trim(), outer: $.html(element) }); } catch { /* ignore */ }
  });
  return rows;
}
function caseList() {
  return [
    { provider: 'MoviesDrive (TojiX)', base: 'https://new3.moviesdrive.cyou', search: (base, title) => `${base}/search/${encodeURIComponent(title).replace(/%20/g, '+')}`, selector: 'div.movies-grid a[href]', titleSelector: 'p.poster-title', movie: { type: 'movie', title: 'Inception', originalTitle: 'Inception', year: '2010' }, tv: [
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 1 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 2 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 2, episode: 1 },
    ] },
    { provider: 'MoviesMod (TojiX)', base: 'https://moviesmod.fi', search: (base, title) => `${base}/?s=${encodeURIComponent(title)}%20`, selector: 'article.latestPost.excerpt', titleSelector: 'h2.title a', movie: { type: 'movie', title: 'Inception', originalTitle: 'Inception', year: '2010' }, tv: [
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 1 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 2 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 2, episode: 1 },
    ] },
    { provider: 'DesireMovies (TojiX)', base: 'https://1desiremovies.xyz', search: (base, title) => `${base}/?s=${encodeURIComponent(title)}`, selector: 'article, .movie, .post', titleSelector: 'h2 a, h3 a, .title a', movie: { type: 'movie', title: 'Jawan', originalTitle: 'Jawan', year: '2023' }, tv: [
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 1 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 2 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 2, episode: 1 },
    ] },
    { provider: 'KatMovieHD (TojiX)', base: 'https://new.katmoviehd.top', search: (base, title) => `${base}/?s=${encodeURIComponent(title)}`, selector: 'article, .movie, .post', titleSelector: 'h2 a, h3 a, .title a', movie: { type: 'movie', title: 'Jawan', originalTitle: 'Jawan', year: '2023' }, tv: [
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 1 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 2 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 2, episode: 1 },
    ] },
    { provider: 'Movies4u (TojiX)', base: 'https://movies4u.gp', search: (base, title) => `${base}/?s=${encodeURIComponent(title)}`, selector: 'article, .movie, .post', titleSelector: 'h2 a, h3 a, .title a', movie: { type: 'movie', title: 'Jawan', originalTitle: 'Jawan', year: '2023' }, tv: [
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 1 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 1, episode: 2 },
      { type: 'tv', title: 'Mirzapur', originalTitle: 'Mirzapur', year: '2018', season: 2, episode: 1 },
    ] },
  ];
}
async function resolveLinks(rawLinks) {
  const direct = [];
  for (const link of rawLinks.slice(0, 12)) {
    const url = await publicUrl(link.href);
    if (!url) continue;
    if (/\.mkv(?:$|[?#])/i.test(url.href)) direct.push(url.href);
    if (/(?:hubcloud|hubdrive|pixeldrain)/i.test(url.hostname)) direct.push(...await resolveDownloadMirror(url.href, safeFetch));
    if (/mdrive\.lol\/archive\//i.test(url.href)) {
      const archive = await page(url.href);
      if (!archive) continue;
      for (const mirror of linksIn(archive.html, archive.url).slice(0, 10)) {
        if (/(?:hubcloud|hubdrive|pixeldrain)/i.test(mirror.href)) direct.push(...await resolveDownloadMirror(mirror.href, safeFetch));
      }
    }
  }
  return [...new Set(direct)].slice(0, 16);
}
async function probe(site, sample) {
  const result = { provider: site.provider, type: sample.type, title: sample.title, season: sample.season || null, episode: sample.episode || null, search_status: 'error', search_http_status: 0, search_titles: [], matched_pages: 0, identity_matches: 0, detail_identity_matches: 0, episode_matches: 0, direct_mkv_bytes: 0, errors: [] };
  try {
    const search = site.search(site.base, sample.title);
    const searchPage = await page(search);
    if (!searchPage) { result.search_status = 'fetch_failed'; return result; }
    result.search_http_status = searchPage.status || 200;
    if (searchPage.error) { result.search_status = searchPage.error; return result; }
    result.search_status = 'ok';
    const $ = cheerio.load(searchPage.html);
    const rows = [];
    $(site.selector).each((_, element) => {
      const card = $(element);
      const titleNode = card.find(site.titleSelector).first();
      const title = titleNode.text().trim() || card.attr('title') || card.text().trim();
      const href = titleNode.attr('href') || card.find('a[href]').first().attr('href') || card.attr('href');
      if (title && href) { try { rows.push({ title, url: new URL(href, searchPage.url).toString() }); } catch { /* ignore */ } }
    });
    result.matched_pages = rows.length;
    result.search_titles = rows.slice(0, 8).map((row) => row.title.slice(0, 100));
    const matches = rows.filter((row) => titleMatch(row.title, sample) && seasonMatch(row.title, sample));
    result.identity_matches = matches.length;
    for (const match of matches.slice(0, 2)) {
      const detail = await page(match.url);
      if (!detail) continue;
      const $detail = cheerio.load(detail.html);
      const detailTitle = $detail('h1.entry-title, h1.title.single-title.entry-title, title').first().text().trim();
      if (!titleMatch(detailTitle, sample) || !seasonMatch(`${detailTitle} ${match.url}`, sample)) continue;
      result.detail_identity_matches += 1;
      const detailLinks = linksIn(detail.html, detail.url);
      let candidateLinks = [];
      if (sample.type === 'tv') {
        const $detail = cheerio.load(detail.html);
        let currentQuality = '';
        for (const heading of $detail('h5').toArray()) {
          const section = $detail(heading);
          const text = section.text().replace(/\s+/g, ' ').trim();
          const link = section.find('a[href]').first();
          const href = link.attr('href') || '';
          if (!href && /\b\d{3,4}p\b/i.test(text) && /\b(?:MB|GB)\/E\b/i.test(text)) currentQuality = text;
          if (!/mdrive\.lol\/archive\//i.test(href) || !/single episode/i.test(link.text())) continue;
          const archive = await page(href);
          if (!archive || archive.error) continue;
          const $archive = cheerio.load(archive.html);
          let episode = 0;
          for (const item of $archive('h5').toArray()) {
            const row = $archive(item);
            const rowText = row.text().replace(/\s+/g, ' ').trim();
            const matchEp = /^(?:EP|Episode)\s*0*(\d+)\s*[–-]/i.exec(rowText);
            if (matchEp) { episode = Number(matchEp[1]); continue; }
            const serverHref = row.find('a[href]').first().attr('href') || '';
            if (episode !== sample.episode || !/(?:hubcloud\.|gdflix\.vip\/file\/|only-apis\.com\/file\/)/i.test(serverHref)) continue;
            result.episode_matches += 1;
            candidateLinks.push({ href: new URL(serverHref, archive.url).toString(), text: `${currentQuality} ${row.text()}`.trim() });
          }
        }
      } else {
        candidateLinks = detailLinks.filter((row) => /(?:download|hubcloud|hubdrive|pixeldrain|mdrive\.lol\/archive|modpro\.blog|\.mkv)/i.test(`${row.text} ${row.href}`));
      }
      const resolved = await resolveLinks(candidateLinks);
      for (const direct of resolved) {
        if (await verifyMkvBytes(direct, safeFetch)) result.direct_mkv_bytes += 1;
      }
    }
  } catch (error) { result.errors.push(error?.name || 'Error'); }
  return result;
}
const sites = caseList();
const results = [];
for (const site of sites) {
  for (const sample of [site.movie, ...site.tv]) results.push(await probe(site, sample));
}
const qualified = [...new Set(results.filter((x) => x.direct_mkv_bytes > 0).map((x) => x.provider))];
const report = { researched_repository: 'https://github.com/sezkc16/TojiX', source_commit: process.env.TOJIX_RESEARCH_REF || 'unknown', tested_at: new Date().toISOString(), title_cases: results.length, providers_with_mkv_bytes: qualified, requests: requestTally, results };
if (reportPath) await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
const summary = { providers_tested: sites.map((x) => x.provider), provider_count: sites.length, provider_with_mkv_bytes: qualified, title_cases: results.length, rows: results.map(({ provider, type, title, season, episode, search_status, search_http_status, search_titles, identity_matches, detail_identity_matches, episode_matches, direct_mkv_bytes, errors }) => ({ provider, type, title, season, episode, search_status, search_http_status, search_titles, identity_matches, detail_identity_matches, episode_matches, direct_mkv_bytes, errors })) };
console.log(JSON.stringify(summary, null, 2));
const encoded = JSON.stringify(summary).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
console.log(`::warning title=TojiX live title and MKV-byte probe::${encoded}`);
assert.equal(results.length, sites.length * 4);
