#!/usr/bin/env node
/**
 * Source 6 permission-backend research probe — public repo, so output is
 * deliberately host-only: structure, counts, extensions. Never paths, never query strings.
 * Run in GitHub Actions (runner IPs are not the embed's IP anyway; shapes only).
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const EMBED_REFERER = 'https://embed.theogpiratebot.online/';
const TARGETS = [
  ['anime', 'https://r2.vidsync.pro/v5/anime/21/1_1.json'],
  ['tv', 'https://r2.vidsync.pro/v5/tv/119051/1_1.json'],
  ['movie', 'https://r2.vidsync.pro/v5/movie/693134/1_1.json'],
];
const notice = (title, msg) => console.log(`::notice title=${String(title).slice(0, 150)}::${String(msg ?? '').replace(/\s+/g, ' ').slice(0, 800)}`);
const extOf = (u) => { try { const p = new URL(u).pathname.toLowerCase(); return p.endsWith('.m3u8') ? 'hls' : p.endsWith('.mpd') ? 'dash' : p.endsWith('.mp4') ? 'mp4' : p.split('.').pop().slice(0, 8); } catch { return 'bad-url'; } };
const hostOf = (u) => { try { return new URL(u).host; } catch { return 'bad-url'; } };
const summarize = (v, depth = 0) => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return `array[${v.length}]`;
  if (typeof v === 'object') return `object{${Object.keys(v).join('|')}}`;
  if (typeof v === 'string') {
    if (/^https?:\/\//.test(v)) return `url(${hostOf(v)} ${extOf(v)})`;
    return `string(${v.length})`;
  }
  return `${typeof v}(${String(v).slice(0, 40)})`;
};
for (const [label, url] of TARGETS) {
  for (const [via, headers] of [['embed-referer', { Referer: EMBED_REFERER, 'User-Agent': UA }], ['no-referer', { 'User-Agent': UA }]]) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15_000), redirect: 'manual' });
      const text = await res.text();
      let body;
      try { body = JSON.parse(text); } catch { notice(`${label}/${via}`, `status=${res.status} ct=${res.headers.get('content-type') || '?'} bytes=${text.length} parse=FAIL head=${text.slice(0, 120).replace(/[\r\n]/g, ' ')}`); continue; }
      notice(`${label}/${via}-meta`, `status=${res.status} bytes=${text.length} type=${Array.isArray(body) ? 'array' : 'object'} keys=${Object.keys(body ?? {}).join('|')}`);
      let _c = 0;
      const notice_count = () => ++_c;
      const walk = (v, path, depth) => {
        if (depth > 3 || notice_count() > 46) return;
        if (Array.isArray(v)) {
          v.slice(0, 12).forEach((item, i) => walk(item, `${path}[${i}]`, depth + 1));
          if (v.length > 12) notice(`${label}/${via}-${path}`, `…and ${v.length - 12} more`);
          return;
        }
        if (v && typeof v === 'object') {
          for (const [k, x] of Object.entries(v)) notice(`${label}/${via}-${path}.${k}`, summarize(x, depth + 1));
          return;
        }
        notice(`${label}/${via}-${path}`, summarize(v, depth + 1));
      };
      walk(body, '$', 0);
    } catch (err) {
      notice(`${label}/${via}-error`, String(err?.message ?? err).slice(0, 200));
    }
  }
}
console.log('::notice title=Source6Probe::done');
