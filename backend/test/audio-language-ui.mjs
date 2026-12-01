import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {buildTrackList, providerVariantLanguage, sourceLanguageLabel, trackLanguage} from '../../src/core/audio.ts';

// These are generic test fixtures, not registered production source IDs.
assert.equal(providerVariantLanguage({audioVariant:'sub'}),'ja');
assert.equal(providerVariantLanguage({audioVariant:'dub'}),'en');
assert.equal(providerVariantLanguage({audioVariant:'sub',audioLang:'en'}),null,'confirmed language wins over a provider hint');
assert.equal(providerVariantLanguage({audioVariant:'sub',availableAudioLangs:['en']}),null);
assert.equal(providerVariantLanguage({audioVariant:'dub',multiAudio:true}),null);
assert.equal(sourceLanguageLabel({claimedAudioLangs:['en','ja']}),'English + Japanese',
  'explicit Nxsha filename language claims are rendered instead of Unknown');
assert.equal(sourceLanguageLabel({availableAudioLangs:['en','ja'],multiAudio:true}),'English + Japanese',
  'verified multi-audio languages are shown in the source list');
assert.equal(sourceLanguageLabel({availableAudioLangs:['hi']}),'Hindi');
assert.equal(sourceLanguageLabel({multiAudio:true}),'Multi-Audio');
assert.equal(sourceLanguageLabel({}),'Unknown');
const tracks=buildTrackList({native:[{id:0,lang:'und',label:'Audio'}],discoveredSourceLangs:[
 {lang:'ja',active:true,providerHint:true},{lang:'ja',providerHint:true},{lang:'en',providerHint:true},{lang:'en',providerHint:true},
]});
assert.equal(tracks.filter(t=>t.lang==='ja').length,1);
assert.equal(tracks.filter(t=>t.lang==='en').length,1);
assert.equal(tracks.find(t=>t.lang==='ja').providerHint,true);
assert.equal(tracks.find(t=>t.lang==='en').providerHint,true);
const confirmed=buildTrackList({native:[{id:0,lang:'en',label:'English'}],discoveredSourceLangs:[{lang:'en',providerHint:true}]});
assert.equal(confirmed.length,1);assert.equal(confirmed[0].providerHint,undefined);

// HLS/DASH can report `lang: "und"` while the manifest NAME/label carries
// the language. Those engine tracks must become real native picker entries,
// not "Original" duplicates beside the backend's verified language list.
assert.equal(trackLanguage('und','1. English Audio'),'en');
assert.equal(trackLanguage('und','Hindi / English'),'und','mixed names are not guessed as one language');
const manifestTracks=buildTrackList({native:[
 {id:0,lang:'und',label:'1. English Audio',default:true},
 {id:1,lang:'und',label:'2. Japanese Audio'},
],discoveredSourceLangs:[{lang:'en'},{lang:'ja'}]});
assert.deepEqual(manifestTracks.map(({kind,lang,label})=>({kind,lang,label})),[
 {kind:'native',lang:'en',label:'English'},
 {kind:'native',lang:'ja',label:'Japanese'},
],'manifest languages appear once as selectable native picker tracks');

// Exercise the player's actual getAudioTracks() list with distinct `primary`
// and `sources[]` objects, as they are after JSON decoding from the API.
const playerBundle=await build({entryPoints:['src/core/player.ts'],bundle:true,platform:'node',format:'esm',write:false,external:['hls.js','dashjs']});
const {ElfuraPlayer}=await import(`data:text/javascript;base64,${Buffer.from(playerBundle.outputFiles[0].text).toString('base64')}`);
const primary={id:'fixture-multi:1',sourceId:'fixture-multi',label:'Manifest Multi-Audio',type:'hls',url:'https://fixture.test/multi.m3u8',quality:'auto',fingerprint:'manifest-fp',audioTracks:[],subtitles:[]};
const listedSource={...primary};
const player=Object.create(ElfuraPlayer.prototype);
Object.assign(player,{input:{config:{audioTracks:[],persistAudio:false}},sources:[listedSource],currentSource:primary,currentAudio:null,audioTracks:[],desiredAudioLang:null,activeProbe:null,failedFingerprints:new Set(),failedSourceIds:new Set(),emit:()=>{},applyInitialAudio:()=>{}});
assert.equal(player.dashAudioLang({lang:'und',labels:[{text:'1. English Audio'}]}),'en','DASH labels use the same manifest-name recovery');
assert.equal(player.dashAudioLang({lang:'und',labels:[{text:'2. Japanese Audio'}]}),'ja');
player.recordDiscoveredAudioLangs(primary,['en','ja']);
assert.equal(primary.multiAudio,true,'manifest discovery updates the active primary object');
assert.equal(listedSource.multiAudio,true,'manifest discovery also updates the sources-list entry');
player.mergeNativeAudio([
 {id:0,lang:'und',label:'1. English Audio',default:true},
 {id:1,lang:'und',label:'2. Japanese Audio'},
]);
assert.deepEqual(player.getAudioTracks().map(({kind,lang,label})=>({kind,lang,label})),[
 {kind:'native',lang:'en',label:'English'},
 {kind:'native',lang:'ja',label:'Japanese'},
],'the actual player picker list contains the manifest languages, without an Original ghost row');
console.log('audio variant labels: deduplication, explicit hint handling, manifest-language recovery, and verified-track precedence passed');
