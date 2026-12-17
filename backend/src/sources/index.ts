/**
 * The source manifest — the only door into the registry
 * =====================================================
 *
 * A source exists in two places and nowhere else:
 *
 *   1. a module under ./sources/ that exports a `SourceAdapter` factory
 *   2. one entry in APPROVED_SOURCES below
 *
 * Nothing else may import a source module. The registry builds its adapter list
 * from this array and from nothing else, so an entry that is not here cannot
 * serve traffic. `backend/test/approved-source-contract.mjs` verifies the exact
 * manifest, each adapter's candidate parsing, and the Vidly media-origin ticket
 * boundary. Playback integration is exercised separately by resolver and relay
 * tests.
 *
 * The active board has six numbered lanes: Citadel/RiveStream, MultiMovies,
 * Nxsha, Vidly, the anime-episode adapter, and the R2 manifest lane. Source
 * 2's sampled live movie/TV identity and sealed-relay media-byte gates passed
 * in GitHub Actions run 46722059704; availability remains
 * title/upstream-dependent. Source 3–5 IDs remain unchanged. The registry
 * contains no numbered legacy-adapter imports; every source that can serve
 * traffic is declared below.
 *
 * Adding one, in order:
 *
 *   1. Write the adapter module. It reads its own settings from the environment
 *      (see `sourceEnv` below) so config.ts stays free of per-source keys.
 *   2. Add the entry here with deterministic parser/ticket coverage.
 *   3. `npm run build && npm test` — the source and the playback contract must
 *      pass before it can serve traffic.
 *   4. Only then commit.
 *
 * If the lane needs different behaviour from the player, set a `SourceTrait` on
 * the adapter (`aggregator`, `animeEpisode`, `hardSubtitle`, `slowManifest`,
 * `hevcFirst`) instead of adding a provider id to a list in `src/`. The traits
 * travel to the client with each option, and `backend/test/standing-rules.mjs`
 * fails the build if a concrete adapter import or a second source table comes
 * back into the registry or config.
 */
import { createCitadelAdapter } from './citadel.js';
import { createMultimoviesAdapter } from './multimovies.js';
import { createNxshaAdapter } from './nxsha.js';
import { createVidlyAdapter } from './vidly.js';
import { createAnimesaltAdapter } from './animesalt.js';
import { createProviderPoolAdapter } from './provider-pool.js';
import { createMovyAdapter } from './movy.js';
import { createAnixoAdapter } from './anixo.js';
/**
 * What a source may read: `process.env`, already carrying the `.env` overlay.
 * `hydrateProcessEnvFromDotEnv()` runs before any adapter is constructed
 * (backend/src/index.ts), and it never overwrites a real environment variable,
 * so this is the same precedence the rest of the app uses. Sources read their
 * own settings from here instead of growing a key per lane in BackendConfig.
 */
export function sourceEnv() {
    return process.env;
}
/**
 * The only adapters permitted to serve production traffic. Keep this array in
 * sync with the approved-source contract test; do not register research modules.
 */
