#!/usr/bin/env node
/**
 * Live, privacy-safe inspection of Greybox's /api/player/sources JSON.
 *
 * Run only from GitHub Actions/manual network-enabled diagnostics. It reports
 * row shapes and the adapter's parse decision, never raw media URLs, query
 * values, provider names, response bodies, headers, or tokens.
 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const ORIGIN = 'https://greyboxtv.duckdns.org';
const MAX_RESPONSE_BYTES = 1_500_000;
const CASES = [
  { label: 'movie/550', type: 'movie', id: '550' },
  { label: 'tv/1399/s1e1', type: 'tv', id: '1399', season: 1, episode: 1 },
];

const {
  absolveRowUrl,
  greyboxCandidates,
  rowLanguage,
  rowQuality,
  rowType,
} = await import(new URL('../dist/backend/sources/greybox.js', import.meta.url));

function safeString(value, max = 40) {
  return String(value ?? '')
    .replace(/[^A-Za-z0-9 ._:/+-]/g, '?')
    .slice(0, max);
}

function safeKeys(value) {
  if (!value || typeof value !== 'object') return [];
  return Object.keys(value)
    .slice(0, 60)
    .map(key => /^[A-Za-z0-9_$.-]{1,80}$/.test(key) ? key : '<other-key>')
    .sort();
}

function safeUrlShape(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { form: 'missing-or-non-string' };
  const value = raw.trim();
  const absolute = /^https?:\/\//i.test(value);
  let url;
  try {
    url = new URL(absolute ? value : value.startsWith('/') ? `${ORIGIN}${value}` : `${ORIGIN}/${value}`);
  } catch {
    return { form: 'invalid' };
  }
  const queryKeys = [...new Set([...url.searchParams.keys()])].sort();
  if (!absolute && url.origin === ORIGIN) {
    return {
      form: 'relative-first-party',
      route: url.pathname === '/api/media' ? '/api/media' : 'other-relative-route',
      queryKeys,
    };
  }
  const extension = url.pathname.match(/\.(m3u8|mpd|mp4|vtt|srt)$/i)?.[1]?.toLowerCase() ?? 'none';
  const workerRelay = /(?:^|\.)workers\.dev$/i.test(url.hostname);
  return {
    form: absolute ? 'absolute' : 'relative-resolved',
    originClass: url.origin === ORIGIN ? 'greybox-origin' : workerRelay ? 'worker-relay' : 'external-origin',
    protocol: url.protocol,
    extension,
    queryKeys,
  };
}

function rowSkipReason(row, absoluteUrl, duplicate, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return 'not-an-object-row';
  if (index >= 40) return 'adapter-row-cap-40';
  if (duplicate) return 'duplicate-url';
  if (!absoluteUrl) {
    if (typeof row.url !== 'string' || !row.url.trim()) return 'missing-url';
    try {
      const raw = row.url.trim();
      const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : raw.startsWith('/') ? `${ORIGIN}${raw}` : `${ORIGIN}/${raw}`);
      if (parsed.protocol !== 'https:') return 'non-https';
      if (parsed.username || parsed.password) return 'embedded-credentials';
      if (/(?:^|\.)workers\.dev$/i.test(parsed.hostname)) return 'worker-relay-blocked';
    } catch {
      return 'invalid-url';
    }
    return 'url-rejected';
  }
  return 'not-returned-by-adapter-parser';
}

function parserRows(rawRows, parsed) {
  const candidateQueues = new Map();
  for (const candidate of parsed.candidates) {
    const queue = candidateQueues.get(candidate.url) ?? [];
    queue.push(candidate);
    candidateQueues.set(candidate.url, queue);
  }
  const seenUrls = new Set();
  return rawRows.map((row, index) => {
    const absoluteUrl = row && typeof row === 'object' ? absolveRowUrl(row.url, ORIGIN) : null;
    const duplicate = Boolean(absoluteUrl && seenUrls.has(absoluteUrl));
    if (absoluteUrl && !duplicate) seenUrls.add(absoluteUrl);
    const candidate = absoluteUrl && !duplicate ? candidateQueues.get(absoluteUrl)?.shift() : null;
    const rawAudio = Array.isArray(row?.audio) ? row.audio : [];
    const audioCodes = [...new Set(rawAudio
      .map(track => rowLanguage(typeof track === 'string' ? track : track?.language))
      .filter(Boolean))].sort();
    const rawSubtitles = Array.isArray(row?.subtitles) ? row.subtitles : [];
    const subtitleCodes = [...new Set(rawSubtitles.map(track => rowLanguage(track?.language) ?? 'und'))].sort();
    const urlShape = safeUrlShape(row?.url);
    return {
      index,
      rowKeys: safeKeys(row),
      urlShape,
      typeRaw: safeString(row?.type, 20) || null,
      typeParsed: absoluteUrl ? rowType(row?.type, absoluteUrl) : null,
      languageRaw: safeString(row?.language, 20) || null,
      languageNormalized: rowLanguage(row?.language),
      qualityRaw: safeString(row?.quality, 24) || null,
      qualityParsed: rowQuality(row?.quality, row?.height),
      height: Number.isFinite(Number(row?.height)) && row?.height !== '' ? Number(row.height) : null,
      providerFieldPresent: Object.hasOwn(row ?? {}, 'provider'),
      audioShape: Array.isArray(row?.audio)
        ? { kind: 'array', count: rawAudio.length, languageCodes: audioCodes }
        : row?.audio === undefined ? { kind: 'absent' } : { kind: typeof row.audio },
      subtitles: { count: rawSubtitles.length, languageCodes: subtitleCodes },
      introPresent: Boolean(row?.intro),
      creditsPresent: Boolean(row?.credits),
      acceptedByCurrentParser: Boolean(candidate),
      parserQuality: candidate?.quality ?? null,
      parserClaimedLanguage: candidate?.claimedAudioLang ?? null,
      parserSubtitles: candidate?.subtitles?.length ?? 0,
      ...(candidate ? {} : { parserSkipReason: rowSkipReason(row, absoluteUrl, duplicate, index) }),
    };
  });
}

function summarizeRows(rows, candidates) {
  const countBy = (items, getKey) => Object.fromEntries(
    [...items.reduce((counts, item) => {
      const key = getKey(item) || 'unknown';
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts;
    }, new Map())].sort(([a], [b]) => a.localeCompare(b)),
  );
  return {
    rawRows: rows.length,
    adapterCandidates: candidates.length,
    parserDropped: rows.length - candidates.length,
    candidateTypes: countBy(candidates, item => item.type),
    candidateQualities: countBy(candidates, item => item.quality),
    candidateLanguageClaims: countBy(candidates, item => item.claimedAudioLang),
    candidatesWithSubtitles: candidates.filter(item => item.subtitles?.length).length,
  };
}

async function readBounded(response) {
  const declared = Number(response.headers?.get('content-length') || 0);
  if (declared > MAX_RESPONSE_BYTES) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return { text: '', bytes: declared, truncated: true };
  }
  const reader = response.body?.getReader?.();
  if (!reader) return { text: '', bytes: 0, truncated: false };
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return { text: '', bytes, truncated: true };
      }
      chunks.push(Buffer.from(value));
    }
    return { text: Buffer.concat(chunks).toString('utf8'), bytes, truncated: false };
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
}

function emit(report) {
  const json = JSON.stringify(report);
  console.log(`[greybox-json] ${json}`);
  // This sanitized annotation is available through api.github.com/check-runs,
  // which makes the diagnostic result retrievable without exposing signed URLs.
  const commandSafe = json.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::notice title=Greybox JSON ${safeString(report.case, 40)}::${commandSafe}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = Array.isArray(report.rows) ? report.rows : [];
    const summary = [
      `\n## Greybox JSON probe: ${report.case}`,
      `\n\n\`\`\`json\n${JSON.stringify({ ...report, rows }, null, 2)}\n\`\`\`\n`,
    ].join('');
    return import('node:fs/promises').then(({ appendFile }) => appendFile(process.env.GITHUB_STEP_SUMMARY, summary));
  }
}

for (const item of CASES) {
  const endpoint = new URL('/api/player/sources', ORIGIN);
  endpoint.searchParams.set('media', item.type);
  endpoint.searchParams.set('id', item.id);
  if (item.type === 'tv') {
    endpoint.searchParams.set('season', String(item.season));
    endpoint.searchParams.set('episode', String(item.episode));
  }
  const started = Date.now();
  try {
    const response = await fetch(endpoint, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: `${ORIGIN}/`,
        Origin: ORIGIN,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    const body = await readBounded(response);
    const baseReport = {
      case: item.label,
      status: response.status,
      contentType: safeString(response.headers.get('content-type'), 60),
      bytes: body.bytes,
      elapsedMs: Date.now() - started,
      retryAfterPresent: Boolean(response.headers.get('retry-after')),
      truncated: body.truncated,
    };
    if (!response.ok || body.truncated || !/json/i.test(baseReport.contentType)) {
      await emit({ ...baseReport, outcome: body.truncated ? 'body-too-large' : !response.ok ? 'http-error' : 'non-json' });
    } else {
      let payload;
      try { payload = JSON.parse(body.text); } catch {
        await emit({ ...baseReport, outcome: 'invalid-json' });
        await new Promise(resolve => setTimeout(resolve, 700));
        continue;
      }
      const rawRows = Array.isArray(payload?.sources) ? payload.sources : [];
      const parsed = greyboxCandidates(payload, ORIGIN);
      const summary = summarizeRows(rawRows, parsed.candidates);
      const report = {
        ...baseReport,
        outcome: 'json',
        topLevelKeys: safeKeys(payload),
        sourcesFieldType: Array.isArray(payload?.sources) ? 'array' : typeof payload?.sources,
        summary,
        rows: parserRows(rawRows, parsed),
      };
      await emit(report);
    }
  } catch (error) {
    await emit({
      case: item.label,
      outcome: 'network-error',
      elapsedMs: Date.now() - started,
      error: safeString(error?.cause?.code ?? error?.name ?? 'error', 60),
    });
  }
  await new Promise(resolve => setTimeout(resolve, 700));
}
