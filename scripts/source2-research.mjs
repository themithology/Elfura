#!/usr/bin/env node
/**
 * Production Source 2 research probe — GitHub Actions only (real network).
 *
 * Runs the *production* NAMA provider implementation with an opt-in diag hook
 * and prints stage-by-stage attrition as compact ::notice lines plus a final
 * per-stream summary (hosts/heights/languages only — never media URLs).
 *
 * Usage: node scripts/source2-research.mjs [tmdbId type season episode title year]
 * With no args, three hardcoded cases run:
 *   - Dead-End Job S01E01 (tv/289517/1/1)   known multi-audio gold from prior research
 *   - Panchayat S5E1 (tv/101352/5/1)         the reported Hindi case
 *   - Your Name (movie/372058)               previously reachable-but-empty control
 */
import { getStreams } from '../dist/backend/sources/multimovies-provider.js';

const argv = process.argv.slice(2);
const ROLLUP = argv[0] === '--rollup';
const CASES = argv.length >= 4
  ? [{ label: `case-${argv[0]}`, type: argv[1], tmdbId: argv[0], season: Number(argv[2]) || undefined, episode: Number(argv[3]) || undefined, title: argv[4] || '', year: argv[5] || '' }]
  : [
      { label: 'Dead-End Job S01E01', type: 'tv', tmdbId: '289517', season: 1, episode: 1, title: 'Dead-End Job', original: 'Dead-End Job', year: '2024', episodeName: 'One' },
      { label: 'Panchayat S5E1', type: 'tv', tmdbId: '101352', season: 5, episode: 1, title: 'Panchayat', original: 'Panchayat', year: '2020', episodeName: 'Ghaayal Sher' },
      { label: 'Your Name (movie)', type: 'movie', tmdbId: '372058', title: 'Your Name', original: 'Kimi no Na wa', year: '2016' },
    ];

const clean = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, 900);

const notice = (title, msg) => console.log(`::notice title=${clean(title)}::${clean(msg)}`);
const dumpQuery = process.argv.includes('--dump-watch');
const reports = [];

for (const c of (dumpQuery ? [] : CASES)) {
  const tag = `${c.type}/${c.tmdbId}${c.season ? `/${c.season}/${c.episode}` : ''}`;
  const notices = [];
  const diag = (obj) => {
    try { notices.push(JSON.stringify(obj)); } catch { /* ignore */ }
  };
  const started = Date.now();
  let streams = [];
  let error = '';
  try {
    streams = await getStreams({
      type: c.type,
      tmdbId: c.tmdbId,
      season: c.season,
      episode: c.episode,
      absEpisode: c.episode,
      title: c.title,
      original: c.original || c.title,
      originalTitle: c.original || c.title,
      year: c.year,
      episodeName: c.episodeName || '',
      altTitles: [],
      originalLanguage: 'hi',
      poster: '',
    }, { diag });
  } catch (err) {
    error = String(err?.message ?? err);
  }
  const ms = Date.now() - started;
  const detail = {
    case: tag,
    label: c.label,
    ms,
    error,
    stages: notices,
    streams: streams.slice(0, 40).map((s) => ({
      type: s.type,
      quality: s.quality,
      name: String(s.name || '').slice(0, 60),
    })),
  };
  reports.push(detail);
  if (ROLLUP) {
    notice('Source2Rollup', `case=${tag} n=${streams.length} hls=${streams.filter(s => s.type === 'hls').length} mp4=${streams.filter(s => s.type === 'mp4').length} err=${error || 'none'} :: ${detail.streams.map(s => `${s.type}:${s.quality}:${s.name}`).join(' ; ')}`);
    continue;
  }
  for (const n of notices) notice('Source2Stage', `${tag} ${n}`);
  notice('Source2Case', `case=${tag} label=${c.label} ms=${ms} n=${streams.length} hls=${streams.filter(s => s.type === 'hls').length} mp4=${streams.filter(s => s.type === 'mp4').length} err=${error || 'none'} :: ${detail.streams.map(s => `${s.type}:${s.quality}:${s.name}`).join(' ; ')}`);
}

