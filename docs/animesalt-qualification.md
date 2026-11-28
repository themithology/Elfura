# Source 5 production acceptance

AnimeSalt was historically Source 28 and was kept test-only until its live qualification passed. The operator has now approved the qualified adapter for production registration as **Source 5**. The public manifest, player, and playback responses use only generic IDs and labels (`source-5`, `Source 5`); provider names and upstream stream URLs stay inside the backend, and streams remain sealed behind Elfura's relay.

## Production contract

1. The manifest has exactly five registered source IDs, and the full offline regression suite and deployment/archive checks pass.
2. Source 5 is anime-episode-only: it requires TV season 1, TMDB metadata confirming Japanese animation, and an exact normalized episode-title match before contacting the player API.
3. The iframe must use the measured HTTPS player origin and exact video-ID path. Manifest candidates must use safe HTTPS URLs; unsafe, ambiguous, non-anime, unsupported-season, and missing-metadata cases fail closed.
4. Audio languages are not claimed by the adapter. The production liveness/manifest pipeline discovers them dynamically.
5. Real-source acceptance runs only in GitHub Actions. The live browser check resolves Naruto and Jujutsu Kaisen S1E1/E2 through the registered production manifest, verifies each sealed HLS manifest and its multi-audio evidence, exercises the full backend relay, and checks decoded video, audio switching, seeking, and distinct episode frames in Chromium.
6. The Pterodactyl archive declares `wreq-js@3.2.0` as an **optional** dependency for the catalogue page's TLS fingerprint. The player API remains on Node fetch, and missing/unloadable `wreq-js` falls back to Node fetch without preventing boot or disabling the other four sources.

The qualification workflow and offline safety contract are in `.github/workflows/animesalt-qualification.yml`, `backend/test/animesalt-source-contract.mjs`, and `backend/test/animesalt-live-browser.mjs`. No real-origin probe is run locally.

## Evidence and caveats

The candidate passed one full Actions qualification run, [46179684881](https://github.com/themithology/Elfura/actions/runs/46179684881), after earlier live failures [46178892819](https://github.com/themithology/Elfura/actions/runs/46178892819) and [46179277264](https://github.com/themithology/Elfura/actions/runs/46179277264). The green result covered four episodes with full relay and Chromium playback; one passing run is not a stability guarantee.

The separate approved-source baseline [46177473879](https://github.com/themithology/Elfura/actions/runs/46177473879) passed Fight Club but still had unresolved relay-byte failures for Game of Thrones S1E1 and Naruto S1E1. Those failures were not diagnosed as caused by AnimeSalt, and adding Source 5 does not claim to fix them. A new real-source/relay/browser Actions verification is expected after changes to the production adapter.

Registering Source 5 is a code integration only. It does not deploy the archive or change a running VPS.
