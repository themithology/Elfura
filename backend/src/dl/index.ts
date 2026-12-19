import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DlCandidate, DlMetadata, DlQuery, DlSource } from './types.js';
import { dedupeCandidates } from './helpers.js';
import { createFourKHdHubSource } from './providers/fourkhdhub.js';
import { createDramachiSource } from './providers/dramachi.js';
import { createMoviesDriveSource } from './providers/moviesdrive.js';
import { createHdhub4uSource } from './providers/hdhub4u.js';

export interface DlApiOptions {
  apiKeys: string;
  sources: DlSource[];
  lookupMetadata(query: DlQuery): Promise<DlMetadata | null>;
  perMinute?: number;
  providerTimeoutMs?: number;
}

const DOCS = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Elfura DL API</title><style>body{font:16px/1.55 system-ui,sans-serif;max-width:850px;margin:3rem auto;padding:0 1rem;color:#17202a}pre,code{background:#f2f4f7;padding:.2rem .4rem;border-radius:.35rem}pre{padding:1rem;overflow:auto}table{border-collapse:collapse}td,th{padding:.45rem .7rem;border:1px solid #ddd;text-align:left}h1,h2{line-height:1.2}</style><h1>Elfura Download API</h1><p>Find fresh direct MKV links for a TMDB movie or TV episode. Links are provider-hosted and may expire; request new links when a download fails.</p><h2>Endpoint</h2><pre>GET /dl?type=movie&amp;tmdb_id=278</pre><p>TV example: <code>/dl?type=tv&amp;tmdb_id=1399&amp;season=1&amp;episode=1</code></p><table><tr><th>Parameter</th><th>Required</th><th>Notes</th></tr><tr><td>type</td><td>yes</td><td>movie or tv</td></tr><tr><td>tmdb_id</td><td>yes</td><td>Numeric TMDB id</td></tr><tr><td>season, episode</td><td>TV only</td><td>Positive integers; default to 1</td></tr><tr><td>api_key</td><td>yes</td><td>Query parameter or X-API-Key header (header recommended)</td></tr><tr><td>limit</td><td>no</td><td>Maximum results, 1–50; defaults to 20</td></tr></table><h2>Response</h2><pre>{
  "success": true,
  "type": "movie",
  "tmdb_id": "278",
  "imdb_id": "tt0111161",
  "downloads": [{
    "name": "Example.1080p.mkv",
    "quality": "1080p",
    "size": "2.1 GB",
    "language": "English",
    "source": "4KHDHub",
    "download_url": "https://provider.example/file.mkv"
  }]
}</pre><h2>Errors</h2><p><code>401</code> invalid/missing key · <code>422</code> invalid input · <code>404</code> title not found · <code>429</code> request limit · <code>502</code> no usable MKV links · <code>503</code> API keys not configured.</p><p>Server operator: configure <code>ELFURA_DL_API_KEYS</code> as a comma-separated list of keys. This API is separate from Elfura playback and does not alter player source resolution.</p></html>`;

function send(res: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(bytes.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'X-API-Key, Accept',
    'access-control-allow-methods': 'GET, OPTIONS',
  });
  res.end(bytes);
}

function equalSecret(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function parsePositive(raw: string | null, fallback: number, max: number): number | null {
  if (raw === null || raw === '') return fallback;
  if (!/^\d{1,5}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;
}

function candidateToJson(item: DlCandidate) {
  return {
    name: item.name,
    quality: item.quality || 'Unknown',
    size: item.size || 'Unknown',
    language: item.language || 'Unknown',
    source: item.source,
    download_url: item.downloadUrl,
  };
}

export function createDlApi(options: DlApiOptions) {
  const keys = [...new Set(options.apiKeys.split(',').map((key) => key.trim()).filter((key) => /^[A-Za-z0-9_-]{8,128}$/.test(key)))];
  const perMinute = Math.max(1, Math.min(120, Math.floor(options.perMinute ?? 20)));
  const providerTimeoutMs = Math.max(100, Math.min(20_000, Math.floor(options.providerTimeoutMs ?? 20_000)));
  const windows = new Map<string, number[]>();
  const now = () => Date.now();

  const handle = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = url.pathname;
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers': 'X-API-Key, Accept', 'cache-control': 'no-store',
      });
      res.end();
      return;
    }
    if (pathname === '/dl/docs') {
      if (method !== 'GET' && method !== 'HEAD') { send(res, 405, { success: false, error: 'method not allowed' }); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(method === 'HEAD' ? undefined : DOCS);
      return;
    }
    if (pathname !== '/dl') { send(res, 404, { success: false, error: 'not found' }); return; }
    if (method !== 'GET') { send(res, 405, { success: false, error: 'method not allowed' }); return; }
    if (!keys.length) { send(res, 503, { success: false, error: 'download API is not configured' }); return; }
    const key = String(req.headers['x-api-key'] || url.searchParams.get('api_key') || '').trim();
    if (!keys.some((candidate) => equalSecret(key, candidate))) { send(res, 401, { success: false, error: 'missing or invalid API key' }); return; }

    const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
    const at = now();
    const window = (windows.get(keyId) || []).filter((stamp) => at - stamp < 60_000);
    if (window.length >= perMinute) { windows.set(keyId, window); send(res, 429, { success: false, error: 'API key rate limit reached' }); return; }
    window.push(at);
    windows.set(keyId, window);
    if (windows.size > 10_000) {
      for (const [id, stamps] of windows) if (!stamps.some((stamp) => at - stamp < 60_000)) windows.delete(id);
    }

    const typeRaw = (url.searchParams.get('type') || '').toLowerCase();
    if (typeRaw !== 'movie' && typeRaw !== 'tv') { send(res, 422, { success: false, error: 'type must be movie or tv' }); return; }
    const tmdbId = url.searchParams.get('tmdb_id') || '';
    if (!/^\d{1,12}$/.test(tmdbId) || Number(tmdbId) < 1) { send(res, 422, { success: false, error: 'tmdb_id must be numeric' }); return; }
    const season = typeRaw === 'tv' ? parsePositive(url.searchParams.get('season'), 1, 999) : undefined;
    const episode = typeRaw === 'tv' ? parsePositive(url.searchParams.get('episode'), 1, 9999) : undefined;
    if (typeRaw === 'tv' && (!season || !episode)) { send(res, 422, { success: false, error: 'season and episode must be positive integers' }); return; }
    const limit = parsePositive(url.searchParams.get('limit'), 20, 50);
    if (!limit) { send(res, 422, { success: false, error: 'limit must be between 1 and 50' }); return; }
    const query: DlQuery = { type: typeRaw, tmdbId, ...(season ? { season } : {}), ...(episode ? { episode } : {}) };

    let metadata: DlMetadata | null;
    try { metadata = await options.lookupMetadata(query); }
    catch { send(res, 502, { success: false, error: 'title lookup is temporarily unavailable' }); return; }
    if (!metadata?.title) { send(res, 404, { success: false, error: 'title not found' }); return; }

    const settled = await Promise.allSettled(options.sources.map(async (source) => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error('provider deadline exceeded'));
          reject(new Error('provider deadline exceeded'));
        }, providerTimeoutMs);
        timer.unref?.();
      });
      try {
        return await Promise.race([source.resolve(query, metadata!, controller.signal), deadline]);
      } finally {
        if (timer) clearTimeout(timer);
        controller.abort();
      }
    }));
    const candidates: DlCandidate[] = [];
    for (const result of settled) if (result.status === 'fulfilled') candidates.push(...result.value);
    const downloads = dedupeCandidates(candidates, limit).map(candidateToJson);
    if (!downloads.length) { send(res, 502, { success: false, error: 'no direct MKV links are available right now' }); return; }
    send(res, 200, {
      success: true,
      type: typeRaw,
      tmdb_id: tmdbId,
      imdb_id: metadata.imdbId,
      ...(typeRaw === 'tv' ? { season, episode } : {}),
      downloads,
    });
  };
  return { handle, docs: DOCS };
}

export function createDefaultDlSources() {
  // Keep the standalone download catalog isolated from Elfura's playback registry.
  // MovieBox itself is intentionally not listed here: the prior live probe found
  // its signed MP4 links HTTP 426 and no accessible MKV body. Dramachi remains
  // qualified by verified direct MKV bytes for Game of Thrones S01E01; its other
  // probes were empty, so retain it narrowly while broadening live coverage.
  // HDHub4u is included after repeated filename-level identity plus Matroska-byte
  // confirmation for Inception, Jawan, and Dangal; the adapter now exposes only
  // the upstream filename and derives language from that filename. TV coverage
  // remains unqualified until matching episode filenames and bytes are observed.
  // The TUI's regional BDIX providers are also omitted: one uses private LAN
  // addresses and the other is HTTP-only, unsuitable for a public HTTPS API.
  return [createFourKHdHubSource(), createDramachiSource(), createMoviesDriveSource(), createHdhub4uSource()] as DlSource[];
}
