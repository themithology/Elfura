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
for (const [name,hz] of [['ja',440],['en',880]]) execFileSync(ffmpeg.path,['-loglevel','error','-f','lavfi','-i','color=c=blue:s=160x90:r=5','-f','lavfi','-i',`sine=frequency=${hz}:sample_rate=44100`,'-t','12','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-f','mpegts',path.join(tmp,`${name}.ts`)]);
for (const [name,hz] of [['audio-ja',440],['audio-en',880]]) execFileSync(ffmpeg.path,['-loglevel','error','-f','lavfi','-i',`sine=frequency=${hz}:sample_rate=44100`,'-t','12','-c:a','aac','-f','mpegts',path.join(tmp,`${name}.ts`)]);
execFileSync(ffmpeg.path,['-loglevel','error','-f','lavfi','-i','color=c=green:s=160x90:r=5','-t','12','-an','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p','-f','mpegts',path.join(tmp,'video.ts')]);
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
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="1. English Audio",DEFAULT=YES,AUTOSELECT=YES,URI="audio-en.m3u8"',
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="2. Japanese Audio",DEFAULT=NO,AUTOSELECT=YES,URI="audio-ja.m3u8"',
 '#EXT-X-STREAM-INF:BANDWIDTH=180000,RESOLUTION=160x90,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="audio"','video-90.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="audio"','video-180.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=480x270,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="audio"','video-270.m3u8',
].join(String.fromCharCode(10));
let releaseUnmeasuredManifest=()=>{};
let markUnmeasuredManifestRequested=()=>{};
const unmeasuredManifestRequested=new Promise(resolve=>{markUnmeasuredManifestRequested=resolve;});
const unmeasuredManifestGate=new Promise(resolve=>{releaseUnmeasuredManifest=resolve;});
let releaseUnmeasuredDashManifest=()=>{};
let markUnmeasuredDashManifestRequested=()=>{};
const unmeasuredDashManifestRequested=new Promise(resolve=>{markUnmeasuredDashManifestRequested=resolve;});
const unmeasuredDashManifestGate=new Promise(resolve=>{releaseUnmeasuredDashManifest=resolve;});
const waitForMetadataProbeRequests=async()=>{
 let timeout;
 try{
  await Promise.race([
   Promise.all([unmeasuredManifestRequested,unmeasuredDashManifestRequested]),
   new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('timed out waiting for inactive manifest metadata probes')),15000);}),
  ]);
 }finally{if(timeout)clearTimeout(timeout);}
};
let browser,page,step='start';const requests=[];
try {
 browser=await chromium.launch({executablePath:await chromiumBinary.executablePath(),args:[...chromiumBinary.args,'--autoplay-policy=no-user-gesture-required']});page=await browser.newPage();
 // Keep the first episode's source-switch regression limited to distinct
 // single-language lanes. A verified multi-audio source should correctly win
 // the language search in-band, which is exercised in the separate manifest
 // phase below rather than being mistaken for a failed dub-source switch.
 await page.route('**/api/v1/playback**',route=>route.fulfill({json:{ok:true,primary:sub,sources:[sub,dub,duplicate,nxshaClaim,fixedQualitySource],sourceGroups:[],pendingSources:[],media:{type:'tv',tmdbId:'46260',season:1,episode:1}}}));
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
  if(file==='multi.m3u8')return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:multiMasterManifest});
  const segmentForPlaylist={'ja.m3u8':'ja.ts','en.m3u8':'en.ts','video.m3u8':'video.ts','video-90.m3u8':'video.ts','video-180.m3u8':'video.ts','video-270.m3u8':'video.ts','audio-en.m3u8':'audio-en.ts','audio-ja.m3u8':'audio-ja.ts'}[file];
  if(segmentForPlaylist)return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:12','#EXTINF:12,',segmentForPlaylist,'#EXT-X-ENDLIST'].join(String.fromCharCode(10))});
  if(file.endsWith('.ts'))return route.fulfill({status:200,contentType:'video/mp2t',body:readFileSync(path.join(tmp,file))});
  return route.fulfill({status:404,body:'missing fixture'});
 });
 await page.goto(`${base}/embed/tv/46260/1/1?autoplay=1&muted=1`,{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>window.__elfura?.player?.video?.readyState>=2,null,{timeout:20000,polling:100});
 const chromeStatus=await page.evaluate(()=>({quality:document.querySelector('.elf-quality-trigger')?.getAttribute('aria-label'),audio:document.querySelector('.elf-top .elf-audio-quick:not(.elf-subtitle-quick)')?.getAttribute('aria-label'),subtitles:document.querySelector('.elf-subtitle-quick')?.getAttribute('aria-label')}));
 assert.match(chromeStatus.quality,/Quality & Server: Auto/,'quality should be visible without opening its menu');
 assert.match(chromeStatus.audio,/Audio: Japanese/,'current audio language should be visible in the player chrome');
 assert.match(chromeStatus.subtitles,/Subtitles: Off/,'current subtitle state should be visible in the player chrome');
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
 assert(claimedRow?.includes('Reported: French + German')&&!claimedRow.includes('Unknown'),
  'provider language claims remain useful in source rows but are explicitly marked as reported');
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
 await page.waitForFunction(()=>{const p=window.__elfura?.player;const tracks=p?.getAudioTracks()??[];const qualities=p?.getQualityLevels().map(level=>level.height).filter(height=>height>0)??[];return p?.currentSource?.id==='fixture-multi:1'&&p.currentSource.multiAudio===true&&p.currentSource.availableAudioLangs?.includes('en')&&p.currentSource.availableAudioLangs?.includes('ja')&&p.video.readyState>=2&&tracks.some(t=>t.kind==='native'&&t.lang==='en')&&tracks.some(t=>t.kind==='native'&&t.lang==='ja')&&qualities.length===3},null,{timeout:20000,polling:100});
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
 await page.locator('.elf-quality-settings .elf-menu-item').filter({hasText:'180p'}).click();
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
 await page.locator('.elf-audio-option').filter({hasText:'Japanese'}).click();
 await page.waitForFunction(()=>window.__elfura.player.getState().audioLang==='ja',null,{timeout:10000,polling:100});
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
 console.log('::notice title=Audio language menu::'+JSON.stringify({ok:true,state,labels,serverRows,manifestRows,source3Rows,source3AudioRows,lateLanguage:true,manifestTracks,manifestQualities,qualityPicker,manifestPicker}));
}catch(e){const state=await page?.evaluate(()=>{const p=window.__elfura?.player;return {source:p?.currentSource?.id,tracks:p?.getAudioTracks(),audio:p?.getState().audioLang,ready:p?.video?.readyState,qualityMode:p?.getState().qualityMode,effectiveHeight:p?.getState().effectiveHeight,qualityLevels:p?.getQualityLevels().map(level=>({id:level.id,height:level.height})),qualityMenu:[...document.querySelectorAll('.elf-quality-settings .elf-menu-item')].map(item=>item.textContent?.trim())}}).catch(()=>null);console.log('::error title=Audio language menu::'+JSON.stringify({step,error:String(e).slice(0,240),state,requests}));process.exitCode=1;}
finally{releaseUnmeasuredManifest();releaseUnmeasuredDashManifest();await browser?.close();await new Promise(r=>server.close(r));rmSync(tmp,{recursive:true,force:true});}
