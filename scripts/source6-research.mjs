#!/usr/bin/env node
/**
 * Source 6 probe v2 — host-only, packed notices (public repo).
 * Emits at most ~4 lines per target. No paths, no query strings.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const EMBED_REFERER = 'https://embed.theogpiratebot.online/';
const TARGETS = [
  ['anime', 'https://r2.vidsync.pro/v5/anime/21/1_1.json'],
  ['tv', 'https://r2.vidsync.pro/v5/tv/119051/1_1.json'],
  ['movie', 'https://r2.vidsync.pro/v5/movie/693134/1_1.json'],
];
const notice = (title, msg) => console.log(`::notice title=${String(title).slice(0, 150)}::${String(msg ?? '').replace(/\s+/g, ' ').slice(0, 800)}`);
const hostOf = (u) => { try { return new URL(u).host; } catch { return 'bad-url'; } };
const extOf = (u) => { try { const p = new URL(u).pathname.toLowerCase(); return p.endsWith('.m3u8') ? 'hls' : p.endsWith('.mpd') ? 'dash' : p.endsWith('.mp4') ? 'mp4' : p.slice(p.lastIndexOf('.') + 1).slice(0, 6); } catch { return 'bad'; } };
const brief = (v) => {
  if (v == null) return String(v);
  if (typeof v === 'string') return /^https?:\/\//.test(v) ? `url(${hostOf(v)}:${extOf(v)})` : JSON.stringify(v.slice(0, 24));
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `array[${v.length}]`;
  return `object{${Object.keys(v).length}}`;
};
const objShape = (v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v).map(([k, x]) => `${k}=${brief(x)}`).join(',') : 'not-object';
const arrSamples = (arr, n = 3) => (Array.isArray(arr) ? arr : []).slice(0, n).map((x) => (x && typeof x === 'object' ? objShape(x).slice(0, 220) : brief(x))).join(' ;; ');
for (const [label, url] of TARGETS) {
  for (const [via, headers] of [['ref', { Referer: EMBED_REFERER, 'User-Agent': UA }], ['noref', { 'User-Agent': UA }]]) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15_000), redirect: 'manual' });
      const text = await res.text();
      let body;
      try { body = JSON.parse(text); } catch { notice(`${label}-${via}`, `status=${res.status} ct=${res.headers.get('content-type') || '?'} bytes=${text.length} parse=FAIL head=${text.slice(0, 80)}`); continue; }
      notice(`${label}-${via}-top`, `status=${res.status} bytes=${text.length} keys=${Object.keys(body).join('|')} verifiedStrict=${JSON.stringify(body.verifiedStrict)} expiresAt=${body.expiresAt ?? '-'} ttl=${body.ttlSeconds ?? '-'}`);
      notice(`${label}-${via}-providers`, `providers=${JSON.stringify(body.providers).slice(0, 400)}`);
      notice(`${label}-${via}-sources[0-2]`, arrSamples(body.sources, 3));
      notice(`${label}-${via}-tracks`, `audio[0-2]=${arrSamples(body.audioTracks, 2)} subs[0-2]=${arrSamples(body.subtitles, 2)} editions=${JSON.stringify(body.editions)?.slice(0, 200)}`);
    } catch (err) {
      notice(`${label}-${via}-error`, String(err?.message ?? err).slice(0, 150));
    }
  }
}
console.log('::notice title=Source6Probe::done');
