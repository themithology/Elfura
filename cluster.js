#!/usr/bin/env node
/**
 * Pterodactyl entrypoint for a two-worker Node.js cluster.
 *
 * The workers run the real root index.js and share its configured HTTP port via
 * node:cluster. The primary also owns small shared operator/rate-limit state so
 * workers never race on the same JSON files or each get a fresh login limiter.
 */
import cluster from 'node:cluster';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP_ENTRY = path.join(ROOT, 'index.js');
const DEFAULT_WORKERS = 2;
const RESTART_BASE_MS = 500;
const RESTART_MAX_MS = 15_000;
const SHUTDOWN_GRACE_MS = 12_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function workerCount() {
  const raw = Number(process.env.ELFURA_CLUSTER_WORKERS || DEFAULT_WORKERS);
  if (!Number.isInteger(raw) || raw < 1 || raw > 16) {
    throw new Error('ELFURA_CLUSTER_WORKERS must be an integer from 1 to 16');
  }
  return raw;
}

const TYPE_SCRIPT_RUNNER_REF = /(?:^|[\\/])(?:ts-node|tsx)(?:[\\/]|$)/i;
const NODE_HOOK_FLAGS = new Set(['--require', '-r', '--import', '--loader', '--experimental-loader']);
const RUNNER_ARG_PREFIXES = ['--require', '-r', '--loader', '--import', '--experimental-loader'];
const RUNNER_PATH_MARKERS = ['ts-node', 'tsx', 'tsimp', '/node_modules/.bin/'];

function isTypeScriptRunnerRef(value) {
  return TYPE_SCRIPT_RUNNER_REF.test(String(value || ''));
}

function cleanTypeScriptRunnerArgs(source) {
  const args = [];
  let removedRunnerHook = false;
  for (let i = 0; i < source.length; i += 1) {
    const arg = source[i];
    const inlineHook = /^(--require|--import|--loader|--experimental-loader)=(.*)$/.exec(arg);
    if (inlineHook && isTypeScriptRunnerRef(inlineHook[2])) {
      removedRunnerHook = true;
      continue;
    }
    if (NODE_HOOK_FLAGS.has(arg) && isTypeScriptRunnerRef(source[i + 1])) {
      removedRunnerHook = true;
      i += 1;
      continue;
    }
    // Some wrappers expose the loader module directly in execArgv.
    if (isTypeScriptRunnerRef(arg)) {
      removedRunnerHook = true;
      continue;
    }
    args.push(arg);
  }
  return { args, removedRunnerHook };
}

function filterNodeChildArgs(source) {
  const args = [];
  let droppedOpaqueRunnerConfig = false;
  for (let i = 0; i < source.length; i += 1) {
    const arg = source[i];
    if (arg === '--brotli-base64-config') {
      droppedOpaqueRunnerConfig = true;
      i += 1;
      continue;
    }
    if (arg.startsWith('--brotli-base64-config=')) {
      droppedOpaqueRunnerConfig = true;
      continue;
    }
    if (RUNNER_ARG_PREFIXES.some((prefix) => arg.startsWith(prefix))) continue;
    if (RUNNER_PATH_MARKERS.some((marker) => arg.includes(marker))) continue;
    if (!arg.startsWith('--') || arg.startsWith('--inspect') || arg.startsWith('--debug')) continue;
    args.push(arg);
  }
  return { args, droppedOpaqueRunnerConfig };
}

function cleanNodeOptions(raw = '') {
  let removedRunnerHook = false;
  const value = String(raw).replace(
    /(^|\s)(--require|-r|--import|--loader|--experimental-loader)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|([^\s]+))/g,
    (whole, lead, _flag, doubleQuoted, singleQuoted, bare) => {
      const target = doubleQuoted ?? singleQuoted ?? bare ?? '';
      if (!isTypeScriptRunnerRef(target)) return whole;
      removedRunnerHook = true;
      return lead;
    },
  ).trim();
  return { value, removedRunnerHook };
}

