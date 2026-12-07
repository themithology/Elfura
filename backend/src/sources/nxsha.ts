// @ts-nocheck
/**
 * Source 3 — Nxsha's dynamically advertised server lanes.
 *
 * The API can expose different server/language lanes for different titles. Do
 * not use a measured-title allowlist or a fixed lane slice: query every distinct
 * server the API advertises and keep every safe media row, even when its audio
 * language is unknown. Manifest probes can still discover the actual tracks.
 *
 * Every returned URL remains subject to HTTPS/public-target, media-type, and
 * relay-ticket validation. Provider names and raw URLs never reach the player.
 */
import crypto from 'node:crypto';
import { sourceEnv } from './index.js';
import { extractLanguageCodes } from './lang.js';
const DEFAULT_ORIGIN = 'https://nxsha.space';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
/** Public front-end passphrases, current first. They rotate on redeploy. */
export const PASSES = [
    '38c8cd65d781936f4b9fe1fd985234fd7335699855051abf76ea3493bcfc0120',
    'f4488ab4da401203d23baa129fc546153898162524635d6776826d0c867ccaa3',
    'S8x!Jk4ZP1uG8$my',
];
/** A measured Nxsha edge that needs the site's Referer on its first request. */
const OWN_EDGE = /(?:^|\.)nxstreamhub\.workers\.dev$/i;
/**
 * The headers a row may ask the player to send.
 *
 * nxsha hands out per-row headers because its media hosts check Referer/Origin,
 * and dropping them makes every candidate unplayable — which is exactly how the
 * contract failed this adapter the first time. The allowlist is narrow on
 * purpose: a provider must not be able to inject an arbitrary header into the
 * proxy, and only these three are ever consulted by a CDN.
 */
function rowHeaders(raw) {
    if (!raw || typeof raw !== 'object')
        return undefined;
    const out = { 'User-Agent': UA };
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value !== 'string' || !value || value.length > 2048 || /[\r\n]/.test(value))
            continue;
        if (/^referer$/i.test(key))
            out.Referer = value;
        else if (/^origin$/i.test(key))
            out.Origin = value;
        else if (/^user-agent$/i.test(key))
            out['User-Agent'] = value;
    }
    return out;
}
/**
 * Headers to send with a row's manifest.
 *
 * MEASURED, one header at a time, on catflix.nxstreamhub.workers.dev:
 *
 *   bare (User-Agent only)   403   9B  Forbidden
 *   + Referer                200   70182B  #EXTM3U
 *   + Origin                 403
 *   + Accept                 403
 *   + Range                  403
 *   + row headers only       403   <- the API ships `{}` for these rows
 *
 * The live Naruto audit found the same pattern on all three advertised rows:
 * the current headers returned 403, while `Referer: https://nxsha.space/` returned
 * a valid playlist; a Referer or Origin based on the media host did not. The API
 * supplies no Referer for those rows. The fallback is the provider's own origin,
 * which is what its browser player would send, not a borrowed credential or a
 * spoof of another site.
 */
function candidateHeaders(row, origin) {
    const headers = rowHeaders(row.headers) ?? { 'User-Agent': UA };
    if (headers.Referer)
        return headers;
    // This edge was measured to require the site Referer on its first request.
    // Other hosts are tried bare first; the ticket carries a separate site
    // Referer that the relay uses only after a 403.
    if (OWN_EDGE.test(hostOfRow(row)))
        headers.Referer = `${origin}/`;
    return headers;
}
function siteFallbackReferer(origin) {
    try {
        const site = new URL(origin);
        if (site.protocol !== 'https:' || site.username || site.password)
            return undefined;
        return `${site.origin}/`;
    }
    catch {
        return undefined;
    }
}
/** The host a row points at, without constructing a URL twice. */
function hostOfRow(row) {
    try {
        return new URL(String(row.url ?? '')).hostname.toLowerCase();
    }
    catch {
        return '';
    }
}
// Every distinct, safely representable advertisement is queried. Body size and
// per-request timeouts bound this; there is no lane or row count slice.
const MAX_BODY_BYTES = 1_000_000;
const PROVIDER_TIMEOUT_MS = 8000;
/**
 * Hard wall-clock bound for the encrypted server-list call. A list answer that
 * needs longer than this is not a healthy upstream; waiting for it only
 * delayed every other source's wave behind one stalled request.
 */
