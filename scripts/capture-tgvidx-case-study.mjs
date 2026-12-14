#!/usr/bin/env node
/**
 * Capture a privacy-minimized browser network trace for the public TGVIDX
 * embed. Run this on a machine that can reach the page; it deliberately does
 * not use saved browser profiles, cookies, credentials, or response bodies.
 *
 * Usage: node scripts/capture-tgvidx-case-study.mjs [output.json]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns/promises';
import { pathToFileURL } from 'node:url';

export const TARGET_URL = 'https://tgvidx.lovable.app/embed/movie/550';
const MAX_REQUESTS = 500;
const MAX_CAPTURE_MS = 20_000;
const ELFURA_RELAY_HOSTS = new Set(['embed.theogpiratebot.online', 'embed.theogpiratebot.to']);
const SECRET_SEGMENT = /^(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{48,})$/;
const SENSITIVE_PATH_KEY = /^(?:access[-_]?token|api[-_]?key|auth(?:orization)?|auth[-_]?token|client[-_]?secret|credential|key|nonce|password|pltoken|secret|session|sig(?:nature)?|ticket|token)$/i;
const SENSITIVE_TEXT = /\b(?:Bearer|Basic)\s+[^\s,;]+|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\b(?:access[-_]?token|api[-_]?key|authorization|client[-_]?secret|password|pltoken|refresh[-_]?token|secret|session[-_]?token|ticket|x-api-key)\s*[:=]\s*["']?[^\s"'&,;]+/gi;

function isPrivateIp(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168));
  }
  if (version === 6) {
    const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateIp(mapped);
      const words = mapped.split(':');
      if (words.length === 2 && words.every(word => /^[0-9a-f]{1,4}$/.test(word))) {
        const high = Number.parseInt(words[0], 16);
        const low = Number.parseInt(words[1], 16);
        return isPrivateIp(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
      }
      return true; // Fail closed on an unexpected mapped-address representation.
    }
    return normalized === '::' || normalized === '::1' ||
      normalized.startsWith('fc') || normalized.startsWith('fd') ||
      normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
      normalized.startsWith('fea') || normalized.startsWith('feb') ||
      normalized.startsWith('ff');
  }
  return false;
}

export function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    host.endsWith('.internal') || isPrivateIp(host);
}

function redactPath(pathname) {
  const segments = pathname.split('/');
  return segments.map((segment, index) => {
    let decoded = segment;
    let previous = segments[index - 1] ?? '';
    try { decoded = decodeURIComponent(segment); } catch { /* preserve malformed path segments */ }
    try { previous = decodeURIComponent(previous); } catch { /* preserve malformed path segments */ }
    const opaqueToken = /^[A-Za-z0-9_-]{24,}$/.test(decoded);
    return SECRET_SEGMENT.test(decoded) || SENSITIVE_PATH_KEY.test(previous) || opaqueToken
      ? '[redacted]'
      : segment;
  }).join('/');
}

export function sanitizeUrl(input) {
  try {
    const url = new URL(String(input));
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return `${url.protocol}[non-http]`;
    url.username = '';
    url.password = '';
    const queryKeys = [...url.searchParams.keys()];
    const query = queryKeys.map(key => `${encodeURIComponent(key)}=%5Bredacted%5D`).join('&');
    return `${url.protocol}//${url.host}${redactPath(url.pathname)}${query ? `?${query}` : ''}`;
  } catch {
    return '[invalid-url]';
  }
}

export function sanitizeText(value) {
  let text = String(value ?? '');
  text = text.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, raw => {
    const trailing = raw.match(/[),.;]+$/)?.[0] ?? '';
    return `${sanitizeUrl(trailing ? raw.slice(0, -trailing.length) : raw)}${trailing}`;
  });
  text = text.replace(SENSITIVE_TEXT, '[redacted-credential]');
  text = text.replace(/\b[A-Za-z0-9_-]{48,}\b/g, '[redacted-long-token]');
  return text.slice(0, 240);
}

/** Store only a fixed error category from the known Elfura relay JSON contract. */
export function classifyElfuraRelayError(payload) {
  const message = payload && typeof payload === 'object' && typeof payload.error === 'string'
    ? payload.error
    : '';
  if (message === 'automated scraper blocked' || message === 'request forbidden') return 'automated-scraper-blocked';
  if (message === 'invalid or expired stream ticket') return 'invalid-or-expired-stream-ticket';
  if (message === 'disallowed upstream target') return 'disallowed-upstream-target';
  if (message === 'blocked unsafe redirect') return 'blocked-unsafe-redirect';
  if (/^upstream responded [1-5]\d{2}$/.test(message)) return 'upstream-error';
  return 'other-or-unknown';
}

