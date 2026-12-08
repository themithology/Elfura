// Synthetic adapter fixtures exercise first-response and late-wave budgets.
// The real-registry case includes the active non-anime adapters under a hung-fetch fixture.
import assert from 'node:assert/strict';
import { SourceRegistry } from '../../dist/backend/sources/registry.js';
import { loadBackendConfig } from '../../dist/backend/config.js';
const keepAlive=setInterval(()=>{},1000);
const never=()=>new Promise(()=>{}), original=globalThis.fetch;
const cfg=loadBackendConfig({ELFURA_SECRET:'startup-test-secret',TMDB_API_BASE:'https://tmdb-timeout.example',TMDB_API_KEY:'x',OPENSUBTITLES_ENABLED:'0'});
const fake=(id,fn,segments=undefined)=>({id,label:`Fixture ${id}`,enabled:()=>true,resolve:fn,...segments?{resolveSegments:segments}:{}});
const good={key:'fast',url:'https://cdn.example.org/fast.mp4',type:'mp4',quality:'auto',rank:0};
globalThis.fetch=async url=>String(url).startsWith('https://cdn.example.org/')?new Response(new Uint8Array(2048),{status:206,headers:{'content-type':'video/mp4'}}):never();
try {
 let reg=new SourceRegistry(cfg);reg.adapters=[fake('fixture-fast',async()=>({candidates:[good]}),never),fake('fixture-hung',never)];
 let start=Date.now();const first=await reg.resolvePlayback({type:'movie',tmdbId:'999001'});const fastMs=Date.now()-start;
 assert(first?.sources.length,'Healthy source should not be held by a hung adapter, metadata or skip markers');assert(fastMs<2500,`Fast source took ${fastMs}ms`);
 reg=new SourceRegistry(cfg);reg.adapters=[fake('fixture-hung-a',never),fake('fixture-hung-b',never)];start=Date.now();const missing=await reg.resolvePlayback({type:'movie',tmdbId:'999002'});const failMs=Date.now()-start;
 assert.equal(missing,null);assert(failMs<3800,`No-source lookup waited too long for a stalled adapter fixture: ${failMs}ms`);
 // Unknown liveness must remain bounded even if a shared fetch ignores abort.
 globalThis.fetch=async()=>never();reg=new SourceRegistry(cfg);reg.adapters=[fake('fixture-stalled-probe',async()=>({candidates:[{...good,key:'slow-probe',url:'https://cdn.example.org/stalled.mp4'}]})),fake('fixture-hung',never)];start=Date.now();await reg.resolvePlayback({type:'movie',tmdbId:'999003'});const probeMs=Date.now()-start;assert(probeMs<3100,`Stalled verification was repeated or held playback too long: ${probeMs}ms`);
 // Exercise real newly registered adapters with hung discovery, not just fake adapters.
 globalThis.fetch=async url=>String(url).startsWith('https://cdn.example.org/')?new Response(new Uint8Array(2048),{status:206,headers:{'content-type':'video/mp4'}}):never();
 const realCfg=loadBackendConfig({ELFURA_SECRET:'startup-test-secret',TMDB_API_BASE:'https://tmdb-timeout.example',TMDB_API_KEY:'x',OPENSUBTITLES_ENABLED:'0'});
 reg=new SourceRegistry(realCfg);reg.adapters=[fake('fixture-fast',async()=>({candidates:[good]}),never),...reg.adapters.filter(a=>['source-1','source-3','source-4'].includes(a.id))];
 start=Date.now();const mixed=await reg.resolvePlayback({type:'tv',tmdbId:'999004',season:1,episode:1});const newSourcesMs=Date.now()-start;
 assert(mixed?.sources.length,'Existing fast fixture must remain available');assert(newSourcesMs<4500,`Current approved adapters delayed startup to ${newSourcesMs}ms (join window may add ~1.3 s to collect a fuller source list)`);
 // A quick AnimeSalt-style trait lane gets a bounded first-wave chance when
 // AniList identity is supplied, while the already-ready fallback stays fast.
 globalThis.fetch=async url=>{
  const value=String(url);
  if(value.startsWith('https://cdn.example.org/'))return new Response(new Uint8Array(2048),{status:206,headers:{'content-type':'video/mp4'}});
  if(value.startsWith('https://tmdb-timeout.example/')){
   const parsed=new URL(value);
   return Response.json(parsed.pathname.includes('/season/')?{name:'Episode',runtime:24}:{name:'Fixture Series',original_language:'ja',genres:[{name:'Animation'}],episode_run_time:[24]});
  }
  return never();
 };
 const slowTrait={...fake('fixture-slow-trait',async()=>{await new Promise(r=>setTimeout(r,1200));return{candidates:[{...good,key:'slow-trait',url:'https://cdn.example.org/slow-trait.mp4'}]};}),traits:['animeEpisode']};
 reg=new SourceRegistry(cfg);reg.adapters=[fake('fixture-fast',async()=>({candidates:[good]})),...['fixture-hung-a','fixture-hung-b','fixture-hung-c'].map(id=>fake(id,never)),slowTrait];
 start=Date.now();const traitFirst=await reg.resolvePlayback({type:'tv',tmdbId:'999006',season:1,episode:1,anilistId:'145064',anilistEpisode:7});const traitMs=Date.now()-start;
 assert(traitFirst?.sources.some(source=>source.sourceId==='fixture-fast'),'Fast verified fixture must be returned before slower trait fixture');
 assert(traitFirst.sources.some(source=>source.sourceId==='fixture-slow-trait'),'Anime trait source that answers inside the bounded join should join the first response');
 assert(traitMs<2300,`Trait enrichment held first playback for ${traitMs}ms`);

 // A hung anime lane cannot hold the fallback beyond the same bounded join.
 reg=new SourceRegistry(cfg);reg.adapters=[fake('fixture-fast',async()=>({candidates:[good]})),{...fake('fixture-anime-stuck',never),traits:['animeEpisode']}];
 start=Date.now();const boundedAnime=await reg.resolvePlayback({type:'tv',tmdbId:'999007',season:1,episode:1,anilistId:'145064',anilistEpisode:7});const boundedAnimeMs=Date.now()-start;
 assert(boundedAnime?.sources.some(source=>source.sourceId==='fixture-fast'));
 assert(boundedAnime?.pendingSources.includes('fixture-anime-stuck'));
 assert(boundedAnimeMs<2300,`A stuck anime trait held the fast response for ${boundedAnimeMs}ms`);

 // A preferred-language request gets the previous 1.5 s join window so a
 // matching multilingual source that is just behind the fast fallback can be
 // measured and ranked before first playback.
 const hlsMaster=`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",URI="audio-en.m3u8",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hi",URI="audio-hi.m3u8",DEFAULT=NO,AUTOSELECT=YES
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="audio"
video-1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,AUDIO="audio"
video-720.m3u8
`;
 const hlsMedia=`#EXTM3U
#EXT-X-TARGETDURATION:10
#EXTINF:10,
segment.ts
#EXT-X-ENDLIST
`;
 const preferred={key:'preferred-hindi',url:'https://cdn.example.org/preferred/master.m3u8',type:'hls',quality:'auto',rank:0};
 globalThis.fetch=async input=>{
  const url=String(input);
  if(url.endsWith('/preferred/master.m3u8'))return new Response(hlsMaster,{status:200,headers:{'content-type':'application/vnd.apple.mpegurl'}});
  if(url.startsWith('https://cdn.example.org/preferred/')&&url.endsWith('.m3u8'))return new Response(hlsMedia,{status:200,headers:{'content-type':'application/vnd.apple.mpegurl'}});
  if(url.startsWith('https://cdn.example.org/'))return new Response(new Uint8Array(2048),{status:206,headers:{'content-type':'video/mp4'}});
  return never();
 };
 reg=new SourceRegistry(cfg);reg.adapters=[
  fake('fixture-fast-language',async()=>({candidates:[good]})),
  fake('fixture-preferred-language',async()=>{await new Promise(resolve=>setTimeout(resolve,1200));return{candidates:[preferred]};}),
  fake('fixture-stalled-language',never),
 ];
 start=Date.now();
 const preferredFirst=await reg.resolvePlayback({type:'movie',tmdbId:'999008',preferredLang:'hi'});
 const preferredJoinMs=Date.now()-start;
 assert.equal(preferredFirst?.primary?.sourceId,'fixture-preferred-language',
  `The Hindi multi-audio source should join the requested-language first wave: ${JSON.stringify(preferredFirst?.sources?.slice(0,2))}`);
 assert.equal(preferredFirst.primary.multiAudio,true,'The matching HLS manifest must be measured as multi-audio');
 assert.deepEqual([...preferredFirst.primary.availableAudioLangs].sort(),['en','hi']);
 assert.ok(new Set(preferredFirst.primary.qualityLadder).size>1,'The preferred source must keep its measured quality ladder');
 assert(preferredFirst.pendingSources.includes('fixture-stalled-language'),'the extra language grace must not wait for a hung provider');
 assert(preferredJoinMs<3000,`Preferred-language source waited too long to join: ${preferredJoinMs}ms`);

 // The first playable lane should return after the shorter join window. A
 // source still resolving at that point must remain pending, then appear via the
 // existing late-wave path rather than being dropped or delaying first playback.
 const slow={key:'slow',url:'https://cdn.example.org/slow.mp4',type:'mp4',quality:'auto',rank:0};
 let releaseSlow, markSlowStarted, markSlowFinished;
 const slowGate=new Promise(resolve=>{releaseSlow=resolve;});
 const slowStarted=new Promise(resolve=>{markSlowStarted=resolve;});
 const slowFinished=new Promise(resolve=>{markSlowFinished=resolve;});
 globalThis.fetch=async url=>String(url).startsWith('https://cdn.example.org/')?new Response(new Uint8Array(2048),{status:206,headers:{'content-type':'video/mp4'}}):never();
 reg=new SourceRegistry(cfg);reg.adapters=[
  fake('fixture-fast',async()=>({candidates:[good]})),
  fake('fixture-slow',async()=>{markSlowStarted();await slowGate;markSlowFinished();return{candidates:[slow]};}),
 ];
 start=Date.now();
 const fairPromise=reg.resolvePlayback({type:'movie',tmdbId:'999005'});
 await slowStarted;
 const fair=await fairPromise;const fairMs=Date.now()-start;
 const fairIds=(fair?.sources??[]).map(s=>s.sourceId);
 assert(fairIds.includes('fixture-fast'),`Fast fixture missing: ${fairIds.join(',')}`);
 assert(!fairIds.includes('fixture-slow'),'a provider held behind the join window must not delay the first playable response');
 assert(fair?.pendingSources.includes('fixture-slow'),'the still-running provider stays discoverable in the late wave');
 assert(fairMs<1350,`Fast first response missed the 1 s join budget: ${fairMs}ms`);
 releaseSlow();
 await slowFinished;
 await new Promise(resolve=>setImmediate(resolve));
 const late=await reg.resolvePlayback({type:'movie',tmdbId:'999005',late:true});
 assert(late?.sources.some(source=>source.sourceId==='fixture-slow'),'the early late-wave poll recovers the source after it completes');

 console.log(`✓ Startup budget: fixture fast ${fastMs}ms, no sources ${failMs}ms, stalled verification ${probeMs}ms, current registry ${newSourcesMs}ms, anime join ${traitMs}ms (hung ${boundedAnimeMs}ms), Hindi-priority join ${preferredJoinMs}ms, first ${fairMs}ms then late source recovered.`);
}finally{globalThis.fetch=original;clearInterval(keepAlive)}
