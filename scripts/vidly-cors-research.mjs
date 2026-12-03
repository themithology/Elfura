#!/usr/bin/env node
/**
 * Source 4 (vidly.pro) client-egress feasibility — GitHub Actions (real network).
 * The blocked box can't fetch the watch page server-side; going through the
 * client's IP means the *browser* does everything, which only works if the
 * upstream answers cross-origin reads. Measure:
 *   A. watch page: status + ACAO + whether it embeds manifest candidates
 *   B. media hosts (img|gzip.rousav.tech): status + ACAO on manifest + child
 *   C. Referer enforcement: same GETs with vidly referer vs our-embed referer vs none
 * Shapes only — never URLs with tokens, never bodies.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const EMBED_ORIGIN = 'https://embed.theogpiratebot.online';
const notice = (title, msg) => console.log(`::notice title=${String(title).slice(0, 200)}::${String(msg ?? '').replace(/[\r\n]+/g, ' ').slice(0, 850)}`);
const get = async (url, headers = {}, method = 'GET') => {
  try {
    const r = await fetch(url, { method, headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(12_000), redirect: 'manual' });
    const text = method === 'HEAD' ? '' : await r.text();
    return { status: r.status, acao: r.headers.get('access-control-allow-origin') ?? 'absent', ct: String(r.headers.get('content-type') || '').slice(0, 40), bytes: text.length, text, loc: String(r.headers.get('location') || '').slice(0, 60) };
  } catch (e) {
    return { status: 0, acao: 'ERR', ct: '', bytes: 0, text: '', err: String(e?.message ?? e).slice(0, 130) };
  }
};
const sig = (t) => [
  t.includes('#EXTM3U') ? 'm3u8' : '', t.includes('<MPD') ? 'mpd' : '',
  /\.m3u8/.test(t) ? 'has-m3u8-url' : '', /\.mpd/.test(t) ? 'has-mpd-url' : '',
  /eval\(function\(p,a,c,k/.test(t) ? 'packed' : '',
].filter(Boolean).join('+') || 'none';

const FILTER = process.argv[2] || '';
for (const [kind, path] of [['tv', '/watch/tv/101352/5/1'], ['tv', '/watch/tv/289517/1/1'], ['movie', '/watch/movie/372058']]) {
  if (FILTER && !path.includes(FILTER)) continue;
  const pageUrl = `https://vidly.pro${path}`;
  for (const [label, hdr] of [['vidly-ref', { Referer: 'https://vidly.pro/' }], ['embed-ref', { Referer: EMBED_ORIGIN + '/', Origin: EMBED_ORIGIN }], ['no-ref', {}]]) {
    const r = await get(pageUrl, { Accept: 'text/html', ...hdr });
    const candidates = [...new Set((r.text.match(/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi) || []).concat((r.text.match(/https?:\/\/[^\s"'<>\\]+?\.mpd[^\s"'<>\\]*/gi) || [])))].filter((u) => /rousav\.tech/i.test(u));
    notice('VidlyPage', `path=${path} via=${label} status=${r.status} acao=${r.acao} ct=${r.ct} bytes=${r.bytes} sig=${sig(r.text)} candidates=${candidates.length} loc=${r.loc || '-'} err=${r.err || 'none'}`);
    if (label === 'vidly-ref' && r.status === 200) {
      const xfo = 'x-frame-options', csp = 'content-security-policy';
      const rr = await fetch(pageUrl, { headers: { 'User-Agent': UA, Accept: 'text/html', Referer: 'https://vidly.pro/' }, signal: AbortSignal.timeout(10_000) });
      const hdr = (k) => String(rr.headers.get(k) || 'absent').slice(0, 120);
      notice('VidlyFraming', `path=${path} status=${rr.status} xfo=${hdr(xfo)} acao=${hdr('access-control-allow-origin')} csp-frame=${/frame-ancestors[^;]*/i.exec(hdr(csp))?.[0] || 'absent'}`);
    }
    if (r.status === 200 && candidates.length) {
      for (const [cl, ch] of [['vidly-ref', { Referer: pageUrl, Origin: 'https://vidly.pro' }], ['embed-ref', { Referer: EMBED_ORIGIN + '/', Origin: EMBED_ORIGIN }], ['no-ref', {}]]) {
        const mf = await get(candidates[0], { Accept: '*/*', ...ch });
        notice('VidlyManifest', `via=${cl} status=${mf.status} acao=${mf.acao} ct=${mf.ct} bytes=${mf.bytes} sig=${sig(mf.text)} err=${mf.err || 'none'}`);
        if (mf.status === 200) {
          const line = mf.text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
          const child = line ? new URL(line.trim(), candidates[0]).href : '';
          if (child && /rousav\.tech/i.test(child)) {
            const seg = await get(child, { Accept: '*/*', Range: 'bytes=0-255', ...ch }, 'GET');
            notice('VidlyChild', `via=${cl} status=${seg.status} acao=${seg.acao} ct=${seg.ct} bytes=${Math.min(seg.bytes, 256)} err=${seg.err || 'none'}`);
          }
        }
      }
    }
  }
}
console.log('::notice title=VidlyDone::mode=vidly');
