import { hasExactIdentity, languageFromName, normalizeTitle, qualityFromName, safePublicHttpsUrl } from '../helpers.js';
import type { DlCandidate, DlMetadata, DlQuery, DlSource } from '../types.js';
import { resolveDownloadMirror } from './fourkhdhub.js';

// Independent adapter informed by the MIT-licensed Shreesh-o/nuvio-in provider
// (pinned research commit 2d46b20a7cf2b2d47232b133b4f5c8119598a14c). The catalog
// and resolver implementation here is Elfura-owned and intentionally stricter:
// exact title/year/type/season/episode checks are mandatory before links are tried.
const DEFAULT_BASE = 'https://new17.hdhub4u.cl/';
const SEARCH_API = 'https://search.pingora.fyi/collections/post/documents/search';
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_BYTES = 1_000_000;
const MAX_MIRRORS = 30;
const UA = 'Mozilla/5.0 (compatible; ElfuraDL/1.0)';

function brandHost(host: string, brand: string): boolean {
  return host.toLowerCase().replace(/^www\./, '').split('.').includes(brand);
}

function decodeHtml(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Math.min(0x10ffff, Number(n))))
    .replace(/&#x([\da-f]+);/gi, (_m, n: string) => String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(n, 16))));
}

function textContent(html: string): string {
  return decodeHtml(html.replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ').replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function attr(tag: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(tag);
  return match ? decodeHtml(match[2]) : '';
}

function anchors(html: string): Array<{ tag: string; href: string; text: string }> {
  return [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)].slice(0, 240).map((match) => ({
    tag: /^<a\b[^>]*>/i.exec(match[0])?.[0] || '',
    href: attr(/^<a\b[^>]*>/i.exec(match[0])?.[0] || '', 'href'),
    text: textContent(match[0]),
  })).filter((row) => row.href);
}

function releaseTitle(raw: string): string {
  const clean = raw.replace(/^\s*(?:watch|download|hdhub4u)\s*[:|\-–—]*\s*/i, '')
    .replace(/^\s*\[18\+\]\s*/i, '');
  const marker = /\b(?:19|20)\d{2}\b|\b(?:season\s*\d{1,3}|s\d{1,3})\b|\b(?:web\s*[- ]?dl|web\s*rip|blu\s*ray|brrip|bdrip|hdtv|hdrip|dvdrip|2160p|1440p|1080p|720p|576p|480p|4k|all episodes|full (?:movie|series)|tv[- ]?series)\b/i.exec(clean);
  return (marker ? clean.slice(0, marker.index) : clean).replace(/[\s()[\]{}|:–—-]+$/g, '').replace(/\s+/g, ' ').trim();
}

function catalogMatch(row: Record<string, unknown>, query: DlQuery, metadata: DlMetadata, baseUrl: URL): { url: URL; title: string } | null {
  const rawTitle = String(row.post_title || row.title || '').slice(0, 240);
  const year = /\b(?:19|20)\d{2}\b/.exec(rawTitle)?.[0] || String(row.year || row.release_year || '');
  const core = releaseTitle(rawTitle);
  const normalizedCore = normalizeTitle(core);
  const titleMatches = [metadata.title, metadata.originalTitle].filter(Boolean).some((value) => normalizeTitle(String(value)) === normalizedCore);
  const wantedYear = metadata.year.match(/\b(?:19|20)\d{2}\b/)?.[0] || '';
  const seasonMatch = /\bseason\s*0*(\d{1,3})\b|\bs0*(\d{1,3})\b/i.exec(rawTitle);
  const matchingExplicitSeason = query.type === 'tv' && Boolean(seasonMatch) && Number(seasonMatch?.[1] || seasonMatch?.[2]) === query.season;
  const imdbId = String(row.imdb_id || row.imdbId || '').trim().toLowerCase();
  const exactSeriesId = query.type === 'tv' && !year && Boolean(metadata.imdbId) && imdbId === String(metadata.imdbId || '').toLowerCase();
  const identityMatches = titleMatches && Boolean(wantedYear) && (year === wantedYear || exactSeriesId || (!year && matchingExplicitSeason));
  if (!identityMatches) return null;
  if (query.type === 'tv' && seasonMatch && !matchingExplicitSeason) return null;
  if (query.type === 'tv' && !year && !exactSeriesId && !matchingExplicitSeason) return null;
  const category = Array.isArray(row.category) ? row.category.join(' ') : String(row.category || row.categories || '');
  const permalink = String(row.permalink || row.link || '');
  let url: URL | null = null;
  try { url = safePublicHttpsUrl(new URL(permalink, baseUrl).toString()); } catch { /* malformed catalog permalink */ }
  if (!url || !brandHost(url.hostname, 'hdhub4u')) return null;
  const pathHasTv = /\/(?:tv|series|web-series|season)\//i.test(url.pathname);
  const categoryHasTv = /\b(?:tv|series|season|episode|web series)\b/i.test(category) || pathHasTv;
  if (query.type === 'tv' && !categoryHasTv) return null;
  if (query.type === 'movie' && categoryHasTv) return null;
  return { url, title: rawTitle };
}

