import anilistToAnimeSalt from './animesalt-data/anilist-to-animesalt.json' with { type: 'json' };

/** AnimeAPI publishes a complete TSV so consumers can detect ambiguous crosswalk rows. */
export const ANIME_ID_MAPPING_ORIGIN = 'https://animeapi.my.id';
export const ANIME_ID_MAPPING_PATH = '/animeapi.tsv';
export const ANILIST_TO_ANIMESALT_SOURCE =
  'https://github.com/nyyrox2/Zenkai/blob/4b4cd9df681ef044ad2eee7dd0e8fd4f263c5bfd/public/anime-mapping.json';

const MAPPING_TIMEOUT_MS = 6_000;
const MAX_MAPPING_BYTES = 12 * 1024 * 1024;
const MAPPING_CACHE_TTL_MS = 12 * 60 * 60_000;
const MAPPING_FAILURE_TTL_MS = 60_000;
const SALT_ID_RE = /^[a-z0-9][a-z0-9-]{0,119}$/;
const anilistMap = anilistToAnimeSalt as Record<string, unknown>;

type CrosswalkIndex = {
  byTmdbId: Map<string, Set<string>>;
  byTmdbSeasonId: Map<string, Set<string>>;
  rows: number;
};

type SaltRouteEntry = {
  saltId: string;
  season: number | null;
  startEpisode: number;
  episodeOffset?: number;
  isMovie?: boolean;
};

export interface AnimeSaltEpisodeRoute {
  anilistId: string;
  saltId: string;
  season: number;
  episode: number;
  slug: string;
}

function positiveId(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return /^\d{1,12}$/.test(text) && Number(text) > 0 ? text : null;
}

function addIndexValue(index: Map<string, Set<string>>, key: string, value: string): void {
  let values = index.get(key);
  if (!values) {
    values = new Set<string>();
    index.set(key, values);
  }
  values.add(value);
}

/** Walk TSV records without treating quoted tabs or newlines as delimiters. */
function visitTsvRows(text: string, visit: (fields: string[]) => void): boolean {
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (quoted) {
      if (character === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === '\t') {
      row.push(field);
      field = '';
    } else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      visit(row);
      row = [];
      field = '';
    } else {
      field += character;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    visit(row);
  }
  return !quoted;
}

/** Parse only identity columns from the upstream TSV; no provider titles are retained. */
export function parseAnimeApiTsvCrosswalk(text: string): CrosswalkIndex | null {
  if (typeof text !== 'string' || text.length === 0 || !text.endsWith('\n')) return null;
  const byTmdbId = new Map<string, Set<string>>();
  const byTmdbSeasonId = new Map<string, Set<string>>();
  let header: Map<string, number> | null = null;
  let rows = 0;
  let expectedColumns = 0;
  let validHeader = false;
  let malformedRows = false;

  const wellFormed = visitTsvRows(text, (fields) => {
    if (!header) {
      expectedColumns = fields.length;
      header = new Map(fields.map((name, index) => [
        index === 0 ? name.replace(/^\uFEFF/, '').trim() : name.trim(),
        index,
      ]));
      validHeader = ['anilist', 'themoviedb', 'themoviedb_season_id', 'themoviedb_type']
        .every((name) => header!.has(name));
      return;
    }
    if (!validHeader) return;
    if (fields.length !== expectedColumns) {
      malformedRows = true;
      return;
    }

    const get = (column: string): string => fields[header!.get(column)!]?.trim() ?? '';
    const tmdbId = positiveId(get('themoviedb'));
    const anilistId = positiveId(get('anilist'));
    if (!tmdbId || !anilistId || get('themoviedb_type').toLowerCase() !== 'tv') return;
    rows++;
    addIndexValue(byTmdbId, tmdbId, anilistId);
    const tmdbSeasonId = positiveId(get('themoviedb_season_id'));
    if (tmdbSeasonId) addIndexValue(byTmdbSeasonId, `${tmdbId}:${tmdbSeasonId}`, anilistId);
  });

  if (!wellFormed || malformedRows || !header || !validHeader || rows === 0) return null;
  return { byTmdbId, byTmdbSeasonId, rows };
}

/**
 * Return all candidate AniList IDs for an exact TMDB TV identity. A populated
 * TMDB-season key takes precedence over the series-wide fallback, including
 * when it contains multiple candidates; callers must fail closed on ambiguity.
 */
export function animeApiAniListCandidates(
  index: CrosswalkIndex,
  tmdbId: string,
  tmdbSeasonId?: string | number | null,
): string[] {
  const normalizedTmdbId = positiveId(tmdbId);
  if (!normalizedTmdbId) return [];
  const normalizedSeasonId = positiveId(tmdbSeasonId);
  if (normalizedSeasonId) {
    const exactSeason = index.byTmdbSeasonId.get(`${normalizedTmdbId}:${normalizedSeasonId}`);
    if (exactSeason?.size) return [...exactSeason].sort();
  }
  return [...(index.byTmdbId.get(normalizedTmdbId) ?? [])].sort();
}

export function uniqueAnimeApiAniListId(
  index: CrosswalkIndex,
  tmdbId: string,
  tmdbSeasonId?: string | number | null,
): string | null {
  const candidates = animeApiAniListCandidates(index, tmdbId, tmdbSeasonId);
  return candidates.length === 1 ? candidates[0] : null;
}

function boundedPositiveInteger(value: unknown, max: number): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

