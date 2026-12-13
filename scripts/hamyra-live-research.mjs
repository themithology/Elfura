#!/usr/bin/env node
/**
 * Passive, research-only browser observation of Hamyra's public landing page.
 * No login, clicks, ad-gate interaction, or stream URL export. Obvious media
 * segments are blocked; only a manifest may be observed if the page loads one on
 * its own. Query values and opaque path tokens are redacted before output.
 */
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium as playwrightChromium } from 'playwright-core';
import sparticuzChromium from '@sparticuz/chromium';

const target = new URL(process.env.HAMYRA_RESEARCH_URL || 'https://hamyra.xyz/');
if (target.protocol !== 'https:' || !['hamyra.xyz', 'www.hamyra.xyz'].includes(target.hostname) || target.pathname !== '/') {
  throw new Error('Research target must be the public Hamyra HTTPS landing page.');
}

function privateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const version = isIP(host);
  if (version === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168));
  }
  if (version === 6) {
    return host === '::' || host === '::1' || host.startsWith('fc') || host.startsWith('fd') ||
      host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb') ||
      host.startsWith('::ffff:');
  }
  return false;
}

function safeUrl(raw) {
  try {
    const url = new URL(raw);
    const segments = url.pathname.split('/');
    const challengeIndex = segments.findIndex((segment, index) => segment === 'cdn-cgi' && segments[index + 1] === 'challenge-platform');
    if (challengeIndex >= 0) {
      // Cloudflare challenge routes embed one-time values in path segments.
      return `${url.origin}${segments.slice(0, challengeIndex + 2).join('/')}/:opaque`;
    }
    const path = segments.map((segment) => {
      let decoded = segment;
      try { decoded = decodeURIComponent(segment); } catch { /* keep the encoded segment */ }
      if (/^[a-f\d]{12,}$/i.test(decoded) || /^[a-z\d_-]{24,}$/i.test(decoded) ||
          (decoded.length >= 24 && /[:=]/.test(decoded)) || /^\d{13,}$/.test(decoded)) return ':opaque';
      return segment;
    }).join('/');
    // Deliberately omit username/password, search, and hash: these may carry session tokens.
    return `${url.origin}${path}`;
  } catch {
    return 'invalid-url';
  }
}

function parseHlsPlaylist(text) {
  const lines = text.split(/\r?\n/);
  const audioLanguages = new Set();
  let audioRenditions = 0;
  let variants = 0;
  const heights = new Set();
  for (const line of lines) {
    if (/^#EXT-X-MEDIA:/i.test(line) && /\bTYPE=AUDIO\b/i.test(line)) {
      audioRenditions += 1;
      const language = /\bLANGUAGE="([^"]+)"/i.exec(line)?.[1]?.trim().toLowerCase();
      if (language && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(language)) audioLanguages.add(language);
    }
    if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      variants += 1;
      const resolution = /\bRESOLUTION=\d+x(\d+)/i.exec(line)?.[1];
      if (resolution) heights.add(Number(resolution));
    }
  }
  return {
    validExtM3u: text.trimStart().startsWith('#EXTM3U'),
    variantCount: variants,
    variantHeights: [...heights].filter(Number.isFinite).sort((a, b) => b - a),
    audioRenditionCount: audioRenditions,
    measuredAudioLanguageCodes: [...audioLanguages].sort(),
  };
}

const report = {
  generatedAt: new Date().toISOString(),
  mode: 'passive-public-landing-page-only',
  actionsTaken: { navigations: 0, clicks: 0, formSubmissions: 0 },
  target: safeUrl(target.href),
  page: null,
  requests: [],
  requestFailures: [],
  hlsResponses: [],
  blockedPrivateRequests: 0,
  blockedMediaRequests: 0,
};
const requestRows = new Map();
const responseRows = new Map();
const pendingResponseTasks = [];
let browser;

