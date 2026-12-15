#!/usr/bin/env node
/**
 * Source 5 identity diagnostic — why does the AUTOMATIC (tmdb-only) route
 * answer `tmdb-id-unmapped-or-ambiguous` on all 14 qualification titles while
 * the explicit AniList route resolves?
 *
 * Checks, in order:
 *   1. animeapi.my.id/animeapi.tsv — reachability, bytes, latency, header.
 *   2. The exact parser contract (required columns, tv rows, candidate sets)
 *      for each qualification TMDB id (series-wide fallback, no season id).
 *   3. Bundled anilist-to-animesalt.json coverage for each qualification
 *      AniList id (what the explicit route uses).
 *   4. api.ani.zip fallback viability for the same TMDB ids (deterministic
 *      mapping candidate for the fix).
 */
import fs from 'node:fs';
import anilistMap from '../src/sources/animesalt-data/anilist-to-animesalt.json' with { type: 'json' };

const TSV_URL = 'https://animeapi.my.id/animeapi.tsv';
const ANIZIP = 'https://api.ani.zip/mappings';
const UA = 'Elfura/1.0 (+https://github.com/themithology/Elfura)';

const TITLES = [
  { title: 'Naruto', tmdb: '46260', anilist: '20' },
  { title: 'Spy × Family', tmdb: '120089', anilist: '140960' },
  { title: 'Jujutsu Kaisen', tmdb: '95479', anilist: '113415' },
  { title: 'Demon Slayer', tmdb: '85937', anilist: '101922' },
  { title: 'My Hero Academia', tmdb: '65930', anilist: '21459' },
  { title: 'One Piece', tmdb: '37854', anilist: '21' },
  { title: 'Attack on Titan', tmdb: '1429', anilist: '16498' },
  { title: 'Black Clover', tmdb: '73223', anilist: '97940' },
  { title: 'Solo Leveling', tmdb: '127532', anilist: '151807' },
  { title: 'Chainsaw Man', tmdb: '114410', anilist: '127230' },
  { title: 'Death Note', tmdb: '13916', anilist: '1535' },
  { title: 'Haikyu!!', tmdb: '60863', anilist: '20464' },
  { title: 'Frieren', tmdb: '209867', anilist: '154587' },
  { title: 'The Apothecary Diaries', tmdb: '222160', anilist: '161645' },
];

const timeoutFetch = (url, ms, opts = {}) => {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal }).finally(() => clearTimeout(t));
};

/** Reimplementation of the adapter's index (kept in sync by column contract). */
function buildIndex(text) {
  if (typeof text !== 'string' || !text.endsWith('\n')) return { error: 'not-string-or-no-trailing-newline' };
  const lines = text.split('\n');
  const header = (lines[0] || '').replace(/^\uFEFF/, '').split('\t').map(s => s.trim());
  const required = ['anilist', 'themoviedb', 'themoviedb_season_id', 'themoviedb_type'];
  const missing = required.filter(c => !header.includes(c));
  if (missing.length) return { error: `header-missing:${missing.join(',')}`, header: header.slice(0, 12) };
  const col = Object.fromEntries(header.map((n, i) => [n, i]));
  const byTmdbId = new Map();
  let tvRows = 0;
  let total = 0;
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split('\t');
    if (f.length < header.length) continue;
    total++;
    const tmdb = (f[col.themoviedb] || '').trim();
    const anilist = (f[col.anilist] || '').trim();
    const type = (f[col.themoviedb_type] || '').trim().toLowerCase();
    if (!/^\d+$/.test(tmdb) || !/^\d+$/.test(anilist) || type !== 'tv') continue;
    tvRows++;
    if (!byTmdbId.has(tmdb)) byTmdbId.set(tmdb, new Set());
    byTmdbId.get(tmdb).add(anilist);
  }
  return { header, total, tvRows, byTmdbId };
}

const lines = [];
let tsvDiag = 'not-attempted';
const push = (s) => { lines.push(s); console.log(s); };

