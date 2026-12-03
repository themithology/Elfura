#!/usr/bin/env node
// One-shot: exact parser (same quoting rules as the Source 5 identity crosswalk)
// to find the TMDB tv id(s) paired with AniList 21. Validated against known pairs.
function* visitTsvRows(text) {
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field.length === 0) { quoted = true; }
    else if (c === '\t') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); yield row; row = []; field = '';
    } else field += c;
  }
  if (field.length || row.length) { row.push(field); yield row; }
}
const res = await fetch('https://animeapi.my.id/animeapi.tsv', { headers: { 'User-Agent': 'Elfura/1.0' }, signal: AbortSignal.timeout(30000) });
if (!res.ok) { console.log(`::notice title=lookup::status=${res.status}`); process.exit(0); }
const text = await res.text();
let header = null;
const hits = new Map(); // anilistId -> set of tmdb:season:type
let rows = 0;
for (const fields of visitTsvRows(text)) {
  if (!header) { header = new Map(fields.map((n, i) => [i === 0 ? n.replace(/^\uFEFF/, '').trim() : n.trim(), i])); continue; }
  if (fields.length !== header.size) continue;
  const get = (n) => fields[header.get(n)]?.trim() ?? '';
  const tmdb = get('themoviedb'), ani = get('anilist'), season = get('themoviedb_season_id'), type = get('themoviedb_type').toLowerCase();
  if (!/^\d{1,12}$/.test(tmdb) || !/^\d{1,12}$/.test(ani)) continue;
  rows++;
  if (!hits.has(ani)) hits.set(ani, new Set());
  hits.get(ani).add(`${tmdb}:seasonId=${season || '-'}:type=${type}`);
}
const show = (id) => console.log(`::notice title=anilist-${id}::${[...(hits.get(id) ?? ['no-mapping'])].slice(0, 12).join(' | ')}`);
console.log(`::notice title=tsv-rows::${rows}`);
show('21');
show('113415');
show('20');
