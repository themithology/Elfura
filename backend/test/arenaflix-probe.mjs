#!/usr/bin/env node
/**
 * arenaflix.co.uk recon probe — runs on GitHub Actions (sandbox can't reach the site).
 *
 * Dissects a watch page end to end:
 *   1. fetch watch page + homepage, dump structure (scripts, iframes, state keys)
 *   2. extract candidate API/embed/player endpoints from HTML + inline JS
 *   3. follow embeds one level deep, pull player sources (file:/sources:/m3u8/mp4)
 *   4. sniff every discovered stream URL (Range GET -> #EXTM3U / ftyp)
 *   5. grep language signals (hindi/tamil/dual-audio/audioTrack/...)
 *
 * Emits one ::notice title=ArenaFlixProbe:: JSON + a rich job summary.
 */
import fs from 'node:fs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const WATCH_URL = 'https://arenaflix.co.uk/watch?type=movie&id=1515392';
const SITE = 'https://arenaflix.co.uk';
const MAX_FETCHES = 24;
const LANG_RE =
  /\b(hindi|tamil|telugu|malayalam|kannada|marathi|bengali|punjabi|gujarati|odiya|malayalam|dual[- ]audio|multi[- ]audio|audioTrack|audio[_-]?language|primaryaudio|secondaryaudio)\b/gi;

let fetches = 0;
const seenUrls = new Set();
const pages = []; // {url,status,ct,len,title,error}
const streams = []; // {url,sniff,status,ct}
const endpoints = new Set(); // candidate API/player endpoints
const embeds = new Set(); // iframe/embed hosts
const stateKeys = new Set();
const langHits = new Map(); // term -> count
const scripts = new Set();

async function grab(url, { range = false, method = 'GET', body, headers = {} } = {}) {
  if (fetches >= MAX_FETCHES) return { ok: false, status: 0, ct: '', text: '', error: 'fetch-budget' };
  fetches += 1;
  seenUrls.add(url);
  try {
    const h = { 'User-Agent': UA, Accept: '*/*', ...headers };
    if (range) h.Range = 'bytes=0-512';
    const r = await fetch(url, { method, redirect: 'follow', headers: h, body });
    const text = range ? await r.text() : await r.text();
    return {
      ok: r.ok,
      status: r.status,
      ct: r.headers.get('content-type') || '',
      url: r.url,
      text,
    };
  } catch (e) {
    return { ok: false, status: 0, ct: '', text: '', error: String(e?.message || e) };
  }
}

function notePage(url, res) {
  const title = (res.text.match(/<title[^>]*>([^<]{0,160})<\/title>/i) || [, ''])[1].trim();
  pages.push({
    url,
    status: res.status,
    ct: res.ct.slice(0, 60),
    len: res.text.length,
    title,
    ...(res.error ? { error: res.error } : {}),
  });
}

