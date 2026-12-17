// Synthetic audio verifies the real menu and source switching, not spoken language.
import assert from 'node:assert/strict';
import {createBackendServer} from '../../dist/backend/index.js';
import {loadBackendConfig} from '../../dist/backend/config.js';
import {chromium} from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import {execFileSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
const tmp=mkdtempSync(path.join(tmpdir(),'elfura-audio-language-'));
// Keep the multi-step browser flow well short of ENDLIST, even on slower CI runners.
for (const [name,hz] of [['ja',440],['en',880],['hi',660]]) execFileSync(ffmpeg.path,['-loglevel','error','-f','lavfi','-i','color=c=blue:s=160x90:r=5','-f','lavfi','-i',`sine=frequency=${hz}:sample_rate=44100`,'-t','60','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-f','mpegts',path.join(tmp,`${name}.ts`)]);
for (const [name,hz] of [['audio-ja',440],['audio-en',880],['audio-hi',660]]) execFileSync(ffmpeg.path,['-loglevel','error','-f','lavfi','-i',`sine=frequency=${hz}:sample_rate=44100`,'-t','60','-c:a','aac','-f','mpegts',path.join(tmp,`${name}.ts`)]);
execFileSync(ffmpeg.path,['-loglevel','error','-f','lavfi','-i','color=c=green:s=160x90:r=5','-t','60','-an','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p','-f','mpegts',path.join(tmp,'video.ts')]);
const {server}=createBackendServer({...loadBackendConfig(),isProd:false,requireToken:false});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
const sub={id:'fixture-audio-primary:1',sourceId:'fixture-audio-primary',label:'Fixture · Japanese',type:'hls',url:'/fixture/ja.m3u8',quality:'auto',fingerprint:'sub-fixture-1',audioLang:'ja',availableAudioLangs:['ja'],audioTracks:[],subtitles:[{lang:'en',label:'English',url:'/fixture/sub.vtt'}]};
const dub={...sub,id:'fixture-audio-primary:2',label:'Fixture · English',url:'/fixture/en.m3u8',fingerprint:'dub-fixture-1',audioLang:'en',availableAudioLangs:['en']};
const duplicate={...sub,id:'fixture-audio-duplicate:1',sourceId:'fixture-audio-duplicate',fingerprint:'sub-fixture-duplicate'};
// The backend keeps normalized provider reports separate from measured
// metadata; the player exposes them as source-level choices. Raw catalogue
// fields below simulate a stale/malformed response and must still be stripped.
const nxshaClaim={id:'source-3:claim',sourceId:'source-3',label:'Source 3 · 1080P #3',type:'hls',url:'/fixture/ja.m3u8',quality:'1080p',reportedAudioLangs:['fr','de'],claimedAudioLang:'fr',claimedAudioLangs:['fr','de'],audioLabel:'Provider',audioVariant:'dub',audioTracks:[],subtitles:[]};
const nxshaVerified={id:'source-3:verified',sourceId:'source-3-verified',label:'Source 3 · Multi-Audio · 1080P #4',type:'hls',url:'/fixture/multi.m3u8',quality:'1080p',qualityOptions:3,qualityLadder:[270,180,90],multiAudio:true,availableAudioLangs:['en','ja'],audioTracks:[],subtitles:[]};
const fixedQualitySource={id:'fixture-quality:1',sourceId:'fixture-quality',label:'Fixture · Fixed quality source',type:'hls',url:'/fixture/en.m3u8',quality:'720p',qualityOptions:4,audioTracks:[],subtitles:[]};
const manifestSource={id:'fixture-multi:1',sourceId:'fixture-multi',label:'Fixture · Manifest Multi-Audio',type:'hls',url:'/fixture/multi.m3u8',quality:'auto',qualityOptions:3,qualityLadder:[270,180,90],availableAudioLangs:['en','ja'],multiAudio:true,fingerprint:'manifest-multi-fixture',audioTracks:[],subtitles:[]};
const lateUpgradeCandidate={...manifestSource,id:'fixture-late-upgrade:1',sourceId:'source-3',label:'Fixture · Late Multi-Audio + ABR',url:'/fixture/late-upgrade.m3u8',fingerprint:'late-upgrade-fixture',livenessUnverified:true};
const priorityHindiMultiAudio={id:'fixture-priority-multi-audio:1',sourceId:'fixture-priority-multi-audio',label:'Fixture · Hindi Multi-Audio',type:'hls',url:'/fixture/priority-hindi-multi-audio.m3u8',quality:'auto',qualityOptions:3,qualityLadder:[270,180,90],availableAudioLangs:['en','hi'],multiAudio:true,fingerprint:'priority-hindi-multi-audio',audioTracks:[],subtitles:[]};
const priorityHindiMultiQuality={id:'fixture-priority-multi-quality:1',sourceId:'fixture-priority-multi-quality',label:'Fixture · Hindi Multi-Quality',type:'hls',url:'/fixture/priority-hindi-multi-quality.m3u8',quality:'auto',qualityOptions:3,qualityLadder:[270,180,90],audioLang:'hi',availableAudioLangs:['hi'],fingerprint:'priority-hindi-multi-quality',audioTracks:[],subtitles:[]};
const priorityHindiFixed={id:'fixture-priority-fixed-hindi:1',sourceId:'fixture-priority-fixed-hindi',label:'Fixture · Fixed Hindi 2160p',type:'hls',url:'/fixture/fixed-hi.m3u8',quality:'2160p',qualityOptions:1,audioLang:'hi',availableAudioLangs:['hi'],fingerprint:'priority-fixed-hindi',audioTracks:[],subtitles:[]};
const lateHindiFallback={...priorityHindiFixed,id:'fixture-late-hindi-fallback:1',sourceId:'source-1',label:'Fixture · Verified fixed Hindi fallback',quality:'480p',qualityOptions:1,qualityLadder:[480],fingerprint:'late-hindi-fallback'};
const lateHindiRecoveryCandidate={...priorityHindiMultiAudio,id:'fixture-late-hindi-adaptive:1',sourceId:'source-2',label:'Fixture · Late Hindi multi-audio ABR',fingerprint:'late-hindi-adaptive'};
const unmeasuredMultiSource={id:'fixture-multi-unmeasured:1',sourceId:'fixture-multi-unmeasured',label:'Fixture · Unmeasured HLS Multi-Audio',type:'hls',url:'/fixture/multi-unmeasured.m3u8',quality:'auto',audioTracks:[],subtitles:[]};
const unmeasuredDashSource={id:'fixture-dash-unmeasured:1',sourceId:'fixture-dash-unmeasured',label:'Fixture · Unmeasured DASH Multi-Audio',type:'dash',url:'/fixture/multi-unmeasured.mpd',quality:'auto',audioTracks:[],subtitles:[]};
const multiMasterMpd=`<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><Period>
<AdaptationSet id="audio-en" mimeType="audio/mp4" lang="en"><Representation id="a-en" bandwidth="128000" codecs="mp4a.40.2" /></AdaptationSet>
<AdaptationSet id="audio-ja" mimeType="audio/mp4" lang="ja"><Representation id="a-ja" bandwidth="128000" codecs="mp4a.40.2" /></AdaptationSet>
<AdaptationSet id="video" mimeType="video/mp4"><Representation id="v-90" bandwidth="180000" width="160" height="90" codecs="avc1.42E01E" /><Representation id="v-180" bandwidth="300000" width="320" height="180" codecs="avc1.42E01E" /><Representation id="v-270" bandwidth="500000" width="480" height="270" codecs="avc1.42E01E" /></AdaptationSet>
</Period></MPD>`;
const multiMasterManifest=[
 '#EXTM3U','#EXT-X-VERSION:3',
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="1. English Audio",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio-en.m3u8"',
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="2. Japanese Audio",LANGUAGE="ja",DEFAULT=NO,AUTOSELECT=YES,URI="audio-ja.m3u8"',
 '#EXT-X-STREAM-INF:BANDWIDTH=180000,RESOLUTION=160x90,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="audio"','video-90.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="audio"','video-180.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=480x270,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="audio"','video-270.m3u8',
].join(String.fromCharCode(10));
const priorityHindiMultiAudioManifest=[
 '#EXTM3U','#EXT-X-VERSION:3',
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="priority-audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="priority-audio-en.m3u8"',
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="priority-audio",NAME="Hindi",LANGUAGE="hi",DEFAULT=NO,AUTOSELECT=YES,URI="priority-audio-hi.m3u8"',
 '#EXT-X-STREAM-INF:BANDWIDTH=180000,RESOLUTION=160x90,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="priority-audio"','priority-video-90.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="priority-audio"','priority-video-180.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=480x270,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="priority-audio"','priority-video-270.m3u8',
].join(String.fromCharCode(10));
const priorityHindiMultiQualityManifest=[
 '#EXTM3U','#EXT-X-VERSION:3',
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="priority-hindi",NAME="Hindi",LANGUAGE="hi",DEFAULT=YES,AUTOSELECT=YES,URI="priority-ladder-audio-hi.m3u8"',
 '#EXT-X-STREAM-INF:BANDWIDTH=180000,RESOLUTION=160x90,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="priority-hindi"','priority-video-90.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="priority-hindi"','priority-video-180.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=480x270,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="priority-hindi"','priority-video-270.m3u8',
].join(String.fromCharCode(10));
let releaseUnmeasuredManifest=()=>{};
let markUnmeasuredManifestRequested=()=>{};
const unmeasuredManifestRequested=new Promise(resolve=>{markUnmeasuredManifestRequested=resolve;});
const unmeasuredManifestGate=new Promise(resolve=>{releaseUnmeasuredManifest=resolve;});
let releaseUnmeasuredDashManifest=()=>{};
let markUnmeasuredDashManifestRequested=()=>{};
const unmeasuredDashManifestRequested=new Promise(resolve=>{markUnmeasuredDashManifestRequested=resolve;});
const unmeasuredDashManifestGate=new Promise(resolve=>{releaseUnmeasuredDashManifest=resolve;});
let releaseLateUpgradeSourceWave=()=>{};
let markLateUpgradeSourceWaveRequested=()=>{};
const lateUpgradeSourceWaveRequested=new Promise(resolve=>{markLateUpgradeSourceWaveRequested=resolve;});
const lateUpgradeSourceWaveGate=new Promise(resolve=>{releaseLateUpgradeSourceWave=resolve;});
let releaseLateUpgradeManifest=()=>{};
let markLateUpgradeManifestRequested=()=>{};
const lateUpgradeManifestRequested=new Promise(resolve=>{markLateUpgradeManifestRequested=resolve;});
const lateUpgradeManifestGate=new Promise(resolve=>{releaseLateUpgradeManifest=resolve;});
let releaseHindiRecovery=()=>{};
let markHindiRecoveryRequested=()=>{};
const hindiRecoveryRequested=new Promise(resolve=>{markHindiRecoveryRequested=resolve;});
const hindiRecoveryGate=new Promise(resolve=>{releaseHindiRecovery=resolve;});
const waitForSignal=async(signal,message)=>{
 let timeout;
 try{
  await Promise.race([
   signal,
   new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error(message)),15000);}),
  ]);
 }finally{if(timeout)clearTimeout(timeout);}
};
const waitForLateUpgradeSourceWave=()=>waitForSignal(lateUpgradeSourceWaveRequested,'automatic upgrade never discovered the late source wave');
const waitForLateUpgradeManifestRequest=()=>waitForSignal(lateUpgradeManifestRequested,'automatic upgrade never preflighted the late candidate');
const waitForHindiRecoveryRequest=()=>waitForSignal(hindiRecoveryRequested,'late recovery never requested the Hindi adaptive candidate');
const waitForMetadataProbeRequests=async()=>{
 let timeout;
 try{
  await Promise.race([
   Promise.all([unmeasuredManifestRequested,unmeasuredDashManifestRequested]),
   new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('timed out waiting for inactive manifest metadata probes')),15000);}),
  ]);
 }finally{if(timeout)clearTimeout(timeout);}
};
let browser,page,step='start';const requests=[];const browserDiagnostics={pageErrors:[],consoleErrors:[],failedRequests:[],fixtureResponses:[]};
const keepDiagnostic=(list,value)=>{list.push(value);if(list.length>40)list.shift();};
const setBrowserFullscreen=async on=>{
 const current=await page.evaluate(()=>Boolean(window.__elfura?.player?.getState().fullscreen));
 if(current===on)return;
 await page.locator('.elf-fs-btn').click({force:true});
 await page.waitForFunction(expected=>window.__elfura?.player?.getState().fullscreen===expected,on,{timeout:15000});
};
try {
 browser=await chromium.launch({executablePath:await chromiumBinary.executablePath(),args:[...chromiumBinary.args,'--autoplay-policy=no-user-gesture-required']});page=await browser.newPage();
 await page.clock.install();
 await page.addInitScript(()=>localStorage.removeItem('elfura:audio-lang:v1'));
 page.on('pageerror',error=>keepDiagnostic(browserDiagnostics.pageErrors,error.message));
 page.on('console',message=>{if(message.type()==='error')keepDiagnostic(browserDiagnostics.consoleErrors,message.text());});
 page.on('requestfailed',request=>keepDiagnostic(browserDiagnostics.failedRequests,{path:new URL(request.url()).pathname,error:request.failure()?.errorText??null}));
 page.on('response',response=>{const url=new URL(response.url());if(url.pathname.startsWith('/fixture/'))keepDiagnostic(browserDiagnostics.fixtureResponses,{path:url.pathname,status:response.status()});});
 // Keep the first episode's source-switch regression limited to distinct
 // single-language lanes. A verified multi-audio source should correctly win
 // the language search in-band, which is exercised in the separate manifest
 // phase below rather than being mistaken for a failed dub-source switch.
 // Every synthetic HLS fixture is exactly 60 seconds. Keep the title metadata
 // aligned with that duration so the real wrong-content duration gate tests
 // production streams, not this intentionally short UI fixture.
 await page.route('**/api/v1/art**',route=>{
  const url=new URL(route.request().url());
  return route.fulfill({json:{type:url.searchParams.get('type')||'tv',tmdbId:url.searchParams.get('tmdb')||'46260',season:Number(url.searchParams.get('s')||1),episode:Number(url.searchParams.get('e')||1),runtime:1}});
 });
 await page.route('**/api/v1/playback**',route=>route.fulfill({json:{ok:true,primary:sub,sources:[sub,dub,duplicate,nxshaClaim,fixedQualitySource],sourceGroups:[],pendingSources:[],media:{type:'tv',tmdbId:'46260',season:1,episode:1,runtime:1}}}));
 await page.route('**/fixture/**',async route=>{
  const file=path.basename(new URL(route.request().url()).pathname);requests.push(file);
  if(file.endsWith('.vtt'))return route.fulfill({status:200,contentType:'text/vtt',body:['WEBVTT','','00:00:00.000 --> 00:00:10.000','Sample subtitle',''].join(String.fromCharCode(10))});
  if(file==='multi-unmeasured.m3u8'){
   markUnmeasuredManifestRequested();
   await unmeasuredManifestGate;
   return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:multiMasterManifest});
  }
  if(file==='multi-unmeasured.mpd'){
   markUnmeasuredDashManifestRequested();
   await unmeasuredDashManifestGate;
   return route.fulfill({status:200,contentType:'application/dash+xml',body:multiMasterMpd});
  }
  if(file==='late-upgrade.m3u8'){
   markLateUpgradeManifestRequested();
   await lateUpgradeManifestGate;
   return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:multiMasterManifest});
  }
  if(file==='multi.m3u8')return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:multiMasterManifest});
  if(file==='priority-hindi-multi-audio.m3u8')return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:priorityHindiMultiAudioManifest});
  if(file==='priority-hindi-multi-quality.m3u8')return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:priorityHindiMultiQualityManifest});
  const segmentForPlaylist={'ja.m3u8':'ja.ts','en.m3u8':'en.ts','hi.m3u8':'hi.ts','fixed-hi.m3u8':'hi.ts','video.m3u8':'video.ts','video-90.m3u8':'video.ts','video-180.m3u8':'video.ts','video-270.m3u8':'video.ts','audio-en.m3u8':'audio-en.ts','audio-ja.m3u8':'audio-ja.ts','audio-hi.m3u8':'audio-hi.ts','priority-video-90.m3u8':'video.ts','priority-video-180.m3u8':'video.ts','priority-video-270.m3u8':'video.ts','priority-audio-en.m3u8':'audio-en.ts','priority-audio-hi.m3u8':'audio-hi.ts','priority-ladder-audio-hi.m3u8':'audio-hi.ts'}[file];
  if(segmentForPlaylist)return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:60','#EXTINF:60,',segmentForPlaylist,'#EXT-X-ENDLIST'].join(String.fromCharCode(10))});
  if(file.endsWith('.ts'))return route.fulfill({status:200,contentType:'video/mp2t',body:readFileSync(path.join(tmp,file))});
  return route.fulfill({status:404,body:'missing fixture'});
 });
 // Pin this chrome assertion to the intended Japanese first source. This
 // fixture also advertises a higher-labelled English lane for later metadata
 // ranking checks, which must not pre-empt the startup-language assertion.
 // The embed page carries the static pop-under snippet; CI runners have
 // real internet and would execute it, while sandboxes block it instantly —
 // stub it so both environments behave identically.
 await page.route('**qz.eringosanfract.com/**',route=>route.fulfill({status:200,contentType:'application/javascript',body:'/* ad stubbed in tests */'}));
 await page.goto(`${base}/embed/tv/46260/1/1?autoplay=1&muted=1&source=fixture-audio-primary`,{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>!!window.__elfura?.player,null,{timeout:10000});
 await page.evaluate(()=>{
  const player=window.__elfura.player;
  window.__audioSourceTrace=[];
  player.on?.('sourceChange',detail=>window.__audioSourceTrace.push({event:'sourceChange',id:detail?.id,sourceId:detail?.sourceId,manual:detail?.manual,at:Date.now()}));
  player.on?.('server:switch',detail=>window.__audioSourceTrace.push({event:'server:switch',from:detail?.from,to:detail?.to,reason:detail?.reason,at:Date.now()}));
 });
 await page.waitForFunction(()=>{const p=window.__elfura?.player;return p?.currentSource?.id==='fixture-audio-primary:1'&&p.video?.readyState>=2&&p.getState().audioLang==='ja'},null,{timeout:20000,polling:100});
 const chromeStatus=await page.evaluate(()=>({quality:document.querySelector('.elf-quality-trigger')?.getAttribute('aria-label'),audio:document.querySelector('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)')?.getAttribute('aria-label'),subtitles:document.querySelector('.elf-subtitle-quick')?.getAttribute('aria-label')}));
 assert.match(chromeStatus.quality,/Quality & Server: Auto/,'quality should be visible without opening its menu');
 assert.match(chromeStatus.audio,/Audio: Japanese/,'current audio language should be visible in the player chrome');
 assert.match(chromeStatus.subtitles,/Subtitles: Off/,'current subtitle state should be visible in the player chrome');
 const chromeIcons=await page.evaluate(()=>{
  const audioIcon=document.querySelector('.elf-top .elf-audio-quick:not(.elf-subtitle-quick) .elf-audio-icon');
  const subtitleIcon=document.querySelector('.elf-subtitle-quick .elf-audio-icon');
  return {quality:document.querySelector('.elf-quality-trigger .elf-top-icon svg')?.outerHTML??'',audio:{kind:audioIcon?.getAttribute('data-icon')??'',svg:audioIcon?.querySelector('svg')?.outerHTML??''},captions:{kind:subtitleIcon?.getAttribute('data-icon')??'',svg:subtitleIcon?.querySelector('svg')?.outerHTML??''}};
 });
 assert.match(chromeIcons.quality,/<rect/,'quality uses the TV/play icon from the reference controls');
 assert.equal(chromeIcons.audio.kind,'translate','audio uses the A/文 translation badge from the visual reference');
 assert.match(chromeIcons.audio.svg,/class="elf-translate-card/,'the translation icon is built from overlapping language cards');
 assert.match(chromeIcons.audio.svg,/class="elf-translate-a"/,'the front card contains the Latin A glyph');
 assert.match(chromeIcons.audio.svg,/class="elf-translate-native"/,'the back card contains the translated-language glyph');
 assert.equal(chromeIcons.captions.kind,'subtitles','subtitles use the dedicated rectangular subtitle icon');
 assert(chromeIcons.captions.svg.includes('opacity=".5"')&&(chromeIcons.captions.svg.match(/<path/g)??[]).length>=6,
  'the subtitle icon is a rectangle filled with multiple text lines rather than a CC badge');
 assert.equal(await page.locator('.elf-audio-start-picker').getAttribute('data-visible'),'false',
  'startup audio choices do not appear in the inline player');
 assert.equal(await page.locator('.elf-audio-start-picker').getAttribute('aria-hidden'),'true');
 await setBrowserFullscreen(true);
 await page.waitForFunction(()=>document.querySelector('.elf-audio-start-picker')?.dataset.visible==='true',null,{timeout:10000});
 const startPicker=await page.evaluate(()=>{
  const picker=document.querySelector('.elf-audio-start-picker');
  const choices=[...document.querySelectorAll('.elf-audio-start-option')].map(option=>({id:option.dataset.audioTrackId,selected:option.getAttribute('aria-pressed')==='true'}));
  const tracks=window.__elfura.player.getAudioTracks();
  const selected=choices.find(choice=>choice.selected);
  const rect=picker.getBoundingClientRect();
  const shell=picker.closest('.elf-shell');
  const shellRect=shell.getBoundingClientRect();
  const timeline=document.querySelector('.elf-timeline-row').getBoundingClientRect();
  const scrub=document.querySelector('.elf-scrub-rail').getBoundingClientRect();
  const selectedOption=picker.querySelector('.elf-audio-start-option[data-selected="true"]');
  return {visible:picker?.getAttribute('aria-hidden')==='false',choiceIds:choices.map(choice=>choice.id),trackIds:tracks.map(track=>track.id),selectedLang:tracks.find(track=>track.id===selected?.id)?.lang,widthRatio:rect.width/shellRect.width,centerX:(rect.left+rect.width/2-shellRect.left)/shellRect.width,pickerBottom:rect.bottom,timelineTop:timeline.top,scrubTop:scrub.top,pickerBackground:getComputedStyle(picker).backgroundColor,selectedBackground:getComputedStyle(selectedOption).backgroundColor};
 });
 assert.equal(startPicker.visible,true,'the startup language row appears over playback');
 assert.deepEqual(startPicker.choiceIds,startPicker.trackIds,'the row is built from the runtime-discovered audio tracks');
 assert.equal(startPicker.selectedLang,'ja','the active language is highlighted at stream start');
 assert(startPicker.widthRatio>=0.38&&startPicker.widthRatio<=0.58,
  `the selector stays compact and close to the reference row width (${startPicker.widthRatio})`);
 assert(Math.abs(startPicker.centerX-0.5)<0.02,'the compact row remains centered horizontally');
 assert(startPicker.pickerBottom<=startPicker.timelineTop&&startPicker.pickerBottom<=startPicker.scrubTop,
  `the selector sits completely above the timeline and progress rail (picker bottom ${startPicker.pickerBottom}, timeline top ${startPicker.timelineTop}, rail top ${startPicker.scrubTop})`);
 assert.match(startPicker.pickerBackground,/rgba\(0, 0, 0, 0\)|transparent/,'the row has no full-width capsule behind it');
 assert.match(startPicker.selectedBackground,/rgba\(255, 255, 255, 0\.16\)/,
  'only the selected language receives a subtle pill highlight');
 await page.locator('.elf-audio-start-close').click();
 assert.equal(await page.locator('.elf-audio-start-picker').getAttribute('data-visible'),'false','the optional close button dismisses the startup row');
 await setBrowserFullscreen(false);
 await page.waitForFunction(()=>document.querySelector('.elf-audio-start-picker')?.dataset.visible==='false');
 assert.equal(await page.locator('.elf-audio-start-picker').getAttribute('aria-hidden'),'true',
  'exiting fullscreen keeps the startup choices hidden');
 await page.reload({waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>window.__elfura?.player?.video?.readyState>=2,null,{timeout:20000,polling:100});
 assert.equal(await page.locator('.elf-audio-start-picker').getAttribute('data-visible'),'false',
  'the startup timeout chooser also remains hidden in the inline player');
 await setBrowserFullscreen(true);
 await page.waitForFunction(()=>document.querySelector('.elf-audio-start-picker')?.dataset.visible==='true',null,{timeout:10000});
 await page.clock.fastForward(7_100);
 await page.waitForFunction(()=>document.querySelector('.elf-audio-start-picker')?.dataset.visible==='false',null,{timeout:2_000});
 assert.equal(await page.locator('.elf-audio-start-picker').getAttribute('aria-hidden'),'true','the chooser automatically hides after its startup timeout');
 await setBrowserFullscreen(false);
 assert.equal(await page.locator('.elf-audio-start-picker').getAttribute('data-visible'),'false',
  'leaving fullscreen after auto-hide does not reopen the choices');
 await page.reload({waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>window.__elfura?.player?.video?.readyState>=2,null,{timeout:20000,polling:100});
 assert.equal(await page.locator('.elf-audio-start-picker').getAttribute('data-visible'),'false',
  'the audio-selection flow starts hidden outside fullscreen');
 await setBrowserFullscreen(true);
 await page.waitForFunction(()=>document.querySelector('.elf-audio-start-picker')?.dataset.visible==='true',null,{timeout:10000});
 await page.locator('.elf-audio-start-option').filter({hasText:'English'}).click();
 await page.waitForFunction(()=>{const p=window.__elfura.player;return p.currentSource?.id==='fixture-audio-primary:2'&&p.video.readyState>=2&&p.getState().audioLang==='en'},null,{timeout:20000,polling:100});
 await page.waitForFunction(()=>document.querySelector('.elf-audio-start-option[data-selected="true"]')?.textContent?.includes('English'));
 await setBrowserFullscreen(false);
 await page.waitForFunction(()=>document.querySelector('.elf-audio-start-picker')?.dataset.visible==='false');
 step='menu';await page.locator('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)').evaluate(button=>button.click());
 const splitColumns=await page.locator('.elf-track-grid').evaluate(grid=>({count:grid.querySelectorAll('.elf-track-column').length,columns:getComputedStyle(grid).gridTemplateColumns,headings:[...grid.querySelectorAll('.elf-col-heading')].map(el=>el.textContent)}));
 assert.equal(await page.locator('.elf-panel-sidebar').evaluate(sidebar=>getComputedStyle(sidebar).display),'none',
  'the quick track picker is a focused sheet, not another Settings page');
 assert.equal(splitColumns.count,2,'audio and subtitles use a split selector');
 assert.deepEqual(splitColumns.headings,['Audio','Subtitles']);
 await page.locator('.elf-panel-close').click();
 await page.locator('.elf-subtitle-quick').click();
 await page.waitForSelector('.elf-panel[data-mode="tracks"][data-open="true"]');
 assert.equal(await page.locator('.elf-subtitle-quick').getAttribute('aria-expanded'),'true','the separate subtitle action opens the split picker on the subtitle side');
 await page.locator('.elf-panel-close').click();
 await page.locator('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)').evaluate(button=>button.click());
 const labels=await page.locator('.elf-audio-option').allTextContents();
 assert.equal(labels.filter(s=>s.includes('Japanese')).length,1,'Japanese should appear only once');
 assert.equal(labels.filter(s=>s.includes('English')).length,1,'English should appear only once');
 assert.equal(labels.filter(s=>s.includes('French')).length,1,'reported French should be selectable once');
 assert.equal(labels.filter(s=>s.includes('German')).length,1,'reported German should be selectable once');
 assert(!labels.some(s=>/SUB|DUB|Provider|Unverified/i.test(s)),
  'provider mode labels stay hidden while reported languages become source choices');
 step='switch to English';await page.locator('.elf-audio-option').filter({hasText:'English'}).click();
 await page.waitForFunction(()=>{const p=window.__elfura.player;return p.currentSource?.id==='fixture-audio-primary:2'&&p.video.readyState>=2&&p.getState().audioLang==='en'},null,{timeout:20000,polling:100});
 await page.waitForFunction(()=>document.querySelector('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)')?.getAttribute('aria-label')?.includes('English'));
 assert(requests.includes('en.ts'),'dub media must be loaded');
 step='switch to Japanese';await page.locator('.elf-audio-option').filter({hasText:'Japanese'}).click();
 await page.waitForFunction(()=>{const p=window.__elfura.player;return p.currentSource?.id==='fixture-audio-primary:1'&&p.video.readyState>=2&&p.getState().audioLang==='ja'},null,{timeout:20000,polling:100});
 await page.waitForFunction(()=>document.querySelector('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)')?.getAttribute('aria-label')?.includes('Japanese'));
 assert(requests.includes('ja.ts'),'sub media must be loaded');
 const subtitleChoice=page.locator('.elf-track-column').nth(1).locator('.elf-menu-item').filter({hasText:'English'});
 await subtitleChoice.click();
 await page.waitForFunction(()=>document.querySelector('.elf-subtitle-quick')?.getAttribute('aria-label')?.includes('English'));
 assert.match(await page.locator('.elf-subtitle-quick').getAttribute('aria-label'),/Subtitles: English/,
  'the currently selected subtitle language remains visible outside the picker');
 step='reported source choices';
 const reportedTrack=await page.evaluate(()=>window.__elfura.player.getAudioTracks().find(t=>t.lang==='fr'));
 assert.equal(reportedTrack?.kind,'source','provider reports create source-level choices, not native engine tracks');
 const frenchOption=page.locator('.elf-audio-option').filter({hasText:'French'});
 if(await page.locator('.elf-panel').getAttribute('data-open')!=='true')
  await page.locator('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)').evaluate(button=>button.click());
 await frenchOption.waitFor({state:'visible'});
 assert.equal(await frenchOption.count(),1,'reported French is visibly listed exactly once');
 // This fixture's provider claim points at a Japanese-only URL. Assert it is
 // listed as reported, but do not pretend clicking it can make that rendition French.
 const state=await page.evaluate(()=>{const p=window.__elfura.player;const mismatch=p.applyHlsProbeAudioSelection({opt:p.getSources().find(s=>s.id==='fixture-audio-primary:1'),targetLang:'ja'},[{id:0,lang:'en',name:'English'}],{audioTrack:-1});return {mismatch,sources:p.getSources().map(s=>({id:s.id,lang:s.audioLang,variant:s.audioVariant,claimed:s.claimedAudioLangs,reported:s.reportedAudioLangs})),tracks:p.getAudioTracks().map(t=>({kind:t.kind,lang:t.lang,label:t.label,providerHint:t.providerHint})),subtitleCount:p.getSubtitleTracks().length}});
 assert.equal(state.mismatch,false,'a contradictory measured manifest must override the stream-level language');
 assert.equal(state.sources.find(s=>s.id==='fixture-audio-primary:1')?.lang,'ja');
 assert.equal(state.sources.find(s=>s.id==='fixture-audio-primary:2')?.lang,'en');
 assert.equal(state.sources.find(s=>s.id==='source-3:claim')?.lang,undefined,
  'catalogue language claims are not used as measured source audio');
 assert(state.sources.every(s=>s.variant===undefined),'source mode claims are not retained by the player');
 assert.equal(state.sources.find(s=>s.id==='source-3:claim')?.claimed,undefined);
 assert.deepEqual(state.sources.find(s=>s.id==='source-3:claim')?.reported,['fr','de'],
  'only the explicitly reported display field carries provider languages');
 assert(state.tracks.some(t=>t.lang==='ja')&&state.tracks.some(t=>t.lang==='en'));
 assert(state.tracks.some(t=>t.kind==='source'&&t.lang==='fr')&&state.tracks.some(t=>t.kind==='source'&&t.lang==='de'),
  'reported languages are selectable source choices without being fabricated native tracks');
 assert(!state.tracks.some(t=>t.kind==='native'&&(t.lang==='fr'||t.lang==='de')),
  'provider reports never invent engine-native language tracks');
 assert(state.tracks.every(t=>t.providerHint===undefined),'tracks do not expose provider provenance labels');
 assert(state.subtitleCount>0,'subtitle choices remain available');
 step='source language labels';
 await page.locator('.elf-panel-close').click();
 await page.locator('.elf-settings-trigger').evaluate(button=>button.click());
 await page.locator('.elf-panel-nav-item[aria-label="Subtitles"]').click();
 assert.equal(await page.locator('.elf-panel-head .elf-panel-title').textContent(),'Subtitles',
  'the settings sidebar opens a dedicated subtitle appearance and sync page');
 assert.equal(await page.locator('.elf-panel-body [data-settings-section="subtitle-tracks"]').count(),0,
  'subtitle track selection belongs only in the separate quick picker');
 assert.equal(await page.locator('.elf-sub-preview').count(),1,'subtitle settings show a live preview before the controls');
 const textColorRow=page.locator('.elf-subtitle-settings .elf-color-row').first();
 assert.equal(await textColorRow.locator('.elf-color-swatch').count(),6,'text color is a row of designed preset swatches');
 assert.equal(await textColorRow.locator('.elf-color-custom').count(),1,'custom color is represented by a plus swatch');
 const hiddenPicker=await textColorRow.locator('.elf-color-custom-input').evaluate(input=>({opacity:getComputedStyle(input).opacity,clipPath:getComputedStyle(input).clipPath,ariaHidden:input.getAttribute('aria-hidden')}));
 assert.deepEqual(hiddenPicker,{opacity:'0',clipPath:'inset(50%)',ariaHidden:'true'},'the browser color input stays visually hidden behind the custom swatch');
 await textColorRow.getByRole('button',{name:'Colour: Yellow'}).click();
 assert.equal(await page.evaluate(()=>window.__elfura.player.getSubtitleStyle().color),'#ffe147','choosing a color swatch updates subtitles immediately');
 await textColorRow.locator('.elf-color-custom-input').evaluate(input=>{input.value='#5a78e6';input.dispatchEvent(new Event('input',{bubbles:true}));});
 assert.equal(await page.evaluate(()=>window.__elfura.player.getSubtitleStyle().color),'#5a78e6','custom colors accept arbitrary values outside the preset palette');
 assert.equal(await textColorRow.locator('.elf-color-custom').getAttribute('aria-pressed'),'true','the plus swatch indicates when a custom color is active');
 await page.getByRole('button',{name:'None',exact:true}).click();
 assert.deepEqual(await page.evaluate(()=>{const s=window.__elfura.player.getSubtitleStyle();return {outline:s.outline,shadow:s.shadow}}),{outline:false,shadow:false});
 await page.getByRole('button',{name:'Outline',exact:true}).click();
 assert.deepEqual(await page.evaluate(()=>{const s=window.__elfura.player.getSubtitleStyle();return {outline:s.outline,shadow:s.shadow}}),{outline:true,shadow:false});
 // Fredoka Medium (weight 500) is the locked default, so the bold toggle
 // starts off; clicking it turns bold on (700). See DEFAULT_SUB_STYLE and
 // ass-subtitles.mjs's 'Fredoka Medium is the default weight' lock.
 assert.equal(await page.getByRole('checkbox',{name:'Bold text'}).isChecked(),false,'bold state is visible and accessible (off at the medium default)');
 await page.locator('.elf-subtitle-settings .elf-switch').click();
 assert.equal(await page.evaluate(()=>window.__elfura.player.getSubtitleStyle().fontWeight),700,'bold toggle updates live preview styling');
 await page.evaluate(()=>window.__elfura.player.resetSubtitleStyle());
 for(const setting of ['Text size','Vertical position','Subtitle sync offset'])
  assert.equal(await page.getByRole('slider',{name:setting}).count(),1,`${setting} remains an advanced subtitle setting`);
 await page.locator('.elf-panel-nav-item[aria-label="Playback"]').click();
 assert.equal(await page.locator('.elf-panel-head .elf-panel-title').textContent(),'Playback');
 assert.equal(await page.locator('.elf-panel-body .elf-audio-option').count(),0,
  'audio track selection is not duplicated in Settings');
 assert.equal(await page.locator('.elf-panel-body [data-settings-section="quality"]').count(),0,
  'quality selection is not duplicated in Settings');
 assert.equal(await page.locator('.elf-panel-body [data-settings-section="sources"]').count(),0,
  'server selection is kept with the dedicated quality action');
 await page.locator('.elf-panel-close').click();
 await page.locator('.elf-quality-trigger').evaluate(button=>button.click());
 await page.waitForSelector('.elf-panel[data-mode="quality"][data-open="true"]');
 assert.equal(await page.locator('.elf-panel-sidebar').evaluate(sidebar=>getComputedStyle(sidebar).display),'none',
  'quality and server choices open directly from their dedicated action');
 const serverRows=await page.locator('.elf-source-settings .elf-menu-item').allTextContents();
 const claimedRow=serverRows.find(text=>text.includes('Source 3 · 1080P #3'));
 assert(claimedRow?.includes('French + German')&&!claimedRow.includes('Reported')&&!claimedRow.includes('Unknown'),
  'provider language hints stay available under clean production labels');
 const fixedQualityRow=serverRows.find(text=>text.includes('Fixture · Fixed quality source'));
 assert(fixedQualityRow?.includes('720P'),
  'the source-row quality descriptor remains visible');
 assert(!fixedQualityRow?.includes('QUALITIES'),
  'an untrusted qualityOptions count does not imply engine-selectable quality options');
 assert.doesNotMatch(serverRows.join('\n'),/provider|unverified/i,
  'consumer-facing source rows never use Provider or Unverified labels');
 // Late-joining source languages must appear without a reload or a separate menu.
 step='late language';await page.unroute('**/api/v1/playback**');
 const lateDub={...dub,id:'fixture-audio-late:2',sourceId:'fixture-audio-late',fingerprint:'dub-fixture-late'};
 await page.route('**/api/v1/playback**',route=>{const late=new URL(route.request().url()).searchParams.get('late')==='1';const sources=late?[lateDub]:[sub];return route.fulfill({json:{ok:true,primary:sources[0],sources,sourceGroups:[],pendingSources:late?[]:['fixture-audio-late'],media:{type:'tv',tmdbId:'46260',season:1,episode:2}}})});
 await page.goto(`${base}/embed/tv/46260/1/2?autoplay=1&muted=1`,{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>window.__elfura?.player?.getAudioTracks().some(t=>t.lang==='en'),null,{timeout:15000,polling:100});
 await page.locator('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)').evaluate(button=>button.click());
 assert.equal(await page.locator('.elf-audio-option').filter({hasText:'English'}).count(),1,'late language must join the ordinary list');
 await page.locator('.elf-audio-option').filter({hasText:'English'}).click();
 await page.waitForFunction(()=>{const p=window.__elfura.player;return p.currentSource?.id==='fixture-audio-late:2'&&p.video.readyState>=2&&p.getState().audioLang==='en'},null,{timeout:20000,polling:100});
 step='manifest tracks and quality ladder';await page.unroute('**/api/v1/playback**');
 await page.route('**/api/v1/playback**',route=>route.fulfill({json:{ok:true,primary:manifestSource,sources:[manifestSource,nxshaVerified,unmeasuredMultiSource,unmeasuredDashSource],sourceGroups:[],pendingSources:[],media:{type:'tv',tmdbId:'46260',season:1,episode:3}}}));
 await page.goto(`${base}/embed/tv/46260/1/3?autoplay=1&muted=1`,{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>{const p=window.__elfura?.player;const hls=p?.hls;const Hls=p?.HlsClass;const events=Hls?.Events;if(hls&&events?.ERROR&&!hls.__elfuraTestErrorListener){hls.__elfuraTestErrorListener=true;window.__elfuraHlsErrors??=[];hls.on(events.ERROR,(_event,data)=>window.__elfuraHlsErrors.push({type:data?.type??null,details:data?.details??null,fatal:Boolean(data?.fatal),reason:data?.reason??null,responseCode:data?.response?.code??null}));}const tracks=p?.getAudioTracks()??[];const qualities=p?.getQualityLevels().map(level=>level.height).filter(height=>height>0)??[];return p?.currentSource?.id==='fixture-multi:1'&&p.currentSource.multiAudio===true&&p.currentSource.availableAudioLangs?.includes('en')&&p.currentSource.availableAudioLangs?.includes('ja')&&p.video.readyState>=2&&tracks.some(t=>t.kind==='native'&&t.lang==='en')&&tracks.some(t=>t.kind==='native'&&t.lang==='ja')&&qualities.length===3},null,{timeout:20000,polling:100});
 const manifestTracks=await page.evaluate(()=>window.__elfura.player.getAudioTracks().map(t=>({kind:t.kind,lang:t.lang,label:t.label})));
 const manifestQualities=await page.evaluate(()=>window.__elfura.player.getQualityLevels().map(level=>level.height).filter(height=>height>0).sort((a,b)=>a-b));
 assert.deepEqual(manifestTracks.map(t=>t.lang).sort(),['en','ja'],'manifest-name languages become canonical player tracks');
 assert.deepEqual(manifestTracks.map(t=>t.label).sort(),['English','Japanese'],'unknown language attributes do not turn named renditions into Original');
 assert.deepEqual(manifestQualities,[90,180,270],'the real multi-audio HLS master exposes all three measured quality variants');
 await page.locator('.elf-quality-trigger').evaluate(button=>button.click());
 await page.waitForSelector('.elf-panel[data-mode="quality"][data-open="true"]');
 // Hold inactive manifests to observe the missing-detail state before hydration,
 // then release them and verify the rows update without selecting either source.
 await waitForMetadataProbeRequests();
 const unmeasuredRows=await page.locator('.elf-source-settings .elf-menu-item').allTextContents();
 const unmeasuredRow=unmeasuredRows.find(text=>text.includes('Fixture · Unmeasured HLS Multi-Audio'));
 const unmeasuredDashRow=unmeasuredRows.find(text=>text.includes('Fixture · Unmeasured DASH Multi-Audio'));
 assert(unmeasuredRow&&!unmeasuredRow.includes('English + Japanese')&&!unmeasuredRow.includes('QUALITIES'),
  'before inspection, the inactive HLS multi-audio/multi-quality row is visible without language or quality details');
 assert(unmeasuredDashRow&&!unmeasuredDashRow.includes('English + Japanese')&&!unmeasuredDashRow.includes('QUALITIES'),
  'before inspection, the inactive DASH multi-audio/multi-quality row is visible without language or quality details');
 assert.equal(await page.evaluate(()=>window.__elfura.player.currentSource.id),'fixture-multi:1',
  'the missing details are observed without manually selecting either inactive source');
 releaseUnmeasuredManifest();
 releaseUnmeasuredDashManifest();
 await page.waitForFunction(()=>{
  const sources=window.__elfura?.player?.getSources()??[];
  return ['fixture-multi-unmeasured:1','fixture-dash-unmeasured:1'].every(id=>{
   const source=sources.find(option=>option.id===id);
   return source?.multiAudio===true&&source.availableAudioLangs?.includes('en')&&source.availableAudioLangs?.includes('ja')&&source.qualityLadder?.length===3;
  });
 },null,{timeout:15000,polling:100});
 const qualityPicker=await page.locator('.elf-quality-settings .elf-menu-item').allTextContents();
 for(const quality of ['90p','180p','270p']) assert(qualityPicker.some(text=>text.includes(quality)),`${quality} must be a visible quality-menu choice`);
 await page.locator('.elf-quality-settings').getByRole('button',{name:'180p',exact:true}).click();
 step='manual quality selection';
 await page.waitForFunction(()=>window.__elfura.player.getState().qualityMode==='180',null,{timeout:15000,polling:100});
 assert.match(await page.locator('.elf-quality-trigger').getAttribute('aria-label'),/180p/,
  'the chosen/effective quality stays visible in the player chrome');
 await page.locator('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)').evaluate(button=>button.click());
 const manifestPicker=await page.locator('.elf-audio-option').allTextContents();
 assert.equal(manifestPicker.filter(text=>text.includes('English')).length,1,'English manifest rendition appears once in the actual picker');
 assert.equal(manifestPicker.filter(text=>text.includes('Japanese')).length,1,'Japanese manifest rendition appears once in the actual picker');
 assert(!manifestPicker.some(text=>/Original/.test(text)),'named multi-audio renditions are not rendered as Original');
 const japaneseNativeTrack=manifestTracks.find(track=>track.kind==='native'&&track.lang==='ja');
 assert(japaneseNativeTrack,'the manifest exposes a selectable native Japanese rendition');
 step='manual multi-audio language selection';
 await page.locator('.elf-audio-option').filter({hasText:'Japanese'}).click();
 await page.waitForFunction(()=>window.__elfura.player.getState().audioLang==='ja',null,{timeout:20000,polling:100});
 await page.locator('.elf-panel-close').click();
 await page.locator('.elf-quality-trigger').evaluate(button=>button.click());
 await page.waitForSelector('.elf-panel[data-mode="quality"][data-open="true"]');
 step='measured source labels';
 const manifestRows=await page.locator('.elf-source-settings .elf-menu-item').allTextContents();
 const verifiedRow=manifestRows.find(text=>text.includes('Source 3 · Multi-Audio · 1080P #4'));
 assert(verifiedRow?.includes('English + Japanese')&&!verifiedRow.includes('Reported'),
  'manifest-measured languages appear by name without a provider-claim prefix');
 const multiQualityRow=manifestRows.find(text=>text.includes('Fixture · Manifest Multi-Audio'));
 assert(multiQualityRow?.includes('English + Japanese')&&multiQualityRow.includes('3 QUALITIES'),
  'inactive sources with a measured multi-audio manifest and quality ladder advertise both before switching');
 await page.waitForFunction(()=>{
  const p=window.__elfura?.player;
  const source=p?.getSources().find(option=>option.id==='fixture-multi-unmeasured:1');
  return source?.multiAudio===true&&source.availableAudioLangs?.includes('en')&&source.availableAudioLangs?.includes('ja')&&source.qualityLadder?.length===3;
 },null,{timeout:15000,polling:100});
 assert.equal(await page.evaluate(()=>window.__elfura.player.currentSource.id),'fixture-multi:1',
  'metadata discovery must not manually select or switch to the unmeasured source');
 const refreshedRows=await page.locator('.elf-source-settings .elf-menu-item').allTextContents();
 const hydratedRow=refreshedRows.find(text=>text.includes('Fixture · Unmeasured HLS Multi-Audio'));
 const hydratedDashRow=refreshedRows.find(text=>text.includes('Fixture · Unmeasured DASH Multi-Audio'));
 assert(hydratedRow?.includes('English + Japanese')&&hydratedRow.includes('3 QUALITIES'),
  'an inactive HLS source row gains manifest-measured languages and its true quality count before a manual server switch');
 assert(hydratedDashRow?.includes('English + Japanese')&&hydratedDashRow.includes('3 QUALITIES'),
  'an inactive DASH source row gains manifest-measured languages and its true quality count before a manual server switch');

 // Source 3 can be the only surviving candidate for a title. Its measured
 // multi-audio languages and quality ladder still need to be visible in the
 // Quality & Server sheet, and its native tracks must remain switchable.
 step='Source 3 multi-audio';
 const source3Multi={...manifestSource,id:'source-3:multi',sourceId:'source-3',label:'Source 3 · Multi-Audio · 1080P',quality:'1080p'};
 await page.evaluate(()=>localStorage.clear());
 await page.locator('.elf-panel-close').click();
 await page.unroute('**/api/v1/playback**');
 await page.route('**/api/v1/playback**',route=>route.fulfill({json:{ok:true,primary:source3Multi,sources:[source3Multi],sourceGroups:['source-3'],pendingSources:[],media:{type:'tv',tmdbId:'46260',season:1,episode:4}}}));
 await page.goto(`${base}/embed/tv/46260/1/4?autoplay=1&muted=1`,{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>{const p=window.__elfura?.player;return p?.currentSource?.id==='source-3:multi'&&p.video.readyState>=2&&p.getAudioTracks().some(t=>t.kind==='native'&&t.lang==='en')&&p.getAudioTracks().some(t=>t.kind==='native'&&t.lang==='ja')},null,{timeout:20000,polling:100});
 await page.locator('.elf-quality-trigger').evaluate(button=>button.click());
 await page.waitForSelector('.elf-panel[data-mode="quality"][data-open="true"]');
 const source3Options=page.locator('.elf-source-settings .elf-source-option');
 const source3Rows=await source3Options.allTextContents();
 assert.equal(source3Rows.length,1,'the source tab shows Source 3 details even when it is the only playable source');
 assert.equal(await source3Options.first().isVisible(),true,'the Source 3 information row is visible');
 assert(source3Rows[0].includes('Source 3 · Multi-Audio · 1080P')&&source3Rows[0].includes('English + Japanese')&&source3Rows[0].includes('3 QUALITIES'),
  'the Source 3 row exposes its measured languages and quality ladder');
 assert.match(await source3Options.first().getAttribute('aria-label'),/Audio: English \+ Japanese\. Video: 3 QUALITIES/,
  'assistive technology receives the full measured Source 3 details');
 await page.locator('.elf-panel-close').click();
 await page.locator('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)').evaluate(button=>button.click());
 const source3AudioRows=await page.locator('.elf-audio-option').allTextContents();
 assert(source3AudioRows.some(text=>text.includes('English'))&&source3AudioRows.some(text=>text.includes('Japanese')),
  'Source 3 manifest languages appear as selectable audio tracks');
 await page.locator('.elf-audio-option').filter({hasText:'Japanese'}).click();
 await page.waitForFunction(()=>{const p=window.__elfura.player;return p.currentSource?.id==='source-3:multi'&&p.getState().audioLang==='ja'},null,{timeout:12000,polling:100});
 assert(requests.includes('audio-ja.ts'),'Source 3 switches to and loads the selected Japanese rendition');
 await page.locator('.elf-panel-close').click();
 step='Source 3 scrub seeking';
 await page.locator('.elf-shell').hover();
 await page.waitForFunction(()=>window.__elfura?.player?.shell?.dataset?.ui==='visible',null,{timeout:15000});
 const scrub=page.locator('.elf-scrub');
 const scrubBox=await scrub.boundingBox();
 assert(scrubBox&&scrubBox.width>20,'Source 3 seek rail is visible and interactive');
 const source3Playback=await page.evaluate(async()=>{
  const player=window.__elfura.player;
  const video=player.video;
  video.muted=true;
  window.__source3ScrubSeekCalls=[];
  const seek=player.seek.bind(player);
  player.seek=time=>{window.__source3ScrubSeekCalls.push(time);return seek(time)};
  if(video.paused)await player.play();
  return {duration:video.duration,frames:video.getVideoPlaybackQuality().totalVideoFrames};
 });
 assert(source3Playback.duration>30,'Source 3 exposes a seekable VOD timeline');
 const source3ScrubSeeks=[];
 for(const [index,position] of [0.36,0.68].entries()){
  const targetTime=source3Playback.duration*position;
  const x=scrubBox.x+scrubBox.width*position;
  const y=scrubBox.y+scrubBox.height/2;
  await page.mouse.move(scrubBox.x+scrubBox.width*0.12,y);
  await page.mouse.down();
  await page.mouse.move(x,y,{steps:8});
  await page.mouse.up();
  await page.waitForFunction(({target,minimumFrames})=>{
   const video=window.__elfura?.player?.video;
   return video&&!video.seeking&&video.readyState>=2&&Math.abs(video.currentTime-target)<3&&
    video.getVideoPlaybackQuality().totalVideoFrames>minimumFrames;
  },{target:targetTime,minimumFrames:source3Playback.frames},{timeout:20000,polling:100});
  const seekResult=await page.evaluate(()=>({
   currentTime:window.__elfura.player.video.currentTime,
   calls:window.__source3ScrubSeekCalls.slice(),
   frames:window.__elfura.player.video.getVideoPlaybackQuality().totalVideoFrames,
  }));
  assert.equal(seekResult.calls.length,index+1,
   'each Source 3 drag commits only one seek instead of restarting HLS fragment loads on every pointer move');
  assert(Math.abs(seekResult.calls.at(-1)-targetTime)<0.1,'the committed seek matches the final pointer position');
  source3ScrubSeeks.push({targetTime:Math.round(targetTime),actualTime:Math.round(seekResult.currentTime),frames:seekResult.frames});
 }

 // End-to-end startup regression for ?lang=hi. The API deliberately reports
 // the fixed-quality Hindi lane as `primary` and lists it first, while a
 // measured Hindi multi-audio/ABR source is available behind it. Assert what
 // the browser actually opened, which HLS rendition is active, and that media
 // decoded and advanced; labels and source ordering alone are not evidence.
 step='Hindi URL startup priority';
 const hindiStartupPayload=(sources,episode)=>({json:{ok:true,primary:priorityHindiFixed,sources,sourceGroups:[],pendingSources:[],media:{type:'tv',tmdbId:'46260',season:1,episode}}});
 const hindiStartupRoute=(sources,episode)=>route=>route.fulfill(hindiStartupPayload(sources,episode));
 const waitForHindiPlaybackRequest=()=>page.waitForRequest(request=>{
  const url=new URL(request.url());
  return url.pathname.includes('/api/v1/playback')&&url.searchParams.get('lang')==='hi';
 },{timeout:10000});
 await page.evaluate(()=>localStorage.clear());
 await page.unroute('**/api/v1/playback**');
 await page.route('**/api/v1/playback**',hindiStartupRoute([priorityHindiFixed,priorityHindiMultiQuality,priorityHindiMultiAudio],5));
 const waitForHindiStartup=async expectedSourceId=>{
  await page.waitForFunction(expected=>{
   const p=window.__elfura?.player;
   const tracks=p?.hls?.audioTracks??[];
   const selected=tracks[p?.hls?.audioTrack];
   const heights=p?.getQualityLevels?.().map(level=>level.height).filter(height=>height>0)??[];
   return p?.currentSource?.id===expected&&p.video?.readyState>=2&&p.video.videoWidth>0&&
    p.getState().audioLang==='hi'&&/^(hi|hin)(-|$)/i.test(selected?.lang??'')&&heights.length>=3;
  },expectedSourceId,{timeout:20000,polling:100});
  step=`Hindi startup playback advancement: ${expectedSourceId}`;
  await page.waitForFunction(()=>{const video=window.__elfura?.player?.video;return video&&!video.paused&&video.currentTime>1&&video.getVideoPlaybackQuality().totalVideoFrames>0},null,{timeout:30000,polling:100});
  return page.evaluate(()=>{
   const p=window.__elfura.player;
   const levels=p.getQualityLevels().map(level=>level.height).filter(height=>height>0);
   const tracks=p.hls.audioTracks??[];
   return {sourceId:p.currentSource?.id,audioLang:p.getState().audioLang,selectedTrack:tracks[p.hls.audioTrack]?.lang??null,availableTracks:tracks.map(track=>track.lang).sort(),qualityHeights:[...new Set(levels)].sort((a,b)=>a-b),video:{width:p.video.videoWidth,height:p.video.videoHeight,time:p.video.currentTime,frames:p.video.getVideoPlaybackQuality().totalVideoFrames}};
  });
 };
 let requestStart=requests.length;
 const firstHindiPlaybackRequest=waitForHindiPlaybackRequest();
 await page.goto(`${base}/embed/tv/46260/1/5?lang=hi&autoplay=1&muted=1`,{waitUntil:'domcontentloaded'});
 const firstHindiRequest=await firstHindiPlaybackRequest;
 assert.equal(new URL(firstHindiRequest.url()).searchParams.get('lang'),'hi','the URL-selected Hindi preference is forwarded into the backend request');
 const hindiMultiAudioStartup=await waitForHindiStartup(priorityHindiMultiAudio.id);
 assert.equal(hindiMultiAudioStartup.audioLang,'hi','the URL-selected Hindi preference is active on the chosen source');
 assert(/^(hi|hin)(-|$)/i.test(hindiMultiAudioStartup.selectedTrack),'the actual HLS engine selected its Hindi rendition at startup');
 assert.deepEqual(hindiMultiAudioStartup.qualityHeights,[90,180,270],'the chosen multi-audio source exposes three engine-measured HLS levels');
 assert(hindiMultiAudioStartup.video.width>0&&hindiMultiAudioStartup.video.frames>0&&hindiMultiAudioStartup.video.time>1,
  'the selected multi-audio source produced decoded, advancing video frames');
 const multiAudioStartupRequests=requests.slice(requestStart);
 assert(multiAudioStartupRequests.includes('priority-hindi-multi-audio.m3u8')&&multiAudioStartupRequests.includes('priority-audio-hi.m3u8')&&multiAudioStartupRequests.includes('audio-hi.ts'),
  'startup fetched the competing multi-audio source and its real Hindi media rendition');

 // Repeat with no Hindi multi-audio lane: a real Hindi ABR ladder must still
 // beat the first-listed fixed 2160p Hindi source, and the browser must play it.
 await page.evaluate(()=>localStorage.clear());
 await page.unroute('**/api/v1/playback**');
 await page.route('**/api/v1/playback**',hindiStartupRoute([priorityHindiFixed,priorityHindiMultiQuality],6));
 requestStart=requests.length;
 const secondHindiPlaybackRequest=waitForHindiPlaybackRequest();
 await page.goto(`${base}/embed/tv/46260/1/6?lang=hi&autoplay=1&muted=1`,{waitUntil:'domcontentloaded'});
 const secondHindiRequest=await secondHindiPlaybackRequest;
 assert.equal(new URL(secondHindiRequest.url()).searchParams.get('lang'),'hi','Hindi is forwarded in both startup playback requests');
 const hindiMultiQualityStartup=await waitForHindiStartup(priorityHindiMultiQuality.id);
 assert.equal(hindiMultiQualityStartup.audioLang,'hi','Hindi remains selected on the adaptive source');
 assert(/^(hi|hin)(-|$)/i.test(hindiMultiQualityStartup.selectedTrack),'the actual HLS engine selected its Hindi track');
 assert.deepEqual(hindiMultiQualityStartup.qualityHeights,[90,180,270],'the chosen source exposes the real multi-quality ladder');
 assert(hindiMultiQualityStartup.video.width>0&&hindiMultiQualityStartup.video.frames>0&&hindiMultiQualityStartup.video.time>1,
  'the selected adaptive source produced decoded, advancing video frames');
 const multiQualityStartupRequests=requests.slice(requestStart);
 assert(multiQualityStartupRequests.includes('priority-hindi-multi-quality.m3u8')&&multiQualityStartupRequests.includes('priority-ladder-audio-hi.m3u8')&&multiQualityStartupRequests.includes('audio-hi.ts'),
  'startup fetched the Hindi ABR source and its actual Hindi audio media');

 // An explicit Hindi selection on a verified fixed-quality fallback must not
 // pin it. A real HLS multi-audio/ABR stream arrives later through the player's
 // recovery-group request and should take over at the active playhead.
 step='explicit Hindi choice before late recovery-group promotion';
 await page.evaluate(()=>localStorage.clear());
 await page.unroute('**/api/v1/playback**');
 const hindiRecoveryInitial={json:{ok:true,primary:lateHindiFallback,sources:[lateHindiFallback],sourceGroups:['source-2'],pendingSources:[],media:{type:'tv',tmdbId:'46260',season:1,episode:8}}};
 const hindiRecoveryWave={json:{ok:true,sources:[lateHindiRecoveryCandidate],sourceGroups:[],pendingSources:[]}};
 await page.route('**/api/v1/playback**',async route=>{
  const url=new URL(route.request().url());
  if(url.searchParams.get('source')==='source-2'){
   markHindiRecoveryRequested();
   await hindiRecoveryGate;
   return route.fulfill(hindiRecoveryWave);
  }
  return route.fulfill(hindiRecoveryInitial);
 });
 await page.goto(`${base}/embed/tv/46260/1/8?autoplay=1&muted=1`,{waitUntil:'domcontentloaded'});
 await page.waitForFunction(fallbackId=>{
  const p=window.__elfura?.player;
  const video=p?.video;
  return p?.currentSource?.id===fallbackId&&video?.readyState>=2&&video.videoWidth>0&&
   video.currentTime>0.5&&video.getVideoPlaybackQuality().totalVideoFrames>0&&!video.paused;
 },lateHindiFallback.id,{timeout:20000,polling:100});
 const explicitHindiChoice=await page.evaluate(async()=>{
  const p=window.__elfura?.player;
  if(!p)return null;
  const accepted=await p.setAudio('hi');
  const state=p.getState();
  return {accepted,sourceId:p.currentSource?.id,requestedLanguage:state.preferredAudioLang??null,
   confirmedLanguage:state.audioLang??null,time:p.video.currentTime};
 });
 assert.equal(explicitHindiChoice?.accepted,true,'the viewer explicitly selects and confirms Hindi on the healthy fallback');
 assert.equal(explicitHindiChoice?.sourceId,lateHindiFallback.id,'the explicit audio choice does not replace the fallback');
 assert.equal(explicitHindiChoice?.requestedLanguage,'hi','the explicit Hindi preference is stored before recovery');
 assert.equal(explicitHindiChoice?.confirmedLanguage,'hi','the fallback reports its measured Hindi track as active');
 await waitForHindiRecoveryRequest();
 const beforeHindiRecovery=await page.evaluate(candidateId=>{
  const p=window.__elfura?.player;
  return {sourceId:p?.currentSource?.id,candidateListed:p?.getSources?.().some(source=>source.id===candidateId),
   time:p?.video?.currentTime,playing:!p?.video?.paused,requestedLanguage:p?.getState?.().preferredAudioLang,
   confirmedLanguage:p?.getState?.().audioLang};
 },lateHindiRecoveryCandidate.id);
 assert.equal(beforeHindiRecovery.sourceId,lateHindiFallback.id,'the verified fallback stays active while recovery is held');
 assert.equal(beforeHindiRecovery.candidateListed,false,'the adaptive Hindi source is absent until recovery returns');
 assert.equal(beforeHindiRecovery.playing,true,'recovery does not pause the healthy fallback');
 assert.equal(beforeHindiRecovery.requestedLanguage,'hi','Hindi remains preferred while the source group is unresolved');
 assert.equal(beforeHindiRecovery.confirmedLanguage,'hi','Hindi remains confirmed on the fallback during recovery');
 await page.evaluate(expectedId=>{
  const p=window.__elfura.player;
  const video=p.video;
  const load=p.load.bind(p);
  const telemetry={loadStartedAt:null,startHint:null,loadStartTime:null,firstPlayingAt:null,firstPlayingTime:null};
  p.load=async function(url,typeHint,startHintSec){
   if(this.currentSource?.id===expectedId){
    telemetry.loadStartedAt=performance.now();
    telemetry.startHint=Number.isFinite(startHintSec)?startHintSec:null;
    telemetry.loadStartTime=video.currentTime;
   }
   return load(url,typeHint,startHintSec);
  };
  video.addEventListener('playing',()=>{
   if(telemetry.loadStartedAt===null||telemetry.firstPlayingAt!==null||p.currentSource?.id!==expectedId)return;
   telemetry.firstPlayingAt=performance.now();
   telemetry.firstPlayingTime=video.currentTime;
  });
  window.__lateHindiRecoveryTelemetry=telemetry;
 },lateHindiRecoveryCandidate.id);
 releaseHindiRecovery();
 await page.waitForFunction(({expectedId,beforeTime})=>{
  const p=window.__elfura?.player;
  const video=p?.video;
  const hls=p?.hls;
  const tracks=hls?.audioTracks??[];
  const selected=tracks[hls?.audioTrack];
  const heights=p?.getQualityLevels?.().map(level=>level.height).filter(height=>height>0)??[];
  const state=p?.getState?.();
  return p?.currentSource?.id===expectedId&&p.currentSource?.multiAudio===true&&
   p.currentSource?.livenessUnverified!==true&&new Set(heights).size===3&&
   /^(hi|hin)(-|$)/i.test(selected?.lang??'')&&/^(hi|hin)(-|$)/i.test(state?.audioLang??'')&&
   state?.preferredAudioLang==='hi'&&state?.qualityMode==='auto'&&video?.readyState>=2&&video.videoWidth>0&&
   video.currentTime>beforeTime&&video.getVideoPlaybackQuality().totalVideoFrames>0&&!video.paused;
 },{expectedId:lateHindiRecoveryCandidate.id,beforeTime:beforeHindiRecovery.time},{timeout:30000,polling:100});
 await page.waitForFunction(()=>window.__lateHindiRecoveryTelemetry?.firstPlayingAt!==null,null,{timeout:15000,polling:50});
 const lateHindiRecovery=await page.evaluate(()=>{
  const p=window.__elfura.player;
  const telemetry=window.__lateHindiRecoveryTelemetry;
  const tracks=p.hls?.audioTracks??[];
  return {sourceId:p.currentSource?.id,sourceGroup:p.currentSource?.sourceId,multiAudio:p.currentSource?.multiAudio===true,
   preferredLanguage:p.getState().preferredAudioLang,selectedLanguage:tracks[p.hls.audioTrack]?.lang??null,
   stateLanguage:p.getState().audioLang,qualityMode:p.getState().qualityMode,
   qualityHeights:[...new Set(p.getQualityLevels().map(level=>level.height).filter(height=>height>0))].sort((a,b)=>a-b),
   playback:{time:p.video.currentTime,frames:p.video.getVideoPlaybackQuality().totalVideoFrames,paused:p.video.paused},telemetry};
 });
 assert.equal(lateHindiRecovery.sourceId,lateHindiRecoveryCandidate.id,'the later recovery-group source becomes active');
 assert.equal(lateHindiRecovery.sourceGroup,'source-2','the new source came from the delayed recovery group');
 assert.equal(lateHindiRecovery.preferredLanguage,'hi','automatic promotion keeps the explicit Hindi preference');
 assert.match(lateHindiRecovery.selectedLanguage,/^(hi|hin)(-|$)/i,'the promoted HLS engine selects Hindi');
 assert.match(lateHindiRecovery.stateLanguage,/^(hi|hin)(-|$)/i,'the player confirms Hindi on the promoted source');
 assert.deepEqual(lateHindiRecovery.qualityHeights,[90,180,270],'the promoted HLS source exposes the measured adaptive ladder');
 assert.equal(lateHindiRecovery.qualityMode,'auto','audio selection does not pin manual source quality');
 assert(lateHindiRecovery.telemetry.startHint!==null&&
  Math.abs(lateHindiRecovery.telemetry.startHint-lateHindiRecovery.telemetry.loadStartTime)<0.5,
  'late promotion passes the latest fallback playhead directly to the replacement engine');
 assert(Math.abs(lateHindiRecovery.telemetry.firstPlayingTime-lateHindiRecovery.telemetry.startHint)<2.5,
  'promoted playback resumes at the explicit-choice playhead rather than restarting');
 assert.equal(await page.evaluate(()=>window.__elfura.player.manualSourceAutoUpgradeBlocked),false,
  'explicit Hindi selection does not pin the fallback source');

 // Reproduce the reported active-playback failure: start on a playable,
 // single-quality lane, discover a better multilingual/ABR row in a late wave,
 // then verify it off-stream before actually promoting and exposing the new
 // engine's audio tracks and quality menu.
 step='late automatic multi-audio/ABR promotion';
 await page.evaluate(()=>localStorage.clear());
 await page.unroute('**/api/v1/playback**');
 const lateUpgradeInitialPayload={json:{ok:true,primary:fixedQualitySource,sources:[fixedQualitySource],sourceGroups:[],pendingSources:['source-3'],media:{type:'tv',tmdbId:'46260',season:1,episode:7}}};
 const lateUpgradeWavePayload={json:{ok:true,sources:[lateUpgradeCandidate],sourceGroups:[],pendingSources:[]}};
 await page.route('**/api/v1/playback**',async route=>{
  const url=new URL(route.request().url());
  if(url.searchParams.get('late')==='1'){
   markLateUpgradeSourceWaveRequested();
   await lateUpgradeSourceWaveGate;
   return route.fulfill(lateUpgradeWavePayload);
  }
  return route.fulfill(lateUpgradeInitialPayload);
 });
 await page.goto(`${base}/embed/tv/46260/1/7?autoplay=1&muted=1`,{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>{
  const p=window.__elfura?.player;
  return p?.currentSource?.id==='fixture-quality:1'&&p.video?.readyState>=2&&p.video.currentTime>0.5&&!p.video.paused;
 },null,{timeout:20000,polling:100});
 await waitForLateUpgradeSourceWave();
 const beforeLateSource=await page.evaluate(()=>{
  const p=window.__elfura.player;
  return {activeSource:p.currentSource?.id,candidateListed:p.getSources().some(source=>source.id==='fixture-late-upgrade:1'),time:p.video.currentTime,playing:!p.video.paused};
 });
 assert.equal(beforeLateSource.activeSource,'fixture-quality:1','the initial single-quality fallback remains active until the late wave arrives');
 assert.equal(beforeLateSource.candidateListed,false,'the better source is not present in the initial playback response');
 assert.equal(beforeLateSource.playing,true,'the fallback is healthy before late source discovery');
 releaseLateUpgradeSourceWave();
 await waitForLateUpgradeManifestRequest();
 const duringLateUpgradeProbe=await page.evaluate(()=>{
  const p=window.__elfura.player;
  const candidate=p.getSources().find(source=>source.id==='fixture-late-upgrade:1');
  return {activeSource:p.currentSource?.id,candidateUnverified:candidate?.livenessUnverified===true,time:p.video.currentTime,playing:!p.video.paused};
 });
 assert.equal(duringLateUpgradeProbe.activeSource,'fixture-quality:1','the safe single-quality stream stays active while the late candidate is verified');
 assert.equal(duringLateUpgradeProbe.candidateUnverified,true,'the late candidate is genuinely liveness-unverified before preflight');
 assert.equal(duringLateUpgradeProbe.playing,true,'off-stream preflight does not pause healthy playback');
 await page.evaluate((expectedId)=>{
  const player=window.__elfura.player;
  const video=player.video;
  const oldHls=player.hls;
  const telemetry={loadStartedAt:null,loadStartTime:null,startHint:null,oldMediaSrc:null,firstPlayingAt:null,firstPlayingTime:null,waitingCount:0};
  const load=player.load.bind(player);
  player.load=async function(url,typeHint,startHintSec){
   if(this.currentSource?.id===expectedId){
    telemetry.loadStartedAt=performance.now();
    telemetry.loadStartTime=video.currentTime;
    telemetry.startHint=Number.isFinite(startHintSec)?startHintSec:null;
    telemetry.oldMediaSrc=video.currentSrc;
   }
   return load(url,typeHint,startHintSec);
  };
  video.addEventListener('waiting',()=>{
   if(telemetry.loadStartedAt!==null&&telemetry.firstPlayingAt===null&&player.currentSource?.id===expectedId)telemetry.waitingCount++;
  });
  video.addEventListener('playing',()=>{
   if(telemetry.loadStartedAt===null||telemetry.firstPlayingAt!==null||player.currentSource?.id!==expectedId)return;
   if(player.hls===oldHls||video.currentSrc===telemetry.oldMediaSrc)return;
   telemetry.firstPlayingAt=performance.now();
   telemetry.firstPlayingTime=video.currentTime;
  });
  window.__latePromotionTelemetry=telemetry;
 },lateUpgradeCandidate.id);
 releaseLateUpgradeManifest();
 await page.waitForFunction(({expectedId,beforeTime})=>{
  const p=window.__elfura?.player;
  const levels=p?.getQualityLevels?.().map(level=>level.height).filter(height=>height>0)??[];
  const tracks=p?.hls?.audioTracks??[];
  const video=p?.video;
  return p?.currentSource?.id===expectedId&&
   p.currentSource?.livenessUnverified!==true&&
   new Set(levels).size===3&&
   tracks.some(track=>track.lang==='en')&&tracks.some(track=>track.lang==='ja')&&
   video?.readyState>=2&&video.videoWidth>0&&video.currentTime>beforeTime+0.2&&
   video.getVideoPlaybackQuality().totalVideoFrames>0&&!video.paused;
 },{expectedId:lateUpgradeCandidate.id,beforeTime:duringLateUpgradeProbe.time},{timeout:30000,polling:100});
 await page.waitForFunction(()=>window.__latePromotionTelemetry?.firstPlayingAt!==null,null,{timeout:15000,polling:50});
 const promotionGap=await page.evaluate(()=>window.__latePromotionTelemetry);
 assert(promotionGap.startHint!==null&&Math.abs(promotionGap.startHint-promotionGap.loadStartTime)<0.5,
  'automatic promotion passes the latest active playhead directly to the replacement engine');
 assert(Math.abs(promotionGap.firstPlayingTime-promotionGap.startHint)<2.5,
  'replacement playback resumes at the playhead instead of restarting and seeking through the movie');
 assert(promotionGap.firstPlayingAt-promotionGap.loadStartedAt<5000,
  'the replacement source reaches playback within five seconds rather than creating a long transition gap');
 const lateUpgradeActive=await page.evaluate(()=>{
  const p=window.__elfura.player;
  return {
   sourceId:p.currentSource?.id,
   multiAudio:p.currentSource?.multiAudio===true,
   livenessUnverified:p.currentSource?.livenessUnverified===true,
   audioTracks:(p.hls?.audioTracks??[]).map(track=>track.lang).sort(),
   qualityHeights:[...new Set(p.getQualityLevels().map(level=>level.height).filter(height=>height>0))].sort((a,b)=>a-b),
   currentTime:p.video.currentTime,
   decodedFrames:p.video.getVideoPlaybackQuality().totalVideoFrames,
   playing:!p.video.paused,
  };
 });
 assert.equal(lateUpgradeActive.sourceId,lateUpgradeCandidate.id,'the player must actually activate the higher-priority candidate');
 assert.equal(lateUpgradeActive.multiAudio,true,'active playback must come from the measured multi-language source');
 assert.equal(lateUpgradeActive.livenessUnverified,false,'a successful preflight clears the stale liveness warning');
 assert.deepEqual(lateUpgradeActive.audioTracks,['en','ja'],'the active HLS engine—not only the Sources row—exposes both tracks');
 assert.deepEqual(lateUpgradeActive.qualityHeights,[90,180,270],'the active HLS engine exposes all measured quality levels');
 assert(lateUpgradeActive.playing&&lateUpgradeActive.currentTime>duringLateUpgradeProbe.time&&lateUpgradeActive.decodedFrames>0,
  'the promoted source decodes and advances playback from the saved position');
 await page.locator('.elf-quality-trigger').evaluate(button=>button.click());
 await page.waitForSelector('.elf-panel[data-mode="quality"][data-open="true"]');
 const lateQualityOptions=await page.locator('.elf-quality-settings .elf-menu-item').allTextContents();
 for(const height of ['90p','180p','270p']) assert(lateQualityOptions.some(text=>text.includes(height)),`active source quality menu must include ${height}`);
 const selectedLateSource=page.locator('.elf-source-settings .elf-source-option[aria-pressed="true"]');
 assert.equal(await selectedLateSource.getAttribute('data-source-option-id'),lateUpgradeCandidate.id,
  'the Sources picker marks the actually playing multilingual/ABR source as selected');
 await page.locator('.elf-quality-settings').getByRole('button',{name:'180p',exact:true}).click();
 await page.waitForFunction(expectedId=>{
  const p=window.__elfura?.player;
  const selected=p?.getQualityLevels?.().find(level=>level.id===p.hls?.currentLevel);
  return p?.currentSource?.id===expectedId&&p.getState().qualityMode==='180'&&selected?.height===180;
 },lateUpgradeCandidate.id,{timeout:15000,polling:100});
 const lateQualitySelection=await page.evaluate(()=>{
  const p=window.__elfura.player;
  return {sourceId:p.currentSource?.id,mode:p.getState().qualityMode,selectedHeight:p.getQualityLevels().find(level=>level.id===p.hls?.currentLevel)?.height??null};
 });
 assert.deepEqual(lateQualitySelection,{sourceId:lateUpgradeCandidate.id,mode:'180',selectedHeight:180},
  'a menu choice controls the active promoted HLS source, not the old single-quality lane');
 const lateUpgradeRequests=requests.slice(-20);
 assert(lateUpgradeRequests.includes('late-upgrade.m3u8')&&lateUpgradeRequests.includes('video-90.m3u8')&&lateUpgradeRequests.includes('audio-en.m3u8'),
  'preflight and playback actually fetch the promoted source manifest and its rendition playlists');
 const lateUpgrade={duringLateUpgradeProbe,promotionGap,lateUpgradeActive,lateQualityOptions,lateQualitySelection,lateUpgradeRequests};
 console.log('::notice title=Audio language menu::'+JSON.stringify({ok:true,state,labels,serverRows,manifestRows,source3Rows,source3AudioRows,source3ScrubSeeks,lateLanguage:true,manifestTracks,manifestQualities,qualityPicker,manifestPicker,hindiMultiAudioStartup,hindiMultiQualityStartup,multiAudioStartupRequests,multiQualityStartupRequests,lateHindiRecovery,lateUpgrade}));
}catch(e){const state=await page?.evaluate(()=>{const p=window.__elfura?.player;return {source:p?.currentSource?.id,sourceId:p?.currentSource?.sourceId,requestedSource:p?.input?.config?.source,mediaRuntime:p?.mediaInfo?.runtime??null,videoDuration:p?.video?.duration??null,manualSourceGroup:p?.manualSourceGroup??null,failedSources:[...(p?.failedSourceIds??[])],sourceTrace:window.__audioSourceTrace??[],tracks:p?.getAudioTracks(),audio:p?.getState().audioLang,ready:p?.video?.readyState,qualityMode:p?.getState().qualityMode,effectiveHeight:p?.getState().effectiveHeight,qualityLevels:p?.getQualityLevels().map(level=>({id:level.id,height:level.height})),hlsAudioTrack:p?.hls?.audioTrack,hlsAudioTracks:p?.hls?.audioTracks?.map(track=>({id:track.id,lang:track.lang,name:track.name})),currentAudio:p?.currentAudio?{id:p.currentAudio.id,lang:p.currentAudio.lang,kind:p.currentAudio.kind}:null,desiredAudioLang:p?.desiredAudioLang,audioRequestSeq:p?.audioRequestSeq,audioSelectionInFlight:p?.audioSelectionInFlight,video:p?.video?{time:p.video.currentTime,paused:p.video.paused,width:p.video.videoWidth,height:p.video.videoHeight,frames:p.video.getVideoPlaybackQuality().totalVideoFrames}:null,hlsErrors:window.__elfuraHlsErrors??[],qualityMenu:[...document.querySelectorAll('.elf-quality-settings .elf-menu-item')].map(item=>item.textContent?.trim()),sources:p?.getSources?.().map(source=>({id:source.id,type:source.type,path:new URL(source.url,location.href).pathname,multiAudio:source.multiAudio===true,qualityLadder:source.qualityLadder??[],availableAudioLangs:source.availableAudioLangs??[]})),metadataProbeIds:[...(p?.sourceMetadataProbeKeys??[])].map(key=>key.slice(0,key.indexOf(String.fromCharCode(92)+'n')))}}).catch(()=>null);console.log('::error title=Audio language menu::'+JSON.stringify({step,error:String(e).slice(0,240),state,requests,browserDiagnostics}));process.exitCode=1;}
finally{releaseUnmeasuredManifest();releaseUnmeasuredDashManifest();releaseLateUpgradeSourceWave();releaseLateUpgradeManifest();releaseHindiRecovery();await browser?.close();await new Promise(r=>server.close(r));rmSync(tmp,{recursive:true,force:true});}
