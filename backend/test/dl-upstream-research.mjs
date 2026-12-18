import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { blocksWithClass } from '../../dist/backend/dl/helpers.js';

const MAX_BYTES = 1_500_000;
const record = { tested_at: new Date().toISOString(), providers: [] };

async function get(url) {
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json,text/html;q=0.9,*/*;q=0.5', 'user-agent': 'Mozilla/5.0 (compatible; ElfuraDLResearch/1.0)' },
      redirect: 'follow', signal: AbortSignal.timeout(10_000),
    });
    const host = (() => { try { return new URL(response.url).hostname; } catch { return ''; } })();
    const declared = Number(response.headers.get('content-length') || 0);
    if (!response.body || declared > MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status, host, contentType: response.headers.get('content-type') || '', text: '', bytes: declared || null, truncated: declared > MAX_BYTES };
    }
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > MAX_BYTES) { truncated = true; await reader.cancel().catch(() => {}); break; }
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return { status: response.status, host, contentType: response.headers.get('content-type') || '', text: Buffer.concat(chunks).toString('utf8'), bytes: Math.min(bytes, MAX_BYTES), truncated };
  } catch (error) {
    return { status: null, host: '', contentType: '', text: '', bytes: 0, truncated: false, error: error instanceof Error ? error.name : 'Error' };
  }
}

function titleCards(html) {
  const rows = [];
  const re = /<a\b(?=[^>]*\bclass=["'][^"']*\bmovie-card\b[^"']*["'])[^>]*>[\s\S]*?<\/a\s*>/gi;
  for (const match of html.matchAll(re)) {
    const card = match[0];
    const title = /<[^>]*class=["'][^"']*\bmovie-card-title\b[^"']*["'][^>]*>([\s\S]*?)<\//i.exec(card)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
    const meta = /<[^>]*class=["'][^"']*\bmovie-card-meta\b[^"']*["'][^>]*>([\s\S]*?)<\//i.exec(card)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
    const href = /<a\b[^>]*\bhref=["']([^"']+)["']/i.exec(card)?.[1] || '';
    if (title) rows.push({ title: title.slice(0, 100), year: /\b(?:19|20)\d{2}\b/.exec(meta)?.[0] || '', series: /-series-/i.test(href), hasLocalHref: href.startsWith('/') });
    if (rows.length >= 12) break;
  }
  return rows;
}

async function researchFourK() {
  const provider = { name: '4KHDHub' };
  const page = await get('https://4khdhub.one/?s=Inception');
  provider.search = { status: page.status, host: page.host, contentType: page.contentType, bytes: page.bytes, truncated: page.truncated, error: page.error || '' };
  if (!page.text) return provider;
  const cards = titleCards(page.text);
  provider.search.cardCount = cards.length;
  provider.search.preview = cards.slice(0, 8);
  const matchIndex = cards.findIndex((row) => row.title.toLowerCase() === 'inception' && row.year === '2010' && !row.series);
  if (matchIndex < 0) return provider;
  const rawCard = [...page.text.matchAll(/<a\b(?=[^>]*\bclass=["'][^"']*\bmovie-card\b[^"']*["'])[^>]*>[\s\S]*?<\/a\s*>/gi)][matchIndex]?.[0] || '';
  const href = /<a\b[^>]*\bhref=["']([^"']+)["']/i.exec(rawCard)?.[1];
  let detailUrl;
  try { detailUrl = new URL(href, `https://${page.host}/`); } catch { return provider; }
  if (!['4khdhub.one', '4khdhub.lol'].includes(detailUrl.hostname.replace(/^www[.]/i, '').toLowerCase())) return provider;
  const detail = await get(detailUrl.toString());
  const titleBlocks = [...blocksWithClass(detail.text, 'download-item'), ...blocksWithClass(detail.text, 'episode-download-item')].slice(0, 80);
  const rawMirrorRefs = [];
  const fileRows = titleBlocks.map((block) => {
    const name = /<[^>]*class=["'][^"']*\b(?:file-title|episode-file-title)\b[^"']*["'][^>]*>([\s\S]*?)<\//i.exec(block)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
    const hrefs = [...block.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi)].map((m) => m[1]);
    rawMirrorRefs.push(...hrefs);
    const mirrors = hrefs.map((href) => {
      try { const url = new URL(href, detailUrl); return { host: url.hostname, pathClass: url.pathname.split('/').filter(Boolean).slice(0, 2).join('/'), label: /hubcloud/i.test(url.hostname) ? 'HubCloud' : /hubdrive/i.test(url.hostname) ? 'HubDrive' : /greenmotors|greenmountmotors/i.test(url.hostname) ? 'GreenMotors' : /pixeldrain/i.test(url.hostname) ? 'PixelDrain' : 'Other' }; } catch { return { host: '', pathClass: '', label: 'Invalid' }; }
    });
    return { name: name.slice(0, 140), links: hrefs.length, directMkvLinkCount: hrefs.filter((h) => /\.mkv(?:$|[?#])/i.test(h)).length, resolverLinkCount: hrefs.filter((h) => /hubcloud|hubdrive|greenmotors|greenmountmotors/i.test(h)).length, mirrors };
  }).filter((row) => row.name);
  const mirrorPages = [];
  for (const mirrorUrl of [...new Set(rawMirrorRefs)].slice(0, 2)) {
    let parsed; try { parsed = new URL(mirrorUrl, detailUrl); } catch { continue; }
    if (parsed.protocol !== 'https:') continue;
    const mirror = await get(parsed.toString());
    const links = [...mirror.text.matchAll(/<a\b[^>]*\bhref=[\"']([^\"']+)[\"'][^>]*>/gi)].slice(0, 40).map((m) => {
      try { const url = new URL(m[1], parsed); return { host: url.hostname, pathClass: url.pathname.split('/').filter(Boolean).slice(0, 2).join('/'), label: /pixeldrain/i.test(url.hostname) ? 'PixelDrain' : /hubcloud/i.test(url.hostname) ? 'HubCloud' : /drive.google|googleusercontent|storage.googleapis/i.test(url.hostname) ? 'GoogleStorage' : /cloudflare|r2\.dev/i.test(url.hostname) ? 'CloudflareStorage' : 'Other' }; } catch { return { host: '', pathClass: '', label: 'Invalid' }; }
    });
    mirrorPages.push({ requestedHost: parsed.hostname, status: mirror.status, finalHost: mirror.host, contentType: mirror.contentType, bytes: mirror.bytes, linkCount: links.length, linkPreview: links.slice(0, 12), error: mirror.error || '' });
  }
  provider.detail = { status: detail.status, host: detail.host, contentType: detail.contentType, bytes: detail.bytes, downloadBlockCount: titleBlocks.length, filePreview: fileRows.slice(0, 12), mirrorPages, error: detail.error || '' };
  return provider;
}

async function researchDramachi() {
  const provider = { name: 'Dramachi' };
  const searchUrl = new URL('https://api.nodeobjects.com/');
  searchUrl.search = new URLSearchParams({ interface: 'search', q: 'Game of Thrones', filter: 'all', page: '1' }).toString();
  const search = await get(searchUrl.toString());
  provider.search = { status: search.status, host: search.host, contentType: search.contentType, bytes: search.bytes, truncated: search.truncated, error: search.error || '' };
  if (!search.text) return provider;
  let searchJson;
  try { searchJson = JSON.parse(search.text); } catch { provider.search.json = false; return provider; }
  const rows = Array.isArray(searchJson.data) ? searchJson.data : [];
  provider.search.json = true;
  provider.search.resultCount = rows.length;
  provider.search.preview = rows.slice(0, 8).map((row) => ({ title: String(row.title || '').slice(0, 100), year: String(row.year || '').slice(0, 8), content: String(row.content || '').slice(0, 30), idPresent: Boolean(row.id) }));
  const match = rows.find((row) => String(row.title || '').toLowerCase() === 'game of thrones' && String(row.year || '').slice(0, 4) === '2011' && ['series', 'tv', 'tv series'].includes(String(row.content || '').toLowerCase()));
  if (!match) return provider;
  const detailsUrl = new URL('https://api.nodeobjects.com/');
  detailsUrl.search = new URLSearchParams({ interface: 'title_v2', id: String(match.id) }).toString();
  const detail = await get(detailsUrl.toString());
  let detailJson;
  try { detailJson = JSON.parse(detail.text); } catch { provider.detail = { status: detail.status, json: false }; return provider; }
  const seasons = detailJson.seasons && typeof detailJson.seasons === 'object' ? detailJson.seasons : {};
  const seasonKey = Object.keys(seasons).find((key) => /(?:season\s*)?0*1\b/i.test(key));
  const versions = seasonKey && Array.isArray(seasons[seasonKey]?.versions) ? seasons[seasonKey].versions : [];
  provider.detail = { status: detail.status, json: true, seasonKeys: Object.keys(seasons).slice(0, 12), seasonOneVersionCount: versions.length, versionNames: versions.slice(0, 8).map((v) => String(v.version_name || '').slice(0, 70)), ripAvailable: versions.slice(0, 8).map((v) => Boolean(v.rip)) };
  const version = versions.find((item) => typeof item.rip === 'string' && item.rip);
  if (!version) return provider;
  const episodeUrl = new URL('https://api.nodeobjects.com/');
  episodeUrl.search = new URLSearchParams({ interface: 'eplist', season: version.rip, id: String(match.id) }).toString();
  const episodeResponse = await get(episodeUrl.toString());
  let episodeJson;
  try { episodeJson = JSON.parse(episodeResponse.text); } catch { provider.episodes = { status: episodeResponse.status, json: false }; return provider; }
  const episodes = Array.isArray(episodeJson.episode_list) ? episodeJson.episode_list : [];
  const episodeOne = episodes.find((row, index) => {
    const title = String(row.f_title || row.title || '');
    const match = /\bs0*(\d{1,3})\s*e0*(\d{1,4})(?!\d)/i.exec(title);
    return (match && Number(match[1]) === 1 && Number(match[2]) === 1) || (!match && index === 0 && /\b(?:episode|ep)\s*0*1(?!\d)/i.test(title));
  });
  provider.episodes = { status: episodeResponse.status, json: true, count: episodes.length, titlePreview: episodes.slice(0, 12).map((row) => String(row.f_title || row.title || '').slice(0, 120)), episodeOne: episodeOne ? { title: String(episodeOne.f_title || episodeOne.title || '').slice(0, 140), fidPresent: Boolean(episodeOne.fid), diskPresent: Boolean(episodeOne.disk), quality: String(episodeOne.quality || '').slice(0, 30), size: String(episodeOne.size || '').slice(0, 30) } : null };
  if (!episodeOne?.fid) return provider;
  const fileUrl = new URL('https://api.nodeobjects.com/');
  fileUrl.search = new URLSearchParams({ interface: 'getFile', fid: String(episodeOne.fid), findex: String(episodeOne.disk || '') }).toString();
  const fileResponse = await get(fileUrl.toString());
  let fileJson;
  try { fileJson = JSON.parse(fileResponse.text); } catch { provider.file = { status: fileResponse.status, json: false }; return provider; }
  const hostInfo = fileJson.hostInfo || {};
  const files = Array.isArray(fileJson.fileInfo) ? fileJson.fileInfo : [];
  provider.file = { status: fileResponse.status, json: true, isDL: hostInfo.isDL ?? null, hostPresent: Boolean(hostInfo.host), fileCount: files.length, files: files.slice(0, 8).map((item) => ({ filename: String(item.filename || item.f_title || '').slice(0, 140), ext: String(item.ext || '').slice(0, 12), urlPresent: Boolean(item.url), urlMkvSuffix: typeof item.url === 'string' && /\.mkv(?:$|[?#])/i.test(item.url) })) };
  return provider;
}

record.providers.push(await researchFourK());
record.providers.push(await researchDramachi());
console.log(JSON.stringify(record, null, 2));
if (process.env.RUNNER_TEMP) {
  const runId = (process.env.GITHUB_RUN_ID || 'local').replace(/[^A-Za-z0-9_-]/g, '');
  await writeFile(path.join(process.env.RUNNER_TEMP, `dl-upstream-research-${runId}.json`), `${JSON.stringify(record, null, 2)}\n`);
}
