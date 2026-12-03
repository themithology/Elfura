#!/usr/bin/env node
/**
 * Source 2 bypass/mining research — GitHub Actions only (real network).
 * Uses the wreq-js TLS-impersonation client (the same stack Source 5 uses to
 * beat its catalogue's TLS fingerprint checks) to see whether the 403'd hosts
 * answer a real-browser fingerprint. Also mines the two unmatched watch-page
 * fronts: Cineverse id-ful paths and the GD mirror outbound list.
 * Prints statuses/shapes/hosts only — never raw bodies, tokens, or media URLs.
 */
const argv = process.argv.slice(2);
const MODE = argv[0] || 'all';
const FILTER = (argv[1] || '').trim(); // substring filter on the case path, e.g. tv/289517
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const notice = (title, msg) => console.log(`::notice title=${String(title).slice(0, 200)}::${String(msg ?? '').replace(/[\r\n]+/g, ' ').slice(0, 850)}`);

const wreq = await import('wreq-js').catch(() => null);
const wreqFetch = typeof wreq?.fetch === 'function' ? wreq.fetch : null;
const browserGet = async (url, opts = {}) => {
  if (!wreqFetch) return { ok: false, status: 0, err: 'wreq-js unavailable', text: '' };
  try {
    const r = await wreqFetch(url, {
      browser: 'chrome_149',
      os: 'windows',
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9', ...(opts.headers || {}) },
      timeout: 12_000,
      redirect: 'follow',
      ...(opts.method ? { method: opts.method } : {}),
      ...(opts.body ? { body: opts.body } : {}),
    });
    const text = await r.text();
    return { ok: r.ok, status: r.status, ct: r.headers?.get?.('content-type') || '', text };
  } catch (e) {
    return { ok: false, status: 0, err: String(e?.message ?? e).slice(0, 160), text: '' };
  }
};
const plainGet = async (url) => {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10_000), redirect: 'follow' });
    const text = await r.text();
    return { ok: r.ok, status: r.status, ct: String(r.headers.get('content-type') || ''), text };
  } catch (e) {
    return { ok: false, status: 0, err: String(e?.message ?? e).slice(0, 160), text: '' };
  }
};
const hp = (u) => { try { const p = new URL(u); return p.host + p.pathname; } catch { return String(u).slice(0, 90); } };
const sig = (t) => [
  t.includes('.m3u8') ? 'm3u8' : '', t.includes('.mp4') ? 'mp4' : '',
  /eval\(function\(p,a,c,k/.test(t) ? 'packed' : '',
  /embedMeta|orionStreams/.test(t) ? 'vidrift-meta' : '',
  /Next-Action|challengeSeed/.test(t) ? 'nexus-pow' : '',
  /sources|file\s*:/i.test(t) ? 'sources' : '',
  /unseal|decrypt|aes-|xor/i.test(t) ? 'crypto' : '',
].filter(Boolean).join('+') || 'none';
const hostsOf = (t, cap = 12) => {
  const set = new Set();
  const re = /https?:\/\/([a-z0-9.-]+)/gi;
  let m;
  while ((m = re.exec(t)) && set.size < cap) set.add(m[1].toLowerCase());
  return [...set].join(',');
};

if (MODE === 'nexus' || MODE === 'all') {
  for (const p of [['movie', '372058'], ['tv', '101352/5/1'], ['tv', '289517/1/1']]) {
    const [kind, id] = p;
    const page = kind === 'movie' ? `https://www.moviesnexus.fun/movie/${id}` : `https://www.moviesnexus.fun/tv/${id}`;
    const g = await browserGet(page);
    notice('NexusGet', `path=${page.replace('https://www.moviesnexus.fun', '')} status=${g.status} ct=${String(g.ct || '').slice(0, 40)} bytes=${String(g.text || '').length} sig=${g.err ? 'ERR:' + g.err : sig(g.text)} hosts=${hostsOf(g.text)}`);
  }
}

if (MODE === 'vidrift' || MODE === 'all') {
  for (const p of ['embed/movie/372058', 'embed/tv/101352/5/1', 'embed/tv/289517/1/1']) {
    const u = `https://embed.vidrift.net/${p}`;
    const g = await browserGet(u);
    notice('VidriftGet', `path=/${p} status=${g.status} ct=${String(g.ct || '').slice(0, 40)} bytes=${String(g.text || '').length} sig=${g.err ? 'ERR:' + g.err : sig(g.text)} hosts=${hostsOf(g.text)}`);
  }
}

if (MODE === 'cineverse' || MODE === 'all') {
  const variants = [
    'https://rozgarlelo.modiplay.xyz/embed/tmdb/tv/101352/5/1',
    'https://rozgarlelo.modiplay.xyz/embed/tmdb/tv/101352/1/1',
    'https://rozgarlelo.modiplay.xyz/embed/tmdb/movie/372058',
    'https://rozgarlelo.modiplay.xyz/embed/tmdb/tv/289517/1/1',
  ];
  for (const u of variants) {
    for (const [via, get] of [['wreq', browserGet], ['plain', plainGet]]) {
      const g = await get(u);
      notice('CineverseTry', `path=${new URL(u).pathname} via=${via} status=${g.status} ct=${String(g.ct || '').slice(0, 30)} bytes=${String(g.text || '').length} sig=${g.err ? 'ERR:' + g.err : sig(g.text)} hosts=${hostsOf(g.text)}`);
    }
  }
}

if (MODE === 'gdmirror' || MODE === 'all') {
  for (const p of ['embed/tv/101352/5/1', 'embed/tv/289517/1/1', 'embed/movie/tt5311514']) {
    const u = `https://streams.iqsmartgames.com/${p}`;
    const g = await plainGet(u);
    if (g.err) { notice('GDMirror', `path=/${p} ERR=${g.err}`); continue; }
    // Full outbound URLs from the page (ids live in the path). Log host+path only.
    const raw = g.text.match(/https?:\/\/[^\s"'<>\\)]+/g) || [];
    const uniq = [...new Set(raw)];
    const reuse = [];
    const fresh = new Map();
    for (const x of uniq) {
      const h = hp(x);
      if (/vidout\.pages\.dev|vidbolt\.xyz|embed\.vidrift\.net|moviesnexus\.fun/.test(h)) reuse.push(h);
      else { const host = h.split('/')[0]; if (!fresh.has(host)) fresh.set(host, h); }
    }
    notice('GDMirror', `path=/${p} status=${g.status} bytes=${g.text.length} urls=${uniq.length} reuse=${reuse.slice(0, 6).join(' | ') || 'none'}`);
    if (fresh.size) notice('GDMirrorNew', `path=/${p} ${[...fresh.values()].slice(0, 12).join(' | ')}`);
    // Probe the reuse candidates and up to 6 new families — status/shape only.
    for (const x of [...reuse, ...[...fresh.values()]].slice(0, 8)) {
      const g2 = await browserGet(x.startsWith('http') ? x : `https://${x}`);
      notice('GDProbe', `target=${hp(x)} status=${g2.status} ct=${String(g2.ct || '').slice(0, 30)} bytes=${String(g2.text || '').length} sig=${g2.err ? 'ERR:' + g2.err : sig(g2.text)} hosts=${hostsOf(g2.text, 8)}`);
    }
  }
}
console.log('::notice title=BypassDone::mode=' + MODE);

if (MODE === 'vidriftflow' || MODE === 'allflow') {
  for (const [kind, id] of [['movie', '372058'], ['tv', '101352/5/1'], ['tv', '289517/1/1']]) {
    const path2 = kind === 'movie' ? `embed/movie/${id}` : `embed/tv/${id}`;
    if (FILTER && !path2.includes(FILTER)) continue;
    const pagePath = path2;
    const u = `https://embed.vidrift.net/${pagePath}`;
    const g = await browserGet(u);
    if (g.err || g.status !== 200) { notice('VidriftFlow', `path=/${pagePath} page-status=${g.status} err=${g.err || 'none'}`); continue; }
    const i = g.text.indexOf('var embedMeta =');
    let em = null;
    if (i >= 0) {
      const open = g.text.indexOf('{', i);
      let depth = 0, end = -1, inStr = false;
      for (let j = open; j < g.text.length; j++) {
        const ch = g.text[j];
        if (inStr) { if (ch === '\\') j++; else if (ch === '"') inStr = false; }
        else if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) { end = j; break; }
      }
      try { em = JSON.parse(g.text.slice(open, end + 1)); } catch { em = null; }
    }
    if (!em) { notice('VidriftFlow', `path=/${pagePath} embedMeta=missing`); continue; }
    const orion = Array.isArray(em.orionStreams) ? em.orionStreams.length : 0;
    notice('VidriftFlow', `path=/${pagePath} embedMeta=ok orionStreams=${orion} token=${em.playbackToken ? 'yes' : 'no'} parent=${em.parent ? 'yes' : 'no'}`);
    const apiPath = kind === 'movie' ? `movie/${id}` : `tv/${id}`;
    for (const provider of ['orion', 'animedub', 'anime', 'vela']) {
      const q = `?token=${encodeURIComponent(em.playbackToken || '')}&provider=${provider}&parent=${encodeURIComponent(em.parent || '')}`;
      const r = await browserGet(`https://embed.vidrift.net/api/source/${apiPath}${q}`, { headers: { Referer: u } });
      let count = -1, types = '';
      try { const d = JSON.parse(r.text || '{}'); count = Array.isArray(d.streams) ? d.streams.length : 0; types = count > 0 ? [...new Set(d.streams.map((s) => s.type || 'hls'))].join(',') : ''; } catch { count = -1; types = 'non-json'; }
      notice('VidriftSource', `path=/${pagePath} provider=${provider} status=${r.status} streams=${count} types=${types}`);
    }
  }
}

if (MODE === 'vidoutflow' || MODE === 'allflow') {
  for (const p of ['movie/tt5311514', 'movie/tt27048587', 'tv/101352/s5/e1', 'tv/101352/s1/e1', 'tv/289517/s1/e1']) {
    for (const [via, get] of [['wreq', browserGet], ['plain', plainGet]]) {
      const g = await get(`https://vidout.pages.dev/${p}`);
      if (g.err || g.status !== 200) { notice('VidoutFlow', `path=/${p} via=${via} status=${g.status} err=${g.err || 'none'}`); continue; }
      const linksPacked = /links\s*=\s*\{/.test(g.text) ? 'links=' : '';
      const evalPack = /eval\(function\(p,a,c,k/.test(g.text) ? 'evalpacked' : '';
      const mp4s = (g.text.match(/\.mp4/g) || []).length;
      const m3u8s = (g.text.match(/\.m3u8/g) || []).length;
      const github = g.text.includes('raw.githubusercontent.com') ? 'github-db' : '';
      notice('VidoutFlow', `path=/${p} via=${via} status=${g.status} bytes=${g.text.length} m3u8=${m3u8s} mp4=${mp4s} ${linksPacked} ${evalPack} ${github} hosts=${hostsOf(g.text, 8)}`);
    }
  }
}

// playdrive.vip — the player front HubCloud links to. Same family as Vidrift
// (pages carry embedMeta). Probe the embed flow exactly like Vidrift: page,
// embedMeta parse, /api/source across providers. Statuses and counts only.
if (MODE === 'playdrive' || MODE === 'allflow') {
  const createSession = wreq?.createSession;
  const targets = [
    ['tv', 's-01/ep-01', 'series'],
    ['tv', 's-05/ep-01', 'series'],
    ['movie', '', 'movie'],
  ];
  const pageOf = (path) => `https://playdrive.vip/${path}`;
  for (const [kind, tail, dir] of targets) {
    const ids = kind === 'tv'
      ? [['tt12004706', 'panchayat'], ['289517', 'deadend-tmdb']]
      : [['tt5311514', 'yourname'], ['tt27048587', 'panchayat-movie']];
    for (const [id, label] of ids) {
      const path = kind === 'tv'
        ? (id.startsWith('tt') ? `series/${id}/${tail}` : `series/tmdb-tv-${id}/${tail.replace('s-0', 's-')}`)
        : `movie/${id}`;
      const u = pageOf(path);
      if (!createSession) { notice('Playdrive', `path=/${path} ERR wreq unavailable`); continue; }
      const session = await createSession({ browser: 'chrome_149', os: 'windows', defaultHeaders: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' } });
      try {
        const r = await session.fetch(u, { headers: { Referer: 'https://hdplay4u.tv/' } });
        const text = await r.text();
        const i = text.indexOf('var embedMeta =');
        let em = null;
        if (i >= 0) {
          const open = text.indexOf('{', i);
          let depth = 0, end = -1, inStr = false;
          for (let j = open; j < text.length; j++) {
            const ch = text[j];
            if (inStr) { if (ch === '\\') j++; else if (ch === '"') inStr = false; }
            else if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}' && --depth === 0) { end = j; break; }
          }
          try { em = JSON.parse(text.slice(open, end + 1)); } catch { em = null; }
        }
        const orion = Array.isArray(em?.orionStreams) ? em.orionStreams.length : -1;
        notice('Playdrive', `label=${label} path=/${path.split('?')[0]} status=${r.status} bytes=${text.length} sig=${sig(text)} orionStreams=${orion} token=${em?.playbackToken ? 'yes' : 'no'} hosts=${hostsOf(text, 8)}`);
        if (em?.playbackToken) {
          const apiPath = kind === 'tv' ? (path.includes('tt12004706') ? `tv/101352/5/1` : `tv/289517/1/1`) : `movie/372058`;
          for (const provider of ['orion', 'vela', 'anime', 'animedub']) {
            const q = `?token=${encodeURIComponent(em.playbackToken)}&provider=${provider}&parent=${encodeURIComponent(em.parent || '')}`;
            try {
              const rr = await session.fetch(`https://playdrive.vip/api/source/${apiPath}${q}`, { headers: { Referer: u } });
              const t = await rr.text();
              let count = -1;
              try { const d = JSON.parse(t || '{}'); count = Array.isArray(d.streams) ? d.streams.length : 0; } catch {}
              notice('PlaydriveSource', `label=${label} provider=${provider} status=${rr.status} streams=${count} bytes=${t.length}`);
            } catch (e) {
              notice('PlaydriveSource', `label=${label} provider=${provider} ERR=${String(e?.message ?? e).slice(0, 100)}`);
            }
          }
        }
      } catch (e) {
        notice('Playdrive', `label=${label} ERR=${String(e?.message ?? e).slice(0, 130)}`);
      } finally {
        try { await session.close(); } catch {}
      }
    }
  }
}

if (MODE === 'vidriftsession' || MODE === 'allflow') {
  const createSession = wreq?.createSession;
  if (!createSession) { console.log('::notice title=VidriftSession::ERR wreq createSession unavailable'); }
  else {
    for (const [kind, id] of [['movie', '372058'], ['tv', '101352/5/1'], ['tv', '289517/1/1']]) {
      const pagePath = kind === 'movie' ? `embed/movie/${id}` : `embed/tv/${id}`;
      const u = `https://embed.vidrift.net/${pagePath}`;
      const session = await createSession({ browser: 'chrome_149', os: 'windows', defaultHeaders: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' } });
      try {
        const r = await session.fetch(u);
        const text = await r.text();
        const cookies = session.getAllCookies().map((c) => c.name).join(',') || 'none';
        // reuse the embedMeta parser
        const i = text.indexOf('var embedMeta =');
        let em = null;
        if (i >= 0) {
          const open = text.indexOf('{', i);
          let depth = 0, end = -1, inStr = false;
          for (let j = open; j < text.length; j++) {
            const ch = text[j];
            if (inStr) { if (ch === '\\') j++; else if (ch === '"') inStr = false; }
            else if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}' && --depth === 0) { end = j; break; }
          }
          try { em = JSON.parse(text.slice(open, end + 1)); } catch { em = null; }
        }
        const orion = Array.isArray(em?.orionStreams) ? em.orionStreams.length : -1;
        notice('VidriftSession', `path=/${pagePath} page-status=${r.status} cookies=${cookies} orionStreams=${orion} token=${em?.playbackToken ? 'yes' : 'no'}`);
        const apiPath = kind === 'movie' ? `movie/${id}` : `tv/${id}`;
        for (const provider of ['orion', 'animedub', 'anime', 'vela']) {
          const q = `?token=${encodeURIComponent(em?.playbackToken || '')}&provider=${provider}&parent=${encodeURIComponent(em?.parent || '')}`;
          try {
            const rr = await session.fetch(`https://embed.vidrift.net/api/source/${apiPath}${q}`, { headers: { Referer: u } });
            const t = await rr.text();
            let count = -1, types = '';
            try { const d = JSON.parse(t || '{}'); count = Array.isArray(d.streams) ? d.streams.length : 0; types = count > 0 ? [...new Set(d.streams.map((s) => s.type || 'hls'))].join(',') : ''; } catch { types = 'non-json'; }
            const keyword = ['forbidden', 'blocked', 'expired', 'token', 'rate', 'challenge', 'denied'].find((k) => new RegExp(k, 'i').test(t)) || 'none';
            notice('VidriftSessionSource', `path=/${pagePath} provider=${provider} status=${rr.status} streams=${count} types=${types} bytes=${t.length} kw=${keyword}`);
          } catch (e) {
            notice('VidriftSessionSource', `path=/${pagePath} provider=${provider} ERR=${String(e?.message ?? e).slice(0, 120)}`);
          }
        }
      } catch (e) {
        notice('VidriftSession', `path=/${pagePath} ERR=${String(e?.message ?? e).slice(0, 150)}`);
      } finally {
        try { await session.close(); } catch {}
      }
    }
  }
}

if (MODE === 'hubcloud' || MODE === 'allflow') {
  for (const u of ['https://hdplay4u.tv/watch/tt5311514', 'https://hdplay4u.tv/watch/tt27048587', 'https://hdplay4u.tv/movie/tt5311514', 'https://hdplay4u.tv/watch/tmdb-movie-372058', 'https://hdplay4u.tv/series/tmdb-tv-101352/s-1/ep-1', 'https://hdplay4u.tv/series/tmdb-tv-289517/s-1/ep-1']) {
    if (FILTER && !u.includes(FILTER)) continue;
    for (const [via, get] of [['wreq', browserGet], ['plain', plainGet]]) {
      const g = await get(u, { headers: { Referer: 'https://m1.multimovies.courses/' } });
      if (g.err || g.status !== 200) { notice('HubCloud', `path=${new URL(u).pathname} via=${via} status=${g.status} err=${g.err || 'none'}`); continue; }
      const links = [...g.text.matchAll(/https?:\/\/[^\s"'<>\\)]+/g)].map((m) => m[0]);
      const uniq = [...new Set(links)];
      const external = uniq.filter((x) => !/hdplay4u\.tv|google|cloudflare|jsdelivr|githubusercontent|w3\.org|schema\.org|rankmath|wordpress|s\.w\.org|wp\.com/.test(x));
      notice('HubCloud', `path=${new URL(u).pathname} via=${via} status=${g.status} bytes=${g.text.length} sig=${sig(g.text)} uniq-uls=${uniq.length}`);
      if (external.length) notice('HubCloudLinks', `path=${new URL(u).pathname} via=${via} ${external.slice(0, 14).map((x) => hp(x)).join(' | ')}`);
    }
  }
}

if (MODE === 'insertunit' || MODE === 'allflow') {
  for (const u of ['https://api.insertunit.ws/embed/imdb/tt5311514', 'https://api.insertunit.ws/embed/imdb/tt27048587']) {
    for (const [via, get] of [
      ['wreq', browserGet],
      ['plain', plainGet],
    ]) {
      const g = await get(u, { headers: { Referer: 'https://streams.iqsmartgames.com/', Origin: 'https://streams.iqsmartgames.com' } });
      if (g.err) { notice('InsertUnit', `path=${new URL(u).pathname} via=${via} ERR=${g.err}`); continue; }
      let shape = 'text';
      try {
        const d = JSON.parse(g.text);
        shape = `json keys=${Object.keys(d).slice(0, 12).join(',')}`;
        if (Array.isArray(d.sources)) shape += ` sources=${d.sources.length}`;
        if (Array.isArray(d.streams)) shape += ` streams=${d.streams.length}`;
        if (d.file) shape += ' file=yes';
        if (d.url) shape += ' url=yes';
      } catch { shape = `text sig=${sig(g.text)}`; }
      notice('InsertUnit', `path=${new URL(u).pathname} via=${via} status=${g.status} ct=${String(g.ct || '').slice(0, 40)} bytes=${g.text.length} ${shape} hosts=${hostsOf(g.text, 8)}`);
    }
  }
  // The media host itself: is it a direct MP4/HLS endpoint?
  for (const u of ['https://ov.bulandagothics.com/ro1EUGz3M3Da3YZD/18876']) {
    for (const [via, get] of [
      ['wreq', browserGet],
      ['plain', plainGet],
    ]) {
      try {
        const ctrl = AbortSignal.timeout(12_000);
        const init = { headers: { Referer: 'https://streams.iqsmartgames.com/', Range: 'bytes=0-255' }, signal: ctrl, redirect: 'manual' };
        const r = await fetch(u, init);
        const buf = new Uint8Array(await r.arrayBuffer());
        const head = Buffer.from(buf.subarray(0, 32)).toString('latin1');
        const magic = head.includes('ftyp') ? 'mp4-ftyp' : buf[0] === 0x47 ? 'mpegts' : head.includes('#EXTM3U') ? 'm3u8' : 'other';
        notice('OvHost', `via=plain status=${r.status} ct=${String(r.headers.get('content-type') || '').slice(0, 40)} bytes=${buf.length} magic=${magic}`);
      } catch (e) {
        notice('OvHost', `via=plain ERR=${String(e?.message ?? e).slice(0, 130)}`);
      }
    }
  }
}
