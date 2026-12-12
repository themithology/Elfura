#!/usr/bin/env node
/**
 * The standing rules, checked against the code.
 *
 * Every one of these was a decision the operator made explicitly, several of
 * them after being burned. A later change that quietly reverses one is exactly
 * how this project has lost days: a "fix" that contradicts a rule nobody wrote
 * down. The rules live here so a contradiction fails a test instead of a viewer.
 *
 * Add a rule when a decision is made. Do not delete one because it is
 * inconvenient - change the code, or ask the operator to change the rule.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const rules = [];
const rule = (name, check) => {
  try {
    check();
    rules.push({ name, ok: true });
  } catch (error) {
    rules.push({ name, ok: false, why: error.message });
  }
};

/* ── deployment ───────────────────────────────────────────────────────────── */

rule('TMDB_API_BASE stays on /4 (this install has always used it)', () => {
  for (const file of ['deploy/STREAMING.env', 'deploy/RESOLVER.env']) {
    assert.match(read(file), /^TMDB_API_BASE=https:\/\/api\.themoviedb\.org\/4$/m, file);
  }
});

rule('both nodes bind 0.0.0.0', () => {
  for (const file of ['deploy/STREAMING.env', 'deploy/RESOLVER.env']) {
    assert.match(read(file), /^HOST=0\.0\.0\.0$/m, file);
  }
});

rule('viewer rate limiting stays off by default', () => {
  for (const file of ['deploy/STREAMING.env', 'deploy/RESOLVER.env']) {
    assert.match(read(file), /^RATE_LIMIT_PER_MIN=0$/m, file);
  }
});

