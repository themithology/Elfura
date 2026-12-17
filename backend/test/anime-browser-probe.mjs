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
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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

const reqHeaders = { Referer: `${VIDNEST}/`, Origin: VIDNEST, 'User-Agent': HEADERS_UA };
const HI_NAME_RE = /\bhindi\b|हिंदी|हिन्दी/i;
const HI_LANG_RE = /^(?:hi|hin)(?:[-_]|$)/i;

function parseAudioTracks(text) {
  return text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => /^#EXT-X-MEDIA:/i.test(l))
    .map(l => {
      const attrs = {};
      for (const m of l.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
        attrs[m[1]] = String(m[2] || '').replace(/^"|"$/g, '');
      }
      return { type: (attrs.TYPE || '').toUpperCase(), name: attrs.NAME || '', language: attrs.LANGUAGE || '', uri: attrs.URI || '' };
    })
    .filter(t => t.type === 'AUDIO');
}

/**
 * Baseline-compatible Hindi proof for ONE master URL: declare -> audio
 * playlist -> first segment bytes (same chain as animesalt-live-coverage).
 */
async function verifyHindiMaster(context, mediaUrl) {
  try {
    const resp = await context.request.get(mediaUrl, { headers: reqHeaders, timeout: 9000 });
    const text = await resp.text();
    const tracks = parseAudioTracks(text);
    const names = [...new Set(tracks.map(t => t.name || t.language).filter(Boolean))].slice(0, 10);
    const hindi = tracks.find(t => HI_NAME_RE.test(t.name) || HI_LANG_RE.test(t.language) || HI_NAME_RE.test(t.language));
    if (!hindi) return { status: resp.status(), names, isHindi: false, reason: tracks.length ? 'no-hindi-track' : 'no-audio-tracks' };
    if (!hindi.uri) return { status: resp.status(), names, isHindi: true, reason: 'hindi-track-has-no-uri' };
    const audioUrl = new URL(hindi.uri, mediaUrl).href;
    const ap = await context.request.get(audioUrl, { headers: reqHeaders, timeout: 9000 });
    const at = await ap.text();
    let bytes = 0;
    if (ap.ok()) {
      const segLine = at.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
      if (segLine) {
        const segUrl = new URL(segLine, audioUrl).href;
        const sr = await context.request.get(segUrl, { headers: { ...reqHeaders, Range: 'bytes=0-4095' }, timeout: 9000 });
        if (sr.ok()) bytes = (await sr.body()).length;
      }
    }
    return { status: resp.status(), names, isHindi: true, segmentBytes: bytes, ok: bytes > 0, label: hindi.name || hindi.language };
  } catch (e) {
    return { isHindi: false, error: String(e?.message || e).slice(0, 60) };
  }
}

/**
 * Muxed streams carry no HLS language labels — ask ffprobe about the actual
 * segment bytes (language/title tags when the muxer set them).
 */