export const APPROVED_SOURCES = [
    {
        id: 'source-1',
        envFlag: 'ELFURA_CITADEL_ENABLED',
        create: (fetchImpl?: typeof fetch) => createCitadelAdapter({ fetchImpl }),
        website: { name: 'RiveStream', url: 'https://www.rivestream.app' },
        // Probed on GitHub runners on 2026-11-24: both titles resolved and both
        // returned real segment bytes, twice, with no browser involved. They are the
        // titles the contract test must keep reproducing.
        probes: [
            { type: 'movie', tmdbId: '550' },
            { type: 'tv', tmdbId: '1399', season: 1, episode: 1 },
        ],
    },
    {
        id: 'source-2',
        envFlag: 'ELFURA_MULTIMOVIES_ENABLED',
        // Source 2 replaced legacy Greybox behind the same public ID. Bump this
        // identity whenever the provider implementation changes so stale health
        // switches/failures from Greybox cannot silently disable MultiMovies.
        healthVersion: 'multimovies-nama-v1',
        // The provider is used with permission and credited in THIRD-PARTY-NOTICES.md.
        // Sampled live movie/TV identity and full-relay media-byte gates passed in
        // GitHub Actions run 46722059704; this does not promise every title is available.
        create: (_fetchImpl?: typeof fetch) => createMultimoviesAdapter(),
        website: { name: 'MultiMovies (NAMA)', url: 'https://multimovies.wtf' },
        probes: [
            { type: 'movie', tmdbId: '372058' },
            { type: 'tv', tmdbId: '289517', season: 1, episode: 1 },
        ],
    },
    {
        id: 'source-3',
        envFlag: 'ELFURA_NXSHA_ENABLED',
        create: (fetchImpl?: typeof fetch) => createNxshaAdapter({ fetchImpl }),
        website: { name: 'Nxsha', url: 'https://nxsha.space' },
        // Query the complete server list returned for each title. Historical
        // title samples are probes only; they never define an allowlist, exclude
        // rive-* lanes, or cap how many advertised servers are asked.
        probes: [
            { type: 'movie', tmdbId: '550' },
            { type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
        ],
    },
    {
        id: 'source-4',
        envFlag: 'ELFURA_VIDLY_ENABLED',
        create: (fetchImpl?: typeof fetch) => createVidlyAdapter({ fetchImpl }),
        website: { name: 'Vidly', url: 'https://vidly.pro' },
        // Measured on a runner 2026-11-25: the manifest URL is in the watch page
        // markup, with no token and no decryption, on img./gzip.rousav.tech — hosts
        // that appear in no other source. Both titles were followed master → variant
        // → segment (206, 128 KiB each), and the TV master declares five TYPE=AUDIO
        // renditions including Hindi, Telugu, Tamil and Kannada.
        //
        // Its `/api/sources` answers 403 to a runner; that gate is real and this lane
        // does not use it. The page carries the stream.
        //
        // The third host these pages sometimes embed, dash-hls-bridge.john1mc
        // .workers.dev, is a refused third-party bridge (502) and is excluded by the
        // adapter's host allowlist, not by a preference rule.
        probes: [
            { type: 'movie', tmdbId: '550' },
            { type: 'tv', tmdbId: '1399', season: 1, episode: 1 },
        ],
    },
    {
        id: 'source-5',
        envFlag: 'ELFURA_ANIMESALT_ENABLED',
        create: (fetchImpl?: typeof fetch) => createAnimesaltAdapter({ fetchImpl }),
        website: { name: 'AnimeSalt', url: 'https://animesalt.cx' },
        // Qualified through the live registry, sealed relay, and Chromium for
        // Naruto and Jujutsu Kaisen S1E1/E2. This lane refuses movies, non-Japanese
        // animation, other seasons, and any episode whose exact TMDB title differs.
        probes: [
            { type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
            { type: 'tv', tmdbId: '95479', season: 1, episode: 1 },
        ],
    },
    {
        id: 'source-6',
        envFlag: 'ELFURA_PROVIDER_POOL_ENABLED',
        // Measured healthy provider pool behind the RiveStream discovery API
        // (lane list from the API's own /api/providers, matrix run 49947880876
        // on 2026-12-17): astron, asiacloud, fortress, primetime, primevids —
        // the only backends that both returned rows and served recognizable
        // manifest bytes across titles. ID-solid (TMDB id only). Each lane
        // ships behind its own kill switch (ELFURA_POOL_<NAME>_ENABLED) as
        // recorded in THIRD-PARTY-NOTICES.md. Replaces the retired VidSync R2
        // lane. Declared probes are the measured coverage canaries.
        create: (fetchImpl?: typeof fetch) => createProviderPoolAdapter({ fetchImpl }),
        website: { name: 'RiveStream Pool', url: 'https://www.rivestream.app/' },
        probes: [
            { type: 'movie', tmdbId: '693134' },
            { type: 'movie', tmdbId: '550' },
            { type: 'tv', tmdbId: '119051', season: 1, episode: 1 },
        ],
    },
    {
        id: 'source-7',
        envFlag: 'ELFURA_ANIXO_ENABLED',
        create: (fetchImpl?: typeof fetch) => createAnixoAdapter({ fetchImpl }),
        website: { name: 'AniXo', url: 'https://anixo.buzz' },
        // Anime-only sub/dub lane: TMDB -> api.ani.zip -> AniList (no title
        // search), then the megacloud getSources API for servers 1-3 on both
        // tracks. Qualified on GitHub runners 2026-12-16: 14/14 titles sub+dub,
        // 3/3 servers verified as real HLS per track, 0 x 403.
        probes: [
            { type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
            { type: 'tv', tmdbId: '95479', season: 1, episode: 1 },
        ],
    },
    {
        id: 'source-8',
        envFlag: 'ELFURA_MOVY_ENABLED',
        // movy.sx direct source infrastructure (api.wecollege.net): seed +
        // sixteen city shards + stream-cipher payloads, merged best-first.
        // Direct-JSON, ID-solid (TMDB id only; title/year are metadata params
        // resolved BY that id). Bench `backend/test/source8-research.mjs`
        // measured10/10 canaries with live HLS bytes in two consecutive runs
        // (49976478745, 49977513275): every title carries1080p +2160p ladder
        // labels and dub rows (en/es/fr/ja/de measured),0%5xx. Cipher port
        // validated against kari's (MIT) known-answer vector.
        create: (fetchImpl?: typeof fetch) => createMovyAdapter({ fetchImpl }),
        website: { name: 'Movy', url: 'https://www.movy.sx/' },
        probes: [
            { type: 'movie', tmdbId: '550' },
            { type: 'movie', tmdbId: '693134' },
            { type: 'tv', tmdbId: '1399', season: 1, episode: 1 },
            { type: 'tv', tmdbId: '37854', season: 1, episode: 10 },
        ],
    },
];
/** Ids of the approved sources, for logs and for the contract test. */
export function approvedSourceIds() {
    return APPROVED_SOURCES.map((source) => source.id);
}
