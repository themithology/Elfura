// @ts-nocheck
import { sourceEnv } from './index.js';
import { extractLanguageCodes, normalizeLang } from './lang.js';
const DEFAULT_API = 'https://scrapper.rivestream.app/api/provider';
const DEFAULT_REFERER = 'https://www.rivestream.app/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
/** Citadel's signed CDN. Anything else is a different lane's row. */
const CITADEL_HOST = /^img\d*\.(?:hscow|fcxmb)\.com$/i;
const CITADEL_PATH = /^\/(?:my)?(?:hls|hls_mps)\/.+\/index_[a-z0-9_-]+\.m3u8$/i;
/** The response body is the work bound; do not silently drop rows after an arbitrary prefix. */
const MAX_BODY_BYTES = 384_000;
/** The API assembles its payload; 1037 ms was measured on a runner. */
const PROVIDER_TIMEOUT_MS = 4000;
/** The audio language a row names, ignoring subtitle and multi-audio wording. */
export function rowLanguage(value) {
    const raw = String(value ?? '').trim();
    if (!raw || /subtitle|caption|\bsub\b|multi|dual|commentary/i.test(raw))
        return null;
    const languages = extractLanguageCodes(raw);
    if (languages.length !== 1)
        return null;
    const language = normalizeLang(languages[0]);
    if (!language.code || language.code === 'und')
        return null;
    return { code: language.code, label: language.label };
}
/**
 * Parse one API row into a candidate, or reject it.
 *
 * Unsafe, expired, or non-media rows are rejected. Missing or ambiguous audio
 * language labels do not discard a safe signed HLS row; its manifest can still
 * establish the actual tracks.
 */
export function parseCitadelRow(row, rank, now = Date.now()) {
    if (!row || typeof row !== 'object' || Array.isArray(row))
        return null;
    const item = row;
    if (typeof item.url !== 'string' || item.url.length > 8192)
        return null;
    const format = typeof item.format === 'string' ? item.format.trim().toLowerCase() : '';
    if (format !== 'hls')
        return null;
    if (item.isEmbed === true)
        return null;
    let url;
    try {
        url = new URL(item.url);
    }
    catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.username || url.password)
        return null;
    if (!CITADEL_HOST.test(url.hostname))
        return null;
    if (!CITADEL_PATH.test(url.pathname))
        return null;
    // The signature is the difference between a stream and a 403.
    const expires = Number(url.searchParams.get('Expires'));
    const signature = url.searchParams.get('Signature') ?? '';
    if (!Number.isSafeInteger(expires))
        return null;
    if (expires * 1000 <= now + 15_000)
        return null;
    if (url.searchParams.get('KeyName') !== 'Signature')
        return null;
    if (!/^[A-Za-z0-9_+=/-]{20,256}$/.test(signature))
        return null;
    const language = rowLanguage([item.language, item.quality, item.label].filter((v) => typeof v === 'string').join(' | '));
    // A safe signed HLS row stays eligible even when the provider's language
    // label is absent or ambiguous. The manifest probe can recover its tracks.
    const languageCode = language?.code ?? 'und';
    const qualityMatch = String(item.quality ?? item.label ?? '').match(/\b(2160|1440|1080|720|540|480|360)p\b/i);
    const quality = qualityMatch ? `${qualityMatch[1]}p` : 'auto';
    const stem = url.pathname.replace(/\/index_[a-z0-9_-]+\.m3u8$/i, '/index.m3u8');
    return {
        identity: `${url.origin}${stem}`,
        lang: languageCode,
        candidate: {
            // The query is dropped from the key: two rows for the same rendition differ
            // only by signature, and those are the same stream.
            key: `${url.origin}${stem}:${languageCode}`,
            fingerprint: `${stem}:${languageCode}:${quality}`,
            url: url.href,
            type: 'hls',
            quality,
            ...(language ? { claimedAudioLang: language.code, audioLabel: language.label } : {}),
            // A claim is only a provider hint; liveness replaces it with the playlist.
            headers: { 'User-Agent': UA, Referer: DEFAULT_REFERER, Origin: DEFAULT_REFERER.replace(/\/$/, '') },
            rank: rank,
        },
    };
}
/**
 * Pick every safe candidate from the bounded API payload. Duplicate renditions
 * with conflicting language labels are kept once with separate report fields so
 * they can remain useful source choices while their own manifest establishes truth.
 */
