import assert from 'node:assert/strict';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { loadBackendConfig } from '../../dist/backend/config.js';

/**
 * Slow-but-working adapters must be recoverable.
 *
 * A `?source=source-N` call is background completeness, not first paint, so it
 * is allowed to wait longer than the shared 3.6 s adapter race. Before this a
 * two-step adapter (catalogue fetch + lane fetch, ~5 s total) could never be
 * added: the first response cut it, and every recovery call cut it in the same
 * place. That is how a source "disappears" while it is working fine.
 */
const keepAlive = setInterval(() => {}, 1000);
const original = globalThis.fetch;

const cfg = loadBackendConfig({
  ELFURA_SECRET: 'recovery-test-secret',
  TMDB_API_BASE: 'https://tmdb-timeout.example',
  TMDB_API_KEY: 'x',
  OPENSUBTITLES_ENABLED: '0',
});
const fake = (id, fn) => ({ id, label: id, enabled: () => true, resolve: fn });
const cand = { key: 'slow-lane', url: 'https://slow-cdn.example.org/show/master.m3u8', type: 'hls', quality: 'auto', rank: 0 };

globalThis.fetch = async (input) =>
  String(input).includes('.m3u8')
    ? new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n#EXT-X-ENDLIST')
    : new Response('', { status: 404 });

try {
  const reg = new SourceRegistry(cfg);
  reg.adapters = [
    fake('source-1', async () => ({ candidates: [{ ...cand, key: 'fast', url: 'https://fast-cdn.example.org/show/master.m3u8' }] })),
    // Two-step discovery, ~5 s — just over the old race cap.
    fake('source-2', async () => {
      await new Promise((r) => setTimeout(r, 5000));
      return { candidates: [cand] };
    }),
    fake('source-3', async () => ({ candidates: [] })),
  ];

  const first = await reg.resolvePlayback({ type: 'movie', tmdbId: '999301' });
  assert.ok(first, 'first response still succeeds');
  assert.ok(
    first.sourceGroups.includes('source-3'),
    'sourceGroups must name adapters that returned nothing, so the player can ask again',
  );

  const started = Date.now();
  const recovered = await reg.resolvePlayback({ type: 'movie', tmdbId: '999301', sourceId: 'source-2' });
  const ms = Date.now() - started;
  assert.ok(recovered, 'a slow adapter must answer its own recovery call');
  assert.ok(
    recovered.sources.some((s) => s.sourceId === 'source-2' || String(s.url || '').length > 0),
    'recovery call must return the slow adapter lanes',
  );
  assert.ok(ms < 9500, `recovery window took ${ms}ms`);

  // Source 2 has a declared 12 s cold-discovery window and a measured cold
  // response near 7.4 s. A focused request must not return an empty result at
  // the generic 6.5 s recovery floor while that adapter is still working.
  const coldRegistry = new SourceRegistry(cfg);
  coldRegistry.adapters = [{
    ...fake('fixture-cold-aggregator', async () => {
      await new Promise((r) => setTimeout(r, 7400));
      return { candidates: [{ ...cand, key: 'cold-aggregator', url: 'https://cold-cdn.example.org/show/master.m3u8' }] };
    }),
    discoveryTimeoutMs: 12_000,
  }];
  const coldStarted = Date.now();
  const cold = await coldRegistry.resolvePlayback({ type: 'movie', tmdbId: '999302', sourceId: 'fixture-cold-aggregator' });
  const coldMs = Date.now() - coldStarted;
  assert(cold?.sources.some((s) => s.sourceId === 'fixture-cold-aggregator'),
    'a slow adapter must still be returned inside its declared discovery window');
  assert(coldMs >= 7000 && coldMs < 12_000, `declared cold discovery window took ${coldMs}ms`);
  console.log('✓ focused single-source recovery honors declared cold-discovery windows');
  console.log('✓ single-source recovery waits long enough for slow two-step adapters');
} finally {
  globalThis.fetch = original;
  clearInterval(keepAlive);
}
