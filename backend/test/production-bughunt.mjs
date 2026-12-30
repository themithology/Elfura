// Production bug-hunt: measures the three reported bugs against production.
//   PHASE 1 — high-bitrate/4K source tap (00:00 → fallback → "source failed")
//   PHASE 2 — startup audio pick (all sources fail)
//   PHASE 3 — source-5/source-3 buffering reputation (false-positive check)
// Env: PHASE='1' | '2' | '3' | '2,3'..., TRACE_TYPE, TRACE_ID.
import {chromium} from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
import {readFileSync,readdirSync} from 'node:fs';

const bundle=readdirSync('dist/assets').find(f=>/^embed-.*\.js$/.test(f));if(!bundle)throw Error('missing candidate bundle');
const body=readFileSync(`dist/assets/${bundle}`);
const browser=await chromium.launch({executablePath:await chromiumBinary.executablePath(),args:[...chromiumBinary.args,'--autoplay-policy=no-user-gesture-required']});
const page=await browser.newPage({viewport:{width:393,height:873},isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'});
await page.route('**qz.eringosanfract.com/**',route=>route.fulfill({status:200,contentType:'application/javascript',body:'/* ad stubbed in tests */'}));
// Attribute same-origin relay XHRs to the player source active when each request
// starts. Store only endpoint paths, status, content type, timing, and an
// allowlisted relay error class; never retain ticket queries, bodies, or headers.
await page.addInitScript(() => {
  const maxEvents = 300;
  const allowedCauses = new Set([
    'invalid or expired stream ticket', 'stream relay interrupted',
    'invalid upstream manifest payload', 'blocked unsafe redirect',
    'upstream returned HTML instead of media segment', 'upstream returned non-media segment content',
  ]);
  const causeFrom = (text) => {
    try {
      const error = String(JSON.parse(text).error || '');
      if (allowedCauses.has(error)) return error;
      return /^upstream responded [0-9]{3}$/.test(error) ? error : null;
    } catch { return null; }
  };
  const payloadClass = xhr => {
    try {
      const response=xhr.response;
      if(!(response instanceof ArrayBuffer))return 'opaque';
      const bytes=new Uint8Array(response).subarray(0,564),ascii=String.fromCharCode(...bytes.subarray(0,32));
      if(bytes.length>=564)for(let i=0;i<188;i++)if(bytes[i]===0x47&&bytes[i+188]===0x47&&bytes[i+376]===0x47)return 'mpeg-ts';
      if(bytes.length>=8&&['ftyp','styp','moof','moov'].includes(String.fromCharCode(...bytes.subarray(4,8))))return 'mp4';
      if(ascii.startsWith('ID3'))return 'id3';
      if(ascii.startsWith('WEBVTT'))return 'webvtt';
      if(ascii.startsWith('wOFF')||ascii.startsWith('wOF2'))return 'font-binary';
      const text=new TextDecoder().decode(bytes).trimStart();
      if(/^<(?:!doctype\s+html|html\b)/i.test(text))return 'html-text';
      if(/^\s*(?:\/\*|@charset|[.#a-z*-][^{}]{0,60}\{)/i.test(text))return 'css-text';
      if(/^\s*(?:\{|\[)/.test(text))return 'json-text';
      if(/^\s*(?:\/\/|const\s|var\s|let\s|function\s|import\s|export\s)/.test(text))return 'script-text';
      const printable=[...bytes.subarray(0,64)].filter(byte=>byte===9||byte===10||byte===13||(byte>=32&&byte<=126)).length;
      return printable>48?'text-other':bytes.length?'binary-other':'empty';
    } catch { return 'opaque'; }
  };
  const prototype = XMLHttpRequest.prototype;
  const originalOpen = prototype.open;
  const originalSend = prototype.send;
  prototype.open = function(method, rawUrl, ...rest) {
    try {
      const url = new URL(String(rawUrl), location.href);
      let kind=null;
      if(url.origin===location.origin&&url.pathname==='/api/v1/stream'){
        const h=window.__hunt,now=Date.now(),queue=h?.pendingHlsKinds||[];
        for(let i=queue.length-1;i>=0;i--){if(now-queue[i].at>1000)break;if(!queue[i].used){kind=queue[i].kind;queue[i].used=true;break;}}
      }
      this.__elfuraProbeUrl = { origin: url.origin, path: url.pathname, hlsRequestKind: kind };
      this.__elfuraProbeMethod = String(method).toUpperCase();
    } catch { this.__elfuraProbeUrl = null; }
    return originalOpen.call(this, method, rawUrl, ...rest);
  };
  prototype.send = function(...args) {
    const target = this.__elfuraProbeUrl;
    if (!target || target.path !== '/api/v1/stream' || target.origin !== location.origin) {
      return originalSend.apply(this, args);
    }
    const player = window.__elfura?.player;
    const event = {
      path: target.path,
      method: this.__elfuraProbeMethod || 'GET',
      sourceAtStart: player?.currentSource?.sourceId || null,
      optionAtStart: player?.currentSource?.id || null,
      targetSource: window.__hunt?.targetSourceId || null,
      hlsRequestKind: target.hlsRequestKind || null,
      startedAt: Date.now(),
    };
    this.addEventListener('loadend', () => {
      event.status = Number(this.status) || 0;
      event.elapsedMs = Date.now() - event.startedAt;
      try { event.contentType = (this.getResponseHeader('content-type') || '').split(';')[0].slice(0, 64); } catch { event.contentType = ''; }
      event.payloadClass=payloadClass(this);
      if (event.contentType === 'application/json' && this.responseType !== 'blob') {
        try {
          const text = this.responseType === 'arraybuffer'
            ? new TextDecoder().decode(new Uint8Array(this.response).subarray(0, 4096))
            : String(this.responseText || '').slice(0, 4096);
          event.relayCause = causeFrom(text);
        } catch { event.relayCause = null; }
      }
      window.__elfuraRelayProbe ??= [];
      window.__elfuraRelayProbe.push(event);
      if (window.__elfuraRelayProbe.length > maxEvents) window.__elfuraRelayProbe.shift();
    }, { once: true });
    return originalSend.apply(this, args);
  };
});
const consoleLines=[];
const networkFailures=[];
const keep=(list,value,max=40)=>{list.push(value);if(list.length>max)list.shift();};
const simulatedNonMediaRejects=[];
const simulatedMediaNormalizations=[];
const safePayloadClass=body=>{
  const bytes=body.subarray(0,564),ascii=bytes.subarray(0,32).toString('latin1');
  const leadingText=bytes.toString('utf8').replace(/^\uFEFF/,'');
  if(/^\s*<(?:!doctype\s+html|html\b|head\b|body\b|script\b)/i.test(leadingText))return 'html-text';
  if(bytes.length>=564)for(let i=0;i<188;i++)if(bytes[i]===0x47&&bytes[i+188]===0x47&&bytes[i+376]===0x47)return 'mpeg-ts';
  if(bytes.length>=8&&['ftyp','styp','moof','moov'].includes(bytes.subarray(4,8).toString('latin1')))return 'mp4';
  if(ascii.startsWith('ID3'))return 'id3';
  if(ascii.startsWith('WEBVTT'))return 'webvtt';
  if(ascii.startsWith('wOFF')||ascii.startsWith('wOF2'))return 'font-binary';
  if(ascii.startsWith('OTTO')||ascii.startsWith('true')||ascii.startsWith('typ1'))return 'font-binary';
  if(bytes.length>=12&&bytes[0]===0&&bytes[1]===1&&bytes[2]===0&&bytes[3]===0)return 'font-binary';
  const text=bytes.toString('utf8').trimStart(),lower=text.toLowerCase();
  if(lower.startsWith('<!doctype html')||lower.startsWith('<html'))return 'html-text';
  if(text.startsWith('/*')||lower.startsWith('@charset')||text.startsWith('.')||text.startsWith('#'))return 'css-text';
  if(text.startsWith('{')||text.startsWith('['))return 'json-text';
  if(text.startsWith('//')||['const ','var ','let ','function ','import ','export '].some(prefix=>text.startsWith(prefix)))return 'script-text';
  const printable=[...bytes.subarray(0,64)].filter(byte=>byte===9||byte===10||byte===13||(byte>=32&&byte<=126)).length;
  return printable>48?'text-other':bytes.length?'binary-other':'empty';
};
const safeEndpoint=(raw)=>{try{const url=new URL(raw);return `${url.origin}${url.pathname}`;}catch{return null;}};
if(process.env.SOURCE5_RELAY_GUARD_SIMULATION==='1'){
  // Production currently runs an older relay build. In the Source 5-only
  // browser lane, mirror the branch relay's MIME guard at the network boundary
  // so we can verify live upstream responses plus current-player failover while
  // the separate backend fixture validates the actual relay implementation.
  await page.route('**/api/v1/stream*',async route=>{
    const playerContext=await page.evaluate(()=>({source:window.__elfura?.player?.currentSource?.sourceId||null,target:window.__hunt?.targetSourceId||null})).catch(()=>({source:null,target:null}));
    if(playerContext.source!=='source-5'||playerContext.target!=='source-5')return route.continue();
    const response=await route.fetch();
    const contentType=(response.headers()['content-type']||'').split(';')[0].toLowerCase();
    const nonMedia=/^(?:text\/(?:css|javascript)|application\/(?:javascript|x-javascript|json|font-[^;]+|x-font-[^;]+)|font\/)/.test(contentType);
    if(response.status()<400&&nonMedia){
      const body=await response.body();
      const signature=safePayloadClass(body);
      if(signature==='mpeg-ts'){
        keep(simulatedMediaNormalizations,{sourceId:playerContext.source,status:response.status(),contentType,signature,at:Date.now()},80);
        const headers={...response.headers()};
        delete headers['content-length'];
        delete headers['content-encoding'];
        headers['content-type']='video/mp2t';
        return route.fulfill({status:response.status(),headers,body});
      }
      keep(simulatedNonMediaRejects,{sourceId:playerContext.source,status:response.status(),contentType,signature,at:Date.now()},80);
      return route.fulfill({status:502,contentType:'application/json; charset=utf-8',headers:{'cache-control':'no-store'},body:JSON.stringify({ok:false,error:'upstream returned non-media segment content'})});
    }
    return route.fulfill({response});
  });
}
page.on('console',m=>{const t=m.text();if(/failover|duration|unavailable|source/i.test(t))keep(consoleLines,t.replace(/https?:\/\/[^\s"'<>]+/g,raw=>safeEndpoint(raw)||'[url]').slice(0,220));});
page.on('response',async response=>{
  if(response.status()<400)return;
  try{
    const url=new URL(response.url());
    const record={status:response.status(),host:url.hostname,path:url.pathname,resourceType:response.request().resourceType()};
    if(url.pathname==='/api/v1/stream'){
      try{
        const body=await response.json();
        const error=String(body.error||body.message||body.code||'');
        record.cause=/^(invalid or expired stream ticket|stream relay interrupted|invalid upstream manifest payload|blocked unsafe redirect|upstream returned HTML instead of media segment|upstream returned non-media segment content|upstream responded [0-9]{3})$/.test(error)?error:(error?'other-json-error':'json-error-without-cause');
      }catch{record.cause='non-json-error';}
    }
    keep(networkFailures,record);
  }catch{}
});
page.on('requestfailed',request=>{
  try{const url=new URL(request.url());keep(networkFailures,{status:0,host:url.hostname,path:url.pathname,error:request.failure()?.errorText??null,resourceType:request.resourceType()});}catch{}
});
let injected=false;await page.route('**/assets/embed-*.js',route=>{injected=true;return route.fulfill({status:200,contentType:'application/javascript',body});});

const notice=(title,obj)=>console.log(`::notice title=${title}::${JSON.stringify(obj)}`);
const phases=(process.env.PHASE||'1').split(',').map(s=>s.trim()).filter(Boolean);
const type=process.env.TRACE_TYPE||'movie',id=process.env.TRACE_ID||'693134';
const route=type==='tv'?`tv/${id}/1/1`:`movie/${id}`;

// Shared per-player instrumentation (hls errors, server switches, buffer waits).
const attach=()=>page.evaluate(()=>{
  const p=window.__elfura?.player;if(!p)return false;
  if(!window.__hunt){
    window.__hunt={hlsErrors:[],switches:[],waitingTs:[],waitingSpans:[],lastWait:null,waitMs:0,lastSource:p.currentSource?.sourceId||null,targetSourceId:null};
    p.on?.('server:switch',(d)=>window.__hunt.switches.push({at:Date.now(),from:window.__hunt.lastSource,to:d?.targetSourceId||d?.sourceId||null,reason:d?.reason||null}));
    p.on?.('sourceChange',(d)=>{window.__hunt.switches.push({at:Date.now(),from:window.__hunt.lastSource,to:d?.sourceId||null,reason:'sourceChange'});window.__hunt.lastSource=d?.sourceId||window.__hunt.lastSource;});
    const hook=()=>{if(p.hls&&!p.hls.__hooked){p.hls.__hooked=true;for(const[event,kind]of[['hlsManifestLoading','master-playlist'],['hlsLevelLoading','variant-playlist'],['hlsAudioTrackLoading','audio-playlist'],['hlsFragLoading','media-fragment'],['hlsKeyLoading','encryption-key']])p.hls.on(event,(_e,d)=>{window.__hunt.pendingHlsKinds??=[];window.__hunt.pendingHlsKinds.push({kind:event==='hlsFragLoading'?`media-fragment:${d?.frag?.type||'unknown'}`:kind,at:Date.now(),used:false});if(window.__hunt.pendingHlsKinds.length>40)window.__hunt.pendingHlsKinds.shift();});p.hls.on('hlsError',(_e,d)=>{if(window.__hunt.hlsErrors.length<120)window.__hunt.hlsErrors.push({sourceId:p.currentSource?.sourceId||window.__hunt.targetSourceId||null,details:d.details,contextType:d.context?.type||null,type:d.type,fatal:!!d.fatal,status:d.response?.code||d.networkDetails?.status||null,url:(()=>{try{const u=new URL(d.frag?.url||d.url||'');return u.origin+u.pathname}catch{return null}})(),at:Date.now()});});}};
    hook();window.__hunt.hook=hook;
    p.video.addEventListener('waiting',()=>{if(!window.__hunt.lastWait){const at=Date.now();window.__hunt.lastWait=at;window.__hunt.waitingTs.push(at);window.__hunt.waitingSpans.push({sourceId:p.currentSource?.sourceId||null,at,durationMs:null});}});
    p.video.addEventListener('playing',()=>{if(window.__hunt.lastWait){const durationMs=Date.now()-window.__hunt.lastWait;window.__hunt.waitMs+=durationMs;const span=window.__hunt.waitingSpans.at(-1);if(span)span.durationMs=durationMs;window.__hunt.lastWait=null;}});
  }
  window.__hunt.hook();
  return true;
});

const snapshot=()=>page.evaluate(()=>{
  const p=window.__elfura.player,h=window.__hunt;
  h?.hook?.();
  return {
    time:+(p.video.currentTime||0).toFixed(2),ready:p.video.readyState,
    source:p.currentSource?.sourceId||null,maxBitrate:p.currentSource?.maxBitrate||0,
    unavailable:document.querySelector('.elf-shell')?.dataset.unavailable||'false',
    loading:document.querySelector('.elf-loading-screen')?.dataset.visible||'false',
    levels:(p.hls?.levels||[]).map(l=>({h:l.height,w:l.width,br:l.bitrate})).slice(0,12),
    audioTrack:p.hls?.audioTrack??null,activeProbe:!!p.activeProbe,hasStartedPlayback:!!p.hasStartedPlayback,
    failedSources:[...(p.failedSourceIds||[])],
    deadended:!!p.languageSearchDeadended,
    hlsErrors:(h?.hlsErrors||[]).slice(-12),switches:(h?.switches||[]).length,
    sourceSwitches:(h?.switches||[]).slice(-8),
    waitMs:h?.waitMs||0,waitingTs:(h?.waitingTs||[]).length,
    waitingSpans:(h?.waitingSpans||[]).slice(-20).map(span=>({...span,durationMs:span.durationMs??Math.max(0,Date.now()-span.at)})),
    relayRequests:(window.__elfuraRelayProbe||[]).slice(-300),
    buffering:document.querySelector('.elf-shell')?.dataset.buffering||'false',
  };
});

const poll=async(pred,seconds,stepMs=2000)=>{const out=[];for(let i=0;i<Math.floor(seconds*1000/stepMs);i++){const s=await snapshot();out.push(s);if(s.unavailable==='true'||pred(s))break;await page.waitForTimeout(stepMs);}return out;};

let exitCode=0;
try{
  const nav=Date.now();
  await page.goto(`https://embed.theogpiratebot.to/embed/${route}?autoplay=1&muted=1`,{waitUntil:'domcontentloaded',timeout:30000});
  await page.waitForFunction(()=>window.__elfura?.player,null,{timeout:15000});
  await attach();
  // Wait for a source ladder (or a playing state) to exist.
  await page.waitForFunction(()=>{const p=window.__elfura.player;try{return p.getSources().length>0||p.video.currentTime>0;}catch{return false;}},null,{timeout:30000});
  const ready=Date.now();

  if(phases.includes('1')){
    const ladder=await page.evaluate(()=>{const p=window.__elfura.player;try{return p.getSources().map(s=>({id:s.id,sourceId:s.sourceId,rank:s.rank??null,maxBitrate:s.maxBitrate||0,label:s.label||s.sourceId}));}catch{return[];}});
    const byBit=[...ladder].sort((a,b)=>(b.maxBitrate||0)-(a.maxBitrate||0));
    const target=byBit[0]?.maxBitrate>0
      ? byBit[0]
      : (byBit.find(s=>/2160|4K|UHD/i.test(s.label||''))||byBit[0]||null);
    if(!target){notice('BughuntP1',{skipped:true,reason:'no-sources',ladder:ladder.length});exitCode=1;}
    else{
      await attach();
      await page.evaluate((sid)=>window.__elfura.player.setSource(sid),target.id);
      const t0=Date.now();
      // Source recovery/watchdog can legitimately cross the first 30 seconds
      // on a slow production lane; observe long enough to capture any actual
      // failover and first-frame recovery before calling it a dead join.
      const states=await poll(s=>s.time>2,45);
      const first=states.find(s=>s.time>0.5)||null;
      const survived=states.at(-1);
      // The reported bug is the TAP on the high-bitrate rendition after start.
      let tap=null;
      if(first&&first.time>2&&survived.unavailable!=='true'){
        tap=await page.evaluate(()=>{const p=window.__elfura.player;if(!p.hls?.levels?.length)return{skipped:true};
          const lvl=[...p.hls.levels].sort((a,b)=>(b.height||0)*(b.bitrate||0)-(a.height||0)*(a.bitrate||0))[0];
          p.setQuality('explicit',lvl.height,lvl.width,lvl.bitrate);
          return{height:lvl.height,bitrate:lvl.bitrate};});
        await attach();
        const after=await poll(()=>false,15);
        tap={...tap,playedSec:(after.at(-1)?.time||0)-(first?.time||0),unavailable:after.at(-1)?.unavailable,hlsErrors:after.at(-1)?.hlsErrors,switches:after.at(-1)?.switches,levels:after.at(-1)?.levels?.filter(l=>l.h>=(tap.height||0))?.length||0};
      }
      const result={phase:1,id,type,target,ladder:ladder.sort((a,b)=>(b.maxBitrate||0)-(a.maxBitrate||0)).slice(0,8),
        ttfMs:first?Date.now()-t0:null,played:first?.time||0,post:{unavailable:survived.unavailable,source:survived.source,hlsErrors:survived.hlsErrors,switches:survived.switches},
        tap,console:consoleLines.slice(-8)};
      notice('BughuntP1',result);
      if(!first||first.time<=0.5)exitCode=1;
      if(tap&&tap.unavailable==='true')exitCode=1;
    }
  }

  if(phases.includes('2')){
    // Wait for playback to start on whatever source won, then pick another audio.
    let started=null;
    for(let i=0;i<30;i++){const s=await snapshot();if(s.time>2){started=s;break;}await page.waitForTimeout(2000);}
    const audioSnapshot=await page.evaluate(()=>{const p=window.__elfura.player;try{return{tracks:p.getAudioTracks()||[],sources:p.getSources().map(s=>({id:s.id,sourceId:s.sourceId,audioLang:s.audioLang||null,availableAudioLangs:s.availableAudioLangs||[],reportedAudioLangs:s.reportedAudioLangs||[],multiAudio:!!s.multiAudio}))};}catch{return{tracks:[],sources:[]};}}).catch(()=>({tracks:[],sources:[]}));
    const tracks=audioSnapshot.tracks;
    if(!started){notice('BughuntP2',{skipped:true,reason:'never-started'});exitCode=1;}
    else if(!Array.isArray(tracks)||tracks.length<2){notice('BughuntP2',{skipped:true,reason:'fewer-than-two-audio-tracks',tracks:tracks?.length??0,source:started.source});}
    else{
      const current=await page.evaluate(()=>window.__elfura.player.hls?.audioTrack??null);
      const pick=tracks.find(t=>String(t.lang||'').split('-')[0]==='en')||tracks.find(t=>t.id!==current)||tracks[0];
      await attach();
      const before=await snapshot();
      const setAudioResult=await page.evaluate((tid)=>window.__elfura.player.setAudio(tid),pick.id);
      const after=await poll(()=>false,15);
      const last=after.at(-1)||before;
      const audioState=await page.evaluate(()=>{const p=window.__elfura.player;return{current:p.currentAudio?{id:p.currentAudio.id,lang:p.currentAudio.lang,kind:p.currentAudio.kind,reported:!!p.currentAudio.reported}:null,hlsTrack:p.hls?.audioTrack??null};});
      const switchLanded=!!setAudioResult&&!!audioState.current&&String(audioState.current.lang||'').split('-')[0]===String(pick.lang||'').split('-')[0];
      const result={phase:2,id,type,trackCount:tracks.length,tracks:tracks.map(t=>({id:t.id,lang:t.lang,kind:t.kind,label:t.label||null,reported:!!t.reported})),sourceAudioEvidence:audioSnapshot.sources,pick:{id:pick.id,label:pick.label||pick.name||'',lang:pick.lang||null},currentBefore:current,
        switchLanded,setAudioResult,audioState,before:{failed:before.failedSources.length,source:before.source,time:before.time},

        after:{failed:last.failedSources.length,source:last.source,time:last.time,unavailable:last.unavailable,deadended:last.deadended,
          hlsErrors:last.hlsErrors,switches:last.switches,sourceSwitches:last.sourceSwitches},
        console:consoleLines.slice(-8),networkFailures:networkFailures.slice(-12)};
      notice('BughuntP2',result);
      if(last.unavailable==='true'||last.time<=before.time||!switchLanded)exitCode=1;
    }
  }

  if(phases.includes('3')){
    const ladder=await page.evaluate(()=>{const p=window.__elfura.player;try{return p.getSources().map(s=>({id:s.id,sourceId:s.sourceId,maxBitrate:s.maxBitrate||0}));}catch{return[];}});
    let targets=['source-5','source-3'].map(sid=>ladder.find(s=>s.sourceId===sid)).filter(Boolean);
    if(process.env.SOURCE5_ONLY==='1')targets=targets.filter(target=>target.sourceId==='source-5');
    if(!targets.length){notice('BughuntP3',{skipped:true,reason:'target-sources-not-in-ladder',ladder:ladder.map(s=>s.sourceId)});}
    for(const target of targets){
      await attach();
      await page.evaluate((sid)=>{const h=window.__hunt,p=window.__elfura.player;h.targetSourceId=sid;h.waitingTs=[];h.waitingSpans=[];h.waitMs=0;h.lastWait=null;h.hlsErrors=[];h.switches=[];h.lastSource=p.currentSource?.sourceId||null;h.pendingHlsKinds=[];window.__elfuraRelayProbe=[];},target.sourceId);
      simulatedNonMediaRejects.length=0;
      await page.evaluate((sid)=>window.__elfura.player.setSource(sid),target.id);
      let played=0,loadFailed=false,maxPlayed=0,lastMediaAdvanceAt=Date.now();
      const buf={polls:0,true:0};
      const requestedPolls=Number.parseInt(process.env.SOURCE5_DIAGNOSTIC_POLLS||'',10);
      const maxPolls = target.sourceId === 'source-5'
        ? (Number.isInteger(requestedPolls)?Math.max(60,Math.min(450,requestedPolls)):60)
        : 25;
      for(let i=0;i<maxPolls;i++){
        const s=await snapshot();
        if(s.time>3)played=s.time;
        if(s.time>maxPlayed+0.25){maxPlayed=s.time;lastMediaAdvanceAt=Date.now();}
        if(s.unavailable==='true'){loadFailed=true;break;}
        if(s.buffering==='true')buf.true++;
        buf.polls++;
        if(played>0&&i>maxPolls-5)break; // sustain Source 5 for ~110s so repeat stalls/failover can be observed
        await page.waitForTimeout(2000);
      }
      const end=await snapshot();
      const stat=await page.evaluate((sid)=>{try{const p=window.__elfura.player;const v=p.sourceBufferingHistory?.get?.(sid);const failed=[...(p.failedSourceIds||[])];const alternatives=p.getSources().filter(source=>source.id!==p.currentSource?.id&&!failed.includes(source.id)).map(source=>({id:source.id,sourceId:source.sourceId}));return{prone:!!p.isSourceBufferingProne?.(sid),stallCount:v?.stallCount??0,totalStallMs:v?.totalStallMs??0,failedSources:failed,eligibleAlternatives:alternatives.slice(0,8)};}catch(e){return{error:String(e).slice(0,80)};}},target.sourceId).catch(()=>({error:'eval'}));
      const bufferingFraction=buf.polls?+(buf.true/buf.polls).toFixed(2):0;
      const mediaFreezeMs=Math.max(0,Date.now()-lastMediaAdvanceAt);
      const sourceRelayEvents=end.relayRequests.filter(request=>request.sourceAtStart===target.sourceId);
      const stream403Observed=sourceRelayEvents.some(request=>request.status===403);
      const sourceStatuses=sourceRelayEvents.reduce((counts,request)=>{const status=String(request.status||0);counts[status]=(counts[status]||0)+1;return counts;},{});
      const relayTypes=sourceRelayEvents.reduce((counts,request)=>{const type=request.contentType||'(none)';counts[type]=(counts[type]||0)+1;return counts;},{});
      const relayHlsKinds=sourceRelayEvents.reduce((counts,request)=>{if(!request.hlsRequestKind)return counts;const key=`${request.hlsRequestKind}|${request.status||0}|${request.contentType||'(none)'}|${request.payloadClass||'opaque'}`;counts[key]=(counts[key]||0)+1;return counts;},{});
      const importantTimes=[...end.waitingSpans.map(span=>span.at),...end.hlsErrors.map(error=>error.at)];
      const simulatedTypes=simulatedNonMediaRejects.reduce((counts,event)=>{const key=`${event.contentType}|${event.signature}`;counts[key]=(counts[key]||0)+1;return counts;},{});
      const normalizedMediaTypes=simulatedMediaNormalizations.reduce((counts,event)=>{const key=`${event.contentType}|${event.signature}`;counts[key]=(counts[key]||0)+1;return counts;},{});
      const relayAnomalies=sourceRelayEvents
        .filter(request=>request.status!==200||request.elapsedMs>=4000)
        .map(request=>({...request,nearbyMs:importantTimes.length?Math.min(...importantTimes.map(at=>Math.abs(at-(request.startedAt+request.elapsedMs)))):null}))
        .sort((a,b)=>{const rank=request=>request.status>=400?0:request.status===0?1:2;return rank(a)-rank(b)||b.elapsedMs-a.elapsedMs;})
        .slice(0,8)
        .map(({startedAt,status,elapsedMs,contentType,relayCause,nearbyMs,hlsRequestKind,payloadClass})=>({at:startedAt,status,ms:elapsedMs,contentType,relayCause,kind:hlsRequestKind,payloadClass,nearbyMs}));
      notice('BughuntP3',{phase:3,id,type,target,playedSec:played,maxPlayedSec:maxPlayed,mediaFreezeMs,loadFailed,endSource:end.source,endTime:end.time,endReady:end.ready,activeProbe:end.activeProbe,hasStartedPlayback:end.hasStartedPlayback,
        waitEvents:end.waitingTs,waitMs:end.waitMs,waitingSpans:end.waitingSpans.slice(-6),bufferingFraction,stream403Observed,
        bufferStat:stat,audioTrack:end.audioTrack,hlsLevels:end.levels,unavailable:end.unavailable,hlsErrors:end.hlsErrors.slice(-5),
        relayStatusCounts:sourceStatuses,relayContentTypes:relayTypes,relayHlsKinds,relayRequestsObserved:sourceRelayEvents.length,relayAnomalies,
        simulatedNonMediaRejects:simulatedNonMediaRejects.length,simulatedTypes,
        simulatedMediaNormalizations:simulatedMediaNormalizations.length,normalizedMediaTypes,
        maxBitrate:target.maxBitrate,sourceSwitches:end.sourceSwitches.slice(-4)});
      // A transient 403 remains visible in sanitized evidence, but is not by
      // itself proof that playback failed: the same run can recover and play
      // cleanly afterward. Gate on observed recovery/stall state instead.
      const source5Unrecovered=target.sourceId==='source-5'&&(
        end.source==='source-5'
          ? played<8||bufferingFraction>0.35||stat.prone||mediaFreezeMs>=30_000
          : end.time<8
      );
      if(source5Unrecovered)exitCode=1;
    }
  }
}catch(e){
  const dnsUnavailable=/net::ERR_NAME_NOT_RESOLVED/.test(String(e?.message||e));
  if(dnsUnavailable){console.log(`::warning title=BughuntSkipped::Production host DNS did not resolve; bug-hunt rerun required.`);notice('Bughunt',{skipped:true,reason:'production-host-dns-unavailable',injected});}
  else{console.log(`::error title=Bughunt::${JSON.stringify({error:e.name,message:String(e.message).slice(0,200),injected})}`);exitCode=1;}
}finally{await browser.close();}
process.exit(exitCode);
