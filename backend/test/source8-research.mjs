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
//
// Round4 = movy-direct: the full movy.sx source infrastructure protocol
// (seed ->16 city shards -> stream-cipher decrypt), ported from kari's
// internal/provider/movysx. This is the candidate that matches every axis:
// TMDB-id keyed (cipher seeded with tmdbID), direct CDN URLs, quality labels
// 360p..2160p, and dub rows (en/hi/ta/te/es/fr). The bench validates the
// cipher port (bad magic = visible decrypt failures) and measures yield,
// quality ceiling, audio labels, latency, and shard health per canary.
//
// Round2 (after round1 killed autoembed 403 / movyx HTML / vaplayer blind404):
// candidates mined from TMDB-Embed-API's live providers (2026-10 audit:10 alive):
//   netmirror  net27.cc/api/embed-tmdb/{tmdb} -> {ok, streams[{url,resolution}]}
//               = the source-1 shape, pure TMDB-id JSON
//   castletv   api.hlowb.com AES-JSON, channel IndiaA (India multi-language),
//              quality map 480/720/1080/4K — probed for whether movieId takes
//              TMDB ids directly (their own code path title-searches = banned)
//   vaplayer   kept with body-head diagnostics (json404 last round)
//
// Round3 verdicts folded in: netmirror = CF520 origin (retest), vaplayer =
// clean NO_HLS_STREAM (upstream empty, OUT), autoembed/movyx/dahmer OUT
// (403 / HTML / title-derived paths). castletv answered200x10 with RAW
// CIPHER — this round decrypts (aes-128-cbc, key=base64(secKey)+'T!BgJB'
// padded to16, iv=key) and walks details -> getVideo2 for the real
// ID-solid verdict + language surface.

