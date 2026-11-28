import { AdSettingsStore } from './ads.js';
import { RoxyStore } from './roxy-store.js';
import { SlidingWindowLimiter } from './security.js';

const CHANNEL = 'elfura-cluster-state-v1';
const RPC_TIMEOUT_MS = 15_000;

type RpcRequest = {
  channel: typeof CHANNEL;
  kind: 'request';
  id: string;
  method: string;
  args: unknown[];
};

type RpcResponse = {
  channel: typeof CHANNEL;
  kind: 'response';
  id: string;
  ok: boolean;
  value?: unknown;
  error?: string;
};

type ClusterWorker = { send(message: any): boolean };

/**
 * One shared state host in cluster.js's primary process. Keeping these stores
 * here avoids per-worker rate-limit buckets and concurrent writes to the same
 * operator JSON files.
 */
export function createClusterStateHost(secret: Buffer) {
  const roxy = new RoxyStore(secret);
  const ads = new AdSettingsStore();
  const limiters = new Map<string, { limit: number; limiter: SlidingWindowLimiter }>();

  const dispatch = async (method: string, args: unknown[]): Promise<unknown> => {
    switch (method) {
      case 'roxy.ticket':
        return roxy.ticket(String(args[0] ?? ''), args[1] as 'movie' | 'tv', String(args[2] ?? ''));
      case 'roxy.record':
        return roxy.record(args[0], args[1], args[2]);
      case 'roxy.isBanned':
        return roxy.isBanned(String(args[0] ?? ''));
      case 'roxy.snapshot':
        return roxy.snapshot();
      case 'roxy.setBan':
        return roxy.setBan(String(args[0] ?? ''), args[1] === true);
      case 'roxy.clear':
        roxy.clear();
        return true;
      case 'roxy.flush':
        return roxy.flush();
      case 'ads.get':
        return ads.get();
      case 'ads.setEnabled':
        return ads.setEnabled(args[0] === true);
      case 'ads.setSiteAdFree':
        return ads.setSiteAdFree(args[0], args[1] === true);
      case 'rate.allow': {
        const name = String(args[0] ?? '');
        const limit = Number(args[1]);
        const key = String(args[2] ?? '');
        if (!name || !Number.isSafeInteger(limit) || limit < 1 || !key) return false;
        let entry = limiters.get(name);
        if (!entry || entry.limit !== limit) {
          entry = { limit, limiter: new SlidingWindowLimiter(limit) };
          limiters.set(name, entry);
        }
        return entry.limiter.allow(key);
      }
      default:
        throw new Error('unknown cluster-state operation');
    }
  };

  const reply = (worker: ClusterWorker, response: RpcResponse) => {
    try { worker.send(response); } catch { /* worker may have exited during the request */ }
  };

  return {
    async handle(worker: ClusterWorker, message: unknown): Promise<boolean> {
      if (!message || typeof message !== 'object') return false;
      const request = message as Partial<RpcRequest>;
      if (request.channel !== CHANNEL || request.kind !== 'request' || typeof request.id !== 'string') return false;
      try {
        const value = await dispatch(String(request.method ?? ''), Array.isArray(request.args) ? request.args : []);
        reply(worker, { channel: CHANNEL, kind: 'response', id: request.id, ok: true, value });
      } catch (error) {
        reply(worker, {
          channel: CHANNEL,
          kind: 'response',
          id: request.id,
          ok: false,
          error: error instanceof Error ? error.message : 'cluster state request failed',
        });
      }
      return true;
    },
    async close(): Promise<void> {
      await roxy.flush();
      roxy.close();
    },
  };
}

function createRpcClient() {
  const proc = process as NodeJS.Process & {
    send?: (message: unknown, callback?: (error: Error | null) => void) => boolean;
  };
  if (typeof proc.send !== 'function') throw new Error('cluster state IPC is only available inside a cluster worker');

  let nextId = 0;
  const pending = new Map<string, {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
  }>();

  const onMessage = (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const response = message as Partial<RpcResponse>;
    if (response.channel !== CHANNEL || response.kind !== 'response' || typeof response.id !== 'string') return;
    const slot = pending.get(response.id);
    if (!slot) return;
    pending.delete(response.id);
    clearTimeout(slot.timer);
    if (response.ok) slot.resolve(response.value);
    else slot.reject(new Error(response.error || 'cluster state request failed'));
  };

  process.on('message', onMessage);
  process.once('disconnect', () => {
    for (const slot of pending.values()) {
      clearTimeout(slot.timer);
      slot.reject(new Error('cluster primary disconnected'));
    }
    pending.clear();
  });

  return function request<T>(method: string, ...args: unknown[]): Promise<T> {
    const id = `${process.pid}-${++nextId}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`cluster state request timed out (${method})`));
      }, RPC_TIMEOUT_MS);
      timer.unref?.();
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      proc.send!({ channel: CHANNEL, kind: 'request', id, method, args } satisfies RpcRequest, (error) => {
        if (!error) return;
        const slot = pending.get(id);
        if (!slot) return;
        pending.delete(id);
        clearTimeout(slot.timer);
        slot.reject(error);
      });
    });
  };
}

/** Async store facades backed by the single primary-process state host. */
export function createClusterStateClient() {
  const request = createRpcClient();
  return {
    roxy: {
      ticket: (site: string, type: 'movie' | 'tv', tmdb: string) => request<string>('roxy.ticket', site, type, tmdb),
      record: (token: unknown, kind: unknown, title?: unknown) => request<boolean>('roxy.record', token, kind, title),
      isBanned: (site: unknown) => request<boolean>('roxy.isBanned', site),
      snapshot: () => request<ReturnType<RoxyStore['snapshot']>>('roxy.snapshot'),
      setBan: (site: unknown, ban: boolean) => request<boolean>('roxy.setBan', site, ban),
      clear: () => request<void>('roxy.clear'),
      flush: () => request<boolean>('roxy.flush'),
      close: () => undefined,
    },
    ads: {
      get: () => request<ReturnType<AdSettingsStore['get']>>('ads.get'),
      setEnabled: (enabled: boolean) => request<ReturnType<AdSettingsStore['setEnabled']>>('ads.setEnabled', enabled),
      setSiteAdFree: (site: unknown, adFree: boolean) => request<ReturnType<AdSettingsStore['setSiteAdFree']>>('ads.setSiteAdFree', site, adFree),
    },
    limiter(name: string, limit: number) {
      return { allow: (key: string) => request<boolean>('rate.allow', name, limit, key) };
    },
  };
}
