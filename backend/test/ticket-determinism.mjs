/**
 * Deterministic stream tickets.
 *
 * Every viewer of the same lane must seal the identical ticket inside a
 * 5-minute bucket; otherwise no edge/shared cache can dedupe media URLs and
 * the origin box becomes the only thing between every viewer and every byte.
 * Different lanes (or different buckets) must not collide, and the ticket
 * must still round-trip through openStreamTicket.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sealStreamTicket, openStreamTicket } from '../../dist/backend/security.js';

const secret = crypto.createHash('sha256').update('ticket-determinism-test').digest();

const lane = { u: 'https://cdn.example.org/movie/master.m3u8', k: 'm', h: { Referer: 'https://example.org/' } };

const a = sealStreamTicket(secret, lane);
const b = sealStreamTicket(secret, lane);
assert.equal(a, b, 'identical lane inside one bucket must seal the identical ticket');

const otherLane = sealStreamTicket(secret, { ...lane, u: 'https://cdn.example.org/movie/other.m3u8' });
assert.notEqual(a, otherLane, 'different lanes must seal different tickets');

const otherSecret = crypto.createHash('sha256').update('ticket-determinism-other').digest();
const foreign = sealStreamTicket(otherSecret, lane);
assert.notEqual(a, foreign, 'a different secret must seal different tickets');

const opened = openStreamTicket(secret, a);
assert.ok(opened, 'the deterministic ticket must round-trip');
assert.equal(opened.u, lane.u);
assert.equal(opened.k, 'm');
assert.equal(typeof opened.exp, 'number');

const future = openStreamTicket(secret, sealStreamTicket(secret, lane, 300));
assert.ok(future && future.exp >= Math.floor(Date.now() / 1000 / 300) * 300 + 299, 'ttl honored (bucketed)');

console.log('✓ deterministic tickets: same lane = same URL inside a 5-minute bucket, lanes/secrets never collide, round-trip holds');
