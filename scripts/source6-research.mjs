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