function nodeExecArgv() {
  // The panel may start this ESM launcher through ts-node. The primary can run
  // that way, but cluster workers and the managed resolver load compiled .js
  // files and must not inherit ts-node's loader/preload hooks or opaque runner
  // arguments (such as --brotli-base64-config). Forwarding those to plain Node
  // can make each worker bootstrap ts-node again or fail on an unknown option.
  const cleaned = cleanTypeScriptRunnerArgs(process.execArgv);
  const filtered = filterNodeChildArgs(cleaned.args);
  const args = filtered.args;
  if (cleaned.removedRunnerHook) {
    console.warn('[elfura-cluster] removed an inherited ts-node/tsx hook from compiled child startup');
  }
  if (filtered.droppedOpaqueRunnerConfig) {
    console.warn('[elfura-cluster] omitted inherited --brotli-base64-config from compiled child startup');
  }
  if (!args.some((arg) => arg.startsWith('--max-semi-space-size='))) {
    args.push('--max-semi-space-size=64');
  }
  if (!args.some((arg) => arg.startsWith('--max-old-space-size='))) {
    const value = Number(process.env.ELFURA_MAX_OLD_SPACE_MB || 0);
    if (Number.isFinite(value) && value >= 128) args.push(`--max-old-space-size=${Math.round(value)}`);
  }
  return args;
}

function childNodeOptions() {
  const cleaned = cleanNodeOptions(process.env.NODE_OPTIONS);
  if (cleaned.removedRunnerHook) {
    console.warn('[elfura-cluster] removed an inherited ts-node/tsx hook from NODE_OPTIONS for compiled children');
  }
  return cleaned.value;
}

function internalResolverAddress(host, port) {
  let connectHost = String(host || '127.0.0.1').trim();
  if (connectHost === '0.0.0.0' || connectHost === '::') connectHost = '127.0.0.1';
  if (connectHost.includes(':') && !connectHost.startsWith('[')) connectHost = `[${connectHost}]`;
  return `http://${connectHost}:${port}`;
}

