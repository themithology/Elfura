import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const token = process.env.GITHUB_TOKEN || '';
if (!token) throw new Error('GITHUB_TOKEN is required for bounded GitHub research');
const api = 'https://api.github.com';
const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'Elfura-DL-provider-research' };
const queries = [
  'movie download scraper', 'direct movie download links scraper', 'movie downloader provider',
  'movie download API scraper language:TypeScript', 'movie download API scraper language:Python',
  'movie download API scraper language:Kotlin', 'movie download API scraper language:Rust',
  'MovieHub4u provider scraper', 'MovieHub4u download extractor', 'MovieHub4u API provider',
  'V-Cloud extractor VegaMovies', 'V-Cloud direct MKV resolver', 'HubCloud download resolver provider',
  'movie provider getStreams scraper', 'Stremio movie download provider', 'CloudStream movie download provider',
  'movie site scraper direct links', 'movie download source extractor', 'multilingual movie scraper provider',
  'hdhub4u scraper', '4khdhub scraper', 'vegamovies scraper', 'vegamovies scraper language:JavaScript',
  'ssrmovies scraper', 'moviesdrive scraper', 'moviesmod direct download', 'bollyflix direct download',
  'mkvcinemas scraper', 'katmoviehd scraper', 'desiremovies scraper', 'filmyzilla download scraper',
  'moviezwap direct download scraper', 'hubcloud download resolver', 'direct mkv download scraper',
  'TamilMV scraper movie download', 'TamilBlasters scraper download', 'Movierulz scraper download',
  '1tamilmv scraper language:JavaScript', 'BollyFlix scraper language:JavaScript',
  'Hindi dubbed movie download provider', 'Tamil Telugu movie download provider',
  'Korean movie download scraper', 'Japanese movie download scraper',
  'movie download episode season scraper', 'direct movie mkv provider',
  'free movie download scraper GitHub', 'movie downloader multilingual language:JavaScript',
  'movie download resolver language:Python', 'movie site extractor language:Kotlin',
  'HDHub4u MoviesDrive SSRMovies VegaMovies provider', 'movie download API TMDB scraper',
];
const failures = [];
async function github(url) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`GitHub API ${response.status}`);
  return response.json();
}
function encodedQuery(query) { return encodeURIComponent(query); }
function countHits(text, expressions) {
  const lower = text.toLowerCase();
  return expressions.filter((word) => lower.includes(word)).length;
}
const codeQueries = [
  '"hubcloud" "getStreams" language:JavaScript',
  '"driveleech" "getStreams" language:JavaScript',
  '"mkv" "movie download" language:Python',
  '"MoviesDrive" "Episode" language:Kotlin',
  '"moviesmod.fi" language:Kotlin',
  '"thenaukriadda" language:Kotlin',
  '"pixeldrain" "movie" language:JavaScript',
  '"originalTitle" "hubcloud" language:JavaScript',
  '"VCloud" "atob" language:Kotlin',
  '"MovieHub4u" "download" language:JavaScript',
  '"search.pingora.fyi" "post_title" language:JavaScript',
];
const fileSignals = ['.mkv', 'matroska', 'pixeldrain', 'hubcloud', 'hubdrive', 'gofile', 'download', 'drive.google', 'mega.nz', 'streamtape'];
const multilingualSignals = ['hindi', 'tamil', 'telugu', 'malayalam', 'kannada', 'bengali', 'punjabi', 'marathi', 'urdu', 'english', 'japanese', 'korean', 'spanish', 'french', 'arabic', 'thai', 'vietnamese', 'indonesian', 'turkish', 'chinese', 'portuguese', 'russian'];
const titleSignals = ['tmdb', 'imdb', 'release year', 'season', 'episode', 'original title', 'search title'];
const found = new Map();
const curatedRepos = [
  'SA7ANI/cb-providers', 'Shreesh-o/nuvio-in', 'sezkc16/TojiX',
  'Inside4ndroid/TMDB-Embed-API', 'kartik01001/ad-skid',
  'mesamirh/MovieBox-Tui', 'ManmeetSingh122/4khdhub-scraper',
  'jatt-bot/OTT-Poster-Scraper', 'Useid7009/vegamovies-cloudstream-repo',
  'ueer5575/movies', 'xrce/mls', 'sagarsaha03/scraper4khdhub',
  'jamesbondmi6007x-sudo/4khdhub-stremio-scraper', 'arvind88765/moviezwap-scraper',
  'omendrasingh806-afk/hdhub4u-scraper', 'Prashant825567/hdhub4u-scraper',
  'IamJayDeep/hdhub4u-WebScraper', 'Tahasaifee/vegamovies-scraper',
  'ManmeetSingh122/4khdhub-scraper', 'aravjha708-cmyk/moviehub4u',
  '066rakesh/moviehub4u', 'TheBeastLT/CloudstreamPlugins',
  'Hexated/Hexated', 'Stormunblessed/TVBox', 'n3r0us/flixquest',
  'streamblitz/streamblitz', 'rhenwinch/awesome-stremio',
];
for (const fullName of curatedRepos) {
  try {
    const repo = await github(`${api}/repos/${fullName}`);
    if (repo.full_name && !repo.archived && !repo.disabled) found.set(repo.full_name, {
      full_name: repo.full_name, html_url: repo.html_url,
      description: String(repo.description || '').slice(0, 240), default_branch: repo.default_branch,
      stars: repo.stargazers_count, pushed_at: repo.pushed_at, license: repo.license?.spdx_id || null,
      queries: ['curated independent source/provider lead'],
    });
  } catch (error) { failures.push({ stage: 'curated-repository', repo: fullName, error: error.message }); }
}
for (const query of queries) {
  try {
    const data = await github(`${api}/search/repositories?q=${encodedQuery(query)}&per_page=30&sort=updated`);
    for (const repo of data.items || []) {
      if (!repo.full_name || repo.archived || repo.disabled || repo.fork) continue;
      const previous = found.get(repo.full_name);
      if (previous) { previous.queries.push(query); continue; }
      found.set(repo.full_name, {
        full_name: repo.full_name,
        html_url: repo.html_url,
        description: String(repo.description || '').slice(0, 240),
        default_branch: repo.default_branch,
        stars: repo.stargazers_count,
        pushed_at: repo.pushed_at,
        license: repo.license?.spdx_id || null,
        queries: [query],
      });
    }
  } catch (error) { failures.push({ stage: 'repository-search', query, error: error.message }); }
}
for (const query of codeQueries) {
  try {
    const data = await github(`${api}/search/code?q=${encodedQuery(query)}&per_page=30`);
    for (const item of data.items || []) {
      const repo = item.repository;
      if (!repo?.full_name || repo.archived || repo.disabled) continue;
      let candidate = found.get(repo.full_name);
      if (!candidate) {
        candidate = {
          full_name: repo.full_name, html_url: repo.html_url,
          description: String(repo.description || '').slice(0, 240),
          default_branch: repo.default_branch, stars: repo.stargazers_count || 0,
          pushed_at: repo.pushed_at, license: repo.license?.spdx_id || null,
          queries: ['GitHub code search'],
        };
        found.set(repo.full_name, candidate);
      }
      candidate.code_search_paths ||= [];
      if (typeof item.path === 'string' && !candidate.code_search_paths.includes(item.path)) candidate.code_search_paths.push(item.path);
    }
  } catch (error) { failures.push({ stage: 'code-search', query, error: error.message }); }
}
const candidates = [...found.values()].sort((a, b) => b.stars - a.stars || String(b.pushed_at).localeCompare(String(a.pushed_at))).slice(0, 60);
for (const repo of candidates) {
  try {
    const tree = await github(`${api}/repos/${repo.full_name}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`);
    const paths = (tree.tree || []).filter((entry) => entry.type === 'blob' && /\.(?:js|cjs|mjs|ts|py|kt|rs|go|java)$/i.test(entry.path) && /(provider|scrap|extract|download|movie|film|source|resolver)/i.test(entry.path)).sort((a, b) => { const score = (p) => (/(provider|extract|download|scrap)/i.test(p) ? 4 : 0) + (/(movie|film|source|resolver)/i.test(p) ? 2 : 0); return score(b.path) - score(a.path) || a.path.localeCompare(b.path); });
    repo.code_paths = paths.slice(0, 60).map((entry) => entry.path);
    repo.code_scan = { scanned_files: 0, file_delivery_signal_count: 0, multilingual_signal_count: 0, title_identity_signal_count: 0, language_hits: [], file_hits: [], identity_hits: [] };
    const treePaths = new Set(paths.map((entry) => entry.path));
    const codePathEntries = (repo.code_search_paths || []).filter((candidatePath) => treePaths.has(candidatePath)).map((candidatePath) => paths.find((entry) => entry.path === candidatePath)).filter(Boolean);
    const selected = [...new Map([...codePathEntries, ...paths].map((entry) => [entry.path, entry])).values()].slice(0, 6);
    const texts = [];
    for (const entry of selected) {
      try {
        const blob = await github(`${api}/repos/${repo.full_name}/git/blobs/${entry.sha}`);
        if (blob.encoding !== 'base64' || !blob.content) continue;
        const text = Buffer.from(blob.content.replace(/\n/g, ''), 'base64').toString('utf8').slice(0, 180_000);
        texts.push(text);
        repo.code_scan.scanned_files++;
      } catch (error) { failures.push({ stage: 'blob-fetch', repo: repo.full_name, path: entry.path, error: error.message }); }
    }
    const sourceText = texts.join('\n');
    const combined = sourceText.toLowerCase();
    const domains = [...new Set([...sourceText.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((match) => match[1].toLowerCase()).filter((host) => host.includes('.')))].slice(0, 30);
    const fileHits = fileSignals.filter((word) => combined.includes(word));
    const languageHits = multilingualSignals.filter((word) => combined.includes(word));
    const identityHits = titleSignals.filter((word) => combined.includes(word));
    Object.assign(repo.code_scan, {
      file_delivery_signal_count: fileHits.length,
      multilingual_signal_count: languageHits.length,
      title_identity_signal_count: identityHits.length,
      file_hits: fileHits,
      language_hits: languageHits,
      identity_hits: identityHits,
      domains,
      tree_truncated: Boolean(tree.truncated),
    });
  } catch (error) { failures.push({ stage: 'repository-tree', repo: repo.full_name, error: error.message }); }
}
candidates.sort((a, b) => {
  const score = (x) => (x.code_scan?.file_delivery_signal_count || 0) * 5 + (x.code_scan?.multilingual_signal_count || 0) * 3 + (x.code_scan?.title_identity_signal_count || 0) * 3 + Math.log10((x.stars || 0) + 1);
  return score(b) - score(a);
});
const report = {
  generated_at: new Date().toISOString(),
  scope: 'GitHub repository and pinned-tree discovery only; no upstream source code executed and no provider is marked live-verified by static indicators.',
  search_query_count: queries.length,
  code_search_query_count: codeQueries.length,
  unique_repositories_considered: found.size,
  repositories_static_scanned: candidates.length,
  top_candidates: candidates,
  failures,
};
const out = process.env.DL_DISCOVERY_REPORT || path.join(process.env.RUNNER_TEMP || '.', 'dl-github-provider-discovery.json');
await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
const summary = [
  '# GitHub download-provider discovery', '',
  `Queries: ${queries.length}; unique repositories: ${found.size}; statically scanned: ${candidates.length}.`,
  '',
  'Static repository indicators are research leads, not evidence of working downloads. Providers require live title resolution and direct MKV-byte verification before integration.',
  '',
  '| Repository | Stars | License | File cues | Language cues | Title/episode cues | Updated |',
  '|---|---:|---|---:|---:|---:|---|',
  ...candidates.slice(0, 30).map((repo) => `| [${repo.full_name}](${repo.html_url}) | ${repo.stars} | ${repo.license || 'unknown'} | ${repo.code_scan?.file_hits?.join(', ') || '—'} | ${repo.code_scan?.language_hits?.join(', ') || '—'} | ${repo.code_scan?.identity_hits?.join(', ') || '—'} | ${repo.pushed_at?.slice(0, 10) || '—'} |`),
].join('\n') + '\n';
if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, summary);
const publicTop = candidates.slice(0, 60).map(({ full_name, html_url, stars, license, code_scan, code_paths }) => ({ full_name, html_url, stars, license, file_hits: code_scan?.file_hits || [], language_hits: code_scan?.language_hits || [], title_hits: code_scan?.identity_hits || [], domains: code_scan?.domains || [], sample_paths: (code_paths || []).slice(0, 12) }));
const summaryPayload = { repository_queries: queries.length, code_queries: codeQueries.length, unique_repositories_considered: found.size, repositories_static_scanned: candidates.length, top_candidates: publicTop, failure_count: failures.length };
console.log(JSON.stringify(summaryPayload, null, 2));
for (const item of publicTop) {
  const body = JSON.stringify(item).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.log(`::warning title=GitHub lead ${item.full_name}::${body}`);
}
