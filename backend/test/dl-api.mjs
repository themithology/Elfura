import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createDefaultDlSources, createDlApi } from '../../dist/backend/dl/index.js';
import { createFourKHdHubSource, fourkhdhubInternals } from '../../dist/backend/dl/providers/fourkhdhub.js';
import { createDramachiSource } from '../../dist/backend/dl/providers/dramachi.js';
import { createHdhub4uSource, hdhub4uInternals } from '../../dist/backend/dl/providers/hdhub4u.js';
import { createMoviesDriveSource, moviesDriveInternals } from '../../dist/backend/dl/providers/moviesdrive.js';
import { createBackendServer } from '../../dist/backend/index.js';

assert.deepEqual(createDefaultDlSources().map(({ id }) => id), ['4khdhub', 'dramachi', 'moviesdrive', 'hdhub4u']);

const query = { type: 'movie', tmdbId: '123', season: undefined, episode: undefined };
const metadata = { title: 'Example Film', originalTitle: 'Example Film', year: '2020', imdbId: 'tt1234567' };

// 4KHDHub fixture: only exact-title/year matches and direct MKV file links pass.
const mkvRangeResponse = (filename = '') => new Response(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), {
  status: 206, headers: { 'content-range': 'bytes 0-3/100', 'content-type': 'video/x-matroska', ...(filename ? { 'content-disposition': `attachment; filename=${filename}` } : {}) },
});
const fourkFetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === 'cdn.example' && init.headers?.range === 'bytes=0-3') return mkvRangeResponse();
  if (url.searchParams.has('s')) return new Response(`
    <a class="movie-card" href="/movie/example-film-2020/"><span class="movie-card-title">Example Film</span><span class="movie-card-meta">2020 · Movie</span></a>
    <a class="movie-card" href="/movie/example-film-2018/"><span class="movie-card-title">Example Film</span><span class="movie-card-meta">2018 · Movie</span></a>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  return new Response(`<div class="download-item"><div class="file-title">Example Film 2020 1080p BluRay.mkv</div><div class="details"><span class="badge-size">1.4 GB</span><a href="https://cdn.example/files/example-1080.mkv">Download</a></div></div>
    <div class="download-item"><div class="file-title">Example Film 2020 2160p BluRay.mkv</div><div class="details"><a href="https://hubcloud.example/drive/abc">Resolver</a></div></div>
    <div class="download-item"><div class="file-title">Example Film 2020 720p.mp4</div><div class="details"><a href="https://cdn.example/files/example.mp4">Download</a></div></div>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
};
const fourk = createFourKHdHubSource({ baseUrl: 'https://4khdhub.test/', fetchImpl: fourkFetch });
const fourkResults = await fourk.resolve(query, metadata);
assert.equal(fourkResults.length, 1);
assert.equal(fourkResults[0].name, 'Example Film 2020 1080p BluRay.mkv');
assert.equal(fourkResults[0].quality, '1080p');
assert.equal(fourkResults[0].size, '1.4 GB');
assert.equal(fourkResults[0].downloadUrl, 'https://cdn.example/files/example-1080.mkv');

// The live site currently redirects from .one to .lol; follow only this
// explicitly allowlisted provider-domain transition, not arbitrary hosts.
const redirectFetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === 'cdn.example' && init.headers?.range === 'bytes=0-3') return mkvRangeResponse();
  if (url.hostname === '4khdhub.one') return new Response(null, { status: 301, headers: { location: `https://4khdhub.lol/${url.search}` } });
  if (url.searchParams.has('s')) return new Response(`<a class="movie-card" href="/movie/example-film-2020/"><span class="movie-card-title">Example Film</span><span class="movie-card-meta">2020 · Movie</span></a>`, { headers: { 'content-type': 'text/html' } });
  return new Response(`<div class="download-item"><div class="file-title">Example Film 2020 1080p BluRay.mkv</div><div><a href="https://cdn.example/files/example-1080.mkv">Download</a></div></div>`, { headers: { 'content-type': 'text/html' } });
};
const redirectSource = createFourKHdHubSource({ baseUrl: 'https://4khdhub.one/', fetchImpl: redirectFetch });
assert.equal((await redirectSource.resolve(query, metadata)).length, 1);

