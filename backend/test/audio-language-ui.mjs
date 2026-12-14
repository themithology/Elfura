import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {buildTrackList, extractHlsAudioRenditions, sourceLanguageLabel, trackLanguage} from '../../src/core/audio.ts';

// Provider language claims render with clean production labels while remaining
// selectable source-level choices with internal provenance when nothing is measured.
assert.equal(sourceLanguageLabel({claimedAudioLangs:['en','ja']}),'',
  'raw internal catalogue fields are not consumed by the display helper');
assert.equal(sourceLanguageLabel({claimedAudioLang:'hi',audioLabel:'Hindi'}),'');
assert.equal(sourceLanguageLabel({reportedAudioLangs:['en','ja']}),'English + Japanese',
  'provider language hints use clean labels in the production source list');
assert.equal(sourceLanguageLabel({reportedAudioLangs:['mul','und']}),'',
  'layout-only or unknown claims do not create a language badge');
assert.equal(sourceLanguageLabel({audioLang:'mul',multiAudio:true}),'',
  'the generic multi-language marker is not shown as a track label');
assert.equal(sourceLanguageLabel({audioLang:'und',multiAudio:true}),'',
  'track counts or layout flags without identified languages do not create a badge');
assert.equal(sourceLanguageLabel({
  availableAudioLangs:['en','ja'],multiAudio:true,reportedAudioLangs:['fr'],
}),'English + Japanese',
  'measured distinct manifest languages win over provider claims');
assert.equal(sourceLanguageLabel({availableAudioLangs:['hi']}),'Hindi');
assert.equal(sourceLanguageLabel({audioLang:'te'}),'Telugu');
assert.equal(sourceLanguageLabel({}),'');
const tracks=buildTrackList({native:[{id:0,lang:'und',label:'Audio'}],discoveredSourceLangs:[
 {lang:'ja',active:true},{lang:'ja'},{lang:'en'},{lang:'en'},
]});
assert.equal(tracks.filter(t=>t.lang==='ja').length,1);
assert.equal(tracks.filter(t=>t.lang==='en').length,1);
assert.equal(tracks.some(t=>Object.hasOwn(t,'providerHint')),false,
  'audio-track entries do not carry provider provenance labels');
const reportedTracks=buildTrackList({native:[{id:0,lang:'und',label:'Audio',default:true}],discoveredSourceLangs:[
 {lang:'fr',active:true,reported:true},{lang:'de',reported:true},
]});
assert.deepEqual(reportedTracks.filter(t=>t.kind==='source').map(t=>t.lang).sort(),['de','fr'],
  'provider reports produce selectable source-language choices');
assert.equal(reportedTracks.find(t=>t.kind==='native')?.lang,'und',
  'a provider report never relabels an unknown native track or fabricates a native switch');
assert.equal(reportedTracks.find(t=>t.lang==='fr')?.label,'French');
assert.equal(reportedTracks.find(t=>t.lang==='fr')?.reported,true,
  'the clean label does not discard internal provider provenance');
assert.equal(reportedTracks.find(t=>t.lang==='fr')?.default,false,
  'a report-only language is never presented as active by default');
const confirmed=buildTrackList({native:[{id:0,lang:'en',label:'English'}],discoveredSourceLangs:[{lang:'en'}]});
assert.equal(confirmed.length,1);
assert.deepEqual(buildTrackList({discoveredSourceLangs:[{lang:'und',active:true}]}),[],
  'unknown source language metadata does not manufacture an Original track');

