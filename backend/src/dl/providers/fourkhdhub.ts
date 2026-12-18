import { blocksWithClass, hasExactIdentity, languageFromName, normalizeTitle, qualityFromName, safePublicHttpsUrl } from '../helpers.js';
import type { DlCandidate, DlMetadata, DlQuery, DlSource } from '../types.js';

const DEFAULT_BASE = 'https://4khdhub.one/';
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_MIRRORS = 40;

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

function providerBrand(host: string, brand: string): boolean {
  const labels = host.toLowerCase().replace(/\.$/, '').split('.');
  return labels.length >= 2 && labels.at(-2) === brand;
}

async function readTextResponse(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string | null> {
  if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); return null; }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) { await response.body.cancel().catch(() => {}); return null; }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size <= maxBytes && !signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (signal?.aborted) return null;
  return Buffer.concat(chunks.map((x) => Buffer.from(x)), size).toString('utf8');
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
    const text = await readTextResponse(response, MAX_PAGE_BYTES, signal);
    return text === null ? null : { text, finalUrl: current };
  }
  return null;
}

async function fetchPublicPage(raw: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<{ text: string; finalUrl: URL } | null> {
  let current = safePublicHttpsUrl(raw);
  if (!current) return null;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    const response = await fetchImpl(current, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; ElfuraDL/1.0)', accept: 'text/html,application/xhtml+xml,*/*;q=0.5' },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) return null;
      try { current = safePublicHttpsUrl(new URL(location, current).toString()); } catch { return null; }
      if (!current) return null;
      continue;
    }
    const text = await readTextResponse(response, MAX_PAGE_BYTES, signal);
    return text === null ? null : { text, finalUrl: current };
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
  const match = /(?:s(?:eason)?\s*0*(\d{1,3})\s*e(?:p(?:isode)?)?\s*0*(\d{1,4})(?!\d)|\b(\d{1,3})x(\d{1,4})(?!\d))/i.exec(name);
  if (!match) return null;
  return { season: Number(match[1] ?? match[3]), episode: Number(match[2] ?? match[4]) };
}

function anchorTags(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*>/gi)].map((match) => match[0]).slice(0, 160);
}

function greenmotorsPayload(html: string): string | null {
  let searchAt = 0;
  while (true) {
    const found = html.indexOf('s(', searchAt);
    if (found < 0) return null;
    let rest = html.slice(found + 2).trimStart();
    const keyQuote = rest[0];
    if ((keyQuote !== '"' && keyQuote !== "'") || rest.slice(1, 2) !== 'o' || rest[2] !== keyQuote) { searchAt = found + 2; continue; }
    rest = rest.slice(3).trimStart();
    if (!rest.startsWith(',')) { searchAt = found + 2; continue; }
    rest = rest.slice(1).trimStart();
    const quote = rest[0];
    if (quote !== '"' && quote !== "'") { searchAt = found + 2; continue; }
    const end = rest.indexOf(quote, 1);
    if (end > 1) return rest.slice(1, end);
    searchAt = found + 2;
  }
}

function decodeGreenmotorsPayload(payload: string): string | null {
  const decode = (value: string): string | null => {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) return null;
    try { return Buffer.from(value, 'base64').toString('utf8'); } catch { return null; }
  };
  const first = decode(payload); if (!first) return null;
  const second = decode(first); if (!second) return null;
  const rotated = second.replace(/[a-z]/gi, (char) => String.fromCharCode((char.charCodeAt(0) - (char <= 'Z' ? 65 : 97) + 13) % 26 + (char <= 'Z' ? 65 : 97)));
  const fourth = decode(rotated); if (!fourth) return null;
  let json: unknown;
  try { json = JSON.parse(fourth); } catch { return null; }
  const encodedTarget = json && typeof json === 'object' ? (json as Record<string, unknown>).o : null;
  return typeof encodedTarget === 'string' ? decode(encodedTarget) : null;
}

function pixeldrainDirect(raw: string): string | null {
  const url = safePublicHttpsUrl(raw);
  if (!url || !/^(?:www\.)?pixeldrain\.(?:com|dev)$/i.test(url.hostname)) return null;
  let id = '';
  if (url.pathname.startsWith('/u/')) id = url.pathname.slice(3).split('/')[0];
  else if (url.pathname.startsWith('/api/file/')) id = url.pathname.slice('/api/file/'.length).split('/')[0];
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  return `https://${url.hostname}/api/file/${id}?download`;
}

function possibleDirectFileUrl(raw: string): string | null {
  const url = safePublicHttpsUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (/(?:^|\.)hubcloud\./i.test(host) && /\/(?:re\/|testzip\.php|vcloud\.php|drive\.php|gpdl\.)/i.test(path)) return url.toString();
  if (/\.mkv$/i.test(path)) return url.toString();
  if (/pixeldrain\.(?:com|dev)$/i.test(host)) return pixeldrainDirect(url.toString());
  if (host === 'storage.googleapis.com' || host.endsWith('.googleusercontent.com') || host.endsWith('.googlevideo.com') ||
      host.endsWith('.cloudflarestorage.com') || host.endsWith('.r2.dev')) return url.toString();
  return null;
}

export async function verifyMkvBytes(raw: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<boolean> {
  let current = safePublicHttpsUrl(raw);
  if (!current) return false;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    const response = await fetchImpl(current, {
      headers: { range: 'bytes=0-3', 'user-agent': 'Mozilla/5.0 (compatible; ElfuraDL/1.0)' },
      redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) return false;
      try { current = safePublicHttpsUrl(new URL(location, current).toString()); } catch { return false; }
      if (!current) return false;
      continue;
    }
    if ((response.status !== 200 && response.status !== 206) || (response.status === 206 && !/^bytes\s+0-\d+\//i.test(response.headers.get('content-range') || '')) || !response.body) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (length < 4) {
        const { done, value } = await reader.read();
        if (done) break;
        const take = value.subarray(0, 4 - length);
        chunks.push(take);
        length += take.length;
      }
    } finally { await reader.cancel().catch(() => {}); }
    return Buffer.concat(chunks).subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  }
  return false;
}

async function resolveGreenmotors(raw: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  const url = safePublicHttpsUrl(raw);
  if (!url || !providerBrand(url.hostname, 'greenmotors') && !providerBrand(url.hostname, 'greenmountmotors')) return [];
  const page = await fetchPublicPage(url.toString(), fetchImpl, signal);
  if (!page) return [];
  const payload = greenmotorsPayload(page.text);
  const target = payload ? safePublicHttpsUrl(decodeGreenmotorsPayload(payload) || '') : null;
  return target ? [target.toString()] : [];
}

async function resolveHubCloud(raw: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  const drive = safePublicHttpsUrl(raw);
  if (!drive || !providerBrand(drive.hostname, 'hubcloud') || !drive.pathname.startsWith('/drive/')) return [];
  const drivePage = await fetchPublicPage(drive.toString(), fetchImpl, signal);
  if (!drivePage) return [];
  const resolverTag = anchorTags(drivePage.text).find((tag) => {
    const href = attr(tag, 'href');
    const classes = attr(tag, 'class').toLowerCase().split(/\s+/);
    return href.startsWith('https://') && (attr(tag, 'id') === 'download' || classes.includes('btn-primary') || classes.includes('btn-success') || /\/download\//i.test(href) || /gamerxyt\.com|hubcloud\.php/i.test(href));
  });
  if (!resolverTag) return [];
  const resolverUrl = safePublicHttpsUrl(attr(resolverTag, 'href'));
  const resolverHost = resolverUrl?.hostname.toLowerCase() || '';
  const allowedGamerxyt = resolverHost === 'gamerxyt.com' || resolverHost.endsWith('.gamerxyt.com');
  if (!resolverUrl || (!providerBrand(resolverUrl.hostname, 'hubcloud') && !allowedGamerxyt)) return [];
  const resolverPage = await fetchPublicPage(resolverUrl.toString(), fetchImpl, signal);
  if (!resolverPage) return [];
  const candidates = new Set<string>();
  const pixelRegex = /https:\/\/pixeldrain\.(?:com|dev)\/(?:u|api\/file)\/[A-Za-z0-9_-]+(?:\?[^"'\\\s<]*)?/gi;
  for (const match of resolverPage.text.matchAll(pixelRegex)) {
    const url = pixeldrainDirect(match[0]);
    if (url) candidates.add(url);
  }
  for (const tag of anchorTags(resolverPage.text)) {
    const href = attr(tag, 'href');
    if (!href) continue;
    let url: URL;
    try { url = new URL(href, resolverPage.finalUrl); } catch { continue; }
    const direct = possibleDirectFileUrl(url.toString());
    if (direct) candidates.add(direct);
  }
  return [...candidates].slice(0, 16);
}

async function resolveHubDrive(raw: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  const drive = safePublicHttpsUrl(raw);
  if (!drive || !providerBrand(drive.hostname, 'hubdrive') || !drive.pathname.startsWith('/file/')) return [];
  const page = await fetchPublicPage(drive.toString(), fetchImpl, signal);
  if (!page) return [];
  for (const tag of anchorTags(page.text)) {
    const href = attr(tag, 'href');
    let url: URL;
    try { url = new URL(href, page.finalUrl); } catch { continue; }
    if (providerBrand(url.hostname, 'hubcloud') && url.pathname.startsWith('/drive/')) return resolveHubCloud(url.toString(), fetchImpl, signal);
  }
  return [];
}

async function resolveMirror(raw: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  const url = safePublicHttpsUrl(raw);
  if (!url) return [];
  if (providerBrand(url.hostname, 'greenmotors') || providerBrand(url.hostname, 'greenmountmotors')) {
    const targets = await resolveGreenmotors(url.toString(), fetchImpl, signal);
    const out: string[] = [];
    for (const target of targets) {
      const targetUrl = safePublicHttpsUrl(target);
      if (!targetUrl) continue;
      if (providerBrand(targetUrl.hostname, 'hubcloud')) out.push(...await resolveHubCloud(target, fetchImpl, signal));
      else if (providerBrand(targetUrl.hostname, 'hubdrive')) out.push(...await resolveHubDrive(target, fetchImpl, signal));
      else out.push(targetUrl.toString());
    }
    return out;
  }
  if (providerBrand(url.hostname, 'hubcloud')) return resolveHubCloud(url.toString(), fetchImpl, signal);
  if (providerBrand(url.hostname, 'hubdrive')) return resolveHubDrive(url.toString(), fetchImpl, signal);
  return [url.toString()];
}

export async function resolveDownloadMirror(raw: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<string[]> {
  return resolveMirror(raw, fetchImpl, signal);
}

async function mapLimit<T, R>(values: T[], limit: number, fn: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await fn(values[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function extractFiles(html: string, base: URL, query: DlQuery, label: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<DlCandidate[]> {
  const className = query.type === 'tv' ? 'episode-download-item' : 'download-item';
  const titleClass = query.type === 'tv' ? 'episode-file-title' : 'file-title';
  const entries: Array<{ name: string; size: string; mirrors: string[] }> = [];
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
    const mirrors = [...block.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)].map((match) => {
      try { return new URL(decodeHtml(match[1]), base).toString(); } catch { return ''; }
    }).filter(Boolean).slice(0, 12);
    if (mirrors.length) entries.push({ name, size, mirrors });
    if (entries.length >= 80) break;
  }
  const tasks = entries.flatMap((entry) => entry.mirrors.map((mirror) => ({ entry, mirror }))).slice(0, MAX_MIRRORS);
  const resolved = await mapLimit(tasks, 4, async ({ entry, mirror }) => {
    try {
      if (signal?.aborted) return [] as DlCandidate[];
      const urls = await resolveMirror(mirror, fetchImpl, signal);
      const candidates: DlCandidate[] = [];
      for (const downloadUrl of urls.slice(0, 8)) {
        if (!safePublicHttpsUrl(downloadUrl)) continue;
        if (!await verifyMkvBytes(downloadUrl, fetchImpl, signal)) continue;
        const host = new URL(downloadUrl).hostname;
        candidates.push({ name: entry.name, quality: qualityFromName(entry.name), size: entry.size, language: languageFromName(entry.name), downloadUrl, source: `${label} · ${host}` });
        if (candidates.length >= 6) break;
      }
      return candidates;
    } catch {
      return [] as DlCandidate[];
    }
  });
  return resolved.flat().slice(0, 40);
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
      return extractFiles(detailPage.text, detailPage.finalUrl, query, this.label, fetchImpl, signal);
    },
  };
}

export function fourkhdhubInternals() {
  return { decodeHtml, textContent, blocksWithClass, parseSearch, parseEpisode, extractFiles, greenmotorsPayload, decodeGreenmotorsPayload, pixeldrainDirect, normalizeTitle };
}
