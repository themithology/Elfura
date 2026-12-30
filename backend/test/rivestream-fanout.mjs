import assert from 'node:assert/strict';
import {
  citadelCandidates,
  createCitadelAdapter,
  parseCitadelRow,
  parseRiveRow,
  providerUrl,
  providersUrl,
  riveCandidates,
  unwrapRiveWrapper,
} from '../../dist/backend/sources/citadel.js';

const NOW = 1_800_000_000_000; // fixed clock; signatures expire at NOW+3600s
const FUTURE = Math.floor(NOW / 1000) + 3600;

function signedRow(quality = '720p | Hindi', host = 'img1.fcxmb.com', path = '/hls_mps/fixture/index_266.m3u8') {
  const url = new URL(`https://${host}${path}`);
  url.searchParams.set('Expires', String(FUTURE));
  url.searchParams.set('KeyName', 'Signature');
  url.searchParams.set('Signature', 'signed_fixture_signature_1234567890==');
  return { format: 'hls', quality, url: url.href };
}

function wrapRow(inner, { quality = '1080p | Hindi', headers, path = '/m3u8' } = {}) {
  const url = new URL(`https://cors.corsflix.net${path}`);
  url.searchParams.set('url', inner);
  if (headers) url.searchParams.set('headers', JSON.stringify(headers));
  return { format: 'hls', quality, url: url.href };
}

const body = (sources) => ({ data: { sources } });

// --- unwrapRiveWrapper -------------------------------------------------------
{
  const inner = 'https://img.hscow.com/myhls/2025/2/Se7en_Hind_720p/index_287.m3u8';
  const unwrapped = unwrapRiveWrapper(wrapRow(inner, {
    headers: { Referer: 'https://up.example/', Origin: 'https://up.example', 'User-Agent': 'UA/1.0', Cookie: 'nope' },
  }).url);
  assert(unwrapped, 'wrapper decodes');
  assert.equal(unwrapped.innerUrl, inner);
  assert.equal(unwrapped.wrapperUrl.startsWith('https://cors.corsflix.net/m3u8?'), true);
  assert.equal(unwrapped.headers.Referer, 'https://up.example/');
  assert.equal(unwrapped.headers.Origin, 'https://up.example');
  assert.equal(unwrapped.headers['User-Agent'], 'UA/1.0');
  assert.equal('Cookie' in unwrapped.headers, false, 'only playback headers survive the wrapper');

  assert.equal(unwrapRiveWrapper('https://example.com/m3u8?url=' + encodeURIComponent(inner)), null, 'non-wrapper host ignored');
  assert.equal(unwrapRiveWrapper(wrapRow('http://insecure.example/x.m3u8').url), null, 'http inner rejected');
  assert.equal(unwrapRiveWrapper(wrapRow('https://localhost/x.m3u8').url), null, 'localhost inner rejected');
  assert.equal(unwrapRiveWrapper(wrapRow('https://user:pass@evil.example/x.m3u8').url), null, 'credentialed inner rejected');
  assert.equal(unwrapRiveWrapper(wrapRow('https://127.0.0.1/x.m3u8').url), null, 'loopback literal rejected');
}

// --- parseRiveRow acceptance matrix -----------------------------------------
{
  const citadel = parseRiveRow(signedRow('720p | Hindi'), 3, NOW);
  assert(citadel, 'signed citadel row kept');
  assert.equal(citadel.lang, 'hi');

  const unsignedCitadel = (() => {
    const row = signedRow();
    const u = new URL(row.url);
    u.searchParams.delete('Signature');
    u.searchParams.delete('Expires');
    u.searchParams.delete('KeyName');
    return { format: 'hls', url: u.href };
  })();
  assert.equal(parseRiveRow(unsignedCitadel, 0, NOW), null, 'unsigned citadel row still rejected');

  const wrapped = parseRiveRow(wrapRow('https://img.hscow.com/myhls/2025/2/Se7en_Hind_720p/index_287.m3u8', {
    quality: '1080p | English',
    headers: { Referer: 'https://up.example/' },
  }), 5, NOW);
  assert(wrapped, 'wrapper row kept');
  assert.equal(wrapped.candidate.url.startsWith('https://cors.corsflix.net/'), true, 'wrapper stays the playback URL');
  assert.equal(wrapped.candidate.quality, '1080p');
  assert.equal(wrapped.candidate.claimedAudioLang, 'en');
  assert.equal(wrapped.candidate.headers.Referer, 'https://up.example/', 'carried header overrides the default');

  const direct = parseRiveRow({ format: 'hls', quality: 'dcloud', url: 'https://cdn2.ngcloud.app/movie/x/master.m3u8' }, 7, NOW);
  assert(direct, 'direct non-citadel https HLS row kept (primevids shape)');
  assert.equal(direct.candidate.quality, 'auto', 'no height in the label stays auto');

  assert.equal(parseRiveRow({ format: 'mp4', quality: '1080p', url: 'https://cors.corsflix.net/proxy?url=https%3A%2F%2Fcdn.example%2Fx.mp4' }, 0, NOW), null, 'mp4 rows stay rejected');
  assert.equal(parseRiveRow({ format: 'hls', isEmbed: true, url: 'https://cdn2.ngcloud.app/x.m3u8' }, 0, NOW), null, 'embed rows stay rejected');
  assert.equal(parseRiveRow({ format: 'hls', url: 'https://cdn2.ngcloud.app/x.mp4' }, 0, NOW), null, 'mp4 path rejected even with hls format');
  assert.equal(parseRiveRow({ format: 'hls', url: 'http://cdn2.ngcloud.app/x.m3u8' }, 0, NOW), null, 'plain http rejected');

  // legacy export still enforces citadel-only rules
  assert.equal(parseCitadelRow(wrapRow('https://img.hscow.com/myhls/a/index_1.m3u8'), 0, NOW), null, 'parseCitadelRow stays citadel-host-only');
  assert(parseCitadelRow(signedRow(), 0, NOW), 'parseCitadelRow keeps signed citadel rows');
}

