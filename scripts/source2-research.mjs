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
const CASES = argv.length >= 4
  ? [{ label: `case-${argv[0]}`, type: argv[1], tmdbId: argv[0], season: Number(argv[2]) || undefined, episode: Number(argv[3]) || undefined, title: argv[4] || '', year: argv[5] || '' }]
  : [
      { label: 'Dead-End Job S01E01', type: 'tv', tmdbId: '289517', season: 1, episode: 1, title: 'Dead-End Job', original: 'Dead-End Job', year: '2024', episodeName: 'One' },
      { label: 'Panchayat S5E1', type: 'tv', tmdbId: '101352', season: 5, episode: 1, title: 'Panchayat', original: 'Panchayat', year: '2020', episodeName: 'Ghaayal Sher' },
      { label: 'Your Name (movie)', type: 'movie', tmdbId: '372058', title: 'Your Name', original: 'Kimi no Na wa', year: '2016' },
    ];

const clean = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, 900);

const notice = (title, msg) => console.log(`::notice title=${clean(title)}::${clean(msg)}`);
const reports = [];
for (const c of CASES) {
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
  notice('Source2Case', `case=${tag} label=${c.label} ms=${ms} streams=${streams.length} err=${error || 'none'}`);
  for (const n of notices) notice('Source2Stage', `${tag} ${n}`);
  for (const s of detail.streams) notice('Source2Stream', `${tag} type=${s.type} quality=${s.quality} name=${s.name}`);
  notice('Source2Summary', `case=${tag} streams=${streams.length} hls=${streams.filter(s => s.type === 'hls').length} mp4=${streams.filter(s => s.type === 'mp4').length}`);
}
