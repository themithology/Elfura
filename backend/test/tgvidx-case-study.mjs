// Offline tests for the TGVIDX browser-trace sanitizer. These never access the site.
import assert from 'node:assert/strict';
import {
  TARGET_URL,
  classifyElfuraRelayError,
  isPrivateHost,
  sanitizeText,
  sanitizeUrl,
} from '../../scripts/capture-tgvidx-case-study.mjs';

assert.equal(TARGET_URL, 'https://tgvidx.lovable.app/embed/movie/550');
assert.equal(
  sanitizeUrl('https://user:pass@tgvidx.lovable.app/embed/movie/550?token=secret&lang=hi#fragment'),
  'https://tgvidx.lovable.app/embed/movie/550?token=%5Bredacted%5D&lang=%5Bredacted%5D',
  'credentials, fragments and all query values are removed while paths and parameter names remain',
);
const longPathToken = 'a'.repeat(64);
assert.equal(
  sanitizeUrl(`https://media.example/api/${longPathToken}/playlist.m3u8?sig=secret`),
  'https://media.example/api/[redacted]/playlist.m3u8?sig=%5Bredacted%5D',
  'token-like path segments and signed query values are redacted',
);
assert.equal(
  sanitizeUrl('https://cdn.example/playback/token/short-secret?sig=short'),
  'https://cdn.example/playback/token/[redacted]?sig=%5Bredacted%5D',
  'short credentials after sensitive path labels are redacted',
);
assert.equal(sanitizeUrl('javascript:alert(1)'), 'javascript:[non-http]');
assert.equal(sanitizeText('Authorization failed: Bearer abc123'), 'Authorization failed: [redacted-credential]');
const socketError = sanitizeText('socket failed: wss://cdn.example/path/token/short-secret?token=short');
assert(!socketError.includes('short-secret') && !socketError.includes('token=short'), 'WebSocket error URLs are sanitized');
assert(!sanitizeText('authorization: abc123').includes('abc123'), 'credential assignments are sanitized');
assert.equal(isPrivateHost('localhost'), true);
assert.equal(isPrivateHost('127.0.0.1'), true);
assert.equal(isPrivateHost('10.4.0.2'), true);
assert.equal(isPrivateHost('[::1]'), true);
assert.equal(isPrivateHost('[::ffff:7f00:1]'), true, 'hexadecimal IPv4-mapped loopback is private');
assert.equal(isPrivateHost('[::ffff:808:808]'), false, 'public IPv4-mapped addresses remain allowed');
assert.equal(isPrivateHost('tgvidx.lovable.app'), false);
assert.equal(isPrivateHost('8.8.8.8'), false);
assert.equal(classifyElfuraRelayError({ error: 'invalid or expired stream ticket' }), 'invalid-or-expired-stream-ticket');
assert.equal(classifyElfuraRelayError({ error: 'automated scraper blocked' }), 'automated-scraper-blocked');
assert.equal(classifyElfuraRelayError({ error: 'upstream responded 403' }), 'upstream-error');
assert.equal(classifyElfuraRelayError({ error: 'token=private-value' }), 'other-or-unknown');

console.log('✓ TGVIDX case-study sanitizer redacts credentials, query values and private destinations offline');
