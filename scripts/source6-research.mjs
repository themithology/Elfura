#!/usr/bin/env node
/**
 * Source 6 probe v3 — ONE packed line per target (host-only, public repo).
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const EMBED_REFERER = 'https://embed.theogpiratebot.online/';
const TARGETS = [
  ['anime', 'https://r2.vidsync.pro/v5/anime/21/1_1.json'],
  ['tv', 'https://r2.vidsync.pro/v5/tv/119051/1_1.json'],
  ['movie', 'https://r2.vidsync.pro/v5/movie/693134/1_1.json'],
];
const notice = (title, msg) => console.log(`::notice title=${String(title).slice(0, 150)}::${String(msg ?? '').replace(/\s+/g, ' ').slice(0, 810)}`);
const extOf = (u) => { try { const p = new URL(u).pathname.toLowerCase(); return p.endsWith('.m3u8') ? 'hls' : p.endsWith('.mpd') ? 'dash' : p.endsWith('.mp4') ? 'mp4' : 'other'; } catch { return 'bad'; } };
const hostOf = (u) => { try { return new URL(u).host; } catch { return 'bad-url'; } };
for (const [label, url] of TARGETS) {
  for (const [via, headers] of [['ref', { Referer: EMBED_REFERER, 'User-Agent': UA }], ['noref', { 'User-Agent': UA }]]) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15_000), redirect: 'manual' });
      const text = await res.text();
      let b;
      try { b = JSON.parse(text); } catch { notice(`${label}-${via}`, `status=${res.status} ct=${res.headers.get('content-type') || '?'} bytes=${text.length} parse=FAIL`); continue; }
      const srcs = Array.isArray(b.sources) ? b.sources : [];
      const audio = Array.isArray(b.audioTracks) ? b.audioTracks : [];
      const subs = Array.isArray(b.subtitles) ? b.subtitles : [];
      const hist = new Map();
      const providerHist = new Map();
      const serverHist = new Map();
      for (const s of srcs) {
        const key = `${hostOf(s.url)}|${extOf(s.url)}`;
        hist.set(key, (hist.get(key) ?? 0) + 1);
        for (const [name, field] of [['provider', s.provider ?? s.server ?? s.source], ['name', s.name]]) {
          if (field) { const m = field === s.source ? providerHist : serverHist; m.set(String(field).slice(0, 18), (m.get(String(field).slice(0, 18)) ?? 0) + 1); }
        }
      }
      const histStr = [...hist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k}x${n}`).join(' ');
      const provStr = [...providerHist.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, n]) => `${k}x${n}`).join(' ');
      notice(`${label}-${via}`, `status=${res.status} bytes=${text.length} title=${JSON.stringify(b.title ?? '').slice(0, 44)} mediaType=${b.mediaType} season=${b.season} episode=${b.episode} schema=${b.schema} v=${b.version} exp=${b.expiresAt?.slice(0, 10)} | providers=${(b.providers ?? []).join('/')} | sources=${srcs.length} audio=${audio.length} subs=${subs.length} editions=${(b.editions ?? []).length} | hosts=${histStr} | prov=${provStr || '-'} | audioLangs=${audio.map(a => a.language).slice(0, 20).join(',')}`);
    } catch (err) {
      notice(`${label}-${via}-error`, String(err?.message ?? err).slice(0, 150));
    }
  }
}
console.log('::notice title=Source6Probe::done');