import { createDecipheriv } from 'node:crypto';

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
    id: 'movy-direct',
    root: 'https://api.wecollege.net/seed?mediaId=550',
    // Media URLs hotlink-protect: manifest/segment probes must carry the
    // movy Referer (round5's bare-UA sniffs got403 html on every URL).
    mediaHeaders: { Referer: 'https://www.movy.sx/', Origin: 'https://www.movy.sx' },
    // Full movy.sx direct protocol (kari internal/provider/movysx, ported):
    //   GET /seed?mediaId={tmdb} -> {seed}
    //   GET /{city}/sources?title&mediaType&year&tmdbId&imdbId&episodeId
    //       &seasonId&enc=2&seed={seed} -> custom stream-cipher payload
    //   decrypt: FNV-seeded 61-slot word generator, XOR keystream, "mvm1" magic
    // ID-solid: the cipher is seeded with tmdbID; title/year are auxiliary
    // metadata params (fetched by id upstream, never user-supplied search).
    custom: async (c) => {
      const H = {
        'User-Agent': UA,
        Referer: 'https://www.movy.sx/',
        Origin: 'https://www.movy.sx',
        'Accept-Language': 'en-US,en;q=0.9',
        Accept: 'application/json, text/plain, */*',
      };
      const BASE = 'https://api.wecollege.net';
      const SHARDS = ['miami','boise','chicago','reno','oakland','seattle','phoenix','atlanta','portland','austin','munich','paris','delhi','cancun','vegas','berlin'];
      const TITLES = {
        'movie-550': 'Fight Club', 'movie-693134': 'Dune: Part Two', 'movie-157336': 'Interstellar',
        'tv-1399-s1e1': 'Game of Thrones', 'tv-46260-s1e1': 'Naruto', 'tv-95479-s1e1': 'Jujutsu Kaisen',
        'tv-37854-s1e1': 'One Piece', 'tv-37854-s1e2': 'One Piece', 'tv-37854-s1e10': 'One Piece',
        'tv-119051-s1e1': '',
      };
      const t0 = Date.now();

      // --- cipher port (Go direct.go, JS uint32 semantics) ---
      const rotl32 = (x, n) => { n &= 31; x = x >>> 0; return n ? ((x << n) | (x >>> (32 - n))) >>> 0 : x; };
      const mixHash = (l) => { l = l >>> 0; l = (l ^ (l >>> 16)) >>> 0; l = Math.imul(l, 2246822507) >>> 0; l = (l ^ (l >>> 13)) >>> 0; l = Math.imul(l, 3266489909) >>> 0; return (l ^ (l >>> 16)) >>> 0; };
      const fnvSeed = (str) => { let o = 2166136261; for (let i = 0; i < str.length; i++) o = Math.imul(o ^ str.charCodeAt(i), 16777619) >>> 0; return mixHash(o); };
      const keystream = (seed, tmdbID, n) => {
        const slots = new Uint32Array(61); const present = new Uint8Array(61);
        let i = mixHash(fnvSeed(seed) ^ mixHash((tmdbID ^ 2654435769) >>> 0));
        for (let r = 0; r < 8; r++) {
          const idx = i % 61;
          i = rotl32((i + 2654435769) >>> 0, 7 + (r & 7));
          slots[idx] = (i ^ mixHash(i)) >>> 0; present[idx] = 1;
          i = mixHash((i + idx) >>> 0);
        }
        let acc = mixHash((i ^ 2779096485) >>> 0);
        const out = []; let offset = 0;
        while (out.length < n) {
          const r = acc % 61;
          const neg = present[r] ? 0xFFFFFFFF : 0; // Go parity: neg masks when PRESENT
          const u = slots[r];
          const d = Math.imul(2654435769, offset + 1) >>> 0;
          let g = (((acc ^ (u ^ d)) | (acc & (u ^ d) & neg)) >>> 0);
          g = (rotl32((g + acc) >>> 0, r) ^ rotl32(acc, (r * 7) & 31)) >>> 0;
          acc = mixHash((g + 2654435769) >>> 0);
          slots[r] = acc; present[r] = 1; offset++;
          for (let k = 0; k < 4 && out.length < n; k++) out.push((acc >>> (8 * k)) & 0xFF);
        }
        return out;
      };
      const decryptPayload = (enc, seed, tmdbID) => {
        let b64 = enc.replace(/-/g, '+').replace(/_/g, '/');
        if (b64.length % 4) b64 += '='.repeat(4 - (b64.length % 4));
        const raw = Buffer.from(b64, 'base64');
        const ks = keystream(seed, tmdbID, raw.length);
        for (let i = 0; i < raw.length; i++) raw[i] ^= ks[i];
        if (raw.length < 4 || raw[0] !== 109 || raw[1] !== 118 || raw[2] !== 109 || raw[3] !== 49) {
          throw new Error('bad magic (seed/mismatch)');
        }
        return raw.subarray(4).toString('utf8');
      };

      // --- seed: ONE shared seed for the whole matrix. The cipher binds
      // seed+tmdbId at decrypt time, so a single issued seed encrypts every
      // id's payload; per-id seeding tripped the endpoint's429 in round4. ---
      // Single-flight: six canaries raced /seed in round5 and tripped429.
      // Seed lifecycle (kari-faithful + rate-limit aware): ONE seed per
      // mediaId, ALL seed requests serialized through a global queue with a
      // minimum4s spacing, and429s honored via Retry-After. Rounds5-7 showed
      // the endpoint stateful (TTL ~30s -> mass401 when stale) AND quota'd
      // (parallel/rapid fetches ->429 -> refresh fails -> anime canaries die).
      const fetchSeedFor = async (mediaId) => {
        const prev = globalThis.__seedQueue || Promise.resolve();
        let release;
        const mine = new Promise((r) => { release = r; });
        globalThis.__seedQueue = prev.then(() => mine);
        await prev;
        try {
          const sinceLast = Date.now() - (globalThis.__seedLastAt || 0);
          if (sinceLast < 4000) await new Promise((r) => setTimeout(r, 4000 - sinceLast));
          for (let attempt = 0; attempt < 3; attempt++) {
            globalThis.__seedLastAt = Date.now();
            const seedRes = await fetch(`${BASE}/seed?mediaId=${mediaId}`, { headers: H, signal: AbortSignal.timeout(8000) }).catch(() => null);
            if (seedRes && seedRes.ok) {
              const seedJson = await seedRes.json().catch(() => null);
              if (seedJson && seedJson.seed) return seedJson.seed;
            }
            if (seedRes && seedRes.status === 429) {
              const ra = Number(seedRes.headers.get('retry-after')) || 8;
              await new Promise((r) => setTimeout(r, Math.min(ra, 20) * 1000));
              continue;
            }
            break; // non-429 failure: no point hammering
          }
          return null;
        } finally { release(); }
      };
      let seed = await fetchSeedFor(c.id);
      if (!seed) return { status: 0, ms: Date.now() - t0, error: 'seed-exhausted' };
      const seedAge = 0;

      // --- fan out all city shards, decrypt, merge ---
      const params = new URLSearchParams({
        title: TITLES[c.key] || '',
        mediaType: c.type === 'tv' ? 'tv' : 'movie',
        year: '',
        tmdbId: c.id,
        imdbId: '',
        episodeId: String(Math.max(c.e || 1, 1)),
        seasonId: String(Math.max(c.s || 1, 1)),
        enc: '2',
      });
      let shardOk = 0, shardFail = 0, decryptFail = 0;
      const merged = new Map(); // url -> {url, quality}
      const audioHits = new Set();
      const shardCodes = {};
      const fanout = async (useSeed) => {
        let ok = 0, unauthorized = 0;
        const codes = {};
        const hits = merged;
        await Promise.all(SHARDS.map(async (city) => {
          const u = new URL(`${BASE}/${city}/sources`);
          for (const [k, v] of params.entries()) u.searchParams.set(k, v);
          u.searchParams.set('seed', useSeed);
          const r = await fetch(u.href, { headers: H, signal: AbortSignal.timeout(8000) }).catch(() => null);
          if (!r) { codes[city] = 'net'; return; }
          if (r.status === 401) { codes[city] = 401; unauthorized++; return; }
          if (!r.ok) { codes[city] = r.status; return; }
          const body = (await r.text()).trim();
          let plain;
          try { plain = decryptPayload(body, useSeed, Number(c.id)); }
          catch (e) { decryptFail++; codes[city] = 'dec'; return; }
          ok++;
          try {
            const payload = JSON.parse(plain);
            for (const src of payload.sources || []) {
              const uu = src.url || src.file;
              if (uu) hits.set(uu, { url: uu, quality: src.quality || '' });
            }
            const blob = JSON.stringify(payload);
            for (const m of blob.matchAll(/"label"\s*:\s*"([^"]{2,30})"/g)) audioHits.add(m[1]);
            for (const m of blob.matchAll(/\b(Hindi|Tamil|Telugu|Malayalam|Kannada|English|Japanese|Spanish|French|Dual[- ]Audio|Multi[- ]Audio)\b/gi)) audioHits.add(m[1]);
          } catch { /* non-json plaintext */ }
        }));
        return { ok, unauthorized, codes };
      };
      let fr = await fanout(seed);
      // Seed TTL is ~30s (kari seedTTLMS): if the matrix got ahead of it the
      // shards answer401 — refresh once and retry, exactly like kari.
      if (!fr.ok && fr.unauthorized >= 4) {
        const fresh = await fetchSeedFor(c.id);
        if (fresh && fresh !== seed) {
          seed = fresh;
          fr = await fanout(seed);
        } else if (!fresh) {
          Object.assign(shardCodes, { seedRefresh: 'failed' });
        }
      }
      shardOk = fr.ok;
      shardFail = SHARDS.length - fr.ok;
      Object.assign(shardCodes, fr.codes);

      const sources = [...merged.values()];
      const text = JSON.stringify({
        count: sources.length,
        seedAgeMs: seedAge,
        sources: sources.map((x) => ({ url: x.url, quality: x.quality })),
        audioLabels: [...audioHits],
        shards: `${shardOk}/${SHARDS.length}`,
        decryptFail,
        shardCodes: Object.keys(shardCodes).length ? shardCodes : undefined,
      });
      return {
        status: shardOk ? 200 : 0,
        ms: Date.now() - t0,
        ct: 'application/json',
        json: true,
        text,
        error: shardOk ? undefined : `all-shards-fail(${JSON.stringify(shardCodes).slice(0, 60)})`,
      };
    },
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

