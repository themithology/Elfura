#!/usr/bin/env node
/**
 * Anime candidate probe — AnimeDUB (animedub.app), ID-solid, Hindi-labelled.
 *
 * Why this candidate: animedub.app is a Hindi/Tamil/Telugu multi-language anime
 * site whose player is the same ravok.buzz pipeline AnimeSalt uses — masters
 * advertise audio groups jpn/eng/hin/tam/tel — and its pages EXPOSE AniList
 * ids (cover URLs contain bx<anilistId>), so resolution never touches title
 * search:
 *
 *   1. Crawl /atozlist/<letter>  ->  /series/<sid> cards with bx<anilistId>
 *      covers  ->  deterministic map anilistId -> seriesId (site's own ids).
 *   2. TMDB id -> api.ani.zip/mappings -> AniList id -> map lookup.
 *   3. /series/<sid>/<anything>/<ep> (slug is ignored by the route) ->
 *      episode servers -> ravok hash -> POST player/index.php?do=getVideo ->
 *      securedLink master.m3u8 -> EXT-X-MEDIA audio groups.
 *   4. Hindi proof = declared track matching hi/hin/hindi -> audio playlist ->
 *      first segment bytes (same chain as the Source 5 qualification).
 *
 * Bar (Source 5 @1b1f2e3): resolved 14/14, hindiLabelled 14/14,
 * hindiMediaBytes 14/14.
 */
import fs from 'node:fs';

const ANIZIP = 'https://api.ani.zip/mappings';
const SITE = 'https://animedub.app';
const RAVOK = 'https://ravok.buzz';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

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

