#!/usr/bin/env node
/**
 * RiveStream surface probe — what does source-1's backend actually offer
 * beyond the single /api/provider?provider=citadel call we make today?
 *
 *  1. GET /api/providers            -> live backend (server) list
 *  2. GET /api/provider?provider=X  -> per-backend payload for a movie + a TV ep
 *  3. Classify every row the way citadel.ts would (keep vs drop, and why)
 *  4. Inventory what we are NOT using: other hosts, mp4 rows, embed rows,
 *     language labels, quality labels, source names, subtitle sidecars
 *  5. Sniff one non-Citadel HLS row per backend (Range GET -> #EXTM3U?)
 *
 * Runs on GitHub Actions (sandbox cannot reach scrapper.rivestream.app).
 */
import fs from 'node:fs';

const API = 'https://scrapper.rivestream.app';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const HEADERS = {
  'User-Agent': UA,
  Referer: 'https://www.rivestream.app/',
  Origin: 'https://www.rivestream.app',
  Accept: 'application/json, text/plain, */*',
};
// PlayTorrio/nuvio fallback order — used only if /api/providers is down.
const FALLBACK = ['apex', 'pulse', 'solstice', 'quasar', 'primevids', 'flowcast', 'citadel', 'guru', 'asiacloud', 'horizon', 'hindicast'];
// citadel.ts acceptance rules (mirrored for classification only).
const CITADEL_HOST = /^img\d*\.(?:hscow|fcxmb)\.com$/i;
const CITADEL_PATH = /^\/(?:my)?(?:hls|hls_mps)\/.+\/index_[a-z0-9_-]+\.m3u8$/i;

const timeoutFetch = (url, ms = 7000, opts = {}) => {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal }).finally(() => clearTimeout(t));
};

async function getJson(url) {
  try {
    const r = await timeoutFetch(url, 7000, { headers: HEADERS, redirect: 'manual' });
    const text = await r.text();
    if (!r.ok) return { status: r.status, body: null };
    try { return { status: r.status, body: JSON.parse(text) }; }
    catch { return { status: r.status, body: null, notJson: text.slice(0, 120) }; }
  } catch (e) {
    return { status: 0, error: String(e?.message || e) };
  }
}

