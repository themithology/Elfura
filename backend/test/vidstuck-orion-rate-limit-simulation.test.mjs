import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { getVidstuckRateLimitEvidence } from './vidstuck-orion-protocol.mjs';

// This is a local-only limiter simulation. It deliberately sends no burst to VidStuck.
const limit = 12;
const requestCount = 100;
const concurrency = 20;
let received = 0;
let inFlight = 0;
let maxInFlight = 0;
const server = createServer((req, res) => {
  const requestNumber = ++received;
  const allowed = requestNumber <= limit;
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  res.setHeader('RateLimit-Limit', `${limit};w=60`);
  res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - requestNumber)));
  res.setHeader('RateLimit-Reset', String(Math.floor(Date.now() / 1000) + 1));
  if (!allowed) {
    res.statusCode = 429;
    res.setHeader('Retry-After', '2');
  }
  res.setHeader('Content-Type', 'application/json');
  setTimeout(() => {
    res.end(JSON.stringify({ ok: allowed }));
    inFlight--;
  }, 10);
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

try {
  const address = server.address();
  assert(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/mock-orion`;
  const results = new Array(requestCount);
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < requestCount) {
      const index = next++;
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      const body = await response.json();
      results[index] = {
        status: response.status,
        body,
        evidence: getVidstuckRateLimitEvidence(response.headers, response.status),
      };
    }
  }));

  assert.equal(received, requestCount);
  assert(maxInFlight > 1 && maxInFlight <= concurrency, `unexpected concurrent request peak: ${maxInFlight}`);
  assert.equal(results.filter((result) => result.status === 200).length, limit);
  assert.equal(results.filter((result) => result.status === 429).length, requestCount - limit);
  const limited = results.find((result) => result.status === 429);
  assert(limited?.evidence.limited);
  assert.equal(limited.evidence.limit, limit);
  assert.equal(limited.evidence.remaining, 0);
  assert.equal(limited.evidence.retryAfterSec, 2);
  console.log(`VidStuck Orion local rate-limit simulation: ${requestCount} requests at ${maxInFlight} in flight (worker cap ${concurrency}); ${limit} accepted, ${requestCount - limit} throttled; Retry-After parsed; no upstream traffic`);
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}
