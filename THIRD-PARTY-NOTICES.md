# Third-party attributions and permissions

## NAMA MultiMovies provider

The Elfura Source 2 extractor in `backend/src/sources/multimovies-provider.ts` is adapted from NAMA's `providers/multimovies.js` (version 1.3.1), from [`mayurgj/nama` at commit `63298475847880dcc675b98e094212173c7b7a45`](https://github.com/mayurgj/nama/tree/63298475847880dcc675b98e094212173c7b7a45). The pinned upstream file's SHA-256 is `c1dadbd591b8295d8f75c232ab052aa4fc12b8632f6d2b1a0ffbacae1e47b401`.

**Attribution:** NAMA / mayurgj, MultiMovies provider. Used with permission granted by NAMA's Lead Developer, Samir Patel, for use of NAMA's GitHub repositories with attribution. This is a record of that permission and credit. This permission is **not an open-source license**; it does not state that the upstream repository is open source or expand the permission beyond what NAMA granted.

Elfura-specific changes include using Elfura's TMDB metadata/configuration instead of the provider's embedded TMDB key; retaining original HTTPS HLS master URLs rather than generated cross-host `data:` playlists; using request-scoped guarded public egress with bounded redirects, concurrency, body sizes, and timeouts; filtering candidates and headers at the Source 2 adapter boundary; and suppressing URL-bearing provider logs. MultiMovies is integrated under the generic public ID `source-2`; its movie/TV identity and complete playback-relay qualification remain incomplete. Integration is not a qualification claim.

## RiveStream provider pool (Source 6 lanes)

The Source 6 adapter in `backend/src/sources/provider-pool.ts` queries the same RiveStream discovery API as Source 1, restricted to five lanes — `astron`, `asiacloud`, `fortress`, `primetime`, `primevids` — taken from the provider's documented lane list (the API's own `/api/providers`, measured returning n=20 lanes on 2026-12-17). Promotion is evidence-based: research run 49947880876 measured per-lane row yield, manifest probe status, quality and language labels across a movie canary (TMDB 550) and an anime-TV canary (TMDB 119051); those five were the only lanes that both returned rows and served recognizable manifest bytes (arcturus/electra return rows but deny manifests with 403; the remaining lanes answer empty or time out). Requests are ID-solid: the adapter carries TMDB ids only and contains no title-search path.

**Permission record:** covered by the RiveStream API permission recorded below (API use, bot whitelisted for unthrottled access). Per that record's expansion clause, each new lane is recorded here before it ships and ships behind its own kill switch: `ELFURA_POOL_ASTRON_ENABLED=0`, `ELFURA_POOL_ASIACLOUD_ENABLED=0`, `ELFURA_POOL_FORTRESS_ENABLED=0`, `ELFURA_POOL_PRIMETIME_ENABLED=0`, `ELFURA_POOL_PRIMEVIDS_ENABLED=0`, plus the pool-wide `ELFURA_PROVIDER_POOL_ENABLED=0`. This is an API-use record, **not** a content license from any rightsholder; no open-source license is claimed for upstream content and no credentials are stored in this repository. The lane is integrated under the generic public ID `source-6`; playback output carries only generic IDs/labels and sealed relay tickets. This section replaces the retired R2 manifest provider record, whose lane no longer ships.

## RiveStream discovery API (Source 1 discovery host)

The Source 1 adapter in `backend/src/sources/citadel.ts` queries a third-party discovery API hosted on `scrapper.rivestream.app` and relays the validated, signed HLS rows it returns.

**Permission record:** the operator represented on 2026-11-26 that email authorization was received from the host operator granting TheOGPirateBot permission to use the RiveStream API, with the bot whitelisted for unthrottled access; the represented email grants API use permission only and is **not** a content license from any rightsholder, and Elfura has not independently verified the email (no sender headers retained). Any expansion beyond the existing approved adapter — including switching Source 1 to other lanes or adding lanes served by that API — requires the provider's documented lane list and will be recorded here per lane, each behind its own kill switch, before it ships. No credentials of any kind are stored in this repository.

## Subtitle renderer assets

Elfura bundles the following additional assets and libraries for subtitle playback:

- **`@jellyfin/libass-wasm` 4.2.4 / SubtitlesOctopus** — the MIT wrapper notice is in [`public/licenses/SubtitleOctopus-MIT.txt`](public/licenses/SubtitleOctopus-MIT.txt); the upstream component attribution inventory is in [`public/licenses/libass-COPYRIGHT.txt`](public/licenses/libass-COPYRIGHT.txt), with a shipped summary in [`public/licenses/README.txt`](public/licenses/README.txt). The package metadata declares the combined terms `LGPL-2.1-or-later AND (FTL OR GPL-2.0-or-later) AND MIT AND MIT-Modern-Variant AND ISC AND NTP AND Zlib AND BSL-1.0` for the bundled renderer and WebAssembly components. The worker JavaScript, WASM, and bundled default WOFF2 in `public/libass/` are copied from that pinned package's `dist/js/` artifacts. Review the full upstream terms/source and applicable license obligations before redistributing these components; this notice is not a legal conclusion about compliance.
- **Fredoka 500 (Medium)** — [`public/licenses/Fredoka-OFL-1.1.txt`](public/licenses/Fredoka-OFL-1.1.txt), SIL Open Font License 1.1. The bundled WOFF/WOFF2 font files are from `@fontsource/fredoka`.

Vite copies the worker/WASM into `dist/libass/` (or `dist/lib/libass/` for the library build) and these license files into `dist/licenses/` (or `dist/lib/licenses/`). The Pterodactyl ZIP includes the contents of `dist/` and this `THIRD-PARTY-NOTICES.md`.
