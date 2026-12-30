# Elfura bug-bounty round — report to the senior engineer

**Date:** 2026-12-17 · **Branch:** `arena/5e75e6cf-elfura` · **Fix commit:** `8241ef0` (round-1 `3689925`)
**Deployment:** release `pterodactyl-8241ef0` (`elfura-pterodactyl.zip`, built from `8241ef0`)
**Verification:** push-triggered GitHub Actions, incl. the new three-phase production bug-hunt.

---

## 1. Bug A — high-bitrate / 4K source tap → 00:00 → "source failed"

**Reported:** tapping a4K/high-bitrate source never loads; after some time the source falls
back and the screen says source failed.

**Root cause (validated against hls.js source and production traces):**

1. `hlsEngineConfig()` only emitted the **deprecated** keys
   `manifestLoadingTimeOut / levelLoadingTimeOut / fragLoadingTimeOut`.
   hls.js ≥ 1.5 *migrates* those into `*LoadPolicy.default` and clamps
   `maxTimeToFirstByteMs = maxLoadTimeMs = <legacy value>` — so the effective
   fragment budget was a **flat 7 s for every lane** (15 s with slow traits).
2. Fragment size scales with bitrate (a 2160p chunk is 10–30 MB). At any real
   bitrate a big fragment cannot finish in 7 s → `fragLoadTimeOut` fires →
   during startup our own tripwire (`startupFragErrors ≥ 2` before first frame)
   calls `handleFatal(true)` → failover → "source failed". Two timeouts ≈ 14–30 s
   of 00:00 — matching the report.
3. Secondary: production serves `maxBitrate: 0` on the playback ladder, so any
   construction-time bitrate scaling would never engage.

**Fix:**

* Explicit `manifestLoadPolicy / playlistLoadPolicy / fragLoadPolicy` objects:
  first-byte budgets stay on the `playbackTimeouts()` ladder (dead-lane
  detection preserved), total-load budgets get room (`×3`, ≥20 s floor).
* `fragLoadBudgetMs(base, maxBitrate)` — fragment total budget scales with the
  lane's **measured** peak bitrate in 4 Mbps tiers, hard-capped at 60 s;
  unmeasured lanes keep the proven flat ladder. Never inferred from resolution.
* `syncFragLoadBudget()` — once `MANIFEST_PARSED` measures the peak from the
  engine's own levels (`BANDWIDTH` / `Representation@bandwidth`), the live
  `fragLoadPolicy.default.maxLoadTimeMs` is raised. This is the authentic
  moment: the first heavy fragment loads after the manifest parse, so the
  budget is correct even when the backend sent 0.
* Startup tripwire kept as a dead-lane bound; production bug-hunt P1 shows the
  timeout errors are now **non-fatal, retried, with zero failovers**
  (`switches: 0`, `unavailable: false`, playback continuing through
  `levelLoadTimeOut` bursts).

**Evidence (CI, run `50032057119`):** P1 on movie 550 selected
`Source 6 · 2160P`, first frame at 42 s (cold production), quality tap
survived 12 s+ with 4× `levelLoadTimeOut` non-fatal, no failover, source alive.

## 2. Bug B — startup audio selector → all sources fail

**Reported:** picking an audio in the startup audio selector makes every source
fail; endless loading screen.

**Root cause (production trace, run `50027935961`):** on `tv/46260` the picker
offered `Bangla` (`source:bn`). `setAudio` → language search found no lane that
actually carries it → the search **tore the healthy playing source down**
(probes attach on the main engine), dead-ended (`languageSearchDeadended`),
activated an arbitrary fallback (source-6 → source-3), recorded a failure and
reset playback position (2.73 s → 0.32 s). One audio tap = source churn +
failures + loading screen — exactly the report. A second, narrower cause: the
native `switchHlsAudioTrack` ack budget was a flat 6 s, so slow audio playlists
reverted the switch and dumped the viewer into the exhaustive search gauntlet.

**Fix:**

* `switchHlsAudioTrack` budget now scales with the lane's manifest ladder
  (`max(6 s, manifest + 2 s)`), same ladder as every other load budget.
* **Manual-pick preserve invariant:** an unsatisfiable *manual* audio pick now
  keeps the source that was already playing (re-attaching it if a probe tore it
  down), emits an honest `audio:unavailable` toast and returns `false` —
  playback position, source identity and failure set stay untouched. Automatic
  boot-language searches keep the existing fallback path (all fixtures green).

