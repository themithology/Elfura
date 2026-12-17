/** Load-aware source discovery across two to four remote resolvers. */
import type { PlaybackRequest, PlaybackResolution, PlaybackResolver } from './playback-resolver.js';
import { RemotePlaybackResolver, ResolverUnavailableError } from './playback-resolver-remote.js';

const TOTAL_BUDGET_MS = 12_000; // The player waits 15 seconds.
const HEALTH_INTERVAL_MS = 10_000;
const HEALTH_CONFIRMATIONS = 2;
const PLAYBACK_FAILURE_THRESHOLD = 2;
const MAX_IN_FLIGHT_RESOLUTIONS = 512;

function titleHash(request: PlaybackRequest): number {
  const key = `${request.type}:${request.tmdbId}:${request.season ?? ''}:${request.episode ?? ''}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

type Node = {
  client: RemotePlaybackResolver;
  available: boolean;
  generation: number;
  goodChecks: number;
  badChecks: number;
  consecutiveFailures: number;
  inFlight: number;
  attempts: number;
  failures: number;
  lastSuccess: number;
};

/**
 * Only authenticated health checks, never playback, are sent to a node marked
 * unavailable. Distinct titles spread across healthy nodes; identical active
 * lookups coalesce across the pool so a viewer burst cannot multiply upstream
 * provider traffic. Ping time is not a load signal and unique requests are not
 * rejected by a per-node concurrency limit.
 */
export function createBalancedPlaybackResolver(
  first: RemotePlaybackResolver,
  second: RemotePlaybackResolver,
  options: { additionalClients?: RemotePlaybackResolver[]; healthIntervalMs?: number; budgetMs?: number; log?: (line: string) => void } = {},
): PlaybackResolver {
  const interval = Math.max(10, options.healthIntervalMs ?? HEALTH_INTERVAL_MS);
  const budget = Math.max(1, options.budgetMs ?? TOTAL_BUDGET_MS);
  const log = options.log ?? console.warn;
  const nodes: Node[] = [first, second, ...(options.additionalClients ?? [])].map(client => ({
    client, available: true, generation: 0, goodChecks: 0, badChecks: 0,
    consecutiveFailures: 0, inFlight: 0, attempts: 0, failures: 0, lastSuccess: 0,
  }));
  const affinity = new Map<string, { node: Node; expires: number }>();
  // Share only active, result-identical resolver work across the node pool.
  // Completed payloads are never retained; adapter freshness and existing TTLs
  // remain authoritative.
  const inFlightResolutions = new Map<string, Promise<{ result: PlaybackResolution | null; node: Node }>>();
  const resolutionKey = (request: PlaybackRequest, owner?: Node) => JSON.stringify([
    request.type, request.tmdbId, request.season ?? null, request.episode ?? null,
    request.anilistId ?? null, request.anilistEpisode ?? null, request.sourceId ?? null,
    request.preferredLang ?? null, request.streamPathPrefix ?? null,
    request.late === true, request.retryMissing === true, owner?.client.label ?? null,
  ]);
  const remember = (key: string, node: Node) => {
    affinity.delete(key);
    affinity.set(key, { node, expires: Date.now() + 60_000 });
    while (affinity.size > 2048) affinity.delete(affinity.keys().next().value!);
  };
  let turn = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const markUnavailable = (node: Node, detail: string) => {
    if (!node.available) return;
    node.available = false;
    node.generation++;
    node.goodChecks = 0;
    node.badChecks = 0;
    log(`[elfura-resolver] ${node.client.label} unavailable (${detail}); playback paused, health checks continue`);
  };
  const checkNode = async (node: Node) => {
    const generation = node.generation;
    // Both endpoints are lightweight; /sources also checks the shared token.
    // Health alone can succeed while a proxy rejects the authenticated API.
    const [health, auth] = await Promise.all([
      node.client.probe().catch(() => ({ reachable: false, detail: 'health check failed' })),
      node.client.authProbe().catch(() => ({ authenticated: false, detail: 'authenticated health check failed' })),
    ]);
    if (stopped || generation !== node.generation) return; // discard stale checks
    if (health.reachable && auth.authenticated) {
      node.badChecks = 0;
      if (!node.available && ++node.goodChecks >= HEALTH_CONFIRMATIONS) {
        node.available = true;
        node.generation++;
        node.goodChecks = 0;
        node.consecutiveFailures = 0;
        log(`[elfura-resolver] ${node.client.label} answering health checks again; playback resumed`);
      }
    } else {
      node.goodChecks = 0;
      if (node.available && ++node.badChecks >= HEALTH_CONFIRMATIONS) {
        markUnavailable(node, !health.reachable ? 'health check failed' : auth.detail);
      }
    }
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      void Promise.all(nodes.map(node => checkNode(node).catch(() => {
        // Remote clients normally return a failed probe instead of throwing.
        // An unexpected error must not create an unhandled rejection.
        if (node.available && ++node.badChecks >= HEALTH_CONFIRMATIONS) markUnavailable(node, 'health check failed');
      }))).finally(schedule);
    }, interval);
    timer.unref();
  };
  log('[elfura-resolver] periodic health checks enabled; no speculative hedges');
  schedule();

  const resolveDirect = async (request: PlaybackRequest): Promise<{ result: PlaybackResolution | null; node: Node }> => {
    const key = request.lateAffinityKey?.slice(0, 256);
    // Both late joins and single-source enrichment should reuse the node
    // running this viewer's original discovery. Otherwise each recovery can
    // start the same provider work again on a different resolver and miss the
    // first node's in-flight results and per-node cache.
    let pinned = (request.late || request.sourceId) && key ? affinity.get(key) : undefined;
    if (pinned && pinned.expires <= Date.now()) { affinity.delete(key!); pinned = undefined; }
    const available = nodes.filter(node => node.available);
    if (!available.length) throw new ResolverUnavailableError('no resolver is currently available');
    let order: Node[];
    if (pinned && pinned.node.available) {
      const rest = available.filter(n => n !== pinned!.node);
      order = [pinned.node, ...rest];
    } else {
      const primaryIdx = titleHash(request) % available.length;
      const primaryNode = available[primaryIdx];
      const tieStart = turn++ % available.length;
      order = available
        .map((node, i) => {
          // Distinct titles distribute by current in-flight work with a stable
          // hash tie-break. Identical concurrent titles are coalesced below, so
          // they do not trigger duplicate provider discovery on sibling nodes.
          const loadScore = node.inFlight * (available.length + 1) + (node === primaryNode ? 0 : 1);
          const tie = (i - tieStart + available.length) % available.length;
          return { node, loadScore, tie };
        })
        .sort((a, b) => a.loadScore - b.loadScore || a.tie - b.tie)
        .map(x => x.node);
    }
    const deadline = Date.now() + budget;
    let lastError: unknown;
    for (const node of order) {
      if (!node.available) continue;
      const remaining = deadline - Date.now();
      if (remaining < budget / 2 && lastError) break;
      if (remaining <= 0) break;
      const generation = node.generation;
      const attempt = ++node.attempts;
      node.inFlight++;
      try {
        const result = await node.client.resolve(request, remaining, true);
        node.consecutiveFailures = 0;
        node.lastSuccess = Math.max(node.lastSuccess, attempt);
        return { result, node }; // A valid empty answer is not an outage.
      } catch (error) {
        if (!(error instanceof ResolverUnavailableError)) throw error;
        node.failures++;
        if (node.generation === generation && attempt >= node.lastSuccess && ++node.consecutiveFailures >= PLAYBACK_FAILURE_THRESHOLD) {
          markUnavailable(node, error.message);
        }
        lastError = error;
      } finally {
        node.inFlight = Math.max(0, node.inFlight - 1);
      }
    }
    throw lastError ?? new ResolverUnavailableError('no resolver is currently available');
  };

  return {
    kind: 'remote',
    label: `balanced (${nodes.map(node => node.client.label).join(', ')})`,
    close() { stopped = true; if (timer) clearTimeout(timer); },
    async resolve(request: PlaybackRequest): Promise<PlaybackResolution | null> {
      const affinityKey = request.lateAffinityKey?.slice(0, 256);
      let pinned = (request.late || request.sourceId) && affinityKey ? affinity.get(affinityKey) : undefined;
      if (pinned && pinned.expires <= Date.now()) { affinity.delete(affinityKey!); pinned = undefined; }
      // Late/source-specific requests already have an owner. Keep coalescing
      // scoped to that node so recovery respects the viewer's prior affinity.
      const groupKey = resolutionKey(request, pinned?.node.available ? pinned.node : undefined);
      let task = inFlightResolutions.get(groupKey);
      if (!task) {
        const freshTask = resolveDirect(request);
        // Under a burst of many distinct titles, do not reject work at the map
        // bound; only stop adding coalescing entries and let unique requests run.
        if (inFlightResolutions.size < MAX_IN_FLIGHT_RESOLUTIONS) {
          task = freshTask;
          inFlightResolutions.set(groupKey, freshTask);
        } else {
          task = freshTask;
        }
      }
      try {
        const { result, node } = await task;
        // A joined first-wave request can carry a different viewer affinity key.
        // Remember each key against the actual winning node without retaining
        // the completed response or exposing this routing hint to the resolver.
        if (affinityKey && !request.late &&
            (!request.sourceId || !pinned || !pinned.node.available)) {
          remember(affinityKey, node);
        }
        return result;
      } finally {
        if (inFlightResolutions.get(groupKey) === task) inFlightResolutions.delete(groupKey);
      }
    },
    async probe() {
      const results = await Promise.all(nodes.map(async (node, i) => {
        const [health, auth] = await Promise.all([node.client.probe(), node.client.authProbe()]);
        return { node, health, auth, name: `Resolver ${i + 1}` };
      }));
      const usable = results.filter(x => x.health.reachable && x.auth.authenticated);
      return {
        reachable: usable.length > 0,
        detail: `resolver pool: ${usable.length}/${nodes.length} reachable and authenticated`,
        ...(usable[0]?.health.sources ? { sources: usable[0].health.sources } : {}),
        nodes: results.map(({ node, health, auth, name }) => ({
          name, reachable: health.reachable, authenticated: auth.authenticated,
          detail: !health.reachable ? 'health endpoint unreachable' : auth.detail,
          attempts: node.attempts, failures: node.failures, cooldownMs: 0,
          available: node.available,
        })),
      };
    },
    async sourceStatus() {
      // Control-plane status checks are lightweight. Try only usable nodes.
      for (const node of nodes.filter(n => n.available)) {
        const status = await node.client.sourceStatus();
        if (status !== null) return status;
      }
      return null;
    },
    async setSourceEnabled(id, enabled) {
      // Report partial failure rather than sending management writes to a down node.
      const results = await Promise.all(nodes.map(n => n.available ? n.client.setSourceEnabled(id, enabled) : Promise.resolve(false)));
      return results.every(Boolean);
    },
  };
}
