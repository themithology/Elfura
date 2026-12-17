// Source-8 candidate bench (GitHub Actions only — sandbox egress is allowlisted).
//
// The user's bar for source 8: a DIRECT JSON endpoint shaped like source-1
// (id in -> stream rows out; no HTML scraping, no iframes, no Playwright),
// multi-language, HIGH quality (1080p+ — no pixelated rows), and 10/10
// canary yield. This probe measures candidates before anything ships:
//
//   per candidate x canary (the verify matrix's exact title set):
//     endpoint status / latency / content-type / json?  (the JSON-endpoint test)
//     m3u8+mp4 URLs extracted (recursive JSON walk, regex fallback)
//     manifest sniff: #EXTM3U?, max RESOLUTION, max BANDWIDTH,
//                     EXT-X-MEDIA audio groups + LANGUAGE attrs
//   per candidate summary: yield n/10, best resolution, all audio langs,
//     mean latency, 5xx rate across every fetch made (the <2% bar)
//
// ID-solid by construction: TMDB id lookups only, never title search.
// One ::notice per4 rows (annotation size cap) + a decision-table summary.

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const TIMEOUT_MS = 8000;
const MAX_MANIFESTS_PER_CANARY = 2;

// The verify matrix's ten titles (live-source-verify.yml), ID-solid only.
const CANARIES = [
  { key: 'movie-550', id: '550', type: 'movie' },
  { key: 'movie-693134', id: '693134', type: 'movie' },
  { key: 'movie-157336', id: '157336', type: 'movie' },
  { key: 'tv-1399-s1e1', id: '1399', type: 'tv', s: 1, e: 1 },
  { key: 'tv-46260-s1e1', id: '46260', type: 'tv', s: 1, e: 1 },
  { key: 'tv-95479-s1e1', id: '95479', type: 'tv', s: 1, e: 1 },
  { key: 'tv-37854-s1e1', id: '37854', type: 'tv', s: 1, e: 1 },
  { key: 'tv-37854-s1e2', id: '37854', type: 'tv', s: 1, e: 2 },
  { key: 'tv-37854-s1e10', id: '37854', type: 'tv', s: 1, e: 10 },
  { key: 'tv-119051-s1e1', id: '119051', type: 'tv', s: 1, e: 1 },
];

// Direct-JSON candidates only (the source-1 shape). Each `build` returns the
// endpoint URL for one canary; `expect` documents the contract we hope for.
const CANDIDATES = [
  {
    id: 'autoembed',
    build: (c) =>
      c.type === 'movie'
        ? `https://vidembed.sumanonline.com/api/stream/movie/${c.id}`
        : `https://vidembed.sumanonline.com/api/stream/tv/${c.id}/${c.s}/${c.e}`,
    root: 'https://vidembed.sumanonline.com/api/stream/movie/550',
  },
  {
    id: 'vaplayer',
    build: (c) =>
      `https://stream-provider.vercel.app/?tmdbId=${c.id}` +
      (c.type === 'tv' ? `&season=${c.s}&episode=${c.e}` : ''),
    root: 'https://stream-provider.vercel.app/health',
  },
  {
    id: 'movyx',
    build: (c) =>
      `https://movy.sx/?tmdb=${c.id}&type=${c.type}` +
      (c.type === 'tv' ? `&s=${c.s}&e=${c.e}` : ''),
    root: 'https://movy.sx/',
  },
];

const stats = new Map(); // candidate -> {fetches, errors5xx, msTotal, msN}
function tally(cid, ms, status) {
  const s = stats.get(cid) || { fetches: 0, errors5xx: 0, msTotal: 0, msN: 0, statuses: {} };
  s.fetches += 1;
  if (status >= 500) s.errors5xx += 1;
  if (status > 0) s.statuses[status] = (s.statuses[status] || 0) + 1;
  if (ms > 0) {
    s.msTotal += ms;
    s.msN += 1;
  }
  stats.set(cid, s);
}

async function grab(url, { range = false, accept = '*/*' } = {}) {
  const headers = { 'User-Agent': UA, Accept: accept };
  if (range) headers.Range = 'bytes=0-3000';
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
    const text = await r.text();
    return { ok: r.ok, status: r.status, ms: Date.now() - t0, ct: r.headers.get('content-type') || '', text, finalUrl: r.url };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, ct: '', text: '', error: String(e?.cause?.code || e?.name || e).slice(0, 60) };
  }
}