async function fetchPage(raw: string, fetchImpl: typeof fetch, maxBytes: number, signal?: AbortSignal): Promise<{ text: string; finalUrl: URL } | null> {
  let current = safePublicHttpsUrl(raw);
  if (!current) return null;
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    const response = await fetchImpl(current, {
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.5' },
      redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) return null;
      try { current = safePublicHttpsUrl(new URL(location, current).toString()); } catch { return null; }
      if (!current) return null;
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length') || 0) > maxBytes) {
      await response.body?.cancel().catch(() => {}); return null;
    }
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { await reader.cancel().catch(() => {}); return null; }
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return { text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size).toString('utf8'), finalUrl: current };
  }
  return null;
}

async function searchCatalog(title: string, base: URL, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
  const search = new URL(SEARCH_API);
  search.search = new URLSearchParams({
    q: title, query_by: 'post_title,category', query_by_weights: '4,2', sort_by: 'sort_by_date:desc',
    limit: '15', highlight_fields: 'none', use_cache: 'true', page: '1',
  }).toString();
  const response = await fetchImpl(search, {
    headers: { 'user-agent': UA, accept: 'application/json, text/plain, */*', referer: base.toString(), origin: base.origin },
    redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
  });
  if (!response.ok || !response.body || Number(response.headers.get('content-length') || 0) > MAX_SEARCH_BYTES) {
    await response.body?.cancel().catch(() => {}); return [];
  }
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SEARCH_BYTES) { await reader.cancel().catch(() => {}); return []; }
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  try {
    const data = JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size).toString('utf8')) as Record<string, unknown>;
    return Array.isArray(data.hits) ? data.hits.slice(0, 20).map((hit) => hit && typeof hit === 'object' ? (hit as Record<string, unknown>).document : null)
      .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object')) : [];
  } catch { return []; }
}

function allowedMirror(raw: string): boolean {
  const url = safePublicHttpsUrl(raw);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  return /\.mkv$/i.test(url.pathname) || brandHost(host, 'hubcloud') || brandHost(host, 'hubdrive') || brandHost(host, 'hblinks') ||
    /^(?:www\.)?pixeldrain\.(?:com|dev)$/i.test(host) || host === 'storage.googleapis.com' || host.endsWith('.googleusercontent.com') ||
    host.endsWith('.cloudflarestorage.com') || host.endsWith('.r2.dev');
}

function releaseFilename(raw: string, response: Response): string {
  const disposition = response.headers.get('content-disposition') || '';
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const ordinary = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;]+))/i.exec(disposition);
  let value = extended || (ordinary ? ordinary[1] || ordinary[2] || ordinary[3] || '' : '');
  try { value = decodeURIComponent(value.trim()); } catch { value = value.trim(); }
  if (!value) value = raw.split(/[?#]/, 1)[0].split('/').filter(Boolean).at(-1) || '';
  value = value.split(/[\\/]/).filter(Boolean).at(-1) || '';
  value = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return /\.mkv$/i.test(value) && value.length <= 240 ? value : '';
}

function filenameMatchesIdentity(filename: string, query: DlQuery, metadata: DlMetadata): boolean {
  if (!/\.mkv$/i.test(filename)) return false;
  const stem = filename.replace(/\.mkv$/i, '');
  if (query.type === 'movie') {
    if (parseEpisode(stem)) return false;
    const year = /\b(?:19|20)\d{2}\b/.exec(stem)?.[0] || '';
    return hasExactIdentity(releaseTitle(stem), year, query, metadata);
  }
  const parsed = parseEpisode(stem);
  const marker = /(?:\bs(?:eason)?\s*0*\d{1,3}\s*e(?:p(?:isode)?)?\s*0*\d{1,4}(?!\d)|\bseason\s*0*\d{1,3}\s+episode\s*0*\d{1,4}(?!\d))/i.exec(stem);
  if (!parsed || !marker || parsed.season !== query.season || parsed.episode !== query.episode) return false;
  const core = releaseTitle(stem.slice(0, marker.index));
  return [metadata.title, metadata.originalTitle].filter(Boolean).some((title) => normalizeTitle(String(title)) === normalizeTitle(core));
}

async function inspectMkvFile(raw: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<{ url: URL; filename: string } | null> {
  let current = safePublicHttpsUrl(raw);
  if (!current) return null;
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    let response: Response;
    try {
      response = await fetchImpl(current, {
        headers: { range: 'bytes=0-3', 'user-agent': UA }, redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
      });
    } catch { return null; }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) return null;
      try { current = safePublicHttpsUrl(new URL(location, current).toString()); } catch { return null; }
      if (!current) return null;
      continue;
    }
    if ((response.status !== 200 && response.status !== 206) || !response.body ||
        (response.status === 206 && !/^bytes\s+0-\d+\//i.test(response.headers.get('content-range') || ''))) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const filename = releaseFilename(current.toString(), response);
    if (!filename) { await response.body.cancel().catch(() => {}); return null; }
    const reader = response.body.getReader();
    const prefix: Uint8Array[] = [];
    let length = 0;
    try {
      while (length < 4) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = value.subarray(0, 4 - length);
        prefix.push(bytes);
        length += bytes.byteLength;
      }
    } finally { await reader.cancel().catch(() => {}); }
    const magic = Buffer.concat(prefix.map((part) => Buffer.from(part)), length);
    return length === 4 && magic.equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) ? { url: current, filename } : null;
  }
  return null;
}

