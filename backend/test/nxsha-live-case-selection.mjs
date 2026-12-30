import assert from 'node:assert/strict';
import {
  MAX_NXSHA_LIVE_CASES,
  classifyNxshaUhdAttemptFailure,
  classifyNxshaUhdAudit,
  selectNxshaLiveCases,
} from './nxsha-live-case-utils.mjs';

const movies = Array.from({ length: 12 }, (_, index) => String(1000 + index));
const episodes = Array.from({ length: 4 }, (_, index) => ({
  tmdbId: String(2000 + index),
  season: 1,
  episode: 1,
}));
const defaultCases = selectNxshaLiveCases(movies, episodes);
assert.equal(defaultCases.length, MAX_NXSHA_LIVE_CASES);
assert.equal(defaultCases.filter(testCase => testCase.mediaType === 'movie').length, 8);
assert.equal(defaultCases.filter(testCase => testCase.mediaType === 'tv').length, 4);
assert.deepEqual(defaultCases.slice(0, 8).map(testCase => testCase.mediaType), [
  'movie', 'tv', 'movie', 'tv', 'movie', 'tv', 'movie', 'tv',
]);

const manyEpisodes = Array.from({ length: 12 }, (_, index) => ({
  tmdbId: String(3000 + index),
  season: 1,
  episode: 1,
}));
const equalCases = selectNxshaLiveCases(movies, manyEpisodes);
assert.equal(equalCases.length, MAX_NXSHA_LIVE_CASES);
assert.equal(equalCases.filter(testCase => testCase.mediaType === 'movie').length, 6);
assert.equal(equalCases.filter(testCase => testCase.mediaType === 'tv').length, 6);
assert.equal(selectNxshaLiveCases([], episodes).length, episodes.length, 'TV-only inputs remain supported');
assert.equal(selectNxshaLiveCases(movies, []).length, MAX_NXSHA_LIVE_CASES, 'movie-only inputs remain capped');

const failed502 = {
  relayPrefix: { status: 502, contentType: 'application/json' },
  relayResponses: [{ candidateId: 'source-3:14', status: 502, contentType: 'application/json' }],
  finalState: {
    mediaEvents: [{ id: 'source-3:14', kind: 'video:error', errorCode: 4 }],
  },
};
assert.equal(classifyNxshaUhdAttemptFailure(failed502, 'source-3:14'), 'relay-http-502',
  'an upstream JSON gateway failure is reported as HTTP, not confused with an MP4 decode failure');

const rejectedMatroska = {
  relayResponses: [{ candidateId: 'source-3:11', status: 415, contentType: 'application/json' }],
  finalState: {
    mediaEvents: [{ id: 'source-3:11', kind: 'video:error', errorCode: 4 }],
  },
};
assert.equal(classifyNxshaUhdAttemptFailure(rejectedMatroska, 'source-3:11'), 'unsupported-matroska-container');

const decodedBelowUhd = {
  relayPrefix: { status: 206, contentType: 'video/mp4' },
  relayResponses: [{ candidateId: 'source-3:6', status: 206, contentType: 'video/mp4' }],
  finalState: {
    mediaEvents: [{ id: 'source-3:6', kind: 'video:error', errorCode: 4 }],
  },
};
assert.equal(classifyNxshaUhdAttemptFailure(decodedBelowUhd, 'source-3:6'), 'media-error-4');

assert.equal(classifyNxshaUhdAudit([
  { source3OptionCount: 4, discovery: 'no-uhd-option', candidates: [], attempts: [] },
  { source3OptionCount: 3, discovery: 'no-uhd-option', candidates: [], attempts: [] },
]), 'provider-no-uhd-offer', 'a provider inventory with no UHD rows is diagnostic, not a player regression');
assert.equal(classifyNxshaUhdAudit([
  { source3OptionCount: 4, candidates: [{ id: 'source-3:1' }], attempts: [{ failure: 'unsupported-matroska-container' }] },
  { source3OptionCount: 3, candidates: [{ id: 'source-3:2' }], attempts: [{ failure: 'relay-http-403' }] },
]), 'provider-upstream-unavailable', 'invalid-container and upstream HTTP refusals do not blame the browser player');
assert.equal(classifyNxshaUhdAudit([
  { source3OptionCount: 4, candidates: [{ id: 'source-3:3' }], attempts: [{ failure: 'playback-timeout' }] },
]), 'application-regression', 'a candidate that passes relay checks but fails to play remains a failing test');

console.log('✓ Nxsha UHD audit distinguishes provider inventory/upstream failures from browser-player regressions');