async function isSafePublicHttpUrl(input, dnsCache) {
  let url;
  try { url = new URL(input); } catch { return false; }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || isPrivateHost(url.hostname)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) return !isPrivateIp(host);
  if (!dnsCache.has(host)) {
    dnsCache.set(host, dns.lookup(host, { all: true, verbatim: true })
      .then(records => records.length > 0 && records.every(({ address }) => !isPrivateIp(address)))
      .catch(() => false));
  }
  return dnsCache.get(host);
}

function cleanTitle(value) {
  return sanitizeText(value).replace(/[\r\n\t]+/g, ' ').trim();
}

export async function captureCaseStudy(outputPath = 'tgvidx-case-study.json') {
  const target = new URL(TARGET_URL);
  if (target.protocol !== 'https:' || target.hostname !== 'tgvidx.lovable.app' || target.pathname !== '/embed/movie/550') {
    throw new Error('The audit target is intentionally fixed to the public TGVIDX movie embed.');
  }

  const [{ chromium }, chromiumBinary] = await Promise.all([
    import('playwright-core'),
    import('@sparticuz/chromium').then(module => module.default),
  ]);
  const browser = await chromium.launch({
    executablePath: await chromiumBinary.executablePath(),
    args: chromiumBinary.args.filter(argument => argument !== '--disable-web-security'),
    headless: true,
  });
  const requests = [];
  const blocked = [];
  const errors = [];
  const requestRows = new WeakMap();
  const responseReads = [];
  const dnsCache = new Map();
  let intercepted = 0;
  let capReached = false;
  const startedAt = Date.now();

  try {
    const context = await browser.newContext({
      serviceWorkers: 'block',
      acceptDownloads: false,
      permissions: [],
    });
    await context.route('**/*', async route => {
      const request = route.request();
      intercepted++;
      const requestUrl = request.url();
      if (intercepted > MAX_REQUESTS) {
        capReached = true;
        blocked.push({ url: sanitizeUrl(requestUrl), reason: 'request-limit' });
        await route.abort();
        return;
      }
      if (!(await isSafePublicHttpUrl(requestUrl, dnsCache))) {
        blocked.push({ url: sanitizeUrl(requestUrl), reason: 'non-public-or-unresolvable-host' });
        await route.abort();
        return;
      }
      await route.continue();
    });
    await context.routeWebSocket('**/*', async route => {
      const requestUrl = route.url();
      intercepted++;
      if (intercepted > MAX_REQUESTS) {
        capReached = true;
        blocked.push({ url: sanitizeUrl(requestUrl), reason: 'request-limit' });
        await route.close({ code: 1008, reason: 'capture request limit' });
        return;
      }
      if (!(await isSafePublicHttpUrl(requestUrl, dnsCache))) {
        blocked.push({ url: sanitizeUrl(requestUrl), reason: 'non-public-or-unresolvable-host' });
        await route.close({ code: 1008, reason: 'non-public destination blocked' });
        return;
      }
      route.connectToServer();
    });

    const page = await context.newPage();
    page.on('request', request => {
      const row = {
        index: requests.length + 1,
        method: request.method(),
        url: sanitizeUrl(request.url()),
        resourceType: request.resourceType(),
        frameUrl: '[unavailable]',
        requestHeaderNames: Object.keys(request.headers()).map(name => name.toLowerCase()).sort(),
        status: null,
        contentType: null,
        responseBytes: null,
        failure: null,
      };
      try { row.frameUrl = sanitizeUrl(request.frame().url()); } catch { /* detached/worker frame */ }
      requests.push(row);
      requestRows.set(request, row);
    });
    page.on('response', response => {
      const row = requestRows.get(response.request());
      if (!row) return;
      row.status = response.status();
      const headers = response.headers();
      row.contentType = String(headers['content-type'] ?? '').split(';')[0].slice(0, 120) || null;
      const length = Number(headers['content-length']);
      row.responseBytes = Number.isSafeInteger(length) && length >= 0 ? length : null;
      let responseUrl;
      try { responseUrl = new URL(response.url()); } catch { return; }
      if (
        ELFURA_RELAY_HOSTS.has(responseUrl.hostname.toLowerCase()) &&
        responseUrl.pathname === '/api/v1/stream' &&
        response.status() >= 400 &&
        row.contentType === 'application/json'
      ) {
        row.elfuraRelayError = 'pending';
        const read = response.json()
          .then(classifyElfuraRelayError)
          .catch(() => 'unreadable-or-not-json')
          .then(category => { row.elfuraRelayError = category; });
        responseReads.push(read);
      }
    });
    page.on('requestfailed', request => {
      const row = requestRows.get(request);
      if (row) row.failure = sanitizeText(request.failure()?.errorText ?? 'request failed');
    });
    page.on('websocket', socket => {
      const row = {
        index: requests.length + 1,
        method: 'CONNECT',
        url: sanitizeUrl(socket.url()),
        resourceType: 'websocket',
        frameUrl: '[unavailable]',
        requestHeaderNames: [],
        status: null,
        contentType: null,
        responseBytes: null,
        failure: null,
        framesSent: 0,
        framesReceived: 0,
        bytesSent: 0,
        bytesReceived: 0,
        closed: false,
      };
      requests.push(row);
      const lengthOf = payload => Buffer.isBuffer(payload) ? payload.length : Buffer.byteLength(String(payload));
      socket.on('framesent', ({ payload }) => { row.framesSent++; row.bytesSent += lengthOf(payload); });
      socket.on('framereceived', ({ payload }) => { row.framesReceived++; row.bytesReceived += lengthOf(payload); });
      socket.on('socketerror', error => { row.failure = sanitizeText(error); });
      socket.on('close', () => { row.closed = true; });
    });
    page.on('pageerror', error => errors.push(sanitizeText(error.message)));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(sanitizeText(message.text()));
    });

    let navigationError = null;
    const captureStartedAt = Date.now();
    try {
      await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (error) {
      navigationError = sanitizeText(error?.message ?? error);
    }
    const remaining = Math.max(0, MAX_CAPTURE_MS - (Date.now() - captureStartedAt));
    if (remaining) await page.waitForTimeout(remaining);

    let pageInfo = { title: '', finalUrl: sanitizeUrl(page.url()), scripts: [], frames: [] };
    try {
      pageInfo = await page.evaluate(() => ({
        title: document.title,
        finalUrl: location.href,
        scripts: [...document.scripts].map(script => script.src).filter(Boolean).slice(0, 100),
        frames: [...document.querySelectorAll('iframe')].map(frame => frame.src).filter(Boolean).slice(0, 100),
      }));
    } catch { /* navigation failed before a document was available */ }
    await Promise.allSettled(responseReads);

    const report = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      targetUrl: sanitizeUrl(TARGET_URL),
      finalUrl: sanitizeUrl(pageInfo.finalUrl),
      pageTitle: cleanTitle(pageInfo.title),
      scripts: pageInfo.scripts.map(sanitizeUrl),
      frames: pageInfo.frames.map(sanitizeUrl),
      durationMs: Date.now() - startedAt,
      navigationError,
      requestLimitReached: capReached,
      requests,
      blockedRequests: blocked,
      browserErrors: [...new Set(errors)].slice(0, 100),
      privacy: {
        browserProfile: 'temporary-empty-context',
        requestHeaderValuesCaptured: false,
        rawResponseHeadersCaptured: false,
        selectedResponseHeaderValues: ['content-type', 'content-length'],
        responseBodyFieldsReadForClassification: ['allowlisted error category from known Elfura /api/v1/stream hosts only'],
        requestBodiesCaptured: false,
        responseBodiesCaptured: false,
        websocketFramePayloadsCaptured: false,
        cookiesOrStorageCaptured: false,
        queryParameterValues: 'redacted',
        note: 'Only request paths/methods/statuses, selected response metadata, and an allowlisted Elfura relay error category are retained; raw response bodies are not stored.',
      },
    };

    const resolvedOutput = path.resolve(outputPath);
    await fs.mkdir(path.dirname(resolvedOutput), { recursive: true });
    await fs.writeFile(resolvedOutput, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(resolvedOutput, 0o600);
    return { outputPath: resolvedOutput, requestCount: requests.length, report };
  } finally {
    await browser.close();
  }
}

async function main() {
  const outputPath = process.argv[2] || 'tgvidx-case-study.json';
  const result = await captureCaseStudy(outputPath);
  console.log(`TGVIDX browser trace saved: ${result.outputPath}`);
  console.log(`Captured ${result.requestCount} requests; no header values, cookies, or bodies were written.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(`TGVIDX capture failed: ${sanitizeText(error?.message ?? error)}`);
    process.exitCode = 1;
  });
}