export function citadelCandidates(body, now = Date.now()) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
        return [];
    const data = body.data;
    if (!data || typeof data !== 'object' || Array.isArray(data))
        return [];
    const rows = data.sources;
    if (!Array.isArray(rows))
        return [];
    const parsed = rows
        .flatMap((row, index) => {
        const candidate = parseCitadelRow(row, index, now);
        return candidate ? [candidate] : [];
    });
    if (parsed.length === 0)
        return [];
    const byRendition = new Map();
    for (const row of parsed) {
        // Keep distinct signed rendition paths separate, while coalescing tokens
        // that differ only in query/signature for the same path.
        const renditionKey = `${row.identity}|${new URL(row.candidate.url).pathname}`;
        const group = byRendition.get(renditionKey) ?? [];
        group.push(row);
        byRendition.set(renditionKey, group);
    }
    const kept = [];
    for (const [renditionKey, group] of byRendition) {
        const languages = [...new Set(group.map(row => row.lang).filter(lang => lang !== 'und'))];
        const languageCode = languages.length === 1 ? languages[0] : 'und';
        const row = group.find(item => item.lang === languageCode) ?? group[0];
        const candidate = {
            ...row.candidate,
            key: `${renditionKey}:${languageCode}`,
            fingerprint: `${renditionKey}:${languageCode}:${row.candidate.quality}`,
        };
        if (languages.length > 1) {
            // Conflicting catalogue rows can be useful source-level choices, but
            // they do not prove that this URL carries multiple manifest tracks.
            // Preserve the reports separately so liveness can inspect the one
            // rendition and replace them with measured evidence when available.
            candidate.claimedAudioLangs = languages;
            delete candidate.claimedAudioLang;
            delete candidate.audioLabel;
        } else if (languageCode === 'und') {
            delete candidate.claimedAudioLang;
            delete candidate.audioLabel;
        } else {
            const language = normalizeLang(languageCode);
            candidate.claimedAudioLang = languageCode;
            candidate.audioLabel = language.label;
        }
        kept.push(candidate);
    }
    return kept.sort((a, b) => a.rank - b.rank);
}
/** Internal live-audit summary; never exposed in the player response. */
export function citadelCandidatesDetailed(body, now = Date.now()) {
    const data = body && typeof body === 'object' && !Array.isArray(body) ? body.data : null;
    const rows = data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.sources)
        ? data.sources
        : null;
    if (!rows) {
        return {
            candidates: [], payloadValid: false, rawRows: 0, parsedRows: 0,
            rejectedRows: 0, unlabelledRows: 0, duplicateRows: 0,
            conflictingLanguageRenditions: 0, unknownLanguageCandidates: 0,
            rowsBeyondFormerCap: 0, candidatesAddedBeyondFormerCap: 0, languages: [],
        };
    }
    const parsedRows = rows.flatMap((row, index) => {
        const parsed = parseCitadelRow(row, index, now);
        return parsed ? [parsed] : [];
    });
    const candidates = citadelCandidates(body, now);
    const renditionLanguages = new Map();
    for (const row of parsedRows) {
        const key = `${row.identity}|${new URL(row.candidate.url).pathname}`;
        const languages = renditionLanguages.get(key) ?? new Set();
        if (row.lang !== 'und') languages.add(row.lang);
        renditionLanguages.set(key, languages);
    }
    const firstForty = citadelCandidates({ data: { ...data, sources: rows.slice(0, 40) } }, now);
    const firstFortyKeys = new Set(firstForty.map(candidate => candidate.key));
    return {
        candidates,
        payloadValid: true,
        rawRows: rows.length,
        parsedRows: parsedRows.length,
        rejectedRows: rows.length - parsedRows.length,
        unlabelledRows: parsedRows.filter(row => row.lang === 'und').length,
        duplicateRows: parsedRows.length - candidates.length,
        conflictingLanguageRenditions: [...renditionLanguages.values()].filter(languages => languages.size > 1).length,
        unknownLanguageCandidates: candidates.filter(candidate =>
            !candidate.claimedAudioLang && !(candidate.claimedAudioLangs?.length)).length,
        rowsBeyondFormerCap: Math.max(0, rows.length - 40),
        candidatesAddedBeyondFormerCap: candidates.filter(candidate => !firstFortyKeys.has(candidate.key)).length,
        languages: [...new Set(parsedRows.map(row => row.lang).filter(lang => lang !== 'und'))],
    };
}
async function readJson(response, max) {
    if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => { });
        return null;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > max)
                return null;
            chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'));
    }
    catch {
        return null;
    }
    finally {
        await reader.cancel().catch(() => { });
    }
}
/** The API URL for one title. */
export function citadelUrl(query, apiBase = DEFAULT_API) {
    if (!/^\d{1,12}$/.test(query.tmdbId))
        return null;
    const url = new URL(apiBase);
    url.searchParams.set('provider', 'citadel');
    url.searchParams.set('id', query.tmdbId);
    if (query.type === 'tv') {
        const season = query.season ?? 1;
        const episode = query.episode ?? 1;
        url.searchParams.set('season', String(season));
        url.searchParams.set('episode', String(episode));
    }
    // Time-bucketed cache buster, as the measured lane used. A CDN-cached empty
    // body must not become "this title has no streams" for the next few minutes.
    url.searchParams.set('cb', String(Math.floor(Date.now() / 3_000_000)));
    return url.href;
}
export function createCitadelAdapter(options = {}) {
    const env = sourceEnv();
    const apiBase = options.apiBase ?? (env.ELFURA_CITADEL_API?.trim() || DEFAULT_API);
    const referer = options.referer ?? DEFAULT_REFERER;
    const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    return {
        id: 'source-1',
        label: 'Source 1',
        traits: [],
        enabled: () => (env.ELFURA_CITADEL_ENABLED ?? '1') !== '0',
        async resolve(query) {
            const url = citadelUrl(query, apiBase);
            if (!url)
                return { candidates: [] };
            const signal = query.signal
                ? AbortSignal.any([query.signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)])
                : AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
            try {
                const response = await fetchImpl(url, {
                    headers: {
                        'User-Agent': UA,
                        Accept: 'application/json, text/plain, */*',
                        Referer: referer,
                    },
                    // `manual`, as measured: a redirect from the provider is an answer we
                    // want to see (and refuse), not a network error to swallow.
                    redirect: 'manual',
                    signal,
                });
                const body = await readJson(response, MAX_BODY_BYTES);
                const candidates = citadelCandidates(body);
                if (candidates.length) {
                    console.log(`[elfura-citadel] ${query.type}/${query.tmdbId}: ${candidates.length} row(s)`);
                }
                return { candidates };
            }
            catch (error) {
                // A timeout is a lane we could not ask, not a lane that has nothing.
                const reason = error?.cause?.code ?? error?.name ?? 'error';
                console.warn(`[elfura-citadel] ${query.type}/${query.tmdbId}: ${reason}`);
                return { candidates: [] };
            }
        },
    };
}
