#!/usr/bin/env node
/**
 * Source 6 probe v4 — entry shapes + anime id lookup. Host-only, public repo.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const EMBED_REFERER = 'https://embed.theogpiratebot.online/';
const notice = (title, msg) => console.log(`::notice title=${String(title).slice(0, 150)}::${String(msg ?? '').replace(/\s+/g, ' ').slice(0, 810)}`);
const bucket = async (u) => {
  const res = await fetch(u, { headers: { Accept: 'application/json', Referer: EMBED_REFERER, 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
  return res.json();
};
const scrub = (s) => String(s).replace(/[\w-]{24,}/g, '<tok>').slice(0, 160); // never print long tokens
for (const [label, url] of [['movie', 'https://r2.vidsync.pro/v5/movie/693134/1_1.json'], ['tv', 'https://r2.vidsync.pro/v5/tv/119051/1_1.json'], ['anime', 'https://r2.vidsync.pro/v5/anime/21/1_1.json']]) {
  try {
    const b = await bucket(url);
    const srcs = b.sources ?? [];
    // shape of first HLS source and first non-HLS (shard/proxy) source
    const hls = srcs.find(s => /\.m3u8/i.test(s?.url ?? ''));
    const other = srcs.find(s => s && !/\.m3u8/i.test(s?.url ?? '') && String(s?.url).includes('workers.dev'));
    const shape = (s) => s ? Object.entries(s).map(([k, v]) => `${k}:${/^https?:/.test(String(v)) ? `url(${new URL(v).host},${String(v).includes('token=') || String(v).includes('sig=') ? 'signed' : 'plain'},${new URL(v).pathname.slice(-12)})` : JSON.stringify(v)?.slice(0, 30)}`).join(' ') : 'none';
    notice(`${label}-hls-entry`, shape(hls));
    notice(`${label}-proxy-entry`, shape(other));
    notice(`${label}-audio`, JSON.stringify(b.audioTracks ?? []).slice(0, 700));
    const sub = (b.subtitles ?? [])[0];
    notice(`${label}-sub`, sub ? Object.entries(sub).map(([k, v]) => `${k}:${k === 'url' ? `url(${new URL(v).host},hidden)` : String(v).slice(0, 30)}`).join(' ') : 'none');
  } catch (err) {
    notice(`${label}-error`, String(err?.message ?? err).slice(0, 150));
  }
}
try {
  const res = await fetch('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query: 'query($id:Int){ Media(id:$id, type:ANIME){ id title{ romaji english native } episodes seasonYear isAdult } }', variables: { id: 21 } }), signal: AbortSignal.timeout(12_000) });
  const j = await res.json();
  notice('anilist-21', JSON.stringify(j?.data?.Media ?? j?.errors ?? j).slice(0, 400));
} catch (err) { notice('anilist-21-error', String(err?.message ?? err).slice(0, 150)); }
console.log('::notice title=Source6Probe::done');
