#!/usr/bin/env node
/**
 * Anime candidate probe — AniXo family (sub/dub, multi-server, ID-solid).
 *
 * Goal (user spec): ONE sub+dub multi-server source that does NOT answer 403.
 * AniXo fits the shape: recon (2026-11-30) recorded its pages as unprotected
 * (2 tries, 200) and its anime embeds as AniList-id keyed with four server
 * mirrors:
 *
 *   https://anixo.buzz/embed/ani/{anilistId}/{ep}?track={sub|dub}&server={1..4}
 *   https://vidcloud.sbs/embed/ani/{anilistId}/{ep}/{sub|dub}
 *   https://megaup.buzz/embed/ani/{anilistId}/{ep}/{sub|dub}
 *   https://megaplay.buzz/stream/ani/{anilistId}/{ep}/{sub|dub}
 *
 * Chain: TMDB -> api.ani.zip/mappings -> AniList id -> embed pages (plain
 * fetch) -> media extraction -> Range sniff. Metrics per title:
 *   resolved / subOk / dubOk / serversOk (distinct mirrors yielding bytes)
 *   http403 (must be 0 — the whole point) / p50.
 *
 * Bar for this candidate: resolved 14/14, sub 14/14, dub 14/14, 403 = 0.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

const ANIZIP = 'https://api.ani.zip/mappings';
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

const LANES = [
  { name: 'vidcloud', url: (al, ep, lang) => `https://vidcloud.sbs/embed/ani/${al}/${ep}/${lang}` },
  { name: 'megaup', url: (al, ep, lang) => `https://megaup.buzz/embed/ani/${al}/${ep}/${lang}` },
  { name: 'megaplay', url: (al, ep, lang) => `https://megaplay.buzz/stream/ani/${al}/${ep}/${lang}` },
];

const timeoutFetch = (url, ms = 12000, opts = {}) => {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal }).finally(() => clearTimeout(t));
};


// ── MegaCloud V3 decrypt scheme (ported from open-source extractors) ───────────
const MC_CHARSET = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32));

function mcComputeKey(secret, nonce) {
  const s = secret + nonce;
  let h = 0n;
  for (const ch of s) h = BigInt(ch.charCodeAt(0)) + h * 31n + (h << 7n) - h;
  const hm = h % 0x7fffffffffffffffn;
  const xor = [...s].map((c) => String.fromCharCode(c.charCodeAt(0) ^ 247)).join('');
  const shift = (Number(hm) % xor.length) + 5;
  const rot = xor.slice(shift) + xor.slice(0, shift);
  const rev = nonce.split('').reverse().join('');
  let inter = '';
  const maxLen = Math.max(rot.length, rev.length);
  for (let i = 0; i < maxLen; i++) inter += (rot[i] || '') + (rev[i] || '');
  const part = inter.substring(0, 96 + (Number(hm) % 33));
  return [...part].map((ch) => String.fromCharCode((ch.charCodeAt(0) % 95) + 32)).join('');
}

function mcColumnar(text, key) {
  const cols = key.length;
  const rows = Math.ceil(text.length / cols);
  const grid = Array.from({ length: rows }, () => Array(cols).fill(''));
  const order = [...key].map((c, i) => ({ c, i })).sort((a, b) => a.c.charCodeAt(0) - b.c.charCodeAt(0));
  let i = 0;
  for (const { i: idx } of order) for (let r = 0; r < rows; r++) grid[r][idx] = text[i++] || '';
  return grid.flat().join('');
}

function mcUnshuffle(chars, phrase) {
  let seed = [...phrase].reduce((a, c) => (a * 31n + BigInt(c.charCodeAt(0))) & 0xffffffffn, 0n);
  const rng = (n) => { seed = (seed * 1103515245n + 12345n) & 0x7fffffffn; return Number(seed % BigInt(n)); };
  const arr = chars.slice();
  for (let i = arr.length - 1; i > 0; i--) { const j = rng(i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}

function mcDecrypt(secret, nonce, enc, rounds = 3) {
  const b64 = String(enc).replace(/-/g, '+').replace(/_/g, '/');
  let text = Buffer.from(b64, 'base64').toString('utf8');
  const phrase0 = mcComputeKey(secret, nonce);
  for (let round = rounds; round >= 1; round--) {
    const pass = phrase0 + round;
    let seed = [...pass].reduce((a, c) => (a * 31n + BigInt(c.charCodeAt(0))) & 0xffffffffn, 0n);
    const rng = (n) => { seed = (seed * 1103515245n + 12345n) & 0x7fffffffn; return Number(seed % BigInt(n)); };
    text = [...text].map((ch) => {
      const ci = MC_CHARSET.indexOf(ch);
      if (ci === -1) return ch;
      return MC_CHARSET[(ci - rng(95) + 95) % 95];
    }).join('');
    text = mcColumnar(text, pass);
    const sh = mcUnshuffle(MC_CHARSET, pass);
    const map = {};
    sh.forEach((c, i) => { map[c] = MC_CHARSET[i]; });
    text = [...text].map((c) => map[c] || c).join('');
  }
  const len = parseInt(text.slice(0, 4), 10);
  if (isNaN(len) || len <= 0 || len > text.length - 4) return null;
  try { return JSON.parse(text.slice(4, 4 + len)); } catch { return null; }
}

function mcNonce(html) {
  const m = (re) => (html.match(re) || [])[1] || null;
  let n = m(/<meta[\s\S]*?name="_gg_fb"[\s\S]*?content="([\s\S]*?)">/);
  if (n) return { nonce: n, via: 'gg_fb' };
  n = m(/_is_th:(\S*?)\s/);
  if (n) return { nonce: n, via: 'is_th' };
  n = m(/data-dpi="([\s\S]*?)"/);
  if (n) return { nonce: n, via: 'dpi' };
  const lk = html.match(/_lk_db[\s]?=[\s\S]*?x:[\s]"([\S]*?)"[\s\S]*?y:[\s]"([\S]*?)"[\s\S]*?z:[\s]"([\S]*?)"/);
  if (lk?.[1] && lk[2] && lk[3]) return { nonce: lk[1] + lk[2] + lk[3], via: 'lk_db' };
  n = m(/nonce="([\s\S]{32,}?)"/);
  if (n) return { nonce: n, via: 'nonce_attr' };
  n = m(/_xy_ws = "(\S*?)"/);
  if (n) return { nonce: n, via: 'xy_ws' };
  n = m(/[a-zA-Z0-9]{48}/);
  if (n) return { nonce: n, via: 'alnum48' };
  n = m(/["'](?:nonce|_k|nOnce)["']\s*:\s*["']([A-Za-z0-9]{16,})["']/);
  if (n) return { nonce: n, via: 'json_nonce' };
  return { nonce: null, via: null };
}

async function mcKeys() {
  const urls = [
    'https://ac-api.ofchaos.com/api/key',
    'https://raw.githubusercontent.com/yogesh-hacker/MegacloudKeys/refs/heads/main/keys.json',
    'https://raw.githubusercontent.com/carlosesteven/e1-player-deobf/refs/heads/main/output/key.json',
  ];
  const keys = {};
  await Promise.all(urls.map(async (u) => {
    try {
      const r = await timeoutFetch(u, 8000, { headers: { 'User-Agent': UA } });
      if (!r.ok) return;
      const t = await r.text();
      let v;
      try { v = JSON.parse(t); } catch { v = t; }
      if (typeof v === 'string') { keys[u] = v.trim(); return; }
      const k = Object.keys(v)[0];
      let val = v[k];
      if (typeof val === 'string') { keys[k] = val.trim(); return; }
      keys[k] = val?.mega || val?.decryptKey || val?.MegaCloud?.Anime?.Key || val?.megacloud?.key || val?.key || val?.megacloud?.anime?.key || val?.megacloud;
    } catch { /* skip */ }
  }));
  return keys;
}

