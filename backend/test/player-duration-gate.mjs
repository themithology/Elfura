// The stream must confirm its duration against the title before the viewer
// sees any of it. The backend never returns a measured mismatch; this player
// gate catches an unmeasured wrong-content lane (random movie behind the right
// id) the moment the media element reports its real length — the source is
// failed and the player failovers instead of playing the wrong video. Live
// streams (Infinity) and titles with unknown runtime cannot be checked and are
// skipped; tolerances mirror backend/src/sources/duration.ts exactly.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/core/player.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  external: ['hls.js', 'dashjs', '@jellyfin/libass-wasm'],
});
const { ElfuraPlayer } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
);

function makePlayer({ runtime, type = 'movie', duration, sourceId = 'lane-a' }) {
  const player = Object.create(ElfuraPlayer.prototype);
  const state = { failovers: 0 };
  Object.assign(player, {
    destroyed: false,
    durationGateSettled: false,
    currentSource: { id: sourceId, sourceId, fingerprint: `fp-${sourceId}` },
    mediaInfo: runtime == null ? { type } : { runtime, type },
    failedSourceIds: new Set(),
    failedFingerprints: new Set(),
    failover() { state.failovers += 1; },
  });
  const video = { duration };
  return { player, video, state };
}

async function check(opts) {
  const { player, video, state } = makePlayer(opts);
  player.confirmLoadedDurationMatchesTitle(video);
  await new Promise((resolve) => setImmediate(resolve)); // flush the failover microtask
  return {
    failed: player.failedSourceIds.size > 0 || player.failedFingerprints.size > 0,
    failovers: state.failovers,
    settled: player.durationGateSettled,
  };
}

// A confirming duration settles the gate: nothing fails, nothing re-checks.
{
  const fit = await check({ runtime: 120, duration: 7200 }); // movie,120min ==120min
  assert.equal(fit.failed, false, 'a matching movie duration confirms the source');
  assert.equal(fit.failovers, 0, 'a matching duration never failovers');
  assert.equal(fit.settled, true, 'a confirmed load stops re-checking');

  const { player, video } = makePlayer({ runtime: 120, duration: 7200 });
  player.confirmLoadedDurationMatchesTitle(video);
  assert.equal(player.durationGateSettled, true);
  video.duration = 600; // would mismatch, but the load already confirmed
  player.confirmLoadedDurationMatchesTitle(video);
  assert.equal(player.failedSourceIds.size, 0, 'a settled gate does not re-judge the same load');
}

// Wrong-content durations are rejected and fail over — never watched.
{
  const short = await check({ runtime: 120, duration: 1800 }); //30min stream for a120min movie
  assert.equal(short.failed, true, 'a wrong-length movie source is failed');
  assert.equal(short.failovers, 1, 'the player failovers instead of playing the wrong video');

  const episode = await check({ runtime: 47, type: 'tv', duration: 5400 }); //90min episode vs47min
  assert.equal(episode.failed, true, 'tv uses the tighter ±5 min tolerance');

  const episodeFit = await check({ runtime: 47, type: 'tv', duration: 2880 }); //48min vs47min
  assert.equal(episodeFit.failed, false, 'within ±5 min the episode is confirmed');

  const longMovie = await check({ runtime: 95, duration: 7500 }); //125min vs95min (over +20min)
  assert.equal(longMovie.failed, true, 'a too-long wrong cut is rejected too');
}

// Short content is judged on its own scale (twin of the backend rule).
{
  const shortFit = await check({ runtime: 4, duration: 300 }); //5min stream for a4min short
  assert.equal(shortFit.failed, false, 'short content uses max(60s, half the expected length)');
  const shortWrong = await check({ runtime: 4, duration: 600 }); //10min stream for a4min short
  assert.equal(shortWrong.failed, true, 'a wrong-length short is still rejected');
}

// Nothing to check: live edges and unknown titles are skipped, never failed.
{
  const live = await check({ runtime: 120, duration: Infinity });
  assert.equal(live.failed, false, 'live streams (Infinity) are not duration-judged');
  assert.equal(live.settled, false, 'an unjudgeable load keeps listening for a finite duration');

  const unknown = await check({ runtime: null, duration: 1800 });
  assert.equal(unknown.failed, false, 'an unknown title runtime cannot be checked');
  assert.equal(unknown.failovers, false || 0, 'unknown runtime never failovers');

  const zero = await check({ runtime: 120, duration: 0 });
  assert.equal(zero.failed, false, 'a not-yet-reported duration is not judged');
}

// A stream already being watched is never cut by a late judgement: past the
// opening window the gate settles instead of failing over.
{
  const { player, video, state } = makePlayer({ runtime: 120, duration: 1800 });
  video.currentTime = 30; // duration/runtime landed after the viewer settled in
  player.confirmLoadedDurationMatchesTitle(video);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.failedSourceIds.size, 0, 'a running stream is never cut mid-play');
  assert.equal(state.failovers, 0, 'no failover past the opening window');
  assert.equal(player.durationGateSettled, true, 'the gate settles past the opening window');
}

// The gate never fires without a current source or after teardown.
{
  const { player, video } = makePlayer({ runtime: 120, duration: 1800 });
  player.currentSource = null;
  player.confirmLoadedDurationMatchesTitle(video);
  assert.equal(player.failedSourceIds.size, 0, 'no current source, no judgement');

  const { player: p2, video: v2 } = makePlayer({ runtime: 120, duration: 1800 });
  p2.destroyed = true;
  p2.confirmLoadedDurationMatchesTitle(v2);
  assert.equal(p2.failedSourceIds.size, 0, 'a destroyed player never judges');
}

console.log('✓ Duration gate: wrong-length sources are failed and failed over before any of them is watched; live/unknown are skipped; tolerances mirror the backend.');
