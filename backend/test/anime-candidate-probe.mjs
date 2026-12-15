#!/usr/bin/env node
/**
 * Anime replacement candidates — live numbers against Source 5's bar.
 *
 * Source 5 (AnimeSalt) baseline from its production qualification run on
 * 1b1f2e3: 14/14 titles resolved via the explicit route with
 * `hindi-labelled-audio-bytes-confirmed-through-relay`.
 *
 * This probe runs the SAME 14 identities (S01E01) through two candidate
 * protocols, re-implemented from their observed wire behavior:
 *
 *   A. watchanimeworld (toro WordPress + FirePlayer getVideo) — Indian +
 *      EN/JA dubs; per-language audio renditions in the HLS master.
 *   B. anizone (search JSON + vidstack player) — direct master per episode.
 *
 * Per candidate and title: resolved, master bytes (Range sniff), advertised
 * audio languages, Hindi-labelled track present, Hindi audio bytes fetched.
 * GitHub Actions only — the sandbox cannot reach these sites.
 *
 * Output: <=10 batched ::notice lines (%0A-encoded) + a summary table.
 */
import fs from 'node:fs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const HTML_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

// Same identities as backend/test/animesalt-live-coverage.mjs.
const TITLES = [
  { title: 'Naruto', tmdb: '46260' },
  { title: 'Spy × Family', tmdb: '120089', alt: 'Spy x Family' },
  { title: 'Jujutsu Kaisen', tmdb: '95479' },
  { title: 'Demon Slayer', tmdb: '85937', alt: 'Demon Slayer: Kimetsu no Yaiba' },
  { title: 'My Hero Academia', tmdb: '65930' },
  { title: 'One Piece', tmdb: '37854' },
  { title: 'Attack on Titan', tmdb: '1429' },
  { title: 'Black Clover', tmdb: '73223' },
  { title: 'Solo Leveling', tmdb: '127532' },
  { title: 'Chainsaw Man', tmdb: '114410' },
  { title: 'Death Note', tmdb: '13916' },
  { title: 'Haikyu!!', tmdb: '60863', alt: 'Haikyuu' },
  { title: 'Frieren: Beyond Journey’s End', tmdb: '209867', alt: 'Frieren' },
  { title: 'The Apothecary Diaries', tmdb: '222160', alt: 'Kusuriya no Hitorigoto' },
];
const SEASON = 1;
const EPISODE = 1;

const WAW_BASES = ['https://watchanimeworld.one', 'https://watchanimeworld.net'];
const ANIZONE_BASE = 'https://anizone.to';

const timeoutFetch = (url, ms = 8000, opts = {}) => {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal }).finally(() => clearTimeout(t));
};

async function grabText(url, headers = HTML_HEADERS, ms = 8000) {
  try {
    const r = await timeoutFetch(url, ms, { headers, redirect: 'follow' });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text, url: r.url };
  } catch (e) {
    return { ok: false, status: 0, text: '', error: String(e?.message || e) };
  }
}

async function sniff(url, headers = {}, ms = 8000) {
  try {
    const r = await timeoutFetch(url, ms, { headers: { ...headers, Range: 'bytes=0-2047' }, redirect: 'follow' });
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

/** Parse #EXT-X-MEDIA audio renditions + variant heights from a master playlist. */
function parseMaster(text) {
  const audios = [];
  const lines = text.split(/\r?\n/);
  const attr = (line, name) => {
    const m = new RegExp(`[:,]${name}=("[^"]*"|[^,]*)`).exec(line);
    if (!m) return '';
    return (m[1] || '').replace(/^"|"$/g, '');
  };
  const resolve = (uri, base) => {
    try { return new URL(uri, base).href; } catch { return uri; }
  };
  const variants = [];
  let masterUrl = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-MEDIA:')) {
      if (attr(line, 'TYPE') !== 'AUDIO') continue;
      const uri = attr(line, 'URI');
      audios.push({
        lang: (attr(line, 'LANGUAGE') || '').toLowerCase(),
        name: attr(line, 'NAME'),
        uri: uri ? resolve(uri, masterUrl) : '',
      });
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const h = /RESOLUTION=\d+x(\d+)/.exec(line);
      const next = (lines[i + 1] || '').trim();
      if (next && !next.startsWith('#')) variants.push({ height: h ? Number(h[1]) : 0, uri: resolve(next, masterUrl) });
      i++;
    }
  }
  return { audios, variants };
}

function isHindi(audio) {
  return /hin\b|^hi$|hindi/i.test(`${audio.lang} ${audio.name}`);
}