// HDHub4u download-catalog fixture: exact title/year/type, season/episode identity,
// resolver-host filtering, and live MKV-byte validation all remain mandatory.
let hdhubMovieFilename = 'Example Film 2020 1080p Hindi English.mkv';
let hdhubEpisodeFilename = 'Example Series S01E01 1080p Hindi.mkv';
const hdhubFetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === 'cdn.example' && init.headers?.range === 'bytes=0-3') {
    return mkvRangeResponse(url.pathname.includes('example-film') ? hdhubMovieFilename : hdhubEpisodeFilename);
  }
  if (url.hostname === 'search.pingora.fyi') {
    const tv = url.searchParams.get('q')?.startsWith('Example Series') || false;
    return Response.json({ hits: tv ? [
      { document: { post_title: 'Example Series (2018)', category: 'TV Series', permalink: 'https://hdhub4u.test/series/example-series-2018/' } },
      { document: { post_title: 'Example Series (2018)', category: 'Movies', permalink: 'https://hdhub4u.test/movie/wrong-type/' } },
    ] : [
      { document: { post_title: 'Example Film (2019)', category: 'Movies', permalink: 'https://hdhub4u.test/movie/wrong-year/' } },
      { document: { post_title: 'Example Film (2020)', category: 'Movies', permalink: '/movie/example-film-2020/' } },
      { document: { post_title: 'Example Film (2020)', category: 'TV Series', permalink: 'https://hdhub4u.test/series/wrong-type/' } },
    ] });
  }
  if (url.hostname === 'hdhub4u.test' && url.pathname === '/movie/example-film-2020/') {
    return new Response('<h3><a href="https://cdn.example/files/example-film-1080.mkv">Example Film (2020) 1080p Hindi English</a></h3>', { headers: { 'content-type': 'text/html' } });
  }
  if (url.hostname === 'hdhub4u.test' && url.pathname === '/series/example-series-2018/') {
    return new Response('<h4>Season 1</h4><h5><a href="https://cdn.example/files/example-series-s01e01.mkv">Episode 1</a></h5><h5><a href="https://cdn.example/files/example-series-s01e10.mkv">Episode 10</a></h5><h4>Season 2</h4><h5><a href="https://cdn.example/files/example-series-s02e01.mkv">Episode 1</a></h5>', { headers: { 'content-type': 'text/html' } });
  }
  throw new Error(`unexpected HDHub4u fixture route ${url.hostname}${url.pathname}`);
};
const hdhub = createHdhub4uSource({ baseUrl: 'https://hdhub4u.test/', fetchImpl: hdhubFetch });
const hdhubMovie = await hdhub.resolve(query, metadata);
assert.equal(hdhubMovie.length, 1);
assert.equal(hdhubMovie[0].name, 'Example Film 2020 1080p Hindi English.mkv');
assert.equal(hdhubMovie[0].language, 'Hindi + English');
assert.equal(hdhubMovie[0].downloadUrl, 'https://cdn.example/files/example-film-1080.mkv');
const hdhubTv = await hdhub.resolve(
  { type: 'tv', tmdbId: '789', season: 1, episode: 1 },
  { title: 'Example Series', originalTitle: 'Example Series', year: '2018', imdbId: 'tt1234567' },
);
assert.equal(hdhubTv.length, 1);
assert.equal(hdhubTv[0].name, 'Example Series S01E01 1080p Hindi.mkv');
assert.equal(hdhubTv[0].downloadUrl, 'https://cdn.example/files/example-series-s01e01.mkv');
hdhubEpisodeFilename = 'Example Series S01E10 1080p Hindi.mkv';
assert.equal((await hdhub.resolve({ type: 'tv', tmdbId: '789', season: 1, episode: 1 }, { title: 'Example Series', originalTitle: 'Example Series', year: '2018', imdbId: 'tt1234567' })).length, 0);
hdhubEpisodeFilename = 'Example Series S01E01 1080p Hindi.mkv';
hdhubMovieFilename = 'Example Film 2019 1080p Hindi English.mkv';
assert.equal((await hdhub.resolve(query, metadata)).length, 0);
hdhubMovieFilename = 'Example Film 2020 1080p Hindi English.mkv';
const farziCatalogBase = new URL('https://new17.hdhub4u.cl/');
const farziCatalogRow = {
  post_title: 'Farzi (Season 1) WEB-DL [Hindi DD5.1] 1080p | Full Series',
  category: 'Crime Drama TV-Shows WEB-Series',
  post_type: 'tv', imdb_id: 'tt15477488', permalink: '/series/farzi-season-1/',
};
const farziCatalogQuery = { type: 'tv', tmdbId: '157239', season: 1, episode: 1 };
const farziCatalogMetadata = { title: 'Farzi', originalTitle: 'फर्जी', year: '2023', imdbId: 'tt15477488' };
assert.equal(hdhub4uInternals.releaseTitle(farziCatalogRow.post_title), 'Farzi');
assert.equal(hdhub4uInternals.releaseTitle('[18+] Game of Thrones (Season 1) BluRay [Hindi]'), 'Game of Thrones');
assert.equal(hdhub4uInternals.catalogMatch(farziCatalogRow, farziCatalogQuery, farziCatalogMetadata, farziCatalogBase)?.url.toString(), 'https://new17.hdhub4u.cl/series/farzi-season-1/');
assert.equal(hdhub4uInternals.catalogMatch({ ...farziCatalogRow, post_title: farziCatalogRow.post_title.replace('Season 1', 'Season 2') }, farziCatalogQuery, farziCatalogMetadata, farziCatalogBase), null);
assert.equal(hdhub4uInternals.catalogMatch({ ...farziCatalogRow, imdb_id: undefined }, farziCatalogQuery, farziCatalogMetadata, farziCatalogBase)?.url.toString(), 'https://new17.hdhub4u.cl/series/farzi-season-1/');
assert.equal(hdhub4uInternals.catalogMatch({ ...farziCatalogRow, imdb_id: 'tt0000000' }, farziCatalogQuery, farziCatalogMetadata, farziCatalogBase)?.url.toString(), 'https://new17.hdhub4u.cl/series/farzi-season-1/');
assert.equal(hdhub4uInternals.catalogMatch({ ...farziCatalogRow, post_title: farziCatalogRow.post_title.replace('Season 1', 'Season 2'), imdb_id: 'tt0000000' }, farziCatalogQuery, farziCatalogMetadata, farziCatalogBase), null);
assert.equal(hdhub4uInternals.filenameMatchesIdentity('Example Film 2020 1080p Hindi English.mkv', query, metadata), true);
assert.equal(hdhub4uInternals.filenameMatchesIdentity('Example Film 2019 1080p Hindi English.mkv', query, metadata), false);
const exampleEpisodeQuery = { type: 'tv', tmdbId: '789', season: 1, episode: 1 };
const exampleEpisodeMetadata = { title: 'Example Series', originalTitle: 'Example Series', year: '2018', imdbId: 'tt1234567' };
assert.equal(hdhub4uInternals.filenameMatchesIdentity('Example Series S01E01 1080p Hindi.mkv', exampleEpisodeQuery, exampleEpisodeMetadata), true);
assert.equal(hdhub4uInternals.filenameMatchesIdentity('Example Series S01E10 1080p Hindi.mkv', exampleEpisodeQuery, exampleEpisodeMetadata), false);

