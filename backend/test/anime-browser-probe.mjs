#!/usr/bin/env node
/**
 * Anime candidate — BROWSER probe (ID-solid) against the live vidnest.fun
 * embed surface, because plain fetch gets the Cloudflare 403 from datacenter
 * IPs. A real Chromium loads the embed the way a viewer would, and we capture
 * the media requests the player actually issues (m3u8/mp4), per language page:
 *
 *   TMDB id -> api.ani.zip/mappings -> AniList id
 *           -> vidnest.fun/anime/{al}/{ep}/{hindi|sub|dub}  (+ animepahe sub)
 *
 * Metrics per title (same 14 as Source 5's qualification, S01E01):
 *   resolved        - any media request answered 2xx
 *   hindiLabelled   - the /hindi page issued media requests
 *   hindiMediaBytes - bytes observed on the /hindi page's media responses
 *
 * Bar (Source 5 @1b1f2e3): 14/14, 14/14, 14/14.
 * Runs on GitHub Actions with playwright-core + @sparticuz/chromium.
 */
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';

const HEADERS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const ANIZIP = 'https://api.ani.zip/mappings';
const VIDNEST = 'https://vidnest.fun';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const TITLES = [
  { title: 'Naruto', tmdb: '46260' },
  { title: 'Spy × Family', tmdb: '120089' },
  { title: 'Jujutsu Kaisen', tmdb: '95479' },
  { title: 'Demon Slayer', tmdb: '85937' },
  { title: 'My Hero Academia', tmdb: '65930' },
  { title: 'One Piece', tmdb: '37854' },
  { title: 'Attack on Titan', tmdb: '1429' },
  { title: 'Black Clover', tmdb: '73223' },
  { title: 'Solo Leveling', tmdb: '127532' },
  { title: 'Chainsaw Man', tmdb: '114410' },
  { title: 'Death Note', tmdb: '13916' },
  { title: 'Haikyu!!', tmdb: '60863' },
  { title: 'Frieren', tmdb: '209867' },
  { title: 'The Apothecary Diaries', tmdb: '220542' },
];

// Hindi is NOT a valid path segment (that 200s to the homepage). Battery of
// candidate ways the embed may expose it — tried in order until one yields
// media; the winning query shape is reused for the rest of the run.
const HINDI_CANDIDATES = [
  (al, ep) => `/anime/${al}/${ep}/sub?server=hindi`,
  (al, ep) => `/anime/${al}/${ep}/sub?lang=hindi`,
  (al, ep) => `/anime/${al}/${ep}/sub?audio=hindi`,
  (al, ep) => `/anime/${al}/${ep}/dub?lang=hindi`,
];
let hindiWinnerIdx = 0;
const LANG_PATHS = [
  { name: 'hindi', path: (al, ep) => HINDI_CANDIDATES[hindiWinnerIdx](al, ep), label: 'Hindi' },
  { name: 'sub', path: (al, ep) => `/anime/${al}/${ep}/sub`, label: 'Sub' },
  { name: 'dub', path: (al, ep) => `/anime/${al}/${ep}/dub`, label: 'Dub' },
  { name: 'pahe-sub', path: (al, ep) => `/animepahe/${al}/${ep}/sub`, label: 'Sub' },
];

/** Fetch a captured master playlist and read its declared audio track names. */
async function audioNames(context, mediaUrl) {
  try {
    const resp = await context.request.get(mediaUrl, {
      headers: { Referer: `${VIDNEST}/`, Origin: VIDNEST, 'User-Agent': HEADERS_UA },
      timeout: 9000,
    });
    const text = await resp.text();
    const names = [...text.matchAll(/TYPE=AUDIO[^\r\n]*?NAME="([^"]+)"/gi)].map(m => m[1]);
    const isHindi = names.some(n => /hindi/i.test(n)) || /hindi/i.test(text.slice(0, 4000));
    return { status: resp.status(), len: text.length, names: [...new Set(names)].slice(0, 8), isHindi, sample: text.slice(0, 120).replace(/\s+/g, ' ') };
  } catch (e) {
    return { error: String(e?.message || e).slice(0, 60) };
  }
}

/**
 * Phase A — on a title known to have working sub/dub, dump how Hindi could be
 * reached: visible server/language controls, page text around 'hindi', every
 * network request (to spot a servers API), and a battery of URL variants.
 */
