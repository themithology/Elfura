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
// language, while both a 480p Hindi ladder and a fixed 1080p Hindi stream are
// available. The highest-resolution compatible choice remains active; the
// unrelated multi-audio lane is a fallback.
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
  currentSource: hindi1080,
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
  'the highest-resolution compatible Hindi source leads a lower-resolution ladder');
assert.deepEqual(qualityAttempts, [],
  'an already-active 1080p Hindi source short-circuits a lower-resolution language search');

// A current fixed Hindi stream should not yield to a lower-resolution ladder
// when no higher-quality or equally high-quality choice is available.
const fixedToLadderPlayer = Object.create(ElfuraPlayer.prototype);
Object.assign(fixedToLadderPlayer, qualityFallbackPlayer, {
  sources: [hindi1080, hindi480],
  currentSource: hindi1080,
  currentAudio: null,
  audioTracks: [],
  failedSourceIds: new Set(),
  failedFingerprints: new Set(),
  desiredAudioLang: 'hi',
  audioSearchSeq: 0,
  audioRequestSeq: 0,
  audioSearchInflight: undefined,
});
const fixedToLadderAttempts = [];
fixedToLadderPlayer.probeRawCandidateForLanguage = async (option) => {
  fixedToLadderAttempts.push(option.id);
  fixedToLadderPlayer.currentSource = option;
  return { ok: true };
};
assert.equal(await fixedToLadderPlayer.setAudio('hi'), true);
assert.equal(fixedToLadderPlayer.currentSource.id, 'hindi-1080',
  'the current fixed Hindi stream stays active instead of downgrading to a lower-resolution ladder');
assert.deepEqual(fixedToLadderAttempts, []);

// The fetch-probe race must not let a slower lower-resolution ladder displace
// the higher-quality compatible Hindi stream.
qualityFallbackPlayer.probeCandidateViaFetch = async (option) => {
  const delay = option.id === 'hindi-480' ? 90 : 5;
  await new Promise(resolve => setTimeout(resolve, delay));
  return { ok: true, loadFailed: false, rttMs: delay };
};
const racedQuality = await qualityFallbackPlayer.raceCandidatesBatch([hindi1080, hindi480], 'hi');
assert.equal(racedQuality.winner?.id, 'hindi-1080',
  'the faster compatible 1080p stream wins over a lower-resolution ladder');

const singleHindi480 = { ...hindi1080, id: 'hindi-fixed-480', quality: '480p', url: 'https://media.example/hi-fixed-480.mp4' };
const adaptiveHindi480 = { ...hindi480, id: 'hindi-adaptive-480', url: 'https://media.example/hi-adaptive-480.m3u8' };
qualityFallbackPlayer.probeCandidateViaFetch = async (option) => {
  const delay = option.id === 'hindi-adaptive-480' ? 90 : 5;
  await new Promise(resolve => setTimeout(resolve, delay));
  return { ok: true, loadFailed: false, rttMs: delay };
};
const racedChoices = await qualityFallbackPlayer.raceCandidatesBatch([singleHindi480, adaptiveHindi480], 'hi');
assert.equal(racedChoices.winner?.id, 'hindi-adaptive-480',
  'a measured adaptive ladder wins an equal-resolution tie even when its probe is slower');

console.log('Audio preference survives failure; measured language, maximum quality, and genuine adaptive choices drive auto-selection.');