const main = async () => {
  // 1. TSV reachability
  const t0 = Date.now();
  let tsv = null;
  try {
    const r = await timeoutFetch(TSV_URL, 20000, {
      headers: { Accept: 'text/tab-separated-values, text/plain', 'User-Agent': UA },
      redirect: 'error',
    });
    const ms = Date.now() - t0;
    if (!r.ok) {
      tsvDiag = `HTTP ${r.status} in ${ms}ms (redirect:error)`;
      push(`TSV: ${tsvDiag}`);
      // Distinguish a redirect loop from a hard failure.
      try {
        const r2 = await timeoutFetch(TSV_URL, 20000, {
          headers: { Accept: 'text/tab-separated-values, text/plain', 'User-Agent': UA },
          redirect: 'follow',
        });
        const body2 = r2.ok ? await r2.text() : '';
        const head = body2 ? body2.split('\n', 1)[0].slice(0, 120) : '';
        tsvDiag += ` | follow=${r2.status}${r2.redirected ? '->redirected' : ''} bytes=${body2.length} head=${head}`;
        if (body2.endsWith('\n')) tsv = body2;
      } catch (e2) {
        tsvDiag += ` | follow-error=${String(e2?.message || e2).slice(0, 60)}`;
      }
      push(`TSV follow: ${tsvDiag}`);
    } else {
      const buf = Buffer.from(await r.arrayBuffer());
      push(`TSV: 200 in ${ms}ms bytes=${buf.length}`);
      tsv = buf.toString('utf8');
      push(`TSV header: ${tsv.split('\n', 1)[0].slice(0, 200)}`);
    }
  } catch (e) {
    push(`TSV: ERROR ${String(e?.message || e)} after ${Date.now() - t0}ms`);
  }

  // 2. Parser contract + per-title candidates
  let index = null;
  if (tsv) {
    index = buildIndex(tsv);
    if (index.error) push(`PARSE: ${index.error} header=${JSON.stringify(index.header)}`);
    else push(`PARSE: ok rows=${index.total} tvRows=${index.tvRows} tmdbKeys=${index.byTmdbId.size}`);
  }

  const perTitle = [];
  for (const t of TITLES) {
    const row = { title: t.title, tmdb: t.tmdb, anilist: t.anilist };
    if (index && !index.error) {
      const set = index.byTmdbId.get(t.tmdb);
      row.tsvCandidates = set ? [...set].sort() : [];
      row.tsvVerdict = !set ? 'missing' : set.size === 1 ? `unique:${[...set][0]}` : `ambiguous:${[...set].join('|')}`;
    }
    // 3. Bundled map coverage for the qualification's AniList id
    row.bundled = Object.hasOwn(anilistMap, t.anilist) ? 'yes' : 'NO';
    // Also check whatever anilist id the TSV/ani.zip might give
    // 4. ani.zip fallback
    try {
      const r = await timeoutFetch(`${ANIZIP}?themoviedb_id=${t.tmdb}`, 8000, {
        headers: { Accept: 'application/json', 'User-Agent': 'Elfura-diag' },
      });
      if (r.ok) {
        const j = await r.json();
        const al = j?.mappings?.anilist_id;
        row.anizip = al ? String(al) : 'none';
        row.anizipBundled = al && Object.hasOwn(anilistMap, String(al)) ? 'yes' : al ? 'NO' : '-';
      } else row.anizip = `http-${r.status}`;
    } catch (e) { row.anizip = `err:${String(e?.message || e).slice(0, 30)}`; }
    perTitle.push(row);
    push(`${t.title}: tsv=${row.tsvVerdict ?? '-'} bundled=${row.bundled} anizip=${row.anizip ?? '-'} anizipBundled=${row.anizipBundled ?? '-'}`);
  }

  const summary = {
    tsvOk: Boolean(tsv && index && !index.error),
    parseError: index?.error || null,
    tsvUnique: perTitle.filter(r => r.tsvVerdict?.startsWith('unique')).length,
    tsvMissing: perTitle.filter(r => r.tsvVerdict === 'missing').length,
    tsvAmbiguous: perTitle.filter(r => r.tsvVerdict?.startsWith('ambiguous')).length,
    bundledCover: perTitle.filter(r => r.bundled === 'yes').length,
    anizipOk: perTitle.filter(r => /^\d+$/.test(r.anizip || '')).length,
    anizipBundled: perTitle.filter(r => r.anizipBundled === 'yes').length,
  };
  push(`SUMMARY ${JSON.stringify(summary)}`);

  // Annotations: the Azure log download is blocked from this sandbox, so the
  // findings must travel through the check-run annotations API.
  const ann = [
    `TSV: ${tsvDiag}`,
    `Summary: ${JSON.stringify(summary)}`,
    ...perTitle.map(r => `${r.title}: tsv=${r.tsvVerdict ?? '-'} bundled=${r.bundled} anizip=${r.anizip ?? '-'} anizipBundled=${r.anizipBundled ?? '-'}`),
  ].join('%0A');
  console.log(`::notice title=IdentityDiag::${ann.slice(0, 3900)}`);
  console.log('--- summary ---');
  console.log('## Source 5 identity diagnostic\n\n```json\n' + JSON.stringify({ summary, perTitle }, null, 2) + '\n```');
  const sm = process.env.GITHUB_STEP_SUMMARY;
  if (sm) {
    try { fs.appendFileSync(sm, '## Source 5 identity diagnostic\n\n```json\n' + JSON.stringify({ summary, perTitle }, null, 2) + '\n```\n'); } catch { /* ignore */ }
  }
};

main().catch((e) => {
  console.log('::error title=IdentityDiag::' + String(e?.message || e));
  process.exitCode = 1;
});
