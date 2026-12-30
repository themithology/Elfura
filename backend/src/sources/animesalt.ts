// @ts-nocheck
import { isSafeUpstreamUrl } from '../security.js';
import { sourceEnv } from './index.js';
import {
  animeSaltEpisodeRouteFromAniList,
  createAnimeSaltIdentityResolver,
} from './animesalt-identity.js';

/** Source 5 is an anime-episode adapter; upstream identities stay server-side. */
export const ANIMESALT_SOURCE_ID = 'source-5';
export const ANIMESALT_SITE_ORIGIN = 'https://animesalt.cx';
const PLAYER_ORIGIN = 'https://ravok.buzz';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const MAX_PAGE_BYTES = 1_500_000;
const MAX_PLAYER_BYTES = 128 * 1024;
// Metadata fallback plus the catalogue page and player API are sequential, so
// this source needs a bounded window slightly above the default resolve budget.
const REQUEST_TIMEOUT_MS = 11_500;
const empty = () => ({ candidates: [] });

function htmlUnescape(value) {
  return String(value).replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi, (entity) => {
    const named = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
    const fixed = named[entity.toLowerCase()];
    if (fixed !== undefined) return fixed;
    const hex = /^&#x([\da-f]+);$/i.exec(entity);
    const decimal = /^&#(\d+);$/.exec(entity);
    const codePoint = hex ? Number.parseInt(hex[1], 16) : decimal ? Number.parseInt(decimal[1], 10) : 0;
    return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '';
  });
}

