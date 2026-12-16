import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Pop-under ad policy (operator directive: panel-only, ads everywhere).
 *
 * The admin panel is the single authority: master switch + ad-free site list.
 * There are NO hardcoded exemptions — no brand list, no localhost carve-out,
 * no referrer requirement. Ads are served on every page (landing + embed) and
 * the server strips the static pop-under snippet only for panel-exempt requests.
 * The retired llvpn tag must be gone everywhere.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elfura-ads-'));
process.env.ROXY_DATA_DIR = dir;
process.env.ELFURA_SECRET = 'ads-test-secret';
process.env.ALLOWED_ORIGINS = '*';
process.env.OPENSUBTITLES_ENABLED = '0';
process.env.ELFURA_SELF_TEST = '0';
process.env.TMDB_API_BASE = 'https://tmdb.fake';
process.env.TMDB_API_KEY = 'x';
delete process.env.ELFURA_POPUNDER_SRC;

const { AdSettingsStore, decideAds, normalizeHost, siteMatches, staticAdsAllowed, stripPopunderTag } =
  await import('../../dist/backend/ads.js');

const AD_SCRIPT = '4xfreedom.com/1/120bbfb2641cdab678b85c4203ea372b';

// ── helpers ────────────────────────────────────────────────────────────────
assert.equal(normalizeHost('https://WWW.Example.COM:8443/watch?x=1'), 'example.com');
assert.equal(normalizeHost(' example.com. '), 'example.com');
assert.equal(normalizeHost('http://user:pw@player.example.com/a'), 'player.example.com');
assert.ok(siteMatches('player.example.com', ['example.com']));
assert.ok(siteMatches('example.com', ['example.com']));

// ── policy: the panel is the only authority ────────────────────────────────
process.env.ELFURA_POPUNDER_SRC = 'https://network.test/tag.js';
const on = { enabled: true, adFreeSites: [] };

assert.equal(decideAds({ parentSite: 'https://partner.example.com', requestHost: 'player.elfura.app' }, on).serve, true);
assert.equal(
  decideAds({ parentSite: 'https://theogpiratebot.online', requestHost: 'player.x' }, on).serve,
  true,
  'brand domains are NOT hardcoded anymore — the panel decides',
);
assert.equal(decideAds({ parentSite: 'https://www.theogpiratebot.to/watch', requestHost: 'player.x' }, on).serve, true);
assert.equal(decideAds({ parentSite: 'http://localhost:5173', requestHost: 'player.x' }, on).serve, true, 'localhost parent gets ads — no carve-out');
assert.equal(decideAds({ parentSite: '', requestHost: 'player.x' }, on).serve, true, 'no referrer still gets ads — everywhere');
assert.equal(decideAds({ parentSite: 'https://partner.example.com', requestHost: 'player.x' }, { enabled: false, adFreeSites: [] }).serve, false, 'master switch off');
assert.equal(
  decideAds({ parentSite: 'https://partner.example.com', requestHost: 'player.x' }, { enabled: true, adFreeSites: ['partner.example.com'] }).serve,
  false,
  'site marked ad-free in the panel',
);
delete process.env.ELFURA_POPUNDER_SRC;
assert.equal(decideAds({ parentSite: 'https://partner.example.com', requestHost: 'player.x' }, on).serve, false, 'injectable src defaults off');

// ── static snippet policy + strip ──────────────────────────────────────────
assert.equal(staticAdsAllowed({ enabled: true, adFreeSites: [] }, ''), true, 'direct visits see the static tag');
assert.equal(staticAdsAllowed({ enabled: true, adFreeSites: [] }, 'https://theogpiratebot.online/x'), true, 'brand sites are panel decisions, not code');
assert.equal(staticAdsAllowed({ enabled: false, adFreeSites: [] }, 'https://partner.example.com'), false, 'master switch strips everywhere');
assert.equal(staticAdsAllowed({ enabled: true, adFreeSites: ['partner.example.com'] }, 'https://partner.example.com/watch'), false, 'panel ad-free site gets stripped');
assert.equal(staticAdsAllowed({ enabled: true, adFreeSites: ['partner.example.com'] }, 'https://other.example.com'), true, 'other sites unaffected');

const marked = `<html><head>\n<!-- elfura-popunder --><script src="https://${AD_SCRIPT}"></script>\n<!-- /elfura-popunder -->\n<title>x</title></head></html>`;
const stripped = stripPopunderTag(marked);
assert.ok(!stripped.includes('elfura-popunder'), 'markers removed');
assert.ok(!stripped.includes(AD_SCRIPT), 'tag removed');
assert.ok(stripped.includes('<title>x</title>'), 'rest of the document survives');
assert.equal(stripPopunderTag('<html><head></head></html>'), '<html><head></head></html>', 'unmarked html untouched');

// ── persistence (admin panel writes) ───────────────────────────────────────
const store = new AdSettingsStore(dir);
assert.equal(store.get().enabled, true, 'ads default on');
store.setSiteAdFree('https://www.Partner.Example.com/watch', true);
assert.deepEqual(store.get().adFreeSites, ['partner.example.com']);
const reopened = new AdSettingsStore(dir);
assert.deepEqual(reopened.get().adFreeSites, ['partner.example.com'], 'settings survive a restart');
reopened.setSiteAdFree('partner.example.com', false);
assert.deepEqual(new AdSettingsStore(dir).get().adFreeSites, []);
reopened.setEnabled(false);
assert.equal(new AdSettingsStore(dir).get().enabled, false);

