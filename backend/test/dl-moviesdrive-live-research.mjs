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
const summary = { provider: report.provider, rows: results.map(({ title, type, season, episode, result, candidate_count, verified_file_hosts, stages, error }) => ({ title, type, season, episode, result, candidate_count, verified_file_hosts, stages, error })) };
console.log(JSON.stringify(summary, null, 2));
const encoded = JSON.stringify(summary).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
console.log(`::warning title=MoviesDrive strict title and MKV-byte probe::${encoded}`);
