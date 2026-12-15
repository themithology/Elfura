#!/usr/bin/env node
/**
 * Anime replacement candidate — Vidnest, ID-SOLID ONLY.
 *
 * Hard rule (user): no title-search chains. The whole resolution path must be
 * deterministic ids:
 *
 *   TMDB id -> api.ani.zip/mappings?themoviedb_id=  -> AniList id
 *           -> backend.vidnest.fun/<lane>/<anilistId>/<absEp>/...  (5 lanes)
 *           -> AES-GCM payload (remote decrypt service, same as upstream)
 *           -> sources[] -> Range sniff (bytes)
 *
 * Lanes: hindi (dedicated Hindi lane), satoru (original), miko/pahe/anya
 * (aniwave sub+dub). Title-search candidates (watchanimeworld, anizone) are
 * disqualified by rule and are not probed.
 *
 * Bar to beat — Source 5 (AnimeSalt) qualification @1b1f2e3, same 14 titles,
 * S01E01: resolved 14/14, hindiLabelled 14/14, hindiMediaBytes 14/14.
 *
 * GitHub Actions only. Output: <=10 batched ::notice lines (%0A) + table.
 */
import fs from 'node:fs';

const ANIZIP = 'https://api.ani.zip/mappings';
const VIDNEST = 'https://vidnest.fun';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/json,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

// Same identities as backend/test/animesalt-live-coverage.mjs (all S01E01 -> abs ep 1).
const TITLES = [
  { title: 'Naruto', tmdb: '46260' },
  { title: 'Spy × Family', tmdb: '120089' },
  { title: 'Jujutsu Kaisen', tmdb: '95479' },
  { title: 'Demon Slayer', tmdb: '85937' },
  { title: 'My Hero Academia', tmdb: '65930' },
  { title: 'One Piece', tmdb: '37854' },
  { title: 'Attack on Titan', tmdb: '1429' },
  { title: 'Black Clover', tmdb: '73223' },
  { title: 'Solo Leveling', tmdb: '127532' },
  { title: 'Chainsaw Man', tmdb: '114410' },
  { title: 'Death Note', tmdb: '13916' },
  { title: 'Haikyu!!', tmdb: '60863' },
  { title: 'Frieren', tmdb: '209867' },
  { title: 'The Apothecary Diaries', tmdb: '220542' },
];

// Live embed surface (official docs): vidnest.fun/anime/{anilistId}/{ep}/{lang}
// with lang = sub | dub | hindi, plus the animepahe engine. All ID-keyed.
const LANG_PATHS = [
  { name: 'hindi', path: (al, ep) => `/anime/${al}/${ep}/hindi`, label: 'Hindi' },
  { name: 'sub', path: (al, ep) => `/anime/${al}/${ep}/sub`, label: 'Sub' },
  { name: 'dub', path: (al, ep) => `/anime/${al}/${ep}/dub`, label: 'Dub' },
  { name: 'pahe-sub', path: (al, ep) => `/animepahe/${al}/${ep}/sub`, label: 'Sub' },
];

const timeoutFetch = (url, ms = 9000, opts = {}) => {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal }).finally(() => clearTimeout(t));
};

async function mapToAnilist(tmdbId) {
  try {
    const r = await timeoutFetch(`${ANIZIP}?themoviedb_id=${encodeURIComponent(tmdbId)}`, 8000, {
      headers: { Accept: 'application/json', 'User-Agent': 'Elfura-probe' },
    });
    if (!r.ok) return { ok: false, reason: `anizip-${r.status}` };
    const j = await r.json();
    const al = j?.mappings?.anilist_id;
    if (!al) return { ok: false, reason: 'anizip-no-mapping' };
    return { ok: true, anilistId: String(al) };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 40) };
  }
}

async function sniff(url, extraHeaders = {}) {
  try {
    const r = await timeoutFetch(url, 9000, {
      headers: { ...HEADERS, ...extraHeaders, Range: 'bytes=0-2047', Accept: '*/*' },
      redirect: 'follow',
    });
    const buf = Buffer.from(await r.arrayBuffer());
    const head = buf.toString('utf8', 0, Math.min(buf.length, 600));
    let kind = 'other';
    if (head.startsWith('#EXTM') || head.includes('#EXT-X-')) kind = 'HLS';
    else if (head.includes('ftyp')) kind = 'MP4';
    return { ok: r.ok, status: r.status, bytes: buf.length, kind };
  } catch (e) {
    return { ok: false, status: 0, bytes: 0, kind: 'error', error: String(e?.message || e) };
  }
}

