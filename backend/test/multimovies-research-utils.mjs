import assert from 'node:assert/strict';

const KNOWN_EXTRACTOR_HOSTS = [
  'moviesnexus.fun',
  'vidrift.net',
  'vidout.pages.dev',
  'filmu.in',
  'vidly.pro',
  'vidbolt.xyz',
];

/** A bounded extractor-host allowlist for exact NAMA identity observations. */
export function isKnownExtractorHost(host) {
  const value = String(host || '').toLowerCase();
  return KNOWN_EXTRACTOR_HOSTS.some(domain => value === domain || value.endsWith(`.${domain}`));
}

function pathSegments(url) {
  return url.pathname.split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part).toLowerCase(); } catch { return part.toLowerCase(); }
  });
}

function exactServerPath(url, testCase) {
  const segments = pathSegments(url);
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] !== String(testCase.tmdbId).toLowerCase()) continue;
    if (testCase.type === 'movie') {
      if (['movie', 'movies'].includes(segments[index - 1])) return true;
      if (segments[index - 2] === 'embed' && ['movie', 'movies'].includes(segments[index - 1])) return true;
      continue;
    }
    const season = String(testCase.season);
    const episode = String(testCase.episode);
    if (segments[index + 1] === season && segments[index + 2] === episode) return true;
    if (segments[index + 1] === `s${season}` && segments[index + 2] === `e${episode}`) return true;
    if (segments[index + 1] === 'season' && segments[index + 2] === season &&
        segments[index + 3] === 'episode' && segments[index + 4] === episode) return true;
  }
  return false;
}

/** Some extractors carry the same exact TMDB route in query parameters. */
function exactServerQuery(url, testCase) {
  const query = new Map([...url.searchParams.entries()].map(([key, value]) => [key.toLowerCase(), value.toLowerCase()]));
  const tmdbId = String(testCase.tmdbId).toLowerCase();
  const id = ['id', 'tmdb', 'tmdbid', 'tmdb_id'].map(key => query.get(key)).find(value => value === tmdbId);
  if (!id) return false;

  const segments = pathSegments(url);
  const pathType = segments.some(segment => testCase.type === 'movie'
    ? segment === 'movie' || segment === 'movies'
    : segment === 'tv' || segment === 'show' || segment === 'shows' || segment === 'series');
  const queryType = query.get('type') || query.get('mediatype') || query.get('media_type') || '';
  if (queryType !== testCase.type && !pathType) return false;
  if (testCase.type === 'movie') return true;

  const season = String(testCase.season);
  const episode = String(testCase.episode);
  const querySeason = query.get('season') || query.get('seasonnumber') || query.get('season_number') || query.get('s');
  const queryEpisode = query.get('episode') || query.get('episodenumber') || query.get('episode_number') || query.get('e');
  if (querySeason === season && queryEpisode === episode) return true;
  for (let index = 0; index < segments.length; index += 1) {
    if (!['tv', 'show', 'shows', 'series'].includes(segments[index])) continue;
    if (segments[index + 1] === season && segments[index + 2] === episode) return true;
    if (segments[index + 1] === `s${season}` && segments[index + 2] === `e${episode}`) return true;
    if (segments[index + 1] === 'season' && segments[index + 2] === season &&
        segments[index + 3] === 'episode' && segments[index + 4] === episode) return true;
  }
  return false;
}

/** Return true only when a known extractor request carries the exact TMDB identity. */
export function exactServerIdentity(input, testCase) {
  if (!testCase || !['movie', 'tv'].includes(testCase.type) || !/^\d{1,12}$/.test(String(testCase.tmdbId || ''))) return false;
  let url;
  try { url = input instanceof URL ? input : new URL(String(input)); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !isKnownExtractorHost(url.hostname)) return false;
  return exactServerPath(url, testCase) || exactServerQuery(url, testCase);
}

/** Parse an HLS attribute list without splitting commas inside quoted values. */
export function parseHlsAttributes(line) {
  const colon = line.indexOf(':');
  if (colon < 0) return {};
  const text = line.slice(colon + 1);
  const fields = [];
  let field = '';
  let quoted = false;
  let escaped = false;
  for (const character of text) {
    if (escaped) {
      field += character;
      escaped = false;
    } else if (character === '\\' && quoted) {
      field += character;
      escaped = true;
    } else if (character === '"') {
      field += character;
      quoted = !quoted;
    } else if (character === ',' && !quoted) {
      fields.push(field);
      field = '';
    } else {
      field += character;
    }
  }
  if (field) fields.push(field);

  const attributes = {};
  for (const entry of fields) {
    const equals = entry.indexOf('=');
    if (equals < 1) continue;
    const key = entry.slice(0, equals).trim().toUpperCase();
    let value = entry.slice(equals + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\([\\"])/g, '$1');
    }
    attributes[key] = value;
  }
  return attributes;
}

/** Parse only the HLS structures needed for a bounded source qualification. */
export function parseHlsManifest(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(line => line.trim());
  const result = { valid: lines.some(line => line.toUpperCase() === '#EXTM3U'), media: [], variants: [], firstSegment: null };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^#EXT-X-MEDIA:/i.test(line)) {
      const attrs = parseHlsAttributes(line);
      if (String(attrs.TYPE || '').toUpperCase() === 'AUDIO') {
        result.media.push({ type: 'audio', groupId: attrs['GROUP-ID'] || '', name: attrs.NAME || '', language: attrs.LANGUAGE || '', uri: attrs.URI || '' });
      }
      continue;
    }
    if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      const attrs = parseHlsAttributes(line);
      let uri = '';
      for (let next = index + 1; next < lines.length; next += 1) {
        if (!lines[next]) continue;
        if (lines[next].startsWith('#')) break;
        uri = lines[next];
        index = next;
        break;
      }
      const resolution = /\d+x(\d+)/i.exec(attrs.RESOLUTION || '');
      const namedHeight = /(?:^|[^\d])(\d{3,4})p(?:$|[^\d])/i.exec(attrs.NAME || '');
      result.variants.push({
        height: Number(resolution?.[1] || namedHeight?.[1] || 0),
        audioGroup: attrs.AUDIO || '',
        bandwidth: Number(attrs['AVERAGE-BANDWIDTH'] || attrs.BANDWIDTH || 0),
        uri,
      });
      continue;
    }
    if (/^#EXTINF:/i.test(line) && result.firstSegment === null) {
      for (let next = index + 1; next < lines.length; next += 1) {
        if (!lines[next]) continue;
        if (!lines[next].startsWith('#')) {
          result.firstSegment = lines[next];
          break;
        }
      }
    }
  }
  return result;
}

