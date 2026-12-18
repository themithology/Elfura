import { hasExactIdentity, languageFromName, qualityFromName, safePublicHttpsUrl } from '../helpers.js';
import type { DlCandidate, DlMetadata, DlQuery, DlSource } from '../types.js';
import { verifyMkvBytes, resolveDownloadMirror } from './fourkhdhub.js';

const DEFAULT_BASE = 'https://new3.moviesdrive.cyou/';
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const MAX_MIRRORS = 32;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function brandHost(host: string, brand: string): boolean {
  return host.toLowerCase().split('.').includes(brand);
}
function decodeHtml(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&ndash;/gi, '–').replace(/&mdash;/gi, '—').replace(/&nbsp;/gi, ' ')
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
function anchors(html: string): Array<{ href: string; text: string }> {
  const output: Array<{ href: string; text: string }> = [];
  for (const match of html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)) {
    const opening = /^<a\b[^>]*>/i.exec(match[0])?.[0] || '';
    const href = attr(opening, 'href');
    if (href) output.push({ href: decodeHtml(href), text: textContent(match[0]) });
    if (output.length >= 240) break;
  }
  return output;
}
function headingBlocks(html: string, tag: string): string[] {
  return [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'))].slice(0, 500).map((m) => m[0]);
}
function canonicalTitle(raw: string): string {
  return raw.replace(/\b(?:19|20)\d{2}\b[\s\S]*$/i, ' ')
    .replace(/^\s*(?:download|watch)\s*[:|\-–—]*\s*/i, '')
    .replace(/\s+/g, ' ').trim().replace(/[([{]+$/, '').trim();
}
function titleYear(raw: string): string {
  return /\b(?:19|20)\d{2}\b/.exec(raw)?.[0] || '';
}
function seasonNumber(raw: string): number {
  const match = /\b(?:season\s*|s)\s*0*(\d{1,3})\b/i.exec(raw);
  return match ? Number(match[1]) : 0;
}
function catalogMatch(title: string, url: URL, query: DlQuery, metadata: DlMetadata): boolean {
  const season = seasonNumber(`${title} ${url.pathname}`);
  if (!hasExactIdentity(canonicalTitle(title), titleYear(title), query, metadata)) {
    // Season pack labels contain release-year text after the series title;
    // normalize them independently, without weakening movie checks.
    if (query.type !== 'tv' || canonicalTitle(title).toLowerCase() !== metadata.title.toLowerCase().normalize('NFKC')) return false;
  }
  const hasTvMarker = /\b(?:season|series|web series|episodes?)\b/i.test(title) || season > 0 || /-(?:season|s)\d{1,3}(?:-|\/|$)/i.test(url.pathname);
  if (query.type === 'movie') return !hasTvMarker && titleYear(title) === metadata.year;
  return hasTvMarker && season === query.season;
}
function candidateTitle(raw: string): string {
  const text = raw.replace(/\s*[-|–]\s*MoviesDrive.*$/i, '').replace(/\b(?:480|576|720|1080|1440|2160)p\b[\s\S]*$/i, ' ')
    .replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  return text;
}
async function fetchPage(raw: string, fetchImpl: typeof fetch, allowed: (url: URL) => boolean, signal?: AbortSignal): Promise<{ html: string; url: URL } | null> {
  let current = safePublicHttpsUrl(raw);
  if (!current || !allowed(current)) return null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current, {
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.5', referer: `${current.origin}/` },
      redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(9000)]) : AbortSignal.timeout(9000),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) return null;
      try { current = safePublicHttpsUrl(new URL(location, current).toString()); } catch { return null; }
      if (!current || !allowed(current)) return null;
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length') || 0) > MAX_PAGE_BYTES) {
      await response.body?.cancel().catch(() => {}); return null;
    }
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_PAGE_BYTES) { await reader.cancel().catch(() => {}); return null; }
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return { html: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size).toString('utf8'), url: current };
  }
  return null;
}
function isPageHost(url: URL, providerHost: string): boolean {
  return url.hostname === providerHost || brandHost(url.hostname, 'moviesdrive') || url.hostname === 'mdrive.lol';
}
function searchUrl(base: URL, title: string): URL {
  return new URL(`/search/${encodeURIComponent(title).replace(/%20/g, '+')}`, base);
}
function searchRows(html: string, pageUrl: URL): Array<{ title: string; url: URL }> {
  const output: Array<{ title: string; url: URL }> = [];
  for (const match of html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)) {
    const opening = /^<a\b[^>]*>/i.exec(match[0])?.[0] || '';
    const href = attr(opening, 'href');
    if (!href) continue;
    let url: URL;
    try { url = new URL(href, pageUrl); } catch { continue; }
    if (!safePublicHttpsUrl(url.toString()) || !brandHost(url.hostname, 'moviesdrive') || /\/(?:category|tag|page)\//i.test(url.pathname)) continue;
    const title = /<p\b[^>]*class=["'][^"']*poster-title[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(match[0])?.[1];
    const text = title ? textContent(title) : attr(opening, 'title') || textContent(match[0]);
    if (!text || !/\b(?:19|20)\d{2}\b/.test(text)) continue;
    output.push({ title: text, url });
    if (output.length >= 100) break;
  }
  return output;
}
function detailTitle(html: string): string {
  return /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]
    ? textContent(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)![1])
    : textContent(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '');
}
function linksFromDetail(html: string, base: URL, query: DlQuery): Array<{ href: string; label: string }> {
  const found: Array<{ href: string; label: string }> = [];
  if (query.type === 'movie') {
    for (const anchor of anchors(html)) {
      let url: URL;
      try { url = new URL(anchor.href, base); } catch { continue; }
      if (url.hostname === 'mdrive.lol' && url.pathname.startsWith('/archive/')) found.push({ href: url.toString(), label: anchor.text });
    }
    return found.slice(0, 32);
  }
  let quality = '';
  for (const h5 of headingBlocks(html, 'h5')) {
    const text = textContent(h5);
    const anchor = anchors(h5)[0];
    if (!anchor && /\b\d{3,4}p\b/i.test(text) && /\b(?:MB|GB)\/E\b/i.test(text)) { quality = text; continue; }
    if (!anchor || !/single episode/i.test(anchor.text)) continue;
    let url: URL;
    try { url = new URL(anchor.href, base); } catch { continue; }
    if (url.hostname === 'mdrive.lol' && url.pathname.startsWith('/archive/')) found.push({ href: url.toString(), label: quality });
  }
  return found.slice(0, 32);
}
function episodeMirrors(html: string, base: URL, query: DlQuery, quality: string): Array<{ href: string; label: string }> {
  const found: Array<{ href: string; label: string }> = [];
  let episode = 0;
  for (const h5 of headingBlocks(html, 'h5')) {
    const text = textContent(h5);
    const match = /^(?:EP|Episode)\s*0*(\d+)\s*[–-]/i.exec(text);
    if (match) { episode = Number(match[1]); continue; }
    if (episode !== query.episode) continue;
    for (const anchor of anchors(h5)) {
      let url: URL;
      try { url = new URL(anchor.href, base); } catch { continue; }
      if (brandHost(url.hostname, 'hubcloud') && url.pathname.startsWith('/drive/')) found.push({ href: url.toString(), label: `${quality} ${text} ${anchor.text}`.trim() });
      if (/\.mkv(?:$|[?#])/i.test(url.href)) found.push({ href: url.toString(), label: `${quality} ${text} ${anchor.text}`.trim() });
      if (url.hostname === 'mdrive.lol' && url.pathname.startsWith('/archive/')) found.push({ href: url.toString(), label: `${quality} ${text}`.trim() });
    }
  }
  return found.slice(0, 24);
}
async function resolveArchive(raw: string, query: DlQuery, quality: string, fetchImpl: typeof fetch, signal?: AbortSignal, onResearch?: (event: Record<string, unknown>) => void): Promise<Array<{ href: string; label: string }>> {
  const archiveUrl = safePublicHttpsUrl(raw);
  if (!archiveUrl || archiveUrl.hostname !== 'mdrive.lol' || !archiveUrl.pathname.startsWith('/archive/')) return [];
  const archive = await fetchPage(archiveUrl.toString(), fetchImpl, (url) => isPageHost(url, archiveUrl.hostname), signal);
  if (!archive) { onResearch?.({ stage: 'archive', type: query.type, season: query.season, episode: query.episode, response: 'unavailable' }); return []; }
  if (query.type === 'tv') {
    const mirrors = episodeMirrors(archive.html, archive.url, query, quality);
    const archiveRows = headingBlocks(archive.html, 'h5').filter((block) => /^(?:EP|Episode)\s*0*\d+/i.test(textContent(block)) || anchors(block).length > 0).slice(0, 12).map((block) => ({ label: textContent(block).slice(0, 90), links: anchors(block).slice(0, 2).map((anchor) => { try { const url = new URL(anchor.href, archive.url); return `${url.hostname}${url.pathname.slice(0, 70)}`; } catch { return 'invalid-url'; } }) }));
    onResearch?.({ stage: 'archive', type: query.type, season: query.season, episode: query.episode, response: 'ok', matched_mirrors: mirrors.length, mirror_hosts: [...new Set(mirrors.map((item) => new URL(item.href).hostname))], archive_rows: archiveRows });
    return mirrors;
  }
  const mirrors = anchors(archive.html).flatMap((anchor) => {
    try {
      const url = new URL(anchor.href, archive.url);
      if (brandHost(url.hostname, 'hubcloud') && url.pathname.startsWith('/drive/')) return [{ href: url.toString(), label: anchor.text || quality }];
      if (/\.(?:mkv)(?:$|[?#])/i.test(url.href)) return [{ href: url.toString(), label: anchor.text || quality }];
      return [];
    } catch { return []; }
  }).slice(0, 24);
  onResearch?.({ stage: 'archive', type: query.type, response: 'ok', matched_mirrors: mirrors.length, mirror_hosts: [...new Set(mirrors.map((item) => new URL(item.href).hostname))] });
  return mirrors;
}

export function createMoviesDriveSource(options: { baseUrl?: string; fetchImpl?: typeof fetch; onResearch?: (event: Record<string, unknown>) => void } = {}): DlSource {
  const base = safePublicHttpsUrl(options.baseUrl || process.env.ELFURA_DL_MOVIESDRIVE_BASE || DEFAULT_BASE);
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    id: 'moviesdrive',
    label: 'MoviesDrive',
    async resolve(query: DlQuery, metadata: DlMetadata, signal?: AbortSignal): Promise<DlCandidate[]> {
      if (!base || !brandHost(base.hostname, 'moviesdrive')) return [];
      const search = await fetchPage(searchUrl(base, metadata.title).toString(), fetchImpl, (url) => isPageHost(url, base.hostname), signal);
      const baseEvent = { type: query.type, year: metadata.year, season: query.season, episode: query.episode };
      if (!search) { options.onResearch?.({ ...baseEvent, stage: 'search', response: 'unavailable' }); return []; }
      const allRows = searchRows(search.html, search.url);
      const rows = allRows.filter((row) => catalogMatch(row.title, row.url, query, metadata)).slice(0, 3);
      options.onResearch?.({ ...baseEvent, stage: 'search', response: 'ok', result_count: allRows.length, identity_matches: rows.length });
      const output: DlCandidate[] = [];
      for (const row of rows) {
        const detail = await fetchPage(row.url.toString(), fetchImpl, (url) => isPageHost(url, base.hostname), signal);
        if (!detail) { options.onResearch?.({ ...baseEvent, stage: 'detail', response: 'unavailable', page_host: row.url.hostname }); continue; }
        const matchedTitle = catalogMatch(detailTitle(detail.html), row.url, query, metadata);
        if (!matchedTitle) { options.onResearch?.({ ...baseEvent, stage: 'detail', response: 'identity_mismatch', page_host: row.url.hostname }); continue; }
        const pages = linksFromDetail(detail.html, detail.url, query);
        options.onResearch?.({ ...baseEvent, stage: 'detail', response: 'ok', identity_match: true, archive_pages: pages.length });
        for (const archive of pages) {
          const mirrors = await resolveArchive(archive.href, query, archive.label, fetchImpl, signal, options.onResearch);
          for (const mirror of mirrors.slice(0, MAX_MIRRORS)) {
            const safeMirror = safePublicHttpsUrl(mirror.href);
            if (!safeMirror) continue;
            const targets = await resolveDownloadMirror(safeMirror.toString(), fetchImpl, signal);
            for (const target of targets.slice(0, 8)) {
              if (!await verifyMkvBytes(target, fetchImpl, signal)) continue;
              const quality = qualityFromName(mirror.label) || qualityFromName(mirror.href);
              const language = languageFromName(`${mirror.label} ${row.title}`);
              const ep = query.type === 'tv' ? ` S${String(query.season).padStart(2, '0')}E${String(query.episode).padStart(2, '0')}` : '';
              output.push({
                name: `${metadata.title} ${metadata.year}${ep}${quality ? ` ${quality}` : ''}${language ? ` ${language}` : ''}.mkv`.replace(/\s+/g, ' ').slice(0, 220),
                quality, size: '', language, downloadUrl: target,
                source: `MoviesDrive · ${new URL(target).hostname}`,
              });
              if (output.length >= 40) return output;
            }
          }
        }
      }
      return output;
    },
  };
}

export const moviesDriveInternals = { canonicalTitle, titleYear, seasonNumber, catalogMatch, searchRows, detailTitle, linksFromDetail, episodeMirrors, candidateTitle };
