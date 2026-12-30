// @ts-nocheck
import { sourceEnv } from './index.js';
import { extractLanguageCodes, normalizeLang } from './lang.js';
import { isSafeUpstreamUrl } from '../security.js';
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
/**
 * Source-1 v2 fan-out knobs. Discovery is the shared front door at
 * `/api/providers`; the join window after the citadel answer bounds how long
 * the extra backends may add to resolve latency (late-wave still exists, but
 * the citadel-first path must not regress its ~1.1 s measured arrival).
 */
const DISCOVERY_TIMEOUT_MS = 900;
const FANOUT_TIMEOUT_MS = 3000;
const FANOUT_JOIN_MS = 900;
const DISCOVERY_CACHE_MS = 300_000;
const MAX_FANOUT_PROVIDERS = 30;
/** The observed corsflix wrapper: `/m3u8?url=…&headers=…` and `/proxy?url=…`. */
const RIVE_WRAPPER_HOST = /^cors\.corsflix\.net$/i;
const RIVE_WRAPPER_PATH = /^\/(?:m3u8|proxy)$/;
const CARRIED_HEADER_NAMES = { referer: 'Referer', origin: 'Origin', 'user-agent': 'User-Agent' };
/**
 * Static backend order: the 2026-12-15 live `/api/providers` observation first,
 * then the PlayTorrio/nuvio fallback names that were not in that snapshot.
 * Mirrors kunai's static-fallback pattern for a slow or blocked front door.
 */
const STATIC_PROVIDERS = [
    'astron', 'arcturus', 'electra', 'ionis', 'armis', 'ridge', 'riona', 'faye',
    'rune', 'fortress', 'kismet', 'lumen', 'horizon', 'auris', 'pulse', 'bellatrix',
    'primetime', 'primevids', 'citadel', 'asiacloud',
    'apex', 'solstice', 'quasar', 'flowcast', 'guru', 'hindicast',
];
const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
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
function qualityOf(row) {
    const match = String(row.quality ?? row.label ?? '').match(/\b(2160|1440|1080|720|540|480|360)p\b/i);
    return match ? `${match[1]}p` : 'auto';
}
function languageOfRow(row) {
    return rowLanguage([row.language, row.quality, row.label].filter((v) => typeof v === 'string').join(' | '));
}
function defaultHeaders() {
    return { 'User-Agent': UA, Referer: DEFAULT_REFERER, Origin: DEFAULT_REFERER.replace(/\/$/, '') };
}
/**
 * Parse one API row into a candidate, or reject it (citadel-host rows only).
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
    const language = languageOfRow(item);
    // A safe signed HLS row stays eligible even when the provider's language
    // label is absent or ambiguous. The manifest probe can recover its tracks.
    const languageCode = language?.code ?? 'und';
    const quality = qualityOf(item);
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
            headers: defaultHeaders(),
            rank: rank,
        },
    };
}
/**
 * Decode the corsflix wrapper (`/m3u8?url=…` / `/proxy?url=…`) into its inner
 * target plus the wrapper's bounded playback headers. Returns null for anything
 * that is not a well-formed wrapper pointing at a safe https target.
 *
 * The wrapper URL itself stays the playback URL: it was measured serving real
 * HLS (200) where inner targets can be unsigned or host-restricted.
 */
