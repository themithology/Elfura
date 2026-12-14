// Synthetic-only registry fixtures; this does not identify or probe a provider.
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {SourceRegistry} from '../../dist/backend/sources/registry.js';
import {loadBackendConfig} from '../../dist/backend/config.js';
import {selectPlaybackCandidates} from '../../dist/backend/sources/selection.js';
import {verifyAndFilterCandidatesDetailed} from '../../dist/backend/sources/liveness.js';

const original=globalThis.fetch;
const keepAlive=setInterval(()=>{},1000);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const adapter=(id,resolve,traits=[])=>({id,label:`Fixture ${id}`,traits,enabled:()=>true,resolve});
const cand=(id,more={})=>({key:id,url:`https://fixture-media.example/${id}.mp4`,type:'mp4',quality:'auto',rank:0,...more});
const animePlaylist=(id,more={})=>cand(id,{type:'hls',url:`https://fixture-media.example/${id}.m3u8`,...more});
const measuredLanguageMaster=language=>[
  '#EXTM3U',
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="${language}",NAME="${language}",DEFAULT=YES,URI="audio-${language}.m3u8"`,
  '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="aud"',
  'video.m3u8',
].join('\n');
const cfg=loadBackendConfig({ELFURA_SECRET:'test',TMDB_API_BASE:'http://localhost:42424',OPENSUBTITLES_ENABLED:'0'});
let requests=[];
globalThis.fetch=async input=>{
  const u=new URL(String(input));
  if(u.hostname==='localhost') {
    const anime=!u.pathname.includes('13571');
    return Response.json({name:'Fixture',original_language:anime?'ja':'en',genres:[{name:anime?'Animation':'Drama'}],images:{logos:[]},external_ids:{},episode_run_time:[24]});
  }
  requests.push(u.pathname);
  if(u.pathname==='/measured-hi/master.m3u8')return new Response(measuredLanguageMaster('hi'));
  if(u.pathname==='/measured-ja/master.m3u8')return new Response(measuredLanguageMaster('ja'));
  if(u.pathname==='/partial/master.m3u8')return new Response([
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hi",NAME="Hindi",DEFAULT=YES,URI="audio-hi.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",URI="audio-en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="aud"',
    'video.m3u8',
  ].join('\n'));
  if(u.pathname.startsWith('/partial/'))return new Response('',{status:503});
  if(u.pathname.includes('dead'))return new Response('',{status:404});
  if(u.pathname.includes('unknown'))throw Error('network unavailable');
  if(u.pathname.endsWith('.m3u8'))return new Response('#EXTM3U\n#EXTINF:1440,\nsegment.ts\n#EXT-X-ENDLIST\n',{headers:{'content-type':'application/vnd.apple.mpegurl'}});
  return new Response(new Uint8Array(2048),{status:206,headers:{'content-type':'video/mp4'}});
};
try {
  // Slow anime lane joins the initial response even when ordinary sources are ready.
  const reg=new SourceRegistry(cfg);
  reg.adapters=[...['fixture-standard-1','fixture-standard-2','fixture-standard-3'].map(id=>adapter(id,async()=>({candidates:[cand(id)]}))),
    adapter('fixture-anime-slow',async()=>{await wait(150);return {candidates:[animePlaylist('anime-slow-live')]};},['animeEpisode']),
    adapter('fixture-anime-variants',async()=>({candidates:[cand('variant-dead',{audioVariant:'sub'}),cand('variant-unknown',{audioVariant:'dub'})]}),['animeEpisode']),
    adapter('fixture-anime-multi',async()=>({candidates:[animePlaylist('variant-live',{audioVariant:'sub'})]}),['animeEpisode'])];
  const result=await reg.resolvePlayback({type:'tv',tmdbId:'13570',season:1,episode:1});
  assert(result);
  assert(result.sources.some(x=>x.sourceId==='fixture-anime-slow'&&x.animePriority));
  assert(result.sources.some(x=>x.sourceId==='fixture-anime-multi'&&x.animePriority));
  const variantOptions=result.sources.filter(x=>x.sourceId==='fixture-anime-variants');
  assert.equal(variantOptions.length,1,'dead variant must not be listed');
  assert.equal(variantOptions[0].audioVariant,undefined,'provider SUB/DUB mode is not exposed as confirmed language evidence');
  assert.doesNotMatch(variantOptions[0].label,/provider|unverified/i);
  const unknown=variantOptions[0];
  assert(unknown?.animeUnverified && !unknown.animePriority,'unverified variant survives without promotion');
  assert(['fixture-anime-slow','fixture-anime-multi'].includes(result.primary.sourceId));
  assert(result.sources.some(x=>x.sourceId==='fixture-standard-1'),'ordinary fixture lanes remain fallbacks');

  // The anime first-wave grace allows all three already-running priority
  // adapters to join rather than cutting them at the first fast response.
  const broad=new SourceRegistry(cfg);
  broad.adapters=[...['fixture-standard-1','fixture-standard-2','fixture-standard-3'].map(id=>adapter(id,async()=>({candidates:[cand(`broad-${id}`)]}))),
    ...['fixture-anime-slow','fixture-anime-variants','fixture-anime-multi'].map((id,i)=>adapter(id,async()=>{await wait(120+i*40);return {candidates:[cand(`broad-${id}`)]};},['animeEpisode']))];
  const broadFirst=await broad.resolvePlayback({type:'tv',tmdbId:'13577',season:1,episode:1});
  for(const id of ['fixture-anime-slow','fixture-anime-variants','fixture-anime-multi'])assert(broadFirst.sources.some(s=>s.sourceId===id),`${id} should join the anime first wave`);

  // Language matching beats anime source priority.
  const langReg=new SourceRegistry(cfg);
  langReg.adapters=[
    adapter('fixture-standard-1',async()=>({candidates:[animePlaylist('measured-hi',{url:'https://fixture-media.example/measured-hi/master.m3u8'})]})),
    adapter('fixture-anime-slow',async()=>({candidates:[animePlaylist('measured-ja',{url:'https://fixture-media.example/measured-ja/master.m3u8'})]}),['animeEpisode']),
  ];
  const lang=await langReg.resolvePlayback({type:'tv',tmdbId:'13572',season:1,episode:1,preferredLang:'hi'});
  assert.equal(lang.primary.sourceId,'fixture-standard-1');

  // Mock anime-labelled adapters for a non-anime title: no ranking metadata.
  const non=new SourceRegistry(cfg);
  non.adapters=[adapter('fixture-standard-1',async()=>({candidates:[cand('non-live',{multiAudio:true})]})),adapter('fixture-anime-slow',async()=>({candidates:[cand('non-anime')]}),['animeEpisode'])];
  const ordinary=await non.resolvePlayback({type:'tv',tmdbId:'13571',season:1,episode:1});
  assert(ordinary.sources.every(x=>!x.animePriority&&!x.animeUnverified));

  const movie=await non.resolvePlayback({type:'movie',tmdbId:'13574'});
  assert(movie.sources.every(x=>!x.animePriority&&!x.animeUnverified));
  const laterSeason=await non.resolvePlayback({type:'tv',tmdbId:'13575',season:2,episode:1});
  assert(laterSeason.sources.every(x=>!x.animePriority&&!x.animeUnverified));

  const failedReg=new SourceRegistry(cfg);
  failedReg.adapters=[adapter('fixture-standard-1',async()=>({candidates:[cand('fallback-live')]})),adapter('fixture-anime-slow',async()=>({candidates:[cand('priority-dead')]}),['animeEpisode'])];
  const fallback=await failedReg.resolvePlayback({type:'tv',tmdbId:'13576',season:1,episode:1});
  assert.equal(fallback.primary.sourceId,'fixture-standard-1');
  assert(!fallback.sources.some(x=>x.sourceId==='fixture-anime-slow'));

  // Master audio labels remain visible when a child probe is inconclusive, but
  // the unverified multi-audio stream stays behind a known-live source.
  const partialReg=new SourceRegistry(cfg);
  partialReg.adapters=[
    adapter('fixture-standard-1',async()=>({candidates:[cand('confirmed-single')]})),
    adapter('fixture-anime-multi',async()=>({candidates:[animePlaylist('partial',{url:'https://fixture-media.example/partial/master.m3u8'})]}),['animeEpisode']),
  ];
  const partialResult=await partialReg.resolvePlayback({type:'tv',tmdbId:'13578',season:1,episode:1});
  const partialOption=partialResult.sources.find(x=>x.sourceId==='fixture-anime-multi');
  assert.equal(partialResult.primary.sourceId,'fixture-standard-1');
  assert(partialOption?.multiAudio,'parsed tracks survive in an unverified registry option');
  assert.deepEqual(partialOption.availableAudioLangs,['hi','en']);
  assert(partialOption.livenessUnverified&&partialOption.animeUnverified&&!partialOption.animePriority,
    'partial evidence stays marked unverified and does not promote playback confidence');

  const partialPreferredReg=new SourceRegistry(cfg);
  const knownGoodSources=['source-1','source-2','source-3','source-4'];
  const knownGoodLanguages=['en','ta','te','bn'];
  partialPreferredReg.adapters=[
    ...knownGoodSources.map((id,index)=>adapter(id,async()=>({candidates:[cand(`known-good-${id}`,{audioLang:knownGoodLanguages[index]})]}))),
    adapter('source-5',async()=>({candidates:[animePlaylist('partial-preferred',{url:'https://fixture-media.example/partial/master.m3u8'})]}),['animeEpisode']),
  ];
  const partialPreferred=await partialPreferredReg.resolvePlayback({type:'tv',tmdbId:'13579',season:1,episode:1,preferredLang:'hi'});
  assert(knownGoodSources.includes(partialPreferred.primary.sourceId),
    'an unverified Source 5 language claim must never displace any verified Source 1–4 stream');
  for(const id of knownGoodSources)assert(partialPreferred.sources.some(option=>option.sourceId===id),`${id} must remain available beside Source 5`);
  const partialPreferredOption=partialPreferred.sources.find(option=>option.sourceId==='source-5');
  assert(partialPreferredOption?.animeUnverified,'Source 5 is still listed as an explicitly unverified fallback');

  // The confidence boundary is shared by ordinary sources too: a Source 2
  // provider label must not outrank a verified Source 1 stream merely because
  // the caller requested that label's language.
  const claimedReg=new SourceRegistry(cfg);
  claimedReg.adapters=[
    adapter('source-1',async()=>({candidates:[cand('verified-english',{audioLang:'en'})]})),
    adapter('source-2',async()=>({candidates:[cand('unverified-hindi',{type:'hls',url:'https://fixture-media.example/unknown/hindi.m3u8',claimedAudioLang:'hi'})]})),
  ];
  const claimedResult=await claimedReg.resolvePlayback({type:'tv',tmdbId:'13580',season:1,episode:1,preferredLang:'hi'});
  assert.equal(claimedResult.primary.sourceId,'source-1',
    'an unverified provider language claim must not displace verified playback across Sources 1–4');
  const claimedFallback=claimedResult.sources.find(option=>option.sourceId==='source-2');
  assert(claimedFallback?.livenessUnverified,
    'the unknown Source 2 lane remains available with an explicit fallback marker');

  // Anime candidates that finish after the bounded window remain recoverable.
  const lateReg=new SourceRegistry(cfg);let release;
  const pending=new Promise(r=>release=r);
  lateReg.adapters=[...['fixture-standard-1','fixture-standard-2','fixture-standard-3'].map(id=>adapter(id,async()=>({candidates:[cand(`late-${id}`)]}))),adapter('fixture-anime-variants',async()=>pending,['animeEpisode'])];
  const first=await lateReg.resolvePlayback({type:'tv',tmdbId:'13573',season:1,episode:1});
  assert(first.pendingSources.includes('fixture-anime-variants'));
  release({candidates:[animePlaylist('late-anime-fixture',{audioVariant:'sub'})]});await wait(20);
  const late=await lateReg.resolvePlayback({type:'tv',tmdbId:'13573',season:1,episode:1,late:true});
  assert(late.sources.some(x=>x.sourceId==='fixture-anime-variants'&&x.animePriority));

  // Probe scheduling gives priority lanes the first wave even against 25 multi-audio streams.
  requests=[];
  const others=Array.from({length:25},(_,i)=>cand(`bulk-${i}`,{multiAudio:true}));
  const priority=cand('priority-probe');
  await verifyAndFilterCandidatesDetailed([...others,priority],undefined,new Set([priority.url]));
  assert(requests.slice(0,20).includes('/priority-probe.mp4'));
  const unverifiedVariant=cand('select-unknown',{audioVariant:'sub'});
  assert(selectPlaybackCandidates([{adapter:adapter('fixture-anime-multi',()=>{},['animeEpisode']),candidate:unverifiedVariant}]).length===1);

  // Run the real player comparator, including late-list refresh and language changes.
  const bundled=await build({entryPoints:['src/core/player.ts'],bundle:true,platform:'node',format:'esm',write:false,external:['hls.js','dashjs','@jellyfin/libass-wasm']});
  const {ElfuraPlayer}=await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
  const p=Object.create(ElfuraPlayer.prototype);
  p.failedSourceIds=new Set();p.failedFingerprints=new Set();p.currentSource=null;p.desiredAudioLang=null;p.currentAudio=null;p.emit=()=>{};
  const opt=(id,extra={})=>({id,sourceId:id,url:id,quality:'auto',audioTracks:[],...extra});
  p.sources=[opt('fallback',{audioLang:'en'}),opt('preferred',{animePriority:true,audioLang:'ja'}),opt('unknown',{animeUnverified:true})];
  p.sortSourcesForDisplay();assert.equal(p.sources[0].id,'preferred');
  p.sortSourcesForDisplay('en');assert.equal(p.sources[0].id,'fallback');
  p.sources=[opt('fallback',{audioLang:'en'}),opt('preferred',{animePriority:true,audioLang:'ja'})];
  p.reorderSourcesHierarchy();assert.equal(p.sources[0].id,'preferred');
  p.sources=[opt('verified-fallback',{audioLang:'en'}),opt('catalog-hint-hindi',{livenessUnverified:true})];
  p.sortSourcesForDisplay('hi');assert.equal(p.sources[0].id,'verified-fallback');
  p.reorderSourcesHierarchy('hi');assert.equal(p.sources[0].id,'verified-fallback');
  assert.equal(p.findLivenessVerifiedLanguageMatch('hi'),null,'an unverified label is not opened without probing');
  p.sources=[opt('verified-fallback',{audioLang:'en'}),opt('source5-partial',{livenessUnverified:true,animeUnverified:true,multiAudio:true,availableAudioLangs:['hi','en']})];
  p.sortSourcesForDisplay('hi');assert.equal(p.sources[0].id,'verified-fallback');
  p.reorderSourcesHierarchy('hi');assert.equal(p.sources[0].id,'verified-fallback');
  assert.equal(p.findLivenessVerifiedLanguageMatch('hi'),null,'Source 5 audio labels remain selectable only through the bounded probe');
  const prior=opt('fixture-anime-variants',{livenessUnverified:true,animeUnverified:true});
  assert(p.mergeSourceEvidence(prior,opt('fixture-anime-variants',{animePriority:true})));
  assert(prior.animePriority&&!prior.animeUnverified&&!prior.livenessUnverified);
  assert(!p.mergeSourceEvidence(opt('fixture-standard-1'),opt('fixture-anime-variants',{animePriority:true})));
  p.sources=[opt('fallback',{audioLang:'en'}),opt('preferred',{animePriority:true,audioLang:'ja'})];
  p.currentSource=p.sources.find(s=>s.id==='fallback');p.desiredAudioLang='en';
  p.sortSourcesForDisplay('en');assert.equal(p.sources[0].id,'fallback','current language stays selected on refresh');
  p.currentSource=null;p.desiredAudioLang=null;
  p.failedSourceIds.add('preferred');p.sortSourcesForDisplay();assert.equal(p.sources[0].id,'fallback');
  console.log('synthetic anime-trait fixtures: priority, late join, language, probes, confidence and fallback passed');
} finally {globalThis.fetch=original;clearInterval(keepAlive);}