**Evidence (CI, run `50032057119`):** P2 on `tv/46260` (pick English) and
`tv/1399` (pick Original): `failed: 0 → 0`, `deadended: false`,
`unavailable: false`, playback time strictly advancing after the pick, no
source flip. Job green.

## 3. Bitrate authenticity

Audited every `maxBitrate` writer in `src/` and `backend/src/`:
manifest-declared `BANDWIDTH` / `Representation@bandwidth` only
(`extractHlsQualityEvidence`, `extractDashManifestMetadata`, liveness
extraction, hydration). `formatBitrate()` renders `''` at ≤ 0 — unknown is
hidden, never guessed; no resolution-based inference anywhere. All fix logic
uses measured values only (budget tiers, display untouched).

**Known backend gap (display-only, logged as follow-up):** production playback
ladders were observed with `qualityLadder` present but `maxBitrate` absent —
evidence merge/persistence appears to drop the measured peak in some paths
(`selection.ts` gates on `evidence.maxBitrate`; liveness persists it, so the
loss is upstream of the candidate merge). The player is unaffected now (it
self-measures at `MANIFEST_PARSED`), but the backend should be traced so the
badge/sort see the measured peak without a playback session.

## 4. Source 5 / Source 3 "always buffering" (post-fix analysis)

**Source 5 = AnimeSalt** (sealed-relay segments, anime-only), **Source 3 = Nxsha**.
CI buffering-audit (P3, `tv/46260`):

| lane | played | wait events | wait ms | buffering fraction | history (localStorage) |
|---|---|---|---|---|---|
| source-5 | 4.65 s | 2 | 10 166 | 0.62 | `prone: true`, 3 stalls, 25 274 ms |
| source-3 (earlier run) | 4.38 s | 8 | 6 772 | 0.82 | +4× non-fatal `fragLoadError`, 404/403 console |

Reads of the actual player agree with your test: **playback itself is fine**
(no source failed, position advances), but these lanes genuinely stall in
measured windows — source-5's relay returned 403/502 on segment fetches during
the run. The **OFTEN BUFFERS** badge is built from *localStorage stall history*
(only waits ≥ 2 s count, TTL + 100-stall/600 s caps): it is cumulative across
sessions, so it keeps showing after a bad evening even when recent playback is
smooth — a **partially false-positive badge over a real-but-sparse stall
signal**. Recommendation: keep the stall threshold (it is honest) but decay the
badge faster (e.g. halve `stallCount` on every clean 10-minute session) so the
label tracks the experience the viewer actually has.

## 5. CI (GitHub Actions — sandbox can't run browsers)

New push-triggered workflow **`production-bughunt.yml`** (paths: player,
controls, test, workflow): four matrix jobs against production with the
candidate bundle injected, ad-stubs on, `::notice` JSON evidence per phase:

* **P1** high-bitrate/4K target selection (measured peak, label fallback) →
  source tap → quality tap → survival, errors, failover count.
* **P2** startup audio pick → continuity, failure set, dead-end flag.
* **P3** source-5/source-3 buffering truth → waits, buffering fraction,
  localStorage stall stat.

Job fails only on real bug signals (source died, playback reset, never
started); measurements always emit notices. Run at `8241ef0`: **all four jobs
green.**

## 6. CI status at `8241ef0`

✅ Security · Startup deadline · Offline resolver · Source-5 qualification ·
Source 2–6 coverage · Play-rejection · DASH quality · Skip/next-episode ·
Episode transition · **Production bug-hunt** · Startup recovery ·
Candidate-vs-production · Active-source diagnostic · Active-source verification

❌ Audio language UI (`live-video-playback` timeout) · ❌ Nxsha UHD browser —
**both chronic, red before this round** (same workflows red at `3739c92`);
not caused by these fixes. All local `npm test` suites green, typecheck green,
zip smoke 23/23 green.

## 7. Files touched

* `src/core/player.ts` — `fragLoadBudgetMs`, real `*LoadPolicy` config,
  `syncFragLoadBudget`, audio-switch ladder budget, manual-pick preserve.
* `backend/test/player-smooth-switch.mjs` — pins policy shape + budget tiers.
* `backend/test/production-bughunt.mjs` + `.github/workflows/production-bughunt.yml`
  — three-phase production measurement.

**Regression posture:** automatic language/failover behaviour untouched
(fixtures pin it), unmeasured lanes keep the exact previous flat budgets,
bitrate display logic unchanged.
