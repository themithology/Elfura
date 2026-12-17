// A broken optional loopback resolver must not strand every cluster worker.
// With no external URL, a failed shared child falls back to the in-process
// SourceRegistry unless the operator explicitly opts into strict mode.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'elfura-cluster-resolver-fallback-'));

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function request(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const serverPort = await freePort();
let resolverPort = await freePort();
while (resolverPort === serverPort) resolverPort = await freePort();

// Occupy the configured sidecar port with a process that cannot pass the health
// check. The resolver child will fail to bind and exit immediately.
const occupied = http.createServer((_req, res) => {
  res.writeHead(503, { 'content-type': 'application/json' });
  res.end('{"ok":false}');
});
await new Promise((resolve, reject) => occupied.once('error', reject).listen(resolverPort, '127.0.0.1', resolve));

const env = {
  ...process.env,
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
  SERVER_PORT: String(serverPort),
  ELFURA_SECRET: 'cluster-fallback-contract-secret-0123456789',
  ELFURA_CLUSTER_WORKERS: '1',
  ELFURA_CLUSTER_SHARED_RESOLVER: '1',
  ELFURA_RESOLVER_URL: '',
  ELFURA_RESOLVER_PORT: String(resolverPort),
  ELFURA_RESOLVER_ALLOW_LOCAL: '1',
  ELFURA_SUPERVISE: '0',
  ELFURA_MEMORY_FLAGS_APPLIED: '1',
  OPENSUBTITLES_ENABLED: '0',
  ROXY_DATA_DIR: dataDir,
};
for (const flag of [
  'ELFURA_RESOLVER_BACKUP_URL',
  'ELFURA_RESOLVER_THIRD_URL',
  'ELFURA_RESOLVER_FOURTH_URL',
  'ELFURA_CLUSTER_EPHEMERAL_SECRET',
]) delete env[flag];
for (const flag of [
  'ELFURA_CITADEL_ENABLED',
  'ELFURA_NXSHA_ENABLED',
  'ELFURA_VIDLY_ENABLED',
  'ELFURA_ANIMESALT_ENABLED',
  'ELFURA_PROVIDER_POOL_ENABLED',
  'ELFURA_ANIXO_ENABLED',
]) env[flag] = '0';

const child = spawn(process.execPath, ['cluster.js'], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });

async function waitFor(predicate, label, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return;
    if (child.exitCode !== null) throw new Error(`cluster exited before ${label} (code ${child.exitCode})\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}\n${output}`);
}

try {
  await waitFor(
    () => output.includes('falling back to in-process source resolution') && output.includes('worker slot 1 listening'),
    'the local fallback and HTTP worker',
  );
  const probe = await request(serverPort, '/api/v1/resolver-test');
  assert.equal(probe.status, 200, probe.body);
  const body = JSON.parse(probe.body);
  assert.equal(body.ok, true, probe.body);
  assert.equal(body.configured, false, probe.body);
  assert.equal(body.mode, 'local', probe.body);
  console.log('✓ cluster resolver startup: failed optional sidecar falls back to in-process resolution');
} finally {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 8_000)),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  await new Promise((resolve) => occupied.close(() => resolve()));
  rmSync(dataDir, { recursive: true, force: true });
}