// Recursive JSON walk + regex fallback: every http(s) m3u8/mp4 URL in a body.
function extractMediaUrls(text) {
  const found = new Set();
  const push = (u) => {
    if (typeof u === 'string' && /^https?:\/\//i.test(u) && /\.(m3u8|mp4)(\?|$)/i.test(u)) found.add(u.split('\\').join(''));
  };
  try {
    const walk = (node, depth) => {
      if (depth > 8 || found.size > 12) return;
      if (typeof node === 'string') { push(node); return; }
      if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
      if (node && typeof node === 'object') Object.values(node).forEach((n) => walk(n, depth + 1));
    };
    walk(JSON.parse(text), 0);
  } catch { /* not JSON — regex below still works */ }
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\)]+?\.(m3u8|mp4)(\?[^\s"'<>\\)]*)?/gi)) push(m[0]);
  return [...found];
}

// Master/media playlist sniff: quality ceiling + audio groups, the metrics
// that decide "high quality, multi-language" vs pixelated single-track rows.
function sniffManifest(text) {
  const out = { isHls: /#EXTM3U/.test(text), maxHeight: 0, maxBandwidth: 0, variants: 0, audioGroups: [], langs: [] };
  if (!out.isHls) return out;
  for (const m of text.matchAll(/#EXT-X-STREAM-INF:[^\n]*RESOLUTION=\d+x(\d+)[^\n]*/gi)) {
    out.variants += 1;
    out.maxHeight = Math.max(out.maxHeight, Number(m[1]) || 0);
    const bw = /BANDWIDTH=(\d+)/i.exec(m[0]);
    if (bw) out.maxBandwidth = Math.max(out.maxBandwidth, Number(bw[1]));
  }
  if (!out.variants && /#EXTINF:/.test(text)) out.variants = 1; // direct media playlist
  for (const m of text.matchAll(/#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*/gi)) {
    const gid = /GROUP-ID="([^"]+)"/i.exec(m[0]);
    const lang = /LANGUAGE="([^"]+)"/i.exec(m[0]);
    out.audioGroups.push(gid ? gid[1] : '?');
    if (lang) out.langs.push(lang[1]);
  }
  out.langs = [...new Set(out.langs)];
  return out;
}

const rows = [];
const summary = [];

for (const cand of CANDIDATES) {
  // Root/health reachability first — a dead root disqualifies fast.
  const root = await grab(cand.root, { accept: 'application/json,*/*' });
  tally(cand.id, root.ms, root.status);
  const yieldSet = new Set();
  const allLangs = new Set();
  let bestHeight = 0;
  let bestBw = 0;
  let jsonOk = 0;

  // Modest concurrency:6 canaries in flight per candidate.
  const queue = [...CANARIES];
  const workers = Array.from({ length: 6 }, async () => {
    while (queue.length) {
      const c = queue.shift();
      const url = cand.build(c);
      const res = await grab(url, { accept: 'application/json,*/*' });
      tally(cand.id, res.ms, res.status);
      const row = {
        c: cand.id,
        title: c.key,
        status: res.status,
        ms: res.ms,
        ct: res.ct.slice(0, 40),
        json: false,
        urls: 0,
        manifests: [],
        error: res.error || undefined,
      };
      if (res.text) {
        let parsed = null;
        try { parsed = JSON.parse(res.text); row.json = true; jsonOk += 1; } catch { /* html or non-json */ }
        const media = extractMediaUrls(res.text).slice(0, MAX_MANIFESTS_PER_CANARY);
        row.urls = media.length;
        for (const mu of media) {
          const isMp4 = /\.mp4(\?|$)/i.test(mu);
          const sn = await grab(mu, { range: true });
          tally(cand.id, sn.ms, sn.status);
          if (isMp4) {
            row.manifests.push({ kind: 'mp4', status: sn.status, ct: sn.ct.slice(0, 30) });
            if (sn.status === 200 || sn.status === 206) yieldSet.add(c.key); // bytes are bytes
            continue;
          }
          const s = sniffManifest(sn.text);
          row.manifests.push({
            status: sn.status,
            hls: s.isHls,
            h: s.maxHeight || undefined,
            bw: s.maxBandwidth || undefined,
            v: s.variants || undefined,
            audio: s.audioGroups.length || undefined,
            langs: s.langs.length ? s.langs : undefined,
            ct: sn.ct.slice(0, 30) || undefined,
          });
          if (s.isHls && (sn.status === 200 || sn.status === 206)) {
            yieldSet.add(c.key);
            if (s.maxHeight > bestHeight) bestHeight = s.maxHeight;
            if (s.maxBandwidth > bestBw) bestBw = s.maxBandwidth;
            s.langs.forEach((l) => allLangs.add(l));
          }
        }
      }
      rows.push(row);
    }
  });
  await Promise.all(workers);

  const s = stats.get(cand.id);
  summary.push({
    candidate: cand.id,
    root: `${root.status}${root.error ? ` ${root.error}` : ''} ${root.ms}ms`,
    yield: `${yieldSet.size}/10`,
    missing: CANARIES.filter((c) => !yieldSet.has(c.key)).map((c) => c.key),
    jsonEndpoints: `${jsonOk}/10`,
    bestHeight: bestHeight || 0,
    bestBandwidth: bestBw || 0,
    audioLangs: [...allLangs].sort(),
    meanMs: s && s.msN ? Math.round(s.msTotal / s.msN) : 0,
    xx5Rate: s && s.fetches ? `${((s.errors5xx / s.fetches) * 100).toFixed(1)}% (${s.errors5xx}/${s.fetches})` : 'n/a',
    statuses: s ? s.statuses : {},
  });
}

const chunked = (label, data) => {
  for (let i = 0; i < data.length; i += 4) {
    console.log(`::notice title=${label}-${i / 4}::` + JSON.stringify(data.slice(i, i + 4)));
  }
};
chunked('Source8Matrix', rows);
console.log('::notice title=Source8Summary::' + JSON.stringify(summary));
console.log('SOURCE8-DECISION-TABLE');
for (const s of summary) console.log(JSON.stringify(s));