// --- legacy single-body contract --------------------------------------------
{
  const legacy = citadelCandidates(body([signedRow('720p Hindi')]), NOW);
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].claimedAudioLang, 'hi');
  assert.equal(citadelCandidates(null).length, 0);
  assert.equal(citadelCandidates({ data: {} }).length, 0);
}

// --- riveCandidates merge: citadel-first ranks, cross-backend grouping -------
{
  const citadelBody = body([signedRow('720p | Hindi', 'img1.hscow.com', '/hls/2026/1/Inception_720p/index_100.m3u8')]);
  const fortressBody = body([
    wrapRow('https://img.hscow.com/myhls/2025/2/Other_Hindi_720p/index_287.m3u8', { quality: '1080p | Hindi' }),
    wrapRow('https://img.hscow.com/myhls/2025/2/Other_Hindi_720p/index_287.m3u8', { quality: '1080p | English' }),
  ]);
  const merged = riveCandidates([{ body: citadelBody }, { body: fortressBody }], NOW);
  assert.equal(merged.length, 2, 'same-inner wrapper rows coalesce; citadel row stays separate');
  assert.ok(merged[0].rank < merged[1].rank, 'citadel candidates rank ahead of fan-out rows');
  assert.equal(merged[0].claimedAudioLang, 'hi');
  const grouped = merged[1];
  assert.equal(grouped.claimedAudioLang, undefined, 'conflicting wrapper labels are not a single claim');
  assert.deepEqual(grouped.claimedAudioLangs, ['hi', 'en']);
  assert.equal(riveCandidates([]).length, 0);
}

// --- provider URL construction ----------------------------------------------
{
  const base = 'https://api.fixture.test/api/provider';
  const citadelUrl = providerUrl({ tmdbId: '807', type: 'movie' }, 'citadel', base);
  assert(citadelUrl.includes('provider=citadel'));
  assert(citadelUrl.includes('cb='), 'citadel keeps the time-bucketed cache buster');
  const primevidsUrl = providerUrl({ tmdbId: '1396', type: 'tv', season: 1, episode: 1 }, 'primevids', base);
  assert(primevidsUrl.includes('season=1'));
  assert(primevidsUrl.includes('episode=1'));
  assert(primevidsUrl.includes('cb='), 'primevids measured with cb');
  const astronUrl = providerUrl({ tmdbId: '807', type: 'movie' }, 'astron', base);
  assert(!astronUrl.includes('cb='), 'cb only where measured');
  assert.equal(providerUrl({ tmdbId: 'nope', type: 'movie' }, 'citadel', base), null);
  assert.equal(providerUrl({ tmdbId: '807', type: 'movie' }, '../evil', base), null);
  assert.equal(providersUrl(base), 'https://api.fixture.test/api/providers');
}

// --- adapter: pinned lane behaves like the legacy single request -------------
{
  const calls = [];
  const adapter = createCitadelAdapter({
    apiBase: 'https://pin.fixture.test/api/provider',
    providers: ['citadel'],
    fetchImpl: async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/api/providers')) return Response.json({ data: ['citadel', 'fortress'] });
      if (url.includes('provider=citadel')) return Response.json(body([signedRow()]));
      return new Response('', { status: 404 });
    },
  });
  const resolved = await adapter.resolve({ type: 'movie', tmdbId: '807', signal: AbortSignal.timeout(2000) });
  assert.equal(resolved.candidates.length, 1);
  assert.equal(calls.length, 1, 'a pinned lane makes exactly one request — no discovery, no fan-out');
  assert.ok(calls[0].includes('provider=citadel'));
}

