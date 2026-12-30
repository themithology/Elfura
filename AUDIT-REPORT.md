# Elfura — Bug, Regression & Security Audit Report

Branch: `arena/5e75e6cf-elfura` (base `fef3c2d`) · Date: 2026-12-14
Method: full local suite (typecheck, build, 81-command test chain) + 46 GitHub
Actions workflows pushed to the branch for real-network testing (the editing
sandbox has no egress) + targeted security review of the HTTP surface.

---

## 1. Fixed in this audit

### 1.1 Dead code removed (9 symbols, 7 files)
- `formatStreamSize`, `CANONICAL_KEYS`, `isBold`, `ANILIST_TO_ANIMESALT_SOURCE`,
  `MAX_SINGLE_TRACK_FALLBACKS` and 4 more unreferenced symbols deleted.
- Orphan files removed: `dash-v5-mock.mjs`, `hls-event-order-mock.mjs`,
  `audit-local.mjs`, `probe-embed-browser.mjs`, `probe-embed-iframe.mjs`,
  `probe-fullscreen-redirect.mjs`, `probe-pipeline.mjs`.
- Kept (referenced by workflows/entries): `scripts/audit-sources.mjs`,
  `scripts/diagnose-compare.mjs` (now wired into `live-source-audit.yml`),
  all workflow-only test files.
- ~31 over-exported symbols left as-is (cosmetic only; stripping risks churn).

### 1.2 Security fix — SSRF via IPv6 embedding (`backend/src/security.ts`)
`isSafeUpstreamUrl` previously allowed any IPv6 literal that wasn't `::1`,
so loopback/link-local/private addresses were reachable through embedded
forms: `::ffff:127.0.0.1`, `::ffff:7f00:1`, `64:ff9b::7f00:1` (NAT64),
`2002::` (6to4), `2001::1` (Teredo), `2001:db8::` (docs), and dotted/hex
encodings. Now: every IPv6 literal is fail-closed except `::1` (test flag)
and public `::ffff:` forms; mapped addresses run through the private-IPv4
check; trailing dots stripped. Locked by `backend/test/upstream-ssrf-guard.mjs`.

### 1.3 Security fix — open redirect hop validation (`backend/src/restricted-fetch.ts`)
Relay byte delivery used `fetch(..., redirect:'follow')`, so a 30x from a
provider could send the relay (and its auth headers) to an attacker host.
New `fetchWithSafeUpstreamRedirects()` performs the redirects manually and
re-runs `isSafeUpstreamUrl` **before dialing every hop** (max 3), stripping
`Authorization`/`Cookie`/`X-Api-Key` cross-origin. Wired into
`relay.ts` (main byte path + 403 retry) and covered end-to-end in
`upstream-ssrf-guard.mjs` (safe redirect → 200 + child ticket; mapped-IPv6
redirect → 502; `file://` ticket → 400).

### 1.4 New security tests (both in `npm test`)
- `backend/test/upstream-ssrf-guard.mjs` — production/test-flag URL vectors,
  redirect helper hops, relay e2e.
- `backend/test/security-fuzz.mjs` — against a production-gated in-process
  server: tampered/expired/scope-mismatched/wrong-IP playback tokens → 401;
  bot UA → 403; garbage/foreign tickets → 403; `file://`/loopback → 400;
  path traversal leaks nothing; non-GET → 4xx; 1 MB body refused;
  Roxy: no/forged cookie → 401, cross-origin login → 403, 6th brute → 429;
  diagnostics 400s; health 200.

### 1.5 New CI security gates (`.github/workflows/security-audit.yml`)
Dependency advisories (prod moderate + all high), typecheck, build, secret
scan, player-bundle provider-domain gate, full regression suite. The suite now
runs **command-by-command and annotates the exact failing test** (job logs are
not downloadable from restricted networks), and the bundle gate runs before
the suite so a load-test failure can never skip it.

### 1.6 Live-source CI (`.github/workflows/live-source-audit.yml`)
Weekly + on-demand run of `audit-sources.mjs` and `diagnose-compare.mjs`
(real network), with artifacts and a step summary. Verified green on push.

---

## 2. Problems found

### 2.1 FIXED — pressure test lost measured media metadata (root-caused on the runner)
**Failing assertion:** `wave-http-pressure.mjs` `every pressured first
response keeps measured Hindi/English audio and a real multi-quality HLS
option` — 22/150 first responses shipped `fixture-fast-1`'s HLS lane without
`qualityLadder` / `availableAudioLangs` / `multiAudio` (`livenessUnverified:
true`). Pre-existing at the base commit; broke `resolver-balance`,
`startup-deadline-browser`, and the `security-audit` regression step.