async function ffprobeSegment(context, mediaUrl) {
  try {
    // Resolve master -> variant playlist -> first segment.
    const mr = await context.request.get(mediaUrl, { headers: reqHeaders, timeout: 9000 });
    const mt = await mr.text();
    let segUrl = null;
    if (/EXT-X-STREAM-INF/.test(mt)) {
      const variantLine = mt.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
      if (variantLine) {
        const vr = await context.request.get(new URL(variantLine, mediaUrl).href, { headers: reqHeaders, timeout: 9000 });
        const vt = await vr.text();
        const seg = vt.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
        if (seg) segUrl = new URL(seg, new URL(variantLine, mediaUrl).href).href;
      }
    } else {
      const seg = mt.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
      if (seg) segUrl = new URL(seg, mediaUrl).href;
    }
    if (!segUrl) return { reason: 'no-segment' };
    const sr = await context.request.get(segUrl, { headers: { ...reqHeaders, Range: 'bytes=0-262143' }, timeout: 12000 });
    if (!sr.ok()) return { reason: `segment-${sr.status()}` };
    const body = await sr.body();
    const tmp = path.join(os.tmpdir(), `seg-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
    fs.writeFileSync(tmp, body);
    try {
      const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name:stream_tags=language,title,handler_name:format_tags=language,title', '-of', 'json', tmp], { timeout: 15000 }).toString();
      const j = JSON.parse(out);
      const tags = [];
      for (const st of j.streams || []) if (st.tags) tags.push(st.tags);
      return { bytes: body.length, tags: tags.slice(0, 4), streams: (j.streams || []).map(x => x.codec_type) };
    } finally {
      fs.unlinkSync(tmp, () => {});
    }
  } catch (e) {
    return { reason: String(e?.message || e).slice(0, 80) };
  }
}

/** Check every captured master on a lane (up to 5) for declared Hindi audio. */
async function proveLaneHindi(context, laneResult) {
  const proofs = [];
  for (const m of (laneResult.media || []).slice(0, 5)) {
    proofs.push({ url: m.url.slice(0, 120), ...(await verifyHindiMaster(context, m.url)) });
  }
  return proofs;
}

/**
 * Phase A — on a title known to have working sub/dub, dump how Hindi could be
 * reached: visible server/language controls, page text around 'hindi', every
 * network request (to spot a servers API), and a battery of URL variants.
 */
async function discoverHindi(context, al) {
  const page = await context.newPage();await page.route('**qz.eringosanfract.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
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

  // Grep the client bundle for the real language/server contract.
  const chunks = out.requests.filter(u => /_next\/static\/chunks\/.*\.js/.test(u)).slice(0, 8);
  const vocab = { hits: [], endpoints: [] };
  for (const cu of chunks) {
    try {
      const r = await context.request.get(cu, { timeout: 8000 });
      if (!r.ok()) continue;
      const js = await r.text();
      for (const m of js.matchAll(/.{0,80}(?:hindi|Hindi).{0,80}/g)) vocab.hits.push(m[0].replace(/\s+/g, ' ').slice(0, 170));
      for (const m of js.matchAll(/["'`](\/api\/[^"'`\s]{3,80}|https?:\/\/[^"'`\s]*vidnest[^"'`\s]*)["'`]/g)) vocab.endpoints.push(m[1]);
      if (vocab.hits.length > 12) break;
    } catch { /* skip */ }
  }
  out.vocab = { hits: [...new Set(vocab.hits)].slice(0, 12), endpoints: [...new Set(vocab.endpoints)].slice(0, 12) };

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
  const page = await context.newPage();await page.route('**qz.eringosanfract.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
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
  const batteryLog = [];
  for (let i = 0; i < HINDI_CANDIDATES.length; i++) {
    const idx = (hindiWinnerIdx + i) % HINDI_CANDIDATES.length;
    const url = `${VIDNEST}${HINDI_CANDIDATES[idx](mapped.anilistId, 1)}`;
    let result = await loadLanguagePage(context, url);
    if (!result.ok && result.mediaCount > 0) {
      // partial capture — one calm retry
      await new Promise(r => setTimeout(r, 1500));
      const again = await loadLanguagePage(context, url);
      if (again.mediaCount > result.mediaCount || again.ok) result = again;
    }
    const variant = HINDI_CANDIDATES[idx](mapped.anilistId, 1);
    if (result.ok) {
      result.proofs = await proveLaneHindi(context, result);
      result.audio = result.proofs[0];
      const hit = result.proofs.find(p => p.isHindi && p.ok);
      batteryLog.push({ variant, ok: true, mediaCount: result.mediaCount, proven: Boolean(hit), proofNames: (result.proofs[0]?.names || []).slice(0, 7) });
      hindiResult = { lane: 'hindi', label: 'Hindi', variant, ...result, proven: Boolean(hit) };
      if (hit) { hindiWinnerIdx = idx; break; }
      // media loads but no declared Hindi — keep looking through the battery
      continue;
    }
    batteryLog.push({ variant, ok: false, mediaCount: result.mediaCount ?? 0 });
    if (!hindiResult || result.mediaCount > (hindiResult.mediaCount ?? 0)) {
      hindiResult = { lane: 'hindi', label: 'Hindi', variant, ...result, proven: false };
    }
  }
  if (hindiResult) hindiResult.batteryLog = batteryLog;
  // For a loaded-but-unlabelled server=hindi step, read the segment tags directly.
  const serverStep = batteryLog.find(b => /server=hindi/.test(b.variant) && b.mediaCount > 0);
  if (serverStep && !hindiResult?.proven) {
    const serverVariantIdx = HINDI_CANDIDATES.findIndex(c => c(mapped.anilistId, 1) === serverStep.variant);
    if (serverVariantIdx >= 0) {
      const url = `${VIDNEST}${serverStep.variant}`;
      const fresh = await loadLanguagePage(context, url);
      if (fresh.media?.length) {
        hindiResult.segmentProbe = await ffprobeSegment(context, fresh.media[0].url);
      }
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
  const hindiProven = Boolean(hindi?.proven);
  return {
    title: sample.title,
    tmdb: sample.tmdb,
    anilistId: mapped.anilistId,
    resolved: working.length > 0,
    hindi: Boolean(hindi?.ok),
    hindiConfirmed: hindiProven,
    hindiProof: hindi?.ok
      ? (hindiProven
          ? `declared-hindi-track:${hindi.proofs?.find(p => p.isHindi && p.ok)?.label || '?'} segment=${hindi.proofs?.find(p => p.isHindi && p.ok)?.segmentBytes}B`
          : `loaded-no-hindi-label:${(hindi.audio?.names || []).join('/') || 'no-tracks'}`)
      : 'no-media',
    hindiVariant: hindi?.variant,
    hindiBytes: hindi?.bytes ?? 0,
    hindiProofs: (hindi?.proofs || []).map(p => ({ names: p.names, isHindi: p.isHindi, reason: p.reason, segmentBytes: p.segmentBytes })),
    batteryLog: hindi?.batteryLog,
    segmentProbe: hindi?.segmentProbe,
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
    hindiLoaded: `${hindi.length}/14`,
    hindiMediaBytes: `${hindiBytes.length}/14`,
    hindiLabelled: `${confirmed.length}/14`,
    hindiMediaBytesProven: `${confirmed.filter(r => r.hindiBytes > 0).length}/14`,
    hindiTaggedSegment: `${rows.filter(r => /hindi|\bhi\b|हिंदी/i.test(JSON.stringify(r.segmentProbe?.tags || []))).length}/14`,
    labels: labelsUnion.join(',') || '-',
    p50Ms: msSorted[Math.floor(msSorted.length / 2)] ?? null,
  };
  report.totals = totals;

  const disc = report.discovery;
  const lines = [
    'Bar (Source 5 qualification @1b1f2e3): resolved 14/14, hindiLabelled 14/14, hindiMediaBytes 14/14.',
    `Discovery: ${JSON.stringify(disc ? { controls: disc.controls, snips: disc.snips?.slice(0, 3), variants: disc.variants, vocab: disc.vocab } : null)}`,
    `ID-solid Vidnest via Chromium (TMDB -> ani.zip -> AniList -> embeds): resolved ${totals.resolved}, hindiLoaded ${totals.hindiLoaded}, hindiLabelled(baseline: declared track) ${totals.hindiLabelled}, hindiSegmentBytes ${totals.hindiMediaBytesProven}, labels ${totals.labels}, p50 ${totals.p50Ms ?? '-'} ms.`,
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