const MEDIA_RE = /https?:\/\/[^"'\\\s<>]+?\.(?:m3u8|mp4)(?:[^"'\\\s<>]*)?/gi;
const REL_MEDIA_RE = /["'(](\/[^"'()\\\s]+?\.(?:m3u8|mp4)(?:[^"'()\\\s]*)?)["')]/gi;

function collectMedia(text, base) {
  const found = new Set();
  for (const m of text.matchAll(MEDIA_RE)) found.add(m[0].replace(/\\u0026/g, '&'));
  for (const m of text.matchAll(REL_MEDIA_RE)) {
    try { found.add(new URL(m[1], base).href); } catch { /* skip */ }
  }
  // JSON-ish "file":"..." / "src":"..." entries without an extension guess
  for (const m of text.matchAll(/["'](?:file|src|url|link)["']\s*:\s*["'](https?:\/\/[^"']{10,400})["']/gi)) {
    if (/m3u8|mp4|stream|playlist|master/i.test(m[1])) found.add(m[1]);
  }
  return [...found];
}

function collectApiCandidates(text, base) {
  const found = new Set();
  for (const m of text.matchAll(/["'](https?:\/\/[^"'\s]*vidnest[^"'\s]*|\/api\/[^"'\s]{3,200})["']/gi)) {
    try {
      const u = new URL(m[1], base);
      if (/vidnest\.fun$|vidnest\.fun\//.test(u.href) || m[1].startsWith('/api/')) found.add(u.href);
    } catch { /* skip */ }
  }
  return [...found].slice(0, 4);
}

async function fetchPage(url) {
  try {
    const r = await timeoutFetch(url, 9000, { headers: HEADERS, redirect: 'follow' });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text, url: r.url };
  } catch (e) {
    return { ok: false, status: 0, text: '', error: String(e?.message || e) };
  }
}

async function resolveEmbedPath(path) {
  const pageUrl = `${VIDNEST}${path}`;
  const page = await fetchPage(pageUrl);
  if (!page.ok && !page.text) return { ok: false, reason: `page-${page.status || 'net'}` };
  let media = collectMedia(page.text, page.url);
  let via = 'page';
  if (!media.length) {
    // One level deeper: same-site API-ish references the player bootstrap may use.
    for (const api of collectApiCandidates(page.text, page.url)) {
      const sub = await fetchPage(api);
      if (!sub.ok) continue;
      const more = collectMedia(sub.text, sub.url);
      if (more.length) { media = more; via = `api:${new URL(api).pathname}`; break; }
    }
  }
  if (!media.length) return { ok: false, reason: page.ok ? 'no-media' : `page-${page.status}`, pageLen: page.text.length };
  let measured = null;
  for (const url of [...media].slice(0, 3)) {
    const m = await sniff(url, { Referer: page.url, Origin: VIDNEST });
    if (!measured || m.bytes > measured.bytes) measured = m;
    if (measured?.bytes > 0) break;
  }
  return {
    ok: Boolean(measured && measured.bytes > 0),
    via,
    mediaCount: media.length,
    bytes: measured?.bytes ?? 0,
    status: measured?.status ?? 0,
    kind: measured?.kind ?? 'none',
    sample: (media[0] || '').slice(0, 140),
    ...(measured?.bytes ? {} : { reason: 'media-empty' }),
  };
}

async function runTitle(sample) {
  const startedAt = Date.now();
  const mapped = await mapToAnilist(sample.tmdb);
  if (!mapped.ok) {
    return { title: sample.title, tmdb: sample.tmdb, resolved: false, hindi: false, reason: mapped.reason, ms: Date.now() - startedAt, langs: [] };
  }
  const results = await Promise.all(LANG_PATHS.map(async lane => ({
    lane: lane.name,
    label: lane.label,
    ...(await resolveEmbedPath(lane.path(mapped.anilistId, 1))),
  })));
  const working = results.filter(r => r.ok);
  const hindi = results.find(r => r.lane === 'hindi');
  return {
    title: sample.title,
    tmdb: sample.tmdb,
    anilistId: mapped.anilistId,
    resolved: working.length > 0,
    hindi: Boolean(hindi?.ok),
    hindiBytes: hindi?.bytes ?? 0,
    working: working.map(r => `${r.lane}:${r.kind}:${r.bytes}B via ${r.via}`),
    labels: working.map(r => r.label),
    ms: Date.now() - startedAt,
    langs: results.map(r => ({ lane: r.lane, ok: r.ok, reason: r.reason, bytes: r.bytes ?? 0, kind: r.kind })),
    // Anatomy of the first page for pattern discovery if everything misses.
    anatomy: results[0]?.reason === 'no-media' ? { pageLen: results[0].pageLen } : undefined,
  };
}

// One-title page anatomy dump (only when a lane found no media) — helps
// iterate the extractor without another blind push.
async function anatomyDump() {
  const sample = TITLES[2]; // Jujutsu Kaisen (anilist 113415)
  const mapped = await mapToAnilist(sample.tmdb);
  if (!mapped.ok) return null;
  const url = `${VIDNEST}/anime/${mapped.anilistId}/1/sub`;
  const page = await fetchPage(url);
  const media = collectMedia(page.text, page.url);
  const apis = collectApiCandidates(page.text, page.url);
  const scripts = [...page.text.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]).slice(0, 12);
  const markers = [];
  for (const re of [/vidstackPlayer\(/g, /sources\s*:/g, /master\.m3u8/g, /"file"\s*:/g, /\/api\//g, /m3u8/g]) {
    const hits = page.text.match(re);
    if (hits) markers.push(`${re.source.slice(0, 18)}x${hits.length}`);
  }
  return {
    url,
    status: page.status,
    len: page.text.length,
    media: media.slice(0, 5),
    apis: apis.slice(0, 5),
    scripts,
    markers,
    head: page.text.slice(0, 400).replace(/\s+/g, ' '),
  };
}

const report = { fetchedAt: new Date().toISOString(), rows: [] };

const main = async () => {
  for (const sample of TITLES) {
    report.rows.push(await runTitle(sample));
  }

  const rows = report.rows;
  const resolved = rows.filter(r => r.resolved);
  const hindi = rows.filter(r => r.hindi);
  const hindiBytes = rows.filter(r => r.hindi && r.hindiBytes > 0);
  const labelsUnion = [...new Set(rows.flatMap(r => r.labels || []))];
  const laneStats = {};
  for (const r of rows) {
    for (const l of r.langs || []) {
      laneStats[l.lane] = laneStats[l.lane] || { ok: 0, total: 0 };
      laneStats[l.lane].total += 1;
      if (l.ok) laneStats[l.lane].ok += 1;
    }
  }
  const msSorted = resolved.map(r => r.ms).sort((a, b) => a - b);
  const totals = {
    resolved: `${resolved.length}/14`,
    hindiLabelled: `${hindi.length}/14`,
    hindiMediaBytes: `${hindiBytes.length}/14`,
    labels: labelsUnion.join(',') || '-',
    p50Ms: msSorted[Math.floor(msSorted.length / 2)] ?? null,
  };
  report.totals = totals;
  report.laneStats = laneStats;

  const anatomy = await anatomyDump();
  report.anatomy = anatomy;

  const lines = [
    'Bar (Source 5 qualification @1b1f2e3): resolved 14/14, hindiLabelled 14/14, hindiMediaBytes 14/14.',
    `ID-solid Vidnest embed (TMDB -> ani.zip -> AniList -> /anime/{al}/1/{hindi,sub,dub} + animepahe): resolved ${totals.resolved}, hindiLabelled ${totals.hindiLabelled}, hindiMediaBytes ${totals.hindiMediaBytes}, labels ${totals.labels}, p50 ${totals.p50Ms ?? '-'} ms.`,
    '',
    '| lane | ok/14 |',
    '|---|---|',
    ...Object.entries(laneStats).map(([lane, s]) => `| ${lane} | ${s.ok}/${s.total} |`),
    '',
    `Anatomy: ${JSON.stringify(anatomy)}`,
    '',
    'Per-title:',
    ...rows.map(r => `- ${r.title}: resolved=${r.resolved} hindi=${r.hindi} labels=${(r.labels || []).join('/') || '-'} langs=${r.working?.join(' ') || r.reason} (${r.ms}ms)`),
  ];
  const table = lines.join('\n');

  const clip = (s, n = 3500) => s.trim().slice(0, n);
  const chunks = [];
  let buf = table;
  for (const r of rows) {
    const piece = `\n${r.title}=${JSON.stringify(r)}`;
    if ((buf + piece).length > 3400) { chunks.push(buf); buf = piece; } else buf += piece;
  }
  chunks.push(buf);
  chunks.slice(0, 9).forEach((c, i) => console.log(`::notice title=Vidnest${i}::` + clip(c).replace(/\n/g, '%0A')));
  console.log(`::notice title=VidnestMeta::${JSON.stringify({ fetchedAt: report.fetchedAt, totals, batches: chunks.length })}`);
  console.log('--- summary ---');
  console.log('## Vidnest (ID-solid) vs Source 5 bar\n\n' + table);
  const sm = process.env.GITHUB_STEP_SUMMARY;
  if (sm) { try { fs.appendFileSync(sm, `## Vidnest (ID-solid) vs Source 5 bar\n\n${table}\n`); } catch { /* ignore */ } }
};

main().catch((e) => {
  console.log('::error title=Vidnest::' + String(e?.message || e));
  process.exitCode = 1;
});
