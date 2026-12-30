# Source weakness map & new-source research brief

Measured from CI evidence on 2026-12-16 (runs `49918748005` verify,
`49918748127` qualify, research runs `49912439966`/`49906526152`,
commits `28e52a6` → `6bbae1a`). Every row is a claim a runner observed,
not a guess.

## Weakness map

| Source | State | Measured evidence | Where we are weak |
|---|---|---|---|
| **1 — citadel (fan-out)** | ⚠ partial, jobs green | Fight Club `5/14` options yielded bytes, GoT `5/12`; the rest denied upstream: `403` ×N, `404`, `502`, `application/xml` (S3 access-denied). Citadel's own rows (`img*.hscow.com`, `img*.fcxmb.com`) answer **206 under our-headers / bare / uaOnly alike** — headers are not the issue. | ~50% option loss comes from the **other fan-out backends** (26–27 providers behind `/api/providers`), whose manifests deny us. Primary always plays (non-fatal partials). Fix direction = per-backend yield matrix → promote healthy backends, drop dead ones. |
| **2 — multimovies** | ⚠ flaky upstream, code fixed | Bounded empty-retry flipped Interstellar/GoT/naruto green (`28e52a6`, `929f15d`). Remaining failures are provider-side: `vidrift/nexus/vidbolt` now **403 on every attempt**, `filmu` hangs (`AbortError`), and per-title catalogue gaps appear/disappear between runs (Your Name `providerStreamCount:0` then green; Naruto `exactTitleMatchCount:0` — the series row itself vanished from search). Qualify gate aligned to the declared 20s contract (`21000`). | The aggregator's backends are **dying in real time**; content gaps are not fixable client-side. Our retry + declared budget ride out the flake class; a genuinely absent title stays absent. |
| **3 — nxsha** | ✗ outage | `source-3 resolution failed (404)`; `nxsha.space` timeout, `web.nxsha.app` Cloudflare 403. | Domain swap is operator-owned: set `ELFURA_NXSHA_ORIGIN=https://<newdomain>` in the deployment `.env`. |
| **4 — vidly** | ✅ fixed this round | Before: `source-4 resolution failed (404)` ×2 → `leaf has no segment URI` → `too slow:12814ms > 9000ms`. After `6bbae1a`: **fight-club + GoT source-1-4-combined jobs GREEN** (off the failure list entirely). | Was four stacked bugs: (1) allowlist missed the `api.rousav.tech` rotation; (2) no `discoveryTimeoutMs` while pages slowed to 6.5–7.5 s — the registry killed the fetch; (3) no retry for 502 bursts and media-less 200 pages (1-in-3 GoT fetches); (4) exact-host `restrictedOrigin` stripped every `simp.rousav.tech` segment URI from the rewritten leaf. All four fixed + pinned by contract tests. Residual risk (measured 2026-12-17, run `49954468200` deep probes): the vidly origin's **title routes hang/504 while its root answers 200** — the adapter now gets its full declared window (discovery 20s, verify rows pinned `20000/20500/21000`) but a hanging origin still yields `aborted due to timeout` for fight-club/GoT; uptime is upstream-owned and the pair flaps green/red between rounds (green at `6bbae1a`, red since `eb0d0a7`). |
| **5 — animesalt** | ✓ green; playback-stall handling tightened | `manifestAudioTracks=5 langs=[ja,en,te,ta,hi]` every round. GitHub browser audit `50169454999` played the Source 5 episode for **126.68s**, with one `waiting` event / **2.25s** buffered and 4% buffering fraction; it logged one non-fatal `bufferAppendNoProgress`. The audit also observed relay 403/502s in the session, not individually attributable to Source 5. | Earlier audit evidence showed two waits totaling 8.24s, but only one 7.369s stall was counted because the per-event floor discarded the short second wait. Client now counts waits ≥500ms while retaining the conservative aggregate rule (2 stalls and ≥8s total, or one ≥18s stall); the new regression recreates 7.369s + 0.871s and requires demotion/failover. One 2-minute GitHub-hosted run did not reproduce repeated buffering, so this improves reaction when it happens but does not prove all upstream/region-specific stalls are fixed. New sources must also pass sustained playback, not merely manifest/audio checks. |
| **6 — replaced: measured healthy provider pool** | ✅ shipped + 3 consecutive verify rounds green (runs `49960746540`, `49962028322`, `49963970022`) | VidSync retired completely (adapter, probes, notices record, env flags all removed). Replacement bench = fan-out yield matrix (run `49947880876`): of20 RiveStream lanes, only `astron/asiacloud/fortress/primetime/primevids` both returned rows and served manifest bytes; fortress alone showed **12 rows across6 languages** (Tamil/Hindi/Telugu/Malayalam/Kannada/English), astron served a **4K movie row** and a multi-audio anime master (`[hi,en]` groups). Dune693134 covered by all5; the anime sweep (run 49958357051, numeric TMDB ids — the earlier0-row sweeps probed wrong ids) then earned two more lanes: `citadel` (jjk E1: 7 rows/206, OP E10: 3 rows/206) and `kismet` (OP E10: live HD Japanese 200), giving the pool **7 lanes** and anime coverage. Each lane ships behind its own kill switch per the RiveStream permission record's expansion clause. **Verify bar met:** all source-6 jobs green in three consecutive runs (round 1 `49951966358` was partial: OP-E10 dead-row); OP-E10 went 1 option/0 bytes → 5 options with live bytes after the citadel/kismet expansion. Zip shipped as `pterodactyl-acc5057` (13,147,070 B, both native bindings). | Anime coverage gap (if the full sweep confirms it): anime stays with source-5/source-7; source-6's verify scope becomes its measured movie/TV canaries. |
| **7 — anixo** | ✓ green | Combined flow selects `source-7` with `videoDecoded:true, playbackThroughRelay:true`; minor `HLS leaf has no segment URI` on 2 Naruto variants (non-fatal). | Minor variant quirk only. |
| **8 — Castle (registered; not multilingual-qualified)** | 🟡 Registered; contracts pass; GitHub Actions now proves movie and TV playback through the player and relay | Actions run `50600742051` played Fight Club and Game of Thrones S1E1 in the browser through `source-8`; TV reached 2.02s, showed two options, and relay requests returned 200. The runtime guard initially rejected the measured Castle TV playlist (53m08s) against TMDB's 62m episode runtime; widening the TV tolerance to ±10m restored playback while still rejecting a 47m cut against a 62m episode. Across six local-adapter canaries, Actions measured **37 HLS candidates**, **15 reachable manifests**, and **15,360 sampled segment bytes**. It found **zero measured manifest/audio language tags**; the five advertised codes (`hi`, `kn`, `ml`, `ta`, `te`) remain claims, not evidence. One Piece (`37854`) still returns zero candidates: Castle's detail API replies with its encrypted `code=500` error envelope even after one bounded retry; the adapter now reports this as `api-rejected` instead of mislabeling it as a missing episode. The upstream GPL-3.0 research extractor was not copied. | Movie/TV browser and relay playback is now demonstrated, but multilingual qualification is still unmet: no measured audio languages/tracks were exposed. One Piece is a catalogue/detail-resolution gap still under investigation. These runs do not establish regional availability, repeatability, or provider terms. Exact title/year matching, bounded egress, request/body caps, HLS-only URL validation, and standard registry safety gates remain in place. The Source 3 same-canary comparison is inconclusive (`key-rotated`). |

