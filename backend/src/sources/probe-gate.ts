/** Shared, abort-aware cap on simultaneous upstream liveness probes per process. */
type ProbeWaiter = {
  group: symbol;
  signal: AbortSignal;
  finish: (release: (() => void) | null) => void;
};

export class ProbeGate {
  private active = 0;
  private waiting = 0;
  private readonly queues = new Map<symbol, ProbeWaiter[]>();
  /** One queue per resolve batch; grants rotate between batches under contention. */
  private readonly roundRobinGroups: symbol[] = [];
  private lastGrantedGroup: symbol | null = null;

  constructor(private readonly limit: number, private readonly maxWaiting = 1024) {}

  acquire(signal: AbortSignal, group: symbol = Symbol('probe')): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null);
    if (this.active < this.limit && this.waiting === 0) return Promise.resolve(this.grant(group));
    if (this.waiting >= this.maxWaiting) return Promise.resolve(null);

    return new Promise(resolve => {
      let settled = false;
      const waiter: ProbeWaiter = { group, signal, finish: () => {} };
      const abort = () => {
        this.remove(waiter);
        waiter.finish(null);
      };
      waiter.finish = release => {
        if (settled) { release?.(); return; }
        settled = true;
        signal.removeEventListener('abort', abort);
        resolve(release);
      };

      let queue = this.queues.get(group);
      if (!queue) {
        queue = [];
        this.queues.set(group, queue);
        this.roundRobinGroups.push(group);
      }
      queue.push(waiter);
      this.waiting++;
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      this.drain();
    });
  }

  private remove(waiter: ProbeWaiter): void {
    const queue = this.queues.get(waiter.group);
    if (!queue) return;
    const index = queue.indexOf(waiter);
    if (index < 0) return;
    queue.splice(index, 1);
    this.waiting--;
    if (!queue.length) {
      this.queues.delete(waiter.group);
      const groupIndex = this.roundRobinGroups.indexOf(waiter.group);
      if (groupIndex >= 0) this.roundRobinGroups.splice(groupIndex, 1);
    }
  }

  private nextWaiter(): ProbeWaiter | null {
    while (this.roundRobinGroups.length) {
      let index = 0;
      if (this.lastGrantedGroup !== null) {
        const previous = this.roundRobinGroups.indexOf(this.lastGrantedGroup);
        if (previous >= 0) index = (previous + 1) % this.roundRobinGroups.length;
      }
      const group = this.roundRobinGroups[index];
      const queue = this.queues.get(group);
      if (!queue?.length) {
        this.queues.delete(group);
        this.roundRobinGroups.splice(index, 1);
        continue;
      }
      const waiter = queue.shift()!;
      this.waiting--;
      if (!queue.length) {
        this.queues.delete(group);
        this.roundRobinGroups.splice(index, 1);
      }
      if (waiter.signal.aborted) {
        waiter.finish(null);
        continue;
      }
      return waiter;
    }
    return null;
  }

  private drain(): void {
    while (this.active < this.limit && this.waiting > 0) {
      const waiter = this.nextWaiter();
      if (!waiter) return;
      waiter.finish(this.grant(waiter.group));
    }
  }

  private grant(group: symbol): () => void {
    this.active++;
    this.lastGrantedGroup = group;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.drain();
    };
  }

  snapshot(): { active: number; waiting: number; limit: number } {
    return { active: this.active, waiting: this.waiting, limit: this.limit };
  }
}
