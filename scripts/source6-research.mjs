#!/usr/bin/env node
const notice = (t, m) => console.log(`::notice title=${t}::${String(m ?? '').replace(/\s+/g, ' ').slice(0, 810)}`);
try {
  const res = await fetch('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query: 'query($id:Int){ Media(id:$id, type:ANIME){ id title{romaji english} episodes seasonYear } }', variables: { id: 21 } }), signal: AbortSignal.timeout(12_000) });
  const j = await res.json();
  notice('anilist-21', JSON.stringify(j?.data?.Media ?? j));
} catch (e) { notice('anilist-21-error', String(e?.message ?? e)); }
try {
  const res = await fetch('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query: 'query($id:Int){ Media(id:$id, type:ANIME){ id title{romaji english} episodes seasonYear } }', variables: { id: 20 } }), signal: AbortSignal.timeout(12_000) });
  const j = await res.json();
  notice('anilist-20', JSON.stringify(j?.data?.Media ?? j));
} catch (e) { notice('anilist-20-error', String(e?.message ?? e)); }
console.log('::notice title=done::ok');
// existence check only — status + byte size, no content dump
const UA6 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
for (const [label, path] of [['anime-jjk', '/v5/anime/113415/1_1.json'], ['anime-op', '/v5/anime/21/1_1.json']]) {
  try {
    const res = await fetch(`https://r2.vidsync.pro${path}`, { headers: { Accept: 'application/json', 'User-Agent': UA6, Referer: 'https://embed.theogpiratebot.online/' }, signal: AbortSignal.timeout(12_000) });
    console.log(`::notice title=existence-${label}::status=${res.status}`);
  } catch (e) {
    console.log(`::notice title=existence-${label}::error=${String(e?.message ?? e).slice(0, 80)}`);
  }
}
