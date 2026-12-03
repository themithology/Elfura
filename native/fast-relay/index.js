// Optional accelerator loader. The Pterodactyl ZIP bundles the prebuilt
// binaries next to this file; development checkouts usually have none, in
// which case the backend's TypeScript core runs (byte-identical semantics,
// enforced by the parity test). Never throws — exports null on any failure.
'use strict';
const candidates = [
  'elfura-fast.linux-x64-gnu.node',
  'elfura-fast.linux-x64-musl.node',
  'elfura-fast.darwin-arm64.node',
  'elfura-fast.darwin-x64.node',
  'elfura-fast.win32-x64-msvc.node',
];
for (const file of candidates) {
  try {
    const mod = require('./' + file);
    if (mod && typeof mod.rewriteHlsCore === 'function') {
      module.exports = mod;
      return;
    }
  } catch {
    /* try the next triple */
  }
}
module.exports = null;
