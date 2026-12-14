/**
 * Source resolution: in-process or over the wire.
 *
 * Provider scraping is the least stable part of this project — a site changes its
 * markup and an adapter starts failing, often slowly, often while holding a
 * connection until a timeout. Keeping that work in the same process as the media
 * server means a bad provider competes with a viewer's playback for the same CPU
 * and the same heap.
 *
 * This module is the seam that lets the two be separated without touching the
 * player: `/api/v1/playback` asks for streams through `PlaybackResolver`, and the
 * implementation is either the registry in this process or an HTTP call to a
 * resolver process. The player, the relay and the stream ticket format are all
 * unchanged either way, and both sides share ELFURA_SECRET so tickets minted by
 * the resolver open in the media server.
 *
 * Configuration:
 *   ELFURA_RESOLVER_URL     base URL of the resolver, e.g. http://127.0.0.1:8790
 *                           unset -> resolve in this process (the default)
 *   ELFURA_RESOLVER_TOKEN   shared secret for the resolver's HTTP API;
 *                           defaults to ELFURA_SECRET so there is one thing to set
 *
 * The media server never calls a resolver over the public internet without a
 * token, and never falls back silently: if a resolver is configured and
 * unreachable, that is an outage to report, not a reason to hammer providers
 * from a process that is supposed to be serving video.
 */

import type { UniformPlaybackResponse } from './sources/types.js';
import { ResolverCoalescer } from './resolver-coalescer.js';

/** What a caller must supply to resolve streams for one title. */
export interface PlaybackRequest {
  type: 'movie' | 'tv';
  tmdbId: string;
  anilistId?: string;
  season?: number;
  episode?: number;
  /** Episode number for the supplied AniList media ID; separate from TMDB season/episode. */
  anilistEpisode?: number;
  sourceId?: string;
  preferredLang?: string;
  late?: boolean;
  /** Retry adapters that completed empty once per active wave. */
  retryMissing?: boolean;
  /** Media-node-only session identifier for routing a late request to the same resolver. */
  lateAffinityKey?: string;
  /** Base path the resolver should use when minting stream tickets. */
  streamPathPrefix?: string;
}

/**
 * The resolver's answer. Typed loosely on purpose: the shape is defined by the
 * registry and travels as JSON, and this module must not become a second copy of
 * it that drifts.
 */
export type PlaybackResolution = UniformPlaybackResponse;

export interface PlaybackResolver {
  /** 'local' when this process scrapes, 'remote' when another one does. */
  readonly kind: 'local' | 'remote' | 'refusing';
  /** Human-readable identity for logs, e.g. 'local' or 'http://127.0.0.1:8790'. */
  readonly label: string;
  resolve(request: PlaybackRequest): Promise<PlaybackResolution | null>;
  /** Whether the resolver is reachable, for the panel and the health endpoint. */
  probe(): Promise<{ reachable: boolean; detail: string; sources?: string[]; nodes?: ResolverNodeStatus[] }>;

  /** Per-source status, when the resolver can report it. */
  sourceStatus(): Promise<ResolverSourceStatus[] | null>;
  /** Turn a source on or off without a redeploy. */
  setSourceEnabled(id: string, enabled: boolean): Promise<boolean>;
  /** Stop optional background monitoring when the owning media server closes. */
  close?(): void;
}

/** Operator-only pool diagnostics; contains no URLs, credentials or titles. */
export interface ResolverNodeStatus {
  name: string;
  reachable: boolean;
  authenticated: boolean;
  detail: string;
  attempts: number;
  failures: number;
  cooldownMs: number;
  /** Whether the playback router currently permits new requests to this node. */
  available?: boolean;
}

export interface ResolverSourceStatus {
  id: string;
  label: string;
  /** Operator turned it off. */
  disabledByOperator: boolean;
  /** Paused automatically after repeated failures; still counted as enabled. */
  paused: boolean;
  consecutiveFailures: number;
  /** Epoch ms of the next attempt, when paused. */
  retryAt: number | null;
  /** Last failure reason, short and safe to show. */
  lastError: string | null;
  /** Resolves this source completed successfully since the counter was reset. */
  successes: number;
  /** Extra context for the operator; never a credential. */
  detail: string;
}

/** Header names for the resolver's HTTP API. Kept in one place on purpose. */
export const RESOLVER_AUTH_HEADER = 'x-elfura-resolver-token';

/**
 * Reads the resolver configuration from the environment.
 *
 * Returns null when there is no usable remote URL. The caller then chooses
 * local resolution (the single-container default) or refusal (strict split mode).
 */
/**
 * Why the last resolverConfig() call did not select a remote resolver, or ''
 * when it did. The caller may still choose local resolution or strict refusal;
 * this reason is for the panel and boot log so those states stay distinguishable.
 */
let lastFallbackReason = '';

/**
 * Whether the operator MEANT to split: a URL was supplied, whatever we made of it.
 *
 * This distinguishes a supplied-but-rejected URL from an unset one. The caller
 * applies ELFURA_RESOLVER_ALLOW_LOCAL: default mode preserves single-server local
 * discovery; strict streaming mode refuses local scraping for either case.
 */