function readSaltEntries(anilistId: string): SaltRouteEntry[] {
  const raw = anilistMap[anilistId];
  const values = Array.isArray(raw) ? raw : [raw];
  const entries: SaltRouteEntry[] = [];
  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const saltId = typeof row.saltId === 'string' ? row.saltId.trim().toLowerCase() : '';
    const season = row.season === null
      ? null
      : row.season === undefined
        ? 1
        : boundedPositiveInteger(row.season, 999);
    const startEpisode = boundedPositiveInteger(row.startEpisode ?? 1, 5000);
    const episodeOffset = row.episodeOffset === undefined
      ? undefined
      : Number(row.episodeOffset);
    if (
      !SALT_ID_RE.test(saltId) ||
      startEpisode === null ||
      (row.season !== null && season === null) ||
      (episodeOffset !== undefined && (!Number.isSafeInteger(episodeOffset) || Math.abs(episodeOffset) > 5000))
    ) {
      continue;
    }
    entries.push({
      saltId,
      season,
      startEpisode,
      ...(episodeOffset === undefined ? {} : { episodeOffset }),
      ...(row.isMovie === true ? { isMovie: true } : {}),
    });
  }
  return entries;
}

/**
 * Follow Zenkai's published AniList → AnimeSalt mapping semantics using the
 * supplied AniList episode number (or the TMDB-local number as its fallback).
 * Long-running entries can map ranges across multiple AnimeSalt seasons.
 */
export function animeSaltEpisodeRouteFromAniList(
  rawAniListId: string | number,
  episode: number,
  absoluteEpisode: number = episode,
): AnimeSaltEpisodeRoute | null {
  const anilistId = String(rawAniListId).trim();
  if (!/^\d{1,12}$/.test(anilistId)) return null;
  const requestedEpisode = boundedPositiveInteger(episode, 5000);
  const requestedAbsoluteEpisode = boundedPositiveInteger(absoluteEpisode, 5000);
  if (requestedEpisode === null || requestedAbsoluteEpisode === null) return null;

  const entries = readSaltEntries(anilistId);
  if (!entries.length) return null;
  // The caller's AniList episode number is authoritative when supplied. When
  // absent, the adapter passes the TMDB-local number as this same fallback.
  const mappingEpisode = requestedAbsoluteEpisode;
  const sorted = [...entries].sort((a, b) => b.startEpisode - a.startEpisode);
  const selected = sorted.find((entry) => mappingEpisode >= entry.startEpisode);
  if (!selected || selected.isMovie || selected.season === null || !SALT_ID_RE.test(selected.saltId)) {
    return null;
  }

  const sameStart = sorted.filter((entry) => entry.startEpisode === selected.startEpisode);
  const routeKeys = new Set(sameStart.map((entry) =>
    `${entry.saltId}|${entry.season}|${entry.episodeOffset ?? ''}|${entry.isMovie ? 'movie' : 'tv'}`,
  ));
  if (routeKeys.size > 1) return null;

  const finalEpisode = selected.episodeOffset === undefined
    ? mappingEpisode
    : Math.max(1, mappingEpisode + selected.episodeOffset);
  if (!Number.isSafeInteger(finalEpisode) || finalEpisode < 1 || finalEpisode > 5000) return null;

  return {
    anilistId,
    saltId: selected.saltId,
    season: selected.season,
    episode: finalEpisode,
    slug: `${selected.saltId}-${selected.season}x${finalEpisode}`,
  };
}

async function readBoundedText(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > MAX_MAPPING_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_MAPPING_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(part.value);
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Create a bounded, coalesced resolver that reads the full AnimeAPI TSV. The
 * full feed is intentional: its single-ID route returns the first match and
 * cannot prove that a TMDB identity is unambiguous.
 */
export function createAnimeSaltAniListResolver(fetchImpl: typeof fetch = globalThis.fetch) {
  let cached: { expiresAt: number; index: CrosswalkIndex } | null = null;
  let failureExpiresAt = 0;
  let inFlight: Promise<CrosswalkIndex | null> | null = null;

  const loadIndex = (): Promise<CrosswalkIndex | null> => {
    const now = Date.now();
    if (cached && now < cached.expiresAt) return Promise.resolve(cached.index);
    if (now < failureExpiresAt) return Promise.resolve(null);
    if (inFlight) return inFlight;

    inFlight = (async () => {
      const timeout = AbortSignal.timeout(MAPPING_TIMEOUT_MS);
      try {
        const response = await fetchImpl(new URL(ANIME_ID_MAPPING_PATH, ANIME_ID_MAPPING_ORIGIN), {
          method: 'GET',
          redirect: 'error',
          signal: timeout,
          headers: {
            Accept: 'text/tab-separated-values, text/plain;q=0.9, */*;q=0.1',
            'User-Agent': 'Elfura/1.0 (+https://github.com/themithology/Elfura)',
          },
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          failureExpiresAt = Date.now() + MAPPING_FAILURE_TTL_MS;
          return null;
        }
        const text = await readBoundedText(response);
        const index = text ? parseAnimeApiTsvCrosswalk(text) : null;
        if (!index) {
          failureExpiresAt = Date.now() + MAPPING_FAILURE_TTL_MS;
          return null;
        }
        cached = { expiresAt: Date.now() + MAPPING_CACHE_TTL_MS, index };
        failureExpiresAt = 0;
        return index;
      } catch {
        failureExpiresAt = Date.now() + MAPPING_FAILURE_TTL_MS;
        return null;
      }
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return async (
    tmdbId: string,
    tmdbSeasonId?: string | number | null,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    if (signal?.aborted) return null;
    if (!positiveId(tmdbId)) return null;
    const normalizedSeasonId = tmdbSeasonId === undefined || tmdbSeasonId === null
      ? undefined
      : positiveId(tmdbSeasonId);
    if (tmdbSeasonId !== undefined && tmdbSeasonId !== null && !normalizedSeasonId) return null;
    const index = await loadIndex();
    if (signal?.aborted || !index) return null;
    return uniqueAnimeApiAniListId(index, tmdbId, normalizedSeasonId);
  };
}
