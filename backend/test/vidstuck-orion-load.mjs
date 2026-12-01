import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  buildVidstuckEmbedUrl,
  buildVidstuckOrionUrl,
  buildVidstuckRequestHeaders,
  buildVidstuckTokenBody,
  decryptVidstuckLink,
  getVidstuckRateLimitEvidence,
  VIDSTUCK_ORIGIN,
} from './vidstuck-orion-protocol.mjs';

// Explicitly authorized, bounded ramp: request rates count all HTTP calls across
// both Orion endpoints (a token POST and a server GET make one complete flow).
export const VIDSTUCK_ORION_LOAD_PROFILE = Object.freeze([
  Object.freeze({ rps: 1, durationSec: 30 }),
  Object.freeze({ rps: 5, durationSec: 30 }),
  Object.freeze({ rps: 10, durationSec: 30 }),
]);
export const VIDSTUCK_ORION_LOAD_MAX_REQUESTS = 480;
export const VIDSTUCK_ORION_LOAD_MAX_CONCURRENCY = 10;
const MAX_JSON_BYTES = 256 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const LATENCY_STOP_MS = 10_000;

const SAMPLES = Object.freeze([
  Object.freeze({ type: 'movie', tmdbId: '27205', season: 0, episode: 0, title: 'Inception', year: '2010', date: '2010-01-01' }),
  Object.freeze({ type: 'tv', tmdbId: '1399', season: 1, episode: 1, title: 'Game of Thrones', year: '2011', date: '2011-01-01' }),
]);

function safeErrorName(error) {
  const name = error instanceof Error ? error.name : 'Error';
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : 'Error';
}

function unwrapData(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const data = payload.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) return data.data;
    return data;
  }
  return payload;
}

function apiMessageKind(payload) {
  const data = unwrapData(payload);
  const message = String(payload?.message ?? data.message ?? '').toLowerCase();
  if (!message) return '';
  if (/^(?:ok|success)$/.test(message)) return 'ok';
  if (/no content|not found/.test(message)) return 'no-content-or-not-found';
  if (/limit|restrict|blocked/.test(message)) return 'limited-or-restricted';
  if (/resource|stream/.test(message)) return 'resource-or-stream-message';
  return 'other-message';
}

async function boundedJson(response) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    if (!size) return null;
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
    catch { return null; }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(fraction * sorted.length) - 1);
  return Math.round(sorted[index]);
}

function validateProfile(profile, concurrency, maxRequests) {
  if (!Array.isArray(profile) || profile.length !== 3) throw new Error('invalid-load-profile');
  let budget = 0;
  let lastRate = 0;
  for (const phase of profile) {
    if (!Number.isInteger(phase?.rps) || phase.rps < 1 || phase.rps > 10 ||
        !Number.isInteger(phase?.durationSec) || phase.durationSec < 1 || phase.durationSec > 30 ||
        phase.rps < lastRate) throw new Error('invalid-load-profile');
    budget += phase.rps * phase.durationSec;
    lastRate = phase.rps;
  }
  if (budget > VIDSTUCK_ORION_LOAD_MAX_REQUESTS || budget > maxRequests ||
      !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > VIDSTUCK_ORION_LOAD_MAX_REQUESTS ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > VIDSTUCK_ORION_LOAD_MAX_CONCURRENCY) {
    throw new Error('load-profile-exceeds-authorized-cap');
  }
  return budget;
}

