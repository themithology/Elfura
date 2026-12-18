# Source 5 follow-up and anime alternative screen — 2026-12-14

## Source 5: what the evidence says

The earlier extended production audit (`50169454999`) did not connect its one brief `bufferAppendNoProgress` to a Source 5 request. The new attributed run (`50244628206`, TV `46260`, check `154965173087`) provides that connection: while `source-5` was active, two HLS media-fragment requests completed HTTP 200 with `text/css`; additional main/audio fragment requests completed HTTP 200 with `application/javascript` and `font/woff`; other main-fragment requests timed out (XHR status 0). Those MIME types are incompatible with ordinary media fragments. That run captured headers and HLS request class, not payload bytes, so it could not yet exclude a valid segment that the provider mislabeled. The same source produced repeated `waiting` spans (4.3s, 0.6s, then 14.9s), `bufferStalledError`, and a 19.1s measured stall total before playback moved to Source 7 and advanced again. The relay report was filtered to the source active when each request started, and the HLS event queue identified media-fragment requests separately from playlists.

**Evidence-based cause:** Source 5's HLS child media requests receive HTTP 200 with CSS/JavaScript/font MIME types or time out, while the relay currently forwards those responses as successful media fragments. This response/stream mismatch correlates with the observed buffer-stall events; it is distinct from an upstream 403/404 authorization/missing-resource failure in this attributed sample. A signature-only follow-up is now capturing whether those bytes are genuinely static payloads or valid media mislabeled by the provider. In either case, treating the MIME mismatch as successful media is unsafe: the relay needs to reject clear static assets or sniff and normalize a proven media signature. The host/provider side remains unreliable, and the relay's MIME-blind success path is a confirmed Elfura-side defect.

A second measured gap is recovery latency: two repeated 404s or 502s can cost a full third HLS retry before the current three-error policy fails over. Also, buffering history previously triggered immediate failover only on the transition into the prone threshold; if that edge occurred while a probe was active or the source was already marked prone, later stalls could keep recovering on the same lane. These are player-side contributors to repeat mid-playback stalls.

### Bounded mitigation added

`backend/src/relay.ts` now rejects CSS, JavaScript, font, and JSON payloads on media-segment tickets with a no-store 502 instead of passing them through as successful A/V. Legitimate media types—including image-wrapped transport segments handled by the existing unwrapping path—remain supported. The fixture regression in `backend/test/nxsha-referer-fallback.mjs` proves a CSS-as-segment response is rejected, while a valid HLS segment still passes. Transient retries remain bounded to two attempts with 150 ms then 350 ms backoff: playlists retry 408/425/429 and 5xx; media retries 502/503/504; 403 keeps the explicit Referer fallback and is never generically retried.

On the player side, repeated fragment 404/relay 502 responses now trigger failover after two events in 20 seconds (the relay already retries 502 upstream), and a new stall on a source already marked buffering-prone also triggers failover when alternatives exist. Unit regressions cover both conditions. Local backend build, typechecks, and focused relay/player regressions pass. Production verification of the backend deployment is not available from this branch alone—the live production relay has not been redeployed. The dedicated Source 5-only Actions lane now has a transparent Playwright network shim that maps live CSS/JS/font segment responses to the same 502 contract as the branch relay, allowing the real production source plus current player bundle to test prompt failover and fallback progress. The local relay fixture independently verifies the actual backend code. Do not describe the live production service as fixed until the backend change is deployed there. The probe stores only same-origin status/content-type/timing, HLS request kind, source ID, and a bounded media-signature class; it never retains ticket queries, response bodies, or headers.

## Correction: Hindi dub is mandatory

The previous screen over-weighted generic multilingual English/Japanese evidence. That was the wrong target. A candidate is now considered relevant only if it can provide an **episode-level Hindi dub** as part of its multi-language offering; Japanese/English-only sources such as ReAnime do not meet the user's goal. Hindi labels or static language parser claims still need live track/audio evidence.

