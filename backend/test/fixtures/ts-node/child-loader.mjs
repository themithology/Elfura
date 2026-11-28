// Test sentinel: the Pterodactyl ts-node egg may add a loader hook and an opaque
// compiled config blob to the primary. Neither may leak into compiled children.
if (process.env.ELFURA_CLUSTER_WORKER === '1' || process.env.ELFURA_RESOLVER_MODE === '1') {
  throw new Error('inherited ts-node startup options reached a compiled child process');
}
if (!process.execArgv.some((arg) => arg.startsWith('--brotli-base64-config'))) {
  process.execArgv.push('--brotli-base64-config=fixture-config-blob');
}
