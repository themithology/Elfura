import assert from 'node:assert/strict';
import { build } from 'esbuild';
import {dashIsHevcOnly,dashHevcCodecs,dashHevcDefinitelyUnsupported} from '../../src/core/dash-codecs.ts';
import {hlsCodecSetIsHevcOnly,hlsHevcCodecMimeTypes,hlsHevcCodecSets,hlsHevcDefinitelyUnsupported} from '../../src/core/hls-codecs.ts';
import {playbackTimeouts} from '../../src/core/playback-timing.ts';
const adaptation=(attrs,reps)=>`<AdaptationSet ${attrs}>${reps.map(a=>`<Representation ${a}/>`).join('')}</AdaptationSet>`;
const audio=adaptation('mimeType="audio/mp4" codecs="mp4a.40.2"',['id="audio"']);
const hevc=adaptation('contentType="video" codecs="hev1.1.6.L93.90"',['id="1"','id="2"']);
assert.equal(dashIsHevcOnly(`<MPD><Period>${hevc}${audio}</Period></MPD>`),true);
assert.equal(dashIsHevcOnly(`<MPD>${adaptation('mimeType="video/mp4"',["codecs='hvc1.1.6.L120.90'",'codecs="avc1.640028"'])}</MPD>`),false,'mixed codecs stay eligible');
assert.equal(dashIsHevcOnly(`<MPD>${adaptation('mimeType="video/mp4"',['codecs="hvc1.1.6.L120.90"','id="unknown"'])}</MPD>`),false,'unknown codec stays eligible');
assert.equal(dashIsHevcOnly(`<MPD>${hevc}<AdaptationSet contentType="video"/></MPD>`),false,'unknown representation layout stays eligible');
assert.equal(dashIsHevcOnly(`<MPD>${hevc}<AdaptationSet><Representation codecs="avc1.4d401f"/></AdaptationSet></MPD>`),false,'untyped set could be an alternative video');
assert.equal(dashIsHevcOnly(`<MPD>${audio}</MPD>`),false);
assert.equal(dashIsHevcOnly('<MPD/>'),false);
const exact=`<MPD><Period>${hevc}${audio}</Period></MPD>`;
assert.deepEqual(dashHevcCodecs(exact),['hev1.1.6.L93.90']);
assert.equal(dashHevcDefinitelyUnsupported(exact,mime=>mime.includes('hev1.1.6.L93.90')),false,'the advertised profile must be tested, not a generic profile');
assert.equal(dashHevcDefinitelyUnsupported(exact,()=>false),true);
assert.equal(dashHevcDefinitelyUnsupported(exact,()=>{throw Error('probe failure')}),false,'unknown capability remains eligible');
assert.equal(dashHevcDefinitelyUnsupported('<MPD/>',()=>false),false);
assert.deepEqual(playbackTimeouts(['slowManifest']),{manifest:12000,level:12000,fragment:15000,startup:15000});
assert.deepEqual(playbackTimeouts(['hevcFirst']),{manifest:12000,level:12000,fragment:15000,startup:15000});
assert.deepEqual(playbackTimeouts(['aggregator']),{manifest:5500,level:5500,fragment:7000,startup:10000});

const hlsHevc=`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="hvc1.1.6.L93.90,mp4a.40.2"\nvariant.m3u8\n`;
assert.equal(hlsCodecSetIsHevcOnly('hvc1.1.6.L93.90,mp4a.40.2'),true);
assert.deepEqual(hlsHevcCodecMimeTypes('hvc1.1.6.L93.90,mp4a.40.2'),[
  'video/mp4;codecs=hvc1.1.6.L93.90','audio/mp4;codecs=mp4a.40.2',
],'HLS.js probes video and audio separately with the advertised profiles');
assert.deepEqual(hlsHevcCodecSets(hlsHevc),['hvc1.1.6.L93.90,mp4a.40.2']);
const probedMimes=[];
assert.equal(hlsHevcDefinitelyUnsupported(hlsHevc,mime=>{probedMimes.push(mime);return mime.startsWith('video/')}),true);
assert.deepEqual(probedMimes,['video/mp4;codecs=hvc1.1.6.L93.90','audio/mp4;codecs=mp4a.40.2']);
assert.equal(hlsHevcDefinitelyUnsupported(hlsHevc,mime=>mime.startsWith('video/')),true,'an unsupported audio codec also makes that HLS variant unplayable');
assert.equal(hlsHevcDefinitelyUnsupported(hlsHevc,()=>true),false,'a supported exact codec stays eligible');
assert.equal(hlsHevcDefinitelyUnsupported(hlsHevc,()=>{throw Error('probe unavailable')}),false,'unknown capability stays eligible');
const hlsMixed=`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="hvc1.1.6.L93.90,mp4a.40.2"\nhevc.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="avc1.64001f,mp4a.40.2"\navc.m3u8\n`;
assert.equal(hlsHevcCodecSets(hlsMixed),null,'a manifest with an AVC fallback is not rejected as HEVC-only');
assert.equal(hlsHevcCodecSets('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="hvc1.1.6.L93.90,vendor.codec"\nvariant.m3u8\n'),null,'unknown codecs remain inconclusive');
assert.equal(hlsHevcDefinitelyUnsupported('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvariant.m3u8\n',()=>false),false,'missing codec metadata is inconclusive');
assert.equal(hlsHevcCodecSets('#EXTM3U\n#EXTINF:4.0,\nsegment.ts\n'),null,'media playlists are left to the engine');

// Native `canPlayType` must never overrule the MSE result used by hls.js.
const playerBundle=await build({entryPoints:['src/core/player.ts'],bundle:true,platform:'node',format:'esm',write:false,external:['hls.js','dashjs','@jellyfin/libass-wasm']});
const {ElfuraPlayer}=await import(`data:text/javascript;base64,${Buffer.from(playerBundle.outputFiles[0].text).toString('base64')}`);
const canPlayCalls=[];
const capabilityPlayer=Object.create(ElfuraPlayer.prototype);
Object.assign(capabilityPlayer,{video:{canPlayType:mime=>{canPlayCalls.push(mime);return 'probably'}},HlsClass:{isSupported:()=>true}});
const previousMediaSource=globalThis.MediaSource;
const probeMime='video/mp4;codecs=hvc1.1.6.L93.90';
try{
  globalThis.MediaSource={isTypeSupported:()=>false};
  assert.equal(capabilityPlayer.supportsMimeType(probeMime,'mse'),false);
  assert.equal(capabilityPlayer.supportsHlsMimeType(probeMime),false);
  assert.deepEqual(canPlayCalls,[],'native playback capability cannot make an MSE-rejected HEVC codec look supported');
  assert.equal(capabilityPlayer.supportsMimeType(probeMime,'native'),true,'native playback can still use its own capability result');
  assert.deepEqual(canPlayCalls,[probeMime]);
  delete globalThis.MediaSource;
  assert.equal(capabilityPlayer.supportsMimeType(probeMime,'mse'),true,'missing MSE detector is inconclusive, not a rejection');
}finally{
  if(previousMediaSource===undefined)delete globalThis.MediaSource;
  else globalThis.MediaSource=previousMediaSource;
}
console.log('HLS/DASH codec guards, MSE/native capability separation, and trait-driven playback timing passed');
