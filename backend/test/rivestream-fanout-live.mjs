#!/usr/bin/env node
/**
 * Source-1 v2 live before/after — runs the REAL adapter against the REAL
 * RiveStream API on GitHub Actions (sandbox cannot reach it).
 *
 * For each title: resolve once pinned to ['citadel'] (the legacy lane = BEFORE)
 * and once with the full fan-out (AFTER), then report candidate counts,
 * language claims, quality labels, host histogram, and latency for both.
 *
 * Output: batched ::notice lines (<=10, %0A-encoded — GitHub caps annotations
 * at ~10 per check-run, ~4KB each, and workflow commands are line-based).
 */
import fs from 'node:fs';
import { createCitadelAdapter } from '../../dist/backend/sources/citadel.js';

const TITLES = [
  { key: 'inception', type: 'movie', tmdbId: '807' },
  { key: 'breaking-bad-s1e1', type: 'tv', tmdbId: '1396', season: 1, episode: 1 },
  { key: 'fight-club', type: 'movie', tmdbId: '550' },
  { key: 'got-s1e1', type: 'tv', tmdbId: '1399', season: 1, episode: 1 },
];

function summarize(candidates) {
  const hosts = {};
  const langs = {};
  const qualities = {};
  for (const c of candidates) {
    let host = '?';
    try { host = new URL(c.url).hostname; } catch { /* keep ? */ }
    hosts[host] = (hosts[host] || 0) + 1;
    const lang = c.claimedAudioLang ?? (c.claimedAudioLangs ? c.claimedAudioLangs.join('+') : 'und');
    langs[lang] = (langs[lang] || 0) + 1;
    qualities[c.quality] = (qualities[c.quality] || 0) + 1;
  }
  return { count: candidates.length, hosts, langs, qualities };
}

async function resolveWith(adapterOptions, query) {
  const adapter = createCitadelAdapter(adapterOptions);
  const startedAt = Date.now();
  const resolved = await adapter.resolve({ ...query, signal: AbortSignal.timeout(9000) });
  return { elapsedMs: Date.now() - startedAt, ...summarize(resolved.candidates) };
}

const rows = [];
for (const title of TITLES) {
  try {
    const before = await resolveWith({ providers: ['citadel'] }, title);
    const after = await resolveWith({}, title);
    rows.push({ title: title.key, before, after });
    console.log(`::notice title=Fanout/${title.key}::${JSON.stringify({ title: title.key, before, after })}`);
  } catch (error) {
    const result = { title: title.key, error: String(error?.message || error).slice(0, 200) };
    rows.push(result);
    console.log(`::notice title=Fanout/${title.key}::${JSON.stringify(result)}`);
  }
}

const table = [
  '| title | before (citadel) | after (fan-out) | before ms | after ms | added langs | added hosts |',
  '|---|---|---|---|---|---|---|',
  ...rows.filter(row => !row.error).map(row => {
    const addedLangs = Object.keys(row.after.langs).filter(lang => !(lang in row.before.langs)).join(',') || '-';
    const addedHosts = Object.keys(row.after.hosts).filter(host => !(host in row.before.hosts)).join(',') || '-';
    return `| ${row.title} | ${row.before.count} | ${row.after.count} | ${row.before.elapsedMs} | ${row.after.elapsedMs} | ${addedLangs} | ${addedHosts} |`;
  }),
  ...rows.filter(row => row.error).map(row => `| ${row.title} | ERROR | ${row.error} | - | - | - | - |`),
].join('\n');
console.log('::notice title=FanoutTable::' + table.replace(/\n/g, '%0A'));
console.log('--- summary ---');
console.log('## Source-1 fan-out live before/after\n\n' + table);
const sm = process.env.GITHUB_STEP_SUMMARY;
if (sm) { try { fs.appendFileSync(sm, `## Source-1 fan-out live before/after\n\n${table}\n`); } catch { /* ignore */ } }

const failed = rows.some(row => row.error);
if (failed) process.exitCode = 1;