// Cross-process visibility: a panel write from ANOTHER process (file change
// this instance never made) must be visible on the next get() — no restart.
fs.writeFileSync(path.join(dir, 'ad-settings.json'), JSON.stringify({ enabled: true, adFreeSites: ['w2.test'] }));
const early = new AdSettingsStore(dir);
assert.deepEqual(early.get().adFreeSites, ['w2.test'], 'a fresh instance reads the file');
fs.writeFileSync(path.join(dir, 'ad-settings.json'), JSON.stringify({ enabled: false, adFreeSites: ['w3.test'] }));
assert.deepEqual(early.get().adFreeSites, ['w3.test'], 'an existing instance picks up another writer');
assert.equal(early.get().enabled, false, 'enabled flips without a restart');
fs.writeFileSync(path.join(dir, 'ad-settings.json'), JSON.stringify({ enabled: true, adFreeSites: [] }));

// ── serving: static tag everywhere, stripped only by the panel ─────────────
new AdSettingsStore(dir).setEnabled(true);
const { createBackendServer } = await import('../../dist/backend/index.js');
const realFetch = globalThis.fetch;
const { server } = createBackendServer({ port: 0, host: '127.0.0.1' });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const get = (p, referer, publicHost = 'player.elfura.app') =>
  realFetch(`http://127.0.0.1:${port}${p}`, {
    headers: {
      Accept: 'text/html',
      ...(publicHost ? { 'X-Forwarded-Host': publicHost } : {}),
      ...(referer ? { Referer: referer } : {}),
    },
  });

try {
  const login = await realFetch(`http://127.0.0.1:${port}/roxy/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, Host: `127.0.0.1:${port}` },
    body: JSON.stringify({ password: 'ads-test-secret' }),
  });
  assert.equal(login.status, 200, 'admin login works');
  const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
  const admin = (method, body) =>
    realFetch(`http://127.0.0.1:${port}/roxy/api/ads`, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, Host: `127.0.0.1:${port}`, Cookie: cookie },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  const initial = await (await admin('GET')).json();
  assert.equal(initial.enabled, true);
  assert.ok(!('alwaysAdFree' in initial), 'no hardcoded always-free list in the API');
  assert.ok(!('localhostExempt' in initial), 'no localhost exemption in the API');
  assert.equal(initial.src, '', 'injectable tag defaults off');

  const hasTag = (body) => body.includes(AD_SCRIPT);
  const countTag = (body) => body.split(AD_SCRIPT).length - 1;

  // The static snippet ships with every page — embed AND landing.
  const partner = await (await get('/embed/movie/550', 'https://partner.example.com/watch')).text();
  assert.ok(hasTag(partner), 'partner embed carries the static pop-under');
  assert.equal(countTag(partner), 1, 'exactly one ad tag');
  assert.ok(!partner.includes('llvpn.com'), 'retired provider is gone');

  const landing = await (await get('/', 'https://partner.example.com/watch')).text();
  assert.ok(hasTag(landing), 'landing pages carry the tag too — ads everywhere');

  const noReferer = await (await get('/embed/movie/550')).text();
  assert.ok(hasTag(noReferer), 'no referrer still gets ads');

  const brand = await (await get('/embed/movie/550', 'https://theogpiratebot.online/movie/550')).text();
  assert.ok(hasTag(brand), 'brand domain gets ads until the operator marks it ad-free');

  const localReferer = await (await get('/embed/movie/550', 'http://localhost:3000/movie/550')).text();
  assert.ok(hasTag(localReferer), 'localhost referer gets ads — no carve-out');

  const devBox = await (await get('/embed/movie/550', 'https://partner.example.com/watch', '')).text();
  assert.ok(hasTag(devBox), 'loopback request host gets ads — no carve-out');

  // Panel: mark the partner site ad-free → embed and landing both stripped.
  assert.equal((await admin('POST', { site: 'https://partner.example.com/watch', adFree: true })).status, 200);
  const afterSwitch = await (await get('/embed/movie/550', 'https://partner.example.com/watch')).text();
  assert.ok(!hasTag(afterSwitch), 'panel ad-free site gets no tag');
  const landingAfter = await (await get('/', 'https://partner.example.com/watch')).text();
  assert.ok(!hasTag(landingAfter), 'panel ad-free site gets no tag on landing either');

  // And back on again.
  await admin('POST', { site: 'partner.example.com', adFree: false });
  const backOn = await (await get('/embed/movie/550', 'https://partner.example.com/watch')).text();
  assert.ok(hasTag(backOn), 'removing the exemption restores ads');

  // Global switch wins over everything.
  await admin('POST', { enabled: false });
  const globallyOff = await (await get('/embed/movie/550', 'https://partner.example.com/watch')).text();
  assert.ok(!hasTag(globallyOff), 'global switch off means no ads anywhere');
  const landingOff = await (await get('/', 'https://partner.example.com/watch')).text();
  assert.ok(!hasTag(landingOff), 'global switch off strips landing too');
  await admin('POST', { enabled: true });

  // The optional injectable path still works when the operator sets a URL.
  process.env.ELFURA_POPUNDER_SRC = 'https://network.test/tag.js';
  const injected = await (await get('/embed/movie/550', 'https://partner.example.com/watch')).text();
  assert.ok(injected.includes('network.test/tag.js'), 'env-configured tag injects into embeds');
  assert.ok(injected.includes(AD_SCRIPT), 'static tag coexists');
  delete process.env.ELFURA_POPUNDER_SRC;

  console.log('✓ pop-under ads: panel-only policy, static tag everywhere, no hardcoded exemptions');
} finally {
  globalThis.fetch = realFetch;
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