function parseEpisode(text: string): { season: number; episode: number } | null {
  const match = /(?:s(?:eason)?\s*0*(\d{1,3})\s*e(?:p(?:isode)?)?\s*0*(\d{1,4})(?!\d)|\bseason\s*0*(\d{1,3})\s+episode\s*0*(\d{1,4})(?!\d))/i.exec(text);
  return match ? { season: Number(match[1] ?? match[3]), episode: Number(match[2] ?? match[4]) } : null;
}

function episodeLinkBlocks(html: string, query: DlQuery): Array<{ href: string; name: string }> {
  const tokens: Array<{ at: number; kind: 'heading' | 'anchor'; text: string; href: string }> = [];
  for (const match of html.matchAll(/<h([1-6])\b[^>]*>[\s\S]*?<\/h\1\s*>/gi)) tokens.push({ at: match.index || 0, kind: 'heading', text: textContent(match[0]), href: '' });
  for (const match of html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)) {
    const tag = /^<a\b[^>]*>/i.exec(match[0])?.[0] || '';
    const href = attr(tag, 'href');
    if (href) tokens.push({ at: match.index || 0, kind: 'anchor', text: textContent(match[0]), href });
  }
  tokens.sort((a, b) => a.at - b.at);
  let activeSeason = 0;
  const results: Array<{ href: string; name: string }> = [];
  for (const token of tokens) {
    if (token.kind === 'heading') {
      const season = /\bseason\s*0*(\d{1,3})\b|\bs0*(\d{1,3})\b/i.exec(token.text);
      if (season) activeSeason = Number(season[1] || season[2]);
      continue;
    }
    const explicit = parseEpisode(token.text);
    const episode = explicit || (() => {
      const match = /\b(?:episode|ep)\s*0*(\d{1,4})(?!\d)/i.exec(token.text);
      return match && activeSeason ? { season: activeSeason, episode: Number(match[1]) } : null;
    })();
    if (episode && episode.season === query.season && episode.episode === query.episode) results.push({ href: token.href, name: token.text });
    if (results.length >= 24) break;
  }
  return results;
}

function movieLinkBlocks(html: string, pageUrl: URL): Array<{ href: string; name: string }> {
  const output: Array<{ href: string; name: string }> = [];
  for (const heading of html.matchAll(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/gi)) {
    const headingText = textContent(heading[0]);
    for (const row of anchors(heading[0])) {
      if (!/(?:480|576|720|1080|1440|2160|4k|hubcloud|hubdrive|hblinks|hdstream4u|hubstream)/i.test(`${headingText} ${row.text} ${row.href}`)) continue;
      try { output.push({ href: new URL(row.href, pageUrl).toString(), name: headingText || row.text }); } catch { /* discard malformed anchors */ }
    }
  }
  for (const row of anchors(html)) {
    if (!/(?:hubcloud|hubdrive|hblinks|hdstream4u|hubstream)/i.test(row.href)) continue;
    try { output.push({ href: new URL(row.href, pageUrl).toString(), name: row.text }); } catch { /* discard malformed anchors */ }
  }
  const seen = new Set<string>();
  return output.filter((row) => { if (seen.has(row.href)) return false; seen.add(row.href); return true; }).slice(0, 80);
}

