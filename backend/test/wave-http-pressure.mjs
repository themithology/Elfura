// Synthetic pressure over playback using fixture sources; no external providers.
// The default matches a single-server install: one backend process resolves in-process.
// Set ELFURA_PRESSURE_TOPOLOGY=split to exercise the separate-resolver HTTP path instead.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SourceRegistry} from '../../dist/backend/sources/registry.js';
import {livenessWorkload} from '../../dist/backend/sources/liveness.js';
import {loadBackendConfig} from '../../dist/backend/config.js';
import {createResolverServer} from '../../dist/backend/resolver-server.js';
import {createBackendServer} from '../../dist/backend/index.js';
const secret='pressure-integration-secret-0123456789';
const tmp=mkdtempSync(path.join(os.tmpdir(),'elfura-wave-load-'));
const original=globalThis.fetch;
const servers=[];
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const viewerCount=Number(process.env.ELFURA_PRESSURE_VIEWERS||150);
const uniqueTitleCount=48;
const topology=(process.env.ELFURA_PRESSURE_TOPOLOGY||'single').trim().toLowerCase();
assert(topology==='single'||topology==='split','ELFURA_PRESSURE_TOPOLOGY must be single or split');
const nodeCount=topology==='split'?4:1;
assert(Number.isSafeInteger(viewerCount)&&viewerCount>=150&&viewerCount<=5000,
 'ELFURA_PRESSURE_VIEWERS must be an integer from 150 to 5000');
