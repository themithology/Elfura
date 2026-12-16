// Live outage research: hit each suspect source endpoint directly (plain fetch,
// no relay, no restricted stack) and report status/size/head so the404 class
// failures can be attributed to upstream vs our fetch path. One annotation.
const UA = 'Mozilla/5.0 (Windows NT10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const REF_ONLINE = 'https://embed.theogpiratebot.online/';
const REF_TO = 'https://embed.theogpiratebot.to/';

const probes = [
  // source-6 VidSync: current adapter paths and plausible rotations
  { name: 'vidsync-v5-movie-dune', url: 'https://r2.vidsync.pro/v5/movie/693134/1_1.json', headers: { 'User-Agent': UA, Referer: REF_ONLINE } },
  { name: 'vidsync-v5-movie-noref', url: 'https://r2.vidsync.pro/v5/movie/693134/1_1.json', headers: { 'User-Agent': UA } },
  { name: 'vidsync-v5-movie-ref-to', url: 'https://r2.vidsync.pro/v5/movie/693134/1_1.json', headers: { 'User-Agent': UA, Referer: REF_TO } },
  { name: 'vidsync-v5-tv-119051', url: 'https://r2.vidsync.pro/v5/tv/119051/1_1.json', headers: { 'User-Agent': UA, Referer: REF_ONLINE } },
  { name: 'vidsync-v5-anime-21', url: 'https://r2.vidsync.pro/v5/anime/21/1_1.json', headers: { 'User-Agent': UA, Referer: REF_ONLINE } },
  { name: 'vidsync-v4-movie', url: 'https://r2.vidsync.pro/v4/movie/693134/1_1.json', headers: { 'User-Agent': UA, Referer: REF_ONLINE } },
  { name: 'vidsync-v6-movie', url: 'https://r2.vidsync.pro/v6/movie/693134/1_1.json', headers: { 'User-Agent': UA, Referer: REF_ONLINE } },
  { name: 'vidsync-r2-root', url: 'https://r2.vidsync.pro/', headers: { 'User-Agent': UA } },
  { name: 'vidsync-site-root', url: 'https://vidsync.xyz/', headers: { 'User-Agent': UA } },
  { name: 'vidsync-site-v5-movie', url: 'https://vidsync.xyz/v5/movie/693134/1_1.json', headers: { 'User-Agent': UA, Referer: REF_ONLINE } },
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

const results = [];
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
console.log('::notice title=SourceOutageResearch::' + JSON.stringify(results));
