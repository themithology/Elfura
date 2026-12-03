#!/usr/bin/env node
// One-shot: find the TMDB id paired with AniList 21 in the same TSV crosswalk Source 5 uses.
const res = await fetch('https://animeapi.my.id/animeapi.tsv', { headers: { 'User-Agent': 'Elfura/1.0' }, signal: AbortSignal.timeout(30000) });
if (!res.ok) { console.log(`::notice title=lookup::status=${res.status}`); process.exit(0); }
const text = await res.text();
const hits = [];
for (const line of text.split('\n')) {
  const cols = line.split('\t');
  if (cols.length < 5) continue;
  const anilist = cols[1]?.replace(/^"|"$/g, '').trim();
  if (anilist !== '21') continue;
  const tmdb = cols[2]?.replace(/^"|"$/g, '').trim();
  const seasonId = cols[3]?.replace(/^"|"$/g, '').trim();
  const type = cols[4]?.replace(/^"|"$/g, '').trim();
  if (!hits.includes(`${tmdb}:${seasonId}:${type}`)) hits.push(`${tmdb}:${seasonId}:${type}`);
}
console.log(`::notice title=anilist-21::${hits.length ? hits.slice(0, 12).join(' ') : 'no-mapping'}`);