try {
  browser = await playwrightChromium.launch({
    args: sparticuzChromium.args,
    executablePath: await sparticuzChromium.executablePath(),
    headless: true,
  });
  const context = await browser.newContext({
    viewport: { width: 1365, height: 900 },
    javaScriptEnabled: true,
    acceptDownloads: false,
  });
  await context.route('**/*', async (route) => {
    let url;
    try { url = new URL(route.request().url()); } catch { await route.abort(); return; }
    if (!['http:', 'https:'].includes(url.protocol) || privateHost(url.hostname)) {
      report.blockedPrivateRequests += 1;
      await route.abort();
      return;
    }
    const pathname = url.pathname.toLowerCase();
    const resourceType = route.request().resourceType();
    const looksLikeManifest = /(?:hls|m3u8|manifest)/i.test(pathname);
    const looksLikeSegment = /\/(?:seg(?:ment)?|chunk|fragment)(?:\/|\.|$)/i.test(pathname);
    const mediaFile = /\.(?:ts|m4s|mp4|mkv|aac|mp3|m4a|webm|mov|m4v|flv|mpeg|mpg|ogg|wav)$/i.test(pathname);
    if (looksLikeSegment || mediaFile || (resourceType === 'media' && !looksLikeManifest)) {
      report.blockedMediaRequests = (report.blockedMediaRequests || 0) + 1;
      await route.abort();
      return;
    }
    await route.continue();
  });

  const page = await context.newPage();
  page.setDefaultNavigationTimeout(25_000);
  page.on('request', (request) => {
    const route = safeUrl(request.url());
    const type = request.resourceType();
    const method = request.method();
    const key = `${method}|${type}|${route}`;
    const row = requestRows.get(key);
    if (row) row.count += 1;
    else if (requestRows.size < 180) requestRows.set(key, { method, type, route, count: 1 });
  });
  page.on('requestfailed', (request) => {
    const route = safeUrl(request.url());
    const type = request.resourceType();
    const key = `${type}|${route}`;
    const row = report.requestFailures.find((item) => `${item.type}|${item.route}` === key);
    if (row) row.count += 1;
    else if (report.requestFailures.length < 80) report.requestFailures.push({ type, route, count: 1 });
  });
  page.on('response', (response) => {
    const task = (async () => {
      const request = response.request();
      const route = safeUrl(response.url());
      const type = request.resourceType();
      const headers = response.headers();
      const contentType = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const length = Number(headers['content-length']);
      const key = `${response.status()}|${type}|${contentType}|${route}`;
      const existing = responseRows.get(key);
      if (existing) existing.count += 1;
      else if (responseRows.size < 180) {
        responseRows.set(key, {
          status: response.status(),
          type,
          contentType: contentType || 'unknown',
          contentLength: Number.isFinite(length) && length >= 0 ? length : null,
          route,
          count: 1,
        });
      }

      if ((contentType.includes('mpegurl') || /\.m3u8$/i.test(new URL(response.url()).pathname)) && response.ok() && report.hlsResponses.length < 12) {
        try {
          const body = await response.body();
          if (body.byteLength <= 1_000_000) {
            report.hlsResponses.push({
              status: response.status(),
              contentType: contentType || 'unknown',
              route,
              bytes: body.byteLength,
              playlist: parseHlsPlaylist(body.toString('utf8')),
            });
          }
        } catch {
          report.hlsResponses.push({ status: response.status(), contentType: contentType || 'unknown', route, playlist: null });
        }
      }
    })();
    pendingResponseTasks.push(task);
  });

  try {
    const response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    report.actionsTaken.navigations = 1;
    // Passive settling only. No buttons, links, forms, or player controls are activated.
    await page.waitForTimeout(5_000);
    const dom = await page.evaluate(() => {
      const text = document.body?.innerText || '';
      const anchors = [...document.querySelectorAll('a[href]')]
        .filter((anchor) => {
          try { return new URL(anchor.href).origin === location.origin; } catch { return false; }
        })
        .map((anchor) => anchor.href)
        .slice(0, 80);
      const media = [...document.querySelectorAll('video, audio, source, iframe')]
        .slice(0, 40)
        .map((element) => ({
          tag: element.tagName.toLowerCase(),
          type: element.getAttribute('type') || '',
          src: element.currentSrc || element.src || element.getAttribute('src') || '',
          readyState: 'readyState' in element ? element.readyState : null,
          networkState: 'networkState' in element ? element.networkState : null,
        }));
      const scripts = [...document.scripts].map((script) => script.src).filter(Boolean).slice(0, 60);
      const forms = [...document.forms].slice(0, 20).map((form) => ({ method: (form.method || 'get').toUpperCase(), action: form.action || location.href }));
      const language = document.documentElement?.lang || '';
      return {
        title: (document.title || '').slice(0, 160),
        documentLanguage: /^[a-z]{2,3}(?:-[a-z0-9-]+)?$/i.test(language) ? language : '',
        textFlags: {
          unlock: /\bunlock\b/i.test(text),
          watchAd: /watch\s+(an?\s+)?ad/i.test(text),
          signIn: /sign\s*in|log\s*in/i.test(text),
          subscription: /subscribe|membership/i.test(text),
          mentionsHindi: /\bhindi\b/i.test(text),
        },
        counts: {
          anchors: document.querySelectorAll('a[href]').length,
          scripts: document.scripts.length,
          videos: document.querySelectorAll('video').length,
          iframes: document.querySelectorAll('iframe').length,
          forms: document.forms.length,
        },
        anchors,
        media,
        scripts,
        forms,
        hasDescriptionMeta: Boolean(document.querySelector('meta[name="description"]')),
        hasCanonicalLink: Boolean(document.querySelector('link[rel="canonical"]')),
      };
    });
    const finalUrl = page.url();
    report.page = {
      status: response?.status() ?? null,
      finalUrl: safeUrl(finalUrl),
      title: dom.title,
      documentLanguage: dom.documentLanguage,
      textFlags: dom.textFlags,
      counts: dom.counts,
      sameOriginLinks: [...new Set(dom.anchors.map(safeUrl))].slice(0, 40),
      mediaElements: dom.media.map((item) => ({ ...item, src: item.src ? safeUrl(item.src) : '' })),
      scriptRoutes: [...new Set(dom.scripts.map(safeUrl))].slice(0, 60),
      forms: dom.forms.map((form) => ({ method: form.method, action: safeUrl(form.action) })),
      hasDescriptionMeta: dom.hasDescriptionMeta,
      hasCanonicalLink: dom.hasCanonicalLink,
    };
  } catch (error) {
    report.page = { navigationError: error?.name || 'Error' };
  }

  await Promise.allSettled(pendingResponseTasks);
  report.requests = [...requestRows.values()];
  report.responses = [...responseRows.values()];
} catch (error) {
  report.runnerError = error?.name || 'Error';
} finally {
  await browser?.close().catch(() => {});
}