const SERVER_LIST_TIMEOUT_MS = 6000;
/**
 * Hard wall-clock bound for the whole per-lane fan-out, shared across lanes.
 * Promise.all used to hold the response until the SLOWEST advertised lane
 * settled, which on a bad day pinned Source 3 at 8s (list) + 8s (lanes) = 16s
 * — and its unverified pile then surfaced as a failing second wave. Lanes
 * that answer inside this window are kept; lanes that hang are abandoned
 * instead of holding the wave hostage. Healthy lanes answer in a second or
 * two, so their results are unaffected.
 */
const LANE_FANOUT_MS = 5000;
const MAX_LANE_NAME_LENGTH = 128;
const UNKNOWN_AUDIO_MODE_CONFLICTS = new WeakSet();

/**
 * Parse the live server list without an allowlist. Repeated exact identifiers
 * are queried once but counted, and malformed entries are returned for explicit
 * diagnostics rather than disappearing in a filter.
 */
export function advertisedLanes(servers) {
    const lanes = [];
    const counts = new Map();
    const invalid = [];
    if (!Array.isArray(servers)) {
        return { lanes, invalid: [{ index: -1, reason: 'invalid-server-list' }], duplicates: [] };
    }
    for (let index = 0; index < servers.length; index++) {
        const entry = servers[index];
        const lane = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry.scraper : undefined;
        if (typeof lane !== 'string' || lane.trim().length === 0 || lane.length > MAX_LANE_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(lane)) {
            invalid.push({ index, reason: 'invalid-lane-identifier' });
            continue;
        }
        counts.set(lane, (counts.get(lane) ?? 0) + 1);
        if (counts.get(lane) === 1) lanes.push(lane);
    }
    const duplicates = [...counts].filter(([, count]) => count > 1).map(([lane, count]) => ({ lane, count }));
    return { lanes, invalid, duplicates };
}
/* ── the envelope ──────────────────────────────────────────────────────────── */
function derive(salt, pass) {
    let material = Buffer.alloc(0);
    let previous = Buffer.alloc(0);
    while (material.length < 48) {
        previous = crypto.createHash('md5').update(Buffer.concat([previous, Buffer.from(pass), salt])).digest();
        material = Buffer.concat([material, previous]);
    }
    return { key: material.subarray(0, 32), iv: material.subarray(32, 48) };
}
/** Seal a request body the way the site's own client does. */
export function seal(body, pass = PASSES[0]) {
    const salt = crypto.randomBytes(8);
    const { key, iv } = derive(salt, pass);
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    const plain = JSON.stringify({
        ...body,
        _req_ts: Date.now(),
        _req_salt: crypto.randomBytes(6).toString('base64url'),
    });
    return Buffer.concat([
        Buffer.from('Salted__'),
        salt,
        cipher.update(plain),
        cipher.final(),
    ]).toString('base64url');
}
/**
 * Open an envelope with one known passphrase.
 *
 * Throws, and the caller distinguishes the reasons: a `bad-magic` means the reply
 * was a stub rather than a sealed payload, and a decrypt failure means the site
 * rotated its key. Collapsing those into one error is what makes a rotation look
 * like an outage.
 */
export function open(input, pass) {
    if (!/^[A-Za-z0-9_-]+$/.test(input))
        throw new Error('not-base64url');
    const bytes = Buffer.from(input, 'base64url');
    if (bytes.length < 32)
        throw new Error('too-short');
    if (bytes.subarray(0, 8).toString() !== 'Salted__')
        throw new Error('bad-magic');
    const { key, iv } = derive(bytes.subarray(8, 16), pass);
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    const plain = Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString('utf8');
    return JSON.parse(plain);
}
/** The first known passphrase that opens this payload. */
export function openAny(input) {
    for (const pass of PASSES) {
        try {
            return { payload: open(input, pass), pass };
        }
        catch {
            /* next */
        }
    }
    return null;
}
/* ── payload → candidates ──────────────────────────────────────────────────── */
/** Quality as the provider declares it, normalised to the board's `NNNp` shape. */
export function qualityOf(raw) {
    const text = String(raw ?? '').normalize('NFKC');
    const dimensionHeight = text.match(/\b\d{3,5}\s*[x×]\s*(4320|2160|1440|1080|960|720|576|540|480|360|240)\b/i)?.[1];
    const labelledHeight = text.match(/\b(4320|2160|1440|1080|960|720|576|540|480|360|240)p?\b/i)?.[1];
    const height = dimensionHeight ?? labelledHeight;
    if (height) return `${height}p`;
    if (/\b8\s*k\b/i.test(text)) return '4320p';
    if (/\b(?:4\s*k|uhd|ultra[\s._-]*hd)\b/i.test(text)) return '2160p';
    return 'auto';
}
/** A generic API quality value must not mask a useful resolution in its label. */
function rowQuality(row) {
    const quality = qualityOf(row.quality);
    return quality !== 'auto' ? quality : qualityOf(row.label);
}
/**
 * Stream rows → candidates, keeping unknown-language media and counting every
 * row that has to be rejected. Exported for deterministic regression coverage.
 */