function abortableDelay(milliseconds, signal) {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function statusCountAdd(target, status) {
  const key = String(status);
  target[key] = (target[key] || 0) + 1;
}

/**
 * Run the fixed, bounded Orion ramp. `fetchImpl` is injectable only so tests can
 * map the fixed VidStuck URLs to a local mock; the CLI always uses global fetch
 * and the fixed VIDSTUCK_ORIGIN constant.
 */
export async function runVidstuckOrionLoadTest({
  profile = VIDSTUCK_ORION_LOAD_PROFILE,
  concurrency = VIDSTUCK_ORION_LOAD_MAX_CONCURRENCY,
  maxRequests = VIDSTUCK_ORION_LOAD_MAX_REQUESTS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (fetchImpl === globalThis.fetch &&
      (process.env.GITHUB_ACTIONS !== 'true' || process.env.VIDSTUCK_ORION_LOAD_AUTHORIZED !== 'true')) {
    throw new Error('manual-authorized-github-actions-run-required');
  }
  const profileBudgetRequests = validateProfile(profile, concurrency, maxRequests);
  if (typeof fetchImpl !== 'function' || !Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 30_000) {
    throw new Error('invalid-load-test-runtime');
  }

  const startedAt = new Date().toISOString();
  const overallStarted = performance.now();
  const globalAbortController = new AbortController();
  let stopReason = '';
  let inFlight = 0;
  let flowIndex = 0;
  const latencies = [];
  const report = {
    kind: 'vidstuck-orion-authorized-load-test',
    targetOrigin: VIDSTUCK_ORIGIN,
    requestRateUnit: 'total HTTP requests per second across token and Orion endpoints',
    profile: profile.map(({ rps, durationSec }) => ({ rps, durationSec })),
    profileBudgetRequests,
    maxRequests,
    concurrencyLimit: concurrency,
    requestTimeoutMs,
    stopPolicy: {
      onFirst429: true,
      onApiLimitMessage: true,
      max5xxFraction: 0.05,
      maxP95LatencyMs: LATENCY_STOP_MS,
      retries: 0,
      mediaUrlFetches: 0,
    },
    startedAt,
    finishedAt: '',
    elapsedMs: 0,
    stopReason: '',
    requestsStarted: 0,
    responsesCompleted: 0,
    rateLimitedResponses: 0,
    maxObservedConcurrency: 0,
    p50LatencyMs: null,
    p95LatencyMs: null,
    statusCounts: {},
    endpoints: {
      andromeda: { attempted: 0, completed: 0, rateLimited: 0, statusCounts: {} },
      orion: { attempted: 0, completed: 0, rateLimited: 0, statusCounts: {} },
    },
    phases: [],
    responses: [],
    error: '',
  };

  function stop(reason) {
    if (stopReason) return;
    stopReason = reason;
    globalAbortController.abort();
  }

  function shouldStopForResponse(record) {
    if (record.status === 429) return 'http-429';
    if (record.rateLimit.limited) return 'api-limit-message';
    const fiveXx = report.responses.filter((item) => item.status >= 500 && item.status <= 599).length;
    if (report.responses.length && fiveXx / report.responses.length > 0.05) return 'five-x-x-rate-over-5-percent';
    if (record.status >= 400 && record.status < 500) return 'http-client-error';
    if (record.status >= 300 && record.status < 400) return 'unexpected-redirect';
    if (percentile(latencies, 0.95) > LATENCY_STOP_MS) return 'p95-latency-over-10-seconds';
    return '';
  }

  async function performRequest({ phaseReport, phaseState, route, url, method, headers, body }) {
    const slot = await phaseState.acquire();
    if (!slot || stopReason) return { started: false, status: 0, json: null };
    if (report.requestsStarted >= maxRequests) {
      stop('request-cap-reached');
      return { started: false, status: 0, json: null };
    }

    report.requestsStarted++;
    phaseReport.requestsStarted++;
    const endpoint = report.endpoints[route];
    endpoint.attempted++;
    inFlight++;
    report.maxObservedConcurrency = Math.max(report.maxObservedConcurrency, inFlight);
    const started = performance.now();
    let status = 0;
    let json = null;
    let error = '';
    let headersReceived = new Headers();
    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'manual',
        signal: AbortSignal.any([
          globalAbortController.signal,
          AbortSignal.timeout(requestTimeoutMs),
        ]),
      });
      status = response.status;
      headersReceived = response.headers;
      json = await boundedJson(response);
      if (!response.ok && !json) await response.body?.cancel().catch(() => {});
    } catch (caught) {
      error = safeErrorName(caught);
    }
    const durationMs = Math.round(performance.now() - started);
    inFlight--;

    const messageKind = apiMessageKind(json);
    const rateLimit = getVidstuckRateLimitEvidence(headersReceived, status, messageKind);
    const record = {
      phaseRps: phaseReport.rps,
      route,
      status,
      durationMs,
      apiCode: Number.isFinite(Number(json?.code)) ? Number(json.code) : null,
      apiMessageKind: messageKind,
      rateLimit,
      linkCount: null,
      decryptedLinkCount: null,
      error,
    };
    if (route === 'orion' && json) {
      const links = Array.isArray(unwrapData(json).links) ? unwrapData(json).links : [];
      record.linkCount = links.length;
      record.decryptedLinkCount = links.slice(0, 8).filter((item) =>
        typeof item?.link === 'string' && Boolean(decryptVidstuckLink(item.link))).length;
    }

    report.responses.push(record);
    statusCountAdd(report.statusCounts, status);
    statusCountAdd(endpoint.statusCounts, status);
    if (status > 0) {
      report.responsesCompleted++;
      phaseReport.responsesCompleted++;
      endpoint.completed++;
      latencies.push(durationMs);
    }
    if (error && !report.error) report.error = error;
    if (rateLimit.limited) {
      report.rateLimitedResponses++;
      endpoint.rateLimited++;
    }

    const reason = error
      ? (globalAbortController.signal.aborted ? '' : 'network-error')
      : shouldStopForResponse(record);
    if (reason) stop(reason);
    return { started: true, status, json, error };
  }

  async function runPhase(phase, phaseIndex) {
    const phaseReport = {
      index: phaseIndex,
      rps: phase.rps,
      durationSec: phase.durationSec,
      requestsStarted: 0,
      responsesCompleted: 0,
      wallDurationMs: 0,
    };
    report.phases.push(phaseReport);
    const phaseState = createPhaseGate(phase, globalAbortController.signal);
    async function worker() {
      while (!stopReason) {
        const sample = SAMPLES[(flowIndex++) % SAMPLES.length];
        const embedUrl = buildVidstuckEmbedUrl(sample);
        const headers = buildVidstuckRequestHeaders(embedUrl);
        const tokenResponse = await performRequest({
          phaseReport,
          phaseState,
          route: 'andromeda',
          url: `${VIDSTUCK_ORIGIN}/backend/andromeda`,
          method: 'POST',
          headers,
          body: JSON.stringify(buildVidstuckTokenBody({
            tmdbId: sample.tmdbId,
            type: sample.type,
            path: 'orion',
            season: sample.season,
            episode: sample.episode,
          })),
        });
        if (!tokenResponse.started || stopReason) return;
        if (tokenResponse.error) return;
        if (tokenResponse.status < 200 || tokenResponse.status >= 300) continue;

        const tokenData = unwrapData(tokenResponse.json);
        const token = typeof tokenData.token === 'string' && tokenData.token.length <= 4096
          ? tokenData.token : '';
        const ts = String(tokenData.ts ?? '');
        if (!token || !/^\d{1,13}$/.test(ts)) {
          stop('token-unavailable');
          return;
        }

        const serverUrl = buildVidstuckOrionUrl({
          tmdbId: sample.tmdbId,
          type: sample.type,
          season: sample.season,
          episode: sample.episode,
          title: sample.title,
          year: sample.year,
          date: sample.date,
          token,
          ts,
        });
        const serverResponse = await performRequest({
          phaseReport,
          phaseState,
          route: 'orion',
          url: serverUrl,
          method: 'GET',
          headers,
        });
        if (!serverResponse.started || stopReason) return;
      }
    }

    const phaseStarted = performance.now();
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    phaseReport.wallDurationMs = Math.round(performance.now() - phaseStarted);
  }

  function createPhaseGate(phase, signal) {
    const started = performance.now();
    const deadline = started + phase.durationSec * 1000;
    const interval = 1000 / phase.rps;
    let nextStart = started;
    return {
      async acquire() {
        if (stopReason || signal.aborted) return false;
        const scheduled = Math.max(performance.now(), nextStart);
        nextStart = scheduled + interval;
        if (scheduled >= deadline) return false;
        try { await abortableDelay(scheduled - performance.now(), signal); }
        catch { return false; }
        return !stopReason && !signal.aborted && performance.now() < deadline;
      },
    };
  }

  for (let index = 0; index < profile.length && !stopReason; index++) {
    await runPhase(profile[index], index + 1);
  }

  report.stopReason = stopReason || 'profile-complete';
  report.finishedAt = new Date().toISOString();
  report.elapsedMs = Math.round(performance.now() - overallStarted);
  report.p50LatencyMs = percentile(latencies, 0.50);
  report.p95LatencyMs = percentile(latencies, 0.95);
  return report;
}