async function waitForResolver(url, timeoutMs = 10_000, child = null) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    // A child that has already exited cannot become healthy. Return immediately
    // so startup can choose the in-process path instead of waiting ten seconds
    // and then sending every worker to a dead loopback URL.
    if (child && (child.exitCode !== null || child.signalCode !== null || child.__elfuraSpawnFailed)) {
      return false;
    }
    try {
      const response = await fetch(`${url}/resolver/api/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok && (await response.json()).ok === true) return true;
    } catch {
      // It may still be starting; the primary owns its restart policy.
    }
    await sleep(150);
  }
  return false;
}

async function main() {
  if (!cluster.isPrimary) throw new Error('cluster.js must be the Pterodactyl primary entrypoint');
  if (process.argv.includes('--resolver') || process.env.ELFURA_RESOLVER_MODE === '1') {
    throw new Error('cluster.js is for the media server; start a resolver with `node index.js --resolver`');
  }

  let configModule;
  let resolverModule;
  let stateModule;
  try {
    [configModule, resolverModule, stateModule] = await Promise.all([
      import('./dist/backend/config.js'),
      import('./dist/backend/resolver-server.js'),
      import('./dist/backend/cluster-state.js'),
    ]);
  } catch (error) {
    throw new Error(`compiled dist/ files are missing; run npm run build first (${error instanceof Error ? error.message : error})`);
  }

  configModule.hydrateProcessEnvFromDotEnv();
  const hasOperatorSecret = configModule.hasConfiguredSecret();
  if (!hasOperatorSecret) {
    // Every worker must sign/verify the same stateless playback tokens. The
    // regular entrypoint's per-process ephemeral key would make cluster workers
    // reject one another's tokens. Keep the key private to this boot and disable
    // the operator login until a persistent ELFURA_SECRET is configured.
    process.env.ELFURA_SECRET = `elfura-cluster-${randomBytes(32).toString('hex')}`;
    process.env.ELFURA_CLUSTER_EPHEMERAL_SECRET = '1';
    console.warn('[elfura-cluster] no persistent ELFURA_SECRET found; workers share a private per-boot key, and the Roxy login stays disabled until you configure one');
  }

  const workersWanted = workerCount();
  const execArgv = nodeExecArgv();
  const cfg = configModule.loadBackendConfig();
  const stateHost = stateModule.createClusterStateHost(cfg.secret);
  const slotForWorker = new Map();
  const failuresBySlot = new Map();
  const restartTimers = new Map();
  let stopping = false;
  let resolverChild = null;
  let resolverRestartTimer = null;
  let resolverFailures = 0;
  let resolverStartedAt = 0;
  let resolverStartupFallbackToLocal = false;

  cluster.schedulingPolicy = cluster.SCHED_RR;
  cluster.setupPrimary({
    exec: APP_ENTRY,
    args: [],
    execArgv,
    silent: false,
  });

  cluster.on('message', (worker, message) => {
    void stateHost.handle(worker, message);
  });

  const spawnResolver = () => {
    if (stopping || resolverChild || resolverStartupFallbackToLocal) return;
    resolverStartedAt = Date.now();
    const env = {
      ...process.env,
      NODE_OPTIONS: childNodeOptions(),
      ELFURA_MEMORY_FLAGS_APPLIED: '1',
      ELFURA_RESOLVER_MODE: '1',
      ELFURA_RESOLVER_CHILD: '1',
      ELFURA_RESOLVER_AUTOSTART: '0',
    };
    delete env.ELFURA_CLUSTER_WORKER;
    delete env.ELFURA_CLUSTER_WORKER_SLOT;
    resolverChild = spawn(process.execPath, [...execArgv, APP_ENTRY, '--resolver'], {
      cwd: ROOT,
      env,
      stdio: 'inherit',
    });
    const current = resolverChild;
    console.log(`[elfura-cluster] started shared discovery resolver (pid ${current.pid ?? 'pending'})`);
    current.on('error', (error) => {
      current.__elfuraSpawnFailed = true;
      console.error(`[elfura-cluster] resolver spawn failed: ${error.message}`);
    });
    current.on('exit', (code, signal) => {
      if (resolverChild === current) resolverChild = null;
      if (stopping || resolverStartupFallbackToLocal) return;
      const ranFor = Date.now() - resolverStartedAt;
      resolverFailures = ranFor > 30_000 ? 0 : resolverFailures + 1;
      const delay = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.min(resolverFailures, 5));
      console.error(`[elfura-cluster] shared resolver exited (code ${code}, signal ${signal ?? 'none'}); restarting in ${delay}ms`);
      resolverRestartTimer = setTimeout(spawnResolver, delay);
    });
  };

  const externalResolver = String(process.env.ELFURA_RESOLVER_URL || '').trim();
  const clusterResolverOverride = process.env.ELFURA_CLUSTER_SHARED_RESOLVER;
  // A single-server cluster resolves in its HTTP workers by default. Only an
  // explicit cluster-specific opt-in starts the extra local resolver process.
  // ELFURA_RESOLVER_AUTOSTART remains for the legacy `node index.js` launcher.
  const sharedResolverDisabled = clusterResolverOverride !== '1';
  let managedResolverUrl = '';
  if (!externalResolver && !sharedResolverDisabled) {
    const resolverPort = resolverModule.resolverPort(cfg);
    const bindHost = String(process.env.ELFURA_RESOLVER_LISTEN || '127.0.0.1').trim() || '127.0.0.1';
    if (!process.env.ELFURA_RESOLVER_LISTEN) process.env.ELFURA_RESOLVER_LISTEN = '127.0.0.1';
    process.env.ELFURA_RESOLVER_PORT = String(resolverPort);
    const candidateResolverUrl = internalResolverAddress(bindHost, resolverPort);
    spawnResolver();
    const candidateChild = resolverChild;
    if (await waitForResolver(candidateResolverUrl, 10_000, candidateChild)) {
      managedResolverUrl = candidateResolverUrl;
      console.log('[elfura-cluster] shared resolver is healthy; workers will use it');
    } else if (process.env.ELFURA_RESOLVER_ALLOW_LOCAL === '0') {
      // Strict split mode is an explicit operator decision. Keep using the
      // configured loopback resolver so the failure remains visible as 503.
      managedResolverUrl = candidateResolverUrl;
      console.error('[elfura-cluster] shared resolver did not become healthy within 10s; ELFURA_RESOLVER_ALLOW_LOCAL=0 keeps workers in strict resolver mode');
    } else {
      // This is an optional same-machine optimization, not a requirement for a
      // one-server install. Never strand every worker behind a dead localhost
      // URL when the in-process registry can still resolve sources.
      resolverStartupFallbackToLocal = true;
      managedResolverUrl = '';
      if (resolverRestartTimer) {
        clearTimeout(resolverRestartTimer);
        resolverRestartTimer = null;
      }
      if (resolverChild && !resolverChild.killed) resolverChild.kill('SIGTERM');
      console.error('[elfura-cluster] shared resolver did not become healthy within 10s; falling back to in-process source resolution');
    }
  } else if (!externalResolver) {
    const mode = clusterResolverOverride === '0' ? 'explicitly disabled' : 'disabled by default';
    if (process.env.ELFURA_RESOLVER_ALLOW_LOCAL === '0') {
      console.log(`[elfura-cluster] shared resolver ${mode}; strict mode forbids local source discovery while no resolver URL is configured`);
    } else {
      console.log(`[elfura-cluster] shared resolver ${mode}; HTTP workers resolve locally with per-worker caches. Set ELFURA_CLUSTER_SHARED_RESOLVER=1 to opt in.`);
    }
  }

  const forkSlot = (slot) => {
    if (stopping) return;
    const workerEnv = {
      NODE_OPTIONS: childNodeOptions(),
      ELFURA_CLUSTER_WORKER: '1',
      ELFURA_CLUSTER_WORKER_SLOT: String(slot),
      ELFURA_MEMORY_FLAGS_APPLIED: '1',
      ELFURA_SUPERVISE: '0',
      ELFURA_RESOLVER_AUTOSTART: '0',
    };
    if (managedResolverUrl) workerEnv.ELFURA_RESOLVER_URL = managedResolverUrl;
    const worker = cluster.fork(workerEnv);
    slotForWorker.set(worker.id, slot);
    console.log(`[elfura-cluster] forked worker slot ${slot + 1}/${workersWanted} (pid ${worker.process.pid ?? 'pending'})`);
    worker.on('online', () => {
      console.log(`[elfura-cluster] worker slot ${slot + 1} online`);
    });
  };

  cluster.on('listening', (worker, address) => {
    const slot = slotForWorker.get(worker.id);
    if (slot === undefined) return;
    failuresBySlot.set(slot, 0);
    const port = address.port || cfg.port;
    console.log(`[elfura-cluster] worker slot ${slot + 1} listening on ${address.address}:${port}`);
  });

  cluster.on('exit', (worker, code, signal) => {
    const slot = slotForWorker.get(worker.id);
    slotForWorker.delete(worker.id);
    if (slot === undefined || stopping) return;
    const failures = (failuresBySlot.get(slot) || 0) + 1;
    failuresBySlot.set(slot, failures);
    const delay = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.min(failures - 1, 5));
    console.error(`[elfura-cluster] worker slot ${slot + 1} exited (code ${code}, signal ${signal ?? 'none'}); replacement in ${delay}ms`);
    const oldTimer = restartTimers.get(slot);
    if (oldTimer) clearTimeout(oldTimer);
    const timer = setTimeout(() => {
      restartTimers.delete(slot);
      forkSlot(slot);
    }, delay);
    restartTimers.set(slot, timer);
  });

  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[elfura-cluster] ${signal} received; draining workers`);
    for (const timer of restartTimers.values()) clearTimeout(timer);
    restartTimers.clear();
    if (resolverRestartTimer) clearTimeout(resolverRestartTimer);

    const forceStop = setTimeout(() => {
      for (const worker of Object.values(cluster.workers || {})) {
        if (worker?.isConnected()) worker.process.kill('SIGKILL');
      }
      if (resolverChild && !resolverChild.killed) resolverChild.kill('SIGKILL');
    }, SHUTDOWN_GRACE_MS);
    forceStop.unref();

    cluster.disconnect(() => {
      if (resolverChild && !resolverChild.killed) resolverChild.kill(signal);
      const child = resolverChild;
      const closeState = () => {
        void stateHost.close().finally(() => {
          clearTimeout(forceStop);
          process.exit(0);
        });
      };
      if (!child || child.exitCode !== null) {
        closeState();
      } else {
        const timer = setTimeout(closeState, 2_000);
        child.once('exit', () => {
          clearTimeout(timer);
          closeState();
        });
      }
    });
  };

  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGHUP', () => stop('SIGHUP'));

  console.log(`[elfura-cluster] primary ${process.pid} starting ${workersWanted} HTTP worker(s) on ${cfg.host}:${cfg.port}`);
  for (let slot = 0; slot < workersWanted; slot++) forkSlot(slot);
}

main().catch((error) => {
  console.error(`[elfura-cluster] startup failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