Two Hindi-focused code leads surfaced in a fresh static GitHub screen; neither is qualified:

- **HindiAnime / `beatanime-hindidubbed/beat-anime-stream`** has frontend code calling an API route with an explicit `anilistId`, season and episode, and filters results to two named providers. The code describes Hindi-stream sources, but this is not verified Hindi audio or a stable/reusable API: the repository has no declared license, the API pool is configured elsewhere, and no stream was tested through Elfura. This is the better ID-shaped lead to investigate, not an integration recommendation.
- **AnimeDekho / `sanilili/Anilili`** has MIT-0-licensed client code describing a Hindi/multi-audio catalogue and exposing Hindi as its audio field; it notes a Japanese track may be present in the same file. Its catalog resolver searches the source by AniList-derived title rather than resolving the AniList ID directly, and the code intentionally returns embeds because direct extracted streams may be short-lived/rejected. This fails the strict ID-first and direct smooth-playback gates without additional evidence.

The public `viptv-org/vsources` ReAnime screen below remains documented as a negative control only; its observed Japanese/English tracks do not satisfy the Hindi requirement.

## Alternative anime source screen: `viptv-org/vsources`

The public project has an unusually useful bounded provider audit and ID-mapping implementation, so it merits a desk screen. The pinned final SDK revision recorded in that audit is `4195c1d71d155270738ff52343e9e2b3c7f6433a`; the measured ReAnime worker binary came from `b9b84e9f949839010257f52ba88e226f1bf2c9d0` (the report explicitly does not claim a newly built final-revision binary).

Primary research records:

- [Provider qualification report](https://github.com/viptv-org/vsources/blob/main/docs/audits/anime-provider-qualification.md)
- [Sanitized measurements](https://github.com/viptv-org/vsources/blob/main/docs/audits/anime-provider-measurements.json)

The report says the worker accepted numeric TMDB IDs and used canonical mappings to AniList/MAL identities. On one verified Frieren S1E2 fixture, ReAnime resolved all four fresh/reused samples. The decoder selected an English-tagged track for the English request and a Japanese-tagged default track for ordinary playback. This is meaningful **two-language track-selection evidence**, but not evidence of the five-track / three-language breadth measured for Elfura Source 5.

Both ReAnime decodes hit the report's 16 MiB card limit after 6.465 seconds of decoded audio/video, below its 8-second target. Full playback and deployed/device relay behavior were therefore inconclusive. The report's AnimeKai/AnikotoTV follow-up also does not qualify an alternative: their successful decode relied on an isolated FFmpeg extension-policy override, their audio was not independently identified as spoken language, and neither established Source 5-level language breadth or sustained deployed playback. Their discovery results are research evidence only.

**Decision: do not add Source 8 from this screen.** ReAnime is a worthwhile lead for an isolated compatibility experiment, not a qualified replacement or improvement under Elfura's current evidence gates. It has not been integrated or live-probed from Elfura.

## Validation and remaining gate

- Passed locally after the MIME guard: `npm run build:backend`, `npm run typecheck`, `node backend/test/nxsha-referer-fallback.mjs`, `node backend/test/stream-ticket-binding.mjs`, `node backend/test/vidly-restricted-origin.mjs`, `node backend/test/player-audio-engine.mjs`, and `node backend/test/player-buffering-history.mjs`.
- The six-minute Source 5-only production lane in Actions run `50244628206` passed before the MIME guard landed and supplied the cause evidence above. The run also exercised Source 5 in the phase-2/3 job. The workflow's unrelated TV `1399` phase-2 job failed, so the overall matrix was red even though both TV `46260` phase-3 jobs passed.
- The latest relay MIME rejection and faster player response have not yet been run in GitHub Actions. The next gate is the same TV `46260` Source 5-only lane: confirm static assets are converted to a 502, source switches without a prolonged wait, and the fallback source's media time advances. A local fixture pass is not production verification.
