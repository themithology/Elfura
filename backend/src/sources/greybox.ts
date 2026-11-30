// @ts-nocheck
import { sourceEnv } from './index.js';
import { normalizeLang } from './lang.js';
const DEFAULT_ORIGIN = 'https://greyboxtv.duckdns.org';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const MAX_ROWS = 40;
/**
 * Live GitHub Actions measured a focused cold TV lookup at 10.6s; direct API
 * response time also varied from 5.4s to 9.4s. This lane assembles a 12–21 row
 * payload from several upstreams before it answers, which is why it is declared
 * `aggregator`.
 *
 * Give Greybox its own bounded 15s discovery window: enough headroom over the
 * measured cold lookup, without changing the shared first-response budget or
 * the timeout behavior of any other source.
 */
const PROVIDER_TIMEOUT_MS = 15_000;
// Bound distinct-title traffic to the aggregated upstream. Identical requests
// are already coalesced by SourceRegistry; this gate protects Greybox when a
// burst contains many different titles. The queue is bounded and respects each
// caller's discovery deadline, so it cannot grow without limit under overload.
const MAX_CONCURRENT_LOOKUPS = 8;
const MAX_QUEUED_LOOKUPS = 128;
const MAX_BODY_BYTES = 512_000;

/** FIFO, abort-aware gate for Greybox API requests (not a 429 cooldown). */
export class GreyboxLookupGate {
    active = 0;
    waiters = [];
    constructor(limit = MAX_CONCURRENT_LOOKUPS, maxQueued = MAX_QUEUED_LOOKUPS) {
        this.limit = Math.max(1, Math.min(64, Math.floor(Number(limit) || 1)));
        this.maxQueued = Math.max(0, Math.min(4096, Math.floor(Number(maxQueued) || 0)));
    }
    lease() {
        this.active += 1;
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            this.active = Math.max(0, this.active - 1);
            this.drain();
        };
    }
    acquire(signal) {
        if (signal?.aborted)
            return Promise.resolve(null);
        if (this.active < this.limit)
            return Promise.resolve(this.lease());
        if (this.waiters.length >= this.maxQueued)
            return Promise.resolve(null);
        return new Promise((resolve) => {
            const waiter = { signal, resolve, onAbort: null };
            waiter.onAbort = () => {
                const index = this.waiters.indexOf(waiter);
                if (index !== -1)
                    this.waiters.splice(index, 1);
                signal?.removeEventListener('abort', waiter.onAbort);
                resolve(null);
            };
            this.waiters.push(waiter);
            signal?.addEventListener('abort', waiter.onAbort, { once: true });
            // Close the race between the first check and installing the listener.
            if (signal?.aborted)
                waiter.onAbort();
        });
    }
    drain() {
        while (this.active < this.limit && this.waiters.length) {
            const waiter = this.waiters.shift();
            waiter.signal?.removeEventListener('abort', waiter.onAbort);
            if (waiter.signal?.aborted) {
                waiter.resolve(null);
                continue;
            }
            waiter.resolve(this.lease());
        }
    }
    snapshot() {
        return { active: this.active, waiting: this.waiters.length, limit: this.limit, maxQueued: this.maxQueued };
    }
}
const sharedLookupGate = new GreyboxLookupGate();
/**
 * A relay/proxy front in front of somebody else's media.
 *
 * Deliberately narrow: greybox's own `/api/media` proxy is not one of these.
 * The pattern covers the URL-worker fronting that produced the 502s — a
 * `*.workers.dev` host, or a `/resource/` or `/dash/` path on a worker domain.
 */
