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
    id: 'netmirror',
    root: 'https://net27.cc/api/embed-tmdb/550',
    headers: { Referer: 'https://net27.cc/', Accept: 'application/json, text/plain, */*' },
    build: (c) =>
      `https://net27.cc/api/embed-tmdb/${c.id}` +
      (c.type === 'tv' ? `?type=tv&se=${c.s}&ep=${c.e}` : ''),
  },
  {
    id: 'castletv',
    root: 'https://api.hlowb.com/v0.1/system/getSecurityKey/1?channel=IndiaA&clientType=1&lang=en-US',
    // Full chain, round3: security key -> details (decrypt) -> if the id
    // contract holds, getVideo2 (decrypt) for a real stream URL.
    custom: async (c) => {
      const H = {
        'User-Agent': 'okhttp/4.9.3',
        Accept: 'application/json',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: 'https://api.hlowb.com',
      };
      const t0 = Date.now();
      const dec = (cipherText, securityKey) => {
        const keyBytes = Buffer.from(securityKey, 'base64');
        const combined = Buffer.concat([keyBytes, Buffer.from('T!BgJB', 'utf8')]);
        const key = combined.length < 16
          ? Buffer.concat([combined, Buffer.alloc(16 - combined.length, 0)])
          : combined.subarray(0, 16);
        const d = createDecipheriv('aes-128-cbc', key, key);
        d.setAutoPadding(true);
        return Buffer.concat([d.update(Buffer.from(cipherText, 'base64')), d.final()]).toString('utf8');
      };
      const keyRes = await fetch(
        'https://api.hlowb.com/v0.1/system/getSecurityKey/1?channel=IndiaA&clientType=1&lang=en-US',
        { headers: H, signal: AbortSignal.timeout(8000) }
      ).catch(() => null);
      if (!keyRes || !keyRes.ok) return { status: keyRes ? keyRes.status : 0, ms: Date.now() - t0, error: 'securityKey' };
      const keyJson = await keyRes.json().catch(() => null);
      const secKey = keyJson && keyJson.code === 200 ? keyJson.data : null;
      if (!secKey) return { status: keyRes.status, ms: Date.now() - t0, error: 'securityKey-payload' };
      const dRes = await fetch(
        `https://api.hlowb.com/film-api/v1.9.9/movie?channel=IndiaA&clientType=1&lang=en-US&movieId=${c.id}&packageName=com.external.castle`,
        { headers: H, signal: AbortSignal.timeout(8000) }
      ).catch(() => null);
      if (!dRes) return { status: 0, ms: Date.now() - t0, error: 'details-network' };
      const raw = (await dRes.text()).trim();
      let details;
      try {
        const maybe = raw.replace(/([:{[,]\s*)(\d{16,})/g, '$1"\$2"');
        details = JSON.parse(dec(raw, secKey) || maybe);
      } catch (e) {
        return { status: dRes.status, ms: Date.now() - t0, error: 'decrypt:' + String(e.message).slice(0, 40), head: raw.slice(0, 80) };
      }
      const row = { status: dRes.status, ms: Date.now() - t0, json: true, text: JSON.stringify(details), urls: 0, manifests: [] };
      // Structure report for the decision: does the id contract hold?
      const body = details && typeof details === 'object' && details.data && typeof details.data === 'object' ? details.data : details;
      row.ckey = ['code', 'title', 'name', 'movieName', 'videoUrl', 'videos', 'languages', 'languageList', 'episodeList', 'episodes']
        .filter((k) => body && body[k] !== undefined)
        .join(',');
      // Try getVideo2 with the first plausible episode/language ids.
      try {
        const eps = Array.isArray(body.episodes) && body.episodes.length ? body.episodes : Array.isArray(body.episodeList) ? body.episodeList : [];
        const langs = Array.isArray(body.languages) && body.languages.length ? body.languages : Array.isArray(body.languageList) ? body.languageList : [];
        const epId = eps[0] && (eps[0].episodeId || eps[0].id || eps[0].episodeID);
        const langId = langs[0] && (langs[0].languageId || langs[0].id || langs[0].langId);
        if (epId && langId) {
          const vRes = await fetch(
            `https://api.hlowb.com/film-api/v2.0.1/movie/getVideo2?clientType=1&packageName=com.external.castle&channel=IndiaA&lang=en-US`,
            {
              method: 'POST',
              headers: { ...H, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                mode: '1', appMarket: 'GuanWang', clientType: '1', woolUser: 'false',
                apkSignKey: 'ED0955EB04E67A1D9F3305B95454FED485261475', androidVersion: '13',
                movieId: c.id, episodeId: epId, languageId: langId, resolution: '3',
                packageName: 'com.external.castle',
              }),
              signal: AbortSignal.timeout(8000),
            }
          ).catch(() => null);
          if (vRes && vRes.ok) {
            const vRaw = (await vRes.text()).trim();
            try { row.video = JSON.stringify(JSON.parse(dec(vRaw, secKey))).slice(0, 400); }
            catch (e) { row.videoErr = 'decrypt:' + String(e.message).slice(0, 30); }
          } else if (vRes) row.videoStatus = vRes.status;
        } else row.noIds = `ep=${epId ?? '-'} lang=${langId ?? '-'}`;
      } catch (e) { row.videoErr = String(e.message).slice(0, 40); }
      return row;
    },
  },
  {
    id: 'vaplayer',
    root: 'https://stream-provider.vercel.app/health',
    build: (c) =>
      `https://stream-provider.vercel.app/?tmdbId=${c.id}` +
      (c.type === 'tv' ? `&season=${c.s}&episode=${c.e}` : ''),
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