async function discoverHindi(context, al) {
  const page = await context.newPage();
  const requests = [];
  page.on('request', (r) => {
    const u = r.url();
    if (!/\.(?:woff2?|png|jpe?g|svg|css|ico)(?:[?#]|$)|google|clarity|analytics|fonts/i.test(u)) requests.push(u.slice(0, 180));
  });
  const out = { al, controls: [], snips: [], requests: [], variants: [] };
  try {
    await page.goto(`${VIDNEST}/anime/${al}/1/sub`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(6000);
    const html = await page.content().catch(() => '');
    for (const m of html.matchAll(/.{0,160}hindi.{0,160}/gi)) out.snips.push(m[0].replace(/\s+/g, ' ').slice(0, 320));
    out.snips = out.snips.slice(0, 6);
    out.controls = await page.evaluate(() => {
      const seen = new Set();
      for (const el of document.querySelectorAll('button, [class*="server" i], [class*="lang" i], li, .item, .tab')) {
        const t = (el.textContent || '').trim().replace(/\s+/g, ' ');
        if (t && t.length < 48 && /server|hindi|dub|sub|lang|audio|episode/i.test(t)) seen.add(t);
      }
      return [...seen].slice(0, 40);
    }).catch(() => []);
  } catch (e) {
    out.error = String(e?.message || e).slice(0, 80);
  } finally {
    await page.close().catch(() => {});
  }
  out.requests = [...new Set(requests)].slice(0, 45);

  // Battery of Hindi variants (documented legacy segment first).
  const variants = [
    `/anime/${al}/1/hindi`,
    `/anime/${al}/1/sub?server=hindi`,
    `/anime/${al}/1/sub?lang=hindi`,
    `/anime/${al}/1/sub?audio=hindi`,
    `/anime/${al}/1/dub?lang=hindi`,
    `/anime/${al}/1/hi`,
    `/anime/${al}/1/hindi-dub`,
  ];
  for (const path of variants) {
    const r = await loadLanguagePage(context, `${VIDNEST}${path}`);
    out.variants.push({ path, ok: r.ok, bytes: r.bytes, status: r.nav.status, mediaCount: r.mediaCount });
  }
  return out;
}

const MEDIA_URL_RE = /\.(?:m3u8|mp4)(?:[?#]|$)/i;

async function mapToAnilist(tmdbId) {
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 8000);
    const r = await fetch(`${ANIZIP}?themoviedb_id=${encodeURIComponent(tmdbId)}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Elfura-probe' },
      signal: c.signal,
    }).finally(() => clearTimeout(t));
    if (!r.ok) return { ok: false, reason: `anizip-${r.status}` };
    const j = await r.json();
    const al = j?.mappings?.anilist_id;
    if (!al) return { ok: false, reason: 'anizip-no-mapping' };
    return { ok: true, anilistId: String(al) };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 40) };
  }
}

/**
 * Load one embed page in Chromium, pass a managed challenge if it appears,
 * and record media traffic. Returns per-page evidence.
 */
async function loadLanguagePage(context, url) {
  const page = await context.newPage();
  const media = []; // {url, status, bytes, type}
  const onResponse = async (response) => {
    try {
      const u = response.url();
      const ct = response.headers()['content-type'] || '';
      if (!MEDIA_URL_RE.test(u.split('#')[0]) && !/mpegurl|mp4|video\//i.test(ct)) return;
      let bytes = Number(response.headers()['content-length'] || 0);
      if (!bytes) {
        // Read up to 64KB of the body to prove real bytes (playlists are small).
        try {
          const buf = await response.body();
          bytes = Math.min(buf.length, 65536);
        } catch { bytes = 0; }
      }
      media.push({ url: u.slice(0, 200), status: response.status(), bytes, type: ct.slice(0, 40) });
    } catch { /* response gone */ }
  };
  page.on('response', onResponse);
  const nav = { ok: false, status: 0, title: '' };
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    nav.status = resp?.status() ?? 0;
    nav.ok = Boolean(resp?.ok());
    // Managed challenge: give it a moment to clear itself.
    for (let i = 0; i < 8; i++) {
      const title = await page.title().catch(() => '');
      nav.title = title.slice(0, 60);
      if (!/just a moment|attention required|checking your browser/i.test(title)) break;
      await page.waitForTimeout(2500);
    }
    // Let the player bootstrap issue its media requests.
    await page.waitForTimeout(4000);
    // A nudge: click the biggest play-ish element if nothing loaded yet.
    if (!media.length) {
      await page
        .locator('video, [class*="play"], [class*="Play"], button')
        .first()
        .click({ timeout: 2500, force: true })
        .catch(() => {});
      await page.waitForTimeout(3500);
    }
  } catch (e) {
    nav.error = String(e?.message || e).slice(0, 80);
  } finally {
    page.off('response', onResponse);
    await page.close().catch(() => {});
  }
  const okMedia = media.filter(m => m.status >= 200 && m.status < 400 && m.bytes > 0);
  return {
    ok: okMedia.length > 0,
    nav,
    mediaCount: media.length,
    bytes: okMedia.reduce((sum, m) => sum + m.bytes, 0),
    media: media.slice(0, 4),
  };
}

async function runTitle(context, sample) {
  const startedAt = Date.now();
  const mapped = await mapToAnilist(sample.tmdb);
  if (!mapped.ok) {
    return { title: sample.title, resolved: false, hindi: false, reason: mapped.reason, ms: Date.now() - startedAt };
  }
  const perLang = [];
  // Hindi lane: walk the candidate battery (stable winner across titles once
  // one shape works, but retry from the top when a title comes up empty).
  let hindiResult = null;
  for (let i = 0; i < HINDI_CANDIDATES.length; i++) {
    const idx = (hindiWinnerIdx + i) % HINDI_CANDIDATES.length;
    const url = `${VIDNEST}${HINDI_CANDIDATES[idx](mapped.anilistId, 1)}`;
    const result = await loadLanguagePage(context, url);
    if (result.ok) {
      hindiWinnerIdx = idx;
      const mediaUrl = result.media?.[0]?.url;
      if (mediaUrl) result.audio = await audioNames(context, mediaUrl);
      hindiResult = { lane: 'hindi', label: 'Hindi', variant: HINDI_CANDIDATES[idx](mapped.anilistId, 1), ...result };
      break;
    }
    if (!hindiResult || result.mediaCount > (hindiResult.mediaCount ?? 0)) {
      hindiResult = { lane: 'hindi', label: 'Hindi', variant: HINDI_CANDIDATES[idx](mapped.anilistId, 1), ...result };
    }
  }
  perLang.push(hindiResult);
  for (const lane of LANG_PATHS.filter(l => l.name !== 'hindi')) {
    const url = `${VIDNEST}${lane.path(mapped.anilistId, 1)}`;
    const result = await loadLanguagePage(context, url);
    perLang.push({ lane: lane.name, label: lane.label, ...result });
  }
  let working = perLang.filter(p => p.ok);
  // Total miss (e.g. transient challenge): one calm retry of sub/dub/pahe.
  if (!working.length) {
    await new Promise(r => setTimeout(r, 3000));
    for (const lane of LANG_PATHS.filter(l => l.name !== 'hindi')) {
      const url = `${VIDNEST}${lane.path(mapped.anilistId, 1)}`;
      const again = await loadLanguagePage(context, url);
      const at = perLang.findIndex(p => p.lane === lane.name);
      if (at >= 0) perLang[at] = { lane: lane.name, label: lane.label, ...again };
    }
    working = perLang.filter(p => p.ok);
  }
  const hindi = perLang.find(p => p.lane === 'hindi' && p.ok);
  const hindiProof = hindi?.audio ? (hindi.audio.isHindi ? 'audio-names-hindi' : `audio-names:${(hindi.audio.names || []).join('/') || '-'}`) : 'url-param-only';
  const hindiAudioOk = hindi?.ok && (hindi.audio?.isHindi || false);
  return {
    title: sample.title,
    tmdb: sample.tmdb,
    anilistId: mapped.anilistId,
    resolved: working.length > 0,
    hindi: Boolean(hindi?.ok),
    hindiConfirmed: hindiAudioOk,
    hindiProof,
    hindiVariant: hindi?.variant,
    hindiBytes: hindi?.bytes ?? 0,
    working: working.map(p => `${p.lane}:${p.bytes}B${p.lane === 'hindi' && p.audio ? `[${p.audio.names?.join('/') || 'no-names'}]` : ''}`),
    labels: working.map(p => p.label),
    ms: Date.now() - startedAt,
    langs: perLang.map(p => ({
      lane: p.lane,
      ok: p.ok,
      status: p.nav.status,
      bytes: p.bytes,
      mediaCount: p.mediaCount,
      ...(p.lane === 'hindi' ? { variant: p.variant, audio: p.audio } : {}),
      ...(p.nav.error ? { error: p.nav.error } : {}),
    })),
  };
}

const report = { fetchedAt: new Date().toISOString(), rows: [] };

const main = async () => {
  const executablePath = await chromiumBinary.executablePath();
  const browser = await chromium.launch({
    executablePath,
    args: [...chromiumBinary.args, '--autoplay-policy=no-user-gesture-required'],
    headless: true,
  });
  const context = await browser.newContext({
    userAgent: UA,
    locale: 'en-US',
    viewport: { width: 1366, height: 768 },
  });
  try {
    // Phase A: discover how Hindi is exposed (try working sub/dub titles until one loads).
    let discovery = null;
    for (const idx of [6, 2, 0]) { // Attack on Titan (16498-class), JJK, Naruto
      const mapped = await mapToAnilist(TITLES[idx].tmdb);
      if (!mapped.ok) continue;
      discovery = await discoverHindi(context, mapped.anilistId);
      if (discovery.snips.length || discovery.controls.length || discovery.variants.some(v => v.ok)) break;
    }
    report.discovery = discovery;
    const winning = discovery?.variants?.find(v => v.ok);
    if (winning) {
      // Align the per-title battery with whichever discovery shape worked first.
      const q = winning.path.split('?')[1] || '';
      const idx = HINDI_CANDIDATES.findIndex(c => c(999999, 1).split('?')[1] === q);
      if (idx >= 0) hindiWinnerIdx = idx;
    }
    for (const sample of TITLES) {
      report.rows.push(await runTitle(context, sample));
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const rows = report.rows;
  const resolved = rows.filter(r => r.resolved);
  const hindi = rows.filter(r => r.hindi);
  const hindiBytes = rows.filter(r => r.hindi && r.hindiBytes > 0);
  const labelsUnion = [...new Set(rows.flatMap(r => r.labels || []))];
  const msSorted = resolved.map(r => r.ms).sort((a, b) => a - b);
  const confirmed = rows.filter(r => r.hindiConfirmed);
  const totals = {
    resolved: `${resolved.length}/14`,
    hindiLabelled: `${hindi.length}/14`,
    hindiMediaBytes: `${hindiBytes.length}/14`,
    hindiAudioConfirmed: `${confirmed.length}/14`,
    labels: labelsUnion.join(',') || '-',
    p50Ms: msSorted[Math.floor(msSorted.length / 2)] ?? null,
  };
  report.totals = totals;

  const disc = report.discovery;
  const lines = [
    'Bar (Source 5 qualification @1b1f2e3): resolved 14/14, hindiLabelled 14/14, hindiMediaBytes 14/14.',
    `Discovery: ${JSON.stringify(disc ? { controls: disc.controls, snips: disc.snips?.slice(0, 3), variants: disc.variants, requests: disc.requests?.slice(0, 12) } : null)}`,
    `ID-solid Vidnest via Chromium (TMDB -> ani.zip -> AniList -> embed pages): resolved ${totals.resolved}, hindiLabelled ${totals.hindiLabelled}, hindiMediaBytes ${totals.hindiMediaBytes}, hindiAudioConfirmed ${totals.hindiAudioConfirmed}, labels ${totals.labels}, p50 ${totals.p50Ms ?? '-'} ms.`,
    '',
    'Per-title:',
    ...rows.map(r => `- ${r.title}: resolved=${r.resolved} hindi=${r.hindi} labels=${(r.labels || []).join('/') || '-'} lanes=${r.working?.join(' ') || r.reason} (${r.ms}ms)`),
    '',
    'First page-nav states:',
    ...rows.slice(0, 4).map(r => `- ${r.title}: ${JSON.stringify((r.langs || []).map(l => ({ lane: l.lane, status: l.status, title: l.title, media: l.mediaCount, bytes: l.bytes })))}`),
  ];
  const table = lines.join('\n');

  const clip = (s, n = 3500) => s.trim().slice(0, n);
  const chunks = [];
  let buf = table;
  for (const r of rows) {
    const piece = `\n${r.title}=${JSON.stringify(r)}`;
    if ((buf + piece).length > 3400) { chunks.push(buf); buf = piece; } else buf += piece;
  }
  chunks.push(buf);
  chunks.slice(0, 9).forEach((c, i) => console.log(`::notice title=AniBrowser${i}::` + clip(c).replace(/\n/g, '%0A')));
  console.log(`::notice title=AniBrowserMeta::${JSON.stringify({ fetchedAt: report.fetchedAt, totals, batches: chunks.length })}`);
  console.log('--- summary ---');
  console.log('## Vidnest browser probe vs Source 5 bar\n\n' + table);
  const sm = process.env.GITHUB_STEP_SUMMARY;
  if (sm) { try { fs.appendFileSync(sm, `## Vidnest browser probe vs Source 5 bar\n\n${table}\n`); } catch { /* ignore */ } }
};

main().catch((e) => {
  console.log('::error title=AniBrowser::' + String(e?.message || e));
  process.exitCode = 1;
});
