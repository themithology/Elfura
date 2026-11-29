# Source 5 production acceptance

AnimeSalt was historically Source 28 and was kept test-only until its live qualification passed. The operator has now approved the qualified adapter for production registration as **Source 5**. The public manifest, player, and playback responses use only generic IDs and labels (`source-5`, `Source 5`); provider names and upstream stream URLs stay inside the backend, and streams remain sealed behind Elfura's relay.

## Production contract

1. The manifest has exactly five registered source IDs, and the full offline regression suite and deployment/archive checks pass.
2. Source 5 remains TV-season-1-only. It requires TMDB metadata confirming Japanese animation, a numeric AniList identity, and an exact normalized episode-title match before contacting the player API. AnimeSalt routes are constructed from ID mappings, never from display or original titles.
3. An AniList ID supplied on the outer Elfura embed URL or backend playback request is accepted as an explicit identity override. Otherwise, the backend reads AnimeAPI's complete `animeapi.tsv` crosswalk, prefers an exact TMDB TV ID + internal season ID match, and falls back to a series-wide identity only when it is unique. The direct AnimeAPI lookup route is deliberately not used because its implementation returns the first matching row and cannot establish uniqueness. Missing, malformed, ambiguous, unsupported-season, and non-anime cases fail closed. The route's `season` and `episode` remain TMDB values; optional `anilistEpisode` is the absolute AniList series episode number for that same item and is used by Source 5 instead of assuming the two episode numbers match.
4. The AniList-to-AnimeSalt routes come from Zenkai's pinned `public/anime-mapping.json` snapshot. Ambiguous or missing AnimeSalt entries also fail closed. For example, the checked AnimeAPI snapshot maps Naruto TV `46260`, TMDB season `54573`, uniquely to AniList `20`; Jujutsu Kaisen TV `95479`, season ID `135856`, has AniList candidates `113415` and `209895` and is therefore rejected unless the caller explicitly supplies its AniList ID.
5. Audio languages are not claimed by the adapter. The production liveness/manifest pipeline discovers them dynamically.
6. Real-source acceptance runs only in GitHub Actions. The live browser check resolves Naruto S1E1/E2 through the automatic unambiguous crosswalk and Jujutsu Kaisen S1E1/E2 with explicit AniList ID `113415`; it verifies each sealed HLS manifest and its multi-audio evidence, exercises the full backend relay, and checks decoded video, audio switching, seeking, and distinct episode frames in Chromium.
7. The Pterodactyl archive declares `wreq-js@3.2.0` as an **optional** dependency for the catalogue page's TLS fingerprint. The player API remains on Node fetch, and missing/unloadable `wreq-js` falls back to Node fetch without preventing boot or disabling the other four sources.

## Mapping data and licensing

- `backend/src/sources/animesalt-data/anilist-to-animesalt.json` is copied from Zenkai at commit `4b4cd9df681ef044ad2eee7dd0e8fd4f263c5bfd`. Its accompanying `LICENSE.txt` preserves the upstream MIT notice.
- TMDB-to-AniList identity candidates are fetched on demand from AnimeAPI's `/animeapi.tsv` endpoint, held in memory for up to 12 hours, and bounded to 12 MiB. The TSV is not bundled or written to disk. AnimeAPI describes its relation database as ODbL 1.0 plus DbCL 1.0 and requests attribution to AnimeAPI and its upstream [Anime Offline Database](https://github.com/cedya77/anime-offline-database); the full feed is used here to enumerate candidates rather than trust a first-row lookup. See the upstream [AnimeAPI repository](https://github.com/nattadasu/animeApi) and [database license](https://github.com/nattadasu/animeApi/blob/v3/LICENSE-ODbL).
- A failed, oversized, malformed, or unavailable feed produces no mapping. Failed fetches are briefly backoff-cached; successful IDs are used only after the exact episode page title is independently confirmed.

The qualification workflow and offline safety contract are in `.github/workflows/animesalt-qualification.yml`, `backend/test/animesalt-source-contract.mjs`, and `backend/test/animesalt-live-browser.mjs`. No real-origin probe is run locally; the GitHub Actions qualification must be rerun after changes to the production adapter.

## Evidence and caveats

The prior implementation passed one full Actions qualification run, [46179684881](https://github.com/themithology/Elfura/actions/runs/46179684881), after earlier live failures [46178892819](https://github.com/themithology/Elfura/actions/runs/46178892819) and [46179277264](https://github.com/themithology/Elfura/actions/runs/46179277264). That green result covered four episodes with full relay and Chromium playback; it does **not** qualify this new ID-mapping path and is not a stability guarantee.

The separate approved-source baseline [46177473879](https://github.com/themithology/Elfura/actions/runs/46177473879) passed Fight Club but still had unresolved relay-byte failures for Game of Thrones S1E1 and Naruto S1E1. Those failures were not diagnosed as caused by AnimeSalt, and adding Source 5 does not claim to fix them. A new real-source/relay/browser Actions verification is expected after changes to the production adapter.

Registering Source 5 is a code integration only. It does not deploy the archive or change a running VPS.