Cross-cutting: **priority budget 26.9 s vs 25 s** (still green), security
green, absolute120 s loading cap shipped (`pterodactyl-ae511d0`).

## New-source research brief

Standing rules (operator-set): **ID-solid only** — TMDB/AniList id lookups,
never title-based search; **must beat source-5's numbers** on every axis
before it can replace anything; **operator-only benching** — no automatic
cooldown or source switching (`backend/src/source-health.ts` is the
documented manual switch).

### What we need

1. **A stable general-purpose movie + TV source.** Source-4 is fixed but its
   origin storms; source-1 loses half its options; source-2's backends are
   rotting. Target profile: single provider with its own CDN, multi-audio
   HLS, page/API response < 3 s, < 2 % 5xx over 100 requests, option yield
   ≥ 90 %.
2. **An anime replacement for source-6** (only if the operator returns to
   the parked source-6 work).

### Where to look first (evidence-backed)

- **Source-1's own fan-out pool is a ready-made candidate bench.** The
  citadel lane already queries 26–27 backends via `/api/providers`
  (`astron, arcturus, electra, ionis, armis, ridge, riona, faye, rune,
  fortress, kismet, lumen, horizon, auris, pulse, bellatrix, primetime,
  primevids, citadel, asiacloud, …`). Tonight's matrix proved citadel rows
  serve 206 under any headers while other backends deny — a **per-backend
  yield matrix** (extend `source1ManifestMatrix` across the full provider
  list: rows, 206-rate, audio tracks, resolve ms) will name the healthy
  backends. A healthy backend promoted to first-class adapter (own id,
  own allowlist, own contract fixture) is a new source with measured
  pedigree — not a guess.