async function sniff(url) {
  try {
    const r = await timeoutFetch(url, 6000, {
      headers: { ...HEADERS, Range: 'bytes=0-512' },
    });
    const head = (await r.text()).slice(0, 500);
    let kind = 'unknown';
    if (/^#EXTM3U/m.test(head)) kind = 'HLS';
    else if (head.includes('ftyp')) kind = 'MP4';
    else if (r.status === 200 || r.status === 206) kind = `other(${r.status},${(r.headers.get('content-type') || '-').slice(0, 30)})`;
    return { kind, status: r.status };
  } catch (e) {
    return { kind: 'error', status: 0, error: String(e?.message || e) };
  }
}

function classify(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { keep: false, why: 'not-object' };
  const url = typeof row.url === 'string' ? row.url : '';
  if (!url || url.length > 8192) return { keep: false, why: 'bad-url' };
  const format = String(row.format || '').trim().toLowerCase();
  let u;
  try { u = new URL(url); } catch { return { keep: false, why: 'unparsable' } };
  const reasons = [];
  if (format !== 'hls') reasons.push(`format:${format || 'none'}`);
  if (row.isEmbed === true) reasons.push('embed');
  if (u.protocol !== 'https:') reasons.push('scheme');
  if (!CITADEL_HOST.test(u.hostname)) reasons.push(`host:${u.hostname}`);
  if (reasons.length === 0 && !CITADEL_PATH.test(u.pathname)) reasons.push('path');
  if (reasons.length === 0) {
    const exp = Number(u.searchParams.get('Expires'));
    const sig = u.searchParams.get('Signature') || '';
    if (!Number.isSafeInteger(exp)) reasons.push('no-expires');
    else if (u.searchParams.get('KeyName') !== 'Signature') reasons.push('no-keyname');
    else if (!/^[A-Za-z0-9_+=/-]{20,256}$/.test(sig)) reasons.push('bad-signature');
  }
  return {
    keep: reasons.length === 0,
    why: reasons.join('+') || 'kept',
    host: u.hostname,
    format: format || '(none)',
    isEmbed: row.isEmbed === true,
    quality: String(row.quality ?? row.label ?? '').slice(0, 30),
    language: String(row.language ?? '').slice(0, 40),
    source: String(row.source ?? '').slice(0, 30),
    title: String(row.title ?? row.name ?? '').slice(0, 60),
    url,
  };
}

const report = { fetchedAt: new Date().toISOString(), providers: null, perProvider: {}, extras: {}, sniffs: [] };

const main = async () => {
  // 1. discovery
  const disc = await getJson(`${API}/api/providers`);
  let list = FALLBACK;
  if (disc.body) {
    const d = disc.body.data ?? disc.body;
    if (Array.isArray(d) && d.length) list = d.map(String);
    report.providers = { status: disc.status, list };
  } else {
    report.providers = { status: disc.status, error: disc.error || disc.notJson, usingFallback: true, list };
  }

  // 2. per-backend payloads: movie (807) + TV (1396 S1E1)
  const cb = Math.floor(Date.now() / 3000000);
  for (const p of list.slice(0, 14)) {
    const cbq = p === 'primevids' || p === 'citadel' ? `&cb=${cb}` : '';
    const movie = await getJson(`${API}/api/provider?provider=${encodeURIComponent(p)}&id=807${cbq}`);
    const tv = await getJson(`${API}/api/provider?provider=${encodeURIComponent(p)}&id=1396&season=1&episode=1${cbq}`);
    const entry = { movie: {}, tv: {} };
    for (const [k, res] of [['movie', movie], ['tv', tv]]) {
      const rows = res.body?.data?.sources;
      if (!Array.isArray(rows)) {
        entry[k] = { status: res.status, rows: 0, error: res.error || res.notJson || (res.body ? 'no-sources' : 'no-body') };
        continue;
      }
      const cls = rows.map(classify);
      const hosts = [...new Set(cls.map((c) => c.host).filter(Boolean))];
      const langs = [...new Set(cls.map((c) => c.language).filter((l) => l && l !== 'undefined'))];
      const quals = [...new Set(cls.map((c) => c.quality).filter(Boolean))];
      const sources = [...new Set(cls.map((c) => c.source).filter(Boolean))];
      const dropWhy = {};
      for (const c of cls.filter((c) => !c.keep)) dropWhy[c.why.split(':')[0]] = (dropWhy[c.why.split(':')[0]] || 0) + 1;
      entry[k] = {
        status: res.status,
        rows: rows.length,
        kept: cls.filter((c) => c.keep).length,
        dropWhy,
        hosts,
        langs,
        quals: quals.slice(0, 8),
        sources,
        // first row shape sample (redacted to 160 chars)
        sample: cls[0] ? { why: cls[0].why, host: cls[0].host, format: cls[0].format, quality: cls[0].quality, language: cls[0].language, source: cls[0].source, url: cls[0].url.slice(0, 160) } : null,
        // rows our adapter drops but look playable (non-kept, hls-or-mp4, not embed)
        droppedPlayable: cls.filter((c) => !c.keep && !c.isEmbed && (c.format === 'hls' || c.format === 'mp4')).slice(0, 4).map((c) => ({ why: c.why.slice(0, 60), host: c.host, format: c.format, quality: c.quality, language: c.language, source: c.source, url: c.url.slice(0, 160) })),
      };
    }
    report.perProvider[p] = entry;

    // 5. sniff one dropped-playable HLS row (proves whether unwrap/other-CDN works)
    const cand = entry.movie.droppedPlayable?.find((c) => c.format === 'hls' && c.url.startsWith('https://'));
    if (cand) {
      const s = await sniff(cand.url);
      report.sniffs.push({ provider: p, host: cand.host, why: cand.why.slice(0, 40), ...s, url: cand.url.slice(0, 160) });
    }
  }

  // Annotations: GitHub keeps only ~10 per check-run and caps each ~4KB —
  // pack compact per-provider facts into <=10 batches, table+meta folded in.
  const compact = Object.fromEntries(Object.entries(report.perProvider).map(([p, e]) => {
    const c = (x) => (x.rows
      ? { r: x.rows, k: x.kept, d: x.dropWhy, h: (x.hosts || []).slice(0, 3), q: (x.quals || []).slice(0, 6), s: (x.sources || []).slice(0, 3), L: (x.langs || []).slice(0, 5) }
      : { e: x.error || x.status });
    return [p, { m: c(e.movie), t: c(e.tv), d1: (e.movie.droppedPlayable || e.tv.droppedPlayable || []).slice(0, 1).map((d) => ({ w: d.why.slice(0, 40), f: d.format, q: d.quality, l: d.language, u: d.url.slice(0, 140) })) }];
  }));
  const lines = [`providers(${report.providers.list.length}): ${report.providers.list.join(',')}`, ''];
  lines.push('| backend | movie kept/total | TV kept/total | drops | hosts | quals |');
  lines.push('|---|---|---|---|---|---|');
  for (const [p, e] of Object.entries(report.perProvider)) {
    const fmt = (x) => (x.rows ? `${x.kept}/${x.rows}` : `-(${x.error || x.status})`);
    lines.push(`| ${p} | ${fmt(e.movie)} | ${fmt(e.tv)} | ${JSON.stringify(e.movie.dropWhy || {})} | ${(e.movie.hosts || e.tv.hosts || []).slice(0, 2).join(' ') || '-'} | ${(e.movie.quals || e.tv.quals || []).slice(0, 4).join(' ') || '-'} |`);
  }
  lines.push('Sniffs:', ...report.sniffs.map((s) => `${s.provider}@${s.host}(${s.why})=${s.kind}/${s.status}`));
  const table = lines.join('\n');

  const chunks = [];
  let buf = table;
  for (const [p, e] of Object.entries(compact)) {
    const piece = `\n${p}=${JSON.stringify(e)}`;
    if ((buf + piece).length > 3400) { chunks.push(buf); buf = piece; } else buf += piece;
  }
  chunks.push(buf);
  chunks.slice(0, 10).forEach((c, i) => {
    // Workflow commands are line-based: newlines must be %0A, message trimmed,
    // and a chunk starting with \n would emit an empty (dropped) message.
    const m = c.trim().slice(0, 3500).replace(/\n/g, '%0A');
    console.log(`::notice title=RiveBatch${i}::${m}`);
  });
  console.log(`::notice title=RiveMeta::${JSON.stringify({ fetchedAt: report.fetchedAt, providers: report.providers.list, batches: chunks.length })}`);

  const sum = '## RiveStream surface probe\n\n' + lines.join('\n');
  console.log('--- summary ---');
  console.log(sum);
  const sm = process.env.GITHUB_STEP_SUMMARY;
  if (sm) { try { fs.appendFileSync(sm, sum + '\n'); } catch { /* ignore */ } }
};

main().catch((e) => {
  console.log('::error title=RiveStreamSurface::' + String(e?.message || e));
  process.exitCode = 1;
});