// MoviesDrive catalog fixture: exact movie year, exact series season/episode,
// archive-link parsing, and direct MKV byte verification reject wrong editions.
const moviesDriveFetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === 'cdn.example' && init.headers?.range === 'bytes=0-3') return mkvRangeResponse();
  if (url.hostname === 'moviesdrive.test' && url.pathname.startsWith('/search/')) {
    const tv = /example\+series/i.test(url.pathname);
    return new Response(tv ? `
      <div class="movies-grid"><a href="/series/example-series-season-2/"><p class="poster-title">Example Series (2020) Season 2 Hindi WEB Series</p></a>
      <a href="/series/example-series-season-1/"><p class="poster-title">Example Series (2018) Season 1 Hindi WEB Series</p></a></div>` : `
      <div class="movies-grid"><a href="/movie/example-film-2019/"><p class="poster-title">Example Film (2019) BluRay 1080p</p></a>
      <a href="/movie/example-film-2020/"><p class="poster-title">Example Film (2020) BluRay Hindi 1080p</p></a></div>`, { headers: { 'content-type': 'text/html' } });
  }
  if (url.hostname === 'moviesdrive.test' && url.pathname === '/movie/example-film-2020/') {
    return new Response('<h1 class="entry-title">Example Film (2020) BluRay</h1><h5><a href="https://mdrive.lol/archive/movie-2020/">1080p Single Movie</a></h5>', { headers: { 'content-type': 'text/html' } });
  }
  if (url.hostname === 'moviesdrive.test' && url.pathname === '/series/example-series-season-1/') {
    return new Response('<h1 class="entry-title">Example Series (2018) Season 1 Hindi WEB Series</h1><h5>720p [100 MB/E]</h5><h5><a href="https://mdrive.lol/archive/series-s01/">720p Single Episode</a></h5>', { headers: { 'content-type': 'text/html' } });
  }
  if (url.hostname === 'moviesdrive.test' && url.pathname === '/series/example-series-season-2/') {
    return new Response('<h1 class="entry-title">Example Series (2020) Season 2 Hindi WEB Series</h1><h5>720p [100 MB/E]</h5><h5><a href="https://mdrive.lol/archive/series-s02/">720p Single Episode</a></h5>', { headers: { 'content-type': 'text/html' } });
  }
  if (url.hostname === 'mdrive.lol' && url.pathname === '/archive/movie-2020/') {
    return new Response('<h5><a href="https://cdn.example/files/example-film-2020.mkv">Direct MKV 1080p</a></h5>', { headers: { 'content-type': 'text/html' } });
  }
  if (url.hostname === 'mdrive.lol' && url.pathname === '/archive/series-s01/') {
    return new Response('<h5>EP01 &ndash; 720p [175MB]</h5><h5><a href="https://cdn.example/files/example-series-s01e01.mkv">Episode 1 MKV</a></h5><h5>EP02 &ndash; 720p [180MB]</h5><h5><a href="https://cdn.example/files/example-series-s01e02.mkv">Episode 2 MKV</a></h5><h5>EP10 &ndash; 720p [190MB]</h5><h5><a href="https://cdn.example/files/example-series-s01e10.mkv">Episode 10 MKV</a></h5>', { headers: { 'content-type': 'text/html' } });
  }
  if (url.hostname === 'mdrive.lol' && url.pathname === '/archive/series-s02/') {
    return new Response('<h5>EP01 &ndash; 720p [175MB]</h5><h5><a href="https://cdn.example/files/example-series-s02e01.mkv">Episode 1 MKV</a></h5>', { headers: { 'content-type': 'text/html' } });
  }
  throw new Error(`unexpected MoviesDrive fixture route ${url.hostname}${url.pathname}`);
};
const moviesDrive = createMoviesDriveSource({ baseUrl: 'https://moviesdrive.test/', fetchImpl: moviesDriveFetch });
const moviesDriveMovie = await moviesDrive.resolve(query, metadata);
assert.equal(moviesDriveMovie.length, 1);
assert.equal(moviesDriveMovie[0].downloadUrl, 'https://cdn.example/files/example-film-2020.mkv');
assert.match(moviesDriveMovie[0].name, /Example Film 2020 1080p Hindi\.mkv/);
const moviesDriveTvQuery = { type: 'tv', tmdbId: '789', season: 1, episode: 1 };
const moviesDriveTvMetadata = { title: 'Example Series', originalTitle: 'Example Series', year: '2018', imdbId: 'tt1234567' };
const moviesDriveTv = await moviesDrive.resolve(moviesDriveTvQuery, moviesDriveTvMetadata);
assert.equal(moviesDriveTv.length, 1);
assert.equal(moviesDriveTv[0].downloadUrl, 'https://cdn.example/files/example-series-s01e01.mkv');
assert.match(moviesDriveTv[0].name, /S01E01/);
assert.equal((await moviesDrive.resolve({ ...moviesDriveTvQuery, episode: 10 }, moviesDriveTvMetadata))[0].downloadUrl, 'https://cdn.example/files/example-series-s01e10.mkv');
assert.equal((await moviesDrive.resolve({ ...moviesDriveTvQuery, season: 2 }, moviesDriveTvMetadata))[0].downloadUrl, 'https://cdn.example/files/example-series-s02e01.mkv');
assert.equal(moviesDriveInternals.seasonNumber('Example Series Season 2'), 2);