rule('env files carry no comment lines', () => {
  for (const file of ['deploy/STREAMING.env', 'deploy/RESOLVER.env']) {
    assert.doesNotMatch(read(file), /^#/m, file);
  }
});

rule('node ports: streaming 3001, resolver 3002', () => {
  assert.match(read('deploy/STREAMING.env'), /^SERVER_PORT=3001$/m);
  assert.match(read('deploy/RESOLVER.env'), /^ELFURA_RESOLVER_PORT=3002$/m);
});

/* ── memory ───────────────────────────────────────────────────────────────── */

rule('no heap ceiling unless explicitly asked for', () => {
  const index = read('index.js');
  assert.match(index, /ELFURA_MAX_OLD_SPACE_MB/, 'the opt-in must still exist');
  assert.doesNotMatch(
    index,
    /flags\.push\(`--max-old-space-size=\d+/,
    'a hardcoded ceiling must never come back',
  );
});

/* ── the split ────────────────────────────────────────────────────────────── */

rule('.env is published to process.env before anything reads it', () => {
  assert.match(read('index.js'), /loadDotEnvIntoProcess/, 'the launcher reads .env first');
  const index = read('backend/src/index.ts');
  assert.match(index, /hydrateProcessEnvFromDotEnv/, 'the backend publishes it');
  assert.ok(
    index.indexOf('hydrateProcessEnvFromDotEnv()') < index.indexOf('resolverConfig()'),
    'and does so BEFORE the resolver is chosen',
  );
});

rule('the streaming node never scrapes when a resolver is configured', () => {
  const index = read('backend/src/index.ts');
  const remoteBranch = index.slice(index.indexOf('if (remote) {'), index.indexOf('} else if (!allowLocalFallback)'));
  assert.doesNotMatch(
    remoteBranch,
    /createLocalPlaybackResolver/,
    'no local resolver may exist in the remote branch - that is how it started scraping mid-stream',
  );
  const proxy = read('backend/src/playback-resolver.ts');
  assert.doesNotMatch(proxy, /options\.local\.resolve/, 'the proxy must never delegate to local');
});

rule('split streaming deployment refuses local source fallback', () => {
  const streaming = read('deploy/STREAMING.env');
  assert.ok(streaming.includes('ELFURA_RESOLVER_URL=http://'), 'the streaming role must use the separate resolver');
  assert.match(streaming, /^ELFURA_RESOLVER_ALLOW_LOCAL=0$/m, 'invalid resolver configuration must not restart local scraping');
  assert.match(read('.env.example'), /^# ELFURA_RESOLVER_ALLOW_LOCAL=0$/m, 'the deployment example must document fail-closed mode');
});

rule('Dumb Broker stays opt-in and discovery-only', () => {
  const broker = read('backend/src/sources/dumb-broker.ts');
  const registry = read('backend/src/sources/registry.ts');
  assert.match(broker, /BROKER_URL|Dumb Broker/);
  assert.match(broker, /'x-key': fetchKey/);
  assert.doesNotMatch(broker, /globalThis\.fetch\s*=/, 'the broker must not replace global fetch');
  assert.match(registry, /createResolverDiscoveryFetch/);
  for (const file of ['backend/src/relay.ts', 'backend/src/restricted-fetch.ts', 'backend/src/sources/liveness.ts', 'backend/src/tmdb.ts']) {
    assert.doesNotMatch(read(file), /DumbBroker|createResolverDiscoveryFetch|BROKER_URL|FETCH_KEY/, `${file} stays on its existing direct transport`);
  }
});

rule('one resolver call, no retry, no health check', () => {
  const proxy = read('backend/src/playback-resolver.ts');
  // Anchor on the resilient factory: several resolvers define resolve(), and
  // searching for the first one lands in the wrong class.
  const factoryAt = proxy.indexOf('export function createResilientPlaybackResolver');
  assert.ok(factoryAt > 0, 'the resilient resolver must exist');
  const body = proxy.slice(proxy.indexOf('async resolve(request: PlaybackRequest)', factoryAt));
  const end = body.search(/\n\s+probe:\s/);
  const resolveBody = end === -1 ? body : body.slice(0, end);
  assert.equal(
    (resolveBody.match(/options\.remote\.resolve\(/g) ?? []).length,
    1,
    'exactly one call to the resolver per request',
  );
  assert.doesNotMatch(resolveBody, /options\.remote\.probe\(/, 'no health check inside resolve');
});

rule('playback resolution allows 20 seconds while remote resolver calls stay within that limit', () => {
  const player = read('src/core/player.ts');
  assert.equal(
    (player.match(/AbortSignal\.timeout\(20_000\)/g) ?? []).length,
    2,
    'initial playback and its token-refresh retry both allow 20 seconds',
  );
  assert.match(player, /AbortSignal\.timeout\(fallback \? 20_000 : 10_000\)/, 'full recovery may wait 20 seconds; partial late-wave polls remain bounded');
  const remote = read('backend/src/playback-resolver-remote.ts');
  const m = remote.match(/ELFURA_RESOLVER_TIMEOUT_MS \|\| ([\d_]+)/);
  assert.ok(m, 'the client timeout must be readable');
  const client = Number(m[1].replace(/_/g, ''));
  assert.ok(client < 20_000, `resolver client patience ${client}ms must stay under the player's 20000ms`);
});

/* ── other standing decisions ─────────────────────────────────────────────── */

rule('AniList episode overrides stay separate from TMDB route episodes', () => {
  const schema = read('src/core/params.ts');
  assert.match(schema, /key: 'anilistEpisode'/, 'the iframe URL schema exposes an AniList episode field');
  assert.match(schema, /supplied AniList media ID.*independent from TMDB season\/episode/, 'the AniList episode is independent of TMDB route values');
  const player = read('src/core/player.ts');
  assert.match(player, /searchParams\.set\('anilistEpisode'/, 'playback requests carry the separate number');
  const source = read('backend/src/sources/animesalt.ts');
  assert.match(source, /query\.anilistEpisode \?\? episode/, 'Source 5 uses AniList numbering when supplied');
});

rule('production stream tickets are server-bound and fully relayed', () => {
  assert.match(read('backend/src/config.ts'), /BIND_STREAM_TICKETS/, 'the viewer-binding policy is configurable');
  assert.match(read('backend/src/index.ts'), /bindPlaybackStreamTickets\(resolved, cfg\.secret, req\)/, 'the trusted media edge binds resolver tickets before returning them');
  assert.match(read('backend/src/relay.ts'), /verifyStreamTicketBinding\(opts\.secret, req,/, 'the relay verifies the fingerprint server-side');
  assert.match(read('backend/src/relay.ts'), /setRelayResponseCache\(res, policy, ticket\.vb\)/, 'viewer-bound relay responses are not cached before verification');
  assert.match(read('backend/src/relay.ts'), /Boolean\(ticket\.vb\)/, 'bound sessions force relay mode before manifest rewriting');
  assert.match(read('backend/src/relay.ts'), /options\.viewerBinding !== undefined/, 'the TypeScript HLS/DASH cores refuse offload when a binding is present');
  assert.match(read('native/elfura-fast/src/lib.rs'), /options\.viewer_binding\.is_none\(\)/, 'the native HLS core also refuses bound direct offload');
});

rule('playback tokens stay stateless HMAC', () => {
  assert.match(read('backend/src/security.ts'), /createHmac/, 'no session store, safe across processes');
});

/* ── report ───────────────────────────────────────────────────────────────── */

const failed = rules.filter((r) => !r.ok);
for (const r of rules) console.log(`${r.ok ? '  ok  ' : ' FAIL '} ${r.name}${r.why ? `\n        ${r.why}` : ''}`);
console.log(`\n${rules.length - failed.length}/${rules.length} standing rules hold`);
if (failed.length) process.exit(1);
