# HindiAnime candidate research

**Status:** owner-authorized research only; not registered as a production source.

## Permission and attribution

The user provided written permission from the HindiAnime repository owner authorizing Elfura to copy, modify, and integrate the repository code; use its APIs, scrapers, and endpoints; and redistribute the resulting code as part of Elfura. The owner requested a credit/link to the repository. This permission is recorded as user-provided correspondence; the upstream repository itself still has no formal license file.

Credit: [HindiAnime repository](https://github.com/beatanime-hindidubbed/beat-anime-stream).

## Desk-screen findings

The reviewed frontend uses four public API replica bases on Render and requests Hindi episode streams with `anilistId`, season, episode, and `type=series`. Its Hindi watch flow only accepts two named providers (`StreamHG` and `EarnVids`), prefers an HLS-like URL, and otherwise opens an embed. The UI can fall back to English when a Hindi source is absent. The provider's Hindi claim and its use of AniList IDs are code-level evidence only; they do not establish a real Hindi audio track, smooth playback in Elfura, or reliability.

A bounded GitHub Actions probe is defined in `.github/workflows/hindianime-live-qualification.yml`. It checks three fixed AniList IDs across the four published replicas, and makes at most one bounded proxy-manifest request per title. It records only status/timing, provider name, response format, and HLS audio metadata; stream URLs and response bodies are omitted from artifacts. It does not enable or integrate the source.

## Evidence gate before integration

1. Correct AniList identity and season/episode resolution for multiple anime.
2. Hindi audio verified from actual HLS track metadata or independently established playback—not provider labels alone. If Hindi is a single-track file without tags, a listening or otherwise independent language check is required.
3. Direct browser playback through Elfura's own sealed relay, including startup, a sustained interval, and a recovery/failover scenario.
4. Spaced repeat rounds with bounded request volume and no persistent 403/429 pattern.
5. Hindi remains selected when available; fallback to another language must be explicit and must not be mislabeled as Hindi.

No Source 8 registration or UI/default change is authorized by this research workflow. If the gate passes, credit the repository in `THIRD-PARTY-NOTICES.md` and document the granted permission scope without publishing private correspondence.
