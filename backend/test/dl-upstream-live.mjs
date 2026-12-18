import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createFourKHdHubSource } from '../../dist/backend/dl/providers/fourkhdhub.js';
import { createDramachiSource } from '../../dist/backend/dl/providers/dramachi.js';
import { createHdhub4uSource } from '../../dist/backend/dl/providers/hdhub4u.js';
import { createMoviesDriveSource } from '../../dist/backend/dl/providers/moviesdrive.js';
import { safePublicHttpsUrl } from '../../dist/backend/dl/helpers.js';

const sourceFactories = [
  ['4KHDHub', () => createFourKHdHubSource()],
  ['Dramachi', () => createDramachiSource()],
  ['MoviesDrive', () => createMoviesDriveSource()],
  ['HDHub4u', () => createHdhub4uSource()],
];
const cases = [
  { label: 'Inception · English · 2010', expectedLanguage: 'English', query: { type: 'movie', tmdbId: '27205' }, metadata: { title: 'Inception', originalTitle: 'Inception', year: '2010', imdbId: 'tt1375666' } },
  { label: 'Jawan · Hindi · 2023', expectedLanguage: 'Hindi', query: { type: 'movie', tmdbId: '872906' }, metadata: { title: 'Jawan', originalTitle: 'जवान', year: '2023', imdbId: 'tt15354916' } },
  { label: 'RRR · Telugu · 2022', expectedLanguage: 'Telugu', query: { type: 'movie', tmdbId: '579974' }, metadata: { title: 'RRR', originalTitle: 'RRR', year: '2022', imdbId: 'tt8178634' } },
  { label: 'Ponniyin Selvan: Part I · Tamil · 2022', expectedLanguage: 'Tamil', query: { type: 'movie', tmdbId: '852046' }, metadata: { title: 'Ponniyin Selvan: Part I', originalTitle: 'பொன்னியின் செல்வன்: பாகம் 1', year: '2022', imdbId: 'tt10701074' } },
  { label: 'K.G.F: Chapter 2 · Kannada · 2022', expectedLanguage: 'Kannada', query: { type: 'movie', tmdbId: '587682' }, metadata: { title: 'K.G.F: Chapter 2', originalTitle: 'ಕೆ.ಜಿ.ಎಫ್: Chapter 2', year: '2022', imdbId: 'tt10698680' } },
  { label: 'Premam · Malayalam · 2015', expectedLanguage: 'Malayalam', query: { type: 'movie', tmdbId: '34712' }, metadata: { title: 'Premam', originalTitle: 'പ്രേമം', year: '2015', imdbId: 'tt4679210' } },
  { label: 'Parasite · Korean · 2019', expectedLanguage: 'Korean', query: { type: 'movie', tmdbId: '496243' }, metadata: { title: 'Parasite', originalTitle: '기생충', year: '2019', imdbId: 'tt6751668' } },
  { label: 'Game of Thrones S01E01 · English', expectedLanguage: 'English', query: { type: 'tv', tmdbId: '1399', season: 1, episode: 1 }, metadata: { title: 'Game of Thrones', originalTitle: 'Game of Thrones', year: '2011', imdbId: 'tt0944947' } },
  { label: 'One Piece S01E01 · Japanese', expectedLanguage: 'Japanese', query: { type: 'tv', tmdbId: '37854', season: 1, episode: 1 }, metadata: { title: 'One Piece', originalTitle: 'ワンピース', year: '1999', imdbId: 'tt0388629' } },
  { label: 'Mirzapur S01E01 · Hindi', expectedLanguage: 'Hindi', query: { type: 'tv', tmdbId: '83100', season: 1, episode: 1 }, metadata: { title: 'Mirzapur', originalTitle: 'मिर्ज़ापुर', year: '2018', imdbId: 'tt6473300' } },
];

