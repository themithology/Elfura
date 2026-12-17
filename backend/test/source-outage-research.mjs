// Live outage research: hit each suspect source endpoint directly (plain fetch,
// no relay, no restricted stack) and report status/size/head so the404 class
// failures can be attributed to upstream vs our fetch path. One annotation.
const UA = 'Mozilla/5.0 (Windows NT10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const REF_ONLINE = 'https://embed.theogpiratebot.online/';
const REF_TO = 'https://embed.theogpiratebot.to/';

const probes = [
  // source-4 Vidly: failing titles vs a control title
  { name: 'vidly-fightclub-550', url: 'https://vidly.pro/watch/movie/550', headers: { 'User-Agent': UA, Accept: 'text/html' } },
  { name: 'vidly-got-1399', url: 'https://vidly.pro/watch/tv/1399/1/1', headers: { 'User-Agent': UA, Accept: 'text/html' } },
  { name: 'vidly-yourname-372058', url: 'https://vidly.pro/watch/movie/372058', headers: { 'User-Agent': UA, Accept: 'text/html' } },
  { name: 'vidly-dune-693134', url: 'https://vidly.pro/watch/movie/693134', headers: { 'User-Agent': UA, Accept: 'text/html' } },
  { name: 'vidly-root', url: 'https://vidly.pro/', headers: { 'User-Agent': UA } },
  // source-3 Nxsha: outage documentation
  { name: 'nxsha-space-root', url: 'https://nxsha.space/', headers: { 'User-Agent': UA } },
  { name: 'nxsha-web-app', url: 'https://web.nxsha.app/', headers: { 'User-Agent': UA } },
];

