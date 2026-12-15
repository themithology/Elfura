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
const VIDNEST = 'https://backend.vidnest.fun';
const DECRYPT = 'https://aesdec.nuvioapp.space/decrypt';
const PASSPHRASE = 'T8c8PQlSQVU4mBuW4CbE/g57VBbM5009QHd+ym93aZZ5pEeVpToY6OdpYPvRMVYp';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://vidnest.fun/',
  Origin: 'https://vidnest.fun',
  DNT: '1',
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
  { title: 'The Apothecary Diaries', tmdb: '222160' },
];

// Lane map — all keyed by AniList id (no title search anywhere).
const LANES = [
  { name: 'hindi', url: (al, ep) => `${VIDNEST}/animeworld/${al}/${ep}/server/my%20server`, label: 'Hindi' },
  { name: 'satoru', url: (al, ep) => `${VIDNEST}/satoru/${al}/${ep}`, label: 'Original' },
  { name: 'miko-sub', url: (al, ep) => `${VIDNEST}/aniwave/${al}/${ep}/sub/wave`, label: 'Sub' },
  { name: 'miko-dub', url: (al, ep) => `${VIDNEST}/aniwave/${al}/${ep}/dub/wave`, label: 'Dub' },
  { name: 'pahe-sub', url: (al, ep) => `${VIDNEST}/aniwave/${al}/${ep}/sub/pahe`, label: 'Sub' },
  { name: 'pahe-dub', url: (al, ep) => `${VIDNEST}/aniwave/${al}/${ep}/dub/pahe`, label: 'Dub' },
  { name: 'anya-sub', url: (al, ep) => `${VIDNEST}/aniwave/${al}/${ep}/sub/anya`, label: 'Sub' },
  { name: 'anya-dub', url: (al, ep) => `${VIDNEST}/aniwave/${al}/${ep}/dub/anya`, label: 'Dub' },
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

async function decryptPayload(encryptedB64) {
  try {
    const r = await timeoutFetch(DECRYPT, 9000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Elfura-probe' },
      body: JSON.stringify({ encryptedData: encryptedB64, passphrase: PASSPHRASE }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.decrypted ?? null;
  } catch {
    return null;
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

async function fetchLane(lane, anilistId, episode) {
  const url = lane.url(anilistId, episode);
  try {
    const r = await timeoutFetch(url, 9000, { headers: HEADERS, redirect: 'manual' });
    const text = await r.text();
    if (!r.ok) return { lane: lane.name, ok: false, reason: `http-${r.status}` };
    let data;
    try { data = JSON.parse(text); } catch { return { lane: lane.name, ok: false, reason: 'not-json' }; }
    if (data?.encrypted && data?.data) {
      const decrypted = await decryptPayload(data.data);
      if (!decrypted) return { lane: lane.name, ok: false, reason: 'decrypt-failed' };
      try { data = JSON.parse(decrypted); } catch { return { lane: lane.name, ok: false, reason: 'decrypt-parse' }; }
    }
    const sources = Array.isArray(data?.sources) ? data.sources : (Array.isArray(data?.streams) ? data.streams : []);
    const videos = sources
      .map(s => s?.file || s?.url || s?.src || s?.link)
      .filter(u => typeof u === 'string' && u.startsWith('http'));
    if (!videos.length) return { lane: lane.name, ok: false, reason: 'no-sources' };
    // Measure the first video that yields real media bytes.
    let measured = null;
    for (const video of [...new Set(videos)].slice(0, 3)) {
      const m = await sniff(video, sources[0]?.headers || {});
      if (!measured || (m.bytes > measured.bytes)) measured = m;
      if (measured?.bytes > 0) break;
    }
    return {
      lane: lane.name,
      label: lane.label,
      ok: Boolean(measured && measured.bytes > 0),
      sources: videos.length,
      bytes: measured?.bytes ?? 0,
      status: measured?.status ?? 0,
      kind: measured?.kind ?? 'none',
      ...(measured?.bytes ? {} : { reason: 'media-empty' }),
    };
  } catch (e) {
    return { lane: lane.name, ok: false, reason: String(e?.message || e).slice(0, 40) };
  }
}

async function runTitle(sample) {
  const startedAt = Date.now();
  const mapped = await mapToAnilist(sample.tmdb);
  if (!mapped.ok) {
    return { title: sample.title, tmdb: sample.tmdb, resolved: false, hindi: false, reason: mapped.reason, ms: Date.now() - startedAt, lanes: [] };
  }
  // S01E01 -> absolute episode 1 (every sample is season 1).
  const lanes = await Promise.all(LANES.map(lane => fetchLane(lane, mapped.anilistId, 1)));
  const working = lanes.filter(l => l.ok);
  const hindiLane = lanes.find(l => l.lane === 'hindi');
  const labels = [...new Set(lanes.filter(l => l.ok).map(l => l.label))];
  return {
    title: sample.title,
    tmdb: sample.tmdb,
    anilistId: mapped.anilistId,
    resolved: working.length > 0,
    hindi: Boolean(hindiLane?.ok),
    hindiBytes: hindiLane?.bytes ?? 0,
    workingLanes: working.map(l => `${l.lane}:${l.kind}:${l.bytes}B`),
    labels,
    ms: Date.now() - startedAt,
    lanes: lanes.map(l => ({ lane: l.lane, ok: l.ok, reason: l.reason, bytes: l.bytes ?? 0, kind: l.kind })),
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
    for (const l of r.lanes) {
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

  const lines = [
    'Bar (Source 5 qualification @1b1f2e3): resolved 14/14, hindiLabelled 14/14, hindiMediaBytes 14/14.',
    `ID-solid Vidnest (TMDB -> ani.zip -> AniList -> lanes): resolved ${totals.resolved}, hindiLabelled ${totals.hindiLabelled}, hindiMediaBytes ${totals.hindiMediaBytes}, labels ${totals.labels}, p50 ${totals.p50Ms ?? '-'} ms.`,
    '',
    '| lane | ok/14 |',
    '|---|---|',
    ...Object.entries(laneStats).map(([lane, s]) => `| ${lane} | ${s.ok}/${s.total} |`),
    '',
    'Per-title:',
    ...rows.map(r => `- ${r.title}: resolved=${r.resolved} hindi=${r.hindi} labels=${(r.labels || []).join('/') || '-'} lanes=${r.workingLanes?.join(' ') || r.reason} (${r.ms}ms)`),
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