async function verifyMkv(candidate) {
  const original = safePublicHttpsUrl(candidate.downloadUrl);
  if (!original || !/\.mkv$/i.test(candidate.name)) return { verified: false, result: 'candidate_rejected' };
  let response;
  try {
    response = await fetch(original, {
      method: 'GET',
      headers: { Range: 'bytes=0-3', 'user-agent': 'Mozilla/5.0 (compatible; ElfuraDLQualification/1.0)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(9000),
    });
    const finalUrl = safePublicHttpsUrl(response.url);
    if (!finalUrl || (response.status !== 200 && response.status !== 206)) {
      await response.body?.cancel().catch(() => {});
      return { verified: false, result: 'http_rejected', status: response.status, finalHost: finalUrl?.hostname || '' };
    }
    if (response.status === 206 && !/^bytes\s+0-\d+\//i.test(response.headers.get('content-range') || '')) {
      await response.body?.cancel().catch(() => {});
      return { verified: false, result: 'unexpected_range', status: response.status, finalHost: finalUrl.hostname };
    }
    const reader = response.body?.getReader();
    if (!reader) return { verified: false, result: 'empty_body', status: response.status, finalHost: finalUrl.hostname };
    const chunks = [];
    let length = 0;
    try {
      while (length < 4) {
        const { done, value } = await reader.read();
        if (done) break;
        const take = value.subarray(0, 4 - length);
        chunks.push(take);
        length += take.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const prefix = Buffer.concat(chunks).subarray(0, 4);
    const ebmlHeader = prefix.length === 4 && prefix.equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    return {
      verified: ebmlHeader,
      result: ebmlHeader ? 'mkv_ebml_header_confirmed' : 'not_mkv_bytes',
      status: response.status,
      finalHost: finalUrl.hostname,
      bytesRead: prefix.length,
      ebmlHeader,
    };
  } catch (error) {
    await response?.body?.cancel().catch(() => {});
    return { verified: false, result: 'fetch_failed', error: error instanceof Error ? error.name : 'Error' };
  }
}

const results = [];
for (const [sourceName, make] of sourceFactories) {
  const source = make();
  for (const sample of cases) {
    try {
      const candidates = await Promise.race([
        source.resolve(sample.query, sample.metadata),
        new Promise((_, reject) => setTimeout(() => reject(new Error('provider probe timeout')), 25_000)),
      ]);
      assert.ok(Array.isArray(candidates));
      const checked = [];
      for (const candidate of candidates.slice(0, 4)) {
        checked.push({ candidate, verification: await verifyMkv(candidate) });
      }
      results.push({
        source: sourceName,
        title: sample.label,
        expected_language: sample.expectedLanguage,
        type: sample.query.type,
        tmdb_id: sample.query.tmdbId,
        season: sample.query.season,
        episode: sample.query.episode,
        result: checked.some((row) => row.verification.verified)
          ? 'verified_direct_mkv'
          : candidates.length ? 'candidates_failed_file_verification' : 'no_usable_mkv',
        candidate_count: candidates.length,
        checked_candidates: checked.map(({ candidate, verification }) => ({
          name: candidate.name,
          quality: candidate.quality,
          size: candidate.size,
          language: candidate.language,
          providerHost: safePublicHttpsUrl(candidate.downloadUrl)?.hostname || '',
          verification,
        })),
      });
    } catch (error) {
      results.push({
        source: sourceName,
        title: sample.label,
        expected_language: sample.expectedLanguage,
        type: sample.query.type,
        tmdb_id: sample.query.tmdbId,
        season: sample.query.season,
        episode: sample.query.episode,
        result: 'upstream_unavailable',
        candidate_count: 0,
        error: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
      });
    }
  }
}

const report = {
  tested_at: new Date().toISOString(),
  evidence: 'live upstream lookups; direct candidate verification reads at most four bytes and records only sanitized metadata',
  verified_direct_mkv_count: results.reduce((sum, row) => sum + (row.checked_candidates || []).filter((candidate) => candidate.verification.verified).length, 0),
  verified_provider_count: new Set(results.filter((row) => row.result === 'verified_direct_mkv').map((row) => row.source)).size,
  title_case_count: cases.length,
  results,
};
console.log(JSON.stringify(report, null, 2));
if (process.env.RUNNER_TEMP) {
  const runId = (process.env.GITHUB_RUN_ID || 'local').replace(/[^A-Za-z0-9_-]/g, '');
  await writeFile(path.join(process.env.RUNNER_TEMP, `dl-upstream-qualification-${runId}.json`), `${JSON.stringify(report, null, 2)}\n`);
}
if (process.env.DL_LIVE_REQUIRE_VERIFIED_MKV === '1' && report.verified_direct_mkv_count === 0) {
  console.error('No direct MKV candidate passed upstream HTTP and EBML-signature verification.');
  process.exitCode = 1;
}
const minimumProviders = Number.parseInt(process.env.DL_LIVE_MIN_VERIFIED_PROVIDERS || '0', 10);
if (Number.isInteger(minimumProviders) && minimumProviders > report.verified_provider_count) {
  console.error(`Only ${report.verified_provider_count} providers have verified direct MKV bytes across the title matrix; required minimum: ${minimumProviders}.`);
  process.exitCode = 1;
}