**Root cause (confirmed by runner-side instrumentation):** the liveness
probe succeeded (`alive=true, dur=300, langs=[en,hi], ladder=[1080,720]`),
but the *response assembly* lost it:
1. Titles whose metadata promise had resolved got the runtime guard; the
   5-minute fixture lane was demoted into `wrongRuntime`.
2. `blockedByRuntime` was documented to stop the coverage pass from
   re-smuggling that URL back in — but the guard never `.add()`ed to it.
3. The coverage pass therefore added the lane's **raw, unmeasured twin**
   first, and the `wrongRuntime` re-add (which ran *after* coverage) skipped
   it because the URL was already present — the viewer got the lane without
   its measurement exactly when the guard was active (the deterministic
   22/26 split = whether `media.runtime` had resolved at assembly time).

**Fixes applied:**
- `registry.ts`: populate `blockedByRuntime` in the guard (as its
  declaration documents) and re-add `wrongRuntime` *before* the coverage
  pass so `seenUrls` contains the measured copy.
- `liveness.ts`/`registry.ts`: phase-aware probe deadlines — the verify
  window is now the queue-admission deadline (1.1 s → 3 s initial, aligned
  with the gate's own admission timeout), while an admitted probe keeps the
  historical 1.2 s execution patience from admission. A synchronized viewer
  burst queues hundreds of probes through the 40-slot `ProbeGate`; the old
  single window cancelled first-wave measurements mid-queue, while a hung
  probe could then hold the response past the startup budget
  (`startup-budget` stalled-verification stays at ~2.3 s < 3.1 s limit).
- Diagnostics kept: uncertain/partial/never-dispatched probe warnings and a
  per-adaptive-candidate disposition line.

**Verified:** `security-audit`, `resolver-balance` ("Offline resolver, relay,
and deployment regression") and the full `npm test` are green on the GitHub
runner for the first time; p50 latency unchanged (~1.6 s).

### 2.2 FIXED — "bold state" assertion encoded the old subtitle default
`audio-language-ui.yml`: `AssertionError: bold state is visible and
accessible — false !== true`. The subtitle redesign (bundled Fredoka
**Medium**, `DEFAULT_SUB_STYLE.fontWeight = 500`, with
`PREVIOUS_DEFAULT_WEIGHT = 700` migration and a unit-test lock in
`ass-subtitles.mjs`) made the bold toggle start **off**; the browser test
still expected the old bold-by-default state. Updated the test to the locked
design: checkbox `false` at the medium default, clicking it turns bold on
(`fontWeight 700`) — still proving the toggle is visible and accessible.
**Verified green on the runner.**

### 2.3 Provider-side flakiness — cross-source fallback verified working (c023740)

| Lane | Symptom (live, this round) |
|---|---|
| **Nxsha (Source 3)** | server-lane audit green, but browser lanes intermittently 403 runner IPs (`Nxsha UHD`, `Audio language UI → real Nxsha playback`). |
| **Multimovies (Source 2)** | `catalogue:403`, `vidbolt:403`, `nexus:403`, `vidrift:403` bursts → `Source 2 qualification` 404/empty. |
| **Source 4/5/6** | intermittent 404/502/timeouts in `Live verification`; `Source 2–6 coverage` hit 3 relay `403`s mid-playback (43 requests, 40 ok). |

**Cross-source fallback already functions** — verified with real numbers:
naruto first response at **2221 ms** carried source-6 (11 options) while
source-3/4 were pending; source-3's **19 options arrived at 11.5 s** via the
late wave and `pendingSources` drained by 22 s (same for inception: 4+9+22).
A degraded provider costs only its own lane — titles on healthy sources play
immediately. What remains is **single-provider titles during a provider
outage**: no other source carries that content, and per the standing
`source-health.ts` doctrine ("nothing automatic" — no auto-cooldown/benching;
only operator `setEnabled` removes a source) no automatic pausing is added.

### 2.4 FIXED — flaky browser interaction, episode transition (c023740)
`skip-browser.mjs` clicked `.elf-skip` by coordinate actionability; the
animating `.elf-skip` fill / `.elf-surface` overlay intermittently intercepted
the click ("element not stable"). Fixed by dispatching the click directly on
the bound element (`locator.evaluate(el => el.click())`) — the behavioural
assertions (skip hides, next episode appears) are unchanged.
`Skip and next episode browser regression` green at c023740.

### 2.5 CI infrastructure findings
- **Manual `gh workflow run` is blocked** for this integration
  (`403 Resource not accessible by integration`): workflows can only be
  triggered by push/schedule until merged or the GitHub connection is granted
  Actions write. Two new workflows initially 404'd for the same reason
  (not on the default branch yet).
- **`native-hls-port` "Commit the native-enabled zip back to the branch"
  fails** (build + replay + parity all pass) — GITHUB_TOKEN cannot push to
  this branch. Same permission class as above.
- Job-log downloads (`results-receiver.actions.githubusercontent.com`,
  `*.blob.core.windows.net`) are unreachable from this sandbox — annotations
  are the only log channel; `security-audit` was adapted accordingly.

### 2.6 Hardening — FIXED this round (c023740)
- **`/api/v1/resolver-test`**: always-on 30/min/IP limiter; the response no
  longer reveals the resolver URL or token length/last-4 (callers — pterodactyl
  smoke script ×3 and `cluster-resolver-startup-fallback` — only read
  `configured/ok/mode/reachable`; both verified green).
- **`getClientIp` proxy trust**: new `ELFURA_TRUST_PROXY_HEADERS=0` disables
  `CF-Connecting-IP` / `X-Forwarded-For` for direct-exposure deployments
  (default keeps the trusting behaviour for the documented proxied topology).
- **DNS rebinding on liveness probes**: every plain probe fetch now dials
  through an undici Agent whose connect-time `lookup` rejects
  private/loopback/link-local addresses at socket dial (fails closed, like an
  unreachable host; redirects re-resolve through the same guarded path). Loaded
  via lazy non-literal `require` so esbuild test bundles stay clean.
  `vidly.ts:118` remains pinned by `approved-source-contract.mjs:182`
  (contract update required together — unchanged).

### 2.7 Minor / informational (reviewed, intentionally not changed)
- `verifyPlaybackToken` skips the nonce check when no nonce was minted —
  acceptable for the current single-use flow; consider requiring nonces.
- `resolveAllowedOrigin` echoes any `Origin` — intentional for embeds.
- `SlidingWindowLimiter` evicts the oldest key when full — bounded memory,
  slightly weakens the window under abuse.
- `source-health.ts` stays "nothing automatic" by standing instruction —
  no auto-cooldown/benching (see §2.3).

---

## 3. Verification status (this branch, via GitHub Actions)

### After the round-2 fix commit `c023740` — full battery: **13 green / 5 provider-side failures**

- **Green (13)**: Security audit, Offline resolver/relay/deployment (full
  `npm test` on the runner), **Skip and next episode browser regression**
  (the flake — fixed), Source 1 full row, Source 5 qualification, Live source
  audit, Nxsha full server-lane audit, Active-source playback + diagnostic,
  Roxy dashboard, TGVIDX case study, Player play rejection.
- **Failures (5, all provider-side)**: Live verification (source-4/5 404,
  source-6 502/timeouts), Nxsha UHD (403 to runner IPs), Source 2
  qualification (source-2 403/404), Audio language UI (its *Nxsha playback*
  job: source-2 catalogue 403 → no options in 45 s; the other 3 jobs green),
  Source 2–6 coverage (3 relay 403s mid-playback of 43 requests — resolution
  itself perfect: 19+11 options, late waves intact).
- **No speed regression**: first-response `initialElapsedMs` naruto **2221 ms**
  (baseline 2218), inception **2234 ms** (baseline 2227) — within noise.
  Round-2 speed work: `ADAPTER_RACE_MS` 1800→1500 (worst-case all-slow board
  −300 ms) and `MAX_PROBES_PER_BATCH` 20→40 (big titles verify in one batch,
  still capped by `PROCESS_PROBE_LIMIT=40`). The ~2.2 s first response is
  dominated by the **test-pinned ≥900 ms fairness join** (resolver-late-waves
  requires the 900 ms source to join) plus real upstream probe latency
  (media-segment checks are assertion-enforced) — further cuts would break
  pinned tests or verification quality.
- Local full suite green after every change (66 checks, exit 0); startup
  budget: fixture fast ≈1.1 s (<2.5 s), hung <3.8 s, stalled probe <3.1 s.

### Baseline (pre-round-2, `17f28ce`): 10 green / 3 provider-side failures
Security audit, Offline npm test, Audio language UI newly green there; same
provider-failure family (Live verification, Nxsha UHD, Source 2 qualification).