function harvest(html, baseUrl) {
  if (!html) return;
  // language signals
  for (const m of html.matchAll(LANG_RE)) {
    const t = m[1].toLowerCase();
    langHits.set(t, (langHits.get(t) || 0) + 1);
  }
  // window state keys
  for (const m of html.matchAll(/window\.([A-Za-z_$][\w$]{2,40})\s*=/g)) stateKeys.add(m[1]);
  // script srcs
  for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
    try { scripts.add(new URL(m[1], baseUrl).href); } catch { /* skip */ }
  }
  // iframes / embeds
  for (const m of html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)) {
    try { embeds.add(new URL(m[1], baseUrl).href); } catch { /* skip */ }
  }
  // API-ish + player-ish endpoints (absolute or root-relative)
  const epRe =
    /(?:https?:\/\/[a-z0-9.-]+)?\/(?:api|embed|player|source|sources|server|servers|stream|streams|ajax|wp-json|play|watch)[^"'\\\s<>)]{0,160}/gi;
  for (const m of html.matchAll(epRe)) {
    let u = m[0];
    if (u.startsWith('/')) u = new URL(u, baseUrl).href;
    if (u.includes('arenaflix') || !m[0].startsWith('http')) endpoints.add(u.split('&quot;')[0]);
    else endpoints.add(u);
  }
  // direct media URLs anywhere
  for (const m of html.matchAll(/https?:\/\/[^"'\\\s<>)]+\.(?:m3u8|mp4|m4s)(?:[^"'\\\s<>)]*)?/gi)) {
    endpoints.add(m[0]);
  }
  // jwplayer / videojs style source objects
  for (const m of html.matchAll(/["'](?:file|src|url)["']\s*:\s*["'](https?:\/\/[^"']{5,300})["']/gi)) {
    const u = m[1];
    if (/\.(m3u8|mp4|m4s)|\/(manifest|master|playlist|play)/i.test(u)) endpoints.add(u);
  }
}

async function sniff(url) {
  const res = await grab(url, { range: true });
  const head = (res.text || '').slice(0, 400);
  let sniff = 'unknown';
  if (/^#EXTM3U/m.test(head) || head.startsWith('#EXT')) sniff = 'HLS';
  else if (head.includes('ftyp')) sniff = 'MP4';
  else if (res.ct.includes('mpegurl') || res.ct.includes('m3u8')) sniff = 'HLS(content-type)';
  else if (res.ct.includes('mp4') || res.ct.includes('video/')) sniff = 'MP4(content-type)';
  else if (res.status === 200 || res.status === 206) sniff = `other(status=${res.status},ct=${res.ct || '-'})`;
  const short = url.length > 340 ? url.slice(0, 340) + '…' : url;
  streams.push({ url: short, sniff, status: res.status, ct: (res.ct || '').slice(0, 50) });
}

function summary() {
  const lines = [];
  lines.push('## ArenaFlix probe');
  lines.push('');
  lines.push(`- fetches used: ${fetches}/${MAX_FETCHES}`);
  lines.push('');
  lines.push('### Pages');
  for (const p of pages) lines.push(`- \`${p.status}\` ${p.url} — ${p.len}B ${p.ct} ${p.title ? `— “${p.title}”` : ''} ${p.error ? `— ERR ${p.error}` : ''}`);
  lines.push('');
  lines.push('### Embed hosts / iframes');
  for (const e of [...embeds].slice(0, 20)) lines.push(`- ${e}`);
  lines.push('');
  lines.push('### Candidate endpoints (API/player)');
  for (const e of [...endpoints].slice(0, 40)) lines.push(`- ${e}`);
  lines.push('');
  lines.push('### Streams sniffed');
  for (const s of streams) lines.push(`- **${s.sniff}** [${s.status}] ${s.url}`);
  lines.push('');
  lines.push('### Language signals');
  lines.push(langHits.size ? [...langHits].map(([k, v]) => `${k}×${v}`).join(', ') : '(none)');
  lines.push('');
  lines.push('### window.* state keys');
  lines.push([...stateKeys].slice(0, 30).join(', ') || '(none)');
  lines.push('');
  lines.push('### Scripts (first 15)');
  for (const s of [...scripts].slice(0, 15)) lines.push(`- ${s}`);
  return lines.join('\n');
}

const main = async () => {
  // 1. homepage + watch page
  const home = await grab(SITE + '/');
  notePage(SITE + '/', home);
  harvest(home.text, SITE + '/');

  const watch = await grab(WATCH_URL);
  notePage(WATCH_URL, watch);
  harvest(watch.text, WATCH_URL);

  // 2. follow embeds (depth 1) — where the player lives
  const embedList = [...embeds].slice(0, 6);
  for (const eu of embedList) {
    const r = await grab(eu);
    notePage(eu, r);
    harvest(r.text, eu);
  }

  // 3. hit candidate API endpoints (JSON-ish first)
  const epList = [...endpoints]
    .filter((u) => !/\.(m3u8|mp4|m4s)/i.test(u))
    .slice(0, 8);
  for (const eu of epList) {
    const r = await grab(eu, { headers: { Accept: 'application/json,text/html;q=0.9,*/*;q=0.8' } });
    notePage(eu, r);
    // JSON bodies may carry stream urls too
    harvest(r.text, eu);
    if ((r.ct || '').includes('json')) {
      for (const m of r.text.matchAll(/https?:\/\/[^"'\\\s]+/g)) {
        if (/\.(m3u8|mp4|m4s)/i.test(m[0])) endpoints.add(m[0]);
      }
    }
  }

  // 4. sniff media URLs discovered anywhere
  const media = [...endpoints].filter((u) => /\.(m3u8|mp4|m4s)/i.test(u)).slice(0, 8);
  for (const mu of media) await sniff(mu);

  // 5. if still nothing, try classic player guesses on the watch URL params
  if (!media.length && !embeds.size) {
    for (const guess of [
      `${SITE}/api/movie/1515392`,
      `${SITE}/api/?type=movie&id=1515392`,
      `${SITE}/api/movie?tmdb=1515392`,
    ]) {
      const r = await grab(guess, { headers: { Accept: 'application/json' } });
      notePage(guess, r);
      harvest(r.text, guess);
    }
  }

  const report = {
    fetches: `${fetches}/${MAX_FETCHES}`,
    pages,
    embeds: [...embeds].slice(0, 20),
    endpoints: [...endpoints].slice(0, 40),
    streams,
    lang: Object.fromEntries(langHits),
    stateKeys: [...stateKeys].slice(0, 30),
  };

  const text = JSON.stringify(report);
  console.log('::notice title=ArenaFlixProbe::' + (text.length > 70000 ? text.slice(0, 70000) + '…TRUNC' : text));
  console.log('--- summary ---');
  console.log(summary());
  const sm = process.env.GITHUB_STEP_SUMMARY;
  if (sm) {
    try { fs.appendFileSync(sm, summary() + '\n'); } catch { /* ignore */ }
  }
};

main().catch((e) => {
  console.log('::error title=ArenaFlixProbe::' + String(e?.message || e));
  process.exitCode = 1;
});