export function resolverIntended(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.ELFURA_RESOLVER_URL ?? '').trim().length > 0;
}

export function resolverFallbackReason(): string {
  return lastFallbackReason;
}

export function resolverConfig(env: NodeJS.ProcessEnv = process.env): { url: string; token: string } | null {
  lastFallbackReason = '';
  const url = (env.ELFURA_RESOLVER_URL ?? '').trim();
  if (!url) {
    // This is normal in a single-server install. A token without a URL usually
    // signals a split-configuration mistake, so make the routing consequence
    // explicit without assuming whether strict mode permits local discovery.
    lastFallbackReason = 'ELFURA_RESOLVER_URL is not set';
    if ((env.ELFURA_RESOLVER_TOKEN ?? '').trim() || env.ELFURA_RESOLVER_AUTOSTART === '1') {
      console.error(
        '[elfura-resolver] ELFURA_RESOLVER_URL is NOT set, but ELFURA_RESOLVER_TOKEN/autostart is. ' +
          'No remote resolver is configured; local discovery is allowed only when ' +
          'ELFURA_RESOLVER_ALLOW_LOCAL is not 0. Set ELFURA_RESOLVER_URL=http://<resolver-ip>:<port>.',
      );
    }
    return null;
  }
  if (!/^https?:\/\//i.test(url)) {
    lastFallbackReason = `ELFURA_RESOLVER_URL is not an http(s) URL: ${url}`;
    console.error(
      `[elfura-resolver] ${lastFallbackReason}; no remote resolver will be used. ` +
        'ELFURA_RESOLVER_ALLOW_LOCAL controls whether local discovery is permitted.',
    );
    return null;
  }
  const token = (env.ELFURA_RESOLVER_TOKEN ?? env.ELFURA_SECRET ?? '').trim();
  const clean = url.replace(/\/+$/, '');
  // A resolver is an internal component. Over the open internet, the token is
  // transmitted on every call, and the responses name sources and hand back
  // stream URLs — so a public resolver URL means leaking exactly what the design
  // hides. Addresses that are obviously private (localhost, RFC1918, WireGuard
  // ranges, *.internal / *.local) need no ceremony; anything else must be an
  // explicit decision by the operator.
  if (!isPrivateResolverUrl(clean) && env.ELFURA_RESOLVER_ALLOW_PUBLIC !== '1') {
    console.error(
      `[elfura-resolver] refusing to use a public resolver URL (${clean}): it would send the ` +
        'shared token and receive source names over the internet. Use a private address ' +
        '(127.0.0.1, 10.x, 172.16-31.x, 192.168.x, 100.64-127.x, *.internal), or set ' +
        'ELFURA_RESOLVER_ALLOW_PUBLIC=1 if you have a TLS-protected private link you trust.',
    );
    lastFallbackReason = `refused public resolver URL: ${clean}`;
    return null;
  }
  return { url: clean, token };
}

/** Optional second, third or fourth resolver, with the primary's network policy.
 * Validation of an optional node must not overwrite primary diagnostics. */
export function resolverBackupConfig(env: NodeJS.ProcessEnv = process.env, which: 'backup' | 'third' | 'fourth' = 'backup'): { url: string; token: string } | null {
  const key = { backup: 'ELFURA_RESOLVER_BACKUP_URL', third: 'ELFURA_RESOLVER_THIRD_URL', fourth: 'ELFURA_RESOLVER_FOURTH_URL' } as const;
  const raw = (env[key[which]] ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('invalid URL');
  } catch {
    console.error(`[elfura-resolver] invalid ${which} URL; use an HTTP(S) URL without credentials, query or fragment.`);
    return null;
  }
  const oldReason = lastFallbackReason;
  try {
    const result = resolverConfig({ ...env, ELFURA_RESOLVER_URL: raw });
    if (result && new URL(result.url).protocol === 'http:' && !isPrivateResolverUrl(result.url)) {
      console.warn(`[elfura-resolver] WARNING: the public HTTP ${which} is unencrypted. The resolver token, requests and responses are exposed on the network; prefer HTTPS or a private VPN.`);
    }
    return result;
  } finally {
    lastFallbackReason = oldReason;
  }
}

/** True for addresses that only make sense on a private network. */
export function isPrivateResolverUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host === '::1') return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.lan')) return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(host)) return true;
  // Carrier-grade NAT, which is what most WireGuard/Tailscale setups land in.
  if (/^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(host)) return true;
  return false;
}

/**
 * The in-process resolver: calls the registry directly.
 *
 * This is the default and it is not a fallback — a single-container install is a
 * perfectly good deployment. The split exists so an operator who wants provider
 * scraping isolated from video serving can have it without changing the player.
 */