function normalizeTitle(value) {
  return htmlUnescape(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function animesaltEpisodePageTitle(html) {
  return html.match(/<title\b[^>]*>([^<]+)<\/title\s*>/i)?.[1]?.trim() ?? '';
}

function cleanAnimesaltEpisodePageTitle(html) {
  return animesaltEpisodePageTitle(html)
    .replace(/\s*[-–|]\s*Anime\s*Salt\s*$/i, '')
    .trim();
}

function normalizeRouteIdentity(value) {
  // AnimeSalt slugs commonly remove apostrophes (Journey's End → journeys-end),
  // while TMDB/page titles may retain them. Treat those as the same identity.
  return normalizeTitle(htmlUnescape(String(value ?? '')).replace(/[’']/g, ''));
}

export function animesaltMatchesEpisodeTitle(html, expected) {
  const actual = normalizeTitle(cleanAnimesaltEpisodePageTitle(html));
  const wanted = normalizeTitle(expected);
  // Generic names are too weak to prove that a catalogue row is this episode.
  return wanted.length >= 5 && !/^(?:episode|ep)\s*\d+$/i.test(wanted) && actual === wanted;
}

function animesaltMatchesMappedRouteTitle(html, meta, route) {
  if (!route || !Number.isSafeInteger(route.season) || !Number.isSafeInteger(route.episode)) return false;
  const pageTitle = cleanAnimesaltEpisodePageTitle(html);
  const routeParts = /(?:^|\s)(\d{1,3})\s*[x×]\s*(\d{1,4})\s*$/i.exec(pageTitle);
  if (!routeParts || Number(routeParts[1]) !== route.season || Number(routeParts[2]) !== route.episode) {
    return false;
  }

  const pageSeries = normalizeRouteIdentity(pageTitle.slice(0, routeParts.index).trim());
  const mappedSeries = normalizeRouteIdentity(route.saltId);
  if (!pageSeries || !mappedSeries || pageSeries !== mappedSeries) return false;

  // The bundled AniList map supplies the AnimeSalt series slug and AniList
  // episode. Require the fetched page's displayed series/number to match that
  // mapping and require TMDB's series title to corroborate the same identity.
  // This is weaker than an exact episode-title match, so callers report it as
  // mapped-route evidence rather than claiming the episode title was verified.
  return [meta?.rawTitle, meta?.originalTitle]
    .filter((title) => typeof title === 'string' && title.trim())
    .some((title) => {
      const normalized = normalizeRouteIdentity(title);
      const shortTitle = normalizeRouteIdentity(String(title).split(/[:：|–—]/, 1)[0]);
      return normalized === mappedSeries || shortTitle === mappedSeries;
    });
}

export function animesaltFindPlayer(html, siteOrigin = ANIMESALT_SITE_ORIGIN) {
  for (const match of html.matchAll(/<iframe\b[^>]*>/gi)) {
    const raw = match[0].match(/\s(?:data-src|src)\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!raw) continue;
    try {
      const url = new URL(htmlUnescape(raw), siteOrigin);
      if (
        url.origin === PLAYER_ORIGIN &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        /^\/video\/[a-f0-9]{16,64}\/?$/i.test(url.pathname)
      ) {
        return url.href;
      }
    } catch {
      // Ignore malformed or unsafe player references.
    }
  }
  return null;
}

async function readBoundedText(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length') || 0);
  if (declared > maxBytes) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return null;
  }
  const reader = response.body?.getReader?.();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return null;
      }
      chunks.push(Buffer.from(item.value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
}

let browserFetchPromise;
async function optionalBrowserFetch() {
  if (!browserFetchPromise) {
    // The catalogue has challenged Node's ordinary TLS fingerprint. The
    // optional native client is isolated to this page request; if it is absent
    // or cannot load, source 5 degrades to Node fetch instead of breaking boot.
    browserFetchPromise = import('wreq-js')
      .then((module) => typeof module.fetch === 'function' ? module.fetch : null)
      .catch(() => null);
  }
  return browserFetchPromise;
}

async function fetchPageResponse(url, signal) {
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: `${ANIMESALT_SITE_ORIGIN}/`,
  };
  const browserFetch = await optionalBrowserFetch();
  if (browserFetch) {
    try {
      return await browserFetch(url, {
        browser: 'chrome_149',
        os: 'windows',
        headers,
        signal,
        timeout: REQUEST_TIMEOUT_MS,
        redirect: 'error',
      });
    } catch (error) {
      // A missing native binding or a transient TLS-client failure must not
      // prevent the rest of the app (or this adapter's native fallback) from working.
      if (signal.aborted) throw error;
    }
  }
  return globalThis.fetch(url, { headers, signal, redirect: 'error' });
}

async function defaultFetchPage(url, signal) {
  const response = await fetchPageResponse(url, signal);
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return { status: response.status, text: '' };
  }
  return { status: response.status, text: await readBoundedText(response, MAX_PAGE_BYTES) };
}

function note(query, started, stage, ok = false, evidence = {}) {
  const ms = Date.now() - started;
  query.diag?.push({ adapter: ANIMESALT_SOURCE_ID, lane: 'anime-hls', ok, ms, detail: stage, ...evidence });
}

export function createAnimesaltAdapter(options = {}) {
  const env = sourceEnv();
  const enabled = options.enabled ?? (() => (env.ELFURA_ANIMESALT_ENABLED ?? '1') !== '0');
  const fetchPage = options.fetchPage ?? defaultFetchPage;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const resolveAniListIdentity = options.resolveAniListIdentity ?? createAnimeSaltIdentityResolver(fetchImpl);
  // Warm the optional TLS client during backend startup, not on the first
  // viewer's latency-sensitive AnimeSalt lookup.
  if (!options.fetchPage && enabled()) void optionalBrowserFetch();

  return {
    id: ANIMESALT_SOURCE_ID,
    label: 'Source 5',
    traits: ['animeEpisode'],
    discoveryTimeoutMs: 12_000,
    enabled,
    async resolve(query) {
      const started = Date.now();
      let stage = 'invalid-query';
      const finishEmpty = (reason, evidence = {}) => {
        note(query, started, reason, false, evidence);
        return empty();
      };
      const season = query.season ?? 1;
      const episode = query.episode ?? 1;
      if (
        !enabled() ||
        query.type !== 'tv' ||
        !/^\d{1,12}$/.test(String(query.tmdbId)) ||
        !Number.isSafeInteger(season) ||
        season < 1 ||
        season > 999 ||
        !Number.isSafeInteger(episode) ||
        episode < 1 ||
        episode > 5000
      ) {
        return finishEmpty('invalid-tv-query');
      }

      const signal = query.signal
        ? AbortSignal.any([query.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      let prefetchedPageController = null;
      try {
        const rawAniListId = query.anilistId === undefined || query.anilistId === null
          ? ''
          : String(query.anilistId).trim();
        if (rawAniListId && !/^\d{1,12}$/.test(rawAniListId)) {
          return finishEmpty('invalid-anilist-id');
        }
        // TMDB's season/episode selects and verifies its metadata. AniList keeps
        // its own episode number and has no season; do not translate between them.
        const aniListEpisode = query.anilistEpisode ?? episode;
        let route = rawAniListId
          ? animeSaltEpisodeRouteFromAniList(rawAniListId, aniListEpisode)
          : null;
        if (rawAniListId && !route) return finishEmpty('anilist-id-unmapped-or-ambiguous');

        // With an explicit AniList identity, the route is already known. Fetch
        // its page in parallel with TMDB metadata instead of waiting for both
        // TMDB calls before starting the first AnimeSalt request. Before the
        // player API is contacted, verify either the exact TMDB episode title
        // or the mapped series + AnimeSalt season/episode shown by the page.
        let pagePromise = null;
        if (route) {
          prefetchedPageController = new AbortController();
          const pageSignal = AbortSignal.any([signal, prefetchedPageController.signal]);
          const pageUrl = `${ANIMESALT_SITE_ORIGIN}/episode/${route.slug}/`;
          pagePromise = Promise.resolve()
            .then(() => fetchPage(pageUrl, pageSignal))
            .then(page => ({ page }), error => ({ error }));
        }

        stage = 'metadata';
        const meta = await query.resolveMetaFallback?.();
        // There is deliberately no country-of-origin or genre gate here. The
        // adapter used to refuse anything that was not confirmed Japanese
        // animation, which silently excluded Western animation (e.g. anything
        // on AniList with an English original language) from ever being asked.
        // Correctness now rests entirely on: the static TMDB-season → AniList
        // crosswalk (an unmapped season id ends here), the exact normalized
        // episode-title match against the catalogue page, and the liveness
        // probe before any lane is published.
        const episodeName = meta?.episodeName ?? '';
        if (!episodeName) {
          prefetchedPageController?.abort();
          return finishEmpty('metadata-unavailable');
        }

        // When no AniList ID was supplied, resolve a unique ID from the TMDB ID
        // and stable TMDB season ID. This does not change the independent AniList
        // episode route selected above when an explicit identity was supplied.
        if (!route) {
          stage = 'tmdb-id-mapping';
          const tmdbSeasonId = meta.seasons?.find((item) => item.seasonNumber === season)?.tmdbSeasonId;
          const anilistId = await resolveAniListIdentity(String(query.tmdbId), tmdbSeasonId, signal);
          if (!anilistId) return finishEmpty('tmdb-id-unmapped-or-ambiguous');
          route = animeSaltEpisodeRouteFromAniList(anilistId, aniListEpisode);
          if (!route) return finishEmpty('anilist-id-unmapped-or-ambiguous');
        }

        stage = 'episode-page';
        let page;
        if (pagePromise) {
          const result = await pagePromise;
          if ('error' in result) {
            if (signal.aborted) throw result.error;
            return finishEmpty('episode-page-unavailable');
          }
          page = result.page;
        } else {
          try {
            page = await fetchPage(`${ANIMESALT_SITE_ORIGIN}/episode/${route.slug}/`, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            return finishEmpty('episode-page-unavailable');
          }
        }
        if (!page || page.status !== 200 || !page.text) {
          return finishEmpty(page?.status ? `episode-page-http-${page.status}` : 'episode-page-unavailable');
        }
        const exactEpisodeTitle = animesaltMatchesEpisodeTitle(page.text, episodeName);
        const mappedRouteTitle = !exactEpisodeTitle && animesaltMatchesMappedRouteTitle(page.text, meta, route);
        if (!exactEpisodeTitle && !mappedRouteTitle) {
          // The diagnostics stream receives normalized text only: no page HTML,
          // provider URL, iframe, or upstream identifier leaves this adapter.
          const actualTitle = normalizeTitle(cleanAnimesaltEpisodePageTitle(page.text)).slice(0, 120);
          const expectedTitle = normalizeTitle(episodeName).slice(0, 120);
          return finishEmpty('episode-title-unconfirmed', {
            actualEpisodeTitle: actualTitle,
            expectedEpisodeTitle: expectedTitle,
          });
        }
        const episodeVerification = exactEpisodeTitle
          ? 'episode-title-exact'
          : 'mapped-series-season-episode';
        const pageHtml = page.text;
        stage = 'player-frame';
        const player = animesaltFindPlayer(pageHtml);
        if (!player) return finishEmpty('player-frame-unavailable');
        const playerUrl = new URL(player);
        const playerId = playerUrl.pathname.split('/').filter(Boolean).at(-1);
        if (!playerId) return finishEmpty('player-id-unavailable');

        stage = 'player-api';
        const api = new URL('/player/index.php', playerUrl.origin);
        api.search = new URLSearchParams({ data: playerId, do: 'getVideo' }).toString();
        const response = await fetchImpl(api, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Requested-With': 'XMLHttpRequest',
            Origin: playerUrl.origin,
            Referer: player,
          },
          body: new URLSearchParams({ hash: playerId, r: `${ANIMESALT_SITE_ORIGIN}/` }).toString(),
        });
        if (!response.ok) {
          try { await response.body?.cancel(); } catch { /* ignore */ }
          return finishEmpty(`player-api-http-${response.status}`);
        }
        const body = await readBoundedText(response, MAX_PLAYER_BYTES);
        if (!body) return finishEmpty('player-api-empty-or-oversize');

        stage = 'manifest-url';
        let payload;
        try { payload = JSON.parse(body); } catch { return finishEmpty('player-api-invalid-json'); }
        const rawManifest = typeof payload.videoSource === 'string'
          ? payload.videoSource
          : payload.securedLink;
        if (typeof rawManifest !== 'string' || !rawManifest.trim() || rawManifest.length > 8192) {
          return finishEmpty('manifest-missing');
        }
        let manifest;
        try { manifest = new URL(rawManifest, playerUrl.origin); } catch { return finishEmpty('manifest-invalid'); }
        if (
          manifest.protocol !== 'https:' ||
          manifest.username ||
          manifest.password ||
          !isSafeUpstreamUrl(manifest.href)
        ) {
          return finishEmpty('manifest-unsafe');
        }

        note(query, started, 'hls-candidate', true, {
          episodeVerification,
          mappedSeason: route.season,
          mappedEpisode: route.episode,
        });
        return {
          candidates: [{
            key: manifest.href,
            url: manifest.href,
            type: 'hls',
            quality: 'auto',
            rank: 20,
            headers: {
              'User-Agent': USER_AGENT,
              Referer: `${playerUrl.origin}/`,
              Origin: playerUrl.origin,
            },
          }],
        };
      } catch {
        prefetchedPageController?.abort();
        return finishEmpty(signal.aborted ? 'timeout' : `${stage}-unavailable`);
      }
    },
  };
}