// --- adapter: discovery + static fan-out merge, cb discipline, resilience ----
{
  const calls = [];
  const fetchImpl = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/api/providers')) return Response.json({ data: ['citadel', 'zzfixture'] });
    if (url.includes('provider=citadel')) return Response.json(body([signedRow('720p | Hindi')]));
    if (url.includes('provider=zzfixture')) return Response.json(body([wrapRow('https://media.vumeto.live/tv/master.m3u8', { quality: '1080p | English' })]));
    if (url.includes('provider=fortress')) return Response.json(body([wrapRow('https://img.hscow.com/myhls/2025/2/Fortress/index_1.m3u8', { quality: '480p | Hindi' })]));
    return new Response('', { status: 404 });
  };
  const adapter = createCitadelAdapter({ apiBase: 'https://fan.fixture.test/api/provider', fetchImpl });
  const resolved = await adapter.resolve({ type: 'tv', tmdbId: '1396', season: 1, episode: 1, signal: AbortSignal.timeout(3000) });

  const urls = resolved.candidates.map(candidate => candidate.url);
  assert.equal(resolved.candidates.length, 3, 'citadel + static fortress + discovered zzfixture all merge');
  assert.ok(urls[0].includes('fcxmb') || urls[0].includes('hscow'), `citadel ranks first, got ${urls[0]}`);
  assert.ok(resolved.candidates[1].rank < resolved.candidates[2].rank, 'fan-out rows keep discovery order behind citadel');
  assert.equal(resolved.candidates[1].claimedAudioLang, 'hi');
  assert.equal(resolved.candidates[2].claimedAudioLang, 'en');

  const citadelCall = calls.find(url => url.includes('provider=citadel'));
  assert.ok(citadelCall.includes('cb='), 'citadel request carries cb');
  const primevidsCall = calls.find(url => url.includes('provider=primevids'));
  assert.ok(primevidsCall && primevidsCall.includes('cb='), 'primevids request carries cb');
  const astronCall = calls.find(url => url.includes('provider=astron'));
  assert.ok(astronCall && !astronCall.includes('cb='), 'other backends do not');
  assert.ok(calls.some(url => url.includes('provider=zzfixture')), 'discovered backends beyond the static list are fired');
  assert.ok(calls.filter(url => url.includes('/api/providers')).length >= 1, 'discovery asked once');
}

// --- adapter: a dead front door still serves the static wave ------------------
{
  const calls = [];
  const fetchImpl = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/api/providers')) return new Response('', { status: 500 });
    if (url.includes('provider=citadel')) return new Response('', { status: 500 });
    if (url.includes('provider=fortress')) return Response.json(body([wrapRow('https://media.vumeto.live/tv/master.m3u8')]));
    return new Response('', { status: 404 });
  };
  const adapter = createCitadelAdapter({ apiBase: 'https://deadfront.fixture.test/api/provider', fetchImpl });
  const resolved = await adapter.resolve({ type: 'movie', tmdbId: '550', signal: AbortSignal.timeout(3000) });
  assert.equal(resolved.candidates.length, 1, 'static fan-out answers when discovery and citadel are down');
  assert.ok(resolved.candidates[0].url.includes('cors.corsflix.net'));
}

// --- adapter: a hanging backend cannot blow the join window -------------------
{
  let releaseHanging;
  const hanging = new Promise(resolve => { releaseHanging = resolve; });
  const fetchImpl = async (input) => {
    const url = String(input);
    if (url.includes('/api/providers')) return Response.json({ data: ['citadel', 'slowpoke'] });
    if (url.includes('provider=citadel')) return Response.json(body([signedRow()]));
    if (url.includes('provider=slowpoke')) {
      await hanging;
      return Response.json(body([wrapRow('https://media.vumeto.live/late/master.m3u8')]));
    }
    return new Response('', { status: 404 });
  };
  const adapter = createCitadelAdapter({ apiBase: 'https://join.fixture.test/api/provider', fetchImpl });
  const startedAt = Date.now();
  const resolved = await adapter.resolve({ type: 'movie', tmdbId: '272', signal: AbortSignal.timeout(3000) });
  const elapsed = Date.now() - startedAt;
  assert.equal(resolved.candidates.length, 1, 'settled rows return without the hanger');
  assert.ok(elapsed < 1800, `join window bounds the wait (took ${elapsed}ms)`);
  releaseHanging();
  await new Promise(resolve => setTimeout(resolve, 20));
}

console.log('rivestream fan-out: all assertions passed');
