# AnimeSalt qualification gate (research only)

AnimeSalt is a recovered historical integration, not a new production source. Its old Source 28 implementation was archived when Elfura was reduced to four approved sources. This gate does **not** restore it or change the production source count.

## Pass conditions

1. `npm run build` and the full `npm test` suite pass on GitHub Actions.
2. Offline candidate checks prove Japanese-animation-only eligibility, season-1 bounds, exact episode-title matching, strict player-origin/path validation, safe HTTPS manifests, and SSRF rejection.
3. The unchanged production manifest still lists only Source 1 through Source 4.
4. Live TMDB metadata and the real catalogue resolve Naruto S1E1/E2 and Jujutsu Kaisen S1E1/E2 without guessed episode mappings.
5. The current registry/liveness verifier confirms an HLS manifest with both Hindi and English audio tracks for each sample.
6. A real Chromium session switches Hindi → English → Hindi, measures non-silent decoded audio for both languages, decodes video, seeks, and sees different frames for each pair of episodes.
7. Playback succeeds through Elfura's current backend stream relay in `full` mode; candidate URLs never become a user-facing provider link.

All live checks run only in `.github/workflows/animesalt-qualification.yml` on GitHub Actions. A green run makes the candidate eligible for a separate review; it does not register, deploy, or automatically authorize a fifth source. The candidate implementation is isolated under `backend/test/` and must stay out of `backend/src/sources/` until explicitly approved.