async function writeReport(report) {
  const directory = process.env.RUNNER_TEMP || os.tmpdir();
  const runId = String(process.env.GITHUB_RUN_ID || Date.now()).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40);
  const reportPath = path.join(directory, `vidstuck-orion-load-${runId}.json`);
  await mkdir(directory, { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return reportPath;
}

async function appendJobSummary(report) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const rows = [
    '# VidStuck Orion bounded load test',
    '',
    `- Target: ${report.targetOrigin}`,
    `- Profile: ${report.profile.map((phase) => `${phase.rps} RPS × ${phase.durationSec}s`).join(' → ')}`,
    `- Requests: ${report.requestsStarted}/${report.profileBudgetRequests}; concurrency cap ${report.concurrencyLimit}, observed ${report.maxObservedConcurrency}`,
    `- Stop reason: ${report.stopReason}`,
    `- Rate-limited responses: ${report.rateLimitedResponses}`,
    `- p50/p95 latency: ${report.p50LatencyMs ?? 'n/a'} ms / ${report.p95LatencyMs ?? 'n/a'} ms`,
    '',
    'Token values, request URLs, and returned stream links are not included.',
  ];
  await appendFile(summaryPath, `${rows.join('\n')}\n`);
}

async function main() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.VIDSTUCK_ORION_LOAD_AUTHORIZED !== 'true') {
    throw new Error('manual-authorized-github-actions-run-required');
  }
  const report = await runVidstuckOrionLoadTest();
  const reportPath = await writeReport(report);
  await appendJobSummary(report);
  console.log(
    `[vidstuck-orion-load] requests=${report.requestsStarted}/${report.profileBudgetRequests} ` +
    `concurrency=${report.maxObservedConcurrency}/${report.concurrencyLimit} stop=${report.stopReason} ` +
    `rate-limited=${report.rateLimitedResponses} p95=${report.p95LatencyMs ?? 'na'}ms artifact=${path.basename(reportPath)}`,
  );
  if (!['profile-complete', 'http-429', 'api-limit-message'].includes(report.stopReason)) process.exitCode = 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) {
  main().catch((error) => {
    console.error(`[vidstuck-orion-load] stopped: ${safeErrorName(error)}`);
    process.exitCode = 1;
  });
}