const timeoutFetch = (url, ms = 12000, opts = {}) => {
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

/**
 * Phase 1 — build anilistId -> seriesId from the A-Z catalog. Every card's
 * cover URL is an AniList CDN link (bx<id>-...), so the mapping is the site's
 * own id annotation, never a title match.
 */
async function buildCatalogMap() {
  const map = new Map(); // anilistId -> { sid, label, langs }
  const letters = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const pages = [];
  for (let i = 0; i < letters.length; i += 6) pages.push(letters.slice(i, i + 6));
  const fetchLetter = async (L) => {
    try {
      const r = await timeoutFetch(`${SITE}/atozlist/${L}`, 12000, {
        headers: { 'User-Agent': UA, Accept: 'text/html' },
      });
      if (!r.ok) return { letter: L, status: r.status, cards: 0 };
      const html = await r.text();
      // Cards: any /series/<sid> reference (hrefs are absolute, covers are
      // percent-encoded Next.js image URLs) with a nearby bx<anilistId> cover.
      let cards = 0;
      const hits = [];
      const sidRe = /\/series\/([a-z0-9]{4,})/gi;
      let m;
      while ((m = sidRe.exec(html))) hits.push({ sid: m[1], at: m.index });
      const seenSids = new Set();
      for (const h of hits) {
        if (seenSids.has(h.sid)) continue;
        const window = html.slice(Math.max(0, h.at - 2000), h.at + 2000);
        const al = window.match(/bx(\d+)-[A-Za-z0-9_]+\.(?:jpg|jpeg|png|webp)/i);
        if (!al) continue;
        if (map.has(al[1])) { seenSids.add(h.sid); continue; }
        const langs = (window.match(/(Hindi-Dub|HI\/TA\/TE(?:\/KA)?|Hindi|Tamil|Telugu)/i) || [])[1] || '';
        const label = (window.match(/alt="([^"]{2,90})"/) || [])[1] || '';
        map.set(al[1], { sid: h.sid, label, langs });
        seenSids.add(h.sid);
        cards++;
      }
      return { letter: L, status: 200, cards, hrefs: hits.length };
    } catch (e) {
      return { letter: L, status: 0, cards: 0, error: String(e?.message || e).slice(0, 50) };
    }
  };
  const stats = [];
  for (const group of pages) stats.push(...(await Promise.all(group.map(fetchLetter))));
  return { map, stats };
}

/** Phase 2a — episode page -> server list (ravok hashes and friends). */
async function episodeServers(sid, ep) {
  const url = `${SITE}/series/${sid}/probe/${ep}`;
  try {
    const r = await timeoutFetch(url, 12000, {
      headers: { 'User-Agent': UA, Accept: 'text/html', Referer: `${SITE}/` },
    });
    if (!r.ok) return { ok: false, reason: `page-${r.status}` };
    const html = await r.text();
    const servers = [];
    // "servers":[{"url":"https://ravok.buzz/video/<hash>","name":"Multi"}] style pairs.
    const pairRe = /"url"\s*:\s*"(https?:\\\/\\\/[^"]+|https?:\/\/[^"]+)"\s*,\s*"name"\s*:\s*"([^"]{1,40})"|"name"\s*:\s*"([^"]{1,40})"\s*,\s*"url"\s*:\s*"(https?:\\\/\\\/[^"]+|https?:\/\/[^"]+)"/g;
    let m;
    while ((m = pairRe.exec(html))) {
      const raw = (m[1] || m[4] || '').replace(/\\\//g, '/');
      const name = (m[2] || m[3] || '').replace(/\\\//g, '/');
      if (raw && !servers.some(s => s.url === raw)) servers.push({ name, url: raw });
    }
    // Fallback: any ravok video hash mentioned.
    if (!servers.length) {
      const h = html.match(/ravok\.buzz\\?\/video\\?\/([a-f0-9]{16,})/i);
      if (h) servers.push({ name: 'Multi', url: `${RAVOK}/video/${h[1]}` });
    }
    if (!servers.length) return { ok: false, reason: 'no-servers', pageLen: html.length };
    return { ok: true, servers: servers.slice(0, 6) };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 50) };
  }
}

/** Phase 2b — ravok embed hash -> secured master URL (the AnimeSalt recipe). */
async function ravokMaster(hashUrl) {
  const hash = (hashUrl.match(/video\/([a-f0-9]{8,})/i) || [])[1];
  if (!hash) return { ok: false, reason: 'no-hash' };
  try {
    const r = await timeoutFetch(`${RAVOK}/player/index.php?data=${hash}&do=getVideo`, 12000, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${RAVOK}/video/${hash}`,
        Origin: RAVOK,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json, text/plain, */*',
      },
      body: `hash=${hash}&r=`,
    });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* served as html sometimes */ }
    const link = j?.securedLink || (text.match(/https?:\/\/[^"'\s]+master\.m3u8[^"'\s]*/) || [])[0];
    if (!link) return { ok: false, reason: `getVideo-${r.status}`, head: text.slice(0, 80) };
    return { ok: true, master: link, hash };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 50) };
  }
}

const HI_NAME_RE = /\bhindi\b|हिंदी|हिन्दी/i;
const HI_LANG_RE = /^(?:hi|hin)(?:[-_]|$)/i;

function parseAudioTracks(text) {
  return text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => /^#EXT-X-MEDIA:/i.test(l))
    .map(l => {
      const attrs = {};
      for (const m of l.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
        attrs[m[1]] = String(m[2] || '').replace(/^"|"$/g, '');
      }
      return { type: (attrs.TYPE || '').toUpperCase(), name: attrs.NAME || '', language: attrs.LANGUAGE || '', uri: attrs.URI || '' };
    })
    .filter(t => t.type === 'AUDIO');
}

/** Phase 2c — master -> declared tracks -> (hindi?) playlist -> segment bytes. */
async function inspectMaster(masterUrl) {
  const headers = { 'User-Agent': UA, Referer: `${RAVOK}/`, Accept: '*/*' };
  try {
    const r = await timeoutFetch(masterUrl, 12000, { headers });
    const text = await r.text();
    if (!r.ok || !/#EXTM3U/.test(text)) return { ok: false, reason: `master-${r.status}` };
    const tracks = parseAudioTracks(text);
    const names = [...new Set(tracks.map(t => t.name || t.language).filter(Boolean))];
    const hindi = tracks.find(t => HI_NAME_RE.test(t.name) || HI_LANG_RE.test(t.language) || HI_LANG_RE.test(t.name));
    const result = { ok: true, names, trackCount: tracks.length, isHindi: Boolean(hindi) };
    if (hindi?.uri) {
      const audioUrl = new URL(hindi.uri, masterUrl).href;
      const ap = await timeoutFetch(audioUrl, 12000, { headers });
      const at = await ap.text();
      if (ap.ok()) {
        const seg = at.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
        if (seg) {
          const segUrl = new URL(seg, audioUrl).href;
          const sr = await timeoutFetch(segUrl, 12000, { headers: { ...headers, Range: 'bytes=0-4095' } });
          const buf = Buffer.from(await sr.arrayBuffer());
          result.hindiBytes = sr.ok ? buf.length : 0;
          result.segmentStatus = sr.status;
        }
      }
    }
    return result;
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 50) };
  }
}

async function runTitle(sample) {
  const startedAt = Date.now();
  const mapped = await mapToAnilist(sample.tmdb);
  if (!mapped.ok) return { title: sample.title, resolved: false, reason: mapped.reason, ms: Date.now() - startedAt };
  const entry = catalog.get(mapped.anilistId);
  if (!entry) {
    return { title: sample.title, tmdb: sample.tmdb, anilistId: mapped.anilistId, resolved: false, reason: 'not-in-catalog', ms: Date.now() - startedAt };
  }
  const ep = await episodeServers(entry.sid, 1);
  if (!ep.ok) return { title: sample.title, anilistId: mapped.anilistId, sid: entry.sid, resolved: false, reason: ep.reason, ms: Date.now() - startedAt };

  const attempts = [];
  let masterInfo = null;
  for (const s of ep.servers) {
    const mv = await ravokMaster(s.url);
    attempts.push({ server: s.name, ...mv });
    if (!mv.ok) continue;
    const info = await inspectMaster(mv.master);
    attempts[attempts.length - 1].master = { ...info, url: mv.master.slice(0, 120) };
    if (info.ok && (!masterInfo || (info.isHindi && info.hindiBytes > 0))) masterInfo = info;
    if (masterInfo?.isHindi && masterInfo?.hindiBytes > 0) break;
  }
  const working = attempts.filter(a => a.master?.ok);
  const hindi = masterInfo?.isHindi;
  const hindiBytes = masterInfo?.hindiBytes ?? 0;
  return {
    title: sample.title,
    tmdb: sample.tmdb,
    anilistId: mapped.anilistId,
    sid: entry.sid,
    siteLabel: entry.label,
    siteLangs: entry.langs,
    resolved: working.length > 0,
    hindi: Boolean(hindi),
    hindiBytes,
    labels: [...new Set(working.flatMap(a => a.master?.names || []))],
    servers: ep.servers.map(s => s.name),
    ms: Date.now() - startedAt,
    attempts,
  };
}

const report = { fetchedAt: new Date().toISOString(), rows: [] };
let catalog = new Map();

const main = async () => {
  const built = await buildCatalogMap();
  catalog = built.map;
  report.catalog = {
    size: catalog.size,
    perLetter: built.stats.map(s => `${s.letter}:${s.cards}/${s.hrefs ?? 0}${s.status !== 200 ? `(${s.status})` : ''}`).join(' '),
  };

  for (const sample of TITLES) report.rows.push(await runTitle(sample));

  const rows = report.rows;
  const resolved = rows.filter(r => r.resolved);
  const hindi = rows.filter(r => r.hindi);
  const hindiBytes = rows.filter(r => r.hindi && r.hindiBytes > 0);
  const labelsUnion = [...new Set(rows.flatMap(r => r.labels || []))];
  const msSorted = resolved.map(r => r.ms).sort((a, b) => a - b);
  const totals = {
    resolved: `${resolved.length}/14`,
    hindiLabelled: `${hindi.length}/14`,
    hindiMediaBytes: `${hindiBytes.length}/14`,
    labels: labelsUnion.join(',') || '-',
    p50Ms: msSorted[Math.floor(msSorted.length / 2)] ?? null,
    catalogSize: catalog.size,
  };
  report.totals = totals;

  const lines = [
    'Bar (Source 5 qualification @1b1f2e3): resolved 14/14, hindiLabelled 14/14, hindiMediaBytes 14/14.',
    `ID-solid AnimeDUB (atozlist bx<anilistId> map -> /series/<sid> -> ravok getVideo -> master): resolved ${totals.resolved}, hindiLabelled ${totals.hindiLabelled}, hindiMediaBytes ${totals.hindiMediaBytes}, labels ${totals.labels}, p50 ${totals.p50Ms ?? '-'} ms, catalog ${totals.catalogSize}.`,
    `Catalog: ${report.catalog.perLetter}`,
    '',
    'Per-title:',
    ...rows.map(r =>
      `- ${r.title}: resolved=${r.resolved} hindi=${r.hindi} bytes=${r.hindiBytes ?? 0} labels=${(r.labels || []).join('/') || '-'} servers=${(r.servers || []).join('+') || '-'} sid=${r.sid || '-'}${r.reason ? ` reason=${r.reason}` : ''} (${r.ms}ms)`
    ),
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
  chunks.slice(0, 9).forEach((c, i) => console.log(`::notice title=AniCand${i}::` + clip(c).replace(/\n/g, '%0A')));
  console.log(`::notice title=AniCandMeta::${JSON.stringify({ fetchedAt: report.fetchedAt, totals, batches: chunks.length })}`);
  console.log('--- summary ---');
  console.log('## AnimeDUB (ID-solid) vs Source 5 bar\n\n' + table);
  const sm = process.env.GITHUB_STEP_SUMMARY;
  if (sm) { try { fs.appendFileSync(sm, `## AnimeDUB (ID-solid) vs Source 5 bar\n\n${table}\n`); } catch { /* ignore */ } }
};

main().catch((e) => {
  console.log('::error title=AniCand::' + String(e?.message || e));
  process.exitCode = 1;
});
