// @ts-nocheck
import { sourceEnv } from './index.js';
const DEFAULT_ORIGIN = 'https://vidly.pro';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
/**
 * The media hosts observed serving bytes. Measured, not guessed: page fetches
 * on the runner returned img./gzip.rousav.tech, and the2026-12-16 rotation
 * added `api.rousav.tech` (fight-club/GoT pages embed only it). The host seen
 * next to them (`dash-hls-bridge.john1mc.workers.dev`) is a refused
 * third-party bridge; everything outside this apex stays refused.
 */
const OWN_MEDIA_HOST = /^(?:img|gzip|api)\.rousav\.tech$/i;
/**
 * A watch page is ~50 KB of HTML. Anything vastly larger is not the page we
 * measured, and reading all of it would be unbounded work per resolve.
 */
const MAX_PAGE_BYTES = 2_000_000;
/**
 * MEASURED on runners 2026-11-25: page fetch for movie/550 answered in roughly
 * 1–2s including TLS. Re-measured 2026-12-16 after the api.rousav.tech
 * rotation: watch pages answer in 6.5–7.5s and burst 502s under parallel
 * probes, so the fetch bound below was raised to cover the slow class.
 */
const PAGE_TIMEOUT_MS = 12_000;
/** Bounded output cap; retain all measured-host manifests without a low 8-row cutoff. */
const MAX_MANIFEST_CANDIDATES = 32;
/** Manifest URLs already in the page markup. No decryption is involved. */
export function embeddedManifests(html) {
    const found = new Set();
    const patterns = [
        /https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi,
        /https?:\/\/[^\s"'<>\\]+?\.mpd[^\s"'<>\\]*/gi,
    ];
    for (const pattern of patterns) {
        for (const match of html.matchAll(pattern)) {
            // The page embeds JSON-escaped URLs often enough that the literal text can
            // contain a trailing escape; strip it before validation.
            found.add(match[0].replace(/\\+$/, ''));
        }
    }
    return [...found];
}
/** Quality from the path, when the provider has already encoded it. */
export function qualityOf(url) {
    const height = url.match(/\b(2160|1440|1080|720|480|360)p\b/i)?.[1];
    return height ? `${height}p` : 'auto';
}
/**
 * Embedded URLs → candidates, applying every refusal above.
 *
 * Exported because the refusals are the interesting part and deserve a test that
 * needs no network.
 */
export function vidlyCandidates(html, pageUrl) {
    const out = [];
    const seen = new Set();
    for (const raw of embeddedManifests(html)) {
        if (out.length >= MAX_MANIFEST_CANDIDATES)
            break;
        let url;
        try {
            url = new URL(raw);
        }
        catch {
            continue;
        }
        if (url.protocol !== 'https:' || url.username || url.password)
            continue;
        // The allowlist IS the refusal rule. Everything else in this page belongs to
        // somebody else, including the bridge that 502s.
        if (!OWN_MEDIA_HOST.test(url.hostname))
            continue;
        if (seen.has(url.href))
            continue;
        seen.add(url.href);
        const type = /\.mpd(?:[?#]|$)/i.test(url.href) ? 'dash' : 'hls';
        out.push({
            key: url.href,
            url: url.href,
            type,
            quality: qualityOf(url.href),
            // The page carries media for this title and nothing else; a single row is
            // the normal case. Rank by discovery order, and let measured bytes decide.
            rank: out.length,
            headers: { 'User-Agent': UA, Referer: pageUrl, Origin: DEFAULT_ORIGIN },
            // Confinement is apex-scoped: the measured rotation splits masters
            // (api/img/gzip.rousav.tech) from segments (simp.rousav.tech), all
            // under our own apex. Exact-host confinement stripped every segment
            // URI from the rewritten leaf ("leaf has no segment URI"); the relay
            // now keeps this apex's children and still refuses anything outside
            // it — the third-party bridge class stays blocked.
            restrictedOrigin: 'https://rousav.tech',
        });
    }
    return out;
}
export function createVidlyAdapter(options = {}) {
    const env = sourceEnv();
    const origin = (options.origin ?? env.ELFURA_VIDLY_ORIGIN?.trim() ?? DEFAULT_ORIGIN).replace(/\/+$/, '');
    const fetchImpl = options.fetchImpl ?? fetch;
    return {
        id: 'source-4',
        label: 'Source 4',
        enabled: () => (env.ELFURA_VIDLY_ENABLED ?? '1') !== '0',
        // The page is now the slow part (6.5–7.5s measured2026-12-16). Without
        // a declared discovery budget the registry's short resolve window kills
        // the fetch before it answers, which reads as "no candidates" — the
        // exact 404 class live-source-verify reported after the host rotation.
        discoveryTimeoutMs: 15_000,
        async resolve(query) {
            if (!/^\d{1,12}$/.test(query.tmdbId))
                return { candidates: [] };
            const isTv = query.type === 'tv';
            const season = isTv ? query.season ?? 1 : 0;
            const episode = isTv ? query.episode ?? 1 : 0;
            if (isTv && (!Number.isSafeInteger(episode) || episode < 1))
                return { candidates: [] };
            // The site routes movies and episodes by different paths and both were
            // measured; building the wrong one is a 404, not an empty title.
            const path = isTv
                ? `/watch/tv/${query.tmdbId}/${season}/${episode}`
                : `/watch/movie/${query.tmdbId}`;
            const pageUrl = `${origin}${path}`;
            // The origin bursts 502s under parallel probes and sometimes serves
            // a media-less page variant (measured 2026-12-16: one in three GoT
            // fetches carried zero embedded manifests). One bounded retry rides
            // out BOTH failure classes — each attempt is capped by
            // PAGE_TIMEOUT_MS and the loop stays inside the discovery budget.
            let candidates = [];
            for (let attempt = 0; attempt < 2; attempt += 1) {
                if (attempt > 0)
                    await new Promise((resolve) => setTimeout(resolve, 350));
                const local = new AbortController();
                const timer = setTimeout(() => local.abort(), PAGE_TIMEOUT_MS);
                let html = null;
                try {
                    const response = await fetchImpl(pageUrl, {
                        headers: { 'User-Agent': UA, Accept: 'text/html', Referer: `${origin}/` },
                        redirect: 'follow',
                        signal: query.signal ? AbortSignal.any([query.signal, local.signal]) : local.signal,
                    });
                    if (!response.ok) {
                        await response.body?.cancel().catch(() => { });
                        continue;
                    }
                    const declared = Number(response.headers.get('content-length') || 0);
                    if (declared > MAX_PAGE_BYTES) {
                        await response.body?.cancel().catch(() => { });
                        continue;
                    }
                    const text = await response.text();
                    if (text.length > MAX_PAGE_BYTES)
                        continue;
                    html = text;
                }
                catch {
                    // aborted or network error — the retry decides whether this is fatal
                }
                finally {
                    clearTimeout(timer);
                }
                if (html === null)
                    continue;
                candidates = vidlyCandidates(html, pageUrl);
                if (candidates.length > 0)
                    break;
            }
            return { candidates };
        },
    };
}