- **Vidly's own media apex** (`*.rousav.tech`: api/img/gzip masters,
  simp segments) is healthy at the media layer (full chain 200/206 when
  the page serves) — if its page layer stabilises, source-4's yield
  recovers without replacement.

### Acceptance for any candidate (measured, CI)

| Axis | Bar (must beat) |
|---|---|
| ID lookup | TMDB/AniList id endpoint only — no search-by-title path exists in the adapter |
| Resolve (cold) | < 8 s initial, < 16 s worst with retry |
| Option yield | ≥ 90 % of advertised options return bytes (source-1 sits at ~50 %) |
| Audio | ≥ 5 manifest audio tracks, ≥ 3 languages (source-5: 5 tracks / [ja,en,te,ta,hi]) |
| Reliability | 3 consecutive verify rounds green; 5xx rate < 2 % across 100 page fetches |
| Relay fit | apex-scoped `restrictedOrigin` possible; segments same-apex or same-origin |

Method: add probes to `backend/test/source-outage-research.mjs` (runs in
Actions — sandbox egress blocks live probes), push, read the sectioned
`SourceOutage*` notices. Bench candidates on the operator's schedule only.


## Source 8 decision

Movy is retired and removed from the runtime manifest, operator source list,
verification matrix, env flags, source notice, and shipped code. No unqualified
substitute has been added. “No rate limiting” cannot be established by a few fast
requests; candidate qualification now requires spaced repeated checks, recording
429/403/5xx, and a later repeat round in GitHub Actions.

### Anime-source API desk screen (GitHub; static code review only)

The user requested a multilingual anime Source 8 with direct TMDB/AniList-ID lookup and smooth resolution. This is a shortlist, not runtime evidence; advertised languages, code paths, and API-shaped ID routes do not qualify a source without real-playlist and reliability measurements.

