# Source 5 follow-up and anime alternative screen — 2026-12-14

## Source 5: what the evidence says

The extended production browser audit (`50169454999`, TV `46260`) sustained Source 5 playback for **126.68 seconds**. It observed one `waiting` event of about **2.25 seconds**, a 4% sampled buffering fraction, and one non-fatal HLS `bufferAppendNoProgress`. It did **not** reproduce the earlier repeated-stall pattern or trigger failover. The same browser session recorded relay 403/502 responses, but the audit did not tie those responses to a particular Source 5 master/child playlist or media segment. This is recovery evidence, not proof that the upstream issue is fixed.

Source 5's resolver returns an HLS candidate with the player host's `Origin`, `Referer`, and User-Agent; the stream is then served through Elfura's sealed relay. An HTTP 403 and an HTTP 502 do not have the same likely cause: 403 can be an access/referrer/token denial, while 502 can be a transient edge/upstream failure. The existing evidence does not identify which Source 5 request, if any, produced the observed failures. Do not mask a 403 or claim that its cause has been repaired based on a generic retry.

### Bounded mitigation added

`backend/src/relay.ts` now retries bounded transient responses for both playlists and media tickets, with at most two retries using 150 ms then 350 ms backoff. Playlist requests retry 408/425/429 and 5xx; media requests retry 502/503/504. The playlist retry can add at most 500 ms before the existing source-switch path. 403 continues through the explicit Referer fallback only and is not retried as a generic transient.

The fixture regression in `backend/test/nxsha-referer-fallback.mjs` simulates a playlist 502 followed by a valid HLS master and checks recovery after exactly one bounded retry. Local backend build, typechecks, and focused relay regressions pass. The production browser probe now records same-origin relay status/content type/timing plus sanitized relay error classes, attributes requests to the target source being exercised, and records source-tagged stall spans and HLS errors; signed ticket values, bodies, and headers are not retained. A dedicated 6-minute Source 5-only production job has been added so the evidence can include repeated mid-playback stalls. These changes prepare a reliable investigation; the retry is a bounded resilience mitigation, not an identified root-cause fix. The actual cause remains open until the new production run identifies which request kind (master/child/segment) and response outcome correlates with Source 5 stalls, followed by a verified fix.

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

- Passed locally: `npm run build:backend` and `npm run typecheck`.
- Passed locally: `node backend/test/nxsha-referer-fallback.mjs` (including the new manifest-502 recovery case); the same test also passed as part of `npm test`.
- Full `npm test` stopped later in the existing `backend/test/roxy.mjs` at a null `window.__ELFURA_BOOT__` regex match. The preceding Source 5/relay contract and player buffering tests passed; this failure does not establish a relay regression.
- GitHub Actions production verification is pending. The new dedicated matrix lane targets TV `46260`, Source 5 only, and samples up to 180 two-second intervals (six minutes) to expose repeat stalls while retaining Source 3 and other existing matrix coverage.
- This is an investigation run, not a passing result. Use the attributed relay response evidence to establish or reject an upstream failure correlation before treating the relay retry as a Source 5 fix; then run the same production lane again after any evidence-based fix.
