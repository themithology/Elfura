// End-to-end test for the Pterodactyl cluster launcher, shared operator state,
// graceful shutdown, and automatic replacement of a killed HTTP worker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'elfura-cluster-test-'));
const secret = 'cluster-contract-secret-0123456789';

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function request(port, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: options.method || 'GET',
      agent: false,
      headers: { connection: 'close', ...(options.headers || {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const port = await freePort();
let resolverPort = await freePort();
while (resolverPort === port) resolverPort = await freePort();
const base = `http://127.0.0.1:${port}`;
const runnerHook = pathToFileURL(path.join(root, 'backend/test/fixtures/ts-node/child-loader.mjs')).href;
const env = {
  ...process.env,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${runnerHook}`].filter(Boolean).join(' '),
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
  SERVER_PORT: String(port),
  ELFURA_SECRET: secret,
  ELFURA_CLUSTER_WORKERS: '2',
  ELFURA_CLUSTER_SHARED_RESOLVER: '1',
  ELFURA_RESOLVER_PORT: String(resolverPort),
  ELFURA_SUPERVISE: '0',
  OPENSUBTITLES_ENABLED: '0',
  ROXY_DATA_DIR: dataDir,
};
delete env.ELFURA_CLUSTER_EPHEMERAL_SECRET;

const child = spawn(process.execPath, ['--max-old-space-size=384', '--import', runnerHook, 'cluster.js'], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });

async function waitFor(predicate, label, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return;
    if (child.exitCode !== null) throw new Error(`cluster exited before ${label} (code ${child.exitCode})\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timed out waiting for ${label}\n${output}`);
}

try {
  await waitFor(
    () => output.includes('worker slot 1 listening') && output.includes('worker slot 2 listening'),
    'both cluster workers to listen',
  );
  assert.match(output, /removed an inherited ts-node\/tsx hook from compiled child startup/);
  assert.match(output, /removed an inherited ts-node\/tsx hook from NODE_OPTIONS for compiled children/);
  assert.match(output, /omitted inherited --brotli-base64-config from compiled child startup/);
  const health = await request(port, '/api/v1/health');
  assert.equal(health.status, 200, health.body);
  assert.equal(JSON.parse(health.body).sourceCount, 5);
  const resolverHealth = await request(resolverPort, '/resolver/api/health');
  assert.equal(resolverHealth.status, 200, resolverHealth.body);
  assert.equal(JSON.parse(resolverHealth.body).ok, true);

  const loginBody = JSON.stringify({ password: secret });
  const login = await request(port, '/roxy/api/login', {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(loginBody)) },
    body: loginBody,
  });
  assert.equal(login.status, 200, login.body);
  const cookie = String(login.headers['set-cookie']?.[0] || '').split(';')[0];
  assert.match(cookie, /^roxy_session=/);

  const authHeaders = { cookie, origin: base, 'content-type': 'application/json' };
  const disableBody = JSON.stringify({ enabled: false });
  const updated = await request(port, '/roxy/api/ads', {
    method: 'POST',
    headers: { ...authHeaders, 'content-length': String(Buffer.byteLength(disableBody)) },
    body: disableBody,
  });
  assert.equal(updated.status, 200, updated.body);
  assert.equal(JSON.parse(updated.body).enabled, false);

  const persisted = await request(port, '/roxy/api/ads', { headers: { cookie } });
  assert.equal(persisted.status, 200, persisted.body);
  assert.equal(JSON.parse(persisted.body).enabled, false, 'operator settings are shared through the primary');

  const firstWorker = /forked worker slot 1\/2 \(pid (\d+)\)/.exec(output)?.[1];
  assert.ok(firstWorker, `primary did not log worker 1's PID\n${output}`);
  process.kill(Number(firstWorker), 'SIGKILL');
  await waitFor(() => {
    const forks = [...output.matchAll(/forked worker slot 1\/2 \(pid (\d+)\)/g)];
    const listeners = [...output.matchAll(/worker slot 1 listening on/g)];
    return forks.length >= 2 && listeners.length >= 2 && forks.at(-1)[1] !== firstWorker;
  }, 'replacement worker to listen');

  const afterRestart = await request(port, '/roxy/api/ads', { headers: { cookie } });
  assert.equal(afterRestart.status, 200, afterRestart.body);
  assert.equal(JSON.parse(afterRestart.body).enabled, false, 'primary-owned state survives a worker replacement');
  console.log('✓ cluster launcher: two workers share the port/state and a crashed worker is replaced');
} finally {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 8_000)),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  rmSync(dataDir, { recursive: true, force: true });
}
