import { blocksWithClass, hasExactIdentity, languageFromName, normalizeTitle, qualityFromName, safePublicHttpsUrl } from '../helpers.js';
import type { DlCandidate, DlMetadata, DlQuery, DlSource } from '../types.js';

const DEFAULT_BASE = 'https://4khdhub.one/';
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

function decodeHtml(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Math.min(0x10ffff, Number(n))))
    .replace(/&#x([\da-f]+);/gi, (_m, n: string) => String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(n, 16))));
}

function textContent(html: string): string {
  return decodeHtml(html.replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ').replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim());
}

function attr(tag: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(tag);
  return match ? decodeHtml(match[2]) : '';
}

function exactYear(text: string): string {
  return /\b(?:19|20)\d{2}\b/.exec(text)?.[0] ?? '';
}

function safeBase(raw: string): URL | null {
  const url = safePublicHttpsUrl(raw);
  return url && url.pathname.endsWith('/') ? url : null;
}

function allowedProviderHost(host: string, baseHost: string): boolean {
  const normalized = host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  const base = baseHost.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (normalized === base) return true;
  const known = new Set(['4khdhub.one', '4khdhub.lol']);
  return known.has(normalized) && known.has(base);
}

async function fetchText(url: URL, base: URL, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<{ text: string; finalUrl: URL } | null> {
  let current = new URL(url);
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    if (current.protocol !== 'https:' || !safePublicHttpsUrl(current.toString()) || !allowedProviderHost(current.hostname, base.hostname)) return null;
    const response = await fetchImpl(current, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; ElfuraDL/1.0)', accept: 'text/html,application/xhtml+xml' },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6500)]) : AbortSignal.timeout(6500),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) return null;
      try { current = new URL(location, current); } catch { return null; }
      continue;
    }
    if (!response.ok || !/^(?:text\/html|application\/xhtml\+xml)/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_PAGE_BYTES || !response.body) { await response.body?.cancel().catch(() => {}); return null; }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (size <= MAX_PAGE_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_PAGE_BYTES) { await reader.cancel().catch(() => {}); return null; }
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return { text: Buffer.concat(chunks.map((x) => Buffer.from(x)), size).toString('utf8'), finalUrl: current };
  }
  return null;
}

function parseSearch(html: string, base: URL, query: DlQuery, metadata: DlMetadata): string | null {
  for (const card of blocksWithClass(html, 'movie-card')) {
    const anchor = /<a\b([^>]*)>/i.exec(card)?.[0] ?? '';
    const href = attr(anchor, 'href');
    const titleBlock = blocksWithClass(card, 'movie-card-title')[0] ?? '';
    const metaBlock = blocksWithClass(card, 'movie-card-meta')[0] ?? '';
    const title = textContent(titleBlock);
    const meta = textContent(metaBlock);
    let page: URL;
    try { page = new URL(href, base); } catch { continue; }
    if (page.protocol !== 'https:' || !allowedProviderHost(page.hostname, base.hostname) || page.pathname.length > 300) continue;
    const isTv = /-series-/i.test(page.pathname);
    if ((query.type === 'tv') !== isTv) continue;
    if (!hasExactIdentity(title, exactYear(meta), query, metadata)) continue;
    return page.toString();
  }
  return null;
}

function parseEpisode(name: string): { season: number; episode: number } | null {
  const match = /(?:s(?:eason)?\s*0*(\d{1,3})\s*e(?:p(?:isode)?)?\s*0*(\d{1,4})|\b(\d{1,3})x(\d{1,4})\b)/i.exec(name);
  if (!match) return null;
  return { season: Number(match[1] ?? match[3]), episode: Number(match[2] ?? match[4]) };
}

function extractFiles(html: string, base: URL, query: DlQuery, label: string): DlCandidate[] {
  const className = query.type === 'tv' ? 'episode-download-item' : 'download-item';
  const titleClass = query.type === 'tv' ? 'episode-file-title' : 'file-title';
  const results: DlCandidate[] = [];
  for (const block of blocksWithClass(html, className)) {
    const name = textContent(blocksWithClass(block, titleClass)[0] ?? '');
    if (!name || !/\.mkv\b/i.test(name)) continue;
    if (query.type === 'tv') {
      const identity = parseEpisode(name) ?? (() => {
        const season = Number(attr(block, 'data-season'));
        const episode = Number(attr(block, 'data-episode'));
        return season && episode ? { season, episode } : null;
      })();
      if (!identity || identity.season !== query.season || identity.episode !== query.episode) continue;
    }
    const size = textContent(blocksWithClass(block, 'badge-size')[0] ?? '');
    for (const link of block.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi)) {
      let url: URL;
      try { url = new URL(decodeHtml(link[1]), base); } catch { continue; }
      // Skip resolver pages: the public download API returns only actual MKV file URLs.
      if (!safePublicHttpsUrl(url.toString()) || /(?:hubcloud|hubdrive|greenmotors|greenmountmotors)/i.test(url.hostname)) continue;
      if (!/\.mkv(?:$|[?#])/i.test(url.pathname + url.search)) continue;
      results.push({ name, quality: qualityFromName(name), size, language: languageFromName(name), downloadUrl: url.toString(), source: label });
      break;
    }
  }
  return results.slice(0, 40);
}

export function createFourKHdHubSource(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): DlSource {
  const base = safeBase(options.baseUrl || process.env.ELFURA_DL_4KHDHUB_BASE || DEFAULT_BASE);
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    id: '4khdhub',
    label: '4KHDHub',
    async resolve(query, metadata, signal) {
      if (!base) return [];
      const search = new URL(base);
      search.searchParams.set('s', metadata.title);
      const searchPage = await fetchText(search, base, fetchImpl, signal);
      if (!searchPage) return [];
      const detailUrl = parseSearch(searchPage.text, searchPage.finalUrl, query, metadata);
      if (!detailUrl) return [];
      const detailPage = await fetchText(new URL(detailUrl), base, fetchImpl, signal);
      if (!detailPage) return [];
      return extractFiles(detailPage.text, detailPage.finalUrl, query, this.label);
    },
  };
}

export function fourkhdhubInternals() {
  return { decodeHtml, textContent, blocksWithClass, parseSearch, parseEpisode, extractFiles, normalizeTitle };
}
