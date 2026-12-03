// Ticket-aware replay of the real calls recorded by `fast-anything port`
// against the native addon built from native/elfura-fast.
//
// Why not plain `fast-anything verify`: the recorded calls seal AES-256-GCM
// tickets with random 12-byte IVs and time-based exp, so no implementation —
// not even the original JavaScript — can reproduce a recorded ticket
// (verified: re-running dist/backend/relay.js on its own recording yields
// 4/9 identical lines). The meaningful gate is structural equality with every
// `?t=<ticket>` opened and canonicalized. That is exactly what this does,
// over every recorded call (fast-anything keeps its 100 held-out calls inside
// the same file, so they are checked too).
//
// Usage:
//   node scripts/verify-hls-replay.mjs <path-to-recordings.jsonl> <path-to-elfura-fast.node>
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { openStreamTicket } from '../dist/backend/security.js';

const [recPath, nodePath] = process.argv.slice(2);
if (!recPath || !nodePath) {
  console.error('usage: node scripts/verify-hls-replay.mjs <recordings.jsonl> <addon.node>');
  process.exit(2);
}
const require = createRequire(import.meta.url);
const addon = require(nodePath);
if (typeof addon.rewriteHlsCore !== 'function') {
  console.error('addon does not export rewriteHlsCore');
  process.exit(2);
}

const secretOf = (enc) => {
  const typed = enc?.$typed;
  if (!typed || typed[0] !== 'Buffer') throw new Error('unexpected secret encoding');
  return Buffer.from(typed[1]);
};
// fast-anything records JS values structurally: {$undefined:0} or {$object:[[k,v],...]}
const objectOf = (enc) => {
  if (enc == null || enc.$undefined !== undefined) return undefined;
  return Object.fromEntries(enc.$object ?? []);
};

const canon = (v) => {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, canon(x)]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  }
  return v;
};
const normTickets = (secret, text) =>
  text.replace(/([?&]t=)([A-Za-z0-9\-_%]+)/g, (m, pre, enc) => {
    let ticket;
    try {
      ticket = decodeURIComponent(enc);
    } catch {
      return `${pre}<BAD-ENC>`;
    }
    const payload = openStreamTicket(secret, ticket);
    if (!payload) return `${pre}<INVALID>`;
    const { exp: _exp, ...rest } = payload;
    return `${pre}${JSON.stringify(canon(rest))}`;
  });

const lines = readFileSync(recPath, 'utf8').split('\n').filter((l) => l.trim());
const failures = [];
let passed = 0;
for (let i = 0; i < lines.length; i++) {
  const { args, result } = JSON.parse(lines[i]);
  const [L, baseUrl, headersEnc, secretEnc, streamPath, optionsEnc] = args;
  const secret = secretOf(secretEnc);
  const want = Array.isArray(result) ? result.join('\n') : String(result);
  let got;
  try {
    got = addon.rewriteHlsCore(L, baseUrl, objectOf(headersEnc) ?? null, secret, streamPath, objectOf(optionsEnc) ?? null);
  } catch (err) {
    failures.push({ i, why: `threw: ${err?.message ?? err}` });
    continue;
  }
  if (typeof got !== 'string') {
    failures.push({ i, why: 'addon did not return a string' });
    continue;
  }
  if (normTickets(secret, want) === normTickets(secret, got)) {
    passed++;
  } else {
    failures.push({ i, why: 'output mismatch (ticket-normalized)' });
  }
}
console.log(`replay: ${passed}/${lines.length} recorded calls match (ticket-normalized)`);
if (failures.length) {
  for (const f of failures.slice(0, 5)) console.error('FAIL case', f.i, f.why);
  process.exit(1);
}