// HLS/DASH can report `lang: "und"` while the manifest NAME/label carries
// the language. Those engine tracks must become real native picker entries,
// not "Original" duplicates beside the backend's verified language list.
assert.equal(trackLanguage('und','1. English Audio'),'en');
assert.equal(trackLanguage('und','हिन्दी 5.1'),'hi','localized HLS labels resolve through Intl.DisplayNames endonyms');
assert.equal(trackLanguage('und','বাংলা Stereo'),'bn','script-localized HLS labels resolve without an English language name');
assert.equal(trackLanguage('und','Hindi / English'),'und','mixed names are not guessed as one language');
const flexibleAudioManifest=[
 '#EXTM3U',
 '#EXT-X-MEDIA: TYPE = "AUDIO", GROUP-ID = "a", NAME = "1. English, Stereo", LANGUAGE = eng, URI="en.m3u8", DEFAULT = "YES"',
 '#EXT-X-MEDIA:LANGUAGE="und",TYPE="AUDIO",GROUP-ID="a",NAME="2. हिन्दी 5.1",URI="hi.m3u8",DEFAULT=NO',
 '#EXT-X-MEDIA:TYPE="AUDIO",GROUP-ID="a",NAME="Hindi / English",URI="mixed.m3u8"',
].join('\n');
assert.deepEqual(extractHlsAudioRenditions(flexibleAudioManifest).map(({lang,uri,default:isDefault})=>({lang,uri,isDefault})),[
 {lang:'en',uri:'en.m3u8',isDefault:true},
 {lang:'hi',uri:'hi.m3u8',isDefault:false},
 {lang:'und',uri:'mixed.m3u8',isDefault:false},
],'the player pre-probe parses quoted types, ISO-639-2 tags, numbered Unicode labels, and ambiguous tracks consistently');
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
const playerBundle=await build({entryPoints:['src/core/player.ts'],bundle:true,platform:'node',format:'esm',write:false,external:['hls.js','dashjs','@jellyfin/libass-wasm']});
const {ElfuraPlayer}=await import(`data:text/javascript;base64,${Buffer.from(playerBundle.outputFiles[0].text).toString('base64')}`);
const primary={id:'fixture-multi:1',sourceId:'fixture-multi',label:'Manifest Multi-Audio',type:'hls',url:'https://fixture.test/multi.m3u8',quality:'auto',fingerprint:'manifest-fp',audioTracks:[],subtitles:[]};
const listedSource={...primary};
const player=Object.create(ElfuraPlayer.prototype);
Object.assign(player,{input:{config:{api:'/api/v1/playback',audioTracks:[],persistAudio:false}},sources:[listedSource],currentSource:primary,currentAudio:null,audioTracks:[],desiredAudioLang:null,activeProbe:null,failedFingerprints:new Set(),failedSourceIds:new Set(),emit:()=>{},applyInitialAudio:()=>{}});
const ingress=player.resolveSourceOption({
 ...primary,
 claimedAudioLang:'hi',claimedAudioLangs:['hi','en'],audioLabel:'Hindi',audioLayoutHint:'multi',audioVariant:'dub',animeSubtitleMode:'hard',
 audioLang:'ja',availableAudioLangs:['en','ja'],multiAudio:true,reportedAudioLangs:['fr'],traits:['hardSubtitle','animeEpisode'],
 audioTracks:[{lang:'fr',label:'French',url:'https://fixture.test/fr.m4a',providerHint:'catalogue label'}],
});
for(const field of ['claimedAudioLang','claimedAudioLangs','audioLabel','audioLayoutHint','audioVariant','animeSubtitleMode'])
 assert.equal(ingress[field],undefined,`source ingress strips ${field}`);
assert.deepEqual(ingress.traits,['animeEpisode'],'catalogue subtitle traits stay hidden on every source-ingress path');
assert.equal(ingress.audioTracks[0].providerHint,undefined);
assert.equal(ingress.audioLang,'ja','measured manifest language survives normalization');
assert.deepEqual(ingress.availableAudioLangs,['en','ja']);
assert.equal(ingress.multiAudio,true);
assert.equal(ingress.reportedAudioLangs,undefined,
  'measured manifest languages supersede conflicting provider reports');
const reportedIngress=player.resolveSourceOption({
 ...primary,id:'fixture-reported:1',audioLang:undefined,availableAudioLangs:undefined,multiAudio:false,
 reportedAudioLangs:['French','German','und','mul'],audioTracks:[],subtitles:[],
});
assert.deepEqual(reportedIngress.reportedAudioLangs,['fr','de'],
  'source ingress canonicalizes reported display hints and drops non-language layout values');