const b64 = (value) => Buffer.from(value, 'utf8').toString('base64');
const rot13 = (value) => value.replace(/[a-z]/gi, (char) => String.fromCharCode((char.charCodeAt(0) - (char <= 'Z' ? 65 : 97) + 13) % 26 + (char <= 'Z' ? 65 : 97)));
const greenmotorsTarget = 'https://cdn.example/files/hidden-direct-file.mkv';
const greenmotorsPayload = b64(b64(rot13(b64(JSON.stringify({ o: b64(greenmotorsTarget) })))));
assert.equal(fourkhdhubInternals().decodeGreenmotorsPayload(greenmotorsPayload), greenmotorsTarget);
const greenmotorsFetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === 'cdn.example' && init.headers?.range === 'bytes=0-3') return mkvRangeResponse();
  if (url.hostname === 'greenmotors.club') return new Response(`<script>s('o','${greenmotorsPayload}')</script>`, { headers: { 'content-type': 'text/html' } });
  if (url.searchParams.has('s')) return new Response(`<a class="movie-card" href="/movie/example-film-2020/"><span class="movie-card-title">Example Film</span><span class="movie-card-meta">2020 · Movie</span></a>`, { headers: { 'content-type': 'text/html' } });
  return new Response(`<div class="download-item"><div class="file-title">Example Film 2020 1080p BluRay.mkv</div><div><a href="https://greenmotors.club/mirror?opaque=token">Download</a></div></div>`, { headers: { 'content-type': 'text/html' } });
};
const greenmotorsSource = createFourKHdHubSource({ baseUrl: 'https://4khdhub.test/', fetchImpl: greenmotorsFetch });
const greenmotorsResults = await greenmotorsSource.resolve(query, metadata);
assert.equal(greenmotorsResults.length, 1);
assert.equal(greenmotorsResults[0].downloadUrl, greenmotorsTarget);

