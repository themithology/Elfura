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