assert.equal(sourceLanguageLabel(reportedIngress),'French + German');
assert.equal(reportedIngress.audioLang,undefined);
assert.equal(reportedIngress.availableAudioLangs,undefined);
assert.equal(reportedIngress.audioTracks.length,0,
  'reported languages remain separate from sidecar audio assets');
player.sources=[reportedIngress];player.currentSource=reportedIngress;player.audioTracks=[];player.currentAudio=null;
player.mergeNativeAudio([]);
assert.deepEqual(player.getAudioTracks().map(({kind,lang,label,reported})=>({kind,lang,label,reported:!!reported})).sort((a,b)=>a.lang.localeCompare(b.lang)),[
 {kind:'source',lang:'de',label:'German',reported:true},
 {kind:'source',lang:'fr',label:'French',reported:true},
],'provider choices keep simple labels and internal provenance, not native tracks');
const reportedSearch=Object.create(ElfuraPlayer.prototype);
Object.assign(reportedSearch,{
 input:{config:{persistAudio:false}},sources:[reportedIngress],currentSource:null,currentAudio:null,
 audioTracks:player.getAudioTracks(),failedFingerprints:new Set(),failedSourceIds:new Set(),
 measuredRttByFp:new Map(),desiredAudioLang:null,audioSearchSeq:0,audioRequestSeq:0,
 activeProbe:null,manualSourceGroup:null,languageSearchDeadended:false,destroyed:false,
 video:{currentTime:0,paused:true,readyState:0},shell:{dataset:{}},qualityLevels:[],
 externalAudio:{deactivate(){},activate:async()=>({ok:true})},
 emit:()=>{},reorderSourcesHierarchy:()=>{},canPreProbeViaFetch:()=>false,
 probeRawCandidateForLanguage:async candidate=>{reportedSearch.currentSource=candidate;return {ok:true};},
});
assert.equal(await reportedSearch.setAudio('source:fr'),true,
  'a deliberate reported-language choice may search and select its source lane');
assert.equal(reportedSearch.currentSource.id,'fixture-reported:1');
assert.equal(reportedSearch.currentAudio,null,
 'a source selected from a report does not become engine-confirmed audio');
assert.equal(reportedSearch.desiredAudioLang,'fr',
 'the requested language remains stored separately from the unknown active language');
assert.equal(reportedSearch.currentSource.audioLang,undefined,
  'selecting a source report never rewrites it as measured manifest evidence');
player.sources=[listedSource];player.currentSource=primary;player.audioTracks=[];player.currentAudio=null;
assert.equal(player.dashAudioLang({lang:'und',labels:[{text:'1. English Audio'}]}),'en','DASH labels use the same manifest-name recovery');
assert.equal(player.dashAudioLang({lang:'und',labels:[{text:'2. Japanese Audio'}]}),'ja');
player.recordDiscoveredAudioLangs(primary,['en','ja']);
assert.equal(primary.multiAudio,true,'manifest discovery updates the active primary object');
assert.equal(listedSource.multiAudio,true,'manifest discovery also updates the sources-list entry');
assert.equal(sourceLanguageLabel(listedSource),'English + Japanese',
  'measured engine tracks restore source-row language badges after manifest discovery');
player.mergeNativeAudio([
 {id:0,lang:'und',label:'1. English Audio',default:true},
 {id:1,lang:'und',label:'2. Japanese Audio'},
]);
assert.deepEqual(player.getAudioTracks().map(({kind,lang,label})=>({kind,lang,label})),[
 {kind:'native',lang:'en',label:'English'},
 {kind:'native',lang:'ja',label:'Japanese'},
],'the actual player picker list contains the manifest languages, without an Original ghost row');
console.log('audio labels: reported languages switch through source choices; measured manifest languages remain native tracks');