export function createLocalPlaybackResolver(registry: {
  resolvePlayback(params: PlaybackRequest): Promise<PlaybackResolution | null>;
  listPublicSources(): { id: string; label: string }[];
  health: {
    snapshot(known?: { id: string; label: string }[]): ResolverSourceStatus[];
    setEnabled(id: string, enabled: boolean): void;
  };
}): PlaybackResolver {
  // Same-title viewers share one active discovery/verification pass in single-
  // process installs too. Completed results are not retained, and the media edge
  // still binds any viewer-specific stream tickets after this resolves.
  const coalescer = new ResolverCoalescer(request => registry.resolvePlayback(request));
  return {
    kind: 'local',
    label: 'in-process',
    resolve(request: PlaybackRequest) {
      return coalescer.run(request);
    },
    async probe() {
      return { reachable: true, detail: 'resolving in this process', sources: registry.listPublicSources().map((s) => s.id) };
    },
    async sourceStatus() {
      return registry.health.snapshot(registry.listPublicSources());
    },
    async setSourceEnabled(id, enabled) {
      registry.health.setEnabled(id, enabled);
      return true;
    },
  };
}

/**
 * Refuses every resolution instead of scraping locally.
 *
 * Used when a resolver was configured but could not be used. The alternative -
 * quietly resolving in the media process - is how a broken split degrades into
 * "the split just doesn't help": the operator pays the CPU cost in the wrong
 * process and nothing anywhere says so. Refusing surfaces it as a 503 on
 * /playback, with the reason in the boot log and in /roxy/api/sources.
 */
export function createRefusingPlaybackResolver(reason: string): PlaybackResolver {
  const fail = async (): Promise<never> => {
    throw new ResolverRefusedError(
      reason || 'a resolver was configured but could not be used, and local resolving is disabled',
    );
  };
  return {
    kind: 'refusing',
    label: 'configured resolver unusable (local resolving disabled)',
    resolve: fail,
    sources: fail,
    probe: async () => ({ reachable: false, detail: reason }),
  } as unknown as PlaybackResolver;
}

/** Raised by the refusing resolver; carries why, for the panel and the log. */
export class ResolverRefusedError extends Error {
  constructor(public readonly detail: string) {
    super(`refusing to resolve locally: ${detail}`);
    this.name = 'ResolverRefusedError';
  }
}

/**
 * Remote-only error wrapper. The split exists to keep provider scraping off the
 * process that serves video, including during a resolver outage or overload.
 * Any remote failure is reported as backend offline; there is no local resolver
 * parameter or local retry. A slow answer times out instead of causing the media
 * node to start the same provider work in parallel.
 */
/**
 * Raised when a remote resolver call fails or the remote pool has no usable
 * nodes. Distinct from ResolverUnavailableError on purpose: this one reaches a
 * viewer, and the viewer needs an instruction ("switch server"), not a diagnosis.
 */
export class ResolverBackendDownError extends Error {
  constructor(public readonly detail: string) {
    super(`source backend is down (${detail})`);
    this.name = 'ResolverBackendDownError';
  }
}

/**
 * Remote-only resolver proxy. ONE call. No retry, no health check, no scraping.
 *
 * The operator's rule, in their words: "for streaming node just blindly trust
 * that backend is online and show backend offline only when can't reach backend".
 * So this trusts the resolver and fails only when the call actually fails.
 *
 * What was removed, and why each one was wrong here:
 *   - The retry: it doubled the wait, and the player aborts at 15 s, so a retry
 *     guaranteed the viewer saw a timeout instead of an answer.
 *   - The health check: a second round-trip per failure, on the box whose whole
 *     job is serving video - extra CPU on the node that cannot spare it.
 *   - The local fallback: it made this node scrape the same providers the
 *     resolver was scraping, competing with itself mid-stream.
 *
 * Keep the split honest, not clever. One request; if it fails for any reason,
 * the answer is the same: the source backend is offline.
 */
export function createResilientPlaybackResolver(options: {
  remote: PlaybackResolver;
  onFailure?: (detail: string) => void;
  onRecovered?: () => void;
}): PlaybackResolver & { usingLocalFallback(): boolean } {
  let lastReason = '';
  let failing = false;

  return {
    kind: 'remote',
    label: `remote (${options.remote.label})`,
    async resolve(request: PlaybackRequest) {
      try {
        const result = await options.remote.resolve(request);
        if (failing) {
          failing = false;
          options.onRecovered?.();
        }
        return result;
      } catch (error) {
        // A 4xx the resolver itself raised is an ANSWER, not an outage: it is
        // alive and judging the request. Everything else is "cannot reach it".
        if ((error as { name?: string })?.name === 'InvalidRequestError') throw error;
        failing = true;
        lastReason = error instanceof Error ? error.message : String(error);
        options.onFailure?.(lastReason);
        throw new ResolverBackendDownError(lastReason);
      }
    },
    probe: () => options.remote.probe(),
    sourceStatus: () => options.remote.sourceStatus(),
    setSourceEnabled: (id: string, enabled: boolean) => options.remote.setSourceEnabled(id, enabled),
    close: () => options.remote.close?.(),
    usingLocalFallback: () => false,
    lastFallbackReason: () => lastReason,
  } as unknown as PlaybackResolver & { usingLocalFallback(): boolean };
}
