import assert from 'node:assert/strict';
import {
  buildVidstuckEmbedUrl,
  buildVidstuckOrionUrl,
  buildVidstuckRequestHeaders,
  buildVidstuckStreamHeaders,
  buildVidstuckTokenBody,
  decryptOpenSslPayload,
  decryptVidstuckLink,
  encryptOpenSslPayload,
  VIDSTUCK_ORIGIN,
} from './vidstuck-orion-protocol.mjs';

const sampleUrl = 'https://cdn.example.invalid/bt/sample.mp4?sign=example&t=1790000000';
const encrypted = encryptOpenSslPayload(sampleUrl);
assert.equal(decryptOpenSslPayload(encrypted), sampleUrl);
assert.equal(decryptVidstuckLink(encrypted), sampleUrl);
const wrapped = `xArD_${Buffer.from(encrypted, 'utf8').toString('base64')}`;
assert.equal(decryptVidstuckLink(wrapped), sampleUrl);

const movieEmbed = buildVidstuckEmbedUrl({ tmdbId: '27205', type: 'movie' });
assert.equal(movieEmbed, `${VIDSTUCK_ORIGIN}/embed/movie/27205`);
const tvEmbed = buildVidstuckEmbedUrl({ tmdbId: '1399', type: 'tv', season: 1, episode: 1 });
assert.equal(tvEmbed, `${VIDSTUCK_ORIGIN}/embed/tv/1399/1/1`);
const headers = buildVidstuckRequestHeaders(tvEmbed);
assert.equal(headers.Origin, VIDSTUCK_ORIGIN);
assert.equal(headers.Referer, tvEmbed);
assert.equal(buildVidstuckStreamHeaders().Referer, `${VIDSTUCK_ORIGIN}/`);

const tokenBody = buildVidstuckTokenBody({ tmdbId: '1399', type: 'tv', season: 1, episode: 1 });
const payload = JSON.parse(decryptOpenSslPayload(tokenBody.meow));
assert.deepEqual(payload, { id: '1399', media_type: 'tv', path: 'orion', season: 1, episode: 1 });
const serverUrl = new URL(buildVidstuckOrionUrl({
  tmdbId: '1399', type: 'tv', season: 1, episode: 1, title: 'Game of Thrones', year: '2011', token: 'fixture-token', ts: 1234567890,
}));
assert.equal(serverUrl.origin, VIDSTUCK_ORIGIN);
assert.equal(serverUrl.pathname, '/backend/servers/orion');
assert.equal(serverUrl.searchParams.get('d8427b5c82f957c3613e85b'), '1');
assert.equal(serverUrl.searchParams.get('91c6ea5d1f785c92346b713d'), '1');
assert.equal(serverUrl.searchParams.get('5e28c9147a0de29f3674b392a1'), 'Game of Thrones');
assert.throws(() => buildVidstuckEmbedUrl({ tmdbId: 'not-an-id', type: 'movie' }), /invalid-vidstuck-query/);

console.log('VidStuck Orion protocol: TMDB routes, token payload, encrypted link envelope, and stream header profile passed');
