// Bounded live probe of the exact public Stremio OpenSubtitles v3 addon Elfura uses.
// Sends at most 250 metadata lookups over 60 seconds, rotates over 20 IMDb titles,
// never downloads subtitle files, and stops immediately on 429 or 5xx responses.
const BASE = process.env.OPENSUBTITLES_BASE || 'https://opensubtitles-v3.strem.io';
const TARGET_REQUESTS = 250;
const WINDOW_MS = 60_000;
const MAX_IN_FLIGHT = 5;
const REQUEST_TIMEOUT_MS = 8_000;
const TITLE_IDS = [
  'tt0111161', 'tt0068646', 'tt0468569', 'tt0108052', 'tt0167260',
  'tt0110912', 'tt0120737', 'tt0133093', 'tt0109830', 'tt1375666',
  'tt0816692', 'tt0137523', 'tt0102926', 'tt0120815', 'tt0080684',
  'tt0076759', 'tt0099685', 'tt0120338', 'tt0114369', 'tt0172495',
];

const baseUrl = new URL(BASE);
if (baseUrl.protocol !== 'https:' || baseUrl.hostname !== 'opensubtitles-v3.strem.io' || baseUrl.pathname !== '/') {
  throw new Error('Refusing to probe any host other than https://opensubtitles-v3.strem.io');
}

const startedAt = Date.now();
const deadline = startedAt + WINDOW_MS;
const statusCounts = {};
const headerSamples = [];
const requests = [];
const inFlight = new Set();
let stopReason = 'completed-250';
let attempted = 0;
let completed = 0;
let lastStatus = null;
let stopSending = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const captureRateHeaders = headers => {
  const sample = {};
  for (const name of [
    'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset',
    'x-ratelimit-limit-second', 'x-ratelimit-remaining-second', 'retry-after',
  ]) {
    const value = headers.get(name);
    if (value !== null) sample[name] = value;
  }
  if (Object.keys(sample).length && headerSamples.length < 12) headerSamples.push(sample);
};

async function sendOne(sequence) {
  const titleId = TITLE_IDS[sequence % TITLE_IDS.length];
  const url = `${BASE}/subtitles/movie/${titleId}.json`;
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Elfura OpenSubtitles V3 rate probe/1.0',
      },
    });
    lastStatus = response.status;
    statusCounts[response.status] = (statusCounts[response.status] || 0) + 1;
    captureRateHeaders(response.headers);
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) {
      stopSending = true;
      stopReason = 'http-429-rate-limited';
    } else if (response.status >= 400) {
      stopSending = true;
      stopReason = `http-${response.status}-stop`;
    }
  } catch (error) {
    statusCounts.networkError = (statusCounts.networkError || 0) + 1;
    stopSending = true;
    stopReason = error?.name === 'TimeoutError' ? 'request-timeout-stop' : 'network-error-stop';
  } finally {
    completed++;
  }
}

for (let sequence = 0; sequence < TARGET_REQUESTS; sequence++) {
  if (stopSending) break;
  const targetStart = startedAt + Math.round(sequence * WINDOW_MS / TARGET_REQUESTS);
  const waitMs = targetStart - Date.now();
  if (waitMs > 0) await sleep(waitMs);
  if (Date.now() > targetStart + 500) {
    stopReason = 'runner-scheduling-delay-stop';
    break; // Never burst to catch up after a delayed runner tick.
  }
  if (Date.now() >= deadline) {
    stopReason = '60-second-window-ended';
    break;
  }
  while (inFlight.size >= MAX_IN_FLIGHT && !stopSending) {
    await Promise.race(inFlight);
  }
  if (stopSending) break;
  attempted++;
  const task = sendOne(sequence).finally(() => inFlight.delete(task));
  inFlight.add(task);
}

// Allow outstanding requests to finish; this does not enqueue any more traffic.
await Promise.allSettled([...inFlight]);
if (attempted === TARGET_REQUESTS && !stopSending) stopReason = 'completed-250';

const report = {
  endpoint: 'https://opensubtitles-v3.strem.io',
  targetRequests: TARGET_REQUESTS,
  attempted,
  completed,
  distinctTitles: TITLE_IDS.length,
  requestedWindowSeconds: 60,
  observedDurationSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
  stopReason,
  lastStatus,
  statusCounts,
  rateLimitHeadersObserved: headerSamples,
};
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  const fs = await import('node:fs/promises');
  await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
    `## OpenSubtitles V3 bounded rate probe\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
}