// ---- raw watchConfig dump for the known TV case (hosts/paths only) ----
if (dumpQuery) {
  const base = 'https://m1.multimovies.courses';
  const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
  const hp = (u) => {
    try { const p = new URL(String(u || '')); return p.host + p.pathname; } catch { return String(u || '').slice(0, 90); }
  };
  const search = async (q) => {
    const r = await fetch(`${base}/api/search?q=${encodeURIComponent(q)}&limit=20`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`search HTTP ${r.status}`);
    return r.json();
  };
  const embedUrls = [];
  for (const q of ['Dead-End Job', 'Panchayat', 'Your Name']) {
    try {
      const d = await search(q);
      const hits = (d.tv_shows || []).concat(d.movies || []).slice(0, 2);
      for (const h of hits) {
        const url = base + h.url;
        const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
        const html = await r.text();
        const i = html.indexOf('const watchConfig =');
        if (i < 0) { console.log(`::notice title=Source2Dump::q=${q} url=${h.url} watchConfig=missing`); continue; }
        const open = html.indexOf('{', i);
        let depth = 0, end = -1, inStr = false;
        for (let j = open; j < html.length; j++) {
          const ch = html[j];
          if (inStr) { if (ch === '\\') j++; else if (ch === '"') inStr = false; }
          else if (ch === '"') inStr = true;
          else if (ch === '{') depth++;
          else if (ch === '}' && --depth === 0) { end = j; break; }
        }
        try {
          const cfg = JSON.parse(html.slice(open, end + 1));
          const servers = Array.isArray(cfg.initialServers) ? cfg.initialServers : [];
          // One compact line per watch page: everything we need about the server shelf.
          const compact = servers.map((s) => `${String(s.name || '').slice(0, 16)}=${hp(s.url)}`).join(' | ');
          console.log(`::notice title=Source2Dump::q=${q} page=${h.url} n=${servers.length} ${clean(compact)}`);
          for (const s of servers) {
            const u = String(s.url || '');
            if (/modiplay|iqsmartgames/.test(u)) embedUrls.push(u);
          }
        } catch (e) {
          console.log(`::notice title=Source2Dump::q=${q} parse-error=${String(e?.message ?? e).slice(0, 100)}`);
        }
      }
    } catch (e) {
      console.log(`::notice title=Source2Dump::q=${q} error=${String(e?.message ?? e).slice(0, 120)}`);
    }
  }
  // Structural probe of the two unmatched iframe fronts: what kind of page is
  // it, and does the body reference media URLs at all? Logs shapes and hosts,
  // never raw tokens or bodies.
  const HOST_RE = /https?:\/\/([a-z0-9.-]+)[^\s"'<>]*/gi;
  for (const u of [...new Set(embedUrls)]) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA, Referer: base + '/' }, signal: AbortSignal.timeout(8000), redirect: 'follow' });
      const body = await r.text();
      const hostsHit = new Set();
      let hm;
      const re = new RegExp(HOST_RE);
      while ((hm = re.exec(body)) && hostsHit.size < 12) hostsHit.add(hm[1]);
      const signals = [
        body.includes('.m3u8') ? 'm3u8' : '',
        body.includes('.mp4') ? 'mp4' : '',
        /sources|file\s*:/i.test(body) ? 'sources' : '',
        /unseal|decrypt|aes|xor/i.test(body) ? 'crypto' : '',
        /imdb/i.test(body) ? 'imdb' : '',
        /themoviedb|tmdb/i.test(body) ? 'tmdb' : '',
      ].filter(Boolean).join('+') || 'none';
      console.log(`::notice title=Source2Host::${clean(hp(u))} status=${r.status} ct=${String(r.headers.get('content-type') || '').slice(0, 40)} bytes=${body.length} sig=${signals} hosts=${[...hostsHit].join(',')}`);
    } catch (e) {
      console.log(`::notice title=Source2Host::${clean(hp(u))} error=${String(e?.message ?? e).slice(0, 120)}`);
    }
  }
}