function langsOf(audios) {
  const out = [];
  for (const a of audios) {
    const code = a.lang || (hindiLikeName(a.name) ? 'hin' : '');
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}
function hindiLikeName(name) {
  return /hindi/i.test(name || '');
}

// ---------------------------------------------------------------------------
// Candidate A: watchanimeworld (toro search -> episode -> FirePlayer getVideo)
// ---------------------------------------------------------------------------
function toroItems(html, base) {
  const out = [];
  for (const block of html.split('<article').slice(1)) {
    const href = /href="([^"]+\/(?:series|movies)\/[^"]+)"/.exec(block);
    if (!href) continue;
    const t = /class="entry-title"[^>]*>([^<]+)</.exec(block);
    out.push({ url: href[1], type: /\/movies\//.test(href[1]) ? 'movie' : 'tv', title: t ? t[1].trim() : '' });
  }
  return out;
}
function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function pickTitle(items, want) {
  const n = normTitle(want);
  let best = null;
  for (const it of items) {
    const t = normTitle(it.title);
    if (!t) continue;
    let score = 0;
    if (t === n || t.includes(n) || n.includes(t)) score = 100;
    else {
      const words = n.split(' ').filter(w => w.length > 2);
      const hit = words.filter(w => ` ${t} `.includes(` ${w} `)).length;
      score = words.length ? Math.round((60 * hit) / words.length) : 0;
    }
    if (score >= 50 && (!best || score > best.score)) best = { ...it, score };
  }
  return best;
}
function embedsOf(html) {
  const out = [];
  const re = /(https?:)?\/\/([a-z0-9.-]+)\/video\/([a-f0-9]{32})/gi;
  let m;
  while ((m = re.exec(html))) {
    const origin = m[1] ? `https:${m[2]}` : `https://${m[2]}`;
    const hash = m[3].toLowerCase();
    if (!out.some(e => e.origin === origin && e.hash === hash)) out.push({ origin, hash });
  }
  return out;
}
async function firePlayerMaster(emb, siteBase) {
  const body = `hash=${emb.hash}&r=${encodeURIComponent(siteBase + '/')}`;
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 8000);
    const r = await timeoutFetch(
      `${emb.origin}/player/index.php?data=${emb.hash}&do=getVideo`,
      8000,
      {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${emb.origin}/video/${emb.hash}`,
          Origin: emb.origin,
        },
        body,
      },
    ).finally(() => clearTimeout(t));
    if (!r.ok) return null;
    const j = await r.json();
    return j.securedLink || j.videoSource || null;
  } catch {
    return null;
  }
}
async function resolveWaw(wantTitle, season, episode) {
  let page = null;
  let base = '';
  for (const candidateBase of WAW_BASES) {
    const search = await grabText(`${candidateBase}/?s=${encodeURIComponent(wantTitle)}`);
    if (!search.ok) continue;
    const item = pickTitle(toroItems(search.text, candidateBase), wantTitle);
    if (!item) continue;
    base = candidateBase;
    page = item;
    break;
  }
  if (!page) return { resolved: false, reason: 'title-not-found' };
  const slug = (/\/(?:series|movies)\/([^/?#]+)/.exec(page.url) || [])[1] || '';
  // Direct episode URL, then the episode list on the series page (absolute numbering).
  const tries = [
    `${base}/episode/${slug}-${season}x${episode}/`,
    page.url,
  ];
  let epHtml = null;
  for (const url of tries) {
    const r = await grabText(url);
    if (!r.ok) continue;
    if (embedsOf(r.text).length) { epHtml = r.text; break; }
    if (url === page.url) {
      const links = [...r.text.matchAll(/href="(https?:\/\/[^"]+\/episode\/([^"/]+)-(\d+)x(\d+)\/?)"/g)]
        .map(m => ({ url: m[1], s: Number(m[3]), e: Number(m[4]) }));
      const pick = links.find(l => l.s === season && l.e === episode) || links.find(l => l.e === episode);
      if (pick) {
        const er = await grabText(pick.url);
        if (er.ok && embedsOf(er.text).length) { epHtml = er.text; break; }
      }
    }
  }
  if (!epHtml) return { resolved: false, reason: 'episode-no-embed', titleUrl: page.url };
  const embeds = embedsOf(epHtml);
  const streams = [];
  for (const emb of embeds.slice(0, 3)) {
    const masterUrl = await firePlayerMaster(emb, base);
    if (masterUrl) streams.push({ emb, masterUrl });
  }
  if (!streams.length) return { resolved: false, reason: 'no-master' };
  return { resolved: true, streams, base };
}

// ---------------------------------------------------------------------------
// Candidate B: anizone (search items JSON -> vidstack player src)
// ---------------------------------------------------------------------------
function matchAnizoneSlug(items, want) {
  const n = normTitle(want);
  const titles = (item) => [item.main_title, ...(item.title_list ? Object.values(item.title_list) : [])].filter(Boolean);
  let best = null;
  for (const item of items) {
    let score = 0;
    for (const t of titles(item)) {
      const nt = normTitle(t);
      if (!nt) continue;
      if (nt === n || nt.includes(n) || n.includes(nt)) { score = 100; break; }
      const words = n.split(' ').filter(w => w.length > 2);
      const hit = words.filter(w => ` ${nt} `.includes(` ${w} `)).length;
      score = Math.max(score, words.length ? Math.round((60 * hit) / words.length) : 0);
    }
    if (score >= 50 && (!best || score > best.score)) best = { slug: item.slug, score };
  }
  return best?.slug || null;
}
async function resolveAnizone(wantTitle, season, episode) {
  const search = await grabText(`${ANIZONE_BASE}/anime?search=${encodeURIComponent(wantTitle)}`);
  if (!search.ok) return { resolved: false, reason: `search-${search.status || 'err'}` };
  const itemsMatch = search.text.match(/items:\s*JSON\.parse\('((?:[^'\\]|\\.)*)'\)/);
  if (!itemsMatch) return { resolved: false, reason: 'no-items' };
  let items = [];
  try {
    items = JSON.parse(itemsMatch[1].replace(/\\u0022/g, '"'));
  } catch {
    return { resolved: false, reason: 'items-parse' };
  }
  const slug = matchAnizoneSlug(items, wantTitle);
  if (!slug) return { resolved: false, reason: 'title-not-found' };
  const epUrl = `${ANIZONE_BASE}/anime/${slug}/${season === 1 ? episode : episode}`;
  const ep = await grabText(epUrl);
  if (!ep.ok) return { resolved: false, reason: `episode-${ep.status}` };
  let masterUrl = null;
  const playerMatch = ep.text.match(/vidstackPlayer\(JSON\.parse\('((?:[^'\\]|\\.)*)'\)\)/);
  if (playerMatch) {
    try {
      const data = JSON.parse(playerMatch[1].replace(/\\u0022/g, '"').replace(/\\\//g, '/').replace(/\\\\/g, '\\'));
      masterUrl = data.src || null;
    } catch { /* fall through */ }
  }
  if (!masterUrl) {
    const m = ep.text.match(/https:[^"'\s]+master\.m3u8/);
    if (m) masterUrl = m[0].replace(/\\/g, '');
  }
  if (!masterUrl) return { resolved: false, reason: 'no-master' };
  return { resolved: true, streams: [{ masterUrl, emb: null }], slug };
}

// ---------------------------------------------------------------------------
// Shared measurement: master bytes, languages, Hindi label + Hindi media bytes
// ---------------------------------------------------------------------------
async function measure(stream, headers) {
  const master = await sniff(stream.masterUrl, headers);
  // Re-fetch full master text for parsing (small file).
  const text = await grabText(stream.masterUrl, { ...headers, Accept: 'application/vnd.apple.mpegurl,*/*' }, 8000);
  const { audios, variants } = text.ok ? parseMaster(text.text) : { audios: [], variants: [] };
  const langs = langsOf(audios);
  const hindi = audios.find(isHindi);
  let hindiBytes = 0;
  let hindiStatus = null;
  if (hindi?.uri) {
    const hs = await sniff(hindi.uri, headers);
    hindiBytes = hs.bytes;
    hindiStatus = hs.status;
  } else if (!audios.length && variants.length) {
    // Muxed audio: fetch the variant playlist itself as the media evidence.
    const vs = await sniff(variants[0].uri, headers);
    hindiBytes = vs.bytes;
    hindiStatus = vs.status;
  }
  return {
    masterOk: master.ok && master.bytes > 0 && master.kind === 'HLS',
    masterBytes: master.bytes,
    masterStatus: master.status,
    heights: [...new Set(variants.map(v => v.height).filter(Boolean))].sort((a, b) => b - a),
    langs,
    hindiLabelled: Boolean(hindi) || langs.some(l => /^hi|^hin/.test(l)),
    hindiAudioUri: Boolean(hindi?.uri),
    hindiBytes,
    hindiStatus,
    audioCount: audios.length,
  };
}

async function runCandidate(name, resolver) {
  const rows = [];
  for (const sample of TITLES) {
    const startedAt = Date.now();
    let row;
    try {
      const got = await resolver(sample.title, SEASON, EPISODE);
      if (!got.resolved) {
        row = { title: sample.title, resolved: false, reason: got.reason, ms: Date.now() - startedAt };
      } else {
        // Measure the first stream that yields a playable master.
        let measured = null;
        for (const stream of got.streams) {
          const headers = stream.emb
            ? { 'User-Agent': UA, Referer: `${stream.emb.origin}/`, Origin: stream.emb.origin, Accept: '*/*' }
            : { 'User-Agent': UA, Referer: `${ANIZONE_BASE}/`, Origin: ANIZONE_BASE, Accept: '*/*' };
          const m = await measure(stream, headers);
          if (!measured || (m.masterOk && !measured.masterOk)) measured = m;
          if (measured?.masterOk && measured.hindiLabelled) break;
        }
        row = {
          title: sample.title,
          resolved: true,
          ms: Date.now() - startedAt,
          ...(measured || { masterOk: false, masterBytes: 0, langs: [], hindiLabelled: false, hindiBytes: 0, heights: [], audioCount: 0 }),
        };
      }
    } catch (e) {
      row = { title: sample.title, resolved: false, reason: String(e?.message || e).slice(0, 60), ms: Date.now() - startedAt };
    }
    rows.push(row);
  }
  const resolved = rows.filter(r => r.resolved);
  const withBytes = rows.filter(r => r.masterOk);
  const hindi = rows.filter(r => r.hindiLabelled);
  const hindiBytes = rows.filter(r => r.hindiLabelled && r.hindiBytes > 0);
  const langsUnion = [...new Set(rows.flatMap(r => r.langs || []))];
  const msSorted = resolved.map(r => r.ms).sort((a, b) => a - b);
  return {
    candidate: name,
    totals: {
      resolved: `${resolved.length}/14`,
      masterBytes: `${withBytes.length}/14`,
      hindiLabelled: `${hindi.length}/14`,
      hindiMediaBytes: `${hindiBytes.length}/14`,
      langs: langsUnion.join(',') || '-',
      p50Ms: msSorted[Math.floor(msSorted.length / 2)] ?? null,
    },
    rows,
  };
}

const report = { fetchedAt: new Date().toISOString(), candidates: [] };

const main = async () => {
  report.candidates.push(await runCandidate('watchanimeworld', resolveWaw));
  report.candidates.push(await runCandidate('anizone', resolveAnizone));

  const lines = [
    'Bar (Source 5 qualification @1b1f2e3): resolved 14/14, hindiLabelled 14/14, hindiMediaBytes 14/14 (explicit anilist route).',
    '',
    '| candidate | resolved | master bytes | hindi labelled | hindi media bytes | langs | p50 ms |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const c of report.candidates) {
    const t = c.totals;
    lines.push(`| ${c.candidate} | ${t.resolved} | ${t.masterBytes} | ${t.hindiLabelled} | ${t.hindiMediaBytes} | ${t.langs} | ${t.p50Ms ?? '-'} |`);
  }
  lines.push('', 'Per-title misses:');
  for (const c of report.candidates) {
    const misses = c.rows.filter(r => !r.resolved || !r.masterOk || !r.hindiLabelled)
      .map(r => `${r.title}(${r.resolved ? (r.masterOk ? (r.hindiLabelled ? 'no-hindi' : 'no-bytes') : 'no-master') : r.reason})`);
    lines.push(`- ${c.candidate}: ${misses.length ? misses.join('; ') : 'none'}`);
  }
  const table = lines.join('\n');

  const clip = (s, n = 3500) => s.trim().slice(0, n);
  const chunks = [];
  let buf = table;
  for (const c of report.candidates) {
    for (const r of c.rows) {
      const piece = `\n${c.candidate}=${JSON.stringify(r)}`;
      if ((buf + piece).length > 3400) { chunks.push(buf); buf = piece; } else buf += piece;
    }
  }
  chunks.push(buf);
  chunks.slice(0, 9).forEach((c, i) => console.log(`::notice title=AnimeCand${i}::` + clip(c).replace(/\n/g, '%0A')));
  console.log(`::notice title=AnimeCandMeta::${JSON.stringify({ fetchedAt: report.fetchedAt, batches: chunks.length })}`);
  console.log('--- summary ---');
  console.log('## Anime candidate numbers vs Source 5 bar\n\n' + table);
  const sm = process.env.GITHUB_STEP_SUMMARY;
  if (sm) { try { fs.appendFileSync(sm, `## Anime candidate numbers vs Source 5 bar\n\n${table}\n`); } catch { /* ignore */ } }
};

main().catch((e) => {
  console.log('::error title=AnimeCand::' + String(e?.message || e));
  process.exitCode = 1;
});