const outputPath = resolve(process.env.HAMYRA_RESEARCH_OUTPUT || 'hamyra-live-research.json');
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify(report, null, 2));

// Surface a compact sanitized result as a check annotation so it can be read
// through GitHub's API without downloading the artifact from external storage.
const responseHosts = [...new Set((report.responses || []).map((row) => {
  try { return new URL(row.route).hostname; } catch { return 'unknown'; }
}))].sort();
const summary = {
  mode: report.mode,
  target: report.target,
  page: report.page && {
    status: report.page.status ?? null,
    finalUrl: report.page.finalUrl ?? null,
    title: report.page.title ?? '',
    documentLanguage: report.page.documentLanguage ?? '',
    textFlags: report.page.textFlags ?? {},
    counts: report.page.counts ?? {},
    sameOriginLinks: report.page.sameOriginLinks ?? [],
    mediaElements: report.page.mediaElements ?? [],
    scriptRoutes: report.page.scriptRoutes ?? [],
  },
  responseHosts,
  responses: report.responses ?? [],
  hlsResponses: report.hlsResponses ?? [],
  requestFailureCount: (report.requestFailures || []).reduce((count, row) => count + (row.count || 1), 0),
  blockedPrivateRequests: report.blockedPrivateRequests ?? 0,
  blockedMediaRequests: report.blockedMediaRequests ?? 0,
  runnerError: report.runnerError ?? null,
};
let annotation = JSON.stringify(summary);
if (annotation.length > 9_000) {
  annotation = JSON.stringify({
    truncated: true,
    mode: summary.mode,
    target: summary.target,
    page: summary.page && {
      status: summary.page.status,
      finalUrl: summary.page.finalUrl,
      title: summary.page.title,
      textFlags: summary.page.textFlags,
      counts: summary.page.counts,
    },
    responseHosts,
    hlsResponses: summary.hlsResponses,
    requestFailureCount: summary.requestFailureCount,
    blockedPrivateRequests: summary.blockedPrivateRequests,
    blockedMediaRequests: summary.blockedMediaRequests,
    runnerError: summary.runnerError,
  });
}
annotation = annotation.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
console.log(`::notice title=Hamyra sanitized live findings::${annotation}`);
