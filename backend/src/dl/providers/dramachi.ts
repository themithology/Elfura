import { hasExactIdentity, isMkvFilename, languageFromName, qualityFromName, safePublicHttpsUrl, formatSize } from '../helpers.js';
import type { DlCandidate, DlMetadata, DlQuery, DlSource } from '../types.js';

const API_BASE = 'https://api.nodeobjects.com/';
const MAX_JSON_BYTES = 1_500_000;

async function getJson(url: URL, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; ElfuraDL/1.0)' },
    redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6500)]) : AbortSignal.timeout(6500),
  });
  if (!response.ok || !/application\/json/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_JSON_BYTES || !response.body) { await response.body?.cancel().catch(() => {}); return null; }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  try { return JSON.parse(Buffer.concat(chunks.map((x) => Buffer.from(x)), size).toString('utf8')) as Record<string, unknown>; }
  catch { return null; }
}

function unwrap(value: Record<string, unknown> | null): Record<string, unknown> {
  if (!value) return {};
  const data = value.data;
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : value;
}

function seasonNumber(value: string): number | null {
  const match = /(?:season\s*)?(\d{1,3})/i.exec(value);
  return match ? Number(match[1]) : null;
}

function episodeNumber(value: string, fallback: number): number {
  const seasonEpisode = /\bs(?:eason)?\s*0*\d{1,3}\s*e(?:p(?:isode)?)?\s*0*(\d{1,4})(?!\d)/i.exec(value);
  if (seasonEpisode) return Number(seasonEpisode[1]);
  const labeledEpisode = /\b(?:episode|ep)\s*0*(\d{1,4})(?!\d)/i.exec(value);
  return labeledEpisode ? Number(labeledEpisode[1]) : fallback;
}

function addQuery(base: URL, params: Record<string, string>): URL {
  const url = new URL(base);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url;
}

function buildDirectUrl(hostValue: unknown, rawPath: unknown): string | null {
  if (typeof hostValue !== 'string' || typeof rawPath !== 'string' || !hostValue.trim() || !rawPath.trim()) return null;
  // The upstream response supplies a CDN host and a relative file path. Do not
  // accept a scheme, credentials, or path in the host field.
  const host = hostValue.trim().replace(/\/$/, '');
  if (host.includes('/') || host.includes('@') || host.includes(':')) return null;
  const url = safePublicHttpsUrl(`https://${host}/cdn/${rawPath.trim().replace(/^\/+/, '')}`);
  return url?.toString() ?? null;
}

export function createDramachiSource(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): DlSource {
  const base = safePublicHttpsUrl(options.baseUrl || process.env.ELFURA_DL_DRAMACHI_API || API_BASE);
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    id: 'dramachi',
    label: 'Dramachi',
    async resolve(query: DlQuery, metadata: DlMetadata, signal?: AbortSignal): Promise<DlCandidate[]> {
      if (!base || query.type !== 'tv' || !query.season || !query.episode) return [];
      const searchUrl = addQuery(base, { interface: 'search', q: metadata.title, filter: 'all', page: '1' });
      const search = unwrap(await getJson(searchUrl, fetchImpl, signal));
      const rows = Array.isArray(search.data) ? search.data : [];
      const match = rows.slice(0, 50).find((row) => {
        if (!row || typeof row !== 'object') return false;
        const item = row as Record<string, unknown>;
        const content = String(item.content || '').toLowerCase();
        return (content === 'series' || content === 'tv' || content === 'tv series') &&
          hasExactIdentity(String(item.title || ''), typeof item.year === 'string' ? item.year.slice(0, 4) : '', query, metadata);
      }) as Record<string, unknown> | undefined;
      if (!match || typeof match.id !== 'string' || !/^\d{1,24}$/.test(match.id)) return [];

      const details = unwrap(await getJson(addQuery(base, { interface: 'title_v2', id: match.id }), fetchImpl, signal));
      const seasonMap = details.seasons && typeof details.seasons === 'object' && !Array.isArray(details.seasons)
        ? details.seasons as Record<string, unknown> : {};
      const versions: Array<{ rip: string; label: string }> = [];
      for (const [key, value] of Object.entries(seasonMap).slice(0, 32)) {
        if (seasonNumber(key) !== query.season || !value || typeof value !== 'object') continue;
        const list = (value as Record<string, unknown>).versions;
        if (!Array.isArray(list)) continue;
        for (const v of list.slice(0, 6)) {
          if (!v || typeof v !== 'object') continue;
          const item = v as Record<string, unknown>;
          if (typeof item.rip === 'string' && item.rip.length <= 200) versions.push({ rip: item.rip, label: String(item.version_name || '') });
        }
      }
      const output: DlCandidate[] = [];
      for (const version of versions.slice(0, 5)) {
        const listData = unwrap(await getJson(addQuery(base, { interface: 'eplist', season: version.rip, id: match.id }), fetchImpl, signal));
        const episodes = Array.isArray(listData.episode_list) ? listData.episode_list : [];
        const episodeRows = episodes.slice(0, 300).filter((row, index) => {
          if (!row || typeof row !== 'object') return false;
          const item = row as Record<string, unknown>;
          const title = String(item.f_title || item.title || '');
          return episodeNumber(title, index + 1) === query.episode &&
            (typeof item.fid === 'string' || typeof item.fid === 'number');
        }).slice(0, 6);
        for (const episode of episodeRows) {
          const item = episode as Record<string, unknown>;
          const fid = String(item.fid);
          const disk = String(item.disk || '');
          if (!/^[-\w.]{1,128}$/.test(fid) || disk.length > 200) continue;
          const fileData = unwrap(await getJson(addQuery(base, { interface: 'getFile', fid, findex: disk }), fetchImpl, signal));
          const hostInfo = fileData.hostInfo && typeof fileData.hostInfo === 'object' ? fileData.hostInfo as Record<string, unknown> : {};
          const files = Array.isArray(fileData.fileInfo) ? fileData.fileInfo : [];
          // The API distinguishes download-capable hosts. Do not relabel ordinary
          // playback streams as downloads when it explicitly says downloads are off.
          if (hostInfo.isDL !== true) continue;
          for (const rawFile of files.slice(0, 20)) {
            if (!rawFile || typeof rawFile !== 'object') continue;
            const file = rawFile as Record<string, unknown>;
            const explicitExt = String(file.ext || '').replace(/^\./, '').toLowerCase();
            const name = String(file.filename || file.f_title || item.f_title || item.title ||
              (explicitExt === 'mkv' ? `${fid}.mkv` : '')).slice(0, 240);
            if (!name || !isMkvFilename(name)) continue;
            const downloadUrl = buildDirectUrl(hostInfo.host, file.url);
            if (!downloadUrl) continue;
            output.push({
              name, quality: String(file.quality || item.quality || qualityFromName(name)),
              size: formatSize(file.size || item.size), language: languageFromName(`${version.label} ${name}`),
              downloadUrl, source: 'Dramachi',
            });
          }
        }
        if (output.length >= 20) break;
      }
      return output;
    },
  };
}

export const dramachiInternals = { buildDirectUrl, episodeNumber, seasonNumber };