function xorDecodeSources(enc) {
  try {
    let b64 = String(enc).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const bin = Buffer.from(b64, 'base64');
    const outBuf = Buffer.from(bin.map((b, i) => b ^ ((0x4d + (i % 23)) & 0xff)));
    const j = JSON.parse(outBuf.toString('utf8'));
    const arr = Array.isArray(j) ? j : (Array.isArray(j.sources) ? j.sources : []);
    return Array.isArray(arr) ? arr.filter((sc) => sc && sc.file) : [];
  } catch { return []; }
}

function contextsAround(text, keys, max = 4, span = 200) {
  const out = [];
  const lower = text.toLowerCase();
  for (const k of keys) {
    if (out.length >= max) break;
    const i = lower.indexOf(k.toLowerCase());
    if (i < 0) continue;
    out.push(text.slice(Math.max(0, i - span), i + span).replace(/\s+/g, ' ').trim());
  }
  return out;
}

// Where does the player JS get its sources? Pull first-party player scripts
// and report API paths + m3u8/token construction context from them.
async function scriptRecon(pageUrl, html) {
  const origin = new URL(pageUrl).origin;
  const srcs = [...html.matchAll(/<script[^>]+src=["'](\/[^"']{2,120}\.js)["']/gi)]
    .map((m) => new URL(m[1], origin).href)
    .filter((u) => /player|engine|source|config|embed|video/i.test(u));
  const findings = { paths: [], contexts: [], scripts: [] };
  for (const url of [...new Set(srcs)].filter((u) => !/jwplayer|vast|vendor|cloudflare/i.test(u)).slice(0, 3)) {
    try {
      const r = await timeoutFetch(url, 9000, { headers: { 'User-Agent': UA, Referer: pageUrl } });
      if (!r.ok) continue;
      const js = await r.text();
      if (!js || js.length > 400000) continue;
      findings.scripts.push(new URL(url).pathname);
      for (const m of js.matchAll(/["'`](\/api\/[a-z0-9/_-]{2,80})["'`]/gi)) findings.paths.push(m[1]);
      for (const m of js.matchAll(/fetch\((["'`])([^"'`]{4,140})\1/g)) findings.paths.push(m[2]);
      findings.contexts.push(...contextsAround(js, ['token', 'getSources', 'MODE B'], 2, 240));
      const flow = js.indexOf('MODE A');
      if (flow >= 0) findings.flow = js.slice(flow, flow + 2600).replace(/\s+/g, ' ').trim();
      if (findings.flow && findings.paths.length >= 3) break;
    } catch { /* next */ }
  }
  findings.paths = [...new Set(findings.paths)].slice(0, 5);
  findings.contexts = [...new Set(findings.contexts)].slice(0, 5);
  return findings;
}

async function mapToAnilist(tmdbId) {
  try {
    const r = await timeoutFetch(`${ANIZIP}?themoviedb_id=${encodeURIComponent(tmdbId)}`, 8000, {
      headers: { Accept: 'application/json', 'User-Agent': 'Elfura-probe' },
    });
    if (!r.ok) return { ok: false, reason: `anizip-${r.status}` };
    const j = await r.json();
    const al = j?.mappings?.anilist_id;
    if (!al) return { ok: false, reason: 'anizip-no-mapping' };
    return { ok: true, anilistId: String(al) };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 40) };
  }
}

const MEDIA_RE = /https?:\/\/[^"'\\\s<>]+?\.(?:m3u8|mp4)(?:[^"'\\\s<>]*)?/gi;
const REL_MEDIA_RE = /["'(](\/[^"'()\\\s]+?\.(?:m3u8|mp4)(?:[^"'()\\\s]*)?)["')]/gi;

function collectMedia(text, base) {
  // Players often build sources inside JS string literals where slashes are
  // escaped (https:\/\/...). Normalize before matching or the one real
  // master on the page stays invisible.
  const norm = text
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003d/g, '=')
    .replace(/&amp;/g, '&');
  const found = new Set();
  for (const m of norm.matchAll(MEDIA_RE)) found.add(m[0]);
  for (const m of norm.matchAll(REL_MEDIA_RE)) {
    try { found.add(new URL(m[1], base).href); } catch { /* skip */ }
  }
  for (const m of norm.matchAll(/["'](?:file|src|url|link|playlist|playlistUrl)["']\s*:\s*["'](https?:\/\/[^"']{10,400})["']/gi)) {
    if (/m3u8|mp4|stream|playlist|master|hls/i.test(m[1])) found.add(m[1]);
  }
  // Real video first: thumbnail/poster playlists (WEBVTT thumbs) otherwise win.
  const rank = (u) => {
    if (/thumb|preview|poster|vtt|subtitle/i.test(u)) return 2;
    if (/master|index|video|playlist|stream|hls/i.test(u)) return 0;
    return 1;
  };
  return [...found].sort((a, b) => rank(a) - rank(b));
}

async function sniff(url, referer, origin, cookie) {
  try {
    const r = await timeoutFetch(url, 9000, {
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        Referer: referer,
        ...(origin ? { Origin: origin, 'X-Requested-With': 'XMLHttpRequest' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        Range: 'bytes=0-2047',
      },
      redirect: 'follow',
    });
    const buf = Buffer.from(await r.arrayBuffer());
    const head = buf.toString('utf8', 0, Math.min(buf.length, 600));
    let kind = 'other';
    if (head.startsWith('#EXTM') || head.includes('#EXT-X-')) kind = 'HLS';
    else if (head.includes('ftyp')) kind = 'MP4';
    else if (buf[0] === 0x47) kind = 'TS';
    // Tiny non-media bodies are diagnostics, not streams — keep the text.
    const body = kind === 'other' && buf.length <= 512 ? head.replace(/\s+/g, ' ').slice(0, 240) : undefined;
    return { ok: r.ok, status: r.status, bytes: buf.length, kind, ...(body ? { body } : {}) };
  } catch (e) {
    return { ok: false, status: 0, bytes: 0, kind: 'error', error: String(e?.message || e).slice(0, 40) };
  }
}

let segMatrixDone = false;
let segMatrix = null;

// Follow master -> variant -> first segment and probe the segment with the
// header combos the relay may use: the getSources-level 403 counter cannot see
// segment-level refusals, which is exactly the failure mode the user banned.
async function segmentMatrix(masterUrl, referer, origin) {
  const H = (withOrigin, ref) => ({
    'User-Agent': UA,
    Accept: '*/*',
    Referer: ref,
    ...(withOrigin ? { Origin: origin, 'X-Requested-With': 'XMLHttpRequest' } : {}),
    Range: 'bytes=0-2047',
  });
  const out = { master: null, variant: null, segUrl: null, combos: {} };
  try {
    const m = await timeoutFetch(masterUrl, 9000, { headers: H(true, referer), redirect: 'follow' });
    out.master = m.status;
    const mText = m.ok ? await m.text() : '';
    const mLines = mText.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    out.masterVariants = mLines.length;
    if (!mLines.length) { out.note = 'no-variant-line'; return out; }
    // Scan up to five variants: the first line can be a decoy playlist while a
    // later level carries the real segments the player actually decodes.
    out.variants = [];
    let vUrl = null;
    let lines = [];
    for (const candidate of mLines.slice(0, 5)) {
      const abs = new URL(candidate, masterUrl).href;
      const v = await timeoutFetch(abs, 9000, { headers: H(true, referer), redirect: 'follow' });
      const vText = v.ok ? await v.text() : '';
      const vLines = vText.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      const hist = {};
      for (const l of vLines) {
        const path = l.split('?')[0];
        const mm = path.match(/\.([A-Za-z0-9]{1,6})$/);
        const ext = mm ? mm[1].toLowerCase() : '(none)';
        hist[ext] = (hist[ext] || 0) + 1;
      }
      out.variants.push({ status: v.status, lines: vLines.length, hist, url: abs.slice(-70) });
      if (!vUrl && vLines.length) { vUrl = abs; lines = vLines; out.variant = v.status; }
    }
    if (!vUrl) { out.note = 'no-variant-content'; return out; }
    // Playlists can lead with sprite/preview lines (e.g. .webp): target a real
    // media segment first, and record what we skipped.
    const isMedia = (l) => /\.(ts|m4s|mp4|cmfv|cmfa|aac|mov|webm|m4a)(\?|$)/i.test(l);
    const segLine = lines.find(isMedia) || lines[0];
    if (!segLine) { out.note = 'no-segment-line'; return out; }
    out.variantLineCount = lines.length;
    out.skipped = lines.filter((l) => l !== segLine && !isMedia(l)).slice(0, 3).map((l) => l.split('?')[0].slice(-60));
    // Extension inventory: distinguish real segment lines from canvas decoys.
    const inv = {};
    for (const l of lines) {
      const path = l.split('?')[0];
      const m = path.match(/\.([A-Za-z0-9]{1,6})$/);
      const ext = m ? m[1].toLowerCase() : '(none)';
      inv[ext] = inv[ext] || { n: 0, sample: path.slice(-70) };
      inv[ext].n++;
    }
    out.lineInventory = inv;
    const segUrl = new URL(segLine, vUrl).href;
    out.segUrl = segUrl.slice(0, 160);
    const combos = {
      refOrigin: H(true, referer),
      refOnly: H(false, referer),
      uaOnly: { 'User-Agent': UA, Range: 'bytes=0-2047' },
      refRoot: H(false, new URL(referer).origin + '/'),
    };
    for (const [k, headers] of Object.entries(combos)) {
      const r = await timeoutFetch(segUrl, 9000, { headers, redirect: 'follow' });
      const buf = Buffer.from(await r.arrayBuffer());
      out.combos[k] = {
        status: r.status,
        bytes: buf.length,
        ts: buf[0] === 0x47,
        ftyp: buf.slice(4, 8).toString() === 'ftyp',
      };
    }
  } catch (e) {
    out.error = String(e?.message || e).slice(0, 80);
  }
  return out;
}

async function loadLane(pageUrl) {
  let status = 0;
  let text = '';
  try {
    const r = await timeoutFetch(pageUrl, 12000, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', Referer: 'https://anixo.live/' },
      redirect: 'follow',
    });
    status = r.status;
    if (status === 403 || status === 429) return { ok: false, status, reason: `http-${status}`, mediaCount: 0 };
    if (!r.ok) return { ok: false, status, reason: `http-${status}`, mediaCount: 0 };
    text = await r.text();
  } catch (e) {
    return { ok: false, status: 0, reason: String(e?.message || e).slice(0, 40), mediaCount: 0 };
  }
  let media = collectMedia(text, pageUrl);
  let via = 'page';
  const anatomy = { pageUrl: pageUrl.slice(0, 160), pageLen: text.length, iframes: [], scripts: [], urls: [], markers: [] };
  let payloadInfo = null;
  let payloadInfoNote = null;
  let anatomyExtra = null;
  let embedCookie = '';
  let tokenCtx = null;
  // ── FAST PATH 1: megacloud-family embeds carry an `initialSources` blob in the
  // page config. Decode it (base64 JSON with sources[]) without any player JS.
  const init = text.match(/initialSources:\s*"([A-Za-z0-9_\-+/=]{40,})"/);
  if (init) {
    for (const attempt of [init[1], init[1].replace(/-/g, '+').replace(/_/g, '/')]) {
      try {
        const j = JSON.parse(Buffer.from(attempt, 'base64').toString('utf8'));
        const srcs = j?.sources || j?.data?.sources || j?.data || [];
        for (const sc of srcs) if (sc && (sc.file || sc.src || sc.url)) media.push(sc.file || sc.src || sc.url);
        if (srcs.length && media.length) { via = 'initialSources'; break; }
        anatomyExtra = { initKeys: j && typeof j === 'object' ? Object.keys(j).slice(0, 8) : typeof j, initLen: media.length };
      } catch (e) {
        anatomyExtra = { initDecode: String(e?.message || e).slice(0, 80) };
      }
    }
  }

  // ── FAST PATH 2: same family answers a plain JSON API:
  // GET /embed-2/v3/e-1/getSources?id=<anilistId>-<ep>-<server>-<track>
  const embM = pageUrl.match(/\/(?:embed|stream)\/ani\/(\d+)\/(\d+)\/(sub|dub)/);
  if (embM && !media.length) {
    try {
      const eu = new URL(pageUrl);
      const ep = embM[2];
      const track = embM[3];
      const server = eu.searchParams.get('server') || '1';
      const gsUrl = new URL(`/embed-2/v3/e-1/getSources?id=${encodeURIComponent(`${embM[1]}-${ep}-${server}-${track}`)}`, eu.origin);
      // MegaPlay's page rewrites every request to force bypass=yes; without it
      // the API answers with its HTML error page.
      if (/megaplay/i.test(pageUrl)) gsUrl.searchParams.set('bypass', 'yes');
      const g = await timeoutFetch(gsUrl.href, 9000, {
        headers: { 'User-Agent': UA, Referer: pageUrl, Accept: 'application/json', Origin: eu.origin },
      });
      const txt = g.ok ? await g.text() : '';
      let parsed = null;
      try { parsed = JSON.parse(txt); } catch { /* encoded */ }
      const collect = (obj) => {
        const srcs = obj?.sources || obj?.data?.sources || [];
        for (const sc of srcs) if (sc?.file) media.push(sc.file);
        return srcs.length;
      };
      let got = parsed ? collect(parsed) : 0;
      if (!got && parsed) {
        for (const v of [parsed, parsed.data, parsed.result].filter(Boolean)) {
          for (const val of Object.values(v)) {
            if (typeof val !== 'string' || val.length < 40) continue;
            try { got += collect(JSON.parse(Buffer.from(val, 'base64').toString('utf8'))); } catch { /* next */ }
          }
        }
      }
      if (got) { via = `getSources:${got}`; anatomyExtra = { getSourcesStatus: g.status, got }; }
      else if (parsed && (parsed.encrypted || parsed.data) && typeof (parsed.data ?? parsed.sources) === 'string') {
        // Encrypted payload. Primary: the page's own parseSourcePayload —
        // base64url then XOR byte[i] ^ ((0x4D + (i % 23)) & 0xff), JSON inside.
        const enc = parsed.data ?? parsed.sources;
        anatomyExtra = { getSourcesStatus: g.status, encrypted: true };
        try {
          const arr = xorDecodeSources(enc);
          for (const sc of arr) media.push(sc.file);
          anatomyExtra.xorDecode = arr.length || 'empty';
          if (arr.length) { via = `xor-decrypt:${arr.length}`; anatomyExtra.decrypted = arr.length; }
        } catch (e) {
          anatomyExtra.xorError = String(e?.message || e).slice(0, 90);
        }
        const { nonce, via: nonceVia } = mcNonce(text);
        anatomyExtra.nonce = nonce ? String(nonce).slice(0, 64) : null;
        anatomyExtra.nonceVia = nonceVia;

        // Inline-AES attempt: this family's page embeds key material next to
        // `ciphertext` (WebCrypto AES-CBC style). Try page-derived keys/ivs.
        const normB64 = String(enc).replace(/-/g, '+').replace(/_/g, '/');
        const raw = Buffer.from(normB64, 'base64');
        const hexKeys = [...new Set([...text.matchAll(/["']([0-9a-fA-F]{32}|[0-9a-fA-F]{64})["']/g)].map((m) => m[1]))].slice(0, 6);
        const tryAes = (keyBuf, ivBuf, tag) => {
          try {
            const d = crypto.createDecipheriv(tag.includes('256') ? 'aes-256-cbc' : 'aes-128-cbc', keyBuf, ivBuf);
            const outp = Buffer.concat([d.update(raw), d.final()]);
            const st = outp.toString('utf8');
            const len = parseInt(st.slice(0, 4), 10);
            const js = !isNaN(len) && len > 0 && len < st.length ? st.slice(4, 4 + len) : st;
            const j = JSON.parse(js);
            const arr = Array.isArray(j) ? j : (j.sources || []);
            let n = 0;
            for (const sc of arr) if (sc && sc.file) { media.push(sc.file); n++; }
            if (n) { via = `aes:${n}`; anatomyExtra.decrypted = n; anatomyExtra.aesVia = tag; return true; }
          } catch { /* next */ }
          return false;
        };
        for (const hk of hexKeys) {
          const kb = Buffer.from(hk, 'hex');
          if (kb.length !== 16 && kb.length !== 32) continue;
          const ivs = [Buffer.alloc(16), raw.subarray(0, 16)];
          const ivHex = (text.match(/["']([0-9a-fA-F]{32})["']/) || [])[1];
          if (ivHex) ivs.push(Buffer.from(ivHex, 'hex').subarray(0, 16));
          for (const ivb of ivs) {
            if (tryAes(kb, ivb, kb.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc')) break;
          }
          if (via && via.startsWith('aes:')) break;
        }
        if (nonce && !media.length) {
          const keys = await mcKeys();
          anatomyExtra.keyNames = Object.keys(keys).slice(0, 4);
          for (const [kn, kv] of Object.entries(keys)) {
            if (typeof kv !== 'string' || !kv) continue;
            const dec = mcDecrypt(kv, nonce, enc);
            const arr = Array.isArray(dec) ? dec : (dec && Array.isArray(dec.sources) ? dec.sources : null);
            if (arr && arr.length) {
              let n = 0;
              for (const sc of arr) if (sc && sc.file) { media.push(sc.file); n++; }
              if (n) { via = `decrypt:${n}`; anatomyExtra.decrypted = n; anatomyExtra.keyUsed = String(kn).slice(0, 40); break; }
            }
          }
        }
      } else {
        anatomyExtra = { getSourcesStatus: g.status, body: txt.slice(0, 300) };
      }
    } catch (e) {
      anatomyExtra = { getSourcesError: String(e?.message || e).slice(0, 120) };
    }
  } else if (!media.length) {
    anatomyExtra = { embMatched: Boolean(embM), pageUrl: pageUrl.slice(0, 160) };
  }

  // ── FAST PATH 3 (megaup family): the master path is predictable
  // /hls/anime/<slug>/s<season>/ep<n>/<track>/master.m3u8 but needs the token the
  // embed page holds. Fetch the embed page first: keep its cookies, grab token JS.
  if (/megaup/i.test(pageUrl)) {
    try {
      const pr = await timeoutFetch(pageUrl, 9000, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
      if (pr.ok) {
        const setc = typeof pr.headers.getSetCookie === 'function' ? pr.headers.getSetCookie() : [];
        embedCookie = setc.map((c) => c.split(';')[0]).join('; ');
        const ptxt = await pr.text();
        tokenCtx = contextsAround(ptxt, ['token', 'm3u8', 'sign', 'expire'], 3, 260);
        anatomy.pageStatus = pr.status;
      } else anatomy.pageStatus = pr.status;
    } catch { /* page failed */ }
  }

  if (!media.length) {
    // Follow player iframes one level down (vidcloud/megaplay hydrate there).
    const iframes = [...text.matchAll(/<iframe\b[^>]*\bsrc=["']([^"']+)["']/gi)]
      .map(m => { try { return new URL(m[1], pageUrl).href; } catch { return null; } })
      .filter(u => u && !/google|ads?\./i.test(u));
    anatomy.iframes = iframes.slice(0, 6);
    const candidates = new Set(iframes.slice(0, 4));
    for (const m of text.matchAll(/["'](https?:\/\/[^"'\\s]*(?:anixo|vidcloud|megaup|megaplay|sora|gogo|play)[^"'\\s]*\/(?:api|ajax|source|play|playlist|stream)[^"'\\s]{0,160}|\/api\/[^"'\\s]{3,160})["']/gi)) {
      try { candidates.add(new URL(m[1], pageUrl).href); } catch { /* skip */ }
    }
    for (const api of [...candidates].slice(0, 5)) {
      try {
        const sr = await timeoutFetch(api, 9000, {
          headers: { 'User-Agent': UA, Accept: 'application/json,text/html,*/*', Referer: pageUrl, 'X-Requested-With': 'XMLHttpRequest' },
        });
        if (!sr.ok) continue;
        const st = await sr.text();
        const more = collectMedia(st, api);
        if (more.length) { media = more; via = `deep:${new URL(api).host}${new URL(api).pathname}`; break; }
        // Remember interesting refs for the anatomy report.
        for (const m of st.matchAll(/https?:\/\/[^"'\\s]{10,180}/g)) {
          if (/playlist|source|stream|m3u8|api/i.test(m[0]) && anatomy.urls.length < 8) anatomy.urls.push(m[0].slice(0, 160));
        }
      } catch { /* skip */ }
    }
    anatomy.markers = [
      `sources:${(text.match(/sources\s*:/g) || []).length}`,
      `m3u8:${(text.match(/m3u8/g) || []).length}`,
      `playlist:${(text.match(/playlist/gi) || []).length}`,
      `sora:${(text.match(/sora/gi) || []).length}`,
    ];
    anatomy.scripts = [...text.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]).slice(0, 6);
    anatomy.contexts = contextsAround(text, ['m3u8', 'token', 'sources:', 'playlist'], 4, 260);
    const modeA = text.indexOf('MODE A');
    if (modeA >= 0) anatomy.flow = text.slice(modeA, modeA + 1600).replace(/\s+/g, ' ').trim();
    anatomy.params = [...new Set([...text.matchAll(/params\.get\(["']([A-Za-z0-9_]+)["']\)/g)].map((m) => m[1]))].slice(0, 12);
    anatomy.nonceCtx = contextsAround(text, ['nonce', '_gg_fb', 'xy_ws', 'is_th', 'data-dpi'], 3, 160);
    // The player config block around initialSources holds this family's nonce field.
    anatomy.cfg = contextsAround(text, ['initialSources'], 1, 900);
    anatomy.decCtx = contextsAround(text, ['ciphertext', 'subtle', 'importKey', 'parseSourcePayload'], 3, 420);
    anatomy.settings = contextsAround(text, ['settings', 'sources', 'file:'], 2, 700);
    const pspIdx = text.indexOf('function parseSourcePayload');
    if (pspIdx >= 0) anatomy.psp = text.slice(pspIdx, pspIdx + 2800).replace(/\s+/g, ' ').trim();
    anatomy.metas = [...new Set([...text.matchAll(/<meta[^>]+name=["']([^"']+)["']/gi)].map((m) => m[1]))].slice(0, 14);
    anatomy.globals = [...new Set([...text.matchAll(/(?:window\.|var\s+)([A-Za-z_$][\w$]{2,24})\s*=/g)].map((m) => m[1]))].slice(0, 18);
    try { anatomy.js = await scriptRecon(pageUrl, text); } catch { anatomy.js = null; }
  }
  if (tokenCtx) anatomy.tokenCtx = tokenCtx;
  if (anatomyExtra) anatomy.anatomyExtra = anatomyExtra;
  if (!media.length) return { ok: false, status, reason: text ? 'no-media' : 'empty', mediaCount: 0, anatomy };
  try {
    const ep = new URL(pageUrl);
    for (const k of ['url', 'file', 'src', 'playlist', 'stream', 'hls']) {
      const v = ep.searchParams.get(k);
      if (v && /^https?:/.test(v)) media.unshift(v);
    }
  } catch { /* not url */ }

  // Decode one base64 stream payload for diagnostics and as an extra route.
  for (const u of media) {
    const b64 = (u.match(/api\/stream\/hls\/([A-Za-z0-9+/=_-]{40,})/) || [])[1];
    if (!b64) continue;
    try {
      const json = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      payloadInfo = json;
      if (typeof json.origin_m3u8 === 'string' && json.origin_m3u8.startsWith('/')) {
        media.unshift(new URL(json.origin_m3u8, new URL(pageUrl).origin).href);
      }
      break;
    } catch { /* not base64 json */ }
  }

  let measured = null;
  let sniffedUrl = null;
  for (const url of [...media].slice(0, 4)) {
    const sameOrigin = new URL(url, pageUrl).origin === new URL(pageUrl).origin;
    const m = await sniff(url, pageUrl, sameOrigin ? new URL(pageUrl).origin : undefined, embedCookie || undefined);
    const realMedia = m.kind === 'HLS' || m.kind === 'MP4' || (m.kind === 'TS' && m.bytes >= 1024);
    if (!measured || (realMedia && !measured.real) || (realMedia === measured.real && m.bytes > measured.bytes)) {
      measured = { ...m, real: realMedia };
      sniffedUrl = url;
    }
    if (measured?.real) break;
  }
  const reallyOk = Boolean(measured?.real);
  if (reallyOk && !segMatrixDone && measured?.kind === 'HLS' && sniffedUrl) {
    segMatrixDone = true;
    try {
      segMatrix = await segmentMatrix(sniffedUrl, pageUrl, new URL(pageUrl).origin);
    } catch (e) {
      segMatrix = { error: String(e?.message || e).slice(0, 80) };
    }
    // Canvas playlists hide the real segment URLs: probe extension alternatives
    // and pull the embed engine's segment-resolution logic for analysis.
    try {
      const segBase = String(segMatrix.segUrl || '').split('?')[0];
      if (segBase) {
        segMatrix.alts = {};
        for (const ext of ['ts', 'm4s', 'mp4']) {
          const alt = segBase.replace(/\.[a-z0-9]+$/i, '.' + ext) + '?mod=1';
          const r = await timeoutFetch(alt, 9000, {
            headers: { 'User-Agent': UA, Accept: '*/*', Referer: pageUrl, Origin: new URL(pageUrl).origin, Range: 'bytes=0-2047' },
            redirect: 'follow',
          });
          const buf = Buffer.from(await r.arrayBuffer());
          segMatrix.alts[ext] = { status: r.status, bytes: buf.length, ts: buf[0] === 0x47, ftyp: buf.slice(4, 8).toString() === 'ftyp' };
        }
      }
      const eu3 = new URL(pageUrl);
      const ej = await timeoutFetch(new URL('/player/engine.js', eu3.origin).href, 9000, {
        headers: { 'User-Agent': UA, Referer: pageUrl, Accept: '*/*' },
        redirect: 'follow',
      });
      if (ej.ok) {
        const js = await ej.text();
        const pats = [
          /seg-[A-Za-z0-9._-]{0,50}/g,
          /mod=\d/g,
          /\.(?:webp|ico|html|css)[A-Za-z0-9._?=&-]{0,60}/g,
          /replace\([^\n]{0,90}\)/g,
          /(?:m3u8|playlist|fragment|segment)[A-Za-z0-9._'"(){}, :*/-]{0,70}/gi,
        ];
        const hits = [];
        for (const re of pats) {
          for (const m of (js.match(re) || [])) {
            const v = String(m).slice(0, 110);
            if (!hits.includes(v)) hits.push(v);
            if (hits.length >= 24) break;
          }
          if (hits.length >= 24) break;
        }
        segMatrix.engine = { len: js.length, hits };
      } else {
        segMatrix.engine = { status: ej.status };
      }
    } catch (e) {
      segMatrix.engine = { error: String(e?.message || e).slice(0, 80) };
    }
    console.log(`::notice title=AniXoMatrix::${JSON.stringify(segMatrix).slice(0, 3700)}`);
  }

  // Vidcloud family exposes upstream choices as `server` in the getSources id
  // (id = anilist-ep-server-track). Verify servers 2/3 the same way as server 1.
  let serverList = [];
  if (reallyOk && embM) {
    serverList = [1];
    try {
      const eu = new URL(pageUrl);
      for (const srv of [2, 3]) {
        const gsUrl = new URL(`/embed-2/v3/e-1/getSources?id=${encodeURIComponent(`${embM[1]}-${embM[2]}-${srv}-${embM[3]}`)}`, eu.origin);
        if (/megaplay/i.test(pageUrl)) gsUrl.searchParams.set('bypass', 'yes');
        const g = await timeoutFetch(gsUrl.href, 9000, {
          headers: { 'User-Agent': UA, Referer: pageUrl, Accept: 'application/json', Origin: eu.origin },
        });
        if (!g.ok) continue;
        let pj = null;
        try { pj = JSON.parse(await g.text()); } catch { /* bad */ }
        const enc2 = pj && (pj.data ?? pj.sources);
        if (typeof enc2 !== 'string') continue;
        const arr2 = xorDecodeSources(enc2);
        if (!arr2.length) continue;
        const m2 = await sniff(arr2[0].file, pageUrl, eu.origin);
        if (m2.kind === 'HLS' || m2.kind === 'MP4' || (m2.kind === 'TS' && m2.bytes >= 1024)) serverList.push(srv);
      }
    } catch { /* server probe failed */ }
  }

  // Keep diagnostics on the anatomy object so anatomyMisses spreads them.
  if (tokenCtx) anatomy.tokenCtx = tokenCtx;
  if (anatomyExtra) anatomy.anatomyExtra = anatomyExtra;
  if (embedCookie) anatomy.embedCookie = embedCookie.slice(0, 200);
  return {
    ok: reallyOk,
    status,
    via,
    mediaCount: media.length,
    ...(serverList.length ? { serverList } : {}),
    ...(Object.keys(anatomy).length ? { anatomy } : {}),
    ...(payloadInfo ? { payload: payloadInfo } : {}),
    ...(payloadInfoNote ? { extractedVia: payloadInfoNote } : {}),
    bytes: measured?.bytes ?? 0,
    httpStatus: measured?.status ?? 0,
    kind: measured?.kind ?? 'none',
    sample: (media[0] || '').slice(0, 160),
    ...(measured?.body ? { body: measured.body } : {}),
    ...(reallyOk ? {} : { reason: measured?.error ? `sniff-${measured.error}` : `sniff-${measured?.status ?? 'no-media'}` }),
  };
}

async function runTitle(sample) {
  const startedAt = Date.now();
  const mapped = await mapToAnilist(sample.tmdb);
  if (!mapped.ok) return { title: sample.title, resolved: false, reason: mapped.reason, ms: Date.now() - startedAt, lanes: [] };
  const results = [];
  for (const lane of LANES) {
    for (const lang of ['sub', 'dub']) {
      const url = lane.url(mapped.anilistId, 1, lang);
      const r = await loadLane(url);
      results.push({ lane: lane.name, lang, url, ...r });
    }
  }
  const working = results.filter(r => r.ok);
  const subOk = results.some(r => r.lang === 'sub' && r.ok);
  const dubOk = results.some(r => r.lang === 'dub' && r.ok);
  const serversOk = [...new Set(working.flatMap(r => (r.serverList && r.serverList.length ? r.serverList.map((n) => `${r.lane}-s${n}`) : [r.lane])))].length;
  const forbidden = results.filter(r => r.status === 403 || r.status === 429).length;
  return {
    title: sample.title,
    tmdb: sample.tmdb,
    anilistId: mapped.anilistId,
    resolved: working.length > 0,
    subOk,
    dubOk,
    serversOk,
    forbidden,
    working: working.map(r => `${r.lane}/${r.lang}:${r.kind}:${r.bytes}B`),
    ms: Date.now() - startedAt,
    lanes: results.map(r => ({ lane: r.lane, lang: r.lang, ok: r.ok, status: r.status, reason: r.reason, bytes: r.bytes ?? 0, kind: r.kind, via: r.via, sample: r.sample, ...(r.serverList ? { serverList: r.serverList } : {}), ...(r.body ? { body: r.body } : {}), ...(r.payload ? { payload: r.payload } : {}), ...(r.anatomy && !r.ok ? { anatomy: r.anatomy } : {}) })),
    anatomyMisses: results.filter(r => !r.ok && (r.anatomy || r.body)).slice(0, 4).map(r => ({ lane: r.lane, lang: r.lang, ...(r.body ? { body: r.body, sample: r.sample } : {}), ...(r.anatomy || {}) })),
  };
}

const report = { fetchedAt: new Date().toISOString(), rows: [] };

const main = async () => {
  for (const sample of TITLES) report.rows.push(await runTitle(sample));

  const rows = report.rows;
  const resolved = rows.filter(r => r.resolved);
  const sub = rows.filter(r => r.subOk);
  const dub = rows.filter(r => r.dubOk);
  const forbidden = rows.reduce((n, r) => n + (r.forbidden || 0), 0);
  const msSorted = resolved.map(r => r.ms).sort((a, b) => a - b);
  const totals = {
    resolved: `${resolved.length}/14`,
    subOk: `${sub.length}/14`,
    dubOk: `${dub.length}/14`,
    forbidden403: forbidden,
    p50Ms: msSorted[Math.floor(msSorted.length / 2)] ?? null,
  };
  report.totals = totals;

  const laneStats = {};
  for (const r of rows) for (const l of r.lanes || []) {
    laneStats[l.lane] ??= { ok: 0, total: 0, sub: 0, dub: 0 };
    laneStats[l.lane].total++;
    if (l.ok) { laneStats[l.lane].ok++; laneStats[l.lane][l.lang]++; }
  }

  const lines = [
    'Bar for this candidate (user spec): resolved 14/14, subOk 14/14, dubOk 14/14, forbidden403 = 0, servers >= 2.',
    `ID-solid AniXo family (TMDB -> ani.zip -> AniList -> embeds): resolved ${totals.resolved}, subOk ${totals.subOk}, dubOk ${totals.dubOk}, forbidden403 ${totals.forbidden403}, p50 ${totals.p50Ms ?? '-'} ms.`,
    '',
    '| lane | ok/28 | sub | dub |',
    '|---|---|---|---|',
    ...Object.entries(laneStats).map(([lane, s]) => `| ${lane} | ${s.ok}/${s.total} | ${s.sub} | ${s.dub} |`),
    '',
    'Per-title:',
    ...rows.map(r => `- ${r.title}: resolved=${r.resolved} sub=${r.subOk} dub=${r.dubOk} servers=${r.serversOk} 403=${r.forbidden} lanes=${r.working?.join(' ') || r.reason} (${r.ms}ms)`),
  ];
  const table = lines.join('\n');

  const clip = (s, n = 3500) => s.trim().slice(0, n);

  // GitHub persists only ~10 workflow-command annotations per step, so order
  // matters: deep anatomy FIRST (diversified across lanes), then meta, then rows.
  const allMisses = rows.flatMap(r => (r.anatomyMisses || []).map(a => ({ title: r.title, ...a })));
  const perLane = { vidcloud: [], megaplay: [], megaup: [], 'anixo-buzz': [] };
  for (const a of allMisses) {
    perLane[a.lane] ??= [];
    if (perLane[a.lane].length < 2) perLane[a.lane].push(a);
  }
  const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : v);
  const cutArr = (v, n, m) => (Array.isArray(v) ? v.slice(0, n).map((t) => cut(t, m)) : v);
  const trimA = (a) => a.psp ? ({
    title: a.title, lane: a.lane, lang: a.lang, psp: cut(a.psp, 3550),
    ...(a.anatomyExtra ? { anatomyExtra: a.anatomyExtra } : {}),
  }) : ({
    title: a.title, lane: a.lane, lang: a.lang, pageUrl: cut(a.pageUrl, 130), pageLen: a.pageLen,
    ...(a.body ? { body: cut(a.body, 140) } : {}), ...(a.sample ? { sample: cut(a.sample, 140) } : {}),
    ...(a.pageStatus ? { pageStatus: a.pageStatus } : {}),
    ...(a.markers ? { markers: a.markers } : {}),
    ...(a.params ? { params: cutArr(a.params, 8, 20) } : {}),
    ...(a.metas ? { metas: cutArr(a.metas, 8, 24) } : {}),
    ...(a.globals ? { globals: cutArr(a.globals, 10, 24) } : {}),
    ...(a.cfg ? { cfg: cutArr(a.cfg, 1, 480) } : {}),
    ...(a.decCtx ? { decCtx: cutArr(a.decCtx, 2, 300) } : {}),
    ...(a.settings ? { settings: cutArr(a.settings, 2, 500) } : {}),
    ...(a.nonceCtx ? { nonceCtx: cutArr(a.nonceCtx, 2, 140) } : {}),
    ...(a.tokenCtx ? { tokenCtx: cutArr(a.tokenCtx, 2, 240) } : {}),
    ...(a.contexts ? { contexts: cutArr(a.contexts, 2, 150) } : {}),
    ...(a.flow ? { flow: cut(a.flow, 550) } : {}),
    ...(a.anatomyExtra ? { anatomyExtra: a.anatomyExtra } : {}),
    ...(a.js ? { js: { scripts: a.js.scripts, paths: cutArr(a.js.paths, 4, 60), ...(a.js.flow ? { flow: cut(a.js.flow, 650) } : {}), contexts: cutArr(a.js.contexts, 2, 150) } } : {}),
  });
  const anatomy = Object.values(perLane).flat().slice(0, 5);
  anatomy.forEach((a, i) => {
    const body = JSON.stringify(trimA(a)).replace(/\n/g, '%0A');
    console.log(`::notice title=AniXoAnatomy${i}::${body.length > 3750 ? body.slice(0, 3750) : body}`);
  });

  console.log(`::notice title=AniXoMeta::${JSON.stringify({
    fetchedAt: report.fetchedAt,
    totals,
    lanes: laneStats,
    perTitle: rows.map((r) => ({ t: r.title, res: r.resolved, sub: r.subOk, dub: r.dubOk, f: r.forbidden, sv: r.serversOk, sl: (r.lanes || []).filter((l) => l.serverList).map((l) => l.lang + ':' + l.serverList.join('-')), w: r.working || [], ms: r.ms })),
  }).slice(0, 3750)}`);


  console.log('--- summary ---');
  console.log('## AniXo family (ID-solid sub/dub multi-server) vs spec\n\n' + table);
  const sm = process.env.GITHUB_STEP_SUMMARY;
  if (sm) { try { fs.appendFileSync(sm, `## AniXo family vs spec\n\n${table}\n`); } catch { /* ignore */ } }
};

main().catch((e) => {
  console.log('::error title=AniXo::' + String(e?.message || e));
  process.exitCode = 1;
});