export function unwrapRiveWrapper(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length > 8192)
        return null;
    let wrapper;
    try {
        wrapper = new URL(rawUrl);
    }
    catch {
        return null;
    }
    if (wrapper.protocol !== 'https:' || wrapper.username || wrapper.password)
        return null;
    if (!RIVE_WRAPPER_HOST.test(wrapper.hostname) || !RIVE_WRAPPER_PATH.test(wrapper.pathname))
        return null;
    const innerRaw = wrapper.searchParams.get('url');
    if (!innerRaw || innerRaw.length > 4096 || !innerRaw.startsWith('https://'))
        return null;
    let inner;
    try {
        inner = new URL(innerRaw);
    }
    catch {
        return null;
    }
    if (inner.protocol !== 'https:' || inner.username || inner.password)
        return null;
    // Same upstream safety contract as the relay's fetch path.
    if (!isSafeUpstreamUrl(inner.href))
        return null;
    const carried = {};
    const rawHeaders = wrapper.searchParams.get('headers');
    if (rawHeaders && rawHeaders.length <= 8192) {
        let parsed;
        try {
            parsed = JSON.parse(rawHeaders);
        }
        catch {
            parsed = null;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [key, value] of Object.entries(parsed)) {
                const mapped = CARRIED_HEADER_NAMES[String(key).toLowerCase()];
                if (!mapped)
                    continue;
                if (typeof value !== 'string' || value.length > 512 || /[\r\n]/.test(value))
                    continue;
                carried[mapped] = value;
            }
        }
    }
    // Identity comes from the inner target so the same file behind different
    // wrapper paths groups as one rendition; the playback URL stays the wrapper.
    return {
        wrapperUrl: wrapper.href,
        innerUrl: inner.href,
        identity: `${wrapper.origin}${wrapper.pathname}?u=${encodeURIComponent(inner.href)}`,
        headers: carried,
    };
}
/**
 * Parse one API row from ANY source-1 backend into a candidate, or reject it.
 *
 * Three accepted shapes: citadel's signed CDN rows (exact legacy rules),
 * corsflix-wrapped rows (wrapper stays the playback URL), and direct https HLS
 * rows on other backends (e.g. primevids' ngcloud CDN). Everything else —
 * mp4, embeds, unsafe targets, non-hls formats — is rejected as before.
 */
export function parseRiveRow(row, rank, now = Date.now()) {
    if (!row || typeof row !== 'object' || Array.isArray(row))
        return null;
    const format = typeof row.format === 'string' ? row.format.trim().toLowerCase() : '';
    if (format !== 'hls')
        return null;
    if (row.isEmbed === true)
        return null;
    if (typeof row.url !== 'string' || row.url.length > 8192)
        return null;
    const wrapper = unwrapRiveWrapper(row.url);
    if (wrapper) {
        const language = languageOfRow(row);
        const languageCode = language?.code ?? 'und';
        const quality = qualityOf(row);
        const headers = { ...defaultHeaders(), ...wrapper.headers };
        return {
            identity: wrapper.identity,
            lang: languageCode,
            candidate: {
                key: `${wrapper.identity}:${languageCode}`,
                fingerprint: `${wrapper.identity}:${languageCode}:${quality}`,
                url: wrapper.wrapperUrl,
                type: 'hls',
                quality,
                ...(language ? { claimedAudioLang: language.code, audioLabel: language.label } : {}),
                headers,
                rank: rank,
            },
        };
    }
    let url;
    try {
        url = new URL(row.url);
    }
    catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.username || url.password)
        return null;
    if (CITADEL_HOST.test(url.hostname))
        return parseCitadelRow(row, rank, now);
    // Direct row on another backend: no citadel signature scheme, but the same
    // upstream safety floor the relay enforces.
    if (!isSafeUpstreamUrl(url.href))
        return null;
    if (/\.(?:mp4|m4v|webm|mkv|mov)$/i.test(url.pathname))
        return null;
    const language = languageOfRow(row);
    const languageCode = language?.code ?? 'und';
    const quality = qualityOf(row);
    const stem = url.pathname.replace(/\/index_[a-z0-9_-]+\.m3u8$/i, '/index.m3u8');
    return {
        identity: `${url.origin}${stem}`,
        lang: languageCode,
        candidate: {
            key: `${url.origin}${stem}:${languageCode}`,
            fingerprint: `${stem}:${languageCode}:${quality}`,
            url: url.href,
            type: 'hls',
            quality,
            ...(language ? { claimedAudioLang: language.code, audioLabel: language.label } : {}),
            headers: defaultHeaders(),
            rank: rank,
        },
    };
}
/**
 * Group parsed rows into candidates: coalesce tokens that differ only in
 * query/signature for the same path, keep distinct renditions separate, and
 * preserve conflicting language claims as reported metadata. Ranks decide the
 * probe order (citadel-first when the fan-out assigns bases).
 */
