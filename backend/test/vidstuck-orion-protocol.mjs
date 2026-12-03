/**
 * Research-only VidStuck Orion wire-format helpers.
 *
 * Based on the request/response shape documented by the public Vega VidStuck
 * extractor at Zenda-Cross/vega-providers commit
 * d7426e3084372dac992fdffd9141e7e1d598d1e9. That checkout has no LICENSE file;
 * this is a small independent implementation of the observed wire format, not
 * vendored provider code, and must stay out of production.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const VIDSTUCK_ORIGIN = 'https://vidstuck.cc';
export const VIDSTUCK_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PASSPHRASE = '7f4c9e2a81d63b05c4f7a9e8126d3b50e1a8c7f23d9465ab0c6e9f1d4a7b832c';
const FIELD = Object.freeze({
  tmdbId: 'a7f39c821d604e5b9157b',
  mediaType: 'c1306d28147a35632e816b',
  path: '6b491e28392e7561a9384c',
  season: 'd8427b5c82f957c3613e85b',
  episode: '91c6ea5d1f785c92346b713d',
  ts: '61d9a5274c8e3b2f8291e6',
  token: 'c492f7a183d0e36c538a716d',
  title: '5e28c9147a0de29f3674b392a1',
  year: 'b731e6c94f87f8341c306e',
  date: 'e1649139e5814b3027',
  latestDate: 'e95416ad739e5814b3027',
  imdbId: 'f35a814265e871c4933a725f',
});

function evpBytesToKey(passphrase, salt) {
  const pass = Buffer.from(passphrase, 'utf8');
  const blocks = [];
  let previous = Buffer.alloc(0);
  let total = 0;
  while (total < 48) {
    previous = createHash('md5').update(Buffer.concat([previous, pass, salt])).digest();
    blocks.push(previous);
    total += previous.length;
  }
  const material = Buffer.concat(blocks);
  return { key: material.subarray(0, 32), iv: material.subarray(32, 48) };
}

export function encryptOpenSslPayload(plaintext) {
  const salt = randomBytes(8);
  const { key, iv } = evpBytesToKey(PASSPHRASE, salt);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from('Salted__', 'ascii'), salt, ciphertext]).toString('base64');
}

export function decryptOpenSslPayload(encoded) {
  try {
    if (typeof encoded !== 'string' || encoded.length > 16_384) return '';
    const raw = Buffer.from(encoded, 'base64');
    if (raw.length < 32 || raw.subarray(0, 8).toString('ascii') !== 'Salted__') return '';
    const salt = raw.subarray(8, 16);
    const ciphertext = raw.subarray(16);
    if (!ciphertext.length || ciphertext.length % 16 !== 0) return '';
    const { key, iv } = evpBytesToKey(PASSPHRASE, salt);
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function decryptVidstuckLink(rawLink) {
  if (typeof rawLink !== 'string' || rawLink.length > 16_384) return '';
  let encrypted = rawLink;
  if (encrypted.startsWith('xArD_')) {
    try {
      encrypted = Buffer.from(encrypted.slice(5), 'base64').toString('utf8');
    } catch {
      return '';
    }
  }
  const plaintext = decryptOpenSslPayload(encrypted);
  return plaintext.startsWith('https://') || plaintext.startsWith('http://') || plaintext.startsWith('/')
    ? plaintext
    : '';
}

export function buildVidstuckEmbedUrl({ tmdbId, type, season, episode }) {
  const mediaType = type === 'movie' ? 'movie' : type === 'tv' ? 'tv' : '';
  if (!mediaType || !/^\d{1,32}$/.test(String(tmdbId))) throw new Error('invalid-vidstuck-query');
  const path = `/embed/${mediaType}/${String(tmdbId)}`;
  return type === 'tv'
    ? `${VIDSTUCK_ORIGIN}${path}/${Number(season) || 1}/${Number(episode) || 1}`
    : `${VIDSTUCK_ORIGIN}${path}`;
}

export function buildVidstuckRequestHeaders(embedUrl) {
  const url = new URL(embedUrl);
  if (url.origin !== VIDSTUCK_ORIGIN) throw new Error('invalid-vidstuck-origin');
  return {
    'User-Agent': VIDSTUCK_USER_AGENT,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    Origin: VIDSTUCK_ORIGIN,
    Referer: url.href,
  };
}

export function buildVidstuckStreamHeaders() {
  return {
    Referer: `${VIDSTUCK_ORIGIN}/`,
    Origin: VIDSTUCK_ORIGIN,
    'User-Agent': VIDSTUCK_USER_AGENT,
  };
}

export function buildVidstuckTokenBody({ tmdbId, type, path = 'orion', season, episode }) {
  const id = String(tmdbId);
  const mediaType = type === 'movie' ? 'movie' : type === 'tv' ? 'tv' : '';
  if (!/^\d{1,32}$/.test(id) || !mediaType || path !== 'orion') throw new Error('invalid-vidstuck-query');
  const seasonNumber = Number(season) || 1;
  const episodeNumber = Number(episode) || 1;
  const payload = {
    id,
    media_type: mediaType,
    path,
    ...(mediaType === 'tv' ? { season: seasonNumber, episode: episodeNumber } : {}),
  };
  const body = {
    [FIELD.tmdbId]: id,
    [FIELD.mediaType]: mediaType,
    [FIELD.path]: path,
    meow: encryptOpenSslPayload(JSON.stringify(payload)),
  };
  if (mediaType === 'tv') {
    body[FIELD.season] = seasonNumber;
    body[FIELD.episode] = episodeNumber;
  }
  return body;
}

export function getVidstuckRateLimitEvidence(headers, status, messageKind = '') {
  const numericHeader = (...names) => {
    for (const name of names) {
      const value = headers.get(name) || '';
      const match = value.match(/^\s*(\d{1,12})(?=\s*(?:;|,|$))/);
      if (match) return Number(match[1]);
    }
    return null;
  };
  const retryAfter = (headers.get('retry-after') || '').trim();
  const retryAfterDate = retryAfter.length <= 128 ? Date.parse(retryAfter) : NaN;
  const retryAfterSec = /^\d{1,6}$/.test(retryAfter) ? Number(retryAfter)
    : Number.isFinite(retryAfterDate) ? Math.max(0, Math.ceil((retryAfterDate - Date.now()) / 1000)) : null;
  return {
    limited: status === 429 || messageKind === 'limited-or-restricted',
    limit: numericHeader('ratelimit-limit', 'x-ratelimit-limit'),
    remaining: numericHeader('ratelimit-remaining', 'x-ratelimit-remaining'),
    reset: numericHeader('ratelimit-reset', 'x-ratelimit-reset'),
    retryAfterSec,
  };
}

export function buildVidstuckOrionUrl({ tmdbId, type, season, episode, title, year, token, ts, date }) {
  const id = String(tmdbId);
  const mediaType = type === 'movie' ? 'movie' : type === 'tv' ? 'tv' : '';
  if (!/^\d{1,32}$/.test(id) || !mediaType || typeof token !== 'string' || token.length < 1 || token.length > 4096 ||
      !/^\d{1,13}$/.test(String(ts))) throw new Error('invalid-vidstuck-token');
  const params = new URLSearchParams({
    [FIELD.tmdbId]: id,
    [FIELD.path]: 'orion',
    [FIELD.mediaType]: mediaType,
    [FIELD.ts]: String(ts),
    [FIELD.token]: token,
  });
  if (typeof title === 'string' && title.length && title.length <= 200) params.set(FIELD.title, title);
  if (typeof year === 'string' && /^\d{4}$/.test(year)) params.set(FIELD.year, year);
  params.set(FIELD.date, typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : typeof year === 'string' && /^\d{4}$/.test(year) ? `${year}-01-01` : '2020-01-01');
  if (mediaType === 'tv') {
    params.set(FIELD.season, String(Number(season) || 1));
    params.set(FIELD.episode, String(Number(episode) || 1));
  }
  return `${VIDSTUCK_ORIGIN}/backend/servers/orion?${params.toString()}`;
}