const RELAY_HOST = /(?:^|\.)workers\.dev$|(?:^|\.)workerscloud\d*\.workers\.(?:dev)$/i;
/** The quality a row advertises, from its height first and its label second. */
export function rowQuality(rawQuality, rawHeight) {
    const height = Number(rawHeight);
    if (Number.isFinite(height) && height >= 200 && height <= 4320) {
        if (height >= 2160)
            return '2160p';
        if (height >= 1080)
            return '1080p';
        if (height >= 720)
            return '720p';
        if (height >= 480)
            return '480p';
        if (height >= 360)
            return '360p';
    }
    const match = String(rawQuality ?? '').match(/(\d{3,4})/);
    if (!match)
        return 'auto';
    const value = Number(match[1]);
    if (value >= 2160)
        return '2160p';
    if (value >= 1080)
        return '1080p';
    if (value >= 720)
        return '720p';
    if (value >= 480)
        return '480p';
    if (value >= 360)
        return '360p';
    return 'auto';
}
/**
 * A row's audio language.
 *
 * Real payloads carry qualifiers — `en-2`, `ar-3` meaning "the second English
 * track" — plus junk such as `und` or `x7`. The bare subtag is the useful part;
 * the junk must become nothing rather than a bogus language filter.
 */
export function rowLanguage(raw) {
    const value = String(raw ?? '').trim().toLowerCase();
    if (!value)
        return null;
    if (value === 'und' || value === 'x' || /^x\d+$/.test(value))
        return null;
    const base = value.split('-')[0];
    if (!/^[a-z]{2,3}$/.test(base))
        return null;
    if (base === 'und')
        return null;
    return normalizeLang(base).code ?? null;
}
/**
 * Resolve a row URL against the API origin.
 *
 * Root-relative `/api/media?u=...` rows are the provider's own proxy and the
 * majority of the payload. They are resolved, never discarded — that single
 * mistake is what made this lane look dead.
 */