function finalizeRiveRows(parsedRows) {
    if (parsedRows.length === 0)
        return [];
    const byRendition = new Map();
    for (const row of parsedRows) {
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
        }
        else if (languageCode === 'und') {
            delete candidate.claimedAudioLang;
            delete candidate.audioLabel;
        }
        else {
            const language = normalizeLang(languageCode);
            candidate.claimedAudioLang = languageCode;
            candidate.audioLabel = language.label;
        }
        kept.push(candidate);
    }
    return kept.sort((a, b) => a.rank - b.rank);
}
/**
 * Pick every safe candidate from one backend payload (legacy contract: the
 * citadel body). Duplicate renditions with conflicting language labels are kept
 * once with separate report fields so they can remain useful source choices
 * while their own manifest establishes truth.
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
    const parsedRows = rows
        .flatMap((row, index) => {
        const candidate = parseRiveRow(row, index, now);
        return candidate ? [candidate] : [];
    });
    return finalizeRiveRows(parsedRows);
}
/**
 * Merge several backend payloads into one candidate list. `entries` are in
 * probe-priority order — citadel first (base rank 0, byte-identical to the
 * legacy single-body ranking) — with each later backend stepped by 1000 so the
 * fan-out can only add behind what source-1 already served.
 */
export function riveCandidates(entries, now = Date.now()) {
    if (!Array.isArray(entries))
        return [];
    const parsedRows = [];
    for (const [order, entry] of entries.entries()) {
        const rows = entry?.body?.data?.sources;
        if (!Array.isArray(rows))
            continue;
        const base = order * 1000;
        rows.forEach((row, index) => {
            const candidate = parseRiveRow(row, base + index, now);
            if (candidate)
                parsedRows.push(candidate);
        });
    }
    return finalizeRiveRows(parsedRows);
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
        const candidate = parseRiveRow(row, index, now);
        return candidate ? [candidate] : [];
    });
    const candidates = citadelCandidates(body, now);
    const renditionLanguages = new Map();
    for (const row of parsedRows) {
        const key = `${row.identity}|${new URL(row.candidate.url).pathname}`;
        const languages = renditionLanguages.get(key) ?? new Set();
        if (row.lang !== 'und')
            languages.add(row.lang);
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
/** The URL for one title on one backend. `cb` only where it was measured (citadel/primevids). */
export function providerUrl(query, provider, apiBase = DEFAULT_API) {
    if (!/^\d{1,12}$/.test(query.tmdbId))
        return null;
    if (!PROVIDER_NAME_RE.test(provider))
        return null;
    const url = new URL(apiBase);
    url.searchParams.set('provider', provider);
    url.searchParams.set('id', query.tmdbId);
    if (query.type === 'tv') {
        const season = query.season ?? 1;
        const episode = query.episode ?? 1;
        url.searchParams.set('season', String(season));
        url.searchParams.set('episode', String(episode));
    }
    // Time-bucketed cache buster, as the measured lane used. A CDN-cached empty
    // body must not become "this title has no streams" for the next few minutes.
    if (provider === 'citadel' || provider === 'primevids')
        url.searchParams.set('cb', String(Math.floor(Date.now() / 3_000_000)));
    return url.href;
}
/** The API URL for one title (legacy export; citadel lane). */
export function citadelUrl(query, apiBase = DEFAULT_API) {
    return providerUrl(query, 'citadel', apiBase);
}
/** The backend discovery endpoint derived from the provider API base. */
export function providersUrl(apiBase = DEFAULT_API) {
    return new URL('/api/providers', apiBase).href;
}
const providerListCache = new Map();
/**
 * Live backend list from `/api/providers`. Returns the cached list on a slow
 * or broken front door, else null so the caller falls back to the static list.
 */
async function discoverProviders(fetchImpl, apiBase) {
    const origin = new URL(apiBase).origin;
    const cached = providerListCache.get(origin);
    if (cached && Date.now() - cached.at < DISCOVERY_CACHE_MS)
        return cached.list;
    try {
        const response = await fetchImpl(providersUrl(apiBase), {
            headers: {
                'User-Agent': UA,
                Accept: 'application/json, text/plain, */*',
                Referer: DEFAULT_REFERER,
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        });
        const body = await readJson(response, 16_384);
        const raw = Array.isArray(body) ? body : (body && typeof body === 'object' ? body.data : null);
        if (Array.isArray(raw)) {
            const list = raw.map(String).filter(name => PROVIDER_NAME_RE.test(name));
            if (list.length) {
                providerListCache.set(origin, { list, at: Date.now() });
                return list;
            }
        }
    }
    catch {
        // fall through to the stale cache / static list
    }
    return cached ? cached.list : null;
}
/** Wait for up to `ms`, returning fulfilled values as they arrive (partial on timeout). */
async function settleWithin(promises, ms) {
    const out = [];
    let left = promises.length;
    if (left === 0)
        return out;
    await new Promise((resolveJoin) => {
        const timer = setTimeout(resolveJoin, ms);
        const one = (value) => {
            out.push(value);
            left -= 1;
            if (left === 0) {
                clearTimeout(timer);
                resolveJoin();
            }
        };
        for (const promise of promises)
            promise.then(one, () => one(null));
    });
    return out.filter(Boolean);
}
export function createCitadelAdapter(options = {}) {
    const env = sourceEnv();
    const apiBase = options.apiBase ?? (env.ELFURA_CITADEL_API?.trim() || DEFAULT_API);
    const referer = options.referer ?? DEFAULT_REFERER;
    const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    // An explicit provider pin (live audits) means "this lane only": no
    // discovery, no fan-out.
    const pinnedProviders = Array.isArray(options.providers)
        ? options.providers.filter(name => PROVIDER_NAME_RE.test(name))
        : null;
    const headersFor = () => ({
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
        Referer: referer,
    });
    const ask = (href, timeoutMs, baseSignal) => {
        if (!href)
            return Promise.resolve(null);
        const signal = baseSignal
            ? AbortSignal.any([baseSignal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs);
        return fetchImpl(href, {
            headers: headersFor(),
            // `manual`, as measured: a redirect from the provider is an answer we
            // want to see (and refuse), not a network error to swallow.
            redirect: 'manual',
            signal,
        })
            .then(response => readJson(response, MAX_BODY_BYTES))
            .catch(() => null);
    };
    return {
        id: 'source-1',
        label: 'Source 1',
        traits: [],
        enabled: () => (env.ELFURA_CITADEL_ENABLED ?? '1') !== '0',
        async resolve(query) {
            const citadelHref = citadelUrl(query, apiBase);
            if (!citadelHref)
                return { candidates: [] };
            const startedAt = Date.now();
            // t0: citadel (the legacy lane, unchanged URL/timeout) races the
            // static-list fan-out; discovery upgrades the list when it answers.
            const baseSignal = query.signal;
            const citadelEntry = ask(citadelHref, PROVIDER_TIMEOUT_MS, baseSignal)
                .then(body => ({ seq: -1, provider: 'citadel', body }));
            const fired = new Map();
            let fireSeq = 0;
            const fire = (provider) => {
                if (provider === 'citadel' || fired.size >= MAX_FANOUT_PROVIDERS || fired.has(provider))
                    return;
                const href = providerUrl(query, provider, apiBase);
                if (!href)
                    return;
                const seq = fireSeq++;
                fired.set(provider, ask(href, FANOUT_TIMEOUT_MS, baseSignal)
                    .then(body => ({ seq, provider, body })));
            };
            if (pinnedProviders) {
                for (const provider of pinnedProviders)
                    fire(provider);
            }
            else {
                for (const provider of STATIC_PROVIDERS)
                    fire(provider);
                discoverProviders(fetchImpl, apiBase).then(live => {
                    // Late discovery only ever ADDS backends; the static wave
                    // already covers a dead front door.
                    if (!live || pinnedProviders)
                        return;
                    for (const provider of live)
                        fire(provider);
                }).catch(() => { });
            }
            const citadelResult = await citadelEntry;
            const fanResults = await settleWithin([...fired.values()], FANOUT_JOIN_MS);
            const entries = [citadelResult, ...fanResults.sort((a, b) => a.seq - b.seq)];
            const candidates = riveCandidates(entries.map((entry, order) => ({ body: entry.body, order })), Date.now());
            const answered = entries.filter(entry => Array.isArray(entry.body?.data?.sources)).length;
            if (candidates.length) {
                console.log(`[elfura-citadel] ${query.type}/${query.tmdbId}: ${candidates.length} row(s) via ${answered}/${Math.max(1, fired.size + 1)} backend(s) in ${Date.now() - startedAt}ms`);
            }
            return { candidates };
        },
    };
}
