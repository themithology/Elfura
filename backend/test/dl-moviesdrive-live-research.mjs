import { writeFile } from 'node:fs/promises';
import { createMoviesDriveSource } from '../../dist/backend/dl/providers/moviesdrive.js';
import { safePublicHttpsUrl } from '../../dist/backend/dl/helpers.js';

const events = [];
const source = createMoviesDriveSource({ onResearch: (event) => events.push(event) });
const probes = [
  { title: 'Inception movie 2010', query: { type: 'movie', tmdbId: '27205' }, metadata: { title: 'Inception', originalTitle: 'Inception', year: '2010', imdbId: 'tt1375666' } },
  { title: 'Mirzapur S01E01', query: { type: 'tv', tmdbId: '83100', season: 1, episode: 1 }, metadata: { title: 'Mirzapur', originalTitle: 'मिर्ज़ापुर', year: '2018', imdbId: 'tt6473300' } },
  { title: 'Mirzapur S01E02', query: { type: 'tv', tmdbId: '83100', season: 1, episode: 2 }, metadata: { title: 'Mirzapur', originalTitle: 'मिर्ज़ापुर', year: '2018', imdbId: 'tt6473300' } },
  { title: 'Mirzapur S02E01', query: { type: 'tv', tmdbId: '83100', season: 2, episode: 1 }, metadata: { title: 'Mirzapur', originalTitle: 'मिर्ज़ापुर', year: '2018', imdbId: 'tt6473300' } },
  { title: 'Jawan movie 2023', query: { type: 'movie', tmdbId: '872906' }, metadata: { title: 'Jawan', originalTitle: 'जवान', year: '2023', imdbId: 'tt15354916' } },
  { title: 'RRR movie 2022', query: { type: 'movie', tmdbId: '579974' }, metadata: { title: 'RRR', originalTitle: 'రౌద్రం రణం రుధిరం', year: '2022', imdbId: 'tt8178634' } },
  { title: 'Game of Thrones S01E01', query: { type: 'tv', tmdbId: '1399', season: 1, episode: 1 }, metadata: { title: 'Game of Thrones', originalTitle: 'Game of Thrones', year: '2011', imdbId: 'tt0944947' } },
  { title: 'One Piece S01E01', query: { type: 'tv', tmdbId: '37854', season: 1, episode: 1 }, metadata: { title: 'One Piece', originalTitle: 'ワンピース', year: '1999', imdbId: 'tt0388629' } },
  { title: 'Panchayat S01E01', query: { type: 'tv', tmdbId: '95529', season: 1, episode: 1 }, metadata: { title: 'Panchayat', originalTitle: 'पंचायत', year: '2020', imdbId: 'tt12004706' } },
  { title: 'Panchayat S01E02', query: { type: 'tv', tmdbId: '95529', season: 1, episode: 2 }, metadata: { title: 'Panchayat', originalTitle: 'पंचायत', year: '2020', imdbId: 'tt12004706' } },
  { title: 'Panchayat S02E01', query: { type: 'tv', tmdbId: '95529', season: 2, episode: 1 }, metadata: { title: 'Panchayat', originalTitle: 'पंचायत', year: '2020', imdbId: 'tt12004706' } },
  { title: 'Farzi S01E01', query: { type: 'tv', tmdbId: '202250', season: 1, episode: 1 }, metadata: { title: 'Farzi', originalTitle: 'फर्जी', year: '2023', imdbId: 'tt15477488' } },
  { title: 'The Dark Knight movie 2008', query: { type: 'movie', tmdbId: '155' }, metadata: { title: 'The Dark Knight', originalTitle: 'The Dark Knight', year: '2008', imdbId: 'tt0468569' } },
];
const results = [];
for (const probe of probes) {
  let candidates = [];
  let error = '';
  try { candidates = await Promise.race([
    source.resolve(probe.query, probe.metadata, AbortSignal.timeout(75_000)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('source_timeout')), 80_000)),
  ]); } catch (cause) { error = cause?.name || 'Error'; }
  const probeEvents = events.splice(0);
  results.push({
    title: probe.title,
    type: probe.query.type,
    season: probe.query.season || null,
    episode: probe.query.episode || null,
    result: candidates.some((candidate) => /\.mkv$/i.test(candidate.name)) ? 'direct_mkv_bytes_verified' : 'no_usable_mkv',
    candidate_count: candidates.length,
    verified_file_hosts: [...new Set(candidates.map((candidate) => safePublicHttpsUrl(candidate.downloadUrl)?.hostname || '').filter(Boolean))],
    stages: probeEvents,
    error,
  });
}
const report = { provider: 'MoviesDrive candidate (not registered)', host: 'new3.moviesdrive.cyou', tested_at: new Date().toISOString(), results };
if (process.env.DL_MOVIESDRIVE_REPORT) await writeFile(process.env.DL_MOVIESDRIVE_REPORT, `${JSON.stringify(report, null, 2)}\n`);
const rows = results.map(({ title, type, season, episode, result, candidate_count, verified_file_hosts, stages, error }) => ({ title, type, season, episode, result, candidate_count, verified_file_hosts, search_identity_matches: stages.find((stage) => stage.stage === 'search')?.identity_matches || 0, detail_identity_matches: stages.filter((stage) => stage.stage === 'detail' && stage.identity_match).length, matched_archive_mirrors: stages.reduce((sum, stage) => sum + (stage.matched_mirrors || 0), 0), error }));
const summary = { provider: report.provider, rows };
console.log(JSON.stringify(summary, null, 2));
for (let start = 0; start < rows.length; start += 5) {
  const group = { provider: report.provider, rows: rows.slice(start, start + 5) };
  const encoded = JSON.stringify(group).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.log(`::warning title=MoviesDrive live probes ${start + 1}-${Math.min(start + 5, rows.length)}::${encoded}`);
}
