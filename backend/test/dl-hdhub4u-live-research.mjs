import { writeFile } from 'node:fs/promises';
import { createHdhub4uSource, hdhub4uInternals } from '../../dist/backend/dl/providers/hdhub4u.js';
import { hasExactIdentity, languageFromName, normalizeTitle, safePublicHttpsUrl } from '../../dist/backend/dl/helpers.js';

const baseUrl = process.env.ELFURA_DL_HDHUB4U_BASE || 'https://new17.hdhub4u.cl/';
const base = safePublicHttpsUrl(baseUrl);
let activeCounts = { phases: Object.create(null), file_probes: [] };
let activePhase = 'catalog_diagnostics';
function actualMkvFilename(response, requestedUrl) {
  const disposition = response.headers.get('content-disposition') || '';
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const quoted = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;]+))/i.exec(disposition);
  let filename = extended ? extended.trim() : quoted ? (quoted[1] || quoted[2] || quoted[3] || '').trim() : '';
  try { filename = decodeURIComponent(filename); } catch { /* keep raw name */ }
  if (!filename) filename = new URL(requestedUrl).pathname.split('/').filter(Boolean).at(-1) || '';
  try { filename = decodeURIComponent(filename); } catch { /* keep raw name */ }
  return filename.toLowerCase().endsWith('.mkv') ? filename.slice(-220) : '';
}
function phaseCounts() {
  return activeCounts.phases[activePhase] ||= { requests: 0, statuses: {}, routes: {} };
}
function routeBucket(url) {
  if (url.hostname === 'search.pingora.fyi') return 'catalog-search';
  if (base && url.hostname === base.hostname) return `provider-page/${url.pathname.split('/').filter(Boolean)[0] || 'root'}`;
  return `mirror/${url.hostname}`;
}
function probesForCandidate(candidateUrl, probes) {
  if (!candidateUrl) return [];
  const found = [];
  const queue = [candidateUrl.toString()];
  const seen = new Set();
  while (queue.length && found.length < 8) {
    let current;
    try { current = new URL(queue.shift()); } catch { continue; }
    const key = current.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    for (const probe of probes.filter((item) => item.request_url === key)) {
      found.push(probe);
      if (probe.redirect_to) {
        try { queue.push(new URL(probe.redirect_to, current).toString()); } catch { /* discard malformed redirect */ }
      }
    }
  }
  return found;
}
const trackedFetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const phase = phaseCounts();
  phase.requests += 1;
  const route = routeBucket(url);
  phase.routes[route] = (phase.routes[route] || 0) + 1;
  const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  const response = await fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });
  phase.statuses[response.status] = (phase.statuses[response.status] || 0) + 1;
  if (headers.has('range')) activeCounts.file_probes.push({
    request_url: url.toString(),
    redirect_to: response.status >= 300 && response.status < 400 ? response.headers.get('location') || '' : '',
    requested_host: url.hostname,
    status: response.status,
    content_type: (response.headers.get('content-type') || '').slice(0, 100),
    actual_filename: actualMkvFilename(response, url.toString()),
  });
  return response;
};
const source = createHdhub4uSource({ baseUrl, fetchImpl: trackedFetch });
const probes = [
  { label: 'Inception movie 2010', query: { type: 'movie', tmdbId: '27205' }, metadata: { title: 'Inception', originalTitle: 'Inception', year: '2010', imdbId: 'tt1375666' } },
  { label: 'Jawan movie 2023', query: { type: 'movie', tmdbId: '872906' }, metadata: { title: 'Jawan', originalTitle: 'जवान', year: '2023', imdbId: 'tt15354916' } },
  { label: 'RRR movie 2022', query: { type: 'movie', tmdbId: '579974' }, metadata: { title: 'RRR', originalTitle: 'RRR', year: '2022', imdbId: 'tt8178634' } },
  { label: 'Dangal movie 2016', query: { type: 'movie', tmdbId: '360814' }, metadata: { title: 'Dangal', originalTitle: 'Dangal', year: '2016', imdbId: 'tt5074352' } },
  { label: '3 Idiots movie 2009', query: { type: 'movie', tmdbId: '20453' }, metadata: { title: '3 Idiots', originalTitle: '3 Idiots', year: '2009', imdbId: 'tt1187043' } },
  { label: 'Shershaah movie 2021', query: { type: 'movie', tmdbId: '634649' }, metadata: { title: 'Shershaah', originalTitle: 'Shershaah', year: '2021', imdbId: 'tt10295212' } },
  { label: 'Mirzapur season 1 episode 1', query: { type: 'tv', tmdbId: '83100', season: 1, episode: 1 }, metadata: { title: 'Mirzapur', originalTitle: 'मिर्ज़ापुर', year: '2018', imdbId: 'tt6473300' } },
  { label: 'Game of Thrones season 1 episode 1', query: { type: 'tv', tmdbId: '1399', season: 1, episode: 1 }, metadata: { title: 'Game of Thrones', originalTitle: 'Game of Thrones', year: '2011', imdbId: 'tt0944947' } },
  { label: 'Panchayat season 1 episode 1', query: { type: 'tv', tmdbId: '124306', season: 1, episode: 1 }, metadata: { title: 'Panchayat', originalTitle: 'पंचायत', year: '2020', imdbId: 'tt12004706' } },
  { label: 'Farzi season 1 episode 1', query: { type: 'tv', tmdbId: '157239', season: 1, episode: 1 }, metadata: { title: 'Farzi', originalTitle: 'फर्जी', year: '2023', imdbId: 'tt15477488' } },
];
const results = [];
for (const probe of probes) {
  activeCounts = { phases: Object.create(null), file_probes: [] };
  activePhase = 'catalog_diagnostics';
  let docs = [];
  let searchError = '';
  if (base) {
    try {
      const searchQuery = probe.query.type === 'tv' ? `${probe.metadata.title} Season ${probe.query.season}` : probe.metadata.title;
      docs = await hdhub4uInternals.searchCatalog(searchQuery, base, trackedFetch);
    }
    catch (error) { searchError = error?.name || 'Error'; }
  }
  const catalog = docs.slice(0, 12).map((row) => {
    const checked = hdhub4uInternals.catalogMatch(row, probe.query, probe.metadata, base);
    const rawTitle = String(row.post_title || row.title || row.name || '').slice(0, 180);
    const year = /\b(?:19|20)\d{2}\b/.exec(rawTitle)?.[0] || String(row.year || row.release_year || row.releaseYear || '');
    const category = Array.isArray(row.category) ? row.category.join(' ') : String(row.category || row.categories || row.type || '');
    const permalink = String(row.permalink || row.link || row.url || '');
    let safeLink = null;
    try { safeLink = safePublicHttpsUrl(new URL(permalink, base).toString()); } catch { /* malformed catalog permalink */ }
    const coreTitle = hdhub4uInternals.releaseTitle(rawTitle);
    const normalized = normalizeTitle(coreTitle);
    const titleOk = [probe.metadata.title, probe.metadata.originalTitle].filter(Boolean).map(normalizeTitle).includes(normalized);
    const wantedYear = probe.metadata.year.match(/\b(?:19|20)\d{2}\b/)?.[0] || '';
    const yearOk = year === wantedYear;
    const seasonMatch = /\bseason\s*0*(\d{1,3})\b|\bs0*(\d{1,3})\b/i.exec(rawTitle);
    const seasonOk = probe.query.type === 'tv' && Boolean(seasonMatch) && Number(seasonMatch?.[1] || seasonMatch?.[2]) === probe.query.season;
    const exactSeriesId = probe.query.type === 'tv' && !year && Boolean(probe.metadata.imdbId) && String(row.imdb_id || row.imdbId || '').toLowerCase() === probe.metadata.imdbId.toLowerCase();
    const seasonMismatch = probe.query.type === 'tv' && Boolean(seasonMatch) && !seasonOk;
    const yearFallbackOk = probe.query.type === 'tv' && !year && (seasonOk || exactSeriesId);
    const identityOk = Boolean(rawTitle && titleOk && !seasonMismatch && (yearOk || yearFallbackOk));
    const pathHasTv = /\/(?:tv|series|web-series|season)\//i.test(safeLink?.pathname || '');
    const categoryHasTv = /\b(?:tv|series|season|episode|web series)\b/i.test(category) || pathHasTv;
    const typeOk = probe.query.type === 'tv' ? categoryHasTv : !categoryHasTv;
    const hostOk = Boolean(safeLink && safeLink.hostname.toLowerCase().split('.').includes('hdhub4u'));
    const rejected = [];
    if (!rawTitle) rejected.push('missing-title-field');
    else {
      if (!titleOk) rejected.push('title-mismatch');
      if (!yearOk && !yearFallbackOk) rejected.push('year-mismatch');
      if (seasonMismatch) rejected.push('season-mismatch');
    }
    if (!safeLink) rejected.push('unsafe-or-missing-permalink');
    else if (!hostOk) rejected.push('provider-host-mismatch');
    if (identityOk && hostOk && !typeOk) rejected.push('movie-vs-series-type-mismatch');
    return {
      title: rawTitle,
      year,
      category: category.slice(0, 100),
      host: safeLink?.hostname || '',
      type_ok: typeOk,
      title_ok: titleOk,
      year_ok: yearOk,
      season_ok: seasonOk,
      season_mismatch: seasonMismatch,
      identity_ok: identityOk,
      accepted_identity_type_year: Boolean(checked),
      rejected_reason: checked ? '' : rejected.join(',') || 'adapter-filter-mismatch',
      field_keys: Object.keys(row).slice(0, 24),
    };
  });
  let candidates = [];
  let resolveError = '';
  activePhase = 'source_resolve';
  try { candidates = await source.resolve(probe.query, probe.metadata, AbortSignal.timeout(45_000)); }
  catch (error) { resolveError = error?.name || 'Error'; }
  finally { activePhase = 'catalog_diagnostics'; }
  const candidateEvidence = candidates.slice(0, 8).map((candidate) => {
    const candidateUrl = safePublicHttpsUrl(candidate.downloadUrl);
    const matchingProbes = probesForCandidate(candidateUrl, activeCounts.file_probes);
    const actualNames = [...new Set(matchingProbes.map((item) => item.actual_filename).filter(Boolean))];
    const filenameIdentity = actualNames.some((filename) => {
      const stem = filename.replace(/\.mkv$/i, '');
      const normalizedTitle = hdhub4uInternals.releaseTitle(stem);
      if (probe.query.type === 'movie') {
        const year = /\b(?:19|20)\d{2}\b/.exec(stem)?.[0] || '';
        return hasExactIdentity(normalizedTitle, year, probe.query, probe.metadata);
      }
      const episode = hdhub4uInternals.parseEpisode(stem);
      const titleMatches = [probe.metadata.title, probe.metadata.originalTitle].filter(Boolean).map(normalizeTitle).includes(normalizeTitle(normalizedTitle));
      return titleMatches && episode?.season === probe.query.season && episode?.episode === probe.query.episode;
    });
    return {
      generated_label: String(candidate.name || '').slice(0, 220),
      quality: candidate.quality || '', language: candidate.language || '',
      host: candidateUrl?.hostname || '', actual_file_names: actualNames.slice(0, 3),
      filename_languages: [...new Set(actualNames.map(languageFromName).filter(Boolean))],
      language_verified_by_filename: Boolean(candidate.language && actualNames.some((filename) => normalizeTitle(languageFromName(filename)) === normalizeTitle(candidate.language))),
      range_responses: matchingProbes.slice(0, 3).map(({ status, content_type, actual_filename }) => ({ status, content_type, actual_filename })),
      release_filename_identity_verified: filenameIdentity,
    };
  });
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
    candidate_evidence: candidateEvidence,
    file_probes: activeCounts.file_probes.slice(0, 30).map(({ requested_host, status, content_type, actual_filename }) => ({ requested_host, status, content_type, actual_filename })),
    release_filename_identity_verified: candidateEvidence.some((item) => item.release_filename_identity_verified),
    catalog_diagnostics: catalog.slice(0, 5).map(({ title, year, category, host, type_ok, title_ok, year_ok, season_ok, season_mismatch, identity_ok, rejected_reason }) => ({ title, year, category, host, type_ok, title_ok, year_ok, season_ok, season_mismatch, identity_ok, rejected_reason })),
    request_phases: activeCounts.phases,
  });
}
const totalPhases = Object.create(null);
for (const row of results) for (const [phaseName, phase] of Object.entries(row.request_phases || {})) {
  const total = totalPhases[phaseName] ||= { requests: 0, statuses: {}, routes: {} };
  total.requests += phase.requests;
  for (const [status, count] of Object.entries(phase.statuses)) total.statuses[status] = (total.statuses[status] || 0) + count;
  for (const [route, count] of Object.entries(phase.routes)) total.routes[route] = (total.routes[route] || 0) + count;
}
const report = { provider: 'HDHub4u candidate (not registered)', base_host: base?.hostname || '', tested_at: new Date().toISOString(), request_summary: totalPhases, results };
if (process.env.DL_HDHUB4U_REPORT) await writeFile(process.env.DL_HDHUB4U_REPORT, `${JSON.stringify(report, null, 2)}\n`);
const summary = {
  provider: report.provider,
  base_host: report.base_host,
  phases: totalPhases,
  rows: results.map(({ title, type, season, episode, search_hits, accepted_catalog_matches, candidate_count, direct_mkv_bytes_verified, release_filename_identity_verified, search_error, resolve_error, candidate_hosts, candidate_evidence, file_probes, catalog_diagnostics, request_phases }) => ({ title, type, season, episode, search_hits, accepted_catalog_matches, candidate_count, direct_mkv_bytes_verified, release_filename_identity_verified, search_error, resolve_error, candidate_hosts, candidate_evidence: candidate_evidence.slice(0, 2), catalog_diagnostics: catalog_diagnostics.slice(0, 3), request_phases })),
};
console.log(JSON.stringify(summary, null, 2));
for (const row of summary.rows) {
  const message = JSON.stringify({ provider: report.provider, ...row }).replaceAll('%', '%25').replaceAll('\\r', '%0D').replaceAll('\\n', '%0A');
  console.log(`::notice title=HDHub4u title-stage evidence::${message}`);
}