// Vidly pages load (200) but resolve yields nothing — extract what media hosts
// the pages actually embed now vs the adapter's OWN_MEDIA_HOST allowlist.
async function vidlyHostScan(name, url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(10000) });
    const html = await res.text();
    const hosts = {};
    for (const m of html.matchAll(/https?:\/\/([a-z0-9.-]+)\/[^\s"'<>\\]*?\.(m3u8|mpd)/gi)) {
      hosts[m[1]] = (hosts[m[1]] || 0) + 1;
    }
    const manifests = (html.match(/https?:\/\/[^\s"'<>\\]+?\.(m3u8|mpd)/gi) || []).length;
    return { name, status: res.status, manifests, hosts, allowlistHit: Object.keys(hosts).some((h) => /^(img|gzip)\.rousav\.tech$/i.test(h)) };
  } catch (e) {
    return { name, error: String(e?.cause?.code || e?.name || e).slice(0, 60) };
  }
}

let results = [];
const UA_R = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

/**
 * Source-6 replacement bench: the per-backend yield matrix over source-1's own
 * fan-out pool (`/api/providers` → `/api/provider?provider=…&id=…`). ID-solid
 * by construction (TMDB id only, no title search). Per backend, per title:
 * row count, latency, quality/language labels parsed from the provider's own
 * `quality` field, then a ranged probe of the first manifest plus — when it
 * answers — an audio-group census from the master playlist. This is the data
 * that decides which backend (if any) earns the source-6 slot.
 */
async function fanoutYieldMatrix(name, tmdbId, type, season, episode, only) {
  const REF = 'https://www.rivestream.app/';
  const apiBase = 'https://scrapper.rivestream.app';
  const bucket = String(Math.floor(Date.now() / 3000000));
  const out = { name, results: [] };
  let providers = [];
  try {
    const r = await fetch(`${apiBase}/api/providers`, {
      headers: { 'User-Agent': UA_R, Referer: REF, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => null);
    providers = (Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : []))
      .map(String).filter((s) => /^[a-z0-9][a-z0-9_-]{0,39}$/i.test(s));
    out.discovery = { status: r.status, n: providers.length };
  } catch (e) {
    out.discovery = { error: String(e?.cause?.code || e?.name || e).slice(0, 30) };
  }
  if (Array.isArray(only) && only.length) providers = providers.filter((p) => only.includes(p));
  for (const p of providers.slice(0, 30)) {
    const t0 = Date.now();
    const url = `${apiBase}/api/provider?provider=${encodeURIComponent(p)}&id=${encodeURIComponent(tmdbId)}` +
      (type === 'tv' ? `&season=${season}&episode=${episode}` : '') + `&cb=${bucket}`;
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA_R, Referer: REF, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      const text = await r.text();
      let rows = [];
      try {
        const j = JSON.parse(text);
        if (Array.isArray(j)) rows = j;
        else if (j && Array.isArray(j.data)) rows = j.data;
        else if (j && j.data && Array.isArray(j.data.sources)) rows = j.data.sources;
      } catch {}
      const ms = Date.now() - t0;
      if (!rows.length) {
        out.results.push({ p, status: r.status, ms, rows: 0 });
        continue;
      }
      const labels = rows.map((s) => String(s.quality || ''));
      const langs = [...new Set(labels.map((l) => l.split('|')[1]?.trim()).filter(Boolean))];
      const quals = [...new Set(labels.map((l) => l.split('|')[0]?.trim()).filter(Boolean))];
      const row = { p, status: r.status, ms, rows: rows.length, quals: quals.slice(0, 8), langs: langs.slice(0, 8) };
      const first = rows.find((s) => typeof s.url === 'string' && s.url.startsWith('https://'));
      if (first) {
        try {
          row.host = new URL(first.url).host;
          const pr = await fetch(first.url, {
            headers: { 'User-Agent': UA_R, Referer: REF, Range: 'bytes=0-65535' },
            signal: AbortSignal.timeout(8000),
          });
          const body = await pr.text().catch(() => '');
          row.probe = `${pr.status}:${(pr.headers.get('content-type') || '').split(';')[0]}`;
          if (pr.ok && /#EXTM3U/.test(body)) {
            const audioLines = body.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/.test(l));
            row.audioTracks = audioLines.length;
            row.audioLangs = [...new Set(audioLines.map((l) => l.match(/LANGUAGE="([^"]+)"/)?.[1]).filter(Boolean))].slice(0, 8);
            const variants = body.split('\n').filter((l) => l && !l.startsWith('#') && /\.m3u8/i.test(l));
            row.variants = variants.length;
            row.childHosts = [...new Set(variants.map((v) => { try { return new URL(v, first.url).host; } catch { return '?'; } }))].slice(0, 4);
            const segLines = body.split('\n').filter((l) => l && !l.startsWith('#') && /\.(ts|m4s|mp4)(\?|$)/i.test(l));
            row.segHosts = [...new Set(segLines.map((v) => { try { return new URL(v, first.url).host; } catch { return '?'; } }))].slice(0, 4);
          } else if (pr.ok) {
            const seg = body.split('\n').find((l) => l && !l.startsWith('#') && /^https?:\/\//.test(l));
            if (seg) {
              const vr = await fetch(seg, {
                headers: { 'User-Agent': UA_R, Referer: REF, Range: 'bytes=0-65535' },
                signal: AbortSignal.timeout(8000),
              });
              const vbody = await vr.text().catch(() => '');
              const audioLines = vbody.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/.test(l));
              if (audioLines.length) {
                row.audioTracks = audioLines.length;
                row.audioLangs = [...new Set(audioLines.map((l) => l.match(/LANGUAGE="([^"]+)"/)?.[1]).filter(Boolean))].slice(0, 8);
              }
              row.probe += ` -> ${vr.status}`;
            }
          }
        } catch (e) {
          row.probe = `ERR:${String(e?.cause?.code || e?.name || e).slice(0, 20)}`;
        }
      }
      out.results.push(row);
    } catch (e) {
      out.results.push({ p, error: String(e?.cause?.code || e?.name || e).slice(0, 24), ms: Date.now() - t0 });
    }
  }
  return out;
}

/**
 * Full URL census of a Vidly watch page — what the adapter's extraction could
 * possibly see: every absolute URL (raw AND JSON-escaped slash unescaped),
 * histogrammed by host, marked against the OWN_MEDIA_HOST allowlist, plus any
 * root-relative media-looking paths. Settles why fight-club/GoT still yield
 * zero candidates after the api.rousav.tech allowlist addition.
 */
async function vidlyExtractCensus(name, watchUrl) {
  const out = { name, urls: 0, hosts: {}, relative: [], escapedFound: 0 };
  try {
    const res = await fetch(watchUrl, {
      headers: { 'User-Agent': UA_R, Accept: 'text/html' },
      signal: AbortSignal.timeout(12000),
    });
    out.status = res.status;
    const raw = await res.text();
    const unescaped = raw.replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
    const allow = /^(?:img|gzip|api)\.rousav\.tech$/i;
    const seen = new Set();
    const scan = (text, tag) => {
      for (const m of text.matchAll(/https:\/\/[a-z0-9.-]+\.[a-z]{2,}[^"'\\\s<>)]*/gi)) {
        const url = m[0];
        if (seen.has(url)) continue;
        seen.add(url);
        out.urls += 1;
        if (tag === 'escaped') out.escapedFound += 1;
        let host = '';
        try { host = new URL(url).host; } catch { continue; }
        const h = out.hosts[host] ??= { n: 0, allow: allow.test(host), sample: null };
        h.n += 1;
        if (!h.sample && /\.(m3u8|mp4)(\?|$)/i.test(url)) h.sample = url.slice(0, 140);
      }
    };
    scan(raw, 'raw');
    scan(unescaped, 'escaped');
    for (const m of unescaped.matchAll(/["'](\/[^"'\\\s<>)]*(?:m3u8|mp4|manifest|playlist)[^"'\\\s<>)]*)["']/gi)) {
      if (!out.relative.includes(m[1])) out.relative.push(m[1]);
      if (out.relative.length >= 6) break;
    }
  } catch (e) {
    out.error = String(e?.cause?.code || e?.name || e).slice(0, 60);
  }
  return out;
}

/**
 * Source-1 (citadel) manifest matrix: fetch the provider list, then probe each
 * distinct manifest URL under the three header sets Elfura could send. This is
 * the bug-bounty question — are the verify-time "upstream manifest HTTP 403"
 * rows a header policy (fixable here) or upstream signature/IP decay (not ours)?
 */
async function source1ManifestMatrix(name, tmdbId, type) {
  const bucket = String(Math.floor(Date.now() / 3000000));
  const apiUrl = `https://scrapper.rivestream.app/api/provider?provider=citadel&id=${tmdbId}` +
    (type === 'tv' ? '&season=1&episode=1' : '') + `&cb=${bucket}`;
  const out = { name, rows: -1, urlsProbed: 0, matrix: [] };
  try {
    const res = await fetch(apiUrl, {
      headers: { 'User-Agent': UA_R, Referer: 'https://www.rivestream.app/', Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    out.apiStatus = res.status;
    const body = await res.text();
    let rows = null;
    try {
      const json = JSON.parse(body);
      // Measured shape: { data: { sources: [ { quality, url }, … ] } }
      if (Array.isArray(json)) rows = json;
      else if (json && Array.isArray(json.data)) rows = json.data;
      else if (json && json.data && Array.isArray(json.data.sources)) rows = json.data.sources;
      if (!rows) out.shape = { keys: Object.keys(json || {}).slice(0, 8), head: body.slice(0, 160) };
    } catch {
      out.shape = { parse: 'not-json', head: body.slice(0, 160) };
    }
    out.rows = Array.isArray(rows) ? rows.length : -1;
    const urls = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row && typeof row.url === 'string' && row.url.startsWith('https://') && !urls.includes(row.url)) urls.push(row.url);
      if (urls.length >= 8) break;
    }
    out.urlsProbed = urls.length;
    const variants = {
      ours: { 'User-Agent': UA_R, Referer: 'https://www.rivestream.app/' },
      bare: {},
      uaOnly: { 'User-Agent': UA_R },
    };
    for (const url of urls) {
      const entry = { host: new URL(url).host, statuses: {} };
      for (const [key, headers] of Object.entries(variants)) {
        try {
          const rr = await fetch(url, { headers: { ...headers, Range: 'bytes=0-64' }, signal: AbortSignal.timeout(8000) });
          entry.statuses[key] = `${rr.status}:${(rr.headers.get('content-type') || '').split(';')[0]}`;
          await rr.body?.cancel?.().catch(() => {});
        } catch (e) {
          entry.statuses[key] = `ERR:${String(e?.cause?.code || e?.name || e).slice(0, 28)}`;
        }
      }
      out.matrix.push(entry);
    }
  } catch (e) {
    out.error = String(e?.cause?.code || e?.name || e).slice(0, 60);
  }
  return out;
}

/**
 * Exact replay of the source-4 adapter against the live page, three times:
 * identical fetch headers/timeout, then the verbatim embeddedManifests +
 * vidlyCandidates logic (regexes and allowlist copied from vidly.ts). Reports
 * per-try page status and candidate count — separates "adapter code is wrong"
 * from "the page/rate-limit varies between fetches".
 */
async function vidlyResolveSim(name, watchUrl, tries = 3) {
  const UA_V = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
  const ALLOW = /^(?:img|gzip|api)\.rousav\.tech$/i;
  const out = { name, tries: [] };
  for (let i = 0; i < tries; i += 1) {
    const t0 = Date.now();
    try {
      const res = await fetch(watchUrl, {
        headers: { 'User-Agent': UA_V, Accept: 'text/html', Referer: 'https://vidly.pro/' },
        redirect: 'follow',
        signal: AbortSignal.timeout(9000),
      });
      const entry = { status: res.status, ms: Date.now() - t0 };
      if (res.ok) {
        const html = await res.text();
        // verbatim: embeddedManifests
        const found = new Set();
        for (const pattern of [/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi, /https?:\/\/[^\s"'<>\\]+?\.mpd[^\s"'<>\\]*/gi]) {
          for (const m of html.matchAll(pattern)) found.add(m[0].replace(/\\+$/, ''));
        }
        // verbatim: vidlyCandidates refusal chain
        const kept = [];
        for (const raw of found) {
          let u; try { u = new URL(raw); } catch { continue; }
          if (u.protocol !== 'https:' || u.username || u.password) continue;
          if (!ALLOW.test(u.hostname)) continue;
          if (kept.includes(u.href)) continue;
          kept.push(u.href);
        }
        entry.embedded = found.size;
        entry.kept = kept.length;
        entry.hosts = [...new Set([...found].map((s) => { try { return new URL(s).host; } catch { return '?'; } }))].slice(0, 6);
        entry.samples = kept.slice(0, 2).map((s) => s.slice(0, 120));
      }
      out.tries.push(entry);
    } catch (e) {
      out.tries.push({ error: String(e?.cause?.code || e?.name || e).slice(0, 40), ms: Date.now() - t0 });
    }
  }
  return out;
}

/**
 * End-to-end media chain for source-4: page → first allowlisted master.m3u8 →
 * first variant leaf → first segment, with the adapter's exact headers.
 * Shows precisely where the chain dies (page is known good from the census).
 */
async function vidlyMediaChain(name, watchUrl) {
  const UA_V = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
  const ALLOW = /^(?:img|gzip|api)\.rousav\.tech$/i;
  const H = { 'User-Agent': UA_V, Referer: watchUrl, Origin: 'https://vidly.pro' };
  const out = { name, steps: [] };
  const get = async (label, url, headers) => {
    const t0 = Date.now();
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(9000) });
      const text = await res.text().catch(() => '');
      const step = { label, status: res.status, ms: Date.now() - t0, ct: (res.headers.get('content-type') || '').split(';')[0], len: text.length, head: text.slice(0, 110).replace(/\s+/g, ' ') };
      out.steps.push(step);
      return { res, text };
    } catch (e) {
      out.steps.push({ label, error: String(e?.cause?.code || e?.name || e).slice(0, 40), ms: Date.now() - t0 });
      return { res: null, text: '' };
    }
  };
  try {
    const page = await get('page', watchUrl, { 'User-Agent': UA_V, Accept: 'text/html', Referer: 'https://vidly.pro/' });
    const masters = [...page.text.matchAll(/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi)]
      .map((m) => m[0].replace(/\\+$/, ''))
      .filter((u) => { try { return ALLOW.test(new URL(u).hostname); } catch { return false; } });
    out.masters = masters.length;
    if (!masters.length) return out;
    const master = await get('master', masters[0], H);
    const variantLine = master.text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#') && /\.(m3u8|mp4)(\?|$)/i.test(l));
    out.variantLine = variantLine ? variantLine.slice(0, 140) : null;
    if (!variantLine) return out;
    let variantUrl = variantLine;
    try { variantUrl = new URL(variantLine, masters[0]).href; } catch {}
    // Header matrix on the leaf itself: if one set yields segments and another
    // yields an empty/error body, the "leaf has no segment URI" class is a
    // header policy we can fix, not dead media.
    const variantSets = { ours: H, bare: { 'User-Agent': UA_V }, none: {} };
    let variant = { text: '' };
    for (const [key, headers] of Object.entries(variantSets)) {
      const r = await get(`variant-${key}`, variantUrl, headers);
      variant = r;
      if (r.res?.ok && /(^|\n)https?:\/\/|(^|\n)[^#\s]/m.test(r.text)) break;
    }
    const segLine = variant.text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#') && (/^https?:\/\//.test(l) || /\.(ts|m4s|mp4)(\?|$)/i.test(l)));
    out.segLine = segLine ? segLine.slice(0, 140) : null;
    if (!segLine) return out;
    let segUrl = segLine;
    try { segUrl = new URL(segLine, variantUrl).href; } catch {}
    await get('segment', segUrl, { ...H, Range: 'bytes=0-256' });
  } catch (e) {
    out.error = String(e?.cause?.code || e?.name || e).slice(0, 60);
  }
  return out;
}

for (const p of probes) {
  const started = Date.now();
  try {
    const res = await fetch(p.url, { headers: p.headers, redirect: 'follow', signal: AbortSignal.timeout(10000) });
    const text = await res.text().catch(() => '');
    results.push({
      name: p.name,
      status: res.status,
      ms: Date.now() - started,
      ct: (res.headers.get('content-type') || '').split(';')[0],
      len: text.length,
      head: text.slice(0, 90).replace(/\s+/g, ' '),
      finalUrl: res.url !== p.url ? res.url.slice(0, 90) : undefined,
    });
  } catch (e) {
    results.push({ name: p.name, error: String(e?.cause?.code || e?.name || e).slice(0, 60), ms: Date.now() - started });
  }
}
// Sectioned notices: one giant annotation exceeds GitHub's annotation size cap
// and silently truncates the tail (the chain probes were lost that way).
const chunked = (label, rows) => {
  for (let i = 0; i < rows.length; i += 4)
    console.log(`::notice title=${label}-${i / 4}::` + JSON.stringify(rows.slice(i, i + 4)));
};
chunked('SourceOutageCore', results);
results = [];

results.push(
  await vidlyHostScan('vidly-hostscan-fightclub', 'https://vidly.pro/watch/movie/550'),
  await vidlyHostScan('vidly-hostscan-got', 'https://vidly.pro/watch/tv/1399/1/1'),
  await vidlyHostScan('vidly-hostscan-yourname', 'https://vidly.pro/watch/movie/372058'),
  await vidlyHostScan('vidly-hostscan-dune', 'https://vidly.pro/watch/movie/693134'),
  await source1ManifestMatrix('source1-matrix-fightclub', '550', 'movie'),
  await source1ManifestMatrix('source1-matrix-got', '1399', 'tv'),
  await vidlyExtractCensus('vidly-census-fightclub', 'https://vidly.pro/watch/movie/550'),
  await vidlyExtractCensus('vidly-census-got', 'https://vidly.pro/watch/tv/1399/1/1'),
  await vidlyResolveSim('vidly-resolvesim-fightclub', 'https://vidly.pro/watch/movie/550'),
  await vidlyResolveSim('vidly-resolvesim-got', 'https://vidly.pro/watch/tv/1399/1/1'),
  await vidlyMediaChain('vidly-chain-fightclub', 'https://vidly.pro/watch/movie/550'),
  await vidlyMediaChain('vidly-chain-got', 'https://vidly.pro/watch/tv/1399/1/1'),
);
chunked('SourceOutageDeep', results);

// Source-6 replacement bench: fan-out backend yield matrix (ID-solid).
results = [];
results.push(
  await fanoutYieldMatrix('fanout-movie-550', '550', 'movie'),
  await fanoutYieldMatrix('fanout-anime-tv-119051', '119051', 'tv', 1, 1),
);
chunked('FanoutMatrix', results);

// Healthy-subset coverage of the exact titles the source-6 verify matrix
// requires (Dune movie, JJK S1E1, One Piece S1E1) — promotion is conditional
// on these having rows.
const HEALTHY5 = ['astron', 'asiacloud', 'fortress', 'primetime', 'primevids'];
results = [];
results.push(
  await fanoutYieldMatrix('fanout-healthy-dune-693134', '693134', 'movie', undefined, undefined, HEALTHY5),
  await fanoutYieldMatrix('fanout-healthy-jjk-e1', '95479', 'tv', 1, 1, HEALTHY5),
  await fanoutYieldMatrix('fanout-healthy-onepiece-e10', '37854', 'tv', 1, 10, HEALTHY5),
);
chunked('FanoutHealthy', results);

// Anime id correction (third attempt, now matching what the pool actually
// sends): provider-pool.ts requires a NUMERIC id (the `tmdb:|anilist:` composite
// is token-only and the API answers it with instant empty rows), and the harness
// carries real TMDB ids — 95479 (JJK) / 37854 (One Piece) — which is what the
// verify jobs resolve with. Probe those across ALL backends, including the
// failing OP E10, to find every row-bearer for a pool expansion.
results = [];
results.push(
  await fanoutYieldMatrix('fanout-all-jjk-e1', '95479', 'tv', 1, 1),
  await fanoutYieldMatrix('fanout-all-onepiece-e10', '37854', 'tv', 1, 10),
);
chunked('FanoutAnime', results);

// Re-trigger note: run 49950168097 (full anime sweep) was cancelled mid-flight; this push re-runs it.