// Dramachi fixture: search -> exact series/season -> episode list -> getFile.
const dramachiFetch = async (input) => {
  const url = new URL(String(input));
  const iface = url.searchParams.get('interface');
  if (iface === 'search') return Response.json({ data: [
    { id: '77', title: 'Example Series', year: '2020', content: 'series' },
    { id: '78', title: 'Example Series', year: '2019', content: 'series' },
  ] });
  if (iface === 'title_v2') return Response.json({ data: {
    album: [{ id: '77', title: 'Example Series', content: 'series', year: '2020' }],
    seasons: { 'Season 1': { versions: [{ rip: 'rip-1', version_name: 'English Dub' }] } },
  } });
  if (iface === 'eplist') return Response.json({ episode_list: [
    { f_title: 'Example Series S01E10 1080p English.mkv', fid: 'file-10', disk: 'disk-1' },
    { f_title: 'Example Series S01E01 1080p English.mkv', fid: 'file-1', disk: 'disk-1', size: '2000000000' },
    { f_title: 'Example Series S01E02 1080p English.mkv', fid: 'file-2', disk: 'disk-1' },
  ] });
  if (iface === 'getFile' && url.searchParams.get('fid') === 'file-1') return Response.json({
    hostInfo: { host: 'cdn.nodeobjects.com', isDL: true },
    fileInfo: [{ url: '/media/signed-file-token', filename: 'Example Series S01E01 1080p English.mkv', size: '2000000000', quality: '1080p' }],
  });
  throw new Error(`unexpected Dramachi fixture route ${iface}`);
};
const dramachi = createDramachiSource({ baseUrl: 'https://api.nodeobjects.com/', fetchImpl: dramachiFetch });
const dramachiResults = await dramachi.resolve({ type: 'tv', tmdbId: '77', season: 1, episode: 1 }, {
  title: 'Example Series', originalTitle: 'Example Series', year: '2020', imdbId: null,
});
assert.equal(dramachiResults.length, 1);
assert.equal(dramachiResults[0].name, 'Example Series S01E01 1080p English.mkv');
assert.equal(dramachiResults[0].downloadUrl, 'https://cdn.nodeobjects.com/cdn/media/signed-file-token');
assert.equal(dramachiResults[0].language, 'English');