function mergeDuplicateCandidate(existing, incoming) {
    const langs = [...new Set([
        ...(existing.availableAudioLangs ?? []),
        ...(existing.claimedAudioLangs ?? []),
        ...(existing.claimedAudioLang ? [existing.claimedAudioLang] : []),
        ...(incoming.availableAudioLangs ?? []),
        ...(incoming.claimedAudioLangs ?? []),
        ...(incoming.claimedAudioLang ? [incoming.claimedAudioLang] : []),
    ])];
    const merged = { ...existing };
    if (langs.length > 1) {
        // These are provider labels, not verified manifest tracks. Keep them
        // separate so the source list can show the claim without offering it as
        // a selectable multi-audio layout.
        merged.claimedAudioLangs = langs;
        delete merged.claimedAudioLang;
        delete merged.availableAudioLangs;
    }
    else if (langs.length === 1) {
        if (!merged.claimedAudioLang) merged.claimedAudioLang = langs[0];
        delete merged.claimedAudioLangs;
        delete merged.availableAudioLangs;
    }
    if (existing.quality === 'auto' && incoming.quality !== 'auto') merged.quality = incoming.quality;
    if (incoming.audioLayoutHint === 'multi' || incoming.audioLabel === 'Multi-Audio') {
        merged.audioLayoutHint = 'multi';
        merged.audioLabel = 'Multi-Audio';
        UNKNOWN_AUDIO_MODE_CONFLICTS.delete(merged);
    }
    else if (langs.length === 0 && merged.audioLabel !== 'Multi-Audio') {
        const modeConflict = UNKNOWN_AUDIO_MODE_CONFLICTS.has(existing) || UNKNOWN_AUDIO_MODE_CONFLICTS.has(incoming);
        const explicitModes = new Set([existing.audioLabel, incoming.audioLabel]
            .filter((label) => label === 'Dub' || label === 'Sub'));
        if (modeConflict || explicitModes.size > 1) {
            delete merged.audioLabel;
            UNKNOWN_AUDIO_MODE_CONFLICTS.add(merged);
        }
        else if (!merged.audioLabel && explicitModes.size === 1) merged.audioLabel = [...explicitModes][0];
    }
    // Duplicate URLs can be advertised with different per-row headers. Keep the
    // first row's values when present, but do not lose a useful Referer from a
    // later duplicate.
    merged.headers = { ...(incoming.headers ?? {}), ...(existing.headers ?? {}) };
    if (incoming.fallbackReferer && !merged.fallbackReferer) merged.fallbackReferer = incoming.fallbackReferer;
    const diagnosticLanes = [...new Set([
        ...(existing.diagnosticLanes ?? (existing.diagnosticLane ? [existing.diagnosticLane] : [])),
        ...(incoming.diagnosticLanes ?? (incoming.diagnosticLane ? [incoming.diagnosticLane] : [])),
    ])];
    if (diagnosticLanes.length) {
        merged.diagnosticLanes = diagnosticLanes;
        merged.diagnosticLane = existing.diagnosticLane ?? diagnosticLanes[0];
    }
    return merged;
}

/**
 * Parse every safe media row and report why anything was rejected. Rows with no
 * readable language are retained with unknown audio; this lets manifest probing
 * discover tracks rather than making a language-parser miss hide a server.
 */
