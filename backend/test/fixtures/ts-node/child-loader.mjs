// Test sentinel: the Pterodactyl ts-node egg may add this hook to the primary
// process, but it must not leak into compiled cluster workers or the resolver.
if (process.env.ELFURA_CLUSTER_WORKER === '1' || process.env.ELFURA_RESOLVER_MODE === '1') {
  throw new Error('inherited ts-node hook reached a compiled child process');
}