// API contract: API-key auth, validation, TMDB metadata, stable response fields, and throttling.
let sourceCalls = 0;
const api = createDlApi({
  apiKeys: 'test-download-key-123',
  perMinute: 3,
  sources: [{ id: 'fixture', label: 'Fixture', async resolve() { sourceCalls += 1; return fourkResults; } }],
  async lookupMetadata() { return metadata; },
});
const server = createServer((req, res) => {
  void api.handle(req, res, new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
try {
  const noKey = await fetch(`${base}/dl?type=movie&tmdb_id=123`);
  assert.equal(noKey.status, 401);
  assert.equal((await noKey.json()).success, false);

  const badType = await fetch(`${base}/dl?type=series&tmdb_id=123&api_key=test-download-key-123`);
  assert.equal(badType.status, 422);
  assert.equal(sourceCalls, 0);

  const response = await fetch(`${base}/dl?type=movie&tmdb_id=123`, { headers: { 'x-api-key': 'test-download-key-123' } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.deepEqual({ type: body.type, tmdb_id: body.tmdb_id, imdb_id: body.imdb_id }, { type: 'movie', tmdb_id: '123', imdb_id: 'tt1234567' });
  assert.equal(body.downloads[0].name, 'Example Film 2020 1080p BluRay.mkv');
  assert.equal(body.downloads[0].download_url, 'https://cdn.example/files/example-1080.mkv');
  assert.equal(body.downloads[0].source, '4KHDHub · cdn.example');

  const second = await fetch(`${base}/dl?type=movie&tmdb_id=123&api_key=test-download-key-123`);
  assert.equal(second.status, 200);
  const limited = await fetch(`${base}/dl?type=movie&tmdb_id=123&api_key=test-download-key-123`);
  assert.equal(limited.status, 429);

  const docs = await fetch(`${base}/dl/docs`);
  assert.equal(docs.status, 200);
  assert.match(await docs.text(), /Elfura Download API/);
} finally {
  await new Promise((resolve) => server.close(resolve));
}

// A hung provider cannot hold an authenticated API request indefinitely.
const timedApi = createDlApi({
  apiKeys: 'test-download-key-123', providerTimeoutMs: 50,
  sources: [{ id: 'hung', label: 'Hung fixture', resolve: () => new Promise(() => {}) }],
  async lookupMetadata() { return metadata; },
});
const timedServer = createServer((req, res) => {
  void timedApi.handle(req, res, new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`));
});
await new Promise((resolve) => timedServer.listen(0, '127.0.0.1', resolve));
try {
  const started = Date.now();
  const timedResponse = await fetch(`http://127.0.0.1:${timedServer.address().port}/dl?type=movie&tmdb_id=123&api_key=test-download-key-123`);
  assert.equal(timedResponse.status, 502);
  assert.ok(Date.now() - started < 1000, 'provider deadline must bound API latency');
} finally {
  await new Promise((resolve) => timedServer.close(resolve));
}

// Mounting `/dl` into the backend is a single isolated dispatch; the player API
// and source registry are not invoked when serving its docs or config errors.
process.env.ELFURA_SECRET = 'dl-route-test-secret';
process.env.ALLOWED_ORIGINS = '*';
delete process.env.ELFURA_DL_API_KEYS;
const mounted = createBackendServer({ port: 0, host: '127.0.0.1' });
await new Promise((resolve) => mounted.server.listen(0, '127.0.0.1', resolve));
try {
  const root = `http://127.0.0.1:${mounted.server.address().port}`;
  const docsResponse = await fetch(`${root}/dl/docs`);
  assert.equal(docsResponse.status, 200);
  assert.equal((await fetch(`${root}/dl/`)).status, 404);
  assert.equal((await fetch(`${root}/dl/api/resolve?type=movie&tmdb=550`)).status, 404);
  const notConfigured = await fetch(`${root}/dl?type=movie&tmdb_id=278`);
  assert.equal(notConfigured.status, 503);
  assert.equal((await notConfigured.json()).error, 'download API is not configured');
} finally {
  await new Promise((resolve) => mounted.server.close(resolve));
}
console.log('✓ isolated /dl API: identity matching, MKV-only provider parsing, key auth, JSON contract, rate limits, and mounted route');
