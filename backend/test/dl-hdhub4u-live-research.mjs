import { writeFile } from 'node:fs/promises';
import { createHdhub4uSource, hdhub4uInternals } from '../../dist/backend/dl/providers/hdhub4u.js';
import { safePublicHttpsUrl } from '../../dist/backend/dl/helpers.js';

const baseUrl = process.env.ELFURA_DL_HDHUB4U_BASE || 'https://new17.hdhub4u.cl/';
const base = safePublicHttpsUrl(baseUrl);
const source = createHdhub4uSource({ baseUrl });
const probes = [
  { label: 'Inception movie 2010', query: { type: 'movie', tmdbId: '27205' }, metadata: { title: 'Inception', originalTitle: 'Inception', year: '2010', imdbId: 'tt1375666' } },
  { label: 'Jawan movie 2023', query: { type: 'movie', tmdbId: '872906' }, metadata: { title: 'Jawan', originalTitle: 'जवान', year: '2023', imdbId: 'tt15354916' } },
  { label: 'RRR movie 2022', query: { type: 'movie', tmdbId: '579974' }, metadata: { title: 'RRR', originalTitle: 'RRR', year: '2022', imdbId: 'tt8178634' } },
  { label: 'Mirzapur season 1 episode 1', query: { type: 'tv', tmdbId: '83100', season: 1, episode: 1 }, metadata: { title: 'Mirzapur', originalTitle: 'मिर्ज़ापुर', year: '2018', imdbId: 'tt6473300' } },
  { label: 'Game of Thrones season 1 episode 1', query: { type: 'tv', tmdbId: '1399', season: 1, episode: 1 }, metadata: { title: 'Game of Thrones', originalTitle: 'Game of Thrones', year: '2011', imdbId: 'tt0944947' } },
];
const counts = { requests: 0, statuses: {}, hosts: {} };
const trackedFetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  counts.requests += 1;
  counts.hosts[url.hostname] = (counts.hosts[url.hostname] || 0) + 1;
  const response = await fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });
  counts.statuses[response.status] = (counts.statuses[response.status] || 0) + 1;
  return response;
};
const results = [];
for (const probe of probes) {
  let docs = [];
  let searchError = '';
  if (base) {
    try { docs = await hdhub4uInternals.searchCatalog(probe.metadata.title, base, trackedFetch); }
    catch (error) { searchError = error?.name || 'Error'; }
  }
  const catalog = docs.slice(0, 12).map((row) => {
    const checked = hdhub4uInternals.catalogMatch(row, probe.query, probe.metadata);
    const candidateTitle = String(row.post_title || row.title || '').slice(0, 180);
    const permalink = String(row.permalink || row.link || '');
    let hostname = '';
    try { hostname = new URL(permalink).hostname; } catch { /* no URL */ }
    return {
      title: candidateTitle,
      category: String(row.category || row.categories || '').slice(0, 100),
      host: hostname,
      accepted_identity_type_year: Boolean(checked),
      rejected_reason: checked ? '' : 'strict identity/type/year filter',
    };
  });
  let candidates = [];
  let resolveError = '';
  try { candidates = await source.resolve(probe.query, probe.metadata, AbortSignal.timeout(45_000)); }
  catch (error) { resolveError = error?.name || 'Error'; }
  results.push({
    title: probe.label,
    type: probe.query.type,
    season: probe.query.season || null,
    episode: probe.query.episode || null,
    search_hits: docs.length,
    accepted_catalog_matches: catalog.filter((row) => row.accepted_identity_type_year).length,
    candidate_count: candidates.length,
    direct_mkv_bytes_verified: candidates.length > 0,
    search_error: searchError,
    resolve_error: resolveError,
    catalog_samples: catalog,
    candidate_hosts: [...new Set(candidates.map((candidate) => safePublicHttpsUrl(candidate.downloadUrl)?.hostname || '').filter(Boolean))],
  });
}
const report = { provider: 'HDHub4u candidate (not registered)', base_host: base?.hostname || '', tested_at: new Date().toISOString(), request_summary: counts, results };
if (process.env.DL_HDHUB4U_REPORT) await writeFile(process.env.DL_HDHUB4U_REPORT, `${JSON.stringify(report, null, 2)}\n`);
const summary = { provider: report.provider, base_host: report.base_host, requests: counts.requests, status_counts: counts.statuses, rows: results.map(({ title, type, season, episode, search_hits, accepted_catalog_matches, candidate_count, direct_mkv_bytes_verified, search_error, resolve_error }) => ({ title, type, season, episode, search_hits, accepted_catalog_matches, candidate_count, direct_mkv_bytes_verified, search_error, resolve_error })) };
console.log(JSON.stringify(summary, null, 2));
const encoded = JSON.stringify(summary).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
console.log(`::warning title=HDHub4u isolated live qualification::${encoded}`);