export function absolveRowUrl(raw, origin) {
    if (typeof raw !== 'string')
        return null;
    const value = raw.trim();
    if (!value || value.length > 8192)
        return null;
    let url;
    try {
        url = new URL(/^https?:\/\//i.test(value) ? value : value.startsWith('/') ? `${origin}${value}` : `${origin}/${value}`);
    }
    catch {
        return null;
    }
    if (url.protocol !== 'https:')
        return null;
    if (url.username || url.password)
        return null;
    if (RELAY_HOST.test(url.hostname))
        return null;
    return url.href;
}
/** Greybox serves HLS from `/api/media` with no extension at all. */
export function rowType(raw, url) {
    const declared = String(raw ?? '').toLowerCase();
    if (declared === 'dash' || /\.mpd(?:[?#]|$)/i.test(url))
        return 'dash';
    if (declared === 'mp4' || /\.mp4(?:[?#]|$)/i.test(url))
        return 'mp4';
    if (declared === 'hls' || /hls|m3u8/i.test(declared))
        return 'hls';
    if (/\.m3u8(?:[?#]|$)/i.test(url))
        return 'hls';
    // `/api/media?u=` rows carry no extension and were measured as HLS.
    return 'hls';
}
function subtitleTracks(row, origin, headers) {
    if (!Array.isArray(row.subtitles))
        return [];
    const tracks = [];
    const seen = new Set();
    for (const raw of row.subtitles) {
        const url = absolveRowUrl(raw?.url, origin);
        if (!url || seen.has(url))
            continue;
        seen.add(url);
        const lang = rowLanguage(raw?.language) ?? 'und';
        const format = String(raw?.format ?? '').toLowerCase();
        tracks.push({
            lang,
            label: typeof raw?.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 60) : lang.toUpperCase(),
            url,
            ...(format === 'vtt' || format === 'srt' || format === 'ass' ? { format } : {}),
            headers,
        });
    }
    return tracks;
}
/**
 * Parse the payload into candidates.
 *
 * Rows are de-duplicated by URL. The provider's own priority is kept as the
 * candidate rank, so ties inside one size class still resolve in the order the
 * provider meant.
 */
export function greyboxCandidates(body, origin = DEFAULT_ORIGIN) {
    const empty = { candidates: [], segments: {}, languages: [] };
    if (!body || typeof body !== 'object' || Array.isArray(body))
        return empty;
    const rows = body.sources;
    if (!Array.isArray(rows))
        return empty;
    const headers = { 'User-Agent': UA, Referer: `${origin}/`, Origin: origin };
    const languages = new Set();
    const segments = {};
    const seen = new Set();
    const candidates = [];
    for (const raw of rows.slice(0, MAX_ROWS)) {
        if (!raw || typeof raw !== 'object')
            continue;
        const url = absolveRowUrl(raw.url, origin);
        if (!url || seen.has(url))
            continue;
        const type = rowType(raw.type, url);
        if (!type)
            continue;
        const lang = rowLanguage(raw.language);
        // Every language the payload declares, for the response's language set. This
        // is separate from the row's own language: a multi-audio row still tells us
        // which languages exist on the title.
        if (lang)
            languages.add(lang);
        if (Array.isArray(raw.audio)) {
            for (const track of raw.audio) {
                const code = rowLanguage(typeof track === 'string' ? track : track?.language);
                if (code)
                    languages.add(code);
            }
        }
        // Keep safe streams even when the provider omits or mangles its language
        // label. Unknown audio is a fallback, not a reason to hide the row; the
        // manifest probe can still discover its real audio and rendition data.
        seen.add(url);
        const height = Number(raw.height);
        const quality = rowQuality(raw.quality, raw.height);
        const tracks = subtitleTracks(raw, origin, headers);
        // Intro/credits markers are the provider's, and they belong to the first row
        // that carries them rather than being merged across rows.
        if (!segments.intro && raw.intro && Number.isFinite(Number(raw.intro.start)) && Number.isFinite(Number(raw.intro.end))) {
            segments.intro = [Number(raw.intro.start), Number(raw.intro.end)];
        }
        if (!segments.outro && raw.credits && Number.isFinite(Number(raw.credits.start)) && Number.isFinite(Number(raw.credits.end))) {
            segments.outro = [Number(raw.credits.start), Number(raw.credits.end)];
        }
        candidates.push({
            key: url,
            // The fingerprint decides whether two rows are "the same stream" for the
            // client's dedupe. Two different providers on the same title are not the
            // same stream even at the same height, so the provider is part of it.
            fingerprint: `${String(raw.provider ?? 'greybox')}:${url}`,
            url,
            type,
            quality,
            ...(Number.isFinite(height) && height >= 200 ? { qualityLadder: [height], qualityOptions: 1 } : {}),
            ...(lang ? { claimedAudioLang: lang } : {}),
            // `languages` is title-level coverage across separate rows, not the
            // audio tracks inside this one stream. Do not advertise every dubbed
            // row as a multi-audio manifest; liveness will fill this only when
            // the candidate's own manifest proves multiple renditions.
            ...(tracks.length ? { subtitles: tracks } : {}),
            headers,
            rank: candidates.length,
        });
        if (candidates.length >= MAX_ROWS)
            break;
    }
    return { candidates, segments, languages: [...languages] };
}
async function readJson(response, max) {
    if (!response.body)
        return null;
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
export function greyboxUrl(query, origin = DEFAULT_ORIGIN) {
    if (!/^\d{1,12}$/.test(query.tmdbId))
        return null;
    const url = new URL(`${origin.replace(/\/+$/, '')}/api/player/sources`);
    url.searchParams.set('media', query.type);
    url.searchParams.set('id', query.tmdbId);
    if (query.type === 'tv') {
        url.searchParams.set('season', String(query.season ?? 1));
        url.searchParams.set('episode', String(query.episode ?? 1));
    }
    return url.href;
}
export function createGreyboxAdapter(options = {}) {
    const env = sourceEnv();
    const origin = (options.origin ?? env.ELFURA_GREYBOX_ORIGIN?.trim() ?? DEFAULT_ORIGIN).replace(/\/+$/, '');
    const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    // Production adapters share one process-wide cap. Tests may inject an
    // isolated gate so load and cancellation behavior can be deterministic.
    const lookupGate = options.lookupGate ?? sharedLookupGate;
    return {
        id: 'source-2',
        label: 'Source 2',
        // It fronts several upstreams by design; a manual pick should exhaust its
        // own servers before the player switches groups.
        traits: ['aggregator'],
        discoveryTimeoutMs: PROVIDER_TIMEOUT_MS,
        enabled: () => (env.ELFURA_GREYBOX_ENABLED ?? '1') !== '0',
        async resolve(query) {
            const url = greyboxUrl(query, origin);
            if (!url)
                return { candidates: [] };
            // The registry hands a lane that declares `aggregator` a signal sized by
            // `discoveryTimeoutMs`. Composing our own shorter deadline on top of it can
            // cancel a measured 10.6s cold lookup early, so the caller's signal IS the
            // budget here; the local timer exists only if no caller signal was supplied.
            const signal = query.signal ?? AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
            const headers = {
                'User-Agent': UA,
                Accept: 'application/json, text/plain, */*',
                Referer: `${origin}/`,
                Origin: origin,
            };
            const releaseLookup = await lookupGate.acquire(signal);
            if (!releaseLookup) {
                console.warn(`[elfura-greybox] ${query.type}/${query.tmdbId}: ` +
                    (signal.aborted ? 'discovery deadline elapsed while waiting for an upstream slot' : 'bounded lookup queue is full'));
                return { candidates: [] };
            }
            const ask = async () => {
                let response;
                try {
                    response = await fetchImpl(url, { headers, signal });
                }
                catch (error) {
                    // A timeout is "nothing came back", which the caller may retry once.
                    // Anything else — a reset, a refused connection — is final.
                    if (error?.name === 'TimeoutError' || signal.aborted)
                        return null;
                    throw error;
                }
                if (response.status === 429) {
                    await response.body?.cancel().catch(() => { });
                    return { status: 429, body: null };
                }
                if (!response.ok) {
                    await response.body?.cancel().catch(() => { });
                    return { status: response.status, body: null };
                }
                return { status: response.status, body: await readJson(response, MAX_BODY_BYTES) };
            };
            try {
                let answer = await ask();
                // One retry for a cold timeout: the first call for a title assembles
                // everything (10.6s measured), so only retry if time remains in the
                // caller's discovery window. Only when NOTHING came back — a real
                // answer, even an error, is never re-asked.
                if (answer === null && !signal.aborted) {
                    console.warn(`[elfura-greybox] ${query.type}/${query.tmdbId}: cold timeout, asking once more`);
                    answer = await ask();
                }
                if (answer?.status === 429) {
                    // Do not retry inside this call or put Source 2 into a local
                    // cooldown. A later playback request is allowed to ask again.
                    console.warn(`[elfura-greybox] ${query.type}/${query.tmdbId}: HTTP 429; this lookup ended, but Source 2 remains eligible on the next request`);
                    return { candidates: [] };
                }
                if (!answer) {
                    console.warn(`[elfura-greybox] ${query.type}/${query.tmdbId}: timed out after two attempts`);
                    return { candidates: [] };
                }
                if (answer.status !== 200) {
                    console.warn(`[elfura-greybox] ${query.type}/${query.tmdbId}: http=${answer.status}`);
                    return { candidates: [] };
                }
                const parsed = greyboxCandidates(answer.body, origin);
                if (parsed.candidates.length) {
                    console.log(`[elfura-greybox] ${query.type}/${query.tmdbId}: ${parsed.candidates.length} row(s), ` +
                        `langs=${parsed.languages.length}`);
                }
                else {
                    console.warn(`[elfura-greybox] ${query.type}/${query.tmdbId}: answered with no usable row`);
                }
                return {
                    candidates: parsed.candidates,
                    ...(Object.keys(parsed.segments).length ? { segments: parsed.segments } : {}),
                };
            }
            catch (error) {
                const reason = error?.cause?.code ?? error?.name ?? 'error';
                console.warn(`[elfura-greybox] ${query.type}/${query.tmdbId}: ${reason}`);
                return { candidates: [] };
            }
            finally {
                releaseLookup();
            }
        },
    };
}
