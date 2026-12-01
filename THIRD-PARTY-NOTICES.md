# Third-party attributions and permissions

## NAMA MultiMovies provider

The Elfura Source 2 extractor in `backend/src/sources/multimovies-provider.ts` is adapted from NAMA's `providers/multimovies.js` (version 1.3.1), from [`mayurgj/nama` at commit `63298475847880dcc675b98e094212173c7b7a45`](https://github.com/mayurgj/nama/tree/63298475847880dcc675b98e094212173c7b7a45). The pinned upstream file's SHA-256 is `c1dadbd591b8295d8f75c232ab052aa4fc12b8632f6d2b1a0ffbacae1e47b401`.

**Attribution:** NAMA / mayurgj, MultiMovies provider. Used with permission granted by NAMA's Lead Developer, Samir Patel, for use of NAMA's GitHub repositories with attribution. This is a record of that permission and credit. This permission is **not an open-source license**; it does not state that the upstream repository is open source or expand the permission beyond what NAMA granted.

Elfura-specific changes include using Elfura's TMDB metadata/configuration instead of the provider's embedded TMDB key; retaining original HTTPS HLS master URLs rather than generated cross-host `data:` playlists; using request-scoped guarded public egress with bounded redirects, concurrency, body sizes, and timeouts; filtering candidates and headers at the Source 2 adapter boundary; and suppressing URL-bearing provider logs. MultiMovies is integrated under the generic public ID `source-2`; its movie/TV identity and complete playback-relay qualification remain incomplete. Integration is not a qualification claim.
