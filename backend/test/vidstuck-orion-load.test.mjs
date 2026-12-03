import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { runVidstuckOrionLoadTest } from './vidstuck-orion-load.mjs';

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.VIDSTUCK_ORION_LOAD_AUTHORIZED !== 'true') {
  await assert.rejects(
    runVidstuckOrionLoadTest({ profile: [
      { rps: 1, durationSec: 1 }, { rps: 2, durationSec: 1 }, { rps: 3, durationSec: 1 },
    ], concurrency: 1, maxRequests: 6 }),
    /manual-authorized-github-actions-run-required/,
  );
}

// Exercises the actual load runner against a local mock, never VidStuck.
const requestCountToThrottle = 10;
let requestsReceived = 0;
const server = createServer((req, res) => {
  const requestNumber = ++requestsReceived;
  const limited = requestNumber >= requestCountToThrottle;
  res.setHeader('RateLimit-Limit', '12;w=60');
  res.setHeader('RateLimit-Remaining', String(Math.max(0, requestCountToThrottle - requestNumber)));
  res.setHeader('Content-Type', 'application/json');
  if (limited) {
    res.statusCode = 429;
    res.setHeader('Retry-After', '2');
  }
  const payload = req.url?.startsWith('/backend/andromeda')
    ? (limited ? { message: 'rate limited' } : { token: 'mock-token', ts: String(Date.now()) })
    : (limited ? { message: 'rate limited' } : { links: [] });
  res.end(JSON.stringify(payload));
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

try {
  const address = server.address();
  assert(address && typeof address === 'object');
  const mockBase = `http://127.0.0.1:${address.port}`;
  const fetchViaLocalMock = (input, init) => {
    const original = new URL(String(input));
    return fetch(`${mockBase}${original.pathname}${original.search}`, init);
  };
  const report = await runVidstuckOrionLoadTest({
    profile: [
      { rps: 1, durationSec: 2 },
      { rps: 2, durationSec: 2 },
      { rps: 3, durationSec: 2 },
    ],
    concurrency: 1,
    maxRequests: 12,
    requestTimeoutMs: 2_000,
    fetchImpl: fetchViaLocalMock,
  });

  assert.equal(report.stopReason, 'http-429');
  assert.equal(report.requestsStarted, requestCountToThrottle);
  assert.equal(requestsReceived, requestCountToThrottle);
  assert.equal(report.rateLimitedResponses, 1);
  assert(report.responses.some((item) => item.route === 'orion' && item.status === 429));
  assert(report.responses.some((item) => item.route === 'andromeda' && item.status === 200));
  assert(report.maxObservedConcurrency <= 1);
  assert.equal(report.profileBudgetRequests, 12);
  assert(report.responses.every((item) => !('url' in item) && !('token' in item)));
  assert(!JSON.stringify(report).includes('mock-token'));
  console.log('VidStuck Orion load-runner integration: local end-to-end token/server flow stopped at first 429; no upstream traffic or URL/token leakage');
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}
