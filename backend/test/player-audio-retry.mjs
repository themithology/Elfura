// A failed language search must not erase the viewer's preference. Selecting a
// multi-audio server afterwards should retain that language and allow a fresh
// explicit retry of sources that failed transiently on the previous attempt.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/core/player.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  external: ['hls.js', 'dashjs'],
});
const { ElfuraPlayer } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`,
);

const english = {
  id: 'english', sourceId: 'source-1', label: 'Source 1 · English', type: 'mp4',
  url: 'https://media.example/en.mp4', quality: '1080p', audioLang: 'en', audioTracks: [], subtitles: [],
};
const directHindi = {
  id: 'direct-hindi', sourceId: 'source-2', label: 'Source 2 · Hindi', type: 'mp4',
  url: 'https://media.example/hi.mp4', quality: '1080p', audioLang: 'hi', fingerprint: 'fp-hi', audioTracks: [], subtitles: [],
};
const multiAudio = {
  id: 'multi-audio', sourceId: 'source-3', label: 'Source 3 · Multi-Audio', type: 'hls',
  url: 'https://media.example/master.m3u8', quality: '1080p', multiAudio: true,
  availableAudioLangs: ['en', 'hi'], fingerprint: 'fp-multi', audioTracks: [], subtitles: [],
};

const player = Object.create(ElfuraPlayer.prototype);
player.sources = [english, directHindi, multiAudio];
player.currentSource = english;
player.currentAudio = null;
player.audioTracks = [];
player.failedSourceIds = new Set();
player.failedFingerprints = new Set();
player.measuredRttByFp = new Map();
player.desiredAudioLang = null;
player.initialAudioApplied = false;
player.audioSearchSeq = 0;
player.activeProbe = null;
player.destroyed = false;
player.video = { currentTime: 0, paused: true, readyState: 0 };
player.shell = { dataset: {} };
player.input = { config: { persistAudio: false } };
player.emit = () => {};
player.canPreProbeViaFetch = () => false;
player.reorderSourcesHierarchy = () => {};
player.recordDiscoveredAudioLangs = () => {};

let activated = null;
player.activateSourceOption = async (option) => {
  activated = option;
  player.currentSource = option;
};

const attempts = [];
let retrySucceeds = false;
player.probeRawCandidateForLanguage = async (option, lang) => {
  attempts.push({ id: option.id, lang });
  player.currentSource = option;
  return { ok: retrySucceeds && option.id === 'multi-audio', loadFailed: !retrySucceeds };
};

const firstAttempt = await player.setAudio('hi');
assert.equal(firstAttempt, false, 'the first Hindi attempt should exhaust the failing fixture sources');
assert.equal(player.currentSource.id, 'english', 'failed language search restores working playback');
assert.equal(player.desiredAudioLang, 'hi', 'failure must not erase the requested language preference');
assert.deepEqual(attempts.map(({ id }) => id), ['multi-audio', 'direct-hindi']);

// This is the same path used by the Sources tab. It must clear transient
// failure marks and carry Hindi onto the manually selected multi-audio source.
const selected = await player.setSource('multi-audio');
assert.equal(selected, true);
assert.equal(player.currentSource.id, 'multi-audio');
assert.equal(player.desiredAudioLang, 'hi', 'manual multi-audio server selection keeps the failed language request');
assert.equal(player.failedSourceIds.size, 0, 'manual selection gives failed candidates a fresh attempt');
assert.equal(player.failedFingerprints.size, 0, 'manual selection clears stale fingerprint failures');

// A second explicit request retries the same multi-audio source and can now win.
retrySucceeds = true;
const retry = await player.setAudio('hi');
assert.equal(retry, true, 'a fresh user request must retry a source failed on the previous attempt');
assert.equal(player.currentSource.id, 'multi-audio');
assert.equal(player.currentAudio.lang, 'hi');
assert.deepEqual(attempts.map(({ id }) => id), ['multi-audio', 'direct-hindi', 'multi-audio']);

// A manually selected provider family outranks a faster multi-audio option from
// another provider, but only after the candidate is actually verified.
const manualEnglish = { ...english, id: 'manual-english', sourceId: 'manual-provider' };
const manualHindi = { ...directHindi, id: 'manual-hindi', sourceId: 'manual-provider', latencyHintMs: 900 };
const fasterOtherProvider = { ...multiAudio, id: 'faster-other-provider', sourceId: 'other-provider', latencyHintMs: 1 };
const manualPlayer = Object.create(ElfuraPlayer.prototype);
Object.assign(manualPlayer, {
  sources: [manualEnglish, manualHindi, fasterOtherProvider],
  currentSource: null,
  currentAudio: null,
  audioTracks: [],
  failedSourceIds: new Set(),
  failedFingerprints: new Set(),
  measuredRttByFp: new Map(),
  desiredAudioLang: null,
  initialAudioApplied: false,
  audioSearchSeq: 0,
  activeProbe: null,
  destroyed: false,
  video: { currentTime: 0, paused: true, readyState: 0 },
  shell: { dataset: {} },
  input: { config: { persistAudio: false } },
  emit: () => {},
  canPreProbeViaFetch: () => false,
  reorderSourcesHierarchy: () => {},
  recordDiscoveredAudioLangs: () => {},
});
manualPlayer.activateSourceOption = async (option) => { manualPlayer.currentSource = option; };
const manualAttempts = [];
manualPlayer.probeRawCandidateForLanguage = async (option) => {
  manualAttempts.push(option.id);
  manualPlayer.currentSource = option;
  return { ok: option.id === 'manual-hindi' };
};
await manualPlayer.setSource('manual-english');
const manualLanguageSwitch = await manualPlayer.setAudio('hi');
assert.equal(manualLanguageSwitch, true);
assert.equal(manualPlayer.currentSource.id, 'manual-hindi', 'manually selected provider is tried before cross-provider speed ranking');
assert.deepEqual(manualAttempts, ['manual-hindi']);

// Regression: a measured multilingual lane does not contain the selected
// language, a low-quality same-language ABR lane is available, and a fixed
// 1080p same-language stream is the best usable match. The old priority put
// the unrelated multi-audio lane first, then the 480p ABR lane ahead of 1080p.
const multilingualWithoutHindi = {
  id: 'multilingual-no-hi', sourceId: 'source-multi', label: 'Multi-Audio · 1080p', type: 'hls',
  url: 'https://media.example/multi.m3u8', quality: '1080p', multiAudio: true,
  availableAudioLangs: ['en', 'te'], audioTracks: [], subtitles: [],
};
const hindi480 = {
  id: 'hindi-480', sourceId: 'source-low', label: 'Hindi ABR · 480p', type: 'hls',
  url: 'https://media.example/hi-480.m3u8', quality: '480p', qualityLadder: [360, 480],
  audioLang: 'hi', availableAudioLangs: ['hi'], audioTracks: [], subtitles: [],
};
const hindi1080 = {
  id: 'hindi-1080', sourceId: 'source-high', label: 'Hindi · 1080p', type: 'mp4',
  url: 'https://media.example/hi-1080.mp4', quality: '1080p', audioLang: 'hi',
  availableAudioLangs: ['hi'], audioTracks: [], subtitles: [],
};
const qualityFallbackPlayer = Object.create(ElfuraPlayer.prototype);
Object.assign(qualityFallbackPlayer, {
  sources: [multilingualWithoutHindi, hindi480, hindi1080],
  currentSource: hindi480,
  currentAudio: null,
  audioTracks: [],
  failedSourceIds: new Set(),
  failedFingerprints: new Set(),
  measuredRttByFp: new Map(),
  desiredAudioLang: 'hi',
  initialAudioApplied: true,
  audioSearchSeq: 0,
  activeProbe: null,
  destroyed: false,
  video: { currentTime: 0, paused: true, readyState: 2 },
  shell: { dataset: {} },
  input: { config: { persistAudio: false } },
  emit() {},
  canPreProbeViaFetch: () => false,
  reorderSourcesHierarchy() {},
  recordDiscoveredAudioLangs() {},
});
const qualityAttempts = [];
qualityFallbackPlayer.probeRawCandidateForLanguage = async (option, lang) => {
  qualityAttempts.push({ id: option.id, lang });
  qualityFallbackPlayer.currentSource = option;
  return option.id === 'multilingual-no-hi'
    ? { ok: false, loadFailed: false }
    : { ok: true };
};
assert.equal(await qualityFallbackPlayer.setAudio('hi'), true,
  'the selected language should remain playable when the multilingual lane has no matching rendition');
assert.equal(qualityFallbackPlayer.currentSource.id, 'hindi-1080',
  'choose the highest-quality verified stream in Hindi, not the 480p ABR lane');
assert.deepEqual(qualityAttempts, [{ id: 'hindi-1080', lang: 'hi' }],
  'do not waste the selected-language search on a multilingual source that has no Hindi evidence');

// The fetch-probe race must not undo the ranking when a lower-quality match
// responds first: wait for the higher-quality same-language candidate to either
// verify or fail before selecting the 480p stream.
qualityFallbackPlayer.probeCandidateViaFetch = async (option) => {
  await new Promise(resolve => setTimeout(resolve, option.id === 'hindi-1080' ? 90 : 5));
  return { ok: true, loadFailed: false, rttMs: option.id === 'hindi-1080' ? 90 : 5 };
};
const racedQuality = await qualityFallbackPlayer.raceCandidatesBatch([hindi480, hindi1080], 'hi');
assert.equal(racedQuality.winner?.id, 'hindi-1080',
  'a slower verified 1080p Hindi source must beat a faster 480p Hindi response');

console.log('Audio preference survives failure; manual source selection, explicit retry, and highest-quality language fallback are honored.');