| Candidate / pinned repository | ID/search fit | Multilingual evidence in source code | Desk-screen result |
|---|---|---|---|
| **Current baseline: AnimeSalt / Source 5** (`backend/src/sources/animesalt.ts`; local production adapter) | TMDB season IDs map to AniList IDs; explicit AniList IDs use the bundled AniList→AnimeSalt episode route, with page identity checks. | Elfura CI has measured 5 HLS audio tracks across `ja,en,te,ta,hi` on every qualification round. | **Current winner for the stated requirements, but it is already Source 5—not a new Source 8.** Any new source must add distinct coverage, not duplicate its output. |
| **Anivexa API** ([repo](https://github.com/walterwhite-69/Anivexa-API), review at `da5cb8104015dd27777ef92f7e1823813dae49ad`) | Public routes are AniList-ID-first (`/episodes/:anilistId`, `/watch/:provider/:anilistId/...`). However, reviewed AnimeSalt and Pahenime providers perform site search by metadata titles and then verify matches; not a pure upstream ID endpoint. | 14 providers are wired. AnimeSalt can expose HLS language tracks, but that is the already-qualified Source 5 backend. Pahenime's reviewed path recognizes `is_dual_audio` and selects Japanese/English tracks; not ≥5 tracks/≥3 languages. | Best API-shaped aggregator for an AniList-ID input, but no new verified breadth, no source-specific multi-language qualification, and repository has no declared reuse license. **Do not adopt yet.** |
| **NAMA / WatchAnimeWorld** ([repo](https://github.com/mayurgj/nama), review at `63298475847880dcc675b98e094212173c7b7a45`) | Accepts a TMDB ID at the CLI/provider boundary, but its documented resolution is TMDB ID → metadata/title → provider site search and title matching. This fails the no-title-search gate. | HLS manifests are parsed to assemble audio tracks; docs list Hindi, Tamil, Telugu, Malayalam, Kannada, Bengali, Punjabi, English, and Japanese across providers. These are code/docs claims, not measured track coverage for WatchAnimeWorld titles. No declared repository license. | Highest language-breadth lead for a future ID-solid implementation, but **fails the current ID gate** and has no Elfura live/reliability/relay evidence. No probe until an exact-ID route is demonstrated. |
| **AniFlow API** ([repo](https://github.com/realmichaelstetson/AniFlow-API), MIT, review at `c53416974f60c7810f3ca2de5baa9c06822658fe`) | Direct AniList/MAL/TMDB IDs are accepted; anime routes include AniList ID and episode. | Anime-specific routes are framed as `DUB`/`SUB`, with one Japanese fallback and an English default. README's large country-language list concerns metadata normalization and Movies/TV; it does not establish multi-language anime tracks. README also reports hosted provider/CDN blocks that can hide secondary audio options. | Good ID shape, but no evidence it beats Source 5 on anime audio breadth; upstream/relay behavior and latency are unmeasured. Not a winner. |
| **Renime API** ([repo](https://github.com/itzzzDark/Renime-API), review at `a8e37099ba2eac609bf581e22bfb6a79e6c258a1`) | Search takes text `q`; detail/episode/embed routes then use provider slugs. No TMDB/AniList-ID discovery route found in its docs. | Multi-provider AnimeSalt + WatchAnimeWorld catalog, but no verified multi-track report. | Fails strict ID lookup; redundant AnimeSalt backend. Not qualified. |
| **Aniwatch API** ([repo](https://github.com/codex0555/Aniwatch-Api), review at `9aebe4a57d70b3fe7e04bdb978a450991239a987`) | Search is a title string; later calls use provider slug IDs. | Sub/dub episode counts are catalog labels, not measured HLS audio tracks. | Fails ID gate and audio evidence; older static API documentation. Not qualified. |
| **amvstrm/api** ([repo](https://github.com/amvstrm/api), archived at `3706a646bf3a76922130c89063710e34b6bcd99f`) | No maintained identity path to qualify. | README says the project is being sunset and not ready for production. | Rejected as retired. |

**Decision:** the only evidence-backed winner today is the existing Source 5 AnimeSalt benchmark; there is **no new Source 8 winner** in this GitHub screen. Anivexa is the best ID-oriented API shell but mostly re-aggregates already-known providers and fails pure upstream-ID/multilingual proof. NAMA/WatchAnimeWorld is the strongest distinct language-breadth lead, but it title-searches after TMDB lookup and is therefore blocked by the explicit ID gate. Keep Source 8 vacant; continue screening for an independently maintained provider with true AniList/TMDB-keyed media lookup before spending live-probe budget.

### Current community-candidate evidence (research only)

- **Play4u** (pinned `nuvio-in` revision `2d46b20a7cf2b2d47232b133b4f5c8119598a14c`, Actions run `50086216370`): the first run failure was the `.js`/ESM scope mismatch; loading a `.cjs` copy corrected it. The provider then returned **0 streams for all five canaries** (9 HTTP 200 / 1 HTTP 404 in its class; no manifest evidence). Not qualified.
- **Bingr** (run `50086642352`): returned streams for 4/5 canaries, and 4 HLS manifests yielded a 1,024-byte range read; measured 2160p / 29.0 Mbps peak and two manifest audio languages (`en`, `hi`) on two movie samples. Four of five canaries returned stream rows (the TV rows repeated one distinct URL each); there were **25 HTTP 403s / 57 requests**, and the evidence did not show ≥5 tracks across ≥3 languages, ≥90% advertised-option byte yield, browser playback, or multi-round reliability. Interesting quality ceiling, but **fails the current qualification bar**; keep Source 8 vacant.
- **MovieLinkBD** (run `50087048712`): five metadata calls returned 200, but all five resolutions took ~9.6–9.8 s and produced zero streams; four network errors, no HLS or media bytes. Not qualified.
- **VidLink** (runs `50097821153`, `50099139013`): its ID-encoding and provider APIs answered, but no canary produced a measured HLS manifest. Returned rows were direct-video hints; one media request errored. Not qualified.
- **VidNest** (run `50100417795`): all 36 provider API calls returned HTTP 403 across four fixed IDs; zero stream rows or manifests. Rejected.
- **HiStream** (run `50101152039`): its aggregator exceeded the 100-request ceiling during the four-canary round; first resolution took ~20 s and candidates were direct-video-looking rows, but none yielded a measured HLS manifest or media bytes. There were 6×403, 1×502, one network error and a blocked target. Rejected for this Source 8 profile.
- **CineJoy — research discontinued** (pinned same upstream revision; expanded eight-canary runs `50099138838`, `50099547221`, `50099935011`, `50100417469`, `50100793026`, `50101396550`, `50101703402`): six rounds yielded at least some HLS options with 1,024-byte range reads; the latest had 7 manifests/7 media ranges over 5/8 stream-producing canaries. Successful rounds observed a 2160p ladder up to 23.3 Mbps, up to 8 measured audio rendition entries across sampled masters, and languages `en`, `de`, `ja`. The latest round had 23 provider API fetches, 0 provider/API 403/429/5xx, 79 total requests, and one network error. The intervening round (`50100417469`), which overlapped other candidate probes, returned zero streams: its 24 provider API calls were 200, but media requests produced 24 redirects and 4×404, with no HLS or bytes. Across seven rounds, 167 provider API fetches had 0 403/429/5xx; one round had zero stream availability, so round-level yield is 6/7, with only partial canary coverage even on the others. No single sampled master met the required ≥5 tracks across ≥3 languages, and production-relay/browser playback was not tested. Do not continue CineJoy research; it did not qualify.
- **HiCine** (multilingual live probe `50104821270`; pinned upstream `nuvio-in` revision): on four fixed IDs, both runs returned English/Hindi-labelled Fight Club and Dune rows; Jawan had two Hindi-labelled rows in the first run but none in the latest, and RRR returned none. In the latest round five sampled direct-media ranges returned HTTP 206 and 327,680 total sampled bytes (`video/matroska` / `application/octet-stream`), but no HLS tracks or audio-language metadata could be verified from the bounded samples. The latest had 3×503 in 55 requests (the first had 6×503 in 66). Its static language matcher lists 16 language names, but live output exposed only English/Hindi labels, not 16 measured languages. Static review also found its internal title-search step, so it fails the documented ID-solid adapter gate. Interesting multilingual lead, not qualified.
- **MovieBlast** (probe `50105297319`): rows appeared for all four IDs and advertised Telugu labels, but all ten sampled option URLs returned HTML errors (7×400, 3×404); zero HLS or media bytes. Its adapter converts TMDB IDs to titles and then searches by title, also failing the ID-solid gate. Not qualified.
- **Net77** (audio-first probe `50105473821`): upstream code claims up to 22 HLS audio tracks and 30+ subtitle languages, but the live four-ID probe returned zero streams; 34 requests were HTTP 403, with no manifests or media bytes. The adapter also searches OTT pages by title after TMDB metadata lookup, so it fails the ID-solid gate. Do not treat the upstream claims as measured evidence.
- **Vidbox**, **Cinezo**, and **ScreenScape** were screened out as poor multilingual fits: their bounded four-ID screens (`50103029800`, `50103264889`, `50103570056`) found 0, 1, and 0 verified HLS manifests respectively, zero measured audio tracks/languages, and hit the 100-request ceiling on Vidbox/Cinezo; 403/network errors were substantial. No repeat probes planned.
- **HDHub4u** (runs `50113922987`, `50118663096`, and diagnostic run `50119053289`; pinned upstream `nuvio-in`): initial six-movie screen returned no rows (6×403/36 requests). After restoring the adapter's expected global Cheerio runtime, the six-ID run yielded 13 rows across Fight Club (3) and Dune (10), with English/Hindi labels. It reached the prior 100-request cap: three sampled direct-media range requests returned HTTP 206 and 65,536 bytes each, while six other sampled requests returned 403; no HLS manifest or audio tracks/languages were verified. A bounded follow-up limited to the two known working IDs resolved in 5.8s and 3.3s, returned 13 rows total, and stayed under its cap (81 requests); 5 of 6 sampled range reads returned 206 (327,680 bytes total), one returned 403. The successful samples were `video/x-matroska` or `application/octet-stream`, not HLS; the production relay's Source-3 path explicitly rejects confirmed Matroska as not browser-playable (415), so byte ranges alone do not demonstrate this is usable in Elfura's player. The probe's 64-KiB prefix did not verify any track metadata. Static parser labels cover nine languages, but are not measured tracks. Movie lookup tries IMDb ID then falls back to title search, failing the ID-solid gate. Stronger bounded resolution/access lead, still research-only and not qualified; no Source 8 registration.
- **DesiFlix** (pinned independent `SA7ANI/cb-providers` revision `0d196491036f51c5246185c37fc1a0c76bb1c9e1`, GPL-3.0; runs `50114525406`, `50114925128`): the first six-film screen advertised Hindi/Tamil options but produced no verified media: sampled stream URLs returned 403. A targeted regional set (Jawan, RRR, Ponniyin Selvan I, KGF Chapter 2, Premam, Pather Panchali) returned rows only for Jawan and RRR, again labelled Hindi/Tamil; the six sampled media requests were all 403. Zero HLS manifests, audio tracks, or media bytes. ID-derived stream API is promising in shape, but live availability fails; any future production use also needs licensing review.
- **VegaPlay** (same pinned GPL-3.0 project; run `50114525361`): the six fixed movie IDs produced zero stream rows (14 HTTP 200 / 2 HTTP 404 total; no HLS/media samples). Although its code maps language arrays and ID-derived IMDb page paths, it has a title-search fallback and no live multilingual evidence. Not qualified.
- **DahmerMovies** (same pinned GPL-3.0 project; audio-first ID-addressed probe `50115250289`): six fixed movie IDs returned three rows total, but none carried measured language labels or usable media. Sampled URLs returned HTML (two HTTP 200, one HTTP 429), while the run recorded 13 HTTP 429s across 24 requests and no HLS manifests, media bytes, or audio tracks. Static lookup is ID-addressed (TMDB → IMDb → stream config) with no title-search fallback, making it a relevant lead; the later expanded, post-cooldown screen is recorded below.

### Fresh language-first screens

- **Castle** (same-canary comparison run `50514385043`, pinned `SA7ANI/cb-providers` revision `0d196491036f51c5246185c37fc1a0c76bb1c9e1`, GPL-3.0): the TMDB-ID input returned per-language options; 13 sampled URLs across the eight-title spread returned valid HLS playlists and 1-KiB media-segment ranges (`206`), with five option labels (`hi`, `kn`, `ml`, `ta`, `te`), 76 requests, and no 403/429/5xx/network errors. The sampled HLS playlists had no `EXT-X-MEDIA` language tags, so language evidence is the provider's per-language track metadata plus separate playable HLS URLs—not independently decoded speech. Same-run Source 3 baseline resolved 0/8 because its server-list envelope returned `key-rotated`; that is a live outage signal, not a fair long-term reliability comparison. No production-relay/browser qualification or repeated spaced rounds yet, and the upstream source is GPL-3.0, so its code is not copied. **Promising lead; not registered pending independent implementation/permission and repeat playback qualification.**
- **DahmerMovies** (expanded GitHub Actions run `50477325204`, pinned `SA7ANI/cb-providers` revision `0d196491036f51c5246185c37fc1a0c76bb1c9e1`): extended the earlier six-movie screen to eight movie/TV IDs, with Hindi/Tamil/Telugu/Japanese canaries. Three movie lookups returned only one URL each; every sampled response was HTML or HTTP 429. The eight-title round produced **0 HLS manifests, 0 media segments/bytes, 0 measured audio tracks/languages**, and 15 HTTP 429s across 25 requests. Despite the adapter's static multi-audio labels and ID-solid route, it fails measured multilingual playback and availability; reject for Source 8.
- **Movies4u** (GitHub Actions run `50477462369`, pinned `D3adlyRocket/Hindi-Nuvio` revision `fd78d2c762b3beaffa369fa3187a0188d6c484b3`): its code explicitly parses HLS audio renditions, so it was screened on six fixed movie IDs. It returned **0 stream rows, 0 HLS/audio/segment evidence**, and the public-target guard blocked six derived destinations. Static review also found title-search after TMDB metadata lookup and no declared repository license. Reject for Source 8; do not copy its code.

No candidate meets the measured language, ID-solid, availability/reliability, and relay gates; keep Source 8 vacant while research continues on candidates with actual multi-audio evidence. Avoid spending more rounds on screened-out candidates unless their upstream availability or adapter path materially changes.

### Delayed “Preparing your stream” report — investigation status

No one-hour timer/deadline was found in the initial playback path. Relevant
configured lifetimes are a 2-hour playback token and 4-hour relay ticket; the
startup UI has a 120-second absolute cap, and startup/source watchdogs should
fail over or surface an unavailable state rather than leave that label forever.
The label is set when a source switch begins, so a stuck label alone does not
identify whether resolution, source loading, or media readiness stalled. No
incident trace or deterministic reproduction has been obtained yet; do not treat
this as fixed. Next useful evidence is a sanitized client event trace for the
failure (`sourceChange`, `playing/loadeddata`, `waiting`, engine errors, elapsed
time, and API status), plus the embed page's load age and browser/app version.
