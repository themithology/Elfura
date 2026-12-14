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

## 2. Problems found (open)

### 2.1 Pre-existing CI failure — pressure test loses measured media metadata
**Failing assertion:** `wave-http-pressure.mjs:130`
`every pressured first response keeps measured Hindi/English audio and a real
multi-quality HLS option` — under 150 concurrent viewers with
`ELFURA_RAM_CACHE=off`, some first responses ship `fixture-fast-1` without
`qualityLadder` / `availableAudioLangs` / `multiAudio`.

- Reproduces **only on GitHub runners**, deterministically; passes locally at
  150/500/1000 viewers (slow-but-stable event loop vs. fast multi-core).
- **Pre-existing:** fails at the base commit (`fef3c2d` / `072d0f3`) on
  `main`, before any audit changes. It is what breaks three workflows:
  `resolver-balance` ("Offline resolver, relay, deployment regression"),
  `startup-deadline-browser`, and the regression step of `security-audit`.
- Mechanism family: liveness measurement enrichment (ProbeGate skip under
  saturation, 3.5 s measurement budget abort, or a schedule race) can be
  dropped from a response. Product impact: **under heavy load a viewer can
  briefly see no quality ladder / audio languages** until the next poll.
- Recommended fix: distinguish *measurement* probes (queue-and-wait inside
  the budget) from *liveness-death* probes (skip-as-uncertain is correct), or
  attach partial evidence instead of dropping it. Not changed here — a blind
  edit to the resolver hot path without runner-side repro would risk the
  resolution pipeline.

### 2.2 Real UI regression — "bold state" in the source list (pre-existing)
`audio-language-ui.yml` → `Verify controls, Hindi late recovery promotion…`:
`AssertionError: bold state is visible and accessible — false !== true`
(failing on `main` since ≥2026-12-14, passed 2026-12-03). The active-language
bold indicator is not visible/accessible in the Chromium fixture. Unrelated to
this branch's deletions (the base still contained the unused `isBold` helper;
the CSS/aria state comes from elsewhere). Needs a player-UI fix.

### 2.3 Provider-side flakiness observed live (all passed at 11:30, degraded at 13:53)
| Lane | Symptom |
|---|---|
| **Nxsha (Source 3)** | every title `server-list-failed http=403` — provider started blocking GitHub runner IPs; also fails `Nxsha UHD` and `Nxsha server-lane audit`. |
| **Multimovies (Source 2)** | `catalogue:403`, `vidbolt:403`, `nexus:403`, `filmu:502` → "no real Source 2 media bytes through the sealed relay". |
| **AnimeSalt (Source 5)** | "returned no stream through the production registry after one bounded retry" (2 titles). |

Not code defects — but they show **single-provider fragility**: when one
provider degrades, that source's titles go unplayable with no cross-source
fallback for the exact title. Improvement: per-title fallback across sources
when a provider returns zero streams.

### 2.4 Flaky browser interaction — episode transition
`skip-browser.mjs` clicks `.elf-skip`; on the runner the click is intercepted
by `.elf-surface` ("element not stable"). The identical test passed standalone
in `skip and next episode browser regression` on the same branch. Improvement:
retry the click / dispatch on the bound element instead of coordinate stability.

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

### 2.6 Minor / informational (reviewed, intentionally not changed)
- `getClientIp` trusts `CF-Connecting-IP` / `X-Forwarded-For` — correct only
  behind Cloudflare; document that direct exposure must strip those headers.
- `verifyPlaybackToken` skips the nonce check when no nonce was minted —
  acceptable for the current single-use flow; consider requiring nonces.
- `resolveAllowedOrigin` echoes any `Origin` — intentional for embeds.
- `SlidingWindowLimiter` evicts the oldest key when full — bounded memory,
  slightly weakens the window under abuse.
- `/api/v1/resolver-test` is unauthenticated and echoes resolver URL +
  token length/last-4 with no rate limit — add a limiter or gate it to
  non-production.
- `liveness.ts` / `vidly.ts` fetches still use native `redirect:'follow'`
  (probe-only, no relay credentials) — candidate for
  `fetchWithSafeUpstreamRedirects`; `vidly.ts:118` is pinned by
  `approved-source-contract.mjs:182` and must be updated together.
- Plain-fetch paths lack DNS-rebinding defense (hostname resolving private
  passes the URL-only check; `guardedLookup` covers only `ticket.ro` and
  some liveness paths).

---

## 3. Verification status (this branch, via GitHub Actions)

- **14 workflows green**, including: Live source audit, Source 1 full
  row/language audit, Source 2–6 live coverage, Candidate player vs
  production, TGVIDX case study, Roxy dashboard, Active-source diagnostic,
  Browser DASH, Skip/next-episode, Startup recovery, Subtitle font, Vidly
  alternate, Player play rejection.
- **Live verification of the active sources: 13/14 jobs pass** — real media
  bytes through the *modified* relay verified for sources 1–4, 5 and 6
  (only one AnimeSalt title degraded).
- Security workflow: advisories / typecheck / build / secret scan green;
  SSRF guard + fuzz green locally and in the suite up to the pre-existing
  pressure test (§2.1).
- Local full suite (`npm test`, 81 commands) green after every change.
