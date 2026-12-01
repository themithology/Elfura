import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  citadelCandidates,
  citadelCandidatesDetailed,
  createCitadelAdapter,
  parseCitadelRow,
} from '../../dist/backend/sources/citadel.js';
import { candidateEvidence, verifyAndFilterCandidatesDetailed } from '../../dist/backend/sources/liveness.js';

// Reuse the exact title spread from the Nxsha audit, adding the two Source 1
// titles that already have live byte-verification coverage.
const CASES = [
  { key: 'naruto-s1e1', type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
  { key: 'rrr', type: 'movie', tmdbId: '579974' },
  { key: 'kalki-2898-ad', type: 'movie', tmdbId: '801688' },
  { key: 'jawan', type: 'movie', tmdbId: '872906' },
  { key: 'baahubali-2', type: 'movie', tmdbId: '350312' },
  { key: 'pathaan', type: 'movie', tmdbId: '864692' },
  { key: 'mirzapur-s1e1', type: 'tv', tmdbId: '84105', season: 1, episode: 1 },
  { key: 'sacred-games-s1e1', type: 'tv', tmdbId: '79352', season: 1, episode: 1 },
  { key: 'fight-club', type: 'movie', tmdbId: '550' },
  { key: 'game-of-thrones-s1e1', type: 'tv', tmdbId: '1399', season: 1, episode: 1 },
];
const HASH_SECRET = process.env.ELFURA_SECRET || 'citadel-live-lane-audit-only';
const MAX_CAPTURE_BYTES = 2_000_000;

function fingerprint(url) {
  return crypto.createHmac('sha256', HASH_SECRET).update(url).digest('hex').slice(0, 12);
}
function safeText(value) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (!text) return undefined;
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/(signature|token|api[_-]?key|expires)=([^&\s"'<>]+)/gi, '$1=[redacted]')
    .replace(/[A-Za-z0-9+/_=-]{64,}/g, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 120);
}
function unknownLabelFields(row) {
  const fields = {};
  for (const [key, value] of Object.entries(row ?? {})) {
    if (!/(?:lang|audio|label|quality|dub|sub|track|name)/i.test(key)) continue;
    const text = safeText(value);
    if (text !== undefined) fields[key.slice(0, 40)] = text;
    if (Object.keys(fields).length >= 6) break;
  }
  return fields;
}
function conflictingLabelSamples(rows, now) {
  if (!Array.isArray(rows)) return [];
  const groups = new Map();
  for (let index = 0; index < rows.length; index++) {
    const parsed = parseCitadelRow(rows[index], index, now);
    if (!parsed) continue;
    const url = new URL(parsed.candidate.url);
    const key = `${url.origin}${url.pathname}`;
    const group = groups.get(key) ?? [];
    group.push({ lang: parsed.lang, fields: unknownLabelFields(rows[index]) });
    groups.set(key, group);
  }
  return [...groups.entries()]
    .filter(([, group]) => new Set(group.map(row => row.lang).filter(lang => lang !== 'und')).size > 1)
    .slice(0, 4)
    .map(([key, group]) => ({ fingerprint: fingerprint(key), claims: group.slice(0, 4) }));
}
async function captureJson(response) {
  if (!response.body) return { body: null, bytes: 0, truncated: false };
  const reader = response.clone().body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_CAPTURE_BYTES) {
        await reader.cancel().catch(() => {});
        return { body: null, bytes, truncated: true };
      }
      chunks.push(Buffer.from(value));
    }
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      return { body: JSON.parse(text), bytes, truncated: false };
    } catch {
      return { body: null, bytes, truncated: false };
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function runCase(sample) {
  const capture = { status: null, contentLength: null, body: null, bodyBytes: 0, truncated: false, error: null };
  const adapter = createCitadelAdapter({
    fetchImpl: async (input, init) => {
      try {
        const response = await globalThis.fetch(input, init);
        capture.status = response.status;
        const length = Number(response.headers.get('content-length'));
        capture.contentLength = Number.isFinite(length) && length > 0 ? length : null;
        if (response.ok) {
          const saved = await captureJson(response);
          capture.body = saved.body;
          capture.bodyBytes = saved.bytes;
          capture.truncated = saved.truncated;
        }
        return response;
      } catch (error) {
        capture.error = error instanceof Error ? error.name : 'Error';
        throw error;
      }
    },
  });
  const started = Date.now();
  const resolved = await adapter.resolve({ ...sample, signal: AbortSignal.timeout(10_000) });
  const measuredAt = Date.now();
  const detail = citadelCandidatesDetailed(capture.body, measuredAt);
  const rows = capture.body?.data?.sources;
  const conflictingSamples = conflictingLabelSamples(rows, measuredAt);
  const unknownCandidates = detail.candidates.filter(candidate => !candidate.claimedAudioLang);
  const unknownProbe = unknownCandidates.length
    ? await verifyAndFilterCandidatesDetailed(unknownCandidates, AbortSignal.timeout(4_500))
    : { candidates: [], probedAlive: new Set(), probedDead: new Set() };
  const measuredByUrl = new Map(unknownProbe.candidates.map(candidate => [candidate.url, candidate]));
  const unknownManifestEvidence = unknownCandidates.map(candidate => {
    const checked = measuredByUrl.get(candidate.url);
    const evidence = checked ? candidateEvidence(checked) : null;
    return {
      fingerprint: fingerprint(`${new URL(candidate.url).origin}${new URL(candidate.url).pathname}`),
      state: unknownProbe.probedAlive.has(candidate.url)
        ? 'alive'
        : unknownProbe.probedDead.has(candidate.url) ? 'confirmed-dead' : 'unverified',
      manifestKind: evidence?.manifestKind ?? null,
      languages: evidence?.discoveredAudioLangs ?? [],
    };
  });
  const unknownSamples = [];
  const seenSamples = new Set();
  if (Array.isArray(rows)) {
    for (let index = 0; index < rows.length && unknownSamples.length < 4; index++) {
      const parsed = parseCitadelRow(rows[index], index, measuredAt);
      if (!parsed || parsed.lang !== 'und') continue;
      const fields = unknownLabelFields(rows[index]);
      if (!Object.keys(fields).length) continue;
      const signature = JSON.stringify(fields);
      if (seenSamples.has(signature)) continue;
      seenSamples.add(signature);
      unknownSamples.push({ fingerprint: fingerprint(parsed.candidate.url), fields });
    }
  }
  const firstForty = Array.isArray(rows)
    ? citadelCandidates({ data: { ...capture.body.data, sources: rows.slice(0, 40) } }, measuredAt)
    : [];
  const firstFortyKeys = new Set(firstForty.map(candidate => candidate.key));
  const beyondForty = detail.candidates.filter(candidate => !firstFortyKeys.has(candidate.key));
  const complete = capture.status === 200 && !capture.truncated && detail.payloadValid &&
    resolved.candidates.length === detail.candidates.length;
  const summary = {
    title: sample.key,
    responseStatus: capture.status,
    responseError: capture.error,
    contentLength: capture.contentLength,
    capturedBytes: capture.bodyBytes,
    captureTruncated: capture.truncated,
    payloadValid: detail.payloadValid,
    apiRows: detail.rawRows,
    parsedSafeRows: detail.parsedRows,
    rejectedRows: detail.rejectedRows,
    uniqueCandidates: detail.candidates.length,
    adapterReturned: resolved.candidates.length,
    unlabelledSafeRows: detail.unlabelledRows,
    unknownLanguageCandidates: detail.unknownLanguageCandidates,
    conflictingLanguageRenditions: detail.conflictingLanguageRenditions,
    languages: detail.languages,
    rowsBeyondFormer40Cap: detail.rowsBeyondFormerCap,
    candidatesAddedBeyondFormer40Cap: beyondForty.length,
    unknownLabelSamples: unknownSamples,
    conflictingLabelSamples: conflictingSamples,
    unknownManifestEvidence,
    complete,
    elapsedMs: Date.now() - started,
  };
  console.log(`::notice title=CitadelAudit::${JSON.stringify(summary)}`);
  return summary;
}

const cases = [];
for (const sample of CASES) {
  try {
    cases.push(await runCase(sample));
  } catch (error) {
    const result = {
      title: sample.key,
      complete: false,
      error: error instanceof Error ? error.name : 'Error',
      reason: error instanceof Error ? error.message.slice(0, 180) : 'audit-failed',
    };
    cases.push(result);
    console.log(`::error title=CitadelAudit::${JSON.stringify(result)}`);
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  cases,
  complete: cases.length === CASES.length && cases.every(sample => sample.complete),
  summary: {
    cases: cases.length,
    completeCases: cases.filter(sample => sample.complete).length,
    apiRows: cases.reduce((sum, sample) => sum + (sample.apiRows ?? 0), 0),
    parsedSafeRows: cases.reduce((sum, sample) => sum + (sample.parsedSafeRows ?? 0), 0),
    uniqueCandidates: cases.reduce((sum, sample) => sum + (sample.uniqueCandidates ?? 0), 0),
    unknownLanguageCandidates: cases.reduce((sum, sample) => sum + (sample.unknownLanguageCandidates ?? 0), 0),
    unknownCandidatesWithManifestLanguages: cases.reduce((sum, sample) => sum + (sample.unknownManifestEvidence ?? []).filter(candidate => candidate.languages?.length).length, 0),
    candidatesAddedBeyondFormer40Cap: cases.reduce((sum, sample) => sum + (sample.candidatesAddedBeyondFormer40Cap ?? 0), 0),
  },
};
const output = process.env.CITADEL_AUDIT_OUTPUT;
if (output) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Citadel live row audit report written to ${output}`);
}
console.log(`CITADEL_AUDIT_SUMMARY ${JSON.stringify(report.summary)}`);
if (!report.complete) process.exitCode = 1;