/** Return the first audio/video segment reference in an HLS media playlist. */
export function firstHlsSegment(text) {
  return parseHlsManifest(text).firstSegment;
}

/** Decode a bounded data: HLS URL used by NAMA's plugin output. */
export function decodeDataHlsUrl(url, maxBytes = 512 * 1024) {
  if (typeof url !== 'string' || !url.toLowerCase().startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const metadata = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  let bytes;
  try {
    bytes = /;base64(?:;|$)/i.test(metadata)
      ? Buffer.from(payload, 'base64')
      : Buffer.from(decodeURIComponent(payload), 'utf8');
  } catch {
    return null;
  }
  if (bytes.byteLength > maxBytes) return null;
  return bytes.toString('utf8');
}

/** Host-only summary: never return query strings or signed media paths. */
export function hostOnly(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' ? url.hostname.toLowerCase() : `${url.protocol}//${url.hostname.toLowerCase()}`;
  } catch {
    return 'invalid';
  }
}

// Self-test mode makes the helper independently runnable by local CI.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Portuguese, Brazil",LANGUAGE="pt-BR",DEFAULT=YES,URI="audio.m3u8?sig=secret"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=1920x1080,AUDIO="audio"',
    'video.m3u8',
  ].join('\n');
  const parsed = parseHlsManifest(master);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.media.length, 1);
  assert.equal(parsed.media[0].name, 'Portuguese, Brazil');
  assert.equal(parsed.media[0].language, 'pt-BR');
  assert.equal(parsed.variants[0].height, 1080);
  assert.equal(parsed.variants[0].audioGroup, 'audio');
  assert.equal(parsed.variants[0].uri, 'video.m3u8');
  assert.equal(firstHlsSegment('#EXTM3U\n#EXTINF:4.0,\nsegment.ts'), 'segment.ts');
  assert.match(decodeDataHlsUrl(`data:application/vnd.apple.mpegurl;base64,${Buffer.from(master).toString('base64')}`), /^#EXTM3U/);
  assert.equal(hostOnly('https://media.example/video.m3u8?token=secret'), 'media.example');
  const movie = { type: 'movie', tmdbId: '372058' };
  const tv = { type: 'tv', tmdbId: '289517', season: 1, episode: 1 };
  assert.equal(exactServerIdentity('https://embed.vidrift.net/embed/movie/372058', movie), true);
  assert.equal(exactServerIdentity('https://moviesnexus.fun/movie/372058', movie), true);
  assert.equal(exactServerIdentity('https://embed.filmu.in/movie/372058', movie), true);
  assert.equal(exactServerIdentity('https://www.vidly.pro/movie/372058', movie), true);
  assert.equal(exactServerIdentity('https://vidbolt.xyz/api/resolve?type=movie&id=372058', movie), true);
  assert.equal(exactServerIdentity('https://vidbolt.xyz/api/resolve?type=movie&id=372059', movie), false);
  assert.equal(exactServerIdentity('https://moviesnexus.fun/api/extract?mediaType=movie&tmdbId=372058', movie), true);
  assert.equal(exactServerIdentity('https://embed.vidrift.net/embed/movie?id=372058', movie), true);
  assert.equal(exactServerIdentity('https://embed.vidrift.net/embed/tv/289517/1/1', tv), true);
  assert.equal(exactServerIdentity('https://vidbolt.xyz/api/resolve?type=tv&id=289517&season=1&episode=1', tv), true);
  assert.equal(exactServerIdentity('https://vidly.pro/embed/tv?tmdb=289517&s=1&e=1', tv), true);
  assert.equal(exactServerIdentity('https://vidly.pro/embed/tv?tmdb=289517&s=1&e=2', tv), false);
  assert.equal(exactServerIdentity('https://vidly.pro/embed/tv?tmdb=289517&s=2&e=1', tv), false);
  assert.equal(exactServerIdentity('https://evil.example/embed/tv/289517/1/1', tv), false);
  assert.equal(exactServerIdentity('http://vidbolt.xyz/api/resolve?type=movie&id=372058', movie), false);
  assert.equal(exactServerIdentity('https://vidbolt.xyz:8443/api/resolve?type=movie&id=372058', movie), false);
  console.log('✓ MultiMovies HLS parsing, identity checks, bounded data URI decoding, and URL redaction');
}