async function grab(url, { range = false, accept = '*/*', extra = {} } = {}) {
  const headers = { 'User-Agent': UA, Accept: accept, ...extra };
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
      let res;
      if (cand.custom) {
        res = await cand.custom(c);
        res.text = res.text || '';
        res.ct = res.ct || '';
        res.finalUrl = '';
      } else {
        res = await grab(cand.build(c), { accept: 'application/json,*/*', extra: cand.headers || {} });
      }
      tally(cand.id, res.ms, res.status);
      const row = {
        c: cand.id,
        title: c.key,
        status: res.status,
        ms: res.ms,
        ct: (res.ct || '').slice(0, 40),
        json: false,
        urls: 0,
        manifests: [],
        error: res.error || undefined,
      };
      if (res.text) {
        let parsed = null;
        try { parsed = JSON.parse(res.text); row.json = true; jsonOk += 1; } catch { /* html or non-json */ }
        // Diagnostics: JSON with zero media URLs needs its shape visible.
        if (!row.json && res.text) row.head = res.text.slice(0, 160).replace(/\s+/g, ' ');
        if (row.json && !parsed) row.head = String(res.text).slice(0, 160);
        if (row.json && parsed) {
          try {
            if (typeof parsed.count === 'number') {
              row.n = parsed.count;
              row.q = [...new Set((parsed.sources || []).map((x) => x.quality).filter(Boolean))];
              if (parsed.audioLabels && parsed.audioLabels.length) row.audio = parsed.audioLabels;
            }
            const probeHead = JSON.stringify(parsed).slice(0, 200);
            if (!/\.m3u8|\.mp4/i.test(probeHead)) row.head = probeHead;
            const r = String(res.text).match(/"resolution"\s*:\s*"?([0-9]{3,4})/i);
            if (r) row.res = Number(r[1]);
            const okf = parsed && typeof parsed === 'object' && 'ok' in parsed ? parsed.ok : undefined;
            if (okf !== undefined) row.ok = okf;
          } catch { /* ignore */ }
        }
        const media = extractMediaUrls(res.text).slice(0, MAX_MANIFESTS_PER_CANARY);
        row.urls = media.length;
        for (const mu of media) {
          const isMp4 = /\.mp4(\?|$)/i.test(mu);
          const sn = await grab(mu, { range: true, extra: cand.mediaHeaders || {} });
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