const timings={initial:[],late:[],retry:[]};
const multiQualityMaster=[
 '#EXTM3U',
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio-en.m3u8"',
 '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hi",NAME="Hindi",URI="audio-hi.m3u8"',
 '#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=1280x720,AUDIO="aud"',
 'video-720.m3u8',
 '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1920x1080,AUDIO="aud"',
 'video-1080.m3u8',
].join('\n');
const mediaPlaylist='#EXTM3U\n#EXTINF:300,\nsegment.ts\n#EXT-X-ENDLIST\n';
let qualityMasterReads=0;
const percentile=(values,p)=>{
 const sorted=[...values].sort((a,b)=>a-b);
 return Math.round(sorted[Math.min(sorted.length-1,Math.ceil(p*sorted.length)-1)]||0);
};
const summarize=values=>({count:values.length,p50Ms:percentile(values,.5),p95Ms:percentile(values,.95),p99Ms:percentile(values,.99)});
const keep=setInterval(()=>{},1000);
async function listen(server){servers.push(server);await new Promise(r=>server.listen(0,'127.0.0.1',r));return `http://127.0.0.1:${server.address().port}`;}
process.env.ROXY_DATA_DIR=tmp;process.env.ELFURA_SECRET=secret;process.env.ELFURA_RESOLVER_TOKEN=secret;
// No TMDB endpoints at all: fixture titles must never resolve to real
// runtimes (CI reaches TMDB via the built-in fallback key, and the duration
// gate would then reject the300s fixture streams as wrong content). This test
// measures pressure and coalescing, not duration qualification.
// resolveTmdbEndpoints reads this from process.env, not the config object.
process.env.TMDB_DISABLE_FALLBACK='1';
process.env.ELFURA_SELF_TEST='0';process.env.REQUIRE_PLAYBACK_TOKEN='0';process.env.ALLOWED_ORIGINS='*';
globalThis.fetch=async (input,init)=>{
 const url=new URL(String(input));
 if(url.hostname!=='load-cdn.example')return original(input,init);
 await wait(40); // keep enough upstream probes in flight to exercise the process-wide gate
 if(url.pathname.endsWith('/adaptive.m3u8')) {
  qualityMasterReads++;
  return new Response(multiQualityMaster,{headers:{'content-type':'application/vnd.apple.mpegurl'}});
 }
 if(url.pathname.endsWith('.m3u8'))
  return new Response(mediaPlaylist,{headers:{'content-type':'application/vnd.apple.mpegurl'}});
 return new Response(new Uint8Array(2048),{status:206,headers:{'content-type':'video/mp4'}});
};
try {
 const cfg=loadBackendConfig({ELFURA_SECRET:secret,TMDB_API_KEY:'',OPENSUBTITLES_ENABLED:'0'});
 if (topology==='single') {
  // No resolver endpoint is configured: the media server owns discovery in-process,
  // exactly as a single-server Pterodactyl install does.
  process.env.ELFURA_RESOLVER_URL='';
  process.env.ELFURA_RESOLVER_BACKUP_URL='';
  process.env.ELFURA_RESOLVER_THIRD_URL='';
  process.env.ELFURA_RESOLVER_FOURTH_URL='';
  process.env.ELFURA_RESOLVER_ALLOW_LOCAL='1';
  process.env.ELFURA_RESOLVER_AUTOSTART='0';
  process.env.ELFURA_RESOLVER_TOKEN='';
 } else {
  process.env.ELFURA_RESOLVER_ALLOW_LOCAL='0';
 }
 const nodes=[];const scans=Array.from({length:nodeCount},()=>[]);const discoveries=Array.from({length:nodeCount},()=>new Map());
 const make=(n)=>{
  const registry=new SourceRegistry(cfg);
  const makeAdapter=(id,ms)=>({id,label:id,enabled:()=>true,async resolve(q){
   const k=`${id}:${q.tmdbId}`;discoveries[n].set(k,(discoveries[n].get(k)??0)+1);
   // Keep each active HTTP wave open long enough for the full viewer burst to
   // arrive; otherwise a fast fixture can finish before later sockets are
   // accepted and this tests cache behavior instead of coalescing.
   if(['fixture-fast-1','fixture-fast-2','fixture-fast-3'].includes(id))await wait(700);
   if(ms)await wait(q.tmdbId==='88888'?4500:ms);
   if(q.tmdbId==='88888' && id!=='fixture-slow-late')return {candidates:[]};
   if(id==='fixture-retry')await wait(400);
   if(id==='fixture-retry' && discoveries[n].get(k)===1)return {candidates:[]};
   const candidates=[{key:k,url:`https://load-cdn.example/${k}.mp4`,type:'mp4',quality:'auto',rank:0}];
   if(id==='fixture-fast-1')candidates.push({
    key:`${k}-adaptive`,url:`https://load-cdn.example/${q.tmdbId}/adaptive.m3u8`,type:'hls',quality:'auto',rank:0,
   });
   return {candidates};
  }});
  registry.adapters=[makeAdapter('fixture-fast-1',0),makeAdapter('fixture-fast-2',0),makeAdapter('fixture-fast-3',0),makeAdapter('fixture-retry',0),makeAdapter('fixture-slow-late',3600)];
  const resolve=registry.resolvePlayback.bind(registry);
  registry.resolvePlayback=async req=>{scans[n].push({title:req.tmdbId,late:!!req.late,at:Date.now()});return resolve(req);};
  return registry;
 };
 if(topology==='split') {
  for(let n=0;n<nodeCount;n++) nodes.push(await listen(createResolverServer({cfg,registry:make(n),token:secret,log:()=>{}}).server));
 }
 let base;
 if(topology==='split') {
  [process.env.ELFURA_RESOLVER_URL,process.env.ELFURA_RESOLVER_BACKUP_URL,process.env.ELFURA_RESOLVER_THIRD_URL,process.env.ELFURA_RESOLVER_FOURTH_URL]=nodes;
  base=await listen(createBackendServer({...cfg,requireToken:false}).server);
 } else {
  // createBackendServer constructs the registry internally; replace its adapters
  // with the fixture set after construction and before serving viewers.
  const app=createBackendServer({...cfg,requireToken:false});
  const registry=app.registry;
  const fixture=make(0);
  registry.adapters=fixture.adapters;
  const resolve=registry.resolvePlayback.bind(registry);
  registry.resolvePlayback=async req=>{scans[0].push({title:req.tmdbId,late:!!req.late,at:Date.now()});return resolve(req);};
  base=await listen(app.server);
 }
 const titles=Array.from({length:uniqueTitleCount},(_,i)=>String(70000+i))
  .concat(Array(viewerCount-uniqueTitleCount).fill('90000'));
 async function get(i,late=false,retry=false){
  const url=`${base}/api/v1/playback?type=movie&tmdb=${titles[i]}&nonce=load-${i}${late?'&late=1':''}${retry?'&retryMissing=1':''}`;
  const startedAt=performance.now();
  const res=await original(url,{headers:{origin:base,'user-agent':'Mozilla/5.0'},signal:AbortSignal.timeout(20_000)});
  assert.equal(res.status,200,`viewer ${i} ${late?'late':'initial'} status ${res.status}`);
  const body=await res.json();
  timings[retry?'retry':late?'late':'initial'].push(performance.now()-startedAt);
  return body;
 }
 const started=Date.now();const cpuStarted=process.cpuUsage();const first=await Promise.all(titles.map((_,i)=>get(i)));
 assert(first.every(x=>x.sources.some(s=>s.sourceId==='fixture-fast-1')&&x.pendingSources.includes('fixture-slow-late')));
 const hasMeasuredAdaptiveOption=body=>body.sources.some(option=>option.sourceId==='fixture-fast-1'&&
  option.type==='hls'&&Array.isArray(option.qualityLadder)&&option.qualityLadder.length>1&&
  option.multiAudio===true&&option.availableAudioLangs?.includes('en')&&option.availableAudioLangs?.includes('hi'));
 const badFirst=first.map((b,i)=>({i,ok:hasMeasuredAdaptiveOption(b)})).filter(x=>!x.ok);
 assert(!badFirst.length,`every pressured first response keeps measured Hindi/English audio and a real multi-quality HLS option :: badCount=${badFirst.length}/${first.length} badTitles=${JSON.stringify(badFirst.slice(0,25).map(x=>titles[x.i]))} sample=${JSON.stringify((badFirst.length?first[badFirst[0].i]:first[0]).sources.filter(s=>s.sourceId==='fixture-fast-1').map(s=>({type:s.type,ladder:s.qualityLadder??null,langs:s.availableAudioLangs??null,multi:s.multiAudio??null,unverified:s.livenessUnverified??null})))} gate=${JSON.stringify(livenessWorkload())}`);
 const adaptivePrimary=first[0].primary;
 assert.equal(adaptivePrimary.sourceId,'fixture-fast-1','measured adaptive playback leads first-play selection under pressure');
 assert.deepEqual(adaptivePrimary.qualityLadder,[1080,720],'quality choices come from two actual HLS renditions');
 assert.deepEqual(adaptivePrimary.availableAudioLangs,['en','hi'],'language recovery comes from the HLS audio renditions');
 assert(qualityMasterReads>=uniqueTitleCount+1,'adaptive manifests were measured across the distinct pressured titles');
 if(topology==='split') {
  const initialPerNode=scans.map(rows=>rows.filter(r=>!r.late).length);
  assert.equal(initialPerNode.reduce((sum,count)=>sum+count,0),uniqueTitleCount+1,
   'pool-wide in-flight coalescing resolves each unique title once, not once per node');
  assert(Math.max(...initialPerNode)-Math.min(...initialPerNode)<=1,
   `distinct title work remains evenly distributed across healthy resolvers: ${initialPerNode}`);
  const workload=await Promise.all(nodes.map(async url=>(await original(url+'/resolver/api/workload',{headers:{'x-elfura-resolver-token':secret}})).json()));
  assert.equal(workload.reduce((s,x)=>s+x.playback.started+x.playback.shared,0),uniqueTitleCount+1,
   'the pool receives one discovery per unique title while all 1000 viewer responses complete');
  assert(workload.every(x=>x.playback.started+x.playback.shared>0),'all 4 nodes share distinct-title work');
 } else {
  const initialResolves=scans.reduce((sum,rows)=>sum+rows.filter(r=>!r.late).length,0);
  assert(initialResolves>=uniqueTitleCount+1&&initialResolves<viewerCount,'same-title viewers share active local resolution; late arrivals reuse the retained title wave');
  assert.equal(new Set(scans.flatMap(rows=>rows.filter(r=>!r.late).map(r=>r.title))).size,uniqueTitleCount+1,'48 unique titles plus the shared title reached resolution');
  assert.equal(discoveries[0].get('fixture-fast-1:90000'),1,'the shared title reuses completed source discovery within its wave');
 }
 await wait(3800);
 const late=await Promise.all(titles.map((_,i)=>get(i,true)));
 assert(late.every(x=>x.sources.some(s=>s.sourceId==='fixture-slow-late')&&hasMeasuredAdaptiveOption(x)),
  'late waves add slower sources without losing measured multi-quality language options');
 if(topology==='split') {
  const lateWorkload=await Promise.all(nodes.map(async url=>(await original(url+'/resolver/api/workload',{headers:{'x-elfura-resolver-token':secret}})).json()));
  const latePoolStarted=lateWorkload.reduce((s,x)=>s+x.playback.started,0);
  const latePoolShared=lateWorkload.reduce((s,x)=>s+x.playback.shared,0);
  assert(latePoolStarted+latePoolShared<=viewerCount+uniqueTitleCount+1,
   `late-wave resolver work remains bounded by viewer requests: started=${latePoolStarted}, shared=${latePoolShared}`);
  assert(latePoolStarted>0,'late-wave requests reach the resolver pool');
 } else {
  const lateResolves=scans.reduce((sum,rows)=>sum+rows.filter(r=>r.late).length,0);
  assert(lateResolves>=uniqueTitleCount+1&&lateResolves<=viewerCount,'late-wave work remains bounded by actual viewer requests');
  assert.equal(new Set(scans.flatMap(rows=>rows.filter(r=>r.late).map(r=>r.title))).size,uniqueTitleCount+1,'late-wave requests still cover 48 unique titles plus the shared title');
 }
 const sharedTitleOwner=scans.findIndex(rows=>rows.some(row=>row.title==='90000'&&!row.late));
 assert.equal(discoveries[sharedTitleOwner].get('fixture-slow-late:90000'),1,'same-title concurrent discovery runs once on the affinity owner');
 for(let n=0;n<nodeCount;n++)if(n!==sharedTitleOwner)assert.equal(discoveries[n].get('fixture-slow-late:90000')??0,0,
  'same-title discovery does not fan out to sibling resolvers');
 await Promise.all(titles.map((t,i)=>t==='90000'?get(i,true,true):null));
 await wait(500);
 const retried=await Promise.all(titles.map((t,i)=>t==='90000'?get(i,true):null));
 assert(retried.filter(Boolean).every(x=>x.sources.some(s=>s.sourceId==='fixture-retry')),'coalesced retry returns previously empty source');
 if(topology==='split'){
  const retryOwner=scans.findIndex(rows=>rows.some(row=>row.title==='90000'&&!row.late));
  assert.equal(discoveries[retryOwner].get('fixture-retry:90000'),2,'one retry plus one verification on the pinned owner');
  for(let n=0;n<nodeCount;n++)if(n!==retryOwner)assert.equal(discoveries[n].get('fixture-retry:90000')??0,0,
   'same-title retries must not fan out to sibling resolvers');
 }else{
  assert.equal(discoveries[0].get('fixture-retry:90000'),2,'one shared retry per source in the local resolver');
 }
 // An empty first wave still owns in-flight work; its later result must route
 // to that owner rather than disappearing after the initial 404.
 const emptyUrl=`${base}/api/v1/playback?type=movie&tmdb=88888&nonce=empty-viewer`;
 const emptyFirst=await original(emptyUrl,{headers:{origin:base,'user-agent':'Mozilla/5.0'}});
 assert.equal(emptyFirst.status,404);
 const owner=scans.findIndex(rows=>rows.some(row=>row.title==='88888'&&!row.late));
 await wait(2000);
 const emptyLate=await original(`${emptyUrl}&late=1`,{headers:{origin:base,'user-agent':'Mozilla/5.0'}});
 assert.equal(emptyLate.status,200);
 assert((await emptyLate.json()).sources.some(s=>s.sourceId==='fixture-slow-late'));
 assert(scans[owner].some(row=>row.title==='88888'&&row.late),'empty first wave retains affinity');

 const elapsedMs=Date.now()-started;const cpu=process.cpuUsage(cpuStarted);
 const cpuCores=Math.round(((cpu.user+cpu.system)/(elapsedMs*1000))*100)/100;
 const rssMiB=Math.round(process.memoryUsage().rss/(1024*1024));
 const fastSharedDiscoveries=discoveries.reduce((sum,map)=>sum+(map.get('fixture-fast-1:90000')??0),0);
 console.log(`wave pressure: topology=${topology}, viewers=${viewerCount}, unique=${uniqueTitleCount}, shared=${viewerCount-uniqueTitleCount}, processes=${topology==='single'?1:4+1}, elapsedMs=${elapsedMs}, cpuCores=${cpuCores}, rssMiB=${rssMiB}, fastSharedDiscoveries=${fastSharedDiscoveries}, adaptiveManifests=${qualityMasterReads}, initial=${JSON.stringify(summarize(timings.initial))}, late=${JSON.stringify(summarize(timings.late))}, retry=${JSON.stringify(summarize(timings.retry))}`);
} finally {
 for(const server of servers.reverse()){server.closeAllConnections();await new Promise(r=>server.close(r));}
 globalThis.fetch=original;clearInterval(keep);rmSync(tmp,{recursive:true,force:true});
}