export function nxCandidatesDetailed(payload, origin = DEFAULT_ORIGIN) {
    const fallbackReferer = siteFallbackReferer(origin);
    const payloadValid = Array.isArray(payload?.sources);
    const rows = payloadValid ? payload.sources : [];
    const out = [];
    const byUrl = new Map();
    const languages = new Set();
    const rejected = {};
    let unlabelled = 0;
    let multiClaims = 0;
    let duplicateRows = 0;
    const reject = (reason) => { rejected[reason] = (rejected[reason] ?? 0) + 1; };

    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            reject('invalid-row');
            continue;
        }
        const rawUrl = typeof row.url === 'string' ? row.url : typeof row.org_uri === 'string' ? row.org_uri : '';
        if (!rawUrl || rawUrl.length > 8192) {
            reject('missing-url');
            continue;
        }
        let url;
        try {
            url = new URL(rawUrl, origin);
        }
        catch {
            reject('invalid-url');
            continue;
        }
        if (url.protocol !== 'https:') {
            reject('non-https');
            continue;
        }
        if (url.username || url.password) {
            reject('credentialed-url');
            continue;
        }
        const declared = `${String(row.type ?? '')} ${String(row.format ?? '')}`.toLowerCase();
        if (row.isEmbed === true || /\bembed\b/i.test(declared)) {
            reject('embed');
            continue;
        }
        let type;
        if (/\.m3u8(?:[?#]|$)/i.test(url.href) || /\b(?:hls|m3u8|mpegurl)\b/i.test(declared)) type = 'hls';
        else if (/\.mpd(?:[?#]|$)/i.test(url.href) || /\b(?:dash|mpd)\b/i.test(declared)) type = 'dash';
        else if (/\.mp4(?:[?#]|$)/i.test(url.href) || /\bmp4\b/i.test(declared)) type = 'mp4';
        else {
            reject('unknown-media-type');
            continue;
        }

        const langs = rowLanguages(row);
        const multi = claimsMultiAudio(row);
        const unknownMode = unknownAudioModeLabel(row, langs, multi);
        const headers = candidateHeaders({ ...row, url: url.href }, origin);
        const quality = rowQuality(row);
        const candidate = {
            key: url.href,
            type,
            url: url.href,
            quality,
            rank: 30 + out.length,
            ...(headers ? { headers } : {}),
            ...(fallbackReferer ? { fallbackReferer } : {}),
            ...(type === 'mp4' ? { probeMp4Audio: true } : {}),
            ...(langs.length === 1 ? { claimedAudioLang: langs[0] } : {}),
            ...(langs.length > 1 ? { claimedAudioLangs: langs } : {}),
            // Keep an explicit unknown-language Dub/Sub row eligible and visibly
            // marked as such; this is not used as a language guess or `audioVariant`.
            ...(multi ? { audioLayoutHint: 'multi' } : unknownMode ? { audioLabel: unknownMode } : {}),
        };
        if (langs.length === 0) unlabelled++;
        if (multi || langs.length > 1) multiClaims++;
        for (const lang of langs) languages.add(lang);

        const previous = byUrl.get(candidate.url);
        if (previous) {
            duplicateRows++;
            byUrl.set(candidate.url, mergeDuplicateCandidate(previous, candidate));
            continue;
        }
        byUrl.set(candidate.url, candidate);
        out.push(candidate);
    }

    // Preserve the original candidate order while replacing duplicate rows with
    // their merged language/header evidence.
    const candidates = out.map(candidate => byUrl.get(candidate.url));
    return {
        candidates,
        payloadValid,
        rawRows: rows.length,
        accepted: candidates.length,
        unlabelled,
        multiClaims,
        duplicateRows,
        languages: [...languages],
        rejected,
    };
}

export function nxCandidates(payload, origin = DEFAULT_ORIGIN) {
    return nxCandidatesDetailed(payload, origin).candidates;
}
/* ── reading a row's language ──────────────────────────────────────────────── */
/**
 * Every language a row names, normalised.
 *
 * The live API's language hints arrive inside `label`/`quality` text rather
 * than a dedicated language property. Audited shapes include standalone
 * language names, mixed lane/quality labels, product labels, and filenames such
 * as `Naruto ... [EN+JA].mkv`. The latter is a bracketed compact language list,
 * not a separate `audioLanguages` field.
 *
 * The shared extractor scans only explicit BCP-47 codes and runtime-known
 * language names inside those labels. It can recover languages beside quality
 * and lane metadata without turning `hguider` or `1080p` into fake languages.
 */
export function rowLanguages(row) {
    const values = [row.label, row.language, row.quality]
        .filter((value) => typeof value === 'string' && value.trim() !== '');
    const out = [];
    for (const value of values) {
        for (const code of extractLanguageCodes(value)) {
            if (!out.includes(code)) out.push(code);
        }
    }
    return out;
}
/**
 * A row that claims multiple audio without naming each language. Keep it as a
 * provider claim, not verified language evidence: the manifest probe must
 * discover the actual tracks, and a measured single-track manifest overrides it.
 * This also ensures an otherwise unlabeled MULTI row is not discarded before
 * the manifest can be inspected.
 */
const MULTI_CLAIM = /\bmulti(?:-?audio)?\b/i;
export function claimsMultiAudio(row) {
    const text = `${row.label ?? ''} ${row.quality ?? ''}`;
    if (!MULTI_CLAIM.test(text))
        return false;
    // The words themselves are the provider claim; language extraction is handled
    // separately and the manifest still has to prove the actual audio layout.
    return true;
}
/** Preserve an explicit dub/sub mode hint without guessing its language. */
function unknownAudioModeLabel(row, languages, multi) {
    if (languages.length || multi)
        return undefined;
    const text = [row.label, row.language, row.quality]
        .filter((value) => typeof value === 'string')
        .join(' ')
        .normalize('NFKC');
    const dub = /\bdub(?:bed)?\b/i.test(text);
    const sub = /\b(?:sub|subbed|subtitled)\b/i.test(text);
    // Conflicting mode words are not evidence either way.
    if (dub === sub)
        return undefined;
    return dub ? 'Dub' : 'Sub';
}
/** One sealed API call, bounded in size and time. */
async function ask(origin, endpoint, body, signal, fetchImpl, timeoutMs = PROVIDER_TIMEOUT_MS) {
    const url = `${origin}/api/${endpoint}?q=${encodeURIComponent(seal(body))}`;
    const requestTimeout = AbortSignal.timeout(timeoutMs);
    // Both limits matter: the caller may cancel the whole resolve early, while
    // this adapter also caps each individual provider request when diagnostics or
    // another caller supplies a longer-lived signal.
    const requestSignal = signal ? AbortSignal.any([signal, requestTimeout]) : requestTimeout;
    try {
        const response = await fetchImpl(url, {
            headers: {
                'User-Agent': UA,
                Accept: 'application/json',
                Referer: `${origin}/`,
                Origin: origin,
            },
            signal: requestSignal,
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => { });
            return { payload: null, reason: `http=${response.status}` };
        }
        const declared = Number(response.headers.get('content-length') || 0);
        if (declared > MAX_BODY_BYTES) {
            await response.body?.cancel().catch(() => { });
            return { payload: null, reason: 'oversized' };
        }
        const text = await response.text();
        if (text.length > MAX_BODY_BYTES)
            return { payload: null, reason: 'oversized' };
        let envelope;
        try {
            envelope = JSON.parse(text)._hash;
        }
        catch {
            return { payload: null, reason: 'not-json' };
        }
        if (typeof envelope !== 'string')
            return { payload: null, reason: 'no-envelope' };
        const opened = openAny(envelope);
        // A payload that no known key opens is a rotation, not an empty catalogue.
        return opened ? { payload: opened.payload } : { payload: null, reason: 'key-rotated' };
    }
    catch (error) {
        return { payload: null, reason: error instanceof Error ? error.name : 'failed' };
    }
}
function addDiagnostic(query, entry) {
    query.diag?.push({ adapter: 'source-3', ...entry });
}

function rejectedRowCount(rejected) {
    return Object.values(rejected ?? {}).reduce((sum, count) => sum + count, 0);
}

export function createNxshaAdapter(options = {}) {
    const env = sourceEnv();
    const origin = (options.origin ?? env.ELFURA_NXSHA_ORIGIN?.trim() ?? DEFAULT_ORIGIN).replace(/\/+$/, '');
    const fetchImpl = options.fetchImpl ?? fetch;
    // Optional in-process observation hook used only by the live audit; it never
    // enters playback responses or production diagnostics.
    const onAuditRow = typeof options.onAuditRow === 'function' ? options.onAuditRow : null;
    const requestTimeoutMs = Number.isSafeInteger(options.requestTimeoutMs) && options.requestTimeoutMs > 0
        ? Math.min(options.requestTimeoutMs, 60_000)
        : PROVIDER_TIMEOUT_MS;
    return {
        id: 'source-3',
        label: 'Source 3',
        traits: ['aggregator'],
        discoveryTimeoutMs: 12_000,
        enabled: () => (env.ELFURA_NXSHA_ENABLED ?? '1') !== '0',
        async resolve(query) {
            const type = query.type === 'tv' ? 'tv' : 'movie';
            const season = type === 'tv' ? query.season ?? 1 : 0;
            const episode = type === 'tv' ? query.episode ?? 1 : 0;
            if (!/^\d{1,12}$/.test(String(query.tmdbId)) ||
                (type === 'tv' && (!Number.isSafeInteger(season) || season < 1 || !Number.isSafeInteger(episode) || episode < 1))) {
                addDiagnostic(query, {
                    lane: 'query', ok: false, ms: 0, detail: 'invalid-query',
                    status: 'excluded-invalid-query', reason: 'invalid-query', advertised: false,
                });
                return { candidates: [] };
            }

            const body = { tmdbId: String(query.tmdbId), imdb_id: '', type, season, episode };
            const listStarted = Date.now();
            const listed = await ask(origin, 'servers', body, query.signal, fetchImpl, Math.min(SERVER_LIST_TIMEOUT_MS, requestTimeoutMs));
            const listMs = Date.now() - listStarted;
            if (!listed.payload) {
                addDiagnostic(query, {
                    lane: 'server-list', ok: false, ms: listMs, detail: listed.reason ?? 'server-list-failed',
                    status: 'server-list-failed', reason: listed.reason ?? 'unknown', advertised: false,
                });
                return { candidates: [] };
            }
            if (!Array.isArray(listed.payload.servers)) {
                addDiagnostic(query, {
                    lane: 'server-list', ok: false, ms: listMs, detail: 'invalid-server-list-payload',
                    status: 'server-list-invalid', reason: 'missing-servers-array', advertised: false,
                });
                return { candidates: [] };
            }

            const serverList = advertisedLanes(listed.payload.servers);
            const duplicateCounts = new Map(serverList.duplicates.map(({ lane, count }) => [lane, count]));
            addDiagnostic(query, {
                lane: 'server-list', ok: true, ms: listMs, detail: 'advertisement-enumerated',
                status: serverList.lanes.length ? 'enumerated' : 'empty', advertised: false,
                advertisedCount: listed.payload.servers.length,
                distinctLaneCount: serverList.lanes.length,
                invalidAdvertisementCount: serverList.invalid.length,
                duplicateAdvertisementCount: serverList.duplicates.reduce((sum, item) => sum + item.count - 1, 0),
            });
            for (const invalid of serverList.invalid) {
                addDiagnostic(query, {
                    lane: `invalid-advertisement-${invalid.index < 0 ? 'list' : invalid.index}`,
                    ok: false, ms: 0, detail: invalid.reason,
                    status: 'excluded-invalid-advertisement', reason: invalid.reason,
                    advertised: true, advertisementIndex: invalid.index,
                });
            }
            if (serverList.lanes.length === 0) return { candidates: [] };

            // There is intentionally no allowlist or row-count slice here. Every
            // distinct advertised lane is asked concurrently — but the whole
            // fan-out shares one wall-clock budget. A lane whose turn starts with
            // no meaningful time left is skipped and reported, and a lane whose
            // request outlasts its remaining budget is aborted by its own ask(),
            // so one hung upstream can never again hold the entire wave (and
            // every source behind it) for the full per-request timeout.
            const fanoutDeadline = Date.now() + Math.min(LANE_FANOUT_MS, Math.max(1000, requestTimeoutMs));
            const laneResults = await Promise.all(serverList.lanes.map(async (lane) => {
                const started = Date.now();
                const remainingMs = fanoutDeadline - started;
                if (remainingMs < 300) {
                    return {
                        lane,
                        candidates: [],
                        diagnostic: {
                            adapter: 'source-3', lane, ok: false, ms: 0,
                            detail: 'fanout-budget-spent', status: 'skipped-deadline', reason: 'fanout-deadline',
                            advertised: true, duplicateAdvertisements: Math.max(0, (duplicateCounts.get(lane) ?? 1) - 1),
                            rawRows: 0, candidateCount: 0, unlabelledRows: 0,
                            multiAudioClaims: 0, duplicateRows: 0, crossLaneDuplicateRows: 0,
                            languages: [], rejected: {}, rejectedRows: 0,
                        },
                    };
                }
                const answer = await ask(origin, 'sources', { ...body, ex_lang: true, provider: lane }, query.signal, fetchImpl, Math.min(requestTimeoutMs, remainingMs));
                const ms = Date.now() - started;
                const duplicateAdvertisements = Math.max(0, (duplicateCounts.get(lane) ?? 1) - 1);
                if (!answer.payload) {
                    return {
                        lane,
                        candidates: [],
                        diagnostic: {
                            adapter: 'source-3', lane, ok: false, ms,
                            detail: answer.reason ?? 'lane-request-failed',
                            status: 'request-failed', reason: answer.reason ?? 'unknown',
                            advertised: true, duplicateAdvertisements,
                            rawRows: 0, candidateCount: 0, unlabelledRows: 0,
                            multiAudioClaims: 0, duplicateRows: 0, crossLaneDuplicateRows: 0,
                            languages: [], rejected: {}, rejectedRows: 0,
                        },
                    };
                }
                const parsed = nxCandidatesDetailed(answer.payload, origin);
                if (onAuditRow && Array.isArray(answer.payload.sources)) {
                    for (const row of answer.payload.sources) {
                        try { onAuditRow(lane, row); } catch { /* audit observations never alter resolution */ }
                    }
                }
                if (!parsed.payloadValid) {
                    return {
                        lane,
                        candidates: [],
                        diagnostic: {
                            adapter: 'source-3', lane, ok: false, ms,
                            detail: 'invalid-source-payload', status: 'invalid-payload',
                            reason: 'missing-sources-array', advertised: true, duplicateAdvertisements,
                            rawRows: 0, candidateCount: 0, unlabelledRows: 0,
                            multiAudioClaims: 0, duplicateRows: 0, crossLaneDuplicateRows: 0,
                            languages: [], rejected: {}, rejectedRows: 0,
                        },
                    };
                }
                for (const candidate of parsed.candidates) {
                    candidate.diagnosticLane = lane;
                    candidate.diagnosticLanes = [lane];
                }
                const rejectedRows = rejectedRowCount(parsed.rejected);
                const status = parsed.rawRows === 0
                    ? 'no-rows'
                    : parsed.candidates.length === 0
                        ? 'all-rows-rejected'
                        : rejectedRows > 0 ? 'rows-kept-with-exclusions' : 'rows-kept';
                return {
                    lane,
                    candidates: parsed.candidates,
                    diagnostic: {
                        adapter: 'source-3', lane, ok: true, ms,
                        detail: status, status, reason: null,
                        advertised: true, duplicateAdvertisements,
                        rawRows: parsed.rawRows,
                        candidateCount: parsed.candidates.length,
                        unlabelledRows: parsed.unlabelled,
                        multiAudioClaims: parsed.multiClaims,
                        duplicateRows: parsed.duplicateRows,
                        crossLaneDuplicateRows: 0,
                        languages: parsed.languages,
                        rejected: parsed.rejected,
                        rejectedRows,
                    },
                };
            }));

            // Preserve one playback candidate for an identical URL, but attribute
            // it to every lane that supplied it. The duplicate is visible in both
            // per-lane reports; it is never silently mistaken for a missing lane.
            const candidatesByUrl = new Map();
            for (const result of laneResults) {
                for (const candidate of result.candidates) {
                    const existing = candidatesByUrl.get(candidate.url);
                    if (!existing) {
                        candidatesByUrl.set(candidate.url, candidate);
                        continue;
                    }
                    result.diagnostic.crossLaneDuplicateRows++;
                    candidatesByUrl.set(candidate.url, mergeDuplicateCandidate(existing, candidate));
                }
            }
            for (const result of laneResults) addDiagnostic(query, result.diagnostic);
            return { candidates: [...candidatesByUrl.values()] };
        },
    };
}
