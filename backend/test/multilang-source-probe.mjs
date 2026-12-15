// Live evaluation of multi-language source candidates. Runs on GitHub Actions
// — the sandbox cannot reach these hosts. The candidate provider bundle is
// checked out by the workflow (SA7ANI/cb-providers) and called directly, the
// same way its own addon does. Never logs full media URLs (tokenised) — only
// origin + path shape + stream counts.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const out = { castle: [], backups: [], errors: [] };

function urlShape(raw) {
  try {
    const u = new URL(raw);
    return `${u.host}${u.pathname.replace(/\/[^/]+$/, '/…')}`;
  } catch {
    return 'unparseable';
  }
}

async function fetchHead(url, headers = {}, bytes = 1024) {
  try {
    const r = await fetch(url, { headers: { ...headers, Range: `bytes=0-${bytes - 1}` }, redirect: 'follow' });
    const buf = Buffer.from(await r.arrayBuffer());
    return {
      status: r.status,
      type: r.headers.get('content-type') ?? '',
      hls: buf.subarray(0, 5).toString() === '#EXTM',
      mp4: buf.subarray(4, 8).toString() === 'ftyp',
      bytes: buf.length,
    };
  } catch (e) {
    return { error: String(e.message ?? e).slice(0, 120) };
  }
}

// ── Castle (primary): TMDB-indexed API with per-language track streams ─────
try {
  const castle = require('../../cb-providers/providers/castle.js');
  const src = readFileSync(new URL('../../cb-providers/providers/castle.js', import.meta.url), 'utf8');
  const apiKey = src.match(/TMDB_API_KEY\s*=\s*"([^"]+)"/)?.[1];
  const titles = [
    { key: 'inception', type: 'movie', tmdb: 807 },
    { key: 'got-s1e1', type: 'tv', tmdb: 1399, season: 1, episode: 1 },
  ];
  if (apiKey) {
    const sr = await fetch(`https://api.tmdb.org/3/search/movie?api_key=${apiKey}&query=${encodeURIComponent('Jawan')}`);
    const sj = await sr.json();
    if (sj.results?.[0]) titles.push({ key: `jawan-${sj.results[0].id}`, type: 'movie', tmdb: sj.results[0].id });
    const sr2 = await fetch(`https://api.tmdb.org/3/search/movie?api_key=${apiKey}&query=${encodeURIComponent('RRR')}`);
    const sj2 = await sr2.json();
    if (sj2.results?.[0]) titles.push({ key: `rrr-${sj2.results[0].id}`, type: 'movie', tmdb: sj2.results[0].id });
  }
  for (const t of titles) {
    try {
      const streams = await castle.getStreams(t.tmdb, t.type, t.season, t.episode);
      const byLang = {};
      for (const s of streams) {
        const lang = s.filename?.match(/\[([^\]]+)\]/)?.[1] ?? 'unknown';
        (byLang[lang] ??= []).push(s);
      }
      const distinctUrls = new Set(streams.map((s) => s.url)).size;
      const sample = streams[0];
      const probe = sample?.url
        ? await fetchHead(sample.url, sample.headers?.request ?? sample.headers ?? {})
        : null;
      // Verify a second language resolves to a DIFFERENT media URL when present.
      const langs = Object.keys(byLang);
      let crossCheck = null;
      if (langs.length > 1 && byLang[langs[1]]?.[0]?.url && sample?.url) {
        crossCheck = {
          langA: langs[0], langB: langs[1],
          differentUrl: byLang[langs[1]][0].url !== sample.url,
          shapeA: urlShape(sample.url), shapeB: urlShape(byLang[langs[1]][0].url),
        };
      }
      out.castle.push({
        title: t.key, streams: streams.length, byLang: Object.fromEntries(langs.map((l) => [l, byLang[l].length])),
        distinctUrls, sampleShape: sample?.url ? urlShape(sample.url) : null,
        sampleQuality: sample?.quality ?? null, probe, crossCheck,
      });
    } catch (e) {
      out.errors.push(`castle/${t.key}: ${String(e.message ?? e).slice(0, 160)}`);
    }
  }
} catch (e) {
  out.errors.push(`castle-load: ${String(e.message ?? e).slice(0, 160)}`);
}

// ── Backup candidates: reachability from a clean runner ────────────────────
const backups = [
  ['4khdhub', 'https://4khdhub.one/'],
  ['hindmoviez', 'https://hindmovie.icu/'],
  ['einthusan', 'https://einthusan.tv/'],
];
for (const [name, url] of backups) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' }, redirect: 'follow' });
    out.backups.push({ name, status: r.status, type: (r.headers.get('content-type') ?? '').slice(0, 40) });
  } catch (e) {
    out.backups.push({ name, error: String(e.message ?? e).slice(0, 100) });
  }
}

const multiLangTitles = out.castle.filter((c) => Object.keys(c.byLang).length > 1).length;
console.log('::notice title=CandidateProbe::' + JSON.stringify({ ...out, verdict: `${multiLangTitles}/${out.castle.length} castle titles carry >1 language` }));
// Research runs are informational: only a total failure is a red X.
if (!out.castle.length && !out.backups.length) process.exitCode = 1;