async function mirrorLinks(raw: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  const url = safePublicHttpsUrl(raw);
  if (!url) return [];
  if (brandHost(url.hostname, 'hblinks')) {
    const page = await fetchPage(url.toString(), fetchImpl, MAX_PAGE_BYTES, signal);
    if (!page) return [];
    const found = anchors(page.text).map((row) => {
      try { return new URL(row.href, page.finalUrl).toString(); } catch { return ''; }
    }).filter((target) => {
      const targetUrl = safePublicHttpsUrl(target);
      return targetUrl && (brandHost(targetUrl.hostname, 'hubcloud') || brandHost(targetUrl.hostname, 'hubdrive'));
    }).slice(0, 16);
    const out: string[] = [];
    for (const target of found) out.push(...await resolveDownloadMirror(target, fetchImpl, signal));
    return [...new Set(out)];
  }
  if (brandHost(url.hostname, 'hdstream4u') || brandHost(url.hostname, 'hubstream')) {
    const page = await fetchPage(url.toString(), fetchImpl, MAX_PAGE_BYTES, signal);
    if (!page) return [];
    const found = anchors(page.text).map((row) => {
      try { return new URL(row.href, page.finalUrl).toString(); } catch { return ''; }
    }).filter((target) => allowedMirror(target)).slice(0, 16);
    const out: string[] = [];
    for (const target of found) out.push(...await resolveDownloadMirror(target, fetchImpl, signal));
    return [...new Set(out)];
  }
  if (!allowedMirror(url.toString())) return [];
  return resolveDownloadMirror(url.toString(), fetchImpl, signal);
}

export function createHdhub4uSource(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): DlSource {
  const base = safePublicHttpsUrl(options.baseUrl || DEFAULT_BASE);
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    id: 'hdhub4u',
    label: 'HDHub4u',
    async resolve(query: DlQuery, metadata: DlMetadata, signal?: AbortSignal): Promise<DlCandidate[]> {
      if (!base || !brandHost(base.hostname, 'hdhub4u')) return [];
      const searchQuery = query.type === 'tv' ? `${metadata.title} Season ${query.season}` : metadata.title;
      const docs = await searchCatalog(searchQuery, base, fetchImpl, signal);
      const matches = docs.map((row) => catalogMatch(row, query, metadata, base)).filter((row): row is { url: URL; title: string } => Boolean(row)).slice(0, 3);
      const output: DlCandidate[] = [];
      for (const match of matches) {
        const detail = await fetchPage(match.url.toString(), fetchImpl, MAX_PAGE_BYTES, signal);
        if (!detail || !brandHost(detail.finalUrl.hostname, 'hdhub4u')) continue;
        let linkBlocks = movieLinkBlocks(detail.text, detail.finalUrl);
        if (query.type === 'tv') {
          linkBlocks = [];
          for (const episode of episodeLinkBlocks(detail.text, query)) {
            let episodeUrl: URL;
            try { episodeUrl = new URL(episode.href, detail.finalUrl); } catch { continue; }
            if (brandHost(episodeUrl.hostname, 'hdhub4u')) {
              const episodePage = await fetchPage(episodeUrl.toString(), fetchImpl, MAX_PAGE_BYTES, signal);
              if (episodePage && brandHost(episodePage.finalUrl.hostname, 'hdhub4u')) linkBlocks.push(...movieLinkBlocks(episodePage.text, episodePage.finalUrl));
            } else {
              linkBlocks.push({ href: episodeUrl.toString(), name: episode.name });
            }
          }
        }
        const mirrors = linkBlocks.filter((row) => allowedMirror(row.href)).slice(0, MAX_MIRRORS);
        const tasks = mirrors.map(async (mirror) => {
          const targets = await mirrorLinks(mirror.href, fetchImpl, signal);
          for (const downloadUrl of targets.slice(0, 8)) {
            if (!allowedMirror(downloadUrl)) continue;
            const inspected = await inspectMkvFile(downloadUrl, fetchImpl, signal);
            if (!inspected || !filenameMatchesIdentity(inspected.filename, query, metadata)) continue;
            const quality = qualityFromName(inspected.filename);
            const language = languageFromName(inspected.filename);
            output.push({ name: inspected.filename, quality, size: '', language, downloadUrl: inspected.url.toString(), source: `HDHub4u · ${inspected.url.hostname}` });
          }
        });
        await Promise.all(tasks);
      }
      return output.slice(0, 40);
    },
  };
}

export const hdhub4uInternals = { catalogMatch, releaseTitle, parseEpisode, releaseFilename, filenameMatchesIdentity, episodeLinkBlocks, movieLinkBlocks, allowedMirror, searchCatalog };
